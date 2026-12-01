"use strict";
// Team village (owner 2026-12-01): the live team monitor as a game. Reads ../data.json only (written every minute by
// `team monitor`), polls it every 15 s, and keeps the owner's filters in the address and the browser.
// Every monitor detail is here: the Command Book holds the monitor's Overview, Hourly report, Tasks, Board and Needs-you
// pages with the same filters, plus Reports (charts) and Health. Clicking a hero opens its profile.
(() => {
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const H = 3600e3, DAY = 24 * H, POLL_MS = 15000, STUCK_MIN = 45, SLOW_MIN = 45;
const RANGES = { "1h": 1, "6h": 6, "24h": 24, "48h": 48, "7d": 168, "14d": 336, "30d": 720, "all": 0, "custom": 0 };
const RANGE_NAME = { all: "All", custom: "Custom" };
const TASK_STATES = ["running", "done", "failed", "killed", "timeout"];
const BOARD_STATES = ["in_progress", "review", "qa", "todo", "backlog", "blocked", "done", "dropped", "archived"];
const OPEN = new Set(["todo", "backlog", "in_progress", "review", "qa"]);
const ACTIVE = new Set(["in_progress", "review", "qa"]);
const BAD = new Set(["failed", "killed", "timeout"]);
const FINAL = new Set(["done", "dropped", "archived"]);
const CLASSES = { devops: ["Engineer", "#ff9fb2"], writer: ["Builder", "#ffd166"], reviewer: ["Inspector", "#9be7ff"], qa: ["Tester", "#b8f28c"],
  growth: ["Merchant", "#8fd3a8"], product: ["Planner", "#d7b6ff"], researcher: ["Scholar", "#a9c7ff"], designer: ["Artist", "#ffb86b"],
  strategy: ["Strategist", "#e8e2a8"], social: ["Herald", "#ffc9e0"], coordinator: ["Mayor", "#f4f1e8"] };
const PCOLORS = ["#6f9bff", "#c58bff", "#ffb648", "#4fd1bd", "#ff8f63", "#7bd88f", "#f78fb3", "#9ad0ff", "#e0c36a"];
const FRONT = [[125, 330], [315, 300], [605, 300], [790, 330]];
const BACK = [[200, 165], [420, 165], [640, 165], [860, 165], [1060, 165]];
const hashN = (s) => { let h = 0; for (const c of String(s)) h = (h * 31 + c.charCodeAt(0)) >>> 0; return h; };
const heroColor = (id) => (CLASSES[id] || [0, PCOLORS[hashN(id) % PCOLORS.length]])[1];
const heroClass = (id) => (CLASSES[id] || ["Adventurer"])[0];

const fmtTime = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" });
const fmtHour = new Intl.DateTimeFormat(undefined, { hour: "numeric" });
const fmtDayW = new Intl.DateTimeFormat(undefined, { weekday: "short", day: "numeric", month: "short" });
const fmtDay = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short" });
const fmtFull = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
const fmtC = new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 });
const fmtUSD = new Intl.NumberFormat(undefined, { style: "currency", currency: "USD", maximumFractionDigits: 0 });
const fmt1 = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });
const fmtGB = (b) => fmt1.format(b / 1073741824) + " GB";
const now = () => Date.now();
const fmtN = (n) => (n ? fmtC.format(n) : "0");
function fmtT(ms) { if (!ms) return ""; return new Date(ms).toDateString() === new Date().toDateString() ? fmtTime.format(ms) : fmtFull.format(ms); }
function ago(ms) {
  if (!ms) return "";
  const s = Math.max(0, (now() - ms) / 1000);
  return s < 60 ? Math.round(s) + "s ago" : s < 3600 ? Math.round(s / 60) + " min ago" : s < 86400 ? fmt1.format(s / 3600) + " h ago" : Math.round(s / 86400) + " d ago";
}
function dur(a, b) {
  if (!a) return "";
  const m = Math.max(0, ((b || now()) - a) / 60000);
  return m < 60 ? Math.round(m) + " min" : fmt1.format(m / 60) + " h";
}
const st = (s) => `<span class="st ${esc(s)}">${esc(String(s).replace("_", " "))}</span>`;
const pad = (n) => String(n).padStart(2, "0");
const median = (a) => { if (!a.length) return 0; const s = a.slice().sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
// the budget day starts at 21:30 Amsterdam
function dayStart(t) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Amsterdam", hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })
    .formatToParts(t).map((x) => [x.type, x.value]));
  const off = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute) - Math.floor(t / 60000) * 60000;
  let s = Date.UTC(+p.year, +p.month - 1, +p.day, 21, 30) - off;
  if (s > t) s -= DAY;
  return s;
}

// ---------- state: filters kept in the address and the browser ----------
let D = null, M = null, lastOk = 0, lastErr = "", lastGen = 0;
const F = { project: [], agent: [], tstate: [], bstate: [], range: "24h", from: "", to: "", q: "" };
const S = { tab: "overview", book: false, pane: "", rate: 6, replay: null, opener: null };
const openRows = new Set();
const shown = new WeakMap();
const sorts = { tasks: ["start", -1], board: ["updated", -1] };
function loadState() {
  try {
    const h = decodeURIComponent(location.hash.slice(1));
    const s = h && h.startsWith("{") ? JSON.parse(h) : JSON.parse(localStorage.getItem("teamVillage") || "{}");
    if (s.f) for (const k of Object.keys(F)) if (k in s.f) F[k] = s.f[k];
    for (const k of ["tab", "book", "pane", "rate"]) if (k in s) S[k] = s[k];
  } catch { /* defaults */ }
  if (!(F.range in RANGES)) F.range = "24h";
  for (const k of ["project", "agent", "tstate", "bstate"]) if (!Array.isArray(F[k])) F[k] = [];
}
function saveState() {
  const s = JSON.stringify({ f: F, tab: S.tab, book: S.book, pane: S.pane, rate: S.rate });
  history.replaceState(null, "", "#" + encodeURIComponent(s));
  try { localStorage.setItem("teamVillage", s); } catch { /* private mode */ }
}

// ---------- the monitor's filters (same rules as the monitor page) ----------
const dayMs = (d) => { const t = new Date(d + "T00:00").getTime(); return Number.isFinite(t) ? t : 0; };
function since() {
  if (F.range === "all") return 0;
  if (F.range === "custom") return F.from ? dayMs(F.from) : 0;
  return now() - RANGES[F.range] * H;
}
function until() { return F.range === "custom" && F.to ? dayMs(F.to) + DAY : Infinity; }
const inWin = (t) => t >= since() && t < until();
function rangeLabel() {
  if (F.range === "all") return "all time";
  if (F.range === "custom") return `${F.from || "start"} → ${F.to || "now"}`;
  return F.range;
}
const has = (arr, v) => !arr.length || arr.includes(v);
function match(...parts) { const q = F.q.trim().toLowerCase(); return !q || parts.join(" ").toLowerCase().includes(q); }
const isHeld = (p) => ((D && D.held) || []).includes(p);
function tasks(opts = {}) {
  return D.jobs.filter((j) => (opts.anyProject || has(F.project, j.project)) && (opts.anyAgent || has(F.agent, j.agent))
    && (opts.anyState || has(F.tstate, j.state))
    && ((j.state === "running" && until() > now()) || inWin(j.end || j.start))
    && match(j.label, j.id, j.items.join(" "), j.model));
}
function items(opts = {}) {
  return D.items.filter((i) => (opts.anyProject || has(F.project, i.project)) && (opts.anyAgent || has(F.agent, i.agent))
    && (opts.anyState || has(F.bstate, i.status))
    && (OPEN.has(i.status) || i.status === "blocked" || inWin(i.since) || opts.allTime)
    && match(i.title, i.id, i.note, i.ask));
}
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
const askKey = (i) => (i.ask || "").toLowerCase().replace(/^(owner action:\s*)?(owner( money| account)?:?\s*)/, "").replace(/[^a-z ]/g, "").split(" ").filter((w) => w.length > 3).slice(0, 6).join(" ");
const TOPICS = [
  [/team chrome|19222|owner'?s laptop|owner laptop|the laptop/, "Turn on your laptop with the Team Chrome window open"],
  [/zarinpal/, "Zarinpal: send the merchant ID / fill the identity form"],
  [/\$4\.99|real .{0,20}(payment|purchase|order)|credit pack|stars purchase|credited hub payment/, "Make one real test payment"],
  [/zoho campaigns plan|campaigns view|campaigns plan/, "Zoho Campaigns: pick and buy the plan"],
  [/national id|sheba|shaba/, "Iranian mobile + national ID + Sheba for the ad networks"],
  [/\/revoke/, "BotFather /revoke from your Telegram"],
  [/token-guard|git am |push commit|guard\/team patches|lib\/watch\.py/, "Team repo: pushes and patches waiting for the operator"],
];
function topicOf(i) { const n = (i.ask || "").toLowerCase(); for (const [re, t] of TOPICS) if (re.test(n)) return t; return ""; }
function actions(list) {
  const m = new Map();
  for (const i of list.filter((x) => x.status === "blocked" && why(x) === "action")) {
    const k = topicOf(i) || i.project + "|" + askKey(i);
    (m.get(k) || m.set(k, []).get(k)).push(i);
  }
  return [...m.values()];
}
const doneIn = (i, from = since(), to = until()) => i.history.some(([s, t]) => s === "done" && t >= from && t < to);

// ---------- the game model, rebuilt when new data arrives ----------
function buildModel() {
  const t = now(), d30 = t - 30 * DAY, today = dayStart(t);
  const P = new Map(), A = new Map();
  const p = (k) => P.get(k) || P.set(k, { id: k, done: 0, act: 0, today: 0, left: 0, blocked: 0, freeze: 0 }).get(k);
  const a = (k) => A.get(k) || A.set(k, { id: k, done: 0, all: 0, recent: 0 }).get(k);
  for (const j of D.jobs) {
    const x = p(j.project), h = a(j.agent);
    h.all++;
    if (j.state === "done") { x.done++; h.done++; if (j.end >= today) x.today++; }
    if ((j.end || j.start) >= d30 || j.state === "running") { x.act++; h.recent++; }
  }
  for (const i of D.items) {
    const x = p(i.project);
    if (!FINAL.has(i.status)) x.act++;
    if (OPEN.has(i.status)) x.left++;
    if (i.status === "blocked") { x.blocked++; if (why(i) === "freeze") x.freeze++; }
  }
  const quests = actions(D.items).map((g) => ({
    key: topicOf(g[0]) || g[0].project + "|" + askKey(g[0]),
    title: topicOf(g[0]) || g[0].ask, ask: g[0].ask, items: g, projects: [...new Set(g.map((i) => i.project))],
    since: Math.min(...g.map((i) => i.since || i.updated || t)),
  })).sort((x, y) => y.items.length - x.items.length || x.since - y.since);
  const qn = (id) => quests.filter((q) => q.projects.includes(id)).length;
  const live = [...P.values()].filter((x) => x.id !== "other" && (isHeld(x.id) || (x.act > 0 && (x.done >= 5 || x.left + x.blocked > 0))));
  const front = live.filter((x) => !isHeld(x.id)).sort((x, y) => y.done - x.done).slice(0, FRONT.length);
  const back = live.filter((x) => !front.includes(x)).sort((x, y) => isHeld(x.id) - isHeld(y.id) || y.done - x.done).slice(0, BACK.length);
  const order = [...live].sort((x, y) => y.done - x.done).map((x) => x.id);
  const color = (id) => isHeld(id) ? "#8a93a8" : PCOLORS[order.indexOf(id) % PCOLORS.length];
  const B = [
    ...front.map((x, k) => ({ ...x, x: FRONT[k][0], y: FRONT[k][1], small: false })),
    ...back.map((x, k) => ({ ...x, x: BACK[k][0], y: BACK[k][1], small: true })),
  ].map((b) => ({ ...b, c: color(b.id), paused: isHeld(b.id), lvl: Math.floor(Math.sqrt(b.done)), quests: qn(b.id) }));
  const heroes = [...A.values()].filter((h) => h.all > 0 && h.id !== "?").sort((x, y) => y.recent - x.recent || y.done - x.done).slice(0, 14)
    .map((h) => ({ ...h, cls: heroClass(h.id), c: heroColor(h.id) }));
  M = { B, heroes, quests, projects: P, today };
}
const lvl = (d) => { const v = Math.sqrt(d / 2) + 1; return { l: Math.floor(v), p: Math.round((v % 1) * 100), next: Math.ceil(2 * Math.pow(Math.floor(v), 2)) }; };
function energy() {
  const b = D.budget || {}, hold = b.hold, last = b.last || {}, t = now(), start = dayStart(t), smp = b.samples || [];
  let base = null;
  for (const [ts, v] of smp) { if (ts <= start) base = v; else { if (base === null) base = v; break; } }
  const cur = smp.length ? smp[smp.length - 1][1] : null;
  const fromSamples = base !== null && cur !== null ? Math.max(0, cur - base) : 0;
  const cap = Number((hold || last).cap || 14);
  const used = hold ? Number(hold.used || 0) : fromSamples;
  return { used, cap, stop: 9, level: b.level || "ok", why: (hold || {}).why || "", start, base };
}
const night = () => S.replay === null && D && (["stop", "hold"].includes((D.budget || {}).level) || !D.gateway.active);
const hallOk = () => D.gateway.active && D.gateway.answers;
const limited = () => D.claude_limited_until && D.claude_limited_until > now();
function workingAt() {
  const t = S.replay ?? now(), live = S.replay === null, m = new Map();
  for (const j of D.jobs) {
    if (m.has(j.agent)) continue;
    if (live ? j.state === "running" : (j.start && j.start <= t && (j.end ? j.end >= t : j.state === "running"))) m.set(j.agent, j);
  }
  return m;
}
function heroMode(id, wm) {
  const j = wm.get(id), t = S.replay ?? now();
  if (j) {
    const quiet = (t - (j.last || j.start)) / 60e3;
    if (S.replay === null && quiet > STUCK_MIN) return { mode: "stuck", job: j, quiet };
    return { mode: "working", job: j, mins: (t - j.start) / 60e3 };
  }
  return { mode: night() ? "sleeping" : "idle" };
}
const MODE_TEXT = { working: "working", stuck: "stuck", idle: "resting at the campfire", sleeping: "sleeping" };
const cleanLabel = (l) => String(l || "").replace(/^\s*[A-Za-z0-9_.-]+\s*:\s*/, "");

// ---------- the world ----------
const dimP = (id) => F.project.length && !F.project.includes(id);
const dimA = (id) => F.agent.length && !F.agent.includes(id);
function building(b) {
  const w = b.small ? 100 : 132, h = b.small ? 62 : 82, x = b.x - w / 2, y = b.y - h, lit = !b.paused, day = !night();
  const label = `${b.id} · ${b.paused ? "paused" : "Lv " + b.lvl}`;
  const sw = Math.max(112, label.length * 7.6 + 18), win = lit ? (day ? "#a8d0ff" : "#ffd77a") : "#3a4053", roof = b.paused ? "#5b6378" : b.c;
  let s = `<g class="pick ${S.pane === "b:" + b.id ? "on" : ""}" data-b="${esc(b.id)}" tabindex="0" role="button" aria-label="${esc(b.id)}, level ${b.lvl}${b.quests ? `, ${b.quests} quests for you` : ""}" opacity="${dimP(b.id) ? 0.3 : 1}">`;
  s += `<rect class="ring" x="${x - 14}" y="${y - 74}" width="${w + 28}" height="${h + 92}" rx="16" fill="#ffcf5a22" stroke="#ffcf5a" stroke-width="2"/>`;
  s += `<ellipse cx="${b.x}" cy="${b.y + 4}" rx="${w / 2 + 14}" ry="10" fill="#000" opacity=".3"/>`;
  s += `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="5" fill="${b.paused ? "#4a5266" : "#efe2c6"}"/><rect x="${x}" y="${y}" width="${w}" height="9" fill="#000" opacity=".13"/>`;
  s += `<polygon points="${x - 12},${y + 3} ${b.x},${y - 44} ${x + w + 12},${y + 3}" fill="${roof}"/><polygon points="${b.x},${y - 44} ${x + w + 12},${y + 3} ${b.x + 12},${y + 3}" fill="#000" opacity=".15"/>`;
  s += `<rect x="${b.x - 12}" y="${y + h - 32}" width="24" height="32" rx="4" fill="${b.paused ? "#2d3240" : "#6b4a2b"}"/>`;
  s += `<rect x="${x + 12}" y="${y + 18}" width="24" height="20" rx="3" fill="${win}"/><rect x="${x + w - 36}" y="${y + 18}" width="24" height="20" rx="3" fill="${win}"/>`;
  if (lit && !day) s += `<circle cx="${x + 24}" cy="${y + 28}" r="20" fill="#ffd77a" opacity=".12"/><circle cx="${x + w - 24}" cy="${y + 28}" r="20" fill="#ffd77a" opacity=".12"/>`;
  if (b.paused) s += `<path d="M${b.x - 14} ${y + h - 26} l28 16 M${b.x - 14} ${y + h - 10} l28 -16" stroke="#8a6a40" stroke-width="4"/>`;
  if (b.freeze && !b.paused) s += `<g aria-hidden="true"><rect x="${b.x - 16}" y="${y + h - 6}" width="32" height="6" fill="#7a7f95"/><rect x="${b.x - 16}" y="${y + h - 26}" width="4" height="26" fill="#7a7f95"/><rect x="${b.x + 12}" y="${y + h - 26}" width="4" height="26" fill="#7a7f95"/><circle cx="${b.x}" cy="${y + h - 14}" r="6" fill="#ffcf5a"/><rect x="${b.x - 2}" y="${y + h - 14}" width="4" height="6" fill="#3a2600"/></g>`;
  if (b.blocked > 15 && !b.paused) s += `<g aria-hidden="true"><rect x="${x + w - 6}" y="${y + h - 16}" width="30" height="6" fill="#c9372c"/><rect x="${x + w - 6}" y="${y + h - 16}" width="6" height="6" fill="#f4f1e8"/><rect x="${x + w + 6}" y="${y + h - 16}" width="6" height="6" fill="#f4f1e8"/><rect x="${x + w - 2}" y="${y + h - 10}" width="3" height="10" fill="#6b4a2b"/><rect x="${x + w + 17}" y="${y + h - 10}" width="3" height="10" fill="#6b4a2b"/></g>`;
  s += `<g translate="no"><rect x="${b.x - sw / 2}" y="${y - 72}" width="${sw}" height="22" rx="7" fill="#2a1f14" stroke="#7a5a34" stroke-width="2"/><text x="${b.x}" y="${y - 56}" text-anchor="middle" font-size="13" font-weight="800" fill="#ffe9c2">${esc(label)}</text></g>`;
  if (!b.paused) s += `<rect x="${b.x - 46}" y="${y - 46}" width="92" height="18" rx="9" fill="#0b1022cc"/><text x="${b.x}" y="${y - 33}" text-anchor="middle" font-size="11.5" font-weight="700" fill="#5fd98f">✓ ${b.today} today</text>`;
  if (b.quests) s += `<g class="hop"><circle cx="${x + w + 6}" cy="${y - 18}" r="15" fill="#ffcf5a" stroke="#7a5200" stroke-width="2"/><text x="${x + w + 6}" y="${y - 12}" text-anchor="middle" font-size="18" font-weight="800" fill="#3a2600">!</text></g>`;
  return s + "</g>";
}
function townHall() {
  const x = 980, y = 470, ok = hallOk(), word = ok ? "healthy" : D.gateway.active ? "not answering" : "closed";
  let s = `<g class="pick ${S.pane === "hall" ? "on" : ""}" data-hall="1" tabindex="0" role="button" aria-label="Town hall: OpenClaw ${word}">`;
  s += `<rect class="ring" x="${x - 80}" y="${y - 136}" width="160" height="176" rx="16" fill="#ffcf5a22" stroke="#ffcf5a" stroke-width="2"/>`;
  s += `<ellipse cx="${x}" cy="${y + 4}" rx="76" ry="10" fill="#000" opacity=".3"/><rect x="${x - 62}" y="${y - 66}" width="124" height="66" rx="4" fill="#d9d4ea"/>`;
  [-44, -14, 16, 46].forEach((dx) => { s += `<rect x="${x + dx - 5}" y="${y - 62}" width="10" height="62" fill="#bdb6d6"/>`; });
  s += `<polygon points="${x - 72},${y - 64} ${x},${y - 100} ${x + 72},${y - 64}" fill="#7f8fc9"/><rect x="${x - 3}" y="${y - 128}" width="4" height="30" fill="#5a4a3a"/>`;
  s += `<polygon points="${x + 1},${y - 128} ${x + 28},${y - 120} ${x + 1},${y - 112}" fill="${ok ? "#5fd98f" : "#ff6b5e"}"/>`;
  if (!ok) s += `<circle class="smoke" cx="${x + 40}" cy="${y - 90}" r="10" fill="#9aa0b5"/><circle class="smoke" style="animation-delay:1.2s" cx="${x + 46}" cy="${y - 96}" r="8" fill="#9aa0b5"/>`;
  s += `<rect x="${x - 14}" y="${y - 30}" width="28" height="30" rx="4" fill="${D.gateway.active ? "#5a4a3a" : "#2d3240"}"/>`;
  const tw = Math.max(116, (13 + word.length) * 7.4);
  s += `<rect x="${x - tw / 2}" y="${y + 10}" width="${tw}" height="20" rx="7" fill="#2a1f14"/><text x="${x}" y="${y + 24}" text-anchor="middle" font-size="12" font-weight="800" fill="${ok ? "#ffe9c2" : "#ff8b80"}">Town hall · ${word}</text>`;
  return s + "</g>";
}
function heroSvg(hh, x, y, st8, lift) {
  const mode = st8.mode, sel = S.pane === "h:" + hh.id;
  let say = st8.job ? cleanLabel(st8.job.label) : "";
  let s = `<g class="pick ${sel ? "on" : ""}" data-h="${esc(hh.id)}" tabindex="0" role="button" aria-label="${esc(hh.id)}, ${MODE_TEXT[mode]}${say ? ": " + esc(say) : ""}" opacity="${dimA(hh.id) ? 0.3 : 1}">`;
  s += `<circle class="ring" cx="${x}" cy="${y + 6}" r="30" fill="#ffcf5a22" stroke="#ffcf5a" stroke-width="2"/>`;
  s += `<g class="${mode === "working" ? "bob" : ""}"><ellipse cx="${x}" cy="${y + 32}" rx="14" ry="4" fill="#000" opacity=".35"/>`;
  if (mode === "sleeping") {
    s += `<rect x="${x - 18}" y="${y + 16}" width="36" height="14" rx="6" fill="${hh.c}"/><rect x="${x - 20}" y="${y + 10}" width="14" height="12" rx="5" fill="#f4d3b5"/><rect x="${x - 21}" y="${y + 8}" width="16" height="6" rx="3" fill="#3a2a22"/><text class="zz" x="${x + 2}" y="${y + 4}" font-size="14" font-weight="800" fill="#c9d4ff">z</text><text class="zz" style="animation-delay:.8s" x="${x + 10}" y="${y - 6}" font-size="11" font-weight="800" fill="#c9d4ff">z</text>`;
  } else {
    s += `<rect x="${x - 8}" y="${y + 20}" width="6" height="12" fill="#2b2f45"/><rect x="${x + 2}" y="${y + 20}" width="6" height="12" fill="#2b2f45"/><rect x="${x - 11}" y="${y}" width="22" height="22" rx="5" fill="${hh.c}"/><rect x="${x - 10}" y="${y - 20}" width="20" height="20" rx="6" fill="#f4d3b5"/><rect x="${x - 11}" y="${y - 22}" width="22" height="8" rx="4" fill="#3a2a22"/><rect x="${x - 5}" y="${y - 10}" width="3" height="4" fill="#20232f"/><rect x="${x + 2}" y="${y - 10}" width="3" height="4" fill="#20232f"/>`;
    if (mode === "working" || mode === "stuck") s += `<rect x="${x + 8}" y="${y + 10}" width="18" height="12" rx="2" fill="#cfd8ea"/><rect x="${x + 10}" y="${y + 12}" width="14" height="7" fill="#6f9bff"/>`;
  }
  s += "</g>";
  if (mode === "working" && st8.mins > SLOW_MIN) s += `<g aria-hidden="true"><title>over ${SLOW_MIN} min on this task</title><rect x="${x - 30}" y="${y - 30}" width="16" height="20" rx="4" fill="#ffa94d"/><path d="M${x - 27} ${y - 27}h10l-5 7 5 7h-10l5-7z" fill="#3a2600"/></g>`;
  if (mode === "stuck") { s += `<g class="hop"><circle cx="${x + 22}" cy="${y - 18}" r="13" fill="#c9372c" stroke="#fff" stroke-width="2"/><text x="${x + 22}" y="${y - 12}" text-anchor="middle" font-size="17" font-weight="800" fill="#fff">!</text></g>`; say = "no activity " + Math.round(st8.quiet) + " min"; }
  if (say) {
    const t = say.length > 24 ? say.slice(0, 23) + "…" : say, w = t.length * 6.6 + 24, bx = Math.max(6, Math.min(1194 - w, x - w / 2)), bad = mode === "stuck", by = y - 62 - lift;
    if (lift) s += `<line x1="${x}" y1="${by + 26}" x2="${x}" y2="${y - 36}" stroke="#fff" stroke-width="2"/>`;
    s += `<rect x="${bx}" y="${by}" width="${w}" height="26" rx="11" fill="${bad ? "#c9372c" : "#fffdf5"}"/><polygon points="${x - 6},${y - 37} ${x + 6},${y - 37} ${x},${y - 29}" fill="${bad ? "#c9372c" : "#fffdf5"}"/><text x="${bx + w / 2}" y="${by + 17}" text-anchor="middle" font-size="12" font-weight="700" fill="${bad ? "#fff" : "#1c2236"}">${esc(t)}</text>`;
  }
  s += `<text x="${x}" y="${y + 48}" text-anchor="middle" font-size="12" font-weight="800" fill="#fff" stroke="#0b1022" stroke-width="3" paint-order="stroke" translate="no">${esc(hh.id)}</text>`;
  return s + "</g>";
}
function world() {
  const day = !night(), W = 1200, Hh = 640;
  let s = `<defs><linearGradient id="sky" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${day ? "#6fb4ff" : "#141b3d"}"/><stop offset="1" stop-color="${day ? "#bfe3ff" : "#2c3a6e"}"/></linearGradient></defs>`;
  s += `<rect x="-1500" y="-900" width="4200" height="1400" fill="url(#sky)"/>`;
  if (day) s += `<circle cx="1150" cy="62" r="30" fill="#fff3b0"/><g fill="#fff" opacity=".9"><ellipse cx="300" cy="70" rx="50" ry="14"/><ellipse cx="330" cy="60" rx="30" ry="14"/><ellipse cx="760" cy="100" rx="60" ry="15"/></g>`;
  else { [[90, 50], [200, 90], [320, 40], [450, 80], [610, 50], [700, 95], [880, 40], [960, 110], [1130, 120], [530, 30]].forEach(([x, y]) => { s += `<circle cx="${x}" cy="${y}" r="1.8" fill="#fff" opacity=".8"/>`; }); s += `<circle cx="1150" cy="62" r="24" fill="#fdf1c7"/><circle cx="1160" cy="55" r="21" fill="#1c2550"/>`; }
  s += `<path d="M-1500 225 L0 230 Q300 180 600 215 T1200 205 L2700 205 V1800 H-1500Z" fill="${day ? "#5aa86a" : "#24453a"}"/><path d="M-1500 360 L0 360 Q350 320 640 350 T1200 340 L2700 340 V1800 H-1500Z" fill="${day ? "#6cbf78" : "#2d5644"}"/>`;
  s += `<path d="M-1500 420 Q600 395 2700 420 V446 Q600 421 -1500 446Z" fill="${day ? "#d8c08a" : "#6b5a3e"}"/>`;
  [[40, 300], [1160, 330], [530, 250], [95, 215]].forEach(([x, y]) => { s += `<g aria-hidden="true"><rect x="${x - 3}" y="${y}" width="7" height="24" fill="#4a3424"/><circle cx="${x}" cy="${y - 6}" r="19" fill="${day ? "#3f8f55" : "#1f4a33"}"/><circle cx="${x + 6}" cy="${y - 13}" r="12" fill="${day ? "#57a86a" : "#2a6145"}"/></g>`; });
  M.B.filter((b) => b.small).forEach((b) => { s += building(b); });
  M.B.filter((b) => !b.small).forEach((b) => { s += building(b); });
  s += townHall();
  const fx = 470, fy = 488;
  s += `<g aria-hidden="true"><ellipse cx="${fx}" cy="${fy + 12}" rx="90" ry="20" fill="#ffb347" opacity="${day ? 0 : 0.15}"/><rect x="${fx - 20}" y="${fy + 2}" width="40" height="8" rx="3" fill="#5a3b22" transform="rotate(12 ${fx} ${fy})"/><rect x="${fx - 20}" y="${fy + 2}" width="40" height="8" rx="3" fill="#6b4a2b" transform="rotate(-12 ${fx} ${fy})"/><g class="flame"><path d="M${fx} ${fy - 30} C${fx + 16} ${fy - 8} ${fx + 12} ${fy + 5} ${fx} ${fy + 5} C${fx - 12} ${fy + 5} ${fx - 16} ${fy - 8} ${fx} ${fy - 30}Z" fill="#ff8a3d"/><path d="M${fx} ${fy - 14} C${fx + 7} ${fy - 4} ${fx + 6} ${fy + 4} ${fx} ${fy + 4} C${fx - 6} ${fy + 4} ${fx - 7} ${fy - 4} ${fx} ${fy - 14}Z" fill="#ffd36b"/></g></g>`;
  const wm = workingAt(), per = {}, idle = [];
  M.heroes.forEach((hh) => {
    const m = heroMode(hh.id, wm);
    const b = m.job && M.B.find((q) => q.id === m.job.project);
    if (b) { const i = per[b.id] = per[b.id] || 0; per[b.id]++; s += heroSvg(hh, b.x - 40 + i * 76, b.y + 40, m, i * 34); }
    else if (m.job) { const i = per._hall = per._hall || 0; per._hall++; s += heroSvg(hh, 900 - i * 70, 520, m, i * 34); }
    else idle.push([hh, m]);
  });
  idle.forEach(([hh, m], i) => { const n = idle.length, row = i % 2, half = Math.ceil(n / 2), sx = fx - (n - 1) * 33 - 40 + i * 66 + (i >= half ? 80 : 0); s += heroSvg(hh, sx, fy - 26 + row * 18, m, 0); });
  if (limited()) { s += `<g aria-hidden="true"><rect x="-1500" y="-900" width="4200" height="2700" fill="#0a0f22" opacity=".35"/><g fill="#5d6687"><ellipse cx="300" cy="90" rx="160" ry="40"/><ellipse cx="760" cy="80" rx="200" ry="45"/></g>`; for (let i = 0; i < 60; i++) { const rx = (i * 97) % 1200, ry = (i * 53) % 600; s += `<line class="rain" x1="${rx}" y1="${ry}" x2="${rx - 6}" y2="${ry + 16}" stroke="#9fb4ff" stroke-width="2" opacity=".6"/>`; } s += "</g>"; }
  const svg = $("world");
  if (shown.get(svg) !== s) { svg.setAttribute("viewBox", `0 0 ${W} ${Hh}`); svg.setAttribute("preserveAspectRatio", "xMidYMid meet"); svg.innerHTML = s; shown.set(svg, s); }
}

// ---------- time buckets: the day dial, the hourly report and the charts ----------
function buckets(dailyAfterH, minBars = 1) {
  const t = now();
  let first = t; for (const j of D.jobs) if (j.start && j.start < first) first = j.start;
  const lo = Math.max(since(), first - H), hi = Math.min(until(), t + 1);
  const daily = hi - lo > dailyAfterH * H, step = daily ? DAY : H;
  const floorDay = (x) => { const d = new Date(x); d.setHours(0, 0, 0, 0); return d.getTime(); };
  const end = daily ? floorDay(hi) + DAY : Math.ceil(hi / H) * H;
  let start = daily ? floorDay(lo) : Math.floor(lo / H) * H;
  start = Math.min(start, end - minBars * step);
  const b = [];
  for (let x = start; x < end; x += step) b.push({ t: x, started: 0, done: 0, bad: 0, tok: 0, idone: 0, iblock: 0, pts: 0, projects: new Map() });
  const at = (ms) => (ms >= Math.max(start, since()) && ms < Math.min(end, until()) ? b[Math.floor((ms - start) / step)] : null);
  for (const j of tasks()) {
    const s0 = at(j.start); if (s0) s0.started++;
    const e = j.state !== "running" && at(j.end);
    if (e) { if (j.state === "done") e.done++; else e.bad++; e.tok += j.tokens; e.projects.set(j.project, (e.projects.get(j.project) || 0) + 1); }
  }
  for (const i of items()) for (const [s1, ts] of i.history) { const x = at(ts); if (!x) continue; if (s1 === "done") x.idone++; if (s1 === "blocked") x.iblock++; }
  const smp = (D.budget || {}).samples || [];
  for (let k = 1; k < smp.length; k++) { const d = smp[k][1] - smp[k - 1][1], x = at(smp[k][0]); if (x && d > 0 && d < 20) x.pts += d; }
  return { b, daily, step };
}
const bucketLabel = (x, daily) => daily ? fmtDayW.format(x.t) : fmtT(x.t) + "–" + pad(new Date(x.t + H).getHours()) + ":00";

// ---------- HUD ----------
function liveText() {
  const age = now() - lastOk, stale = !lastOk || age > 3 * 60e3 || (D && now() - D.generated > 4 * 60e3);
  return { cls: "pill " + (stale ? "bad" : "ok"), text: !lastOk ? (lastErr || "connecting…") : stale ? `Data is old: from ${ago(D.generated)}` : `Live · ${ago(D.generated)}` };
}
function tick() {
  const l = liveText();
  for (const id of ["live", "live2"]) { const el = $(id); el.className = l.cls; el.textContent = l.text; }
  const t = S.replay ?? now();
  $("clock").textContent = `${fmtTime.format(t)}${S.replay !== null ? " · replay" : ""}`;
  $("clock").title = fmtDayW.format(t);
}
function rangeButtons() {
  return Object.keys(RANGES).map((r) => `<button type="button" data-r="${r}" class="${F.range === r ? "on" : ""}" aria-pressed="${F.range === r}">${RANGE_NAME[r] || r}</button>`).join("")
    + (F.range === "custom" ? `<span class="dates"><input type="date" data-d="from" aria-label="From date" value="${esc(F.from)}"> → <input type="date" data-d="to" aria-label="To date" value="${esc(F.to)}"></span>` : "");
}
function put(el, html) { if (shown.get(el) !== html) { el.innerHTML = html; shown.set(el, html); } }
function hud() {
  tick();
  const ts = tasks({ anyState: true }), its = items({ anyState: true });
  $("rDone").textContent = ts.filter((x) => x.state === "done").length;
  $("rFail").textContent = ts.filter((x) => BAD.has(x.state)).length;
  $("rRange").textContent = rangeLabel();
  $("rLeft").textContent = its.filter((i) => OPEN.has(i.status)).length;
  $("rBlocked").textContent = its.filter((i) => i.status === "blocked").length;
  $("rTok").textContent = fmtN(ts.reduce((a, x) => a + x.tokens, 0));
  $("rHall").textContent = hallOk() ? "Healthy" : D.gateway.active ? "Not answering" : "OpenClaw stopped";
  $("hallChip").style.color = hallOk() ? "" : "var(--badt)";
  const e = energy(), left = Math.max(0, e.cap - e.used);
  $("energyBar").style.width = (left / e.cap) * 100 + "%";
  $("energyBar").className = e.used >= e.stop ? "low" : "";
  $("energyStop").style.left = ((e.cap - e.stop) / e.cap) * 100 + "%";
  $("energyTxt").textContent = `${fmt1.format(left)} left`;
  $("energyChip").title = `Today's budget: ${fmt1.format(e.used)} of ${e.cap} points used (the team stops at ${e.stop}). ${e.why}`;
  const lim = $("limitChip"); lim.hidden = !limited(); if (limited()) lim.textContent = "Claude limit storm until " + fmtT(D.claude_limited_until);
  const nb = $("night");
  nb.hidden = !night();
  if (night()) nb.textContent = !D.gateway.active ? "Night: OpenClaw is stopped. The heroes sleep until it starts again." : `Night: today's energy is spent (${fmt1.format(e.used)} of ${e.cap}). The team sleeps until the new day at 21:30 Amsterdam. Work you send yourself still runs.`;
  $("nowBtn").hidden = S.replay === null;
  $("questsPanel").hidden = !!S.pane;
  $("qn").textContent = M.quests.length ? `· ${M.quests.length}` : "";
  const qb = $("bookBadge"); qb.hidden = !M.quests.length; qb.textContent = M.quests.length; qb.title = "Things only you can do";
  put($("quests"), M.quests.map((q, i) => {
    const a = Math.max(0, Math.round((now() - q.since) / DAY)), col = a > 14 ? "#ff6b5e" : a > 7 ? "#ffa94d" : "#ffcf5a";
    return `<button class="q" type="button" data-q="${i}"><span class="bang" style="background:${col}" aria-hidden="true">!</span><span><span class="t">${esc(q.title.slice(0, 90))}</span><span class="r">Unblocks ${q.items.length} job${q.items.length > 1 ? "s" : ""}</span> · <span class="age" style="color:${col}">waiting ${a} day${a === 1 ? "" : "s"}</span></span></button>`;
  }).join("") || '<div class="empty">Nothing waits for you. 🎉</div>');
  const typing = document.activeElement && document.activeElement.matches("#dial input");
  if (!typing) put($("dial"), rangeButtons());
  const { b, daily } = buckets(48, 6);
  const mx = Math.max(1, ...b.map((x) => x.done + x.bad));
  $("dayHint").textContent = daily ? "one bar per day" : "click a bar to replay that hour";
  put($("bars"), b.map((x) => {
    const on = S.replay !== null && !daily && S.replay >= x.t && S.replay < x.t + H;
    return `<button type="button" ${daily ? "" : `data-replay="${x.t + H / 2}"`} class="${on ? "on" : ""}" aria-label="${esc(bucketLabel(x, daily))}: ${x.done} done, ${x.bad} failed"><i style="height:${(x.done / mx) * 100}%;background:var(--ok)"></i><i style="height:${(x.bad / mx) * 100}%;background:#ff6b5e"></i></button>`;
  }).join(""));
  const lab = (x) => daily ? fmtDay.format(x.t) : fmtHour.format(x.t);
  $("ax0").textContent = lab(b[0]); $("ax1").textContent = lab(b[Math.floor(b.length / 2)]);
  const wm = workingAt();
  put($("party"), M.heroes.map((hh) => {
    const L = lvl(hh.done), m = heroMode(hh.id, wm), dot = { working: "var(--ok)", stuck: "#ff6b5e", idle: "#8a93a8", sleeping: "#6f7fb8" }[m.mode];
    return `<button class="hero ${S.pane === "h:" + hh.id ? "on" : ""}" type="button" data-h="${esc(hh.id)}" aria-label="${esc(hh.id)}, ${hh.cls}, level ${L.l}, ${MODE_TEXT[m.mode]}" style="opacity:${dimA(hh.id) ? 0.4 : 1}"><span class="pt" style="background:${hh.c}">${esc(hh.id.slice(0, 2).toUpperCase())}<i style="background:${dot}"></i></span><span class="nm" translate="no">${esc(hh.id)}</span><span class="lv">Lv ${L.l}</span><span class="xp"><i style="width:${L.p}%"></i></span></button>`;
  }).join(""));
  put($("log"), logEvents(10).map((e) => `<div class="e"><time>${esc(fmtT(e.t))}</time><span>${e.html}</span></div>`).join("") || '<div class="empty">Quiet so far.</div>');
}
function logEvents(n) {
  const t = S.replay ?? now(), out = [];
  const okA = (a) => has(F.agent, a), okP = (p) => has(F.project, p);
  for (const j of D.jobs) {
    if (!okA(j.agent) || !okP(j.project)) continue;
    const word = { done: ["finished", "var(--ok)"], failed: ["failed on", "var(--badt)"], killed: ["was stopped on", "var(--badt)"], timeout: ["ran out of time on", "var(--badt)"] }[j.state];
    if (word && j.end && j.end <= t) out.push({ t: j.end, html: `<b translate="no">${esc(j.agent)}</b> <span style="color:${word[1]}">${word[0]}</span> ${esc(cleanLabel(j.label))} <span style="color:var(--mut)">(${esc(j.project)})</span>` });
    if (j.start && j.start <= t && j.start > t - 2 * DAY) out.push({ t: j.start, html: `<b translate="no">${esc(j.agent)}</b> <span style="color:var(--blue)">set out on</span> ${esc(cleanLabel(j.label))}` });
  }
  for (const i of D.items) {
    if (!okA(i.agent) || !okP(i.project)) continue;
    for (const [s1, ts] of i.history) if (ts <= t && ts > t - 3 * DAY && (s1 === "done" || s1 === "blocked")) out.push({ t: ts, html: `Job <span style="color:${s1 === "done" ? "var(--ok)" : "var(--badt)"}">${s1 === "done" ? "completed" : "blocked"}</span>: ${esc(i.title.slice(0, 70))} <span style="color:var(--mut)">(${esc(i.project)})</span>` });
  }
  return out.sort((a, b) => b.t - a.t).slice(0, n);
}

// ---------- charts (drawn at real pixel size) ----------
const charts = new Map();
function chart(id, draw) {
  const el = $(id); if (!el) return;
  const svg = el.querySelector("svg");
  const run = () => { const W = svg.clientWidth, Hh = svg.clientHeight; if (W > 0) svg.innerHTML = draw(W, Hh); };
  run();
  if (charts.has(id)) charts.get(id).disconnect();
  const ro = new ResizeObserver(run); ro.observe(svg); charts.set(id, ro);
}
function axis(W, Hh, m, maxY, ticks, fmt) {
  let s = "";
  for (let i = 0; i <= ticks; i++) { const v = (maxY * i) / ticks, y = Hh - m.b - ((Hh - m.t - m.b) * i) / ticks; s += `<line x1="${m.l}" x2="${W - m.r}" y1="${y}" y2="${y}" stroke="#2e3760"/><text x="${m.l - 6}" y="${y + 4}" text-anchor="end" font-size="11" fill="#c2c8da">${fmt(v)}</text>`; }
  return s;
}
const emptySvg = (W, Hh, t) => `<text x="${W / 2}" y="${Hh / 2}" text-anchor="middle" font-size="13" fill="#c2c8da">${esc(t)}</text>`;
function barsSvg(W, Hh, list, colors, fmt) {
  if (!list.length) return emptySvg(W, Hh, "No data in this range");
  const m = { l: 40, r: 8, t: 8, b: 22 }, n = list.length, bw = (W - m.l - m.r) / n, mx = Math.max(1, ...list.map((x) => x.v.reduce((a, b) => a + b, 0)));
  let s = axis(W, Hh, m, mx, 3, fmt || ((v) => fmtC.format(Math.round(v))));
  const stepL = Math.ceil(n / (W < 520 ? 5 : 10));
  list.forEach((x, i) => {
    let y = Hh - m.b;
    x.v.forEach((v, j) => { const h = ((Hh - m.t - m.b) * v) / mx; y -= h; s += `<rect x="${m.l + i * bw + 1}" y="${y}" width="${Math.max(1, bw - 2)}" height="${h}" fill="${colors[j]}"><title>${esc(x.lab)}: ${x.v.map((q) => fmtC.format(q)).join(" / ")}</title></rect>`; });
    if (i % stepL === 0) s += `<text x="${m.l + i * bw + bw / 2}" y="${Hh - 6}" text-anchor="middle" font-size="11" fill="#c2c8da">${esc(x.lab)}</text>`;
  });
  return s;
}
function lineSvg(W, Hh, pts, maxY, refs, color, fmtX, fill) {
  if (pts.length < 2) return emptySvg(W, Hh, "Not enough data yet");
  const m = { l: 40, r: 10, t: 10, b: 22 }, x0 = pts[0][0], x1 = pts[pts.length - 1][0], X = (t) => m.l + ((W - m.l - m.r) * (t - x0)) / ((x1 - x0) || 1), Y = (v) => Hh - m.b - ((Hh - m.t - m.b) * v) / maxY;
  let s = axis(W, Hh, m, maxY, 4, (v) => fmt1.format(v));
  (refs || []).forEach(([v, l, c]) => { s += `<line x1="${m.l}" x2="${W - m.r}" y1="${Y(v)}" y2="${Y(v)}" stroke="${c}" stroke-dasharray="5 4" stroke-width="2"/><text x="${W - m.r - 4}" y="${Y(v) - 5 < 12 ? Y(v) + 14 : Y(v) - 5}" text-anchor="end" font-size="11.5" font-weight="700" fill="${c}">${esc(l)}</text>`; });
  const d = pts.map((p, i) => `${i ? "L" : "M"}${X(p[0]).toFixed(1)} ${Y(p[1]).toFixed(1)}`).join(" ");
  if (fill) s += `<path d="${d} L${X(x1)} ${Y(0)} L${X(x0)} ${Y(0)}Z" fill="${color}" opacity=".18"/>`;
  s += `<path d="${d}" fill="none" stroke="${color}" stroke-width="3" stroke-linejoin="round"/>`;
  const last = pts[pts.length - 1]; s += `<circle cx="${X(last[0])}" cy="${Y(last[1])}" r="5" fill="${color}"><title>${esc(fmtX(last[0]))}: ${fmt1.format(last[1])}</title></circle>`;
  [0, Math.floor(pts.length / 2), pts.length - 1].forEach((i) => { s += `<text x="${X(pts[i][0])}" y="${Hh - 6}" text-anchor="${i === 0 ? "start" : i === pts.length - 1 ? "end" : "middle"}" font-size="11" fill="#c2c8da">${esc(fmtX(pts[i][0]))}</text>`; });
  return s;
}
function stackSvg(W, Hh, rows, keys, colors) {
  if (rows.length < 2) return emptySvg(W, Hh, "Not enough data yet");
  const m = { l: 40, r: 10, t: 8, b: 22 }, n = rows.length, mx = Math.max(1, ...rows.map((r) => keys.reduce((a, k) => a + r[k], 0))), X = (i) => m.l + ((W - m.l - m.r) * i) / (n - 1), Y = (v) => Hh - m.b - ((Hh - m.t - m.b) * v) / mx;
  let s = axis(W, Hh, m, mx, 4, (v) => Math.round(v)), base = rows.map(() => 0);
  keys.forEach((k, j) => { const top = rows.map((r, i) => base[i] + r[k]); s += `<path d="M${rows.map((r, i) => `${X(i)} ${Y(top[i])}`).join(" L")} L${rows.map((r, i) => `${X(n - 1 - i)} ${Y(base[n - 1 - i])}`).join(" L")}Z" fill="${colors[j]}" opacity=".85"/>`; base = top; });
  [0, n - 1].forEach((i) => { s += `<text x="${X(i)}" y="${Hh - 6}" text-anchor="${i ? "end" : "start"}" font-size="11" fill="#c2c8da">${fmtDay.format(rows[i].d)}</text>`; });
  return s;
}
const miniBars = (vals, c, labels) => { const mx = Math.max(1, ...vals.map((v) => v[0] + v[1])); return `<div class="minibars" role="img" aria-label="Tasks per day">${vals.map((v, i) => `<i title="${esc(labels[i])}: ${v[0]} done, ${v[1]} failed"><b style="height:${(v[0] / mx) * 100}%;background:${c}"></b><b style="height:${(v[1] / mx) * 100}%;background:#ff6b5e"></b></i>`).join("")}</div>`; };
function perDay(list, days) {
  const floorDay = (x) => { const d = new Date(x); d.setHours(0, 0, 0, 0); return d.getTime(); };
  const start = floorDay(now()) - (days - 1) * DAY, out = Array.from({ length: days }, () => [0, 0]);
  for (const j of list) { if (j.state === "running" || !j.end || j.end < start) continue; const k = Math.floor((j.end - start) / DAY); if (k >= 0 && k < days) out[k][j.state === "done" ? 0 : 1]++; }
  return { vals: out, labels: out.map((_, k) => fmtDayW.format(start + k * DAY)) };
}

// ---------- the Command Book: every page of the monitor, plus Reports and Health ----------
const TABS = [["overview", "Overview"], ["hourly", "Hourly report"], ["tasks", "Tasks"], ["board", "Board"], ["needs", "Needs you"], ["reports", "Reports"], ["health", "Health"]];
const LABELS = { tstate: (v) => v, bstate: (v) => v.replace("_", " "), project: (v) => v, agent: (v) => v };
function options(key) {
  const c = new Map();
  if (key === "tstate") TASK_STATES.forEach((s) => c.set(s, 0));
  if (key === "bstate") BOARD_STATES.forEach((s) => c.set(s, 0));
  for (const j of D.jobs) {
    if (j.state !== "running" && !inWin(j.end || j.start)) continue;
    if (key === "project") c.set(j.project, (c.get(j.project) || 0) + 1);
    if (key === "agent") c.set(j.agent, (c.get(j.agent) || 0) + 1);
    if (key === "tstate") c.set(j.state, (c.get(j.state) || 0) + 1);
  }
  for (const i of D.items) {
    if (key === "project" && !c.has(i.project)) c.set(i.project, 0);
    if (key === "agent" && i.agent !== "-" && !c.has(i.agent)) c.set(i.agent, 0);
    if (key === "bstate" && (OPEN.has(i.status) || i.status === "blocked" || inWin(i.since))) c.set(i.status, (c.get(i.status) || 0) + 1);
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
    const html = `<button type="button" class="${sel.length ? "on" : ""}" aria-expanded="${menuOpen}">${esc(label)}: ${esc(text)} ▾</button>
      <div class="menu" ${menuOpen ? "" : "hidden"}><div class="acts"><button type="button" data-all>All</button><button type="button" data-none>Clear</button></div>
      ${options(key).map(([v, n]) => `<label><input type="checkbox" value="${esc(v)}" ${sel.includes(v) ? "checked" : ""}> <span translate="no">${esc(LABELS[key](v))}</span>${key === "project" && isHeld(v) ? '<span class="held">held</span>' : ""}<span class="cnt">${n || ""}</span></label>`).join("")}</div>`;
    put(el, html);
  });
  const typing = document.activeElement && document.activeElement.matches("#range input");
  if (!typing) put($("range"), rangeButtons());
  if (document.activeElement !== $("q")) $("q").value = F.q;
  const chips = [];
  for (const k of ["project", "agent", "tstate", "bstate"]) for (const v of F[k]) chips.push(`<span class="fchip">${esc({ project: "Project", agent: "Hero", tstate: "Task", bstate: "Board" }[k])}: ${esc(LABELS[k](v))}<button type="button" data-k="${k}" data-v="${esc(v)}" aria-label="Remove this filter">×</button></span>`);
  if (F.q) chips.push(`<span class="fchip">Search: “${esc(F.q)}”<button type="button" data-k="q" aria-label="Remove the search">×</button></span>`);
  put($("chips"), chips.join(""));
}
function kpi(v, l, cls = "", filter = "", tabTo = "") {
  return `<div class="${cls} ${filter ? "click" : ""}" ${filter ? `data-filter="${filter}" data-tab="${tabTo}" role="button" tabindex="0"` : ""}><b>${esc(v)}</b><span>${esc(l)}</span></div>`;
}
function summary() {
  const ts = tasks({ anyState: true }), its = items({ anyState: true });
  const tsel = ts.filter((j) => has(F.tstate, j.state)), isel = its.filter((i) => has(F.bstate, i.status));
  return {
    running: tsel.filter((j) => j.state === "running").length, done: tsel.filter((j) => j.state === "done").length,
    bad: tsel.filter((j) => BAD.has(j.state)).length, tokens: tsel.reduce((a, j) => a + j.tokens, 0),
    itemsDone: isel.filter((i) => doneIn(i)).length, left: isel.filter((i) => OPEN.has(i.status)).length,
    active: isel.filter((i) => ACTIVE.has(i.status)).length, blocked: isel.filter((i) => i.status === "blocked").length,
    needs: actions(isel).length,
  };
}
const profBtn = (kind, id) => `<button type="button" class="linkbtn" data-prof="${kind}:${esc(id)}" translate="no">${esc(id)}</button>`;
function groupTable(key, title) {
  const rows = new Map();
  const g = (k) => rows.get(k) || rows.set(k, { k, run: 0, done: 0, bad: 0, tok: 0, idone: 0, left: 0, active: 0, blocked: 0, last: 0 }).get(k);
  for (const j of tasks()) { const r = g(j[key]); if (j.state === "running") r.run++; else if (j.state === "done") r.done++; else r.bad++; r.tok += j.tokens; r.last = Math.max(r.last, j.last || j.end || j.start); }
  for (const i of items()) { if (key === "agent" && i.agent === "-") continue; const r = g(i[key]); if (doneIn(i)) r.idone++; if (OPEN.has(i.status)) r.left++; if (ACTIVE.has(i.status)) r.active++; if (i.status === "blocked") r.blocked++; }
  const list = [...rows.values()].sort((a, b) => b.run - a.run || b.done + b.bad - (a.done + a.bad) || b.left - a.left);
  if (!list.length) return `<div class="box"><h3>${title}</h3><div class="empty">Nothing with these filters.</div></div>`;
  return `<div class="box"><h3>${title} <small>· click a row to filter, a name for the profile</small></h3><div class="scroll"><table><tr><th>${key === "project" ? "Building (project)" : "Hero (agent)"}</th><th class="n">Running</th><th class="n">Tasks done</th><th class="n">Failed</th><th class="n">Mana (tokens)</th><th class="n">Cost</th><th class="n">Items done</th><th class="n">Left</th><th class="n">Blocked</th><th>Last activity</th></tr>
    ${list.map((r) => `<tr class="clk" data-filter="${key}=${esc(r.k)}"><td>${profBtn(key === "project" ? "b" : "h", r.k)}${key === "project" && isHeld(r.k) ? '<span class="held">held</span>' : ""}</td><td class="n">${r.run || ""}</td><td class="n">${r.done || ""}</td><td class="n">${r.bad || ""}</td><td class="n">${r.tok ? fmtN(r.tok) : ""}</td><td class="n">${r.tok ? fmtUSD.format((r.tok / 1e6) * S.rate) : ""}</td><td class="n">${r.idone || ""}</td><td class="n">${r.left || ""}</td><td class="n">${r.blocked || ""}</td><td class="mut">${ago(r.last)}</td></tr>`).join("")}</table></div></div>`;
}
function overview() {
  const s = summary(), run = tasks({ anyState: true }).filter((j) => j.state === "running"), e = energy();
  return `<div class="kp">
    ${kpi(s.running, "running now (max 3)", "run", "tstate=running", "tasks")}
    ${kpi(s.done, `tasks done (${rangeLabel()})`, "ok", "tstate=done", "tasks")}
    ${kpi(s.bad, `tasks failed / killed (${rangeLabel()})`, s.bad ? "bad" : "", "", "")}
    ${kpi(fmtN(s.tokens), `mana / tokens (${rangeLabel()})`)}
    ${kpi(fmtUSD.format((s.tokens / 1e6) * S.rate), `estimated cost at $${S.rate}/M tokens`, "gold")}
    ${kpi(s.itemsDone, `board items done (${rangeLabel()})`, "ok", "bstate=done", "board")}
    ${kpi(s.left, "items left to do", "warn", "", "")}
    ${kpi(s.active, "in progress / review / QA", "run", "bstate=in_progress", "board")}
    ${kpi(s.blocked, "blocked", s.blocked ? "bad" : "", "bstate=blocked", "board")}
    ${kpi(s.needs, "things only you can do", s.needs ? "bad" : "", "", "")}
    ${kpi(`${fmt1.format(e.used)} / ${e.cap}`, `today's budget points (stop at ${e.stop})`, e.used >= e.stop ? "bad" : e.used >= 7 ? "warn" : "ok", "", "")}
  </div>
  <div class="box"><h3>Running now <small>· ${run.length} task(s), at most 3 at once</small></h3>${run.length ? taskTable(run, false) : '<div class="empty">No task is running.</div>'}</div>
  <div class="grid wide">${groupTable("project", "By building (project)")}${groupTable("agent", "By hero (agent)")}</div>`;
}
function hourly() {
  const { b, daily } = buckets(168);
  const max = Math.max(1, ...b.map((x) => x.done + x.bad)), lab = Math.max(1, Math.ceil(b.length / 24));
  const bars = b.map((x) => `<div title="${esc(bucketLabel(x, daily))} · done ${x.done}, failed ${x.bad}, started ${x.started}, items done ${x.idone}"><i class="d" style="height:${(x.done / max) * 100}%"></i><i class="f" style="height:${(x.bad / max) * 100}%"></i></div>`).join("");
  const xl = b.map((x, k) => `<span>${(daily ? k % lab === 0 : b.length > 48 ? new Date(x.t).getHours() === 0 : k % lab === 0) ? (daily || b.length > 48 ? fmtDay.format(x.t) : pad(new Date(x.t).getHours())) : ""}</span>`).join("");
  const tot = b.reduce((a, x) => ({ s: a.s + x.started, d: a.d + x.done, f: a.f + x.bad, t: a.t + x.tok, i: a.i + x.idone, p: a.p + x.pts }), { s: 0, d: 0, f: 0, t: 0, i: 0, p: 0 });
  const rows = b.slice().reverse().filter((x) => x.started || x.done || x.bad || x.idone || x.iblock || x.pts).map((x) => `<tr><td>${esc(bucketLabel(x, daily))}</td><td class="n">${x.started || ""}</td><td class="n">${x.done || ""}</td><td class="n">${x.bad || ""}</td><td class="n">${x.tok ? fmtN(x.tok) : ""}</td><td class="n">${x.tok ? fmtUSD.format((x.tok / 1e6) * S.rate) : ""}</td><td class="n">${x.idone || ""}</td><td class="n">${x.iblock || ""}</td><td class="n">${x.pts ? fmt1.format(x.pts) : ""}</td><td class="mut">${esc([...x.projects.entries()].sort((a, c) => c[1] - a[1]).map(([p, n]) => `${p} ${n}`).join(", "))}</td></tr>`).join("");
  return `<div class="box"><h3>Tasks finished per ${daily ? "day" : "hour"} <small>· ${esc(rangeLabel())} · totals: ${tot.d} done, ${tot.f} failed, ${tot.s} started, ${fmtN(tot.t)} tokens, ${tot.i} board items done, ${fmt1.format(tot.p)} budget points</small></h3>
    <div class="legend"><span><i style="background:var(--ok)"></i>done</span><span><i style="background:#ff6b5e"></i>failed / killed</span></div>
    <div class="hchart">${bars}</div><div class="xlab">${xl}</div></div>
    <div class="box"><h3>${daily ? "Day by day" : "Hour by hour"} <small>· newest first, empty ${daily ? "days" : "hours"} hidden · budget points are for the whole team (weekly-limit %)</small></h3>
    ${rows ? `<div class="scroll"><table><tr><th>${daily ? "Day" : "Hour"}</th><th class="n">Started</th><th class="n">Done</th><th class="n">Failed</th><th class="n">Tokens</th><th class="n">Cost</th><th class="n">Items done</th><th class="n">Items blocked</th><th class="n">Budget pts</th><th>Projects (tasks finished)</th></tr>${rows}</table></div>` : '<div class="empty">No activity in this range.</div>'}</div>`;
}
function sortBy(list, t) { const [k, d] = sorts[t]; return list.slice().sort((a, b) => (a[k] > b[k] ? 1 : a[k] < b[k] ? -1 : 0) * d); }
function th(t, k, label, num) { const s = sorts[t]; return `<th data-t="${t}" data-sort="${k}" class="${num ? "n" : ""}" aria-sort="${s[0] === k ? (s[1] < 0 ? "descending" : "ascending") : "none"}">${label}${s[0] === k ? (s[1] < 0 ? " ↓" : " ↑") : ""}</th>`; }
function jobDetail(j) {
  return `${j.items.length ? `<b>Board items:</b> ${esc(j.items.join(", "))}\n` : ""}${j.error ? `<b>Error:</b> ${esc(j.error)}\n` : ""}${j.result ? `<b>Result:</b>\n${esc(j.result)}\n` : ""}<b>Brief:</b>\n${esc(j.brief || "(older than 14 days: no text kept)")}`;
}
function taskTable(list, sortable = true) {
  list = sortable ? sortBy(list, "tasks") : list;
  const head = sortable
    ? `<tr>${th("tasks", "start", "Started")}${th("tasks", "project", "Project")}${th("tasks", "agent", "Hero")}${th("tasks", "label", "Task")}${th("tasks", "model", "Gear (model · effort)")}${th("tasks", "state", "Status")}${th("tasks", "end", "Took")}${th("tasks", "tokens", "Mana", true)}</tr>`
    : "<tr><th>Started</th><th>Project</th><th>Hero</th><th>Task</th><th>Gear (model · effort)</th><th>Status</th><th>Running for</th><th class=n>Mana</th></tr>";
  return `<div class="scroll"><table>${head}${list.slice(0, 500).map((j) => {
    const id = "j" + j.id, o = openRows.has(id);
    return `<tr class="clk" data-row="${id}" aria-expanded="${o}"><td>${esc(fmtT(j.start))}</td><td translate="no">${esc(j.project)}</td><td>${profBtn("h", j.agent)}</td><td>${esc(j.label)}</td><td class="mut">${esc(j.model)} · ${esc(j.effort)}</td><td>${st(j.state)}</td><td>${dur(j.start, j.end)}</td><td class="n">${j.tokens ? fmtN(j.tokens) : ""}</td></tr>`
      + (o ? `<tr class="det"><td colspan="8">${jobDetail(j)}</td></tr>` : "");
  }).join("")}</table></div>${list.length > 500 ? `<div class="empty">Showing 500 of ${list.length}; narrow the filters.</div>` : ""}`;
}
function tasksView() {
  const list = tasks();
  return `<div class="box"><h3>Tasks <small>· ${list.length} · running ones always shown, others ended in ${esc(rangeLabel())} · click a row for the brief and the result</small></h3>${list.length ? taskTable(list) : '<div class="empty">No task with these filters.</div>'}</div>`;
}
function itemDetail(i) {
  return `${i.ask ? `<b>Waiting for you:</b> ${esc(i.ask)}\n` : ""}<b>Latest note:</b> ${esc(i.note)}\n<b>History:</b> ${esc(i.history.map(([s, t]) => `${fmtT(t)} → ${s}`).join(" · "))}\n<b>Created:</b> ${esc(fmtT(i.created))}`;
}
function boardView() {
  const list = sortBy(items(), "board");
  const rows = list.slice(0, 600).map((i) => {
    const id = "i" + i.id, o = openRows.has(id);
    return `<tr class="clk" data-row="${id}" aria-expanded="${o}"><td class="mut" translate="no">${esc(i.id)}</td><td translate="no">${esc(i.project)}${isHeld(i.project) ? '<span class="held">held</span>' : ""}</td><td>${st(i.status)}</td><td>${i.agent === "-" ? "-" : profBtn("h", i.agent)}</td><td>${esc(i.priority)}</td><td>${esc(i.title)}</td><td class="mut">${ago(i.updated)}</td><td class="mut">${esc(i.note.slice(0, 140))}</td></tr>`
      + (o ? `<tr class="det"><td colspan="8">${itemDetail(i)}</td></tr>` : "");
  }).join("");
  return `<div class="box"><h3>Board items <small>· ${list.length} · open and blocked items always shown, done and dropped ones from ${esc(rangeLabel())} · click a row for the history</small></h3>
    ${list.length ? `<div class="scroll"><table><tr>${th("board", "id", "ID")}${th("board", "project", "Project")}${th("board", "status", "Status")}${th("board", "agent", "Hero")}${th("board", "priority", "Priority")}${th("board", "title", "Item")}${th("board", "updated", "Updated")}<th>Latest note</th></tr>${rows}</table></div>` : '<div class="empty">No item with these filters.</div>'}</div>`;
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
    return `<tr><td>${esc(WHY[k])}</td><td class="n">${l.length}</td><td class="mut">${esc([...by].map(([p, n]) => p + " " + n).join(", "))}</td></tr>`;
  }).join("");
  return `<div class="box"><h3>Only you can do these <small>· ${acts.length} · the same ask on several items is shown once · reply in the coordinator chat</small></h3>${actHtml || '<div class="empty">Nothing waits for you.</div>'}</div>
    <div class="box"><h3>Blocked, but not waiting for you <small>· see each one in the Board page (status: blocked)</small></h3>${rest ? `<table><tr><th>Why</th><th class="n">Items</th><th>Projects</th></tr>${rest}</table>` : '<div class="empty">None.</div>'}</div>`;
}
// board status at a time, from each item's history
function statusAt(i, t) { if (i.created && i.created > t) return null; let s = null; for (const [s1, ts] of i.history) if (ts <= t) s = s1; return s || (i.created ? "todo" : null); }
function reportsView() {
  return `<div class="grid">
    <div class="box"><h3>Energy today: budget points used</h3><div class="sub">The team stops at 9 · hard cap 14 · the day began 21:30 Amsterdam</div><div class="fig" id="cEnergy"><svg role="img" aria-label="Budget points used today"></svg></div></div>
    <div class="box"><h3>Tasks finished · ${esc(rangeLabel())}</h3><div class="sub">Done and failed, per hour (per day past 7 days)</div><div class="fig" id="cTasks"><svg role="img" aria-label="Tasks finished over time"></svg></div><div class="legend"><span><i style="background:var(--ok)"></i>done</span><span><i style="background:#ff6b5e"></i>failed / killed</span></div></div>
    <div class="box"><h3>Mana and cost by hero · ${esc(rangeLabel())}</h3><div class="sub"><label>Rate <input id="rate" type="number" inputmode="decimal" min="0" step="0.5" value="${S.rate}" style="width:74px;background:#222a4d;border:2px solid var(--edge);border-radius:8px;color:var(--ink);font-size:16px"> USD per million tokens (an estimate: the plan is a flat fee)</label></div><div id="cMana"></div></div>
    <div class="box"><h3>Board flow · 14 days</h3><div class="sub">Items by status at the end of each day · a growing red band = work piling up</div><div class="fig" id="cFlow"><svg role="img" aria-label="Board items by status over 14 days"></svg></div><div class="legend"><span><i style="background:#5fd98f"></i>done</span><span><i style="background:#8fb2ff"></i>in progress / review</span><span><i style="background:#ffa94d"></i>to do</span><span><i style="background:#c9372c"></i>blocked</span></div></div>
    <div class="box"><h3>Time to finish a job</h3><div class="sub">Median hours from created to done, per week · last 8 weeks</div><div class="fig" id="cLead"><svg role="img" aria-label="Median hours to finish a job per week"></svg></div></div>
    <div class="box"><h3>Weekly limit used</h3><div class="sub">Share of the weekly Claude limit, whole account · last 7 days</div><div class="fig" id="cWeek"><svg role="img" aria-label="Weekly limit used over the week"></svg></div></div>
    <div class="box"><h3>Gear used · ${esc(rangeLabel())}</h3><div class="sub">Tasks per model and effort</div><div id="cGear"></div></div>
    <div class="box"><h3>Success rate by hero · ${esc(rangeLabel())}</h3><div class="sub">Share of finished tasks that ended done</div><div id="cRate"></div></div>
  </div>`;
}
function drawReports() {
  const e = energy(), smp = (D.budget || {}).samples || [];
  const pts = [[e.start, 0]];
  if (e.base !== null) for (const [ts, v] of smp) if (ts > e.start) pts.push([ts, Math.max(0, v - e.base)]);
  if (pts.length > 1) pts.push([now(), pts[pts.length - 1][1]]);
  chart("cEnergy", (W, Hh) => lineSvg(W, Hh, pts, Math.max(e.cap, ...pts.map((p) => p[1])) + 1, [[e.stop, "stop 9", "#ffa94d"], [e.cap, "cap " + e.cap, "#ff6b5e"]], "#ffcf5a", (t) => fmtTime.format(t), true));
  const { b, daily } = buckets(168);
  chart("cTasks", (W, Hh) => barsSvg(W, Hh, b.map((x) => ({ lab: daily ? fmtDay.format(x.t) : fmtHour.format(x.t), v: [x.done, x.bad] })), ["#5fd98f", "#ff6b5e"]));
  const tf = tasks(), byA = new Map();
  for (const j of tf) { const r = byA.get(j.agent) || byA.set(j.agent, { id: j.agent, tok: 0, done: 0, bad: 0 }).get(j.agent); r.tok += j.tokens; if (j.state === "done") r.done++; else if (BAD.has(j.state)) r.bad++; }
  const by = [...byA.values()].filter((x) => x.tok).sort((a, c) => c.tok - a.tok), mx = Math.max(1, ...by.map((x) => x.tok));
  $("cMana").innerHTML = by.map((x) => `<div class="hb"><span translate="no">${esc(x.id)}</span><span class="tr"><i style="width:${(x.tok / mx) * 100}%;background:${heroColor(x.id)}"></i></span><b>${fmtN(x.tok)} · ${fmtUSD.format((x.tok / 1e6) * S.rate)}</b></div>`).join("") || '<div class="empty">No mana used with these filters.</div>';
  const its = D.items.filter((i) => has(F.project, i.project) && has(F.agent, i.agent));
  const floorDay = (x) => { const d = new Date(x); d.setHours(0, 0, 0, 0); return d.getTime(); };
  const flow = Array.from({ length: 14 }, (_, k) => {
    const t = k === 13 ? now() : floorDay(now()) - (12 - k) * DAY, r = { d: t, done: 0, prog: 0, todo: 0, blocked: 0 };
    for (const i of its) { const s = statusAt(i, t); if (s === "done") r.done++; else if (ACTIVE.has(s)) r.prog++; else if (s === "todo" || s === "backlog") r.todo++; else if (s === "blocked") r.blocked++; }
    return r;
  });
  chart("cFlow", (W, Hh) => stackSvg(W, Hh, flow, ["done", "prog", "todo", "blocked"], ["#5fd98f", "#8fb2ff", "#ffa94d", "#c9372c"]));
  const wk = 7 * DAY, w0 = floorDay(now()) - 7 * wk;
  const lead = Array.from({ length: 8 }, (_, k) => ({ w: w0 + (k + 1) * wk, hrs: [] }));
  for (const i of its) { const d = i.history.find(([s]) => s === "done"); if (!d || !i.created || d[1] < w0) continue; const k = Math.min(7, Math.floor((d[1] - w0) / wk)); lead[k].hrs.push((d[1] - i.created) / H); }
  const lp = lead.filter((x) => x.hrs.length).map((x) => [x.w, median(x.hrs)]);
  chart("cLead", (W, Hh) => lineSvg(W, Hh, lp, Math.max(1, ...lp.map((p) => p[1])) * 1.15, [], "#8fb2ff", (t) => fmtDay.format(t), false));
  const wpts = smp.filter(([ts]) => ts >= now() - 7 * DAY);
  chart("cWeek", (W, Hh) => lineSvg(W, Hh, wpts, 100, [[100, "weekly limit", "#ff6b5e"]], "#c58bff", (t) => fmtDayW.format(t), true));
  const gear = new Map(); for (const j of tf) { const k = `${j.model || "?"} · ${j.effort || "?"}`; const r = gear.get(k) || gear.set(k, { k, n: 0, tok: 0 }).get(k); r.n++; r.tok += j.tokens; }
  const gl = [...gear.values()].sort((a, c) => c.n - a.n), gm = Math.max(1, ...gl.map((x) => x.n));
  $("cGear").innerHTML = gl.map((x) => `<div class="hb"><span translate="no" title="${esc(x.k)}">${esc(x.k)}</span><span class="tr"><i style="width:${(x.n / gm) * 100}%;background:#8fb2ff"></i></span><b>${x.n} tasks · ${fmtN(x.tok)}</b></div>`).join("") || '<div class="empty">No task with these filters.</div>';
  const rl = by.concat([...byA.values()].filter((x) => !x.tok)).filter((x) => x.done + x.bad).sort((a, c) => c.done + c.bad - (a.done + a.bad));
  $("cRate").innerHTML = rl.map((x) => { const r = x.done / (x.done + x.bad); return `<div class="hb"><span translate="no">${esc(x.id)}</span><span class="tr"><i style="width:${r * 100}%;background:${r > 0.9 ? "#5fd98f" : r > 0.75 ? "#ffa94d" : "#ff6b5e"}"></i></span><b>${Math.round(r * 100)}% · ${x.done}/${x.done + x.bad}</b></div>`; }).join("") || '<div class="empty">No finished task with these filters.</div>';
}
function healthView() {
  const g = D.gateway, sv = D.server || {}, e = energy(), mem = sv.mem || {}, disk = sv.disk || {}, load = sv.load || [];
  const memPct = mem.total ? (1 - mem.avail / mem.total) * 100 : null, swapUsed = mem.swap_total ? mem.swap_total - mem.swap_free : null, diskPct = disk.total ? (disk.used / disk.total) * 100 : null;
  const fails = tasks({ anyState: true }).filter((j) => BAD.has(j.state)).slice(0, 40);
  const blocked = D.items.filter((i) => i.status === "blocked"), freeze = new Map();
  blocked.filter((i) => why(i) === "freeze").forEach((i) => freeze.set(i.project, (freeze.get(i.project) || 0) + 1));
  const ev = (sv.events || []);
  return `<div class="kp">
    ${kpi(hallOk() ? "Up" : g.active ? "Not answering" : "Stopped", `OpenClaw gateway${g.code ? " · HTTP " + g.code : ""}`, hallOk() ? "ok" : "bad")}
    ${kpi(sv.gateway_since ? ago(sv.gateway_since).replace(" ago", "") : "?", sv.gateway_since ? "up since " + fmtT(sv.gateway_since) : "up time (no data yet)")}
    ${kpi(sv.gateway_mem ? fmtGB(sv.gateway_mem) : "?", "OpenClaw memory, with its tasks", sv.gateway_mem > 6 * 1073741824 ? "warn" : "")}
    ${kpi(load.length ? fmt1.format(load[0]) : "?", `CPU load (1 min) on ${sv.cores || "?"} cores${load.length ? ` · 15 min ${fmt1.format(load[2])}` : ""}`, load[0] > (sv.cores || 6) ? "warn" : "")}
    ${kpi(memPct === null ? "?" : Math.round(memPct) + "%", `server memory used${mem.total ? " of " + fmtGB(mem.total) : ""}${swapUsed !== null ? ` · swap ${fmtGB(swapUsed)}` : ""}`, memPct > 85 ? "bad" : memPct > 70 ? "warn" : "")}
    ${kpi(diskPct === null ? "?" : Math.round(diskPct) + "%", `server disk used${disk.total ? " of " + fmtGB(disk.total) : ""}`, diskPct > 85 ? "bad" : diskPct > 75 ? "warn" : "")}
    ${kpi(limited() ? "Limited" : "OK", limited() ? "Claude limit until " + fmtT(D.claude_limited_until) : "Claude usage limit", limited() ? "bad" : "ok")}
    ${kpi(e.level, `budget guard · ${fmt1.format(e.used)} of ${e.cap} points today`, e.level === "ok" ? "ok" : e.level === "warn" ? "warn" : "bad")}
    ${kpi(D.board_ok ? "OK" : "Error", "board readable", D.board_ok ? "ok" : "bad")}
  </div>
  <div class="grid">
    <div class="box"><h3>Stops and restarts <small>· last 14 days</small></h3>${sv.gateway_since ? `<div class="row"><span>${esc(fmtT(sv.gateway_since))}</span><span>OpenClaw started (current run)</span></div>` : ""}${ev.map((x) => `<div class="row"><span>${esc(fmtT(x.at))}</span><span>${x.kind === "heal" ? "🩹 " : "⏹ "}${esc(x.why)}</span></div>`).join("") || '<div class="empty">No stops recorded.</div>'}</div>
    <div class="box"><h3>Failures · ${esc(rangeLabel())} <small>· ${fails.length}${fails.length === 40 ? "+" : ""}</small></h3>${fails.map((j) => `<div class="row"><span>${esc(fmtT(j.end || j.start))} · ${profBtn("h", j.agent)}</span><span>${st(j.state)} ${esc(cleanLabel(j.label))}${j.error ? `<br><small style="color:var(--mut)">${esc(j.error.slice(0, 160))}</small>` : ""}</span></div>`).join("") || '<div class="empty">No failures in this range. 🎉</div>'}</div>
    <div class="box"><h3>Holds</h3>
      <div class="row"><span>Budget guard</span><span>${esc(e.why || e.level)}</span></div>
      <div class="row"><span>Production freeze</span><span>${freeze.size ? esc([...freeze].map(([p, n]) => `${p} ${n}`).join(", ")) + " items wait" : "none"}</span></div>
      <div class="row"><span>Paused by you</span><span>${esc((D.held || []).join(", ") || "none")}</span></div>
      <div class="row"><span>Claude usage limit</span><span>${limited() ? "until " + esc(fmtT(D.claude_limited_until)) : "clear"}</span></div>
      <div class="row"><span>Data</span><span>written ${esc(ago(D.generated))}</span></div></div>
  </div>`;
}
function book() {
  filterBar();
  const s = summary();
  put($("tabs"), TABS.map(([k, l]) => {
    const n = k === "tasks" ? tasks().length : k === "board" ? items().length : k === "needs" ? s.needs : 0;
    return `<button class="tab ${S.tab === k ? "on" : ""}" type="button" data-tab="${k}" aria-pressed="${S.tab === k}">${l}${n ? `<span class="n">${n}</span>` : ""}</button>`;
  }).join(""));
  const html = { overview, hourly, tasks: tasksView, board: boardView, needs: needsView, reports: reportsView, health: healthView }[S.tab]();
  const body = $("bbody"), changed = shown.get(body) !== html;
  put(body, html);
  if (S.tab === "reports" && changed) drawReports();
}

// ---------- profiles: hero, building, town hall, quest ----------
const row = (k, v) => `<div class="row"><span>${esc(k)}</span><span>${v}</span></div>`;
const statBox = (v, l, c) => `<div><b ${c ? `style="color:${c}"` : ""}>${esc(v)}</b><span>${esc(l)}</span></div>`;
function jobLi(j) {
  const id = "pj" + j.id, o = openRows.has(id);
  return `<button type="button" class="li" data-row="${id}" aria-expanded="${o}">${st(j.state)} ${esc(cleanLabel(j.label))}<span class="m">${esc(j.project)} · ${esc(fmtT(j.start))} · took ${dur(j.start, j.end)} · ${fmtN(j.tokens)} mana · ${esc(j.model)} · ${esc(j.effort)}</span>${o ? `<span class="d">${jobDetail(j)}</span>` : ""}</button>`;
}
function itemLi(i) {
  const id = "pi" + i.id, o = openRows.has(id);
  return `<button type="button" class="li" data-row="${id}" aria-expanded="${o}">${st(i.status)} ${esc(i.title)}<span class="m">${esc(i.project)} · ${esc(i.id)} · ${esc(i.priority)} · updated ${ago(i.updated)}${i.status === "blocked" ? " · " + esc(WHY[why(i)]) : ""}</span>${o ? `<span class="d">${itemDetail(i)}</span>` : ""}</button>`;
}
function heroPane(id) {
  const hh = M.heroes.find((x) => x.id === id) || { id, cls: heroClass(id), c: heroColor(id), done: D.jobs.filter((j) => j.agent === id && j.state === "done").length };
  const L = lvl(hh.done), m = heroMode(id, workingAt()), all = D.jobs.filter((j) => j.agent === id);
  const inR = all.filter((j) => (j.state === "running" && until() > now()) || inWin(j.end || j.start));
  const done = inR.filter((j) => j.state === "done"), bad = inR.filter((j) => BAD.has(j.state)), tok = inR.reduce((a, j) => a + j.tokens, 0);
  const durs = done.filter((j) => j.end).map((j) => (j.end - j.start) / 60e3);
  const rate = done.length + bad.length ? Math.round((done.length / (done.length + bad.length)) * 100) + "%" : "–";
  const gear = new Map(); inR.forEach((j) => { const k = `${j.model} · ${j.effort}`; gear.set(k, (gear.get(k) || 0) + 1); });
  const gl = [...gear].sort((a, b) => b[1] - a[1]);
  const projs = new Map(); inR.forEach((j) => projs.set(j.project, (projs.get(j.project) || 0) + 1));
  const pl = [...projs].sort((a, b) => b[1] - a[1]), pm = Math.max(1, ...pl.map((x) => x[1]));
  const mine = D.items.filter((i) => i.agent === id && !FINAL.has(i.status));
  const myBlocked = mine.filter((i) => i.status === "blocked"), myOpen = mine.filter((i) => i.status !== "blocked");
  const myAsks = actions(myBlocked);
  const running = all.filter((j) => j.state === "running");
  const pd = perDay(all, 14);
  let status;
  if (m.mode === "working") status = `<div class="status working">⚒ ${S.replay !== null ? "Was working" : "Working"} on “${esc(cleanLabel(m.job.label))}”<small>${esc(m.job.project)} · for ${dur(m.job.start, S.replay ?? null)} · ${esc(m.job.model)} · ${esc(m.job.effort)}${m.mins > SLOW_MIN ? " · ⏳ slow: over " + SLOW_MIN + " min" : ""}</small></div>`;
  else if (m.mode === "stuck") status = `<div class="status stuck">❗ Stuck on “${esc(cleanLabel(m.job.label))}”<small>no activity for ${Math.round(m.quiet)} min · started ${esc(fmtT(m.job.start))} · ${esc(m.job.project)}</small></div>`;
  else if (m.mode === "sleeping") status = `<div class="status sleeping">💤 Sleeping<small>${!D.gateway.active ? "OpenClaw is stopped" : "today's energy is spent; the new day starts 21:30 Amsterdam"}</small></div>`;
  else status = `<div class="status idle">🔥 Resting at the campfire<small>${all[0] ? "last task " + esc(ago(all[0].end || all[0].start)) + ": " + esc(cleanLabel(all[0].label)) : "no task yet"}</small></div>`;
  return `<div class="phead"><div class="portrait" style="background:${hh.c}" aria-hidden="true">${esc(id.slice(0, 2).toUpperCase())}</div><div><h2 id="paneT" translate="no">${esc(id)}</h2><div class="cls">${esc(hh.cls)} · Level ${L.l}</div>
    <span class="xp" style="height:8px;margin:6px 0 2px;width:220px"><i style="width:${L.p}%"></i></span><div style="font-size:12.5px;color:var(--mut)">${hh.done} tasks finished all time · next level at ${L.next}</div></div></div>
    ${status}
    <div class="sect"><h3>Stats <small>· ${esc(rangeLabel())}</small></h3><div class="stats">
      ${statBox(done.length, "tasks done", "var(--ok)")}${statBox(bad.length, "failed / killed", bad.length ? "var(--badt)" : "")}${statBox(rate, "success rate")}
      ${statBox(fmtN(tok), "mana (tokens)")}${statBox(fmtUSD.format((tok / 1e6) * S.rate), "estimated cost", "var(--gold)")}${statBox(durs.length ? dur(0.001, median(durs) * 60e3 + 0.001) : "–", "median time per task")}
      ${statBox(running.length, "running now", running.length ? "var(--blue)" : "")}${statBox(myOpen.length, "board items open", "var(--warn)")}${statBox(myBlocked.length, "board items blocked", myBlocked.length ? "var(--badt)" : "")}
    </div></div>
    <div class="sect"><h3>Tasks per day <small>· last 14 days · green done, red failed</small></h3>${miniBars(pd.vals, "var(--ok)", pd.labels)}<div class="ax"><span>${esc(pd.labels[0])}</span><span>today</span></div></div>
    ${running.length ? `<div class="sect"><h3>On the job now <small>· ${running.length}</small></h3>${running.map(jobLi).join("")}</div>` : ""}
    ${myAsks.length ? `<div class="sect"><h3>Waiting for you <small>· ${myAsks.length}</small></h3>${myAsks.map((g) => `<div class="ask"><div class="t">${esc(topicOf(g[0]) || g[0].ask)}</div><div class="m">${g.length} item${g.length > 1 ? "s" : ""}: ${g.map((i) => esc(i.title)).slice(0, 3).join(" · ")}</div></div>`).join("")}</div>` : ""}
    <div class="sect"><h3>Gear (model · effort) <small>· ${esc(rangeLabel())}</small></h3>${gl.map(([k, n]) => row(k, n + " tasks")).join("") || '<div class="empty">No task in this range.</div>'}</div>
    <div class="sect"><h3>Buildings worked on <small>· ${esc(rangeLabel())}</small></h3>${pl.map(([p, n]) => `<div class="hb"><span translate="no">${esc(p)}</span><span class="tr"><i style="width:${(n / pm) * 100}%;background:${hh.c}"></i></span><b>${n} tasks</b></div>`).join("") || '<div class="empty">No task in this range.</div>'}</div>
    <div class="sect"><h3>Board items owned <small>· ${mine.length} open or blocked · click for history</small></h3>${myOpen.concat(myBlocked).slice(0, 40).map(itemLi).join("") || '<div class="empty">None.</div>'}</div>
    <div class="sect"><h3>Recent tasks <small>· ${esc(rangeLabel())} · ${inR.length} · click for brief and result</small></h3>${inR.slice(0, 30).map(jobLi).join("") || '<div class="empty">No task in this range.</div>'}${inR.length > 30 ? `<div class="empty">Showing 30 of ${inR.length}: the rest are in the Command Book.</div>` : ""}</div>
    ${bad.length ? `<div class="sect"><h3>Failures <small>· ${esc(rangeLabel())} · ${bad.length}</small></h3>${bad.slice(0, 15).map((j) => row(fmtT(j.end || j.start), `${st(j.state)} ${esc(cleanLabel(j.label))}${j.error ? `<br><small style="color:var(--mut)">${esc(j.error.slice(0, 200))}</small>` : ""}`)).join("")}</div>` : ""}
    <div class="pbtns"><button class="btn gold small" type="button" data-bookfor="agent:${esc(id)}">Open in Command Book</button><button class="btn small" type="button" data-bookfor="agent:${esc(id)}:tasks">All Tasks</button><button class="btn small" type="button" data-bookfor="agent:${esc(id)}:board">Board Items</button></div>`;
}
function buildingPane(id) {
  const b = M.B.find((x) => x.id === id) || { id, lvl: 0, paused: isHeld(id), c: "#8a93a8", done: 0, today: 0, freeze: 0 };
  const all = D.jobs.filter((j) => j.project === id), inR = all.filter((j) => (j.state === "running" && until() > now()) || inWin(j.end || j.start));
  const done = inR.filter((j) => j.state === "done"), bad = inR.filter((j) => BAD.has(j.state)), tok = inR.reduce((a, j) => a + j.tokens, 0);
  const its = D.items.filter((i) => i.project === id), open = its.filter((i) => !FINAL.has(i.status));
  const cnt = (f) => its.filter(f).length;
  const qs = M.quests.filter((q) => q.projects.includes(id));
  const wm = workingAt(), here = M.heroes.filter((h) => { const j = wm.get(h.id); return j && j.project === id; });
  const pd = perDay(all, 14);
  const whyC = new Map(); open.filter((i) => i.status === "blocked").forEach((i) => { const k = why(i); whyC.set(k, (whyC.get(k) || 0) + 1); });
  return `<div class="phead"><div class="portrait" style="background:${b.c}" aria-hidden="true">🏠</div><div><h2 id="paneT" translate="no">${esc(id)}</h2><div class="cls">${b.paused ? "Paused by you" : "Building"} · Level ${b.lvl}</div><div style="font-size:12.5px;color:var(--mut)">${b.done} tasks finished all time${b.freeze ? " · gate locked: production freeze" : ""}</div></div></div>
    <div class="sect"><h3>Stats <small>· ${esc(rangeLabel())}</small></h3><div class="stats">
      ${statBox(done.length, "tasks done", "var(--ok)")}${statBox(bad.length, "failed / killed", bad.length ? "var(--badt)" : "")}${statBox(fmtN(tok), "mana")}${statBox(fmtUSD.format((tok / 1e6) * S.rate), "estimated cost", "var(--gold)")}
      ${statBox(cnt((i) => i.status === "todo" || i.status === "backlog"), "to do", "var(--warn)")}${statBox(cnt((i) => ACTIVE.has(i.status)), "in progress / review", "var(--blue)")}${statBox(cnt((i) => i.status === "blocked"), "blocked", "var(--badt)")}${statBox(cnt((i) => i.status === "done"), "board items done all time", "var(--ok)")}
    </div></div>
    <div class="sect"><h3>Tasks per day <small>· last 14 days</small></h3>${miniBars(pd.vals, "var(--ok)", pd.labels)}<div class="ax"><span>${esc(pd.labels[0])}</span><span>today</span></div></div>
    <div class="sect"><h3>Heroes here now</h3>${here.map((h) => `<button type="button" class="li" data-h="${esc(h.id)}"><b translate="no">${esc(h.id)}</b> · ${esc(cleanLabel(wm.get(h.id).label))}<span class="m">for ${dur(wm.get(h.id).start, S.replay ?? null)}</span></button>`).join("") || '<div class="empty">Nobody is working here right now.</div>'}</div>
    ${qs.length ? `<div class="sect"><h3>Your quests here</h3>${qs.map((q) => `<button type="button" class="li" data-q="${M.quests.indexOf(q)}">❗ ${esc(q.title.slice(0, 100))}<span class="m">unblocks ${q.items.length} job${q.items.length > 1 ? "s" : ""}</span></button>`).join("")}</div>` : ""}
    ${whyC.size ? `<div class="sect"><h3>Why jobs are blocked</h3>${[...whyC].map(([k, n]) => row(WHY[k], n)).join("")}</div>` : ""}
    <div class="sect"><h3>Open board items <small>· ${open.length} · click for history</small></h3>${open.slice().sort((a, c) => (a.status === "blocked") - (c.status === "blocked") || c.updated - a.updated).slice(0, 40).map(itemLi).join("") || '<div class="empty">None.</div>'}</div>
    <div class="sect"><h3>Recent tasks <small>· ${esc(rangeLabel())} · ${inR.length}</small></h3>${inR.slice(0, 20).map(jobLi).join("") || '<div class="empty">No task in this range.</div>'}</div>
    <div class="pbtns"><button class="btn gold small" type="button" data-bookfor="project:${esc(id)}">Open in Command Book</button><button class="btn small" type="button" data-bookfor="project:${esc(id)}:board">Board Items</button></div>`;
}
function hallPane() {
  const g = D.gateway, sv = D.server || {}, mem = sv.mem || {}, disk = sv.disk || {}, load = sv.load || [];
  return `<div class="phead"><div class="portrait" style="background:#9fd3c7" aria-hidden="true">🏛</div><div><h2 id="paneT">Town hall</h2><div class="cls">OpenClaw is ${hallOk() ? "up and answering" : g.active ? "running but not answering" : "stopped"}</div></div></div>
    <div class="sect">${row("Up since", sv.gateway_since ? esc(fmtT(sv.gateway_since)) + " (" + esc(ago(sv.gateway_since).replace(" ago", "")) + ")" : "?")}${row("OpenClaw memory (with tasks)", sv.gateway_mem ? fmtGB(sv.gateway_mem) : "?")}${row("Server CPU load", load.length ? `${fmt1.format(load[0])} / ${fmt1.format(load[1])} / ${fmt1.format(load[2])} on ${sv.cores} cores` : "?")}${row("Server memory", mem.total ? `${fmtGB(mem.total - mem.avail)} of ${fmtGB(mem.total)} · swap ${fmtGB(mem.swap_total - mem.swap_free)}` : "?")}${row("Server disk", disk.total ? `${Math.round((disk.used / disk.total) * 100)}% of ${fmtGB(disk.total)}` : "?")}${row("Claude usage limit", limited() ? "until " + esc(fmtT(D.claude_limited_until)) : "clear")}${row("Budget guard", esc(energy().why || (D.budget || {}).level || "ok"))}${row("Stops in 14 days", (sv.events || []).length)}</div>
    <div class="pbtns"><button class="btn gold small" type="button" data-open="health">Open Health</button></div>`;
}
function questPane(k) {
  const q = M.quests[k]; if (!q) return "";
  const a = Math.max(0, Math.round((now() - q.since) / DAY));
  return `<div class="phead"><div class="portrait" style="background:#ffcf5a" aria-hidden="true">❗</div><div><h2 id="paneT">${esc(q.title.slice(0, 120))}</h2><div class="cls">Reward: unblocks ${q.items.length} job${q.items.length > 1 ? "s" : ""} · waiting ${a} day${a === 1 ? "" : "s"}</div></div></div>
    <div class="sect"><h3>What to do</h3><p style="white-space:pre-wrap;overflow-wrap:anywhere">${esc(q.ask)}</p><div class="empty">Reply in the coordinator chat.</div></div>
    <div class="sect"><h3>Jobs that wait on it <small>· ${q.items.length}</small></h3>${q.items.map(itemLi).join("")}</div>`;
}
function pane() {
  const el = $("pane"), [k, v] = S.pane.split(/:(.*)/s);
  const html = k === "h" ? heroPane(v) : k === "b" ? buildingPane(v) : k === "hall" ? hallPane() : k === "q" ? questPane(+v) : "";
  if (!html) { S.pane = ""; el.hidden = true; return; }
  el.hidden = false;
  put($("paneB"), html);
}

// ---------- wiring ----------
function render() {
  if (!D) { tick(); return; }
  if (D.generated !== lastGen) { buildModel(); lastGen = D.generated; }
  world(); hud();
  if (S.pane) pane(); else $("pane").hidden = true;
  $("book").hidden = !S.book; $("scrim").hidden = !S.book;
  if (S.book) book();
}
function setPane(p) {
  if (!S.pane) S.opener = document.activeElement;
  S.pane = p; saveState(); render();
  if (p) $("paneX").focus();
}
function closePane() { S.pane = ""; saveState(); render(); if (S.opener && document.body.contains(S.opener)) S.opener.focus(); }
function openBook(tab) { if (!S.book) S.opener = document.activeElement; S.book = true; if (tab) S.tab = tab; saveState(); render(); $("bookX").focus(); }
function closeBook() { S.book = false; saveState(); render(); if (S.opener && document.body.contains(S.opener)) S.opener.focus(); }
function setFilter(key, vals) { F[key] = vals; saveState(); render(); }
document.addEventListener("click", (e) => {
  const ms = e.target.closest(".ms");
  document.querySelectorAll(".ms .menu").forEach((m) => { if (!ms || !ms.contains(m)) m.hidden = true; });
  if (ms) {
    const key = ms.dataset.key;
    if (e.target.closest(".ms>button")) { const m = ms.querySelector(".menu"); m.hidden = !m.hidden; ms.firstElementChild.setAttribute("aria-expanded", String(!m.hidden)); shown.delete(ms); return; }
    if (e.target.matches("[data-all],[data-none]")) return setFilter(key, []);
    return;
  }
  const t = e.target.closest("[data-r],[data-replay],[data-open],[data-bookfor],[data-prof],[data-tab],[data-filter],[data-row],th[data-sort],[data-k],[data-h],[data-b],[data-q],[data-hall],#paneX,#bookX,#scrim,#nowBtn,#clear");
  if (!t) return;
  if (t.id === "paneX") return closePane();
  if (t.id === "bookX" || t.id === "scrim") return closeBook();
  if (t.id === "nowBtn") { S.replay = null; return render(); }
  if (t.id === "clear") { Object.assign(F, { project: [], agent: [], tstate: [], bstate: [], q: "", range: "24h", from: "", to: "" }); saveState(); return render(); }
  if (t.dataset.r) {
    F.range = t.dataset.r; S.replay = null;
    if (F.range === "custom" && !F.from) { const d = new Date(now() - 7 * DAY); F.from = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; }
    saveState(); return render();
  }
  if (t.dataset.replay) { const v = Math.min(now(), +t.dataset.replay); S.replay = S.replay !== null && Math.abs(S.replay - v) < H / 2 ? null : v; return render(); }
  if (t.dataset.open) { S.pane = ""; return openBook(t.dataset.open); }
  if (t.dataset.bookfor) { const [k, v, tab] = t.dataset.bookfor.split(":"); F[k] = [v]; S.pane = ""; return openBook(tab || "overview"); }
  if (t.dataset.prof) { e.stopPropagation(); S.book = false; return setPane(t.dataset.prof); }
  if (t.dataset.tab && !t.dataset.filter) { S.tab = t.dataset.tab; saveState(); return render(); }
  if (t.dataset.filter) { const [k, v] = t.dataset.filter.split("="); F[k] = [v]; if (t.dataset.tab) S.tab = t.dataset.tab; saveState(); return render(); }
  if (t.dataset.row) { const id = t.dataset.row; openRows.has(id) ? openRows.delete(id) : openRows.add(id); return render(); }
  if (t.matches("th[data-sort]")) { const s = sorts[t.dataset.t]; sorts[t.dataset.t] = [t.dataset.sort, s[0] === t.dataset.sort ? -s[1] : -1]; return render(); }
  if (t.dataset.k) { if (t.dataset.k === "q") F.q = ""; else F[t.dataset.k] = F[t.dataset.k].filter((v) => v !== t.dataset.v); saveState(); return render(); }
  if (t.dataset.h) return setPane("h:" + t.dataset.h);
  if (t.dataset.b) return setPane("b:" + t.dataset.b);
  if (t.dataset.q) return setPane("q:" + t.dataset.q);
  if (t.dataset.hall) return setPane("hall");
});
document.addEventListener("change", (e) => {
  const ms = e.target.closest(".ms");
  if (ms) return setFilter(ms.dataset.key, [...ms.querySelectorAll("input:checked")].map((i) => i.value));
  if (e.target.dataset.d) { F[e.target.dataset.d] = e.target.value; saveState(); return render(); }
  if (e.target.id === "rate") { S.rate = Math.max(0, +e.target.value || 0); saveState(); shown.delete($("bbody")); return render(); }
});
let qt;
document.addEventListener("input", (e) => { if (e.target.id !== "q") return; clearTimeout(qt); qt = setTimeout(() => { F.q = e.target.value; saveState(); render(); }, 200); });
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") { if (document.querySelector(".ms .menu:not([hidden])")) { document.querySelectorAll(".ms .menu").forEach((m) => { m.hidden = true; }); return; } if (S.book) return closeBook(); if (S.pane) return closePane(); }
  if ((e.key === "b" || e.key === "B") && !S.book && !e.target.matches("input,select,textarea") && !e.ctrlKey && !e.metaKey && !e.altKey) return openBook();
  if ((e.key === "Enter" || e.key === " ") && e.target.matches("g.pick,[data-filter][role=button]")) { e.preventDefault(); e.target.dispatchEvent(new MouseEvent("click", { bubbles: true })); }
  if (e.key === "Tab" && S.book) {
    const f = [...$("book").querySelectorAll("button,select,input,[tabindex='0']")].filter((x) => !x.closest("[hidden]"));
    if (!f.length) return;
    const a = f[0], z = f[f.length - 1];
    if (e.shiftKey && document.activeElement === a) { e.preventDefault(); z.focus(); } else if (!e.shiftKey && document.activeElement === z) { e.preventDefault(); a.focus(); }
  }
});
async function refresh() {
  try {
    const r = await fetch("../data.json", { cache: "no-cache", credentials: "same-origin" });
    if (!r.ok) throw new Error("HTTP " + r.status);
    const d = await r.json();
    if (!D || d.generated !== D.generated) { D = d; for (const k of ["jobs", "items"]) if (!Array.isArray(D[k])) D[k] = []; D.gateway = D.gateway || {}; }
    lastOk = now(); lastErr = "";
  } catch (err) { lastErr = "Cannot load data: " + err.message; }
  render();
}
loadState();
refresh();
setInterval(refresh, POLL_MS);
setInterval(tick, 1000);
document.addEventListener("visibilitychange", () => { if (!document.hidden) refresh(); });
})();
