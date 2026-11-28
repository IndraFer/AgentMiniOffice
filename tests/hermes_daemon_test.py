"""Separate Hermes profiles, gateway and short-lived workers, one disposable collector."""

import json
import os
import subprocess
import sys
import tempfile
import time
import unittest
from email.message import Message
from importlib import import_module
from io import BytesIO
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch
from urllib.error import HTTPError, URLError

from hermes_plugin_test import ROOT, Host, plugin, until


def process(role):
    home = Path(os.environ["HERMES_HOME"])
    h = Host()
    storage = SimpleNamespace(plugin_data_dir=lambda _: home)
    with patch.dict(sys.modules, {"plugins.plugin_storage": storage}):
        plugin.register(h)
    if role == "gateway":
        h.hooks["post_gateway_admission"](text="PRIVATE-GATEWAY-TEXT")
        print("ready", flush=True)
        sys.stdin.readline()
    else:
        sid = role
        for hook, kwargs in [
            ("pre_llm_call", {"user_message": "PRIVATE-PROMPT"}),
            (
                "pre_tool_call",
                {"tool_name": "web_search", "args": {"path": "PRIVATE-ARG"}},
            ),
            (
                "on_session_end",
                {"completed": True, "failed": False, "interrupted": False},
            ),
        ]:
            h.hooks[hook](
                session_id=sid,
                turn_id="same-turn-id",
                platform="discord" if role == "other-channel-turn" else "telegram",
                **kwargs,
            )


class Daemons(unittest.TestCase):
    def test_writer_outage_diagnostics_and_terminal_denial(self):
        daemon = import_module("amo_hermes.daemon")
        transport = import_module("amo_hermes.panel")
        origin = "http://127.0.0.1:3000"
        token = "amo_producer_" + "x" * 43
        agent = transport.uid()
        private = "never-log-this-private-value"
        with tempfile.TemporaryDirectory() as temp:
            panel = transport.Panel(origin, token, "Fixture", lifecycle="daemon")
            writer = daemon.GatewayWriter(daemon.Mailbox(Path(temp), origin, token), panel)
            clock = 0
            beats, enrollments, resumes = [], [], []
            http_attempts = 0

            def wait(delay):
                nonlocal clock
                clock += delay
                if clock > 240:
                    self.fail("writer did not terminate after both resume proofs were denied")

            def request(req, timeout):
                nonlocal http_attempts
                route = req.full_url.rsplit("/", 1)[-1]
                if route == "sessions":
                    enrollments.append(req)
                    return BytesIO(
                        json.dumps(
                            {
                                "agent_id": agent,
                                "last_seq": 0,
                                "expires_at": "2099-01-01T00:00:00Z",
                            }
                        ).encode()
                    )
                if route == "heartbeat":
                    if beats and clock < 200:
                        http_attempts += 1
                        if http_attempts == 1:
                            raise HTTPError(req.full_url, 503, private, Message(), BytesIO())
                        raise URLError(TimeoutError(private))
                    beats.append(clock)
                    if len(beats) == 2:
                        panel.renew = 0  # make the next cycle renew the saved visit
                    return BytesIO(b"{}")
                self.assertEqual(route, "resume")
                resumes.append(req)
                raise HTTPError(req.full_url, 401, private, Message(), BytesIO())

            with (
                patch.object(panel.http, "open", request),
                patch("amo_hermes.daemon.time.monotonic", lambda: clock),
                patch.object(writer.stopped, "wait", wait),
                self.assertLogs("amo_hermes.daemon", level="INFO") as captured,
            ):
                writer.run()

            logs = "\n".join(captured.output)
            self.assertEqual(len(beats), 2)
            self.assertEqual(len(enrollments), 1)
            self.assertEqual(len(resumes), 2)
            self.assertIn("heartbeat: HTTP 503", logs)
            self.assertEqual(logs.count("Office request failed"), 1)
            self.assertEqual(logs.count("No successful office heartbeat"), 1)
            self.assertRegex(logs, r"No successful office heartbeat for 18[0-5]s\b")
            self.assertIn("heartbeat: timeout", logs)
            self.assertIn("Office heartbeat recovered", logs)
            self.assertIn("resume: HTTP 401", logs)
            self.assertIn("both writer proofs rejected", logs)
            for value in [token, private, agent, origin, panel.writer]:
                self.assertNotIn(value, logs)

    def test_separate_gateways_workers_and_restart(self):
        office = subprocess.Popen(
            ["bun", "tests/hermes-office.fixture.ts"],
            cwd=ROOT,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            text=True,
        )
        self.addCleanup(office.wait, 5)
        self.addCleanup(office.terminate)
        output, control = office.stdout, office.stdin
        assert output and control
        self.addCleanup(output.close)
        self.addCleanup(control.close)
        setup = json.loads(output.readline())

        def db(op):
            control.write(json.dumps({"op": op}) + "\n")
            control.flush()
            return json.loads(output.readline())

        def command(home, role):
            return subprocess.Popen(
                [sys.executable, "-B", __file__, role],
                env=dict(os.environ, HERMES_HOME=str(home)),
                text=True,
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
            )

        def gateway(home):
            p = command(home, "gateway")
            self.addCleanup(stop, p)
            assert p.stdout
            self.assertEqual(p.stdout.readline().strip(), "ready")
            return p

        def stop(p):
            if p.poll() is None:
                p.stdin.close()
                p.wait(timeout=7)
            p.stdout.close()

        with tempfile.TemporaryDirectory() as temp:
            homes = [Path(temp) / n for n in ("Bot A", "Bot B")]
            for home in homes:
                home.mkdir(mode=0o700)
                config = home / "config.json"
                config.touch(mode=0o600)
                config.write_text(
                    json.dumps(
                        {
                            "panel_url": setup["url"],
                            "token": setup["token"],
                            "identity_mode": "daemon",
                            "name": home.name,
                            "project": "Homelab",
                        }
                    )
                )

            # Worker hooks alone must never open a visit, poll inbox or become the heartbeat owner.
            def worker(home, sid):
                p = command(home, sid)
                p.communicate(timeout=5)
                self.assertEqual(p.returncode, 0)

            worker(homes[0], "ephemeral")
            self.assertEqual(db("roster"), [])
            a, b = map(gateway, homes)
            standby = gateway(homes[0])
            stop(standby)
            roster = until(lambda: r if len(r := db("roster")) == 2 else None)
            self.assertEqual({r["name"] for r in roster}, {"Bot A", "Bot B"})
            for home in homes:
                for sid in ("telegram-turn", "other-channel-turn"):
                    worker(home, sid)

            def actions():
                return [e for e in db("events") if "search_web" in e["data"]]

            until(lambda: len(actions()) == 5)
            baseline = db("beats")
            self.assertEqual(set(baseline), {r["agent_id"] for r in roster})
            deadline = time.monotonic() + 19
            while time.monotonic() < deadline and any(
                db("beats")[a] <= n for a, n in baseline.items()
            ):
                time.sleep(0.15)
            self.assertTrue(
                all(db("beats")[a] > n for a, n in baseline.items()),
                "idle gateways must keep both avatars online without workers",
            )
            db("dropEvents")
            worker(homes[0], "lost-reply")
            until(lambda: db("lostEvents") > 0)
            stop(a)
            db("restoreEvents")
            db("dropRotation")
            a = gateway(homes[0])
            worker(homes[0], "after-restart")
            until(lambda: len(actions()) >= 7)
            self.assertEqual(
                len(actions()), 7
            )  # lost committed batch was replayed, not duplicated
            self.assertEqual(roster, db("roster"))
            self.assertEqual(db("polls"), 0)
            self.assertNotIn("PRIVATE-", json.dumps(db("events")))
            stop(a)
            stop(b)
            prior = db("deniedRotations")
            db("revoke")
            blocked = gateway(homes[0])
            until(lambda: db("deniedRotations") >= prior + 2)
            stop(blocked)
            self.assertEqual(db("roster"), roster)  # no silent replacement enrollment


if __name__ == "__main__":
    if len(sys.argv) > 1:
        process(sys.argv[1])
    else:
        unittest.main()
