"""Daily budget guard (owner 2026-11-28): the team may use at most 14 points of the Claude plan's weekly limit in a day,
and more only with the owner's permission ("tell me why and a real need"). Code only, no AI. A 5-minute timer runs
`team pace`.

The day starts at day_start_hour_utc (02:00 UTC, the hour the weekly limit resets). used = weekly % now - weekly %
at the day's start. Levels, each reported to the owner in Telegram once:
  warn  report only
  hold  no new tasks: budget-hold.json, which the token-guard plugin reads (running tasks finish; the owner's chat works)
  stop  report first, then the same hold for the rest of the day: no new tasks; the gateway stays up, so the
        owner's chat with the coordinator always works (owner 2026-12-01: "keep my chat alive to the orc ... but not
        drain tokens"). Until 2026-12-01 a stop shut the gateway down, which silenced the owner's chat too. The first
        run of a new day lifts it (owner 2026-11-30: "it should auto resume on new day").
It stops well before 14: at 9 points, or earlier when the speed of the last hour would reach 14 within 3 hours, or
when the team makes runaway numbers of Claude calls (the meter moves in whole points and lags). Within the day only
the owner lifts a stop or allows more: `team pace allow --points N --reason "..."` (agents are refused by the token guard).
Laptop sessions on the same Claude account count too: the meter cannot tell them apart.
"""
import datetime
import fcntl
import json
import os
import subprocess
import time
import urllib.request
from pathlib import Path

HOME = Path.home()
STATE_DIR = HOME / ".openclaw" / "token-guard-state"
STATE = STATE_DIR / "pace-guard.json"
HOLD = STATE_DIR / "budget-hold.json"
STOP = STATE_DIR / "budget-stop"
# The owner's own daily limits (owner 2026-12-02: "change the energy manually and it should take effect"). Set with
# `team pace limits` or the village Settings; they win over team.toml [pace_guard] until reset.
LIMITS = Path(os.environ.get("OPENCLAW_PACE_LIMITS") or (HOME / ".config" / "openclaw-team" / "pace-limits.json"))
LIMIT_KEYS = ("cap_points", "warn_points", "hold_points", "stop_points")
JOBS = STATE_DIR / "jobs.json"
CREDENTIALS = HOME / ".claude" / ".credentials.json"
PROJECTS = HOME / ".claude" / "projects"
USAGE_URL = "https://api.anthropic.com/api/oauth/usage"
LEVELS = ("ok", "warn", "hold", "stop")
WEEK_S = 7 * 86400

DEFAULTS = {
    "enabled": True,
    "day_start_hour_utc": 2,
    "day_start_local": "",        # "HH:MM" in day_tz; when set it wins over day_start_hour_utc (owner 2026-11-28: 21:30 Amsterdam)
    "day_tz": "",
    "cap_points": 14,             # the owner's daily limit, in points of the weekly limit
    "warn_points": 5,
    "hold_points": 7,
    "stop_points": 9,             # "much before" 14 (owner 2026-11-28)
    "stop_horizon_hours": 3,      # stop when the last hour's speed would reach the cap within this many hours
    "min_points_for_projection": 3,
    "rate_window_minutes": 120,   # the meter moves in whole points: one step in an hour is not a speed
    "min_rate_span_minutes": 90,
    "min_rate_points": 2,         # a projection needs at least this rise inside the window
    "calls_hour_hold": 600,       # runaway fuses on team Claude calls in the last hour (2026-11-28: average ~340, peak 515, 5 tasks)
    "calls_hour_stop": 900,
    "blind_hold_minutes": 30,     # the usage cannot be read while the team is busy: hold (never a stop on that alone)
    "blind_busy_calls": 100,      # "busy" = at least this many team calls in the last hour
    "hold_refresh_minutes": 20,   # the hold file expires by itself if this guard stops running
    "release_runs": 2,            # a hold ends after this many runs in a row below it
    "keep_samples_hours": 48,
    "topic": 0,                   # 0 = the team's system topic
}


def config(team, limits_path=None):
    raw = dict(team.get("pace_guard", {}) or {})
    cfg = dict(DEFAULTS)
    for k, v in raw.items():
        if k in DEFAULTS:
            cfg[k] = type(DEFAULTS[k])(v) if not isinstance(DEFAULTS[k], bool) else bool(v)
    own = read_limits(limits_path or LIMITS)
    if own:
        cfg.update(own)
    return cfg


def check_limits(d):
    """warn <= hold <= stop <= cap, all above 0 and at most 100 points of the weekly limit; returns an error or None."""
    try:
        v = {k: float(d[k]) for k in LIMIT_KEYS}
    except (KeyError, TypeError, ValueError):
        return "every limit must be a number: " + ", ".join(LIMIT_KEYS)
    if not all(0 < x <= 100 for x in v.values()):
        return "limits must be above 0 and at most 100 points"
    if not v["warn_points"] <= v["hold_points"] <= v["stop_points"] <= v["cap_points"]:
        return "the order must be warn <= hold <= stop <= cap"
    return None


def read_limits(path):
    try:
        d = json.loads(Path(path).read_text())
    except (OSError, ValueError):
        return None
    if not isinstance(d, dict) or check_limits(d):
        return None   # a broken file never loosens the guard: team.toml's limits stay
    return {k: float(d[k]) for k in LIMIT_KEYS}


def set_limits(values, cfg, deps, path=None, reset=False, log=print):
    """The owner's new daily limits (any of cap/warn/hold/stop); --reset goes back to team.toml's."""
    path = Path(path or LIMITS)
    if reset:
        try:
            path.unlink()
        except FileNotFoundError:
            pass
        deps.notify("⚙️ The owner reset the daily budget limits to the team defaults.", int(cfg["topic"]) or None)
        log("team pace limits: back to team.toml")
        return None
    new = {k: float(values[k]) if values.get(k) is not None else float(cfg[k]) for k in LIMIT_KEYS}
    err = check_limits(new)
    if err:
        raise SystemExit(f"team pace limits: {err}. Nothing changed.")
    path.parent.mkdir(parents=True, exist_ok=True)
    write_json(path, {**new, "at": int(time.time()), "by": "owner"})
    deps.notify(f"⚙️ The owner set today's budget limits: warn {new['warn_points']:g}, hold {new['hold_points']:g}, "
                f"stop {new['stop_points']:g} of {new['cap_points']:g} points. The next guard run (within 5 minutes) uses them.",
                int(cfg["topic"]) or None)
    log("team pace limits: " + json.dumps(new))
    return new


def limits_text(cfg):
    return f"warn {cfg['warn_points']:g}, hold {cfg['hold_points']:g}, stop {cfg['stop_points']:g} of {cfg['cap_points']:g} points"


# ---------------------------------------------------------------- pure parts (unit-tested)

def day_start(now, hour, minute=0, tz=None):
    """The last day start (hour:minute in tz, UTC when tz is empty) at or before now."""
    zone = datetime.timezone.utc
    if tz:
        from zoneinfo import ZoneInfo
        zone = ZoneInfo(tz)
    d = datetime.datetime.fromtimestamp(now, zone)
    start = d.replace(hour=hour, minute=minute, second=0, microsecond=0)
    if start > d:
        start = (start - datetime.timedelta(days=1)).replace(hour=hour, minute=minute)
    return start.timestamp()


def cfg_day_start(now, cfg):
    if cfg.get("day_start_local"):
        h, m = (int(x) for x in str(cfg["day_start_local"]).split(":"))
        return day_start(now, h, m, cfg.get("day_tz") or None)
    return day_start(now, int(cfg["day_start_hour_utc"]))


def week_start(resets_at):
    try:
        return datetime.datetime.fromisoformat(str(resets_at).replace("Z", "+00:00")).timestamp() - WEEK_S
    except (TypeError, ValueError):
        return None


def base_for_day(samples, start, wstart=None):
    """Weekly % at the day's start. Within a week the meter only grows, so the smallest reading from just before the
    day's start on is the base. A day that begins with the weekly reset starts at 0."""
    if wstart is not None and abs(wstart - start) <= 1800:
        return 0.0
    near = [s[1] for s in samples if start - 600 <= s[0] <= start + 1800 and s[1] is not None]
    if near:
        return float(min(near))
    # No reading around the day's start (the guard was blind: a team down overnight lets the login expire). The last
    # reading before the day counts the gap as today's use: stricter, never laxer.
    before = [s for s in samples if start - 36 * 3600 <= s[0] < start - 600 and s[1] is not None]
    if before:
        return float(before[-1][1])
    after = [s[1] for s in samples if s[0] > start + 1800 and s[1] is not None]
    return float(min(after)) if after else None


def rate_per_hour(samples, now, window_min, min_span_min, min_points=0):
    win = [s for s in samples if s[0] >= now - window_min * 60 and s[1] is not None]
    if len(win) < 2:
        return None
    span = win[-1][0] - win[0][0]
    rise = win[-1][1] - win[0][1]
    if span < min_span_min * 60 or rise < min_points:
        return None
    return max(0.0, rise / (span / 3600.0))


def limits_for(day, cfg):
    """(warn, hold, stop, limit, projections). The owner's permission sets an absolute stop: used may reach it."""
    allows = [a for a in day.get("allow", []) if isinstance(a, dict) and a.get("until_used") is not None]
    if allows:
        top = max(allows, key=lambda a: float(a["until_used"]))
        s = float(top["until_used"])
        h = s - min(1.0, float(top.get("points") or 1) / 2)   # hold just before the owner's stop (a 1-point allow stays usable)
        return h, h, s, s, False
    return float(cfg["warn_points"]), float(cfg["hold_points"]), float(cfg["stop_points"]), float(cfg["cap_points"]), True


def decide(samples, day, cfg, now, calls_hour=None, blind_minutes=0.0, gateway_active=True):
    """The level the numbers call for, with its reasons. No I/O."""
    rank = {lv: i for i, lv in enumerate(LEVELS)}
    out = {"level": "ok", "reasons": []}

    def up(level, why):
        out["reasons"].append(why)
        if rank[level] > rank[out["level"]]:
            out["level"] = level

    warn, hold, stop, limit, projections = limits_for(day, cfg)
    last = next((s for s in reversed(samples) if s[1] is not None), None)
    base = day.get("base")
    # carry: what the day used before the weekly limit reset inside it
    used = None if base is None or last is None else max(0.0, float(last[1]) - float(base)) + float(day.get("carry", 0) or 0)
    rate = rate_per_hour(samples, now, cfg["rate_window_minutes"], cfg["min_rate_span_minutes"], cfg["min_rate_points"])
    hours_left = max(0.0, (day["start"] + 86400 - now) / 3600.0)
    eta = None
    if used is not None:
        if used >= stop:
            up("stop", f"{used:g} points of the weekly limit used today, the stop is at {stop:g}")
        elif used >= hold:
            up("hold", f"{used:g} points used today, new tasks wait from {hold:g} (stop at {stop:g})")
        elif used >= warn:
            up("warn", f"{used:g} points used today (new tasks wait at {hold:g}, stop at {stop:g})")
        if rate:
            eta = now + max(0.0, limit - used) / rate * 3600 if rate > 0 else None
        if projections and rate and used >= cfg["min_points_for_projection"]:
            if used + rate * cfg["stop_horizon_hours"] >= limit:
                up("stop", f"at {rate:.1f} points an hour the day's {limit:g} would be reached in {max(0.0, limit - used) / rate:.1f} h")
            elif used + rate * hours_left >= limit:
                up("hold", f"at {rate:.1f} points an hour the day would end at about {used + rate * hours_left:.0f} of {limit:g}")
    if calls_hour is not None:
        if calls_hour >= cfg["calls_hour_stop"]:
            up("stop", f"{calls_hour} team Claude calls in the last hour (runaway fuse at {cfg['calls_hour_stop']})")
        elif calls_hour >= cfg["calls_hour_hold"]:
            up("hold", f"{calls_hour} team Claude calls in the last hour (new tasks wait at {cfg['calls_hour_hold']})")
    busy = calls_hour is not None and calls_hour >= cfg["blind_busy_calls"]
    if gateway_active and busy and blind_minutes >= cfg["blind_hold_minutes"]:
        up("hold", f"the plan usage could not be read for {blind_minutes:.0f} minutes while the team is busy")
    out.update({"day_start": day["start"], "used": used, "base": base, "warn": warn, "hold": hold, "stop": stop, "limit": limit, "rate": rate,
                "eta": eta, "hours_left": hours_left, "week": last[1] if last else None, "five": last[2] if last else None})
    return out


def next_level(state, decision, cfg):
    """Hysteresis and latching: a stop stays until the owner lifts it or the day ends; a hold ends only after `release_runs` runs below."""
    prev = state.get("level", "ok")
    want = decision["level"]
    if state.get("stopped"):
        return "stop"
    rank = {lv: i for i, lv in enumerate(LEVELS)}
    if prev == "hold" and rank[want] < rank["hold"]:
        below = int(state.get("below_runs", 0)) + 1
        state["below_runs"] = below
        return want if below >= int(cfg["release_runs"]) else "hold"
    state["below_runs"] = 0
    return want


def fmt_utc(ts):
    return datetime.datetime.fromtimestamp(ts, datetime.timezone.utc).strftime("%H:%M UTC") if ts else "?"


def report_text(level, decision, now, calls=None, tasks=None, extra=""):
    head = {"warn": "⚠️ Team budget warning", "hold": "⏸️ Team HOLD: no new tasks", "stop": "⛔ Team STOPPED for today: no new tasks",
            "ok": "✅ Team budget"}[level]
    used, limit = decision.get("used"), decision.get("limit")
    lines = [f"{head} ({fmt_utc(now)})"]
    if used is not None:
        lines.append(f"Today: {used:g} of {limit:g} points of the weekly limit used since the day began ({fmt_utc(decision.get('day_start'))}) "
                     f"(week {decision.get('week')}%, 5-hour window {decision.get('five')}%).")
    else:
        lines.append("Today: the usage could not be read.")
    if decision.get("rate") is not None:
        r = decision["rate"]
        lines.append(f"Speed: {r:.1f} points an hour over the last hour" + (f"; at this speed {limit:g} is reached at {fmt_utc(decision['eta'])}." if decision.get("eta") and r > 0 else "."))
    if decision.get("reasons"):
        lines.append("Why: " + "; ".join(decision["reasons"][:4]) + ".")
    if calls:
        top = ", ".join(f"{a} {n}" + (f" ({m})" if m else "") for a, n, m in calls["by_agent"][:6])
        lines.append(f"Team Claude calls in the last hour: {calls['total']} ({top}).")
    if tasks:
        lines.append(f"Tasks today: {tasks['started']} started, {tasks['killed']} killed, {tasks['failed']} failed; running now: {tasks['running']}.")
    if level == "stop":
        lines.append("Running tasks finish; no new task starts today. Your chat with the coordinator stays on. The team works "
                     "again at the new day (21:30 Amsterdam), or now only with your OK: bin/team pace allow --points N --reason \"why\".")
    elif level == "hold":
        lines.append("Running tasks finish; new tasks wait. It lifts by itself when the numbers drop, or when the day resets.")
    lines.append("Note: Claude sessions on your laptop use the same account and count here too.")
    if extra:
        lines.append(extra)
    return "\n".join(lines)[:3900]


# ---------------------------------------------------------------- I/O

def read_usage(credentials=CREDENTIALS, timeout=20):
    oauth = json.loads(Path(credentials).read_text())["claudeAiOauth"]
    exp = oauth.get("expiresAt")
    if isinstance(exp, (int, float)) and exp / 1000 < time.time():
        raise RuntimeError("the Claude login token has expired (the next Claude CLI run renews it)")
    token = oauth["accessToken"]
    req = urllib.request.Request(USAGE_URL, headers={"Authorization": f"Bearer {token}", "anthropic-beta": "oauth-2025-04-20"})
    data = json.loads(urllib.request.urlopen(req, timeout=timeout).read())
    week = data.get("seven_day") or {}
    five = data.get("five_hour") or {}
    w = week.get("utilization")
    if not isinstance(w, (int, float)):
        raise ValueError("no weekly utilization in the answer")
    return {"week": float(w), "five": five.get("utilization"), "resets_at": week.get("resets_at")}


def count_calls(projects=PROJECTS, since=None, now=None, tail_bytes=16 << 20):
    """Team Claude calls since `since` (the agents' Claude CLI transcripts), by agent, with the main model."""
    now = now or time.time()
    since = since or now - 3600
    seen = set()
    by = {}
    for d in Path(projects).glob("*openclaw-workspace*"):
        agent = d.name.split("openclaw-workspace-")[-1] or d.name
        for f in d.glob("*.jsonl"):
            try:
                if f.stat().st_mtime < since:
                    continue
                with open(f, "rb") as fh:
                    size = fh.seek(0, 2)
                    fh.seek(max(0, size - tail_bytes))
                    chunk = fh.read().decode("utf-8", "ignore")
            except OSError:
                continue
            for line in chunk.splitlines():
                if '"usage"' not in line:
                    continue
                try:
                    m = json.loads(line)
                except ValueError:
                    continue
                msg = m.get("message") or {}
                if not msg.get("usage") or msg.get("id") in seen:
                    continue
                try:
                    ts = datetime.datetime.fromisoformat(str(m.get("timestamp", "")).replace("Z", "+00:00")).timestamp()
                except ValueError:
                    continue
                if ts < since:
                    continue
                seen.add(msg.get("id"))
                a = by.setdefault(agent, {"n": 0, "models": {}})
                a["n"] += 1
                model = str(msg.get("model") or "").replace("claude-", "").split("-")[0]
                a["models"][model] = a["models"].get(model, 0) + 1
    rows = sorted(((k, v["n"], max(v["models"], key=v["models"].get) if v["models"] else "") for k, v in by.items()), key=lambda r: -r[1])
    return {"total": sum(r[1] for r in rows), "by_agent": rows}


def task_counts(start, jobs_path=JOBS):
    try:
        jobs = (json.loads(Path(jobs_path).read_text()).get("jobs") or {}).values()
    except (OSError, ValueError):
        return None
    bad = {"failed", "error", "timeout", "lost"}
    t = {"started": 0, "killed": 0, "failed": 0, "running": 0}
    for j in jobs:
        if j.get("status") == "running":
            t["running"] += 1
        if (j.get("spawnedAt") or 0) / 1000 >= start:
            t["started"] += 1
            v = j.get("verdict") or j.get("outcome")
            t["killed"] += v == "killed"
            t["failed"] += v in bad
    return t


def gateway_active(run=subprocess.run):
    """Running, or on its way up (a start takes up to 15 minutes on this host): either must be stopped by a stop."""
    state = run(["systemctl", "--user", "is-active", "openclaw-gateway.service"], capture_output=True, text=True).stdout.strip()
    return state in ("active", "activating", "reloading")


def write_json(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(data, indent=1))
    os.replace(tmp, path)


def load_state(path=STATE):
    try:
        return json.loads(Path(path).read_text())
    except (OSError, ValueError):
        return {}


class Deps:
    """Everything that touches the world, replaceable in tests."""
    def __init__(self, team=None, notify=None):
        self.team = team
        self._notify = notify
        self.read_usage = read_usage
        self.count_calls = count_calls
        self.task_counts = task_counts
        self.gateway_active = gateway_active
        self.state_path, self.hold_path, self.stop_path = STATE, HOLD, STOP

    def notify(self, text, topic=None):
        return self._notify(text, topic) if self._notify else False

    def stop_gateway(self):
        try:
            return subprocess.run(["systemctl", "--user", "stop", "openclaw-gateway.service"], capture_output=True, text=True, timeout=400).returncode == 0
        except subprocess.TimeoutExpired:
            return False

    def start_gateway(self):
        try:
            return subprocess.run(["systemctl", "--user", "start", "--no-block", "openclaw-gateway.service"], capture_output=True, text=True, timeout=120).returncode == 0
        except subprocess.TimeoutExpired:
            return False


def run_once(cfg, deps, now=None, dry=False, log=print):
    """One guard run: read, decide, act. Returns (level, decision)."""
    now = now or time.time()
    state = load_state(deps.state_path)
    samples = [s for s in state.get("samples", []) if s[0] >= now - cfg["keep_samples_hours"] * 3600]
    start = cfg_day_start(now, cfg)
    usage, error = None, None
    try:
        usage = deps.read_usage()
    except Exception as e:  # noqa: BLE001 - any failure is "blind", never a crash
        error = str(e).replace("Bearer", "B***")[:160]
    if usage:
        samples.append([now, usage["week"], usage.get("five")])
        state["last_ok"] = now
        state["blind_since"] = None
    elif not state.get("blind_since"):
        state["blind_since"] = now
    day = state.get("day") or {}
    if day.get("start") != start:
        # A new day: the base is set again, and a stop from an earlier day is lifted (owner 2026-11-30).
        day = {"start": start, "base": None, "allow": []}
        if state.get("stopped") and float(state["stopped"].get("at") or 0) < start:
            state.update({"stopped": None, "level": "ok", "below_runs": 0, "new_day_resume": True})
            for f in (deps.stop_path, deps.hold_path):
                try:
                    f.unlink()
                except FileNotFoundError:
                    pass
    if day.get("base") is None:
        day["base"] = base_for_day(samples, start, week_start(usage.get("resets_at")) if usage else None)
        if day["base"] is not None:
            day["base_at"] = now
    elif usage and usage["week"] < float(day["base"]) - 0.5:
        # The meter went down: the weekly limit reset inside this day (the day starts at 21:30 Amsterdam, the week at
        # 02:00 UTC), or the day began on a stale reading. What the day used before the reset still counts.
        prev = next((s[1] for s in reversed(samples[:-1]) if s[1] is not None), None)
        ws = week_start(usage.get("resets_at"))
        if ws is not None and ws >= start - 1800:
            day["carry"] = float(day.get("carry", 0) or 0) + max(0.0, float(prev if prev is not None else day["base"]) - float(day["base"]))
            day["base"] = 0.0
        else:
            day["base"] = usage["week"]
        day["base_at"] = now
    active = deps.gateway_active()
    if not active:
        state["blind_since"] = None if not usage else state.get("blind_since")   # blind with the team down costs nothing
    blind = (now - state["blind_since"]) / 60 if state.get("blind_since") else 0.0
    allowed_at = max([float(a.get("at") or 0) for a in day.get("allow", [])] or [0.0])
    calls = deps.count_calls(since=max(now - 3600, allowed_at), now=now)
    decision = decide(samples, day, cfg, now, calls["total"] if calls else None, blind, active)
    level = next_level(state, decision, cfg)
    prev = state.get("level", "ok")
    tasks = deps.task_counts(start)
    log(f"team pace: {level} (wanted {decision['level']}); used {decision['used']} of {decision['limit']}, "
        f"rate {decision['rate']}, calls/h {calls['total'] if calls else '?'}, gateway {'up' if active else 'down'}"
        + (f"; usage read failed: {error}" if error else ""))
    if dry:
        log(report_text(level, decision, now, calls, tasks))
        return level, decision
    notified = state.setdefault("notified", {})
    rank = {lv: i for i, lv in enumerate(LEVELS)}
    # Hold: refreshed every run while it lasts; it expires by itself if this guard stops running.
    if rank[level] >= rank["hold"]:
        write_json(deps.hold_path, {"until": int((now + cfg["hold_refresh_minutes"] * 60) * 1000), "used": decision["used"],
                                   "cap": decision["limit"], "level": level, "why": "; ".join(decision["reasons"][:2])[:200], "at": int(now)})
    else:
        try:
            deps.hold_path.unlink()
        except FileNotFoundError:
            pass
    if level == "stop" and not state.get("stopped"):
        text = report_text("stop", decision, now, calls, tasks)
        sent = deps.notify(text, int(cfg["topic"]) or None)
        state["stopped"] = {"at": now, "used": decision["used"], "reasons": decision["reasons"], "notified": bool(sent)}
        notified["stop"] = now
    elif level in ("warn", "hold") and rank[level] > rank.get(prev, 0) and now - float(notified.get(level, 0)) > 3600:
        deps.notify(report_text(level, decision, now, calls, tasks), int(cfg["topic"]) or None)
        notified[level] = now
    if state.pop("new_day_resume", None) and level != "stop":
        started = deps.start_gateway() if not active else None
        log(f"team pace: new day, yesterday's budget stop lifted; gateway start: {started}")
        deps.notify("▶️ New budget day: yesterday's stop is lifted and the team starts again "
                    f"({limits_text(cfg)}).", int(cfg["topic"]) or None)
    if deps.stop_path.exists():
        # The old stop's lock on the gateway (a stop before 2026-12-01): remove it and bring the owner's chat back.
        deps.stop_path.unlink()
        if not active:
            started = deps.start_gateway()
            log(f"team pace: the old budget-stop lock removed; gateway start: {started}")
    state.update({"samples": samples, "day": day, "level": level, "last_run": now, "limits": {k: cfg[k] for k in LIMIT_KEYS},
                  "last_decision": {k: decision[k] for k in ("used", "limit", "rate", "reasons", "level")}})
    write_json(deps.state_path, state)
    return level, decision


def allow(points, reason, deps, cfg, now=None, start_gateway=True, who="owner", log=print, week_now=None):
    """The owner's permission: the team may use `points` more today (up to used-now + points), with the reason."""
    now = now or time.time()
    if not points or points <= 0:
        raise SystemExit("team pace allow: --points must be above 0")
    if not reason or len(reason.strip()) < 10:
        raise SystemExit("team pace allow: --reason must say why it is needed (at least 10 characters)")
    state = load_state(deps.state_path)
    try:
        usage = deps.read_usage()
    except Exception as e:  # noqa: BLE001 - the owner's own reading, else the last good one (at most 6 hours old)
        last = next((s for s in reversed(state.get("samples", [])) if s[1] is not None and s[0] >= now - 6 * 3600), None)
        if week_now is not None:
            usage = {"week": float(week_now), "five": None, "resets_at": None}
            log(f"team pace allow: usage unreadable here ({str(e)[:80]}); using the given weekly reading {float(week_now):g}%")
        elif last:
            usage = {"week": float(last[1]), "five": last[2], "resets_at": None}
            log(f"team pace allow: usage unreadable now ({str(e)[:80]}); using the reading from {fmt_utc(last[0])}")
        else:
            raise SystemExit(f"team pace allow: cannot read the usage here ({str(e)[:120]}) and there is no recent reading. "
                             "Give the weekly % shown on claude.ai or by Claude on the laptop: --week-now N. Nothing changed.")
    start = cfg_day_start(now, cfg)
    day = state.get("day") or {}
    if day.get("start") != start:
        day = {"start": start, "base": None, "allow": []}
    samples = state.get("samples", []) + ([[now, usage["week"], usage.get("five")]] if usage.get("resets_at") else [])
    if day.get("base") is None:
        day["base"] = base_for_day(samples, start, week_start(usage.get("resets_at")))
    used = max(0.0, usage["week"] - (day["base"] or 0.0)) + float(day.get("carry", 0) or 0)
    until = used + float(points)
    day.setdefault("allow", []).append({"points": float(points), "until_used": until, "reason": reason.strip()[:300], "at": now, "by": who})
    state.update({"day": day, "samples": samples, "stopped": None, "level": "ok", "below_runs": 0, "blind_since": None})
    write_json(deps.state_path, state)
    for p in (deps.stop_path, deps.hold_path):
        try:
            p.unlink()
        except FileNotFoundError:
            pass
    deps.notify(f"🔓 The owner allowed {points:g} more points today: {reason.strip()[:300]}\n"
                f"Used today: {used:g} points; the team stops at {until:g} (week {usage['week']:g}%).", int(cfg["topic"]) or None)
    started = None
    if start_gateway and not deps.gateway_active():
        started = deps.start_gateway()
    log(f"team pace: allowed {points:g} more points (stop at {until:g} used today); gateway start: {started}")
    return until


def resume(deps, cfg, now=None, log=print, start_gateway=True):
    """The owner's go after a stop, with no extra points: today's limits stay as they are (on a new day, the full 14)."""
    now = now or time.time()
    state = load_state(deps.state_path)
    state.update({"stopped": None, "level": "ok", "below_runs": 0})
    write_json(deps.state_path, state)
    for p in (deps.stop_path, deps.hold_path):
        try:
            p.unlink()
        except FileNotFoundError:
            pass
    started = deps.start_gateway() if start_gateway and not deps.gateway_active() else None
    deps.notify("▶️ The owner lifted the budget stop (no extra points): the team starts again within today's limits "
                f"({limits_text(cfg)}).", int(cfg["topic"]) or None)
    log(f"team pace: resumed by the owner; gateway start: {started}. If today's numbers are over the limits, the next run stops it again.")
    return started


def status(cfg, deps, log=print):
    state = load_state(deps.state_path)
    d = state.get("last_decision") or {}
    log(json.dumps({"level": state.get("level"), "stopped": state.get("stopped"), "day": state.get("day"),
                    "last_run": fmt_utc(state.get("last_run")), "decision": d,
                    "hold_file": deps.hold_path.exists(), "stop_file": deps.stop_path.exists(),
                    "limits": {k: cfg[k] for k in LIMIT_KEYS}, "own_limits": read_limits(LIMITS) is not None,
                    "last_samples": state.get("samples", [])[-6:]}, indent=1, default=str))


def cmd(args, team, notify):
    cfg = config(team)
    deps = Deps(team, notify)
    if args.action == "status":
        return status(cfg, deps)
    if args.action == "limits":
        vals = {"cap_points": args.cap, "warn_points": args.warn, "hold_points": args.hold, "stop_points": args.stop}
        if not args.reset and all(v is None for v in vals.values()):
            raise SystemExit("team pace limits: give --cap, --warn, --hold and/or --stop, or --reset")
        return set_limits(vals, cfg, deps, reset=args.reset)
    if args.action == "resume":
        STATE_DIR.mkdir(parents=True, exist_ok=True)
        with open(str(STATE) + ".lock", "w") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            return resume(deps, cfg, start_gateway=not args.no_start)
    if args.action == "allow":
        STATE_DIR.mkdir(parents=True, exist_ok=True)
        with open(str(STATE) + ".lock", "w") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)   # waits for a timer run in flight, so it cannot write back stale state
            return allow(args.points, args.reason, deps, cfg, start_gateway=not args.no_start, week_now=args.week_now)
    if not cfg["enabled"]:
        print("team pace: disabled in team.toml [pace_guard]")
        return None
    STATE_DIR.mkdir(parents=True, exist_ok=True)
    with open(str(STATE) + ".lock", "w") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            print("team pace: another run is still going")
            return None
        return run_once(cfg, deps, dry=args.dry_run)
