"""team monitor: the data of the live monitoring page (owner 2026-12-01: "full monitoring ... by project, by agent,
by status, filterable, live data without refresh, an hourly report; I don't want to read topic messages all day").

Code only: no AI call, no token. It reads the board, the guard's task state and the budget guard, and never moves or
starts anything. Every minute it writes data.json next to the page (monitor/index.html, app.js, app.css, copied when
they change); the page fetches data.json every 15 seconds and keeps the owner's filters.
"""
import datetime as dt
import hashlib
import json
import os
import re
import shutil
import subprocess
import time
import urllib.request
from pathlib import Path

import watch

HOME = Path.home()
STATE = HOME / ".openclaw" / "token-guard-state"
ASSETS = Path(__file__).resolve().parent.parent / "monitor"
ASSET_FILES = ("index.html", "app.js", "app.css")
# Team HQ (openclaw-ui) is served at <page>/village/ and reads its live feed from <page>/feed.json: a copy of the
# village feed (loopback only, openclaw-village-feed.service) written here every minute (owner 2026-12-01: "the openclaw-ui
# village and agent profile mixed with the monitor").
FEED_URL = "http://127.0.0.1:8790/api/feed"
JOB_DAYS = 14
PACE_HOURS = 168   # a week of budget samples: the weekly-limit chart
EVENT_DAYS = 14


def ms(v):
    try:
        v = float(v)
    except (TypeError, ValueError):
        return 0
    return int(v if v > 1e11 else v * 1000)


def iso_ms(s):
    return int(watch.parse_ts(s) * 1000)


def job_project(j):
    m = re.match(r"\s*([A-Za-z0-9_.-]+)", str(j.get("project") or ""))
    if m:
        return m.group(1)
    m = re.match(r"\s*([A-Za-z0-9_.-]+)\s*:", str(j.get("label") or ""))
    return m.group(1) if m else "other"


def job_state(j):
    if not j.get("endedAt") and j.get("status") != "ended":
        return "running"
    o = str(j.get("outcome") or "").lower()
    if o == "ok":
        return "done"
    if o in ("killed", "timeout"):
        return o
    return "failed"


def short_model(m):
    return re.sub(r"^(anthropic|openai|openai-codex)/(claude-)?", "", str(m or ""))


def jobs_of(jobs_state, now):
    since = (now - JOB_DAYS * 86400) * 1000
    out = []
    for key, j in (jobs_state.get("jobs") or {}).items():
        start = ms(j.get("spawnedAt"))
        state = job_state(j)
        texts = start >= since or state == "running"   # every task is listed (the "All" range); briefs and results for the last 14 days
        items = j.get("items") or []
        out.append({
            "id": str(j.get("short") or key)[-8:],
            "label": str(j.get("label") or "")[:200],
            "agent": str(j.get("agentId") or "?"),
            "project": job_project(j),
            "model": short_model(j.get("model")),
            "effort": str(j.get("thinking") or ""),
            "state": state,
            "start": start,
            "end": ms(j.get("endedAt")),
            "last": ms(j.get("lastActivityAt")),
            "tokens": int(float(j.get("usedTokens") or 0)),
            "items": [str(i) for i in items][:20] if isinstance(items, list) else [],
            "brief": str(j.get("brief") or "")[:500] if texts else "",
            "result": str(j.get("resultText") or "")[:700] if texts else "",
            "error": str(j.get("error") or "")[:400] if texts else "",
        })
    out.sort(key=lambda r: r["start"], reverse=True)
    return out


def items_of(items):
    out = []
    for i in items:
        hist = [[str(h.get("to") or h.get("status") or ""), iso_ms(h.get("ts"))] for h in (i.get("history") or [])
                if (h.get("to") or h.get("status"))]
        status = str(i.get("status") or "")
        ended = max([t for s, t in hist if s == status] or [0])
        out.append({
            "id": str(i.get("id") or ""),
            "project": str(i.get("project") or "other"),
            "title": str(i.get("title") or "")[:240],
            "status": status,
            "agent": str(i.get("owner") or "-"),
            "priority": str(i.get("priority") or "normal"),
            "created": iso_ms(i.get("created_ts")),
            "updated": max(iso_ms(i.get("updated_ts")), max([t for _, t in hist] or [0])),
            "since": ended,
            "note": watch.last_note(i)[:600],
            "ask": (watch.owner_ask(i) or "")[:600] if status == "blocked" else "",
            "history": [[s, t] for s, t in hist][-30:],
        })
    return out


def gateway(port=18789):
    try:
        port = int(json.loads((HOME / ".openclaw" / "openclaw.json").read_text()).get("gateway", {}).get("port") or port)
    except (OSError, ValueError, TypeError):
        pass
    active = watch.gateway_active()
    code = ""
    if active:
        try:
            code = subprocess.run(["curl", "-sS", "-m", "8", "-o", "/dev/null", "-w", "%{http_code}", f"http://127.0.0.1:{port}/health"],
                                  capture_output=True, text=True, timeout=15).stdout.strip()
        except (OSError, subprocess.SubprocessError):
            code = ""
    return {"active": bool(active), "answers": code not in ("", "000"), "code": code}


def budget(now):
    hold = watch.read_json(STATE / "budget-hold.json", {})
    pg = watch.read_json(STATE / "pace-guard.json", {})
    samples = [[int(s[0] * 1000), s[1]] for s in pg.get("samples") or []
               if isinstance(s, list) and len(s) > 1 and s[1] is not None and s[0] >= now - PACE_HOURS * 3600]
    return {
        "hold": hold if float(hold.get("until") or 0) > now * 1000 else None,
        "last": hold,
        "stopped": bool(pg.get("stopped")),
        "limits": pg.get("limits"),
        "level": pg.get("level") or (hold.get("level") if float(hold.get("until") or 0) > now * 1000 else "ok"),
        "samples": samples,
    }


STABILITY_RE = re.compile(r"openclaw-stability-(\d{4}-\d\d-\d\d)T(\d\d)-(\d\d)-(\d\d)-\d+Z-\d+-(?:gateway\.)?(.+)\.json$")


def server(now):
    """Server and OpenClaw health for the town hall: load, memory, disk, the gateway's start, and its recent stops."""
    out = {"load": [], "cores": os.cpu_count() or 0, "mem": {}, "disk": {}, "gateway_since": 0, "gateway_mem": 0, "events": []}
    try:
        out["load"] = [round(x, 2) for x in os.getloadavg()]
    except OSError:
        pass
    try:
        mi = {}
        for line in Path("/proc/meminfo").read_text().splitlines():
            k, _, v = line.partition(":")
            if v.split():
                mi[k] = int(v.split()[0]) * 1024
        out["mem"] = {"total": mi.get("MemTotal", 0), "avail": mi.get("MemAvailable", 0),
                      "swap_total": mi.get("SwapTotal", 0), "swap_free": mi.get("SwapFree", 0)}
    except (OSError, ValueError):
        pass
    try:
        du = shutil.disk_usage("/")
        out["disk"] = {"total": du.total, "used": du.used}
    except OSError:
        pass
    try:
        r = subprocess.run(["systemctl", "--user", "show", "openclaw-gateway", "--timestamp=unix",
                            "-p", "ActiveEnterTimestamp", "-p", "MemoryCurrent"], capture_output=True, text=True, timeout=10)
        props = dict(line.partition("=")[::2] for line in r.stdout.splitlines())
        ts = props.get("ActiveEnterTimestamp", "").lstrip("@")
        out["gateway_since"] = ms(ts) if re.fullmatch(r"\d+(\.\d+)?", ts) else 0
        mem = props.get("MemoryCurrent", "")
        out["gateway_mem"] = int(mem) if mem.isdigit() else 0
    except (OSError, subprocess.SubprocessError):
        pass
    ev = []
    try:
        for p in (HOME / ".openclaw" / "logs" / "stability").glob("openclaw-stability-*.json"):
            m = STABILITY_RE.match(p.name)
            if not m:
                continue
            t = dt.datetime.fromisoformat(f"{m.group(1)}T{m.group(2)}:{m.group(3)}:{m.group(4)}+00:00").timestamp()
            if t >= now - EVENT_DAYS * 86400:
                ev.append({"at": int(t * 1000), "kind": "stop", "why": m.group(5).replace("_", " ")})
    except OSError:
        pass
    for t in watch.read_json(STATE / "heal.json", {}).get("heals") or []:
        if isinstance(t, (int, float)) and t >= now - EVENT_DAYS * 86400:
            ev.append({"at": ms(t), "kind": "heal", "why": "heal restarted a frozen gateway"})
    out["events"] = sorted(ev, key=lambda e: e["at"], reverse=True)[:40]
    return out


def build(now=None, held=(), projects=()):
    now = now or time.time()
    jobs_state = watch.read_json(STATE / "jobs.json", {})
    try:
        items = watch.oc_inbox_items()
        board_ok = True
    except Exception:
        items, board_ok = [], False
    lim = ms(jobs_state.get("claudeLimitedUntil"))
    return {
        "generated": int(now * 1000),
        "board_ok": board_ok,
        "held": list(held),
        "gateway": gateway(),
        "server": server(now),
        "budget": budget(now),
        "claude_limited_until": lim if lim > now * 1000 else 0,
        "jobs": jobs_of(jobs_state, now),
        "items": items_of(items),
        # every project from projects.toml (owner 2026-12-02: "all my projects"), also those with no work yet
        "projects": [{"name": str(p.get("name")), "aliases": [str(a) for a in p.get("aliases", []) or []]}
                     for p in projects if isinstance(p, dict) and p.get("name")],
    }


def feed_snapshot(url=FEED_URL):
    """The village feed body, or None when the feed is down (feed.json then keeps the last good copy)."""
    try:
        with urllib.request.urlopen(url, timeout=10) as r:
            body = json.loads(r.read().decode())
    except (OSError, ValueError):
        return None
    return body if isinstance(body, dict) and isinstance(body.get("agents"), list) else None


def publish(out_dir, data):
    out = Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)
    # index.html names its script and style by content, so a browser or a cache never mixes an old file with a new one
    ver = hashlib.sha1("".join((ASSETS / n).read_text() for n in ASSET_FILES if n != "index.html").encode()).hexdigest()[:10]
    for name in ASSET_FILES:
        src = (ASSETS / name).read_text()
        if name == "index.html":
            src = src.replace("app.css?v=1", f"app.css?v={ver}").replace("app.js?v=1", f"app.js?v={ver}")
        dst = out / name
        if not dst.exists() or dst.read_text() != src:
            watch.write_atomic(dst, src)
    feed = feed_snapshot()
    if feed is not None:
        watch.write_atomic(out / "feed.json", json.dumps(feed, separators=(",", ":")))
    watch.write_atomic(out / "data.json", json.dumps(data, separators=(",", ":")))
    return out / "data.json"
