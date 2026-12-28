import type { Db } from "./db";
import type { Live } from "./live";

interface Candidate {
  producer_id: string | null;
  producer_kind: string | null;
  id: string;
  created_at: string;
  dedicated: number;
  archived_at: string | null;
  dormant: number;
}
// A long-lived grant is not a writer lease, a simulator or a name convention.
const candidates = `SELECT s.producer_id, p.kind AS producer_kind, a.id, a.created_at, a.archived_at,
  d.agent_id IS NOT NULL AS dormant,
  (a.simulator=0 AND s.agent_id IS NULL AND EXISTS(
    SELECT 1 FROM agent_tokens t
    WHERE t.org_id=a.org_id AND t.agent_id=a.id AND t.revoked_at IS NULL
      AND (t.prefix='amo_agen' OR t.prefix='amo_agent_')
  )) AS dedicated
  FROM agents a
  LEFT JOIN machine_sessions s ON s.agent_id=a.id
  LEFT JOIN machine_producers p ON p.id=s.producer_id
  LEFT JOIN dormant_dedicated d ON d.agent_id=a.id
  WHERE a.org_id=?`;

function transaction(db: Db, fn: () => void) {
  db.exec("BEGIN IMMEDIATE");
  try {
    fn();
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

/** Call inside the transaction that removes or closes a specific connector session.
 * Only disposable 'general' connectors auto-revoke when their last session ends;
 * Owner-issued 'trusted' producers remain valid until explicitly revoked. */
export function revokeIfLastSession(db: Db, org: string, producer: string) {
  db.prepare(`UPDATE machine_producers SET revoked_at=? WHERE id=? AND org_id=? AND kind='general' AND revoked_at IS NULL
    AND NOT EXISTS (SELECT 1 FROM machine_sessions s JOIN agents a ON a.id=s.agent_id
      WHERE s.producer_id=machine_producers.id AND a.archived_at IS NULL)`).run(
    new Date().toISOString(),
    producer,
    org,
  );
}

function remove(db: Db, live: Live, org: string, row: Candidate) {
  // Do not follow a cascading run FK into another worker's history.
  db.prepare(
    "UPDATE runs SET parent_run_id=NULL WHERE agent_id<>? AND parent_run_id IN (SELECT id FROM runs WHERE agent_id=?)",
  ).run(row.id, row.id);
  if (!row.dedicated || row.archived_at) {
    db.prepare("DELETE FROM agents WHERE org_id=? AND id=?").run(org, row.id);
    if (row.producer_id) revokeIfLastSession(db, org, row.producer_id);
    return;
  }
  // Keep the credential anchor, scopes and replay watermark, but no roster entry or workload.
  db.prepare("INSERT INTO dormant_dedicated(agent_id,last_seq) VALUES(?,?)").run(
    row.id,
    live.store.lastSeq(row.id),
  );
  db.prepare("UPDATE agents SET archived_at=?, avatar_variation=NULL WHERE org_id=? AND id=?").run(
    new Date().toISOString(),
    org,
    row.id,
  );
  for (const sql of [
    "DELETE FROM tasks WHERE agent_id=?",
    "DELETE FROM events WHERE agent_id=?",
    "DELETE FROM runs WHERE agent_id=?",
    "DELETE FROM daily_aggregates WHERE agent_id=?",
    "DELETE FROM agent_presence WHERE agent_id=?",
    "DELETE FROM visit_labels WHERE agent_id=?",
  ])
    db.prepare(sql).run(row.id);
}

function notify(live: Live, org: string, rows: Candidate[]) {
  for (const row of rows) live.store.forget(row.id);
  if (rows.length) {
    live.bus.publish({ event: "roster", data: { org_id: org } });
    live.countersFor(org);
  }
}

export function deleteOffline(db: Db, live: Live, org: string, id: string) {
  const row = db
    .prepare(candidates + " AND a.id=? AND a.archived_at IS NULL")
    .get<Candidate>(org, id);
  if (!row) return "missing";
  if (!(live.store.offlineAt(id, row.created_at) <= Date.now())) return "not_offline";
  transaction(db, () => remove(db, live, org, row));
  notify(live, org, [row]);
  return "deleted";
}

export interface PruneOptions {
  trustedMinutes?: number;
  eventRetentionDays?: number;
}

const DATA_SWEEP_COOLDOWN_MS = 5 * 60_000;
const lastDataSweep = new Map<string, number>();

/** Event-triggered cleanup of old events, expired sessions, and stale share links for one office. */
export function pruneOrgData(db: Db, org: string, eventRetentionDays = 14, now = Date.now()): void {
  const eventCutoff = new Date(now - eventRetentionDays * 86_400_000).toISOString();
  const nowIso = new Date(now).toISOString();
  const shareCutoff = new Date(now - 30 * 86_400_000).toISOString();
  transaction(db, () => {
    db.prepare(
      `DELETE FROM events WHERE org_id=? AND received_at<? AND id NOT IN (
         SELECT id FROM (
           SELECT id, row_number() OVER (PARTITION BY agent_id ORDER BY received_at DESC, rowid DESC) AS rn
           FROM events WHERE org_id=?
         ) WHERE rn=1
       )`,
    ).run(org, eventCutoff, org);
    db.prepare(`DELETE FROM sessions WHERE org_id=? AND expires_at<?`).run(org, nowIso);
    db.prepare(
      `DELETE FROM share_links WHERE org_id=? AND ((revoked_at IS NOT NULL AND revoked_at<?) OR (expires_at IS NOT NULL AND expires_at<?))`,
    ).run(org, shareCutoff, shareCutoff);
  });
}

export function pruneOffline(
  db: Db,
  live: Live,
  org: string,
  minutes: number,
  dedicatedMinutes: number,
  now = Date.now(),
  options: PruneOptions = {},
) {
  const trustedMinutes = options.trustedMinutes ?? dedicatedMinutes;
  const eventRetentionDays = options.eventRetentionDays ?? 14;
  const expired = db
    .prepare(candidates)
    .all<Candidate>(org)
    .filter((row) => {
      if (row.dormant) return !row.dedicated; // final grant was revoked
      const offline = live.store.offlineAt(row.id, row.created_at);
      const retention = row.dedicated
        ? dedicatedMinutes
        : row.producer_kind === "trusted"
          ? trustedMinutes
          : minutes;
      return now >= offline + retention * 60000;
    });
  if (expired.length)
    transaction(db, () => {
      for (const row of expired) remove(db, live, org, row);
    });
  // Avoid an unconditional SQLite write on every heartbeat when no abandoned enrollment exists.
  const enrollmentCutoff = now - minutes * 60000;
  const hasAbandoned = db
    .prepare(
      `SELECT 1 FROM visit_enrollments v JOIN machine_producers p ON p.id=v.producer_id
     WHERE p.org_id=? AND p.revoked_at IS NULL AND v.created_ms<=?
       AND NOT EXISTS(SELECT 1 FROM machine_sessions WHERE producer_id=p.id) LIMIT 1`,
    )
    .get(org, enrollmentCutoff);
  if (hasAbandoned) {
    db.prepare(
      `UPDATE machine_producers SET revoked_at=? WHERE org_id=? AND revoked_at IS NULL
       AND id IN (SELECT producer_id FROM visit_enrollments WHERE created_ms<=?)
       AND NOT EXISTS(SELECT 1 FROM machine_sessions WHERE producer_id=machine_producers.id)`,
    ).run(new Date(now).toISOString(), org, enrollmentCutoff);
  }
  notify(live, org, expired);

  const last = lastDataSweep.get(org) ?? 0;
  if (now - last >= DATA_SWEEP_COOLDOWN_MS) {
    lastDataSweep.set(org, now);
    pruneOrgData(db, org, eventRetentionDays, now);
  }
}

export function revokeProducer(db: Db, live: Live, org: string, id: string) {
  const rows = db.prepare(candidates + " AND s.producer_id=?").all<Candidate>(org, id);
  let changed = false;
  transaction(db, () => {
    changed = !!db
      .prepare(
        "UPDATE machine_producers SET revoked_at=? WHERE org_id=? AND id=? AND revoked_at IS NULL",
      )
      .run(new Date().toISOString(), org, id).changes;
    if (changed) for (const row of rows) remove(db, live, org, row);
  });
  if (changed) notify(live, org, rows);
  return changed;
}

/** Called synchronously only after heartbeat authentication, scope and sequence checks. */
export function wakeDedicated(db: Db, org: string, id: string, seq: number) {
  transaction(db, () => {
    // Preserve replay protection across a restart before the next presence flush.
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO agent_presence(agent_id,org_id,state,room,last_seq,last_seen_at,online_since,updated_at) VALUES(?,?,'online','desk',?,?,?,?)`,
    ).run(id, org, seq, now, now, now);
    db.prepare(
      "UPDATE agents SET archived_at=NULL WHERE org_id=? AND id=? AND EXISTS(SELECT 1 FROM dormant_dedicated WHERE agent_id=agents.id)",
    ).run(org, id);
    db.prepare("DELETE FROM dormant_dedicated WHERE agent_id=?").run(id);
  });
}
