import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "lib"))
import monitor  # noqa: E402

NOW = 1796130000.0


class MonitorTest(unittest.TestCase):
    def test_task_states_projects_and_window(self):
        js = {"jobs": {
            "a": {"short": "a1", "label": "ai: fix", "project": "ai (repo x)", "agentId": "devops", "spawnedAt": (NOW - 600) * 1000,
                  "endedAt": (NOW - 60) * 1000, "outcome": "ok", "status": "ended", "usedTokens": 1200, "model": "anthropic/claude-sonnet-5-5", "items": ["x1"]},
            "b": {"short": "b1", "label": "team: probe", "agentId": "qa", "spawnedAt": (NOW - 300) * 1000, "status": "running"},
            "c": {"short": "c1", "label": "ai: old", "project": "ai", "agentId": "qa", "spawnedAt": (NOW - 30 * 86400) * 1000, "endedAt": 1, "outcome": "ok"},
            "d": {"short": "d1", "label": "ai: x", "project": "ai", "agentId": "qa", "spawnedAt": (NOW - 100) * 1000, "endedAt": NOW * 1000, "outcome": "killed"},
        }}
        rows = {r["id"]: r for r in monitor.jobs_of(js, NOW)}
        self.assertEqual(set(rows), {"a1", "b1", "c1", "d1"})         # every task, for the "All" range
        self.assertEqual(rows["c1"]["brief"], "")                     # texts only for the last 14 days
        self.assertEqual((rows["a1"]["state"], rows["a1"]["project"], rows["a1"]["model"], rows["a1"]["tokens"]), ("done", "ai", "sonnet-5-5", 1200))
        self.assertEqual((rows["b1"]["state"], rows["b1"]["project"]), ("running", "team"))
        self.assertEqual(rows["d1"]["state"], "killed")

    def test_items_keep_status_history_and_the_owner_step(self):
        it = [{"id": "x1", "project": "ai", "title": "T", "status": "blocked", "owner": "devops", "note": "owner: approve the merge",
               "updated_ts": "2026-12-01T10:00:00+00:00",
               "history": [{"to": "in_progress", "ts": "2026-12-01T08:00:00+00:00"}, {"to": "blocked", "ts": "2026-12-01T10:00:00+00:00", "note": "owner: approve the merge"}]}]
        r = monitor.items_of(it)[0]
        self.assertEqual(r["agent"], "devops")
        self.assertEqual([s for s, _ in r["history"]], ["in_progress", "blocked"])
        self.assertTrue(r["ask"].startswith("owner:"))
        self.assertEqual(r["since"], r["history"][-1][1])

    def test_publish_writes_the_page_and_the_data(self):
        with tempfile.TemporaryDirectory() as d:
            p = monitor.publish(d, {"generated": 1, "jobs": [], "items": []})
            self.assertEqual(json.loads(Path(p).read_text())["generated"], 1)
            for f in monitor.ASSET_FILES:
                self.assertTrue((Path(d) / f).exists())
            for f in monitor.VILLAGE_FILES:
                self.assertTrue((Path(d) / "village" / f).exists())
            self.assertNotIn("village.js?v=1", (Path(d) / "village" / "index.html").read_text())

    def test_server_health_has_the_town_hall_numbers(self):
        s = monitor.server(NOW)
        for k in ("load", "cores", "mem", "disk", "gateway_since", "gateway_mem", "events"):
            self.assertIn(k, s)
        m = monitor.STABILITY_RE.match("openclaw-stability-2026-12-01T07-51-52-863Z-3437131-gateway.stop_close_failed.json")
        self.assertEqual((m.group(1), m.group(2), m.group(5)), ("2026-12-01", "07", "stop_close_failed"))


if __name__ == "__main__":
    unittest.main()
