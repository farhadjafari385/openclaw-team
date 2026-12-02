"""The daily budget guard (owner 2026-11-28): stop well before 14 points of the weekly limit a day, more only with the
owner's OK. No network, no AI, no systemd: every outside call is faked."""
import datetime as dt
import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
import pace_guard as pg  # noqa: E402


def utc(h, m=0, day=28):
    return dt.datetime(2026, 11, day, h, m, tzinfo=dt.timezone.utc).timestamp()


RESETS = "2026-12-05T01:59:59.962632+00:00"   # the week of 2026-11-28 02:00 UTC
CFG = dict(pg.DEFAULTS)


class FakeDeps:
    def __init__(self, tmp, usage=None, calls=50, active=True):
        self.state_path, self.hold_path, self.stop_path = Path(tmp) / "pace.json", Path(tmp) / "budget-hold.json", Path(tmp) / "budget-stop"
        self.usage, self.calls, self.active = usage, calls, active
        self.events = []

    def read_usage(self):
        if isinstance(self.usage, Exception):
            raise self.usage
        return self.usage

    def count_calls(self, since=None, now=None):
        return {"total": self.calls, "by_agent": [("coordinator", self.calls, "opus")]}

    def task_counts(self, start):
        return {"started": 10, "killed": 0, "failed": 1, "running": 2}

    def gateway_active(self):
        return self.active

    def notify(self, text, topic=None):
        self.events.append(("notify", text))
        return True

    def stop_gateway(self):
        self.events.append(("stop_gateway", self.stop_path.exists()))   # the flag must already be there
        self.active = False
        return True

    def start_gateway(self):
        self.events.append(("start_gateway", self.stop_path.exists()))
        self.active = True
        return True


def usage(week, five=10):
    return {"week": float(week), "five": five, "resets_at": RESETS}


def quiet(*a, **k):
    pass


class PureParts(unittest.TestCase):
    def test_day_start_is_the_last_0200_utc(self):
        self.assertEqual(pg.day_start(utc(15, 30), 2), utc(2))
        self.assertEqual(pg.day_start(utc(1, 30, day=29), 2), utc(2))
        self.assertEqual(pg.day_start(utc(2, 0, day=29), 2), utc(2, day=29))

    def test_the_owners_day_starts_at_2130_amsterdam(self):
        cfg = dict(CFG, day_start_local="21:30", day_tz="Europe/Amsterdam")
        self.assertEqual(pg.cfg_day_start(utc(20, 45), cfg), utc(20, 30))            # winter: 21:30 CET = 20:30 UTC
        self.assertEqual(pg.cfg_day_start(utc(10, 0, day=29), cfg), utc(20, 30))
        self.assertEqual(pg.cfg_day_start(utc(20, 29, day=29), cfg), utc(20, 30))
        summer = dt.datetime(2027, 6, 1, 19, 45, tzinfo=dt.timezone.utc).timestamp()
        self.assertEqual(pg.cfg_day_start(summer, cfg), dt.datetime(2027, 6, 1, 19, 30, tzinfo=dt.timezone.utc).timestamp())   # 21:30 CEST

    def test_a_weekly_reset_inside_the_day_keeps_what_the_day_used(self):
        cfg = dict(CFG, day_start_local="21:30", day_tz="Europe/Amsterdam")
        deps = FakeDeps(tempfile.mkdtemp(), {"week": 90.0, "five": 5, "resets_at": "2026-12-05T02:00:00+00:00"})
        pg.run_once(cfg, deps, now=dt.datetime(2026, 12, 4, 20, 35, tzinfo=dt.timezone.utc).timestamp(), log=quiet)
        deps.usage = {"week": 95.0, "five": 5, "resets_at": "2026-12-05T02:00:00+00:00"}
        pg.run_once(cfg, deps, now=dt.datetime(2026, 12, 5, 1, 55, tzinfo=dt.timezone.utc).timestamp(), log=quiet)
        deps.usage = {"week": 1.0, "five": 5, "resets_at": "2026-12-12T02:00:00+00:00"}
        _, d = pg.run_once(cfg, deps, now=dt.datetime(2026, 12, 5, 2, 30, tzinfo=dt.timezone.utc).timestamp(), log=quiet)
        self.assertEqual(d["used"], 6.0)   # 5 before the reset + 1 after

    def test_base_is_zero_on_the_weekly_reset_day_and_the_day_start_reading_otherwise(self):
        self.assertEqual(pg.base_for_day([[utc(3), 2.0]], utc(2), pg.week_start(RESETS)), 0.0)
        samples = [[utc(1, 55, day=29), 17.0], [utc(2, 5, day=29), 18.0], [utc(5, day=29), 22.0]]
        self.assertEqual(pg.base_for_day(samples, utc(2, day=29), pg.week_start(RESETS)), 17.0)
        self.assertIsNone(pg.base_for_day([], utc(2, day=29), None))
        # blind around 02:00: the last reading before the day, so the gap counts as today's (stricter)
        gap = [[utc(22, day=28), 30.0], [utc(11, day=29), 35.0]]
        self.assertEqual(pg.base_for_day(gap, utc(2, day=29), pg.week_start(RESETS)), 30.0)

    def test_rate_needs_a_long_enough_span(self):
        self.assertIsNone(pg.rate_per_hour([[utc(10), 5.0], [utc(10, 20), 6.0]], utc(10, 20), 60, 40))
        self.assertAlmostEqual(pg.rate_per_hour([[utc(10), 5.0], [utc(11), 7.0]], utc(11), 60, 40), 2.0)

    def test_replay_of_2026_11_28_would_have_held_by_0500_and_stopped_by_0700(self):
        # Real readings of that day (team-usage.json): 0 at 02:03 ... 12 at 11:09, 17 at 13:43. Interpolated every 5 min
        # at the measured average speed of about 1.45 points an hour, in whole points as the meter shows them.
        day = {"start": utc(2), "base": 0.0, "allow": []}
        samples, first = [], {}
        t = utc(2, 5)
        while t <= utc(13, 45):
            samples.append([t, float(int((t - utc(2)) / 3600 * 1.45)), 20])
            d = pg.decide(samples, day, CFG, t, calls_hour=340)
            first.setdefault(d["level"], t)
            t += 300
        self.assertLess(first["hold"], utc(5))    # the speed of the last hour would pass 14 by the day's end
        self.assertLess(first["stop"], utc(8, 30))    # 9 points (or 14 within 3 h at that speed)
        self.assertNotIn("ok", {pg.decide(samples, day, CFG, utc(13, 45), calls_hour=340)["level"]})

    def test_a_quiet_day_stays_ok(self):
        day = {"start": utc(2), "base": 0.0, "allow": []}
        samples = [[utc(2) + i * 300, float(int(i * 300 / 3600 * 0.4)), 5] for i in range(1, 120)]
        self.assertEqual(pg.decide(samples, day, CFG, samples[-1][0], calls_hour=120)["level"], "ok")

    def test_the_runaway_fuse_and_blindness(self):
        day = {"start": utc(2), "base": 0.0, "allow": []}
        s = [[utc(4), 1.0, 5]]
        self.assertEqual(pg.decide(s, day, CFG, utc(4), calls_hour=650)["level"], "hold")
        self.assertEqual(pg.decide(s, day, CFG, utc(4), calls_hour=950)["level"], "stop")
        # blind: a hold only while the team is busy, never a stop on that alone
        self.assertEqual(pg.decide(s, day, CFG, utc(4), calls_hour=150, blind_minutes=35)["level"], "hold")
        self.assertEqual(pg.decide(s, day, CFG, utc(4), calls_hour=150, blind_minutes=300)["level"], "hold")
        self.assertEqual(pg.decide(s, day, CFG, utc(4), calls_hour=10, blind_minutes=300)["level"], "ok")
        self.assertEqual(pg.decide(s, day, CFG, utc(4), calls_hour=0, blind_minutes=95, gateway_active=False)["level"], "ok")

    def test_one_meter_step_is_not_a_speed(self):
        day = {"start": utc(2), "base": 0.0, "allow": []}
        s = [[utc(8), 3.0, 5], [utc(9, 40), 4.0, 5]]   # one whole-point step in 100 minutes
        self.assertEqual(pg.decide(s, day, CFG, utc(9, 40), calls_hour=100)["level"], "ok")

    def test_a_one_point_allow_is_usable(self):
        day = {"start": utc(2), "base": 0.0, "allow": [{"points": 1, "until_used": 19.0}]}
        self.assertEqual(pg.decide([[utc(15), 18.0, 5]], day, CFG, utc(15), calls_hour=100)["level"], "ok")
        self.assertEqual(pg.decide([[utc(16), 19.0, 5]], day, CFG, utc(16), calls_hour=100)["level"], "stop")

    def test_the_owners_permission_sets_an_absolute_stop(self):
        day = {"start": utc(2), "base": 0.0, "allow": [{"points": 2, "until_used": 20.0, "reason": "trial"}]}
        s = [[utc(15), 18.0, 30], [utc(16), 18.0, 30]]
        self.assertEqual(pg.decide(s, day, CFG, utc(16), calls_hour=100)["level"], "ok")
        s.append([utc(16, 30), 19.0, 30])
        self.assertEqual(pg.decide(s, day, CFG, utc(16, 30), calls_hour=100)["level"], "hold")
        s.append([utc(17), 20.0, 30])
        self.assertEqual(pg.decide(s, day, CFG, utc(17), calls_hour=100)["level"], "stop")

    def test_report_is_plain_and_has_no_secrets(self):
        d = pg.decide([[utc(9), 9.0, 40], [utc(10), 11.0, 45]], {"start": utc(2), "base": 0.0, "allow": []}, CFG, utc(10), calls_hour=300)
        text = pg.report_text("stop", d, utc(10), {"total": 300, "by_agent": [("coordinator", 120, "opus")]}, {"started": 9, "killed": 0, "failed": 1, "running": 2})
        self.assertIn("Team STOPPED", text)
        self.assertIn("11 of 14 points", text)
        self.assertIn("coordinator 120 (opus)", text)
        self.assertIn("pace allow", text)
        self.assertNotIn("Bearer", text)
        self.assertLess(len(text), 4000)


class Runs(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()

    def test_stop_reports_and_holds_all_day_but_keeps_the_gateway_for_the_owners_chat(self):
        # owner 2026-12-01: "keep my chat alive to the orc ... but not drain tokens"
        deps = FakeDeps(self.tmp, usage(18))
        deps.active = True
        level, _ = pg.run_once(CFG, deps, now=utc(15), log=quiet)
        self.assertEqual(level, "stop")
        self.assertEqual([e[0] for e in deps.events], ["notify"])           # no gateway stop
        self.assertIn("Team STOPPED for today", deps.events[0][1])
        self.assertIn("chat with the coordinator stays on", deps.events[0][1])
        self.assertTrue(deps.hold_path.exists(), "no new tasks")
        self.assertFalse(deps.stop_path.exists(), "no lock on the gateway")
        self.assertEqual(json.loads(deps.hold_path.read_text())["level"], "stop")
        # the next runs of the same day: still stopped and held, no second message, gateway untouched
        deps.events.clear()
        for t in (utc(15, 5), utc(15, 10), utc(19)):
            deps.usage = usage(18 if t < utc(19) else 17)                   # even when the numbers drop, a stop lasts the day
            self.assertEqual(pg.run_once(CFG, deps, now=t, log=quiet)[0], "stop")
            self.assertTrue(deps.hold_path.exists())
        self.assertEqual(deps.events, [])

    def test_an_old_stop_lock_is_removed_and_the_chat_comes_back(self):
        deps = FakeDeps(self.tmp, usage(18))
        pg.run_once(CFG, deps, now=utc(15), log=quiet)
        deps.stop_path.write_text("{}")                                      # left by the old stop, gateway down
        deps.active = False
        deps.events.clear()
        self.assertEqual(pg.run_once(CFG, deps, now=utc(15, 5), log=quiet)[0], "stop")
        self.assertFalse(deps.stop_path.exists())
        self.assertEqual([e[0] for e in deps.events], ["start_gateway"])
        self.assertTrue(deps.hold_path.exists())

    def test_a_new_day_lifts_the_stop_and_starts_the_team(self):
        # owner 2026-11-30: "it should auto resume on new day"
        deps = FakeDeps(self.tmp, usage(18))
        self.assertEqual(pg.run_once(CFG, deps, now=utc(15), log=quiet)[0], "stop")
        deps.events.clear()
        deps.usage = usage(19)
        self.assertEqual(pg.run_once(CFG, deps, now=utc(3, day=29), log=quiet)[0], "ok")
        self.assertFalse(deps.stop_path.exists())
        self.assertEqual([e[0] for e in deps.events], ["notify"])     # the gateway stayed up through the stop
        self.assertIn("New budget day", deps.events[0][1])
        deps.events.clear()
        self.assertEqual(pg.run_once(CFG, deps, now=utc(3, 5, day=29), log=quiet)[0], "ok")
        self.assertEqual(deps.events, [])                          # started once, told once
        deps.usage = usage(19 + 9)
        self.assertEqual(pg.run_once(CFG, deps, now=utc(9, day=29), log=quiet)[0], "stop")   # the new day's own 9-point stop


    def test_allow_needs_points_and_a_reason_then_lifts_and_starts(self):
        deps = FakeDeps(self.tmp, usage(18))
        pg.run_once(CFG, deps, now=utc(15), log=quiet)
        with self.assertRaises(SystemExit):
            pg.allow(2, "", deps, CFG, now=utc(15, 1), log=quiet)
        with self.assertRaises(SystemExit):
            pg.allow(0, "a good long reason", deps, CFG, now=utc(15, 1), log=quiet)
        deps.events.clear()
        until = pg.allow(2, "trial of the fixes, 3 tasks, owner said go", deps, CFG, now=utc(15, 2), log=quiet)
        self.assertEqual(until, 20.0)
        self.assertFalse(deps.stop_path.exists() or deps.hold_path.exists())
        self.assertEqual([e[0] for e in deps.events], ["notify"])     # the gateway stayed up through the stop
        self.assertIn("allowed 2 more points", deps.events[0][1])
        # within the allowance it runs; at the allowance it stops again
        deps.events.clear()
        self.assertEqual(pg.run_once(CFG, deps, now=utc(15, 7), log=quiet)[0], "ok")
        deps.usage = usage(20)
        self.assertEqual(pg.run_once(CFG, deps, now=utc(16), log=quiet)[0], "stop")
        self.assertEqual([e[0] for e in deps.events], ["notify"])

    def test_hold_writes_an_expiring_hold_and_releases_after_two_quiet_runs(self):
        deps = FakeDeps(self.tmp, usage(1), calls=650)
        state_day = None
        self.assertEqual(pg.run_once(CFG, deps, now=utc(4), log=quiet)[0], "hold")
        hold = json.loads(deps.hold_path.read_text())
        self.assertEqual(hold["until"], int((utc(4) + 20 * 60) * 1000))
        self.assertEqual(len([e for e in deps.events if e[0] == "notify"]), 1)
        deps.calls = 100
        self.assertEqual(pg.run_once(CFG, deps, now=utc(4, 5), log=quiet)[0], "hold")   # one quiet run is not enough
        self.assertEqual(pg.run_once(CFG, deps, now=utc(4, 10), log=quiet)[0], "ok")
        self.assertFalse(deps.hold_path.exists())
        self.assertIsNone(state_day)

    def test_dry_run_changes_nothing(self):
        deps = FakeDeps(self.tmp, usage(18))
        out = []
        pg.run_once(CFG, deps, now=utc(15), dry=True, log=out.append)
        self.assertEqual(deps.events, [])
        self.assertFalse(deps.stop_path.exists() or deps.hold_path.exists() or deps.state_path.exists())
        self.assertIn("Team STOPPED", out[-1])

    def test_unreadable_usage_never_crashes_and_never_stops(self):
        deps = FakeDeps(self.tmp, RuntimeError("HTTP Error 429"), calls=150)
        self.assertEqual(pg.run_once(CFG, deps, now=utc(4), log=quiet)[0], "ok")
        self.assertEqual(pg.run_once(CFG, deps, now=utc(4, 35), log=quiet)[0], "hold")   # blind 35 min, team busy
        self.assertEqual(pg.run_once(CFG, deps, now=utc(9), log=quiet)[0], "hold")       # still only a hold
        self.assertFalse(deps.stop_path.exists())
        deps.active = False                                                               # team down: blindness is forgotten
        pg.run_once(CFG, deps, now=utc(9, 5), log=quiet)
        deps.active, deps.calls = True, 150
        self.assertEqual(pg.run_once(CFG, deps, now=utc(9, 10), log=quiet)[0], "ok")     # second quiet run; blind counts from 0 again
        self.assertEqual(pg.run_once(CFG, deps, now=utc(9, 45), log=quiet)[0], "hold")   # 35 min blind and busy again

    def test_expired_login_is_seen_without_a_network_call(self):
        cred = Path(self.tmp) / "cred.json"
        cred.write_text(json.dumps({"claudeAiOauth": {"accessToken": "x", "expiresAt": 1000}}))
        with self.assertRaises(RuntimeError) as e:
            pg.read_usage(cred)
        self.assertIn("expired", str(e.exception))

    def test_the_base_follows_a_meter_reset_inside_the_day(self):
        deps = FakeDeps(self.tmp, {"week": 95.0, "five": 10, "resets_at": "2026-11-29T02:00:00+00:00"})
        pg.run_once(CFG, deps, now=utc(2, 2, day=29), log=quiet)   # a stale reading of the old week at the day's start
        deps.usage = {"week": 5.0, "five": 10, "resets_at": "2026-12-06T02:00:00+00:00"}
        _, d = pg.run_once(CFG, deps, now=utc(4, day=29), log=quiet)
        self.assertEqual(d["used"], 5.0)
        deps.usage = {"week": 12.0, "five": 10, "resets_at": "2026-12-06T02:00:00+00:00"}
        self.assertEqual(pg.run_once(CFG, deps, now=utc(9, day=29), log=quiet)[0], "stop")

    def test_resume_lifts_a_stop_without_extra_points(self):
        deps = FakeDeps(self.tmp, usage(18))
        pg.run_once(CFG, deps, now=utc(15), log=quiet)            # today: over the limit, stopped
        deps.events.clear()
        pg.resume(deps, CFG, now=utc(2, 10, day=29), log=quiet)   # next day, the owner says go
        self.assertFalse(deps.stop_path.exists())
        self.assertEqual([e[0] for e in deps.events], ["notify"])     # the gateway stayed up through the stop
        deps.usage = usage(19)                                     # the first reading of the new day is its base
        self.assertEqual(pg.run_once(CFG, deps, now=utc(2, 15, day=29), log=quiet)[0], "ok")
        deps.usage = usage(19 + 9)
        self.assertEqual(pg.run_once(CFG, deps, now=utc(9, day=29), log=quiet)[0], "stop")   # the normal 9-point stop

    def test_allow_with_no_reading_at_all_needs_the_owners_week_now(self):
        deps = FakeDeps(self.tmp, RuntimeError("the Claude login token has expired"))
        with self.assertRaises(SystemExit) as e:
            pg.allow(2, "trial of the fixes, owner said go", deps, CFG, now=utc(15, 50), log=quiet)
        self.assertIn("--week-now", str(e.exception))
        until = pg.allow(2, "trial of the fixes, owner said go", deps, CFG, now=utc(15, 50), log=quiet, week_now=19)
        self.assertEqual(until, 21.0)   # today began at the weekly reset: base 0

    def test_allow_works_from_the_last_reading_when_the_usage_cannot_be_read(self):
        deps = FakeDeps(self.tmp, usage(18))
        pg.run_once(CFG, deps, now=utc(15), log=quiet)
        deps.usage = RuntimeError("HTTP Error 401")
        until = pg.allow(2, "trial of the fixes, owner said go", deps, CFG, now=utc(15, 10), log=quiet)
        self.assertEqual(until, 20.0)
        self.assertFalse(deps.stop_path.exists())


if __name__ == "__main__":
    unittest.main()


class OwnerLimits(unittest.TestCase):
    """owner 2026-12-02: change the daily limits by hand (team pace limits / the village Settings) and they take effect."""

    def test_own_limits_win_over_team_toml_and_a_broken_file_never_loosens(self):
        with tempfile.TemporaryDirectory() as tmp:
            p = Path(tmp) / "limits.json"
            self.assertEqual(pg.config({}, p)["cap_points"], 14)
            p.write_text(json.dumps({"cap_points": 20, "warn_points": 6, "hold_points": 9, "stop_points": 12}))
            c = pg.config({"pace_guard": {"cap_points": 14}}, p)
            self.assertEqual((c["cap_points"], c["stop_points"]), (20, 12))
            p.write_text(json.dumps({"cap_points": 20, "warn_points": 15, "hold_points": 9, "stop_points": 12}))
            self.assertEqual(pg.config({}, p)["cap_points"], 14)
            p.write_text("not json")
            self.assertEqual(pg.config({}, p)["stop_points"], 9)

    def test_set_limits_validates_writes_and_resets(self):
        with tempfile.TemporaryDirectory() as tmp:
            p, deps = Path(tmp) / "limits.json", FakeDeps(tmp)
            deps.notify = lambda text, topic=None: deps.events.append(text) or True
            new = pg.set_limits({"cap_points": 18, "stop_points": 12}, dict(CFG), deps, path=p, log=lambda *_: None)
            self.assertEqual(new["cap_points"], 18)
            self.assertEqual(pg.read_limits(p)["stop_points"], 12)
            with self.assertRaises(SystemExit):
                pg.set_limits({"warn_points": 50}, dict(CFG), deps, path=p, log=lambda *_: None)
            self.assertEqual(pg.read_limits(p)["warn_points"], 5)
            pg.set_limits({}, dict(CFG), deps, path=p, reset=True, log=lambda *_: None)
            self.assertFalse(p.exists())
            self.assertTrue(any("budget limits" in e for e in deps.events))
