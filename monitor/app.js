"use strict";
// Team monitor (owner 2026-12-01): live, filterable by project / agent / status, hourly report. Reads data.json only.
const $ = (s, r = document) => r.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const H = 3600e3;
const RANGES = { "1h": 1, "6h": 6, "24h": 24, "48h": 48, "7d": 168, "14d": 336 };
const TASK_STATES = ["running", "done", "failed", "killed", "timeout"];
const BOARD_STATES = ["in_progress", "review", "qa", "todo", "backlog", "blocked", "done", "dropped"];
const OPEN = new Set(["todo", "backlog", "in_progress", "review", "qa"]);
const ACTIVE = new Set(["in_progress", "review", "qa"]);
const BAD = new Set(["failed", "killed", "timeout"]);
const POLL_MS = 15000;

let DATA = null, lastOk = 0, lastErr = "", tab = "overview";
const openRows = new Set();
const shown = new WeakMap();  // last HTML put in each element: no redraw (and no lost scroll or focus) when nothing changed
const sorts = { tasks: ["start", -1], board: ["updated", -1] };
const F = { project: [], agent: [], tstate: [], bstate: [], range: "24h", q: "" };

// ---------- filters kept in the address and the browser ----------
function loadState() {
  try {
    const h = decodeURIComponent(location.hash.slice(1));
    const s = h ? JSON.parse(h) : JSON.parse(localStorage.getItem("teamMonitor") || "{}");
    if (s.f) for (const k of Object.keys(F)) if (k in s.f) F[k] = s.f[k];
    if (s.tab) tab = s.tab;
  } catch { /* defaults */ }
  if (!RANGES[F.range]) F.range = "24h";
}
function saveState() {
  const s = JSON.stringify({ f: F, tab });
  history.replaceState(null, "", "#" + encodeURIComponent(s));
  try { localStorage.setItem("teamMonitor", s); } catch { /* private mode */ }
}

// ---------- helpers ----------
const now = () => Date.now();
const fmtN = (n) => n >= 1e6 ? (n / 1e6).toFixed(1) + "M" : n >= 1e4 ? Math.round(n / 1e3) + "k" : n >= 1e3 ? (n / 1e3).toFixed(1) + "k" : String(n);
const pad = (n) => String(n).padStart(2, "0");
function fmtT(ms) {
  if (!ms) return "";
  const d = new Date(ms), t = new Date();
  const hm = pad(d.getHours()) + ":" + pad(d.getMinutes());
  return d.toDateString() === t.toDateString() ? hm : `${d.getDate()} ${d.toLocaleString("en", { month: "short" })} ${hm}`;
}
function ago(ms) {
  if (!ms) return "";
  const s = Math.max(0, (now() - ms) / 1000);
  return s < 60 ? Math.round(s) + "s ago" : s < 3600 ? Math.round(s / 60) + " min ago" : s < 86400 ? (s / 3600).toFixed(1) + " h ago" : Math.round(s / 86400) + " d ago";
}
function dur(a, b) {
  if (!a) return "";
  const m = Math.max(0, ((b || now()) - a) / 60000);
  return m < 60 ? Math.round(m) + " min" : (m / 60).toFixed(1) + " h";
}
const st = (s) => `<span class="st ${esc(s)}">${esc(String(s).replace("_", " "))}</span>`;
const since = () => now() - RANGES[F.range] * H;
const has = (arr, v) => !arr.length || arr.includes(v);
function match(...parts) {
  const q = F.q.trim().toLowerCase();
  return !q || parts.join(" ").toLowerCase().includes(q);
}
const isHeld = (p) => (DATA.held || []).includes(p);

// ---------- filtered data ----------
function tasks(opts = {}) {
  const from = since();
  return DATA.jobs.filter((j) => has(F.project, j.project) && has(F.agent, j.agent)
    && (opts.anyState || has(F.tstate, j.state))
    && (j.state === "running" || (j.end || j.start) >= from)
    && match(j.label, j.id, j.items.join(" "), j.model));
}
function items(opts = {}) {
  const from = since();
  return DATA.items.filter((i) => has(F.project, i.project) && has(F.agent, i.agent)
    && (opts.anyState || has(F.bstate, i.status))
    && (OPEN.has(i.status) || i.status === "blocked" || i.since >= from || opts.allTime)
    && match(i.title, i.id, i.note, i.ask));
}
// Why a blocked item waits (owner 2026-12-01: "190 tasks waiting for me?!"): only "action" is the owner's to do.
function why(i) {
  const n = (i.ask || i.note || "").toLowerCase();
  if (isHeld(i.project)) return "paused";
  if (/freeze/.test(n)) return "freeze";
  if (/^external wait|not an owner (account )?step/.test(n)) return "external";
  if (/^owner hold/.test(n)) return "hold";
  return i.ask ? "action" : "other";
}
const WHY = { action: "Needs your action", freeze: "Waits for the freeze to end (2 Dec 05:00 UTC)", hold: "On hold (no question for you)",
  paused: "Projects you paused", external: "Waiting on something outside the team", other: "Blocked, no reason written" };
// The same ask written on several items is one thing to do.
const askKey = (i) => (i.ask || "").toLowerCase().replace(/^(owner action:\s*)?(owner( money| account)?:?\s*)/, "").replace(/[^a-z ]/g, "").split(" ").filter((w) => w.length > 3).slice(0, 6).join(" ");
// Asks that are one thing for the owner, however many items and words they come in.
const TOPICS = [
  [/team chrome|19222|owner'?s laptop|owner laptop|the laptop/, "Turn on your laptop with the Team Chrome window open"],
  [/zarinpal/, "Zarinpal: send the merchant ID / fill the identity form"],
  [/\$4\.99|real .{0,20}(payment|purchase|order)|credit pack|stars purchase|credited hub payment/, "Make one real test payment"],
  [/zoho campaigns plan|campaigns view|campaigns plan/, "Zoho Campaigns: pick and buy the plan"],
  [/national id|sheba|shaba/, "Iranian mobile + national ID + Sheba for the ad networks"],
  [/\/revoke/, "BotFather /revoke from your Telegram"],
  [/token-guard|git am |push commit|guard\/team patches|lib\/watch\.py/, "Team repo: pushes and patches waiting for the operator"],
];
function topicOf(i) {
  const n = (i.ask || "").toLowerCase();
  for (const [re, t] of TOPICS) if (re.test(n)) return t;
  return "";
}
function actions(list) {
  const m = new Map();
  for (const i of list.filter((x) => x.status === "blocked" && why(x) === "action")) {
    const k = topicOf(i) || i.project + "|" + askKey(i);
    (m.get(k) || m.set(k, []).get(k)).push(i);
  }
  return [...m.values()];
}
const doneIn = (i, from, to = Infinity) => i.history.some(([s, t]) => s === "done" && t >= from && t < to);

// ---------- header ----------
function header() {
  const age = now() - lastOk, stale = !lastOk || age > 3 * 60e3 || (DATA && now() - DATA.generated > 4 * 60e3);
  const live = $("#live");
  live.className = "pill " + (stale ? "bad" : "ok");
  live.textContent = !lastOk ? (lastErr || "connecting…") : stale ? `Data is old: server data from ${ago(DATA.generated)}` : `Live · server data ${ago(DATA.generated)}`;
  if (!DATA) return;
  const g = DATA.gateway, gw = $("#gw");
  gw.className = "pill " + (g.active && g.answers ? "ok" : g.active ? "warn" : "bad");
  gw.textContent = g.active && g.answers ? "OpenClaw up" : g.active ? "OpenClaw not answering" : "OpenClaw stopped";
  const b = DATA.budget, h = b.hold || b.last || {};
  const used = Number(h.used || 0), cap = Number(h.cap || 14), fresh = b.hold || (h.at && now() / 1000 - h.at < 86400);
  const pct = Math.min(100, (used / cap) * 100), color = used >= 9 ? "var(--bad)" : used >= 7 ? "var(--warn)" : "var(--ok)";
  const lvl = { ok: "working", warn: "warning", hold: "held: no new tasks", stop: "stopped for today: no new tasks" }[b.level] || b.level;
  $("#budget").innerHTML = fresh
    ? `<span>Today's budget</span><div class="meter" title="${esc(h.why || "")}"><i style="width:${pct}%;background:${color}"></i><b style="left:${(9 / cap) * 100}%" title="stop at 9"></b></div><span><b>${used.toFixed(1)}</b> / ${cap} · ${esc(lvl)}</span>`
    : `<span>Budget: ${esc(lvl)}</span>`;
  const lim = $("#limit");
  lim.hidden = !DATA.claude_limited_until;
  if (DATA.claude_limited_until) lim.textContent = "Claude limited until " + fmtT(DATA.claude_limited_until);
}

// ---------- filter bar ----------
const LABELS = { tstate: (v) => v, bstate: (v) => v.replace("_", " "), project: (v) => v, agent: (v) => v };
function options(key) {
  const c = new Map();
  if (key === "tstate") TASK_STATES.forEach((s) => c.set(s, 0));
  if (key === "bstate") BOARD_STATES.forEach((s) => c.set(s, 0));
  const from = since();
  for (const j of DATA.jobs) {
    if (j.state !== "running" && (j.end || j.start) < from) continue;
    if (key === "project") c.set(j.project, (c.get(j.project) || 0) + 1);
    if (key === "agent") c.set(j.agent, (c.get(j.agent) || 0) + 1);
    if (key === "tstate") c.set(j.state, (c.get(j.state) || 0) + 1);
  }
  for (const i of DATA.items) {
    if (key === "project" && !c.has(i.project)) c.set(i.project, 0);
    if (key === "agent" && i.agent !== "-" && !c.has(i.agent)) c.set(i.agent, 0);
    if (key === "bstate" && (OPEN.has(i.status) || i.status === "blocked" || i.since >= from)) c.set(i.status, (c.get(i.status) || 0) + 1);
  }
  for (const v of F[key]) if (!c.has(v)) c.set(v, 0);
  const order = key === "tstate" ? TASK_STATES : key === "bstate" ? BOARD_STATES : null;
  return [...c.entries()].sort((a, b) => order ? order.indexOf(a[0]) - order.indexOf(b[0]) : b[1] - a[1] || a[0].localeCompare(b[0]));
}
function filterBar() {
  document.querySelectorAll(".ms").forEach((el) => {
    const key = el.dataset.key, label = el.dataset.label, sel = F[key];
    const menuOpen = el.querySelector(".menu") && !el.querySelector(".menu").hidden;
    const text = sel.length === 0 ? "All" : sel.length === 1 ? LABELS[key](sel[0]) : sel.length + " selected";
    const opts = options(key);
    const html = `<button class="${sel.length ? "on" : ""}">${esc(label)}: ${esc(text)} ▾</button>
      <div class="menu" ${menuOpen ? "" : "hidden"}><div class="acts"><a data-all>All</a><a data-none>Clear</a></div>
      ${opts.map(([v, n]) => `<label><input type="checkbox" value="${esc(v)}" ${sel.includes(v) ? "checked" : ""}> ${esc(LABELS[key](v))}${key === "project" && isHeld(v) ? '<span class="held">held</span>' : ""}<span class="cnt">${n || ""}</span></label>`).join("")}</div>`;
    if (shown.get(el) !== html) { el.innerHTML = html; shown.set(el, html); }
  });
  $("#range").innerHTML = Object.keys(RANGES).map((r) => `<button data-r="${r}" class="${F.range === r ? "on" : ""}">${r}</button>`).join("");
  if (document.activeElement !== $("#q")) $("#q").value = F.q;
  const chips = [];
  for (const k of ["project", "agent", "tstate", "bstate"]) for (const v of F[k]) chips.push(`<span class="chip">${esc({ project: "Project", agent: "Agent", tstate: "Task", bstate: "Board" }[k])}: ${esc(LABELS[k](v))}<button data-k="${k}" data-v="${esc(v)}" title="Remove">×</button></span>`);
  if (F.q) chips.push(`<span class="chip">Search: “${esc(F.q)}”<button data-k="q" title="Remove">×</button></span>`);
  $("#chips").innerHTML = chips.join("");
}
function setFilter(key, vals) { F[key] = vals; saveState(); render(); }
function wireFilters() {
  document.addEventListener("click", (e) => {
    const ms = e.target.closest(".ms");
    document.querySelectorAll(".ms .menu").forEach((m) => { if (!ms || !ms.contains(m)) m.hidden = true; });
    if (!ms) return;
    const key = ms.dataset.key;
    if (e.target.closest(".ms>button")) { const m = ms.querySelector(".menu"); m.hidden = !m.hidden; return; }
    if (e.target.matches("[data-all]")) return setFilter(key, []);
    if (e.target.matches("[data-none]")) return setFilter(key, []);
  });
  document.addEventListener("change", (e) => {
    const ms = e.target.closest(".ms");
    if (!ms) return;
    const key = ms.dataset.key;
    setFilter(key, [...ms.querySelectorAll("input:checked")].map((i) => i.value));
  });
  $("#range").addEventListener("click", (e) => { const r = e.target.dataset.r; if (r) { F.range = r; saveState(); render(); } });
  let t;
  $("#q").addEventListener("input", (e) => { clearTimeout(t); t = setTimeout(() => { F.q = e.target.value; saveState(); render(); }, 200); });
  $("#clear").addEventListener("click", () => { Object.assign(F, { project: [], agent: [], tstate: [], bstate: [], q: "" }); saveState(); render(); });
  $("#chips").addEventListener("click", (e) => {
    const b = e.target.closest("button"); if (!b) return;
    if (b.dataset.k === "q") F.q = ""; else F[b.dataset.k] = F[b.dataset.k].filter((v) => v !== b.dataset.v);
    saveState(); render();
  });
  $("#tabs").addEventListener("click", (e) => { const b = e.target.closest("button"); if (b) { tab = b.dataset.tab; saveState(); render(); } });
  $("#main").addEventListener("click", (e) => {
    const f = e.target.closest("[data-filter]");
    if (f) { const [k, v] = f.dataset.filter.split("="); F[k] = [v]; if (f.dataset.tab) tab = f.dataset.tab; saveState(); render(); return; }
    const th = e.target.closest("th[data-sort]");
    if (th) { const s = sorts[th.dataset.t]; sorts[th.dataset.t] = [th.dataset.sort, s[0] === th.dataset.sort ? -s[1] : -1]; render(); return; }
    const row = e.target.closest("tr.row");
    if (row) { const id = row.dataset.id; openRows.has(id) ? openRows.delete(id) : openRows.add(id); render(); }
  });
}

// ---------- views ----------
function kpi(v, l, cls = "", filter = "", tabTo = "") {
  return `<div class="kpi ${cls} ${filter ? "click" : ""}" ${filter ? `data-filter="${filter}" data-tab="${tabTo}"` : ""}><div class="v">${esc(v)}</div><div class="l">${esc(l)}</div></div>`;
}
function summary() {
  const ts = tasks({ anyState: true }), its = items({ anyState: true }), from = since();
  const tsel = ts.filter((j) => has(F.tstate, j.state)), isel = its.filter((i) => has(F.bstate, i.status));
  return {
    ts, its,
    running: tsel.filter((j) => j.state === "running").length,
    done: tsel.filter((j) => j.state === "done").length,
    bad: tsel.filter((j) => BAD.has(j.state)).length,
    tokens: tsel.reduce((a, j) => a + j.tokens, 0),
    itemsDone: isel.filter((i) => doneIn(i, from)).length,
    left: isel.filter((i) => OPEN.has(i.status)).length,
    active: isel.filter((i) => ACTIVE.has(i.status)).length,
    blocked: isel.filter((i) => i.status === "blocked").length,
    needs: actions(isel).length,
  };
}
function groupTable(key, title) {
  const from = since(), rows = new Map();
  const g = (k) => rows.get(k) || rows.set(k, { k, run: 0, done: 0, bad: 0, tok: 0, idone: 0, left: 0, active: 0, blocked: 0, last: 0 }).get(k);
  for (const j of tasks()) {
    const r = g(j[key]);
    if (j.state === "running") r.run++; else if (j.state === "done") r.done++; else r.bad++;
    r.tok += j.tokens; r.last = Math.max(r.last, j.last || j.end || j.start);
  }
  for (const i of items()) {
    if (key === "agent" && i.agent === "-") continue;
    const r = g(i[key]);
    if (doneIn(i, from)) r.idone++;
    if (OPEN.has(i.status)) r.left++;
    if (ACTIVE.has(i.status)) r.active++;
    if (i.status === "blocked") r.blocked++;
  }
  const list = [...rows.values()].sort((a, b) => b.run - a.run || b.done + b.bad - (a.done + a.bad) || b.left - a.left);
  if (!list.length) return `<div class="card"><h3>${title}</h3><div class="empty">Nothing with these filters.</div></div>`;
  return `<div class="card"><h3>${title} <small>· click a row to filter</small></h3><table><tr><th>${key === "project" ? "Project" : "Agent"}</th><th class="num">Running</th><th class="num">Tasks done</th><th class="num">Failed</th><th class="num">Tokens</th><th class="num">Items done</th><th class="num">Left</th><th class="num">Blocked</th><th>Last activity</th></tr>
    ${list.map((r) => `<tr class="link" data-filter="${key}=${esc(r.k)}" style="cursor:pointer"><td>${esc(r.k)}${key === "project" && isHeld(r.k) ? '<span class="held">held</span>' : ""}</td><td class="num">${r.run || ""}</td><td class="num">${r.done || ""}</td><td class="num">${r.bad || ""}</td><td class="num">${r.tok ? fmtN(r.tok) : ""}</td><td class="num">${r.idone || ""}</td><td class="num">${r.left || ""}</td><td class="num">${r.blocked || ""}</td><td class="mut">${ago(r.last)}</td></tr>`).join("")}</table></div>`;
}
function overview(s) {
  const run = tasks({ anyState: true }).filter((j) => j.state === "running");
  return `<div class="kpis">
    ${kpi(s.running, "running now", "run", "tstate=running", "tasks")}
    ${kpi(s.done, `tasks done (${F.range})`, "ok", "tstate=done", "tasks")}
    ${kpi(s.bad, `tasks failed / killed (${F.range})`, s.bad ? "bad" : "", "", "")}
    ${kpi(fmtN(s.tokens), `tokens (${F.range})`)}
    ${kpi(s.itemsDone, `board items done (${F.range})`, "ok", "bstate=done", "board")}
    ${kpi(s.left, "items left to do", "warn", "", "")}
    ${kpi(s.active, "in progress / review / QA", "run", "bstate=in_progress", "board")}
    ${kpi(s.blocked, "blocked", s.blocked ? "bad" : "", "bstate=blocked", "board")}
    ${kpi(s.needs, "things only you can do", s.needs ? "bad" : "", "", "")}
  </div>
  <div class="card"><h3>Running now <small>· ${run.length} task(s), at most 3 at once</small></h3>${run.length ? taskTable(run, false) : '<div class="empty">No task is running.</div>'}</div>
  <div class="grid2">${groupTable("project", "By project")}${groupTable("agent", "By agent")}</div>`;
}
function hourly() {
  const hours = Math.min(RANGES[F.range], 168), end = Math.ceil(now() / H) * H, start = end - hours * H;
  const b = [];
  for (let t = start; t < end; t += H) b.push({ t, started: 0, done: 0, bad: 0, tok: 0, idone: 0, iblock: 0, pts: 0, projects: new Map() });
  const at = (ms) => (ms >= start && ms < end ? b[Math.floor((ms - start) / H)] : null);
  for (const j of tasks()) {
    const s = at(j.start); if (s) s.started++;
    const e = j.state !== "running" && at(j.end);
    if (e) { if (j.state === "done") e.done++; else e.bad++; e.tok += j.tokens; e.projects.set(j.project, (e.projects.get(j.project) || 0) + 1); }
  }
  for (const i of items()) for (const [s, t] of i.history) { const x = at(t); if (!x) continue; if (s === "done") x.idone++; if (s === "blocked") x.iblock++; }
  const smp = DATA.budget.samples || [];
  for (let k = 1; k < smp.length; k++) { const d = smp[k][1] - smp[k - 1][1], x = at(smp[k][0]); if (x && d > 0 && d < 20) x.pts += d; }
  const max = Math.max(1, ...b.map((x) => x.done + x.bad));
  const step = Math.max(1, Math.ceil(b.length / 24));
  const bars = b.map((x) => `<div class="b" title="${esc(fmtT(x.t))}–${pad(new Date(x.t + H).getHours())}:00 · done ${x.done}, failed ${x.bad}, started ${x.started}, items done ${x.idone}"><i class="d" style="height:${(x.done / max) * 100}%"></i><i class="f" style="height:${(x.bad / max) * 100}%"></i></div>`).join("");
  const xl = b.map((x, k) => `<span>${k % step === 0 ? pad(new Date(x.t).getHours()) : ""}</span>`).join("");
  const tot = b.reduce((a, x) => ({ s: a.s + x.started, d: a.d + x.done, f: a.f + x.bad, t: a.t + x.tok, i: a.i + x.idone, p: a.p + x.pts }), { s: 0, d: 0, f: 0, t: 0, i: 0, p: 0 });
  const rows = b.slice().reverse().filter((x) => x.started || x.done || x.bad || x.idone || x.iblock || x.pts).map((x) => `<tr><td>${esc(fmtT(x.t))}–${pad(new Date(x.t + H).getHours())}:00</td><td class="num">${x.started || ""}</td><td class="num">${x.done || ""}</td><td class="num">${x.bad || ""}</td><td class="num">${x.tok ? fmtN(x.tok) : ""}</td><td class="num">${x.idone || ""}</td><td class="num">${x.iblock || ""}</td><td class="num">${x.pts ? x.pts.toFixed(1) : ""}</td><td class="mut">${esc([...x.projects.entries()].sort((a, c) => c[1] - a[1]).map(([p, n]) => `${p} ${n}`).join(", "))}</td></tr>`).join("");
  return `<div class="card"><h3>Tasks finished per hour <small>· last ${hours} h · totals: ${tot.d} done, ${tot.f} failed, ${tot.s} started, ${fmtN(tot.t)} tokens, ${tot.i} board items done, ${tot.p.toFixed(1)} budget points</small></h3>
    <div class="legend"><span><i style="background:var(--ok)"></i>done</span><span><i style="background:var(--bad)"></i>failed / killed</span></div>
    <div class="chart">${bars}</div><div class="xlab">${xl}</div></div>
    <div class="card"><h3>Hour by hour <small>· newest first, empty hours hidden · budget points are for the whole team (weekly-limit %)</small></h3>
    ${rows ? `<table><tr><th>Hour</th><th class="num">Started</th><th class="num">Done</th><th class="num">Failed</th><th class="num">Tokens</th><th class="num">Items done</th><th class="num">Items blocked</th><th class="num">Budget pts</th><th>Projects (tasks finished)</th></tr>${rows}</table>` : '<div class="empty">No activity in this range.</div>'}</div>`;
}
function sortBy(list, t) {
  const [k, d] = sorts[t];
  return list.slice().sort((a, b) => (a[k] > b[k] ? 1 : a[k] < b[k] ? -1 : 0) * d);
}
function th(t, k, label, num) { const s = sorts[t]; return `<th data-t="${t}" data-sort="${k}" class="${num ? "num" : ""}">${label}${s[0] === k ? (s[1] < 0 ? " ↓" : " ↑") : ""}</th>`; }
function taskTable(list, sortable = true) {
  list = sortable ? sortBy(list, "tasks") : list;
  const head = sortable
    ? `<tr>${th("tasks", "start", "Started")}${th("tasks", "project", "Project")}${th("tasks", "agent", "Agent")}${th("tasks", "label", "Task")}${th("tasks", "model", "Model / effort")}${th("tasks", "state", "Status")}${th("tasks", "end", "Took")}${th("tasks", "tokens", "Tokens", true)}</tr>`
    : "<tr><th>Started</th><th>Project</th><th>Agent</th><th>Task</th><th>Model / effort</th><th>Status</th><th>Running for</th><th class=num>Tokens</th></tr>";
  return `<table>${head}${list.slice(0, 500).map((j) => {
    const id = "j" + j.id, o = openRows.has(id);
    return `<tr class="row" data-id="${id}"><td>${esc(fmtT(j.start))}</td><td>${esc(j.project)}</td><td>${esc(j.agent)}</td><td>${esc(j.label)}</td><td class="mut">${esc(j.model)} · ${esc(j.effort)}</td><td>${st(j.state)}</td><td>${dur(j.start, j.end)}</td><td class="num">${j.tokens ? fmtN(j.tokens) : ""}</td></tr>`
      + (o ? `<tr class="det"><td colspan="8">${j.items.length ? `<b>Board items:</b> ${esc(j.items.join(", "))}\n` : ""}${j.error ? `<b>Error:</b> ${esc(j.error)}\n` : ""}${j.result ? `<b>Result:</b>\n${esc(j.result)}\n` : ""}<b>Brief:</b>\n${esc(j.brief)}</td></tr>` : "");
  }).join("")}</table>${list.length > 500 ? `<div class="mut">Showing 500 of ${list.length}; narrow the filters.</div>` : ""}`;
}
function tasksView() {
  const list = tasks();
  return `<div class="card"><h3>Tasks <small>· ${list.length} · running ones always shown, others ended in the last ${F.range} · click a row for the brief and the result</small></h3>${list.length ? taskTable(list) : '<div class="empty">No task with these filters.</div>'}</div>`;
}
function boardView() {
  const list = sortBy(items(), "board");
  const rows = list.slice(0, 600).map((i) => {
    const id = "i" + i.id, o = openRows.has(id);
    return `<tr class="row" data-id="${id}"><td class="mut">${esc(i.id)}</td><td>${esc(i.project)}${isHeld(i.project) ? '<span class="held">held</span>' : ""}</td><td>${st(i.status)}</td><td>${esc(i.agent)}</td><td>${esc(i.priority)}</td><td>${esc(i.title)}</td><td class="mut">${ago(i.updated)}</td><td class="mut">${esc(i.note.slice(0, 140))}</td></tr>`
      + (o ? `<tr class="det"><td colspan="8">${i.ask ? `<b>Waiting for you:</b> ${esc(i.ask)}\n` : ""}<b>Latest note:</b> ${esc(i.note)}\n<b>History:</b> ${esc(i.history.map(([s, t]) => `${fmtT(t)} → ${s}`).join(" · "))}\n<b>Created:</b> ${esc(fmtT(i.created))}</td></tr>` : "");
  }).join("");
  return `<div class="card"><h3>Board items <small>· ${list.length} · open and blocked items always shown, done and dropped ones from the last ${F.range} · click a row for the history</small></h3>
    ${list.length ? `<table><tr>${th("board", "id", "ID")}${th("board", "project", "Project")}${th("board", "status", "Status")}${th("board", "agent", "Agent")}${th("board", "priority", "Priority")}${th("board", "title", "Item")}${th("board", "updated", "Updated")}<th>Latest note</th></tr>${rows}</table>` : '<div class="empty">No item with these filters.</div>'}</div>`;
}
function needsView() {
  const list = items({ anyState: true }).filter((i) => i.status === "blocked");
  const order = { urgent: 0, high: 1, normal: 2, low: 3 };
  const meta = (i) => `${esc(i.project)} · ${esc(i.id)} · ${esc(i.priority)} · blocked ${ago(i.since || i.updated)}`;
  const acts = actions(list).sort((a, b) => b.length - a.length || (order[a[0].priority] ?? 4) - (order[b[0].priority] ?? 4));
  const actHtml = acts.map((g) => `<div class="ask"><div class="t">${esc(topicOf(g[0]) || g[0].ask)}</div>${topicOf(g[0]) ? `<div class="m">${esc(g[0].ask.slice(0, 220))}</div>` : ""}<div class="m">${g.length > 1 ? `<b>${g.length} items wait on this (${esc([...new Set(g.map((i) => i.project))].join(", "))})</b> · ` : ""}${g.map((i) => esc(i.title)).slice(0, 4).join(" · ")}${g.length > 4 ? " …" : ""}</div><div class="m">${meta(g[0])}</div></div>`).join("");
  const rest = ["freeze", "hold", "paused", "external", "other"].map((k) => {
    const l = list.filter((i) => why(i) === k);
    if (!l.length) return "";
    const by = new Map(); l.forEach((i) => by.set(i.project, (by.get(i.project) || 0) + 1));
    return `<tr><td>${esc(WHY[k])}</td><td class="num">${l.length}</td><td class="mut">${esc([...by].map(([p, n]) => p + " " + n).join(", "))}</td></tr>`;
  }).join("");
  return `<div class="card"><h3>Only you can do these <small>· ${acts.length} · the same ask on several items is shown once · reply in the coordinator chat</small></h3>${actHtml || '<div class="empty">Nothing waits for you.</div>'}</div>
    <div class="card"><h3>Blocked, but not waiting for you <small>· see each one in the Board tab (status: blocked)</small></h3>${rest ? `<table><tr><th>Why</th><th class="num">Items</th><th>Projects</th></tr>${rest}</table>` : '<div class="empty">None.</div>'}</div>`;
}

// ---------- render loop ----------
function render() {
  header();
  if (!DATA) return;
  filterBar();
  const s = summary();
  document.querySelectorAll("#tabs button").forEach((b) => b.classList.toggle("on", b.dataset.tab === tab));
  $("#b-tasks").textContent = tasks().length || "";
  $("#b-board").textContent = items().length || "";
  $("#b-needs").textContent = s.needs || "";
  const html = tab === "hourly" ? hourly() : tab === "tasks" ? tasksView() : tab === "board" ? boardView() : tab === "needs" ? needsView() : overview(s);
  const main = $("#main");
  if (shown.get(main) !== html) { main.innerHTML = html; shown.set(main, html); }
}
async function refresh() {
  try {
    const r = await fetch("data.json", { cache: "no-cache", credentials: "same-origin" });  // revalidates: 304 when unchanged
    if (!r.ok) throw new Error("HTTP " + r.status);
    DATA = await r.json();
    lastOk = now(); lastErr = "";
  } catch (e) {
    lastErr = "Cannot load data: " + e.message;
  }
  render();
}
loadState();
wireFilters();
refresh();
setInterval(refresh, POLL_MS);
setInterval(header, 1000);
document.addEventListener("visibilitychange", () => { if (!document.hidden) refresh(); });
