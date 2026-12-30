/* Region Faceoff — compares groups of pro sports teams across time windows.
   Data: committed JSON snapshots (updated daily by GitHub Action) + live ESPN refresh. */
"use strict";

/* ─── League metadata ─────────────────────────────────────────────── */

const LEAGUES = {
  nfl:  { label: "NFL",  path: "football/nfl" },
  nba:  { label: "NBA",  path: "basketball/nba" },
  nhl:  { label: "NHL",  path: "hockey/nhl" },
  mlb:  { label: "MLB",  path: "baseball/mlb" },
  mls:  { label: "MLS",  path: "soccer/usa.1" },
  wnba: { label: "WNBA", path: "basketball/wnba" },
};
const LEAGUE_KEYS = Object.keys(LEAGUES);

const TIMEFRAMES = [
  { id: "1w",     label: "1 week",   days: 7 },
  { id: "2w",     label: "2 weeks",  days: 14 },
  { id: "1m",     label: "1 month",  days: 30 },
  { id: "3m",     label: "3 months", days: 90 },
  { id: "month",  label: "By month" },
  { id: "season", label: "Season" },
  { id: "lastN",  label: "Last N" },
];

const METRICS = [
  { id: "winpct",   label: "Win %",      hint: "Win % — draws count as half a win, weighted by games played" },
  { id: "wins",     label: "Wins",       hint: "Total wins across every team in the region" },
  { id: "wwins",    label: "Weighted",   hint: "Weighted total wins — scaled by season length, so an NFL win (of 17) counts ~4.8× an NBA win (of 82). Grows with team count." },
  { id: "wwinspct", label: "Weighted %", hint: "Weighted win rate — weighted wins ÷ weighted games played. Same scarcity weighting, but normalized so a 12-team region doesn't beat a 2-team one just for having more teams" },
  { id: "index",    label: "Index",      hint: "Avg scoring margin as % of the league's avg game total — comparable across sports" },
];

/* Regular-season length per league — the scarcity factor for weighted wins */
const SEASON_GAMES = { nfl: 17, nba: 82, nhl: 82, mlb: 162, mls: 34, wnba: 44 };
const WINS_REF = 82; // an NBA/NHL win is the baseline unit (weight 1.0)

const MONTH_NAMES = ["January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December"];

/* Distinct palette for region territories (city mode) */
const REGION_COLORS = [
  "#b07d26", "#2e8b8b", "#a83a4e", "#5a7d2a", "#7a4fa0", "#3b6ea5",
  "#c05f33", "#5c6f7d", "#9a4f86", "#2f6b4f", "#8c4a2f", "#34495e",
];
const colorFor = (i) => REGION_COLORS[i % REGION_COLORS.length];

/* color scales for the state-mode choropleth */
const SEQ_STOPS = ["#f6efdd", "#dcb35c", "#8f6415"];       // light tan → gold → deep bronze
const DIV_STOPS = ["#b04a3a", "#f6efdd", "#3e7d3a"];       // red → parchment → green

function hex2rgb(h) {
  const n = parseInt(h.slice(1), 16);
  return [n >> 16 & 255, n >> 8 & 255, n & 255];
}
function mixHex(a, b, t) {
  const A = hex2rgb(a), B = hex2rgb(b);
  const c = A.map((v, i) => Math.round(v + (B[i] - v) * t));
  return `rgb(${c[0]},${c[1]},${c[2]})`;
}
function scaleColor(stops, t) {
  t = Math.max(0, Math.min(1, t));
  const seg = t < 0.5 ? [stops[0], stops[1], t * 2] : [stops[1], stops[2], (t - 0.5) * 2];
  return mixHex(seg[0], seg[1], seg[2]);
}

/* ─── State ───────────────────────────────────────────────────────── */

const DEFAULT_STATE = {
  mode: "city",
  leagues: [...LEAGUE_KEYS],
  timeframe: "1w",
  month: null,
  n: 10,
  metric: "winpct",
  selected: { city: ["atlanta", "charlotte"], state: [] },
  custom: [],
};

const state = loadState();
const dataStore = {};     // league -> dataset {teams, games, updated, ...}
const loadPromises = {};  // league -> Promise<dataset|null>
let dataMeta = null;      // parsed data/index.json
let mapData = null;       // parsed assets/us-map.json
let mapSkeleton = false;  // whether the static svg layer is drawn
let liveRefreshed = false;
const mapEls = new Map(); // region id -> {cells:[], dots:[], states:[]}

function loadState() {
  try {
    const saved = JSON.parse(localStorage.getItem("region-faceoff") || "null");
    if (saved && typeof saved === "object") {
      const sel = Array.isArray(saved.selected)
        ? { city: saved.selected, state: [] }
        : { city: saved.selected?.city ?? DEFAULT_STATE.selected.city, state: saved.selected?.state ?? [] };
      return {
        ...DEFAULT_STATE,
        ...saved,
        mode: saved.mode === "state" ? "state" : "city",
        leagues: (saved.leagues || DEFAULT_STATE.leagues).filter((l) => LEAGUES[l]),
        selected: sel,
        custom: Array.isArray(saved.custom) ? saved.custom : [],
      };
    }
  } catch { /* ignore */ }
  return structuredClone(DEFAULT_STATE);
}

function saveState() {
  localStorage.setItem("region-faceoff", JSON.stringify({
    mode: state.mode,
    leagues: [...state.leagues],
    timeframe: state.timeframe,
    month: state.month,
    n: state.n,
    metric: state.metric,
    selected: state.selected,
    custom: state.custom,
  }));
}

function selectedIds() { return state.selected[state.mode] ?? []; }
function setSelected(ids) { state.selected[state.mode] = ids; saveState(); }

/* ─── Data loading ───────────────────────────────────────────────── */

async function loadIndex() {
  try { dataMeta = await (await fetch("data/index.json")).json(); } catch { dataMeta = null; }
}

async function loadMap() {
  try { mapData = await (await fetch("assets/us-map.json")).json(); } catch { mapData = null; }
}

function leagueDataset(key) {
  if (loadPromises[key]) return loadPromises[key];
  loadPromises[key] = (async () => {
    try {
      const ds = await (await fetch(`data/${key}.json`)).json();
      ds._teamGames = null;
      dataStore[key] = ds;
      return ds;
    } catch (err) {
      console.warn(`No data for ${key}`, err);
      dataStore[key] = null;
      return null;
    }
  })();
  return loadPromises[key];
}

async function loadActiveLeagues() {
  await Promise.all([...state.leagues].map(leagueDataset));
}

function teamGamesIndex(ds) {
  if (ds._teamGames) return ds._teamGames;
  const map = new Map();
  const games = [...ds.games].sort((a, b) => (a.ts < b.ts ? 1 : -1));
  for (const g of games) {
    for (const tid of [g.h, g.a]) {
      if (!map.has(tid)) map.set(tid, []);
      map.get(tid).push(g);
    }
  }
  ds._teamGames = map;
  return map;
}

/* ─── Live refresh (client-side ESPN fetch, merged on top) ────────── */

function parseLiveEvent(ev) {
  try {
    if (!ev?.id || !ev?.status?.type?.completed) return null;
    const comp = ev.competitions?.[0];
    if (!comp?.competitors?.length) return null;
    const home = comp.competitors.find((c) => c.homeAway === "home");
    const away = comp.competitors.find((c) => c.homeAway === "away");
    if (!home?.team?.id || !away?.team?.id) return null;
    const hs = Number(home.score), as = Number(away.score);
    if (!Number.isFinite(hs) || !Number.isFinite(as)) return null;
    const st = ev.season?.type ?? 2;
    if (st === 1) return null;
    const winner = comp.competitors.find((c) => c.winner === true);
    return {
      id: String(ev.id), d: ev.date.slice(0, 10), ts: ev.date,
      h: String(home.team.id), a: String(away.team.id), hs, as,
      w: winner ? String(winner.team.id) : null, st,
    };
  } catch { return null; }
}

function ymd(d) { return d.toISOString().slice(0, 10).replace(/-/g, ""); }

async function liveRefresh() {
  const btn = document.getElementById("btn-refresh");
  if (btn) { btn.disabled = true; btn.textContent = "refreshing…"; }
  let ok = 0;

  await Promise.all([...state.leagues].map(async (key) => {
    const ds = dataStore[key];
    if (!ds) return;
    try {
      const days = [];
      for (let i = 0; i < 4; i++) days.push(ymd(new Date(Date.now() - i * 86400000)));
      const results = await Promise.all(days.map(async (day) => {
        const res = await fetch(`https://site.api.espn.com/apis/site/v2/sports/${LEAGUES[key].path}/scoreboard?dates=${day}&limit=100`);
        if (!res.ok) throw new Error(res.status);
        return res.json();
      }));
      const ids = new Set(ds.games.map((g) => g.id));
      for (const payload of results) {
        for (const ev of payload?.events ?? []) {
          const g = parseLiveEvent(ev);
          if (g && !ids.has(g.id)) { ds.games.push(g); ids.add(g.id); }
        }
        for (const t of payload?.teams ?? []) {
          const team = t.team ?? t;
          if (team?.id && !ds.teams[String(team.id)]) {
            ds.teams[String(team.id)] = {
              abbr: team.abbreviation ?? team.id,
              name: team.displayName ?? String(team.id),
              short: team.shortDisplayName ?? team.displayName,
              logo: team.logos?.[0]?.href ?? null,
            };
          }
        }
      }
      ds._teamGames = null;
      ok++;
      ds.updated = new Date().toISOString();
    } catch (err) {
      console.warn(`live refresh failed for ${key}`, err);
    }
  }));

  if (btn) { btn.disabled = false; btn.textContent = "↻ refresh"; }
  liveRefreshed = ok > 0;
  renderFreshness();
  renderAll();
}

/* ─── Region definitions (mode-aware) ────────────────────────────── */

function stateRegions() {
  const byState = {};
  for (const lg of state.leagues) {
    const ds = dataStore[lg];
    const stMap = window.TEAM_STATES[lg];
    if (!ds || !stMap) continue;
    for (const [, t] of Object.entries(ds.teams)) {
      const st = stMap[t.abbr];
      if (!st) continue;
      (byState[st] ??= new Set()).add(`${lg}|${t.abbr}`);
    }
  }
  return Object.entries(byState)
    .map(([st, set]) => ({
      id: `st:${st}`,
      name: window.STATE_NAMES[st] ?? st,
      teams: [...set].map((s) => s.split("|")),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

function allRegions() {
  return state.mode === "state" ? stateRegions() : [...window.PRESET_REGIONS, ...state.custom];
}

function resolveRegionTeams(region) {
  const out = [];
  for (const [lg, abbr] of region.teams) {
    const ds = dataStore[lg];
    if (!ds || !state.leagues.includes(lg)) continue;
    for (const [id, t] of Object.entries(ds.teams)) {
      if (t.abbr === abbr) { out.push({ league: lg, id, team: t }); break; }
    }
  }
  return out;
}

/* ─── Stats engine ───────────────────────────────────────────────── */

function cutoffIso(days) {
  return new Date(Date.now() - (days - 1) * 86400000).toISOString();
}

function gamesInWindow(ds, tf, n) {
  if (tf === "lastN") return null;
  if (tf === "season") return ds.games;
  if (tf === "month") return ds.games.filter((g) => g.d.slice(0, 7) === state.month);
  const days = TIMEFRAMES.find((t) => t.id === tf).days;
  const cut = cutoffIso(days);
  return ds.games.filter((g) => g.ts >= cut);
}

function teamWindowStats(league, teamId, tf, n) {
  const ds = dataStore[league];
  if (!ds) return null;
  let games;
  if (tf === "lastN") {
    games = (teamGamesIndex(ds).get(teamId) ?? []).slice(0, n);
  } else {
    const pool = gamesInWindow(ds, tf, n);
    games = pool.filter((g) => g.h === teamId || g.a === teamId);
  }
  let w = 0, l = 0, d = 0, pf = 0, pa = 0;
  for (const g of games) {
    const mine = g.h === teamId ? g.hs : g.as;
    pf += mine; pa += g.h === teamId ? g.as : g.hs;
    if (g.w === teamId) w++;
    else if (g.w === null || g.w === undefined) d++;
    else l++;
  }
  return { gp: games.length, w, l, d, pf, pa, games };
}

function streakFor(league, teamId, stats) {
  const games = [...stats.games].sort((a, b) => (a.ts < b.ts ? 1 : -1));
  if (!games.length) return null;
  const res = (g) => (g.w === teamId ? "W" : (g.w === null || g.w === undefined ? "D" : "L"));
  const first = res(games[0]);
  let count = 0;
  for (const g of games) { if (res(g) === first) count++; else break; }
  return { kind: first, count };
}

function leagueAvgTotal(league, tf, n) {
  const ds = dataStore[league];
  if (!ds) return null;
  let games;
  if (tf === "lastN") {
    games = ds.games.slice(-Math.max(200, n * LEAGUE_KEYS.length));
  } else {
    games = gamesInWindow(ds, tf, n);
  }
  if (!games.length) return null;
  return games.reduce((s, g) => s + g.hs + g.as, 0) / games.length;
}

function computeRegion(region, tf, n) {
  const teams = resolveRegionTeams(region).map((t) => ({ ...t, stats: teamWindowStats(t.league, t.id, tf, n) }));
  const active = teams.filter((t) => t.stats && t.stats.gp > 0);
  if (!active.length) {
    return { region, teams, active: [], gp: 0, w: 0, l: 0, d: 0, winpct: null, wins: 0, wwins: 0, wwinspct: null, index: null, color: null };
  }
  let gp = 0, w = 0, l = 0, d = 0, margin = 0, wwins = 0, wgp = 0;
  const avgCache = {};
  for (const t of active) {
    const s = t.stats;
    const weight = WINS_REF / (SEASON_GAMES[t.league] ?? WINS_REF);
    gp += s.gp; w += s.w; l += s.l; d += s.d;
    wwins += s.w * weight;
    wgp += s.gp * weight;
    if (s.games.length) {
      if (!avgCache[t.league]) avgCache[t.league] = leagueAvgTotal(t.league, tf, n) || 1;
      for (const g of s.games) {
        const mine = g.h === t.id ? g.hs : g.as;
        const theirs = g.h === t.id ? g.as : g.hs;
        margin += (mine - theirs) / avgCache[t.league];
      }
    }
  }
  return {
    region, teams, active, gp, w, l, d,
    winpct: (w + 0.5 * d) / gp,
    wins: w,
    wwins,
    wwinspct: wwins / wgp,
    index: (margin / gp) * 100,
    color: null,
  };
}

function metricValue(r) {
  if (state.metric === "winpct") return r.winpct;
  if (state.metric === "wins") return r.wins;
  if (state.metric === "wwins") return r.wwins;
  if (state.metric === "wwinspct") return r.wwinspct;
  return r.index;
}

/* metrics expressed as a 0..1 fraction (win-rate style) */
function isPctMetric() {
  return state.metric === "winpct" || state.metric === "wwinspct";
}

function computeAll() {
  const tf = state.timeframe, n = state.n;
  const regions = allRegions().filter((r) => selectedIds().includes(r.id));
  const computed = regions.map((r) => computeRegion(r, tf, n));
  const ranked = computed
    .filter((r) => r.gp > 0)
    .sort((a, b) => (metricValue(b) ?? -Infinity) - (metricValue(a) ?? -Infinity));
  const idle = computed.filter((r) => r.gp === 0);

  // assign map/card colors
  if (state.mode === "city") {
    ranked.forEach((r, i) => { r.color = colorFor(i); });
    idle.forEach((r) => { r.color = "#a99877"; });
  } else {
    // state mode: color by choropleth value
    const withVals = [...ranked];
    const vals = ranked.map(metricValue).filter((v) => v !== null && !Number.isNaN(v));
    let maxAbs = Math.max(...vals.map(Math.abs), 0.0001);
    for (const r of ranked) {
      const v = metricValue(r);
      if (v === null || Number.isNaN(v)) { r.color = "#d8cdb2"; continue; }
      if (isPctMetric()) r.color = scaleColor(SEQ_STOPS, v);
      else if (state.metric === "wins" || state.metric === "wwins") r.color = scaleColor(SEQ_STOPS, v / Math.max(...vals, 1));
      else r.color = scaleColor(DIV_STOPS, (v + maxAbs) / (2 * maxAbs));
    }
    for (const r of idle) r.color = "#d8cdb2";
  }
  return { ranked, idle };
}

/* ─── Formatting helpers ─────────────────────────────────────────── */

const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
};

function relTime(iso) {
  if (!iso) return "—";
  const mins = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
  if (mins < 2) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.round(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.round(hrs / 24)}d ago`;
}

function fmtMonth(ym) {
  if (!ym) return "";
  const [y, m] = ym.split("-").map(Number);
  return `${MONTH_NAMES[m - 1]} ${y}`;
}

function fmtMetric(r) {
  const v = metricValue(r);
  if (v === null || v === undefined || Number.isNaN(v)) return "—";
  if (state.metric === "winpct" || state.metric === "wwinspct") return `${(v * 100).toFixed(1)}%`;
  if (state.metric === "wins") return String(v);
  if (state.metric === "wwins") return v.toFixed(1);
  return `${v >= 0 ? "+" : ""}${v.toFixed(1)}`;
}

function fmtRecord(r) {
  let s = `${r.w}–${r.l}`;
  if (r.d > 0) s += `–${r.d}`;
  return s;
}

function windowLabel() {
  if (state.timeframe === "lastN") return `last ${state.n} games`;
  if (state.timeframe === "season") return "season to date";
  if (state.timeframe === "month") return fmtMonth(state.month);
  return TIMEFRAMES.find((t) => t.id === state.timeframe).label.toLowerCase();
}

function fmtAxis(v) {
  if (isPctMetric()) return `${Math.round(v * 100)}%`;
  if (state.metric === "wins") return String(Math.round(v));
  if (state.metric === "wwins") return String(Math.round(v));
  return `${v >= 0 ? "+" : ""}${v.toFixed(0)}`;
}

/* ─── Rendering: top-level ───────────────────────────────────────── */

function renderFreshness() {
  const dot = document.getElementById("freshness-dot");
  const text = document.getElementById("freshness-text");
  const snapshotTime = dataMeta?.generated;
  if (liveRefreshed) {
    dot.className = "dot live";
    text.textContent = `live · snapshot ${relTime(snapshotTime)}`;
  } else if (snapshotTime) {
    dot.className = "dot ok";
    text.textContent = `snapshot ${relTime(snapshotTime)}`;
  } else {
    dot.className = "dot err";
    text.textContent = "snapshot unavailable";
  }
}

function renderSegmented(containerId, items, activeId, onPick) {
  const box = document.getElementById(containerId);
  box.innerHTML = "";
  for (const item of items) {
    const b = el("button", "seg-btn" + (item.id === activeId ? " on" : ""), item.label);
    b.type = "button";
    b.onclick = () => onPick(item.id);
    box.appendChild(b);
  }
}

function renderModeSeg() {
  renderSegmented("mode-seg", [
    { id: "city", label: "City / metro" },
    { id: "state", label: "Whole state" },
  ], state.mode, (id) => {
    state.mode = id; saveState(); renderAll();
  });
}

function renderLeaguePills() {
  const box = document.getElementById("league-pills");
  box.innerHTML = "";
  for (const [key, meta] of Object.entries(LEAGUES)) {
    const b = el("button", "pill" + (state.leagues.includes(key) ? " on" : ""), meta.label);
    b.type = "button";
    b.onclick = () => {
      if (state.leagues.includes(key)) {
        if (state.leagues.length === 1) return;
        state.leagues = state.leagues.filter((l) => l !== key);
      } else {
        state.leagues.push(key);
        leagueDataset(key).then(renderAll);
      }
      saveState(); renderAll();
    };
    box.appendChild(b);
  }
}

function availableMonths() {
  const set = new Set();
  for (const lg of state.leagues) {
    const ds = dataStore[lg];
    if (!ds) continue;
    for (const g of ds.games) set.add(g.d.slice(0, 7));
  }
  return [...set].sort().reverse();
}

function renderMonthSelect() {
  const sel = document.getElementById("month-select");
  sel.classList.toggle("hidden", state.timeframe !== "month");
  if (state.timeframe !== "month") return;
  const months = availableMonths();
  if (!months.length) return;
  if (!state.month || !months.includes(state.month)) state.month = months[0];
  sel.innerHTML = "";
  for (const m of months) {
    const opt = document.createElement("option");
    opt.value = m;
    opt.textContent = fmtMonth(m);
    if (m === state.month) opt.selected = true;
    sel.appendChild(opt);
  }
  sel.onchange = () => { state.month = sel.value; saveState(); renderAll(); };
}

function renderControls() {
  renderModeSeg();
  renderLeaguePills();
  renderSegmented("timeframe-seg", TIMEFRAMES, state.timeframe, (id) => {
    state.timeframe = id; saveState(); renderAll();
  });
  document.getElementById("n-stepper").classList.toggle("hidden", state.timeframe !== "lastN");
  document.getElementById("n-value").textContent = state.n;
  renderMonthSelect();
  renderSegmented("metric-seg", METRICS, state.metric, (id) => {
    state.metric = id; saveState(); renderAll();
  });
  document.getElementById("metric-hint").textContent = METRICS.find((m) => m.id === state.metric).hint;
}

function renderRegionChips() {
  const box = document.getElementById("region-chips");
  const isState = state.mode === "state";
  box.innerHTML = "";

  document.getElementById("regions-title").textContent = isState ? "States" : "Regions";
  document.getElementById("regions-sub").textContent =
    isState ? "Every franchise in the state, lumped together." : "Select two or more to compare.";
  document.getElementById("regions-note").textContent =
    isState ? "Switch to City / metro for finer-grained matchups." : "Missing a matchup? Build a custom region from any teams.";
  document.getElementById("btn-custom").classList.toggle("hidden", isState);

  const sel = selectedIds();
  for (const region of allRegions()) {
    const on = sel.includes(region.id);
    const chip = el("button", "region-chip" + (on ? " on" : ""));
    chip.type = "button";
    chip.appendChild(el("span", null, region.name));
    chip.appendChild(el("span", "cnt", `${resolveRegionTeams(region).length}`));
    chip.onclick = () => { toggleRegion(region.id); };
    box.appendChild(chip);
  }

  if (!isState) {
    for (const region of state.custom) {
      const chip = [...box.children].find((c) => c.firstChild.textContent === region.name);
      if (!chip) continue;
      const del = el("button", "btn small danger", "✕");
      del.type = "button";
      del.onclick = (e) => {
        e.stopPropagation();
        state.custom = state.custom.filter((c) => c.id !== region.id);
        setSelected(selectedIds().filter((s) => s !== region.id));
        saveState(); renderAll();
      };
      chip.appendChild(del);
    }
  }
}

/* ─── Map ────────────────────────────────────────────────────────── */

function buildMapSkeleton() {
  const box = document.getElementById("map");
  box.innerHTML = "";
  const svgNS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(svgNS, "svg");
  svg.setAttribute("viewBox", `0 0 ${mapData.w} ${mapData.h}`);
  svg.setAttribute("role", "img");

  // clip path: the landmass (union of state shapes) — territory cells get clipped to it
  const defs = document.createElementNS(svgNS, "defs");
  const clip = document.createElementNS(svgNS, "clipPath");
  clip.id = "land-clip";
  for (const d of Object.values(mapData.states)) {
    const p = document.createElementNS(svgNS, "path");
    p.setAttribute("d", d);
    clip.appendChild(p);
  }
  defs.appendChild(clip);
  svg.appendChild(defs);

  const cellsG = document.createElementNS(svgNS, "g");
  cellsG.id = "map-cells";
  cellsG.setAttribute("clip-path", "url(#land-clip)");

  const statesG = document.createElementNS(svgNS, "g");
  statesG.id = "map-states";
  for (const [abbr, d] of Object.entries(mapData.states)) {
    const p = document.createElementNS(svgNS, "path");
    p.setAttribute("d", d);
    p.dataset.abbr = abbr;
    statesG.appendChild(p);
  }

  const dotsG = document.createElementNS(svgNS, "g");
  dotsG.id = "map-dots";
  const labelsG = document.createElementNS(svgNS, "g");
  labelsG.id = "map-labels";

  svg.appendChild(cellsG);
  svg.appendChild(statesG);
  svg.appendChild(dotsG);
  svg.appendChild(labelsG);
  box.appendChild(svg);
  mapSkeleton = true;
}

function setMapHighlight(id, on) {
  const els = mapEls.get(id);
  if (!els) return;
  for (const e of [...(els.cells ?? []), ...(els.dots ?? []), ...(els.states ?? [])]) {
    e.classList.toggle("hl", on);
  }
  const card = document.querySelector(`.rank-card[data-region="${id}"]`);
  if (card) card.classList.toggle("hlh", on);
}

function renderMap({ ranked, idle }) {
  const card = document.getElementById("map-card");
  if (!mapData) { card.classList.add("hidden"); return; }
  card.classList.remove("hidden");
  document.getElementById("map-title").textContent = state.mode === "state"
    ? "Map — state choropleth"
    : "Map — region territories";
  document.getElementById("map-legend").textContent = state.mode === "state"
    ? "colored by the current metric · bold outline = selected · click a state to toggle"
    : "shaded area = region's territory · dot size = metric value · click a territory or dot to toggle";

  if (!mapSkeleton) buildMapSkeleton();

  const svgNS = "http://www.w3.org/2000/svg";
  const byId = new Map();
  for (const r of [...ranked, ...idle]) byId.set(r.region.id, r);

  const values = ranked.map(metricValue).filter((v) => v !== null && !Number.isNaN(v));
  const maxV = isPctMetric() ? 1 : Math.max(...values, 1);
  const minV = Math.min(...values, 0);
  const maxAbs = Math.max(...values.map(Math.abs), 0.0001);

  const regions = allRegions();
  const sel = new Set(selectedIds());
  const statesG = document.getElementById("map-states");
  const dotsG = document.getElementById("map-dots");
  const labelsG = document.getElementById("map-labels");
  const cellsG = document.getElementById("map-cells");
  mapEls.clear();

  /* ── state mode: choropleth on the states themselves ── */
  if (state.mode === "state") {
    dotsG.innerHTML = "";
    labelsG.innerHTML = "";
    cellsG.innerHTML = "";
    for (const p of statesG.children) {
      const abbr = p.dataset.abbr;
      const id = `st:${abbr}`;
      const computed = byId.get(id);
      const exists = regions.some((r) => r.id === id);
      p.style.fill = "";
      if (computed) p.style.fill = computed.color;
      p.style.fillOpacity = computed ? (sel.has(id) ? "0.95" : "0.55") : "1";
      p.classList.toggle("clickable", !!exists);
      p.classList.toggle("selected", sel.has(id));
      p.classList.remove("hl");
      p.onclick = exists ? () => toggleRegion(id) : null;

      const title = document.createElementNS(svgNS, "title");
      title.textContent = computed
        ? `${computed.region.name} — ${fmtMetric(computed)} (${fmtRecord(computed)}, ${computed.gp} GP in ${windowLabel()})`
        : `${window.STATE_NAMES[abbr] ?? abbr}${exists ? "" : " — no franchises (in active leagues)"}`;
      p.innerHTML = "";
      p.appendChild(title);

      if (exists) mapEls.set(id, { states: [p] });
    }

    // legend
    const legend = document.getElementById("map-legend");
    if (ranked.length) {
      legend.classList.remove("hidden");
      legend.innerHTML = "";
      const grad = el("div", "grad");
      if (isPctMetric()) {
        grad.style.background = `linear-gradient(90deg, ${SEQ_STOPS[0]}, ${SEQ_STOPS[1]}, ${SEQ_STOPS[2]})`;
        legend.append(el("span", null, "0%"), grad, el("span", null, "100%"));
      } else if (state.metric === "index") {
        grad.style.background = `linear-gradient(90deg, ${DIV_STOPS[0]}, ${DIV_STOPS[1]}, ${DIV_STOPS[2]})`;
        legend.append(el("span", null, fmtAxis(-maxAbs)), grad, el("span", null, fmtAxis(maxAbs)));
      } else {
        grad.style.background = `linear-gradient(90deg, ${SEQ_STOPS[0]}, ${SEQ_STOPS[1]}, ${SEQ_STOPS[2]})`;
        legend.append(el("span", null, "0"), grad, el("span", null, fmtAxis(maxV)));
      }
    } else {
      legend.classList.add("hidden");
    }
    return;
  }

  /* ── city mode: reset state shading, draw territories ── */
  const legend = document.getElementById("map-legend");
  legend.classList.add("hidden");
  for (const p of statesG.children) {
    p.style.fill = "";
    p.style.fillOpacity = "";
    p.classList.remove("clickable", "selected", "hl");
    p.onclick = null;
    p.innerHTML = "";
  }

  cellsG.innerHTML = "";
  if (window.d3?.Delaunay) {
    const anchored = regions.filter((r) => mapData.dots[r.id]);
    const pts = anchored.map((r) => mapData.dots[r.id]);
    const delaunay = window.d3.Delaunay.from(pts);
    const voronoi = delaunay.voronoi([0, 0, mapData.w, mapData.h]);
    for (let i = 0; i < anchored.length; i++) {
      const region = anchored[i];
      const computed = byId.get(region.id);
      if (!computed) continue; // unselected regions stay transparent
      const cell = voronoi.cellPolygon(i);
      if (!cell) continue;
      const d = "M" + cell.slice(0, -1).map((pt) => `${pt[0].toFixed(1)},${pt[1].toFixed(1)}`).join("L") + "Z";
      const path = document.createElementNS(svgNS, "path");
      path.setAttribute("d", d);
      path.setAttribute("class", "map-cell");
      path.setAttribute("fill", computed.color ?? "#a99877");
      path.setAttribute("fill-opacity", computed.gp > 0 ? "0.16" : "0.07");
      path.setAttribute("stroke", computed.color ?? "#a99877");
      path.setAttribute("stroke-opacity", "0.55");

      const title = document.createElementNS(svgNS, "title");
      title.textContent = computed.gp > 0
        ? `${region.name} — ${fmtMetric(computed)} (${fmtRecord(computed)}, ${computed.gp} GP in ${windowLabel()})`
        : `${region.name} — no games in ${windowLabel()}`;
      path.appendChild(title);
      path.addEventListener("click", () => toggleRegion(region.id));
      cellsG.appendChild(path);
      const entry = mapEls.get(region.id) ?? { cells: [], dots: [], states: [] };
      entry.cells.push(path);
      mapEls.set(region.id, entry);
    }
  }

  /* dots */
  dotsG.innerHTML = "";
  labelsG.innerHTML = "";
  for (const region of regions) {
    const pos = mapData.dots[region.id];
    if (!pos) continue;
    const computed = byId.get(region.id);
    const isSelected = sel.has(region.id);
    const color = computed?.color ?? "#a99877";

    const g = document.createElementNS(svgNS, "g");
    g.setAttribute("class", "region-dot");

    const halo = document.createElementNS(svgNS, "circle");
    halo.setAttribute("cx", pos[0]); halo.setAttribute("cy", pos[1]);
    halo.setAttribute("r", 11);
    halo.setAttribute("fill", "transparent");
    halo.style.pointerEvents = "all";

    const dot = document.createElementNS(svgNS, "circle");
    const v = computed ? metricValue(computed) : null;
    let r = 4;
    if (v !== null && !Number.isNaN(v)) {
      const t = isPctMetric() ? v : Math.max(0, Math.min(1, (v - minV) / ((maxV - minV) || 1)));
      r = 4 + 7 * t;
    }
    dot.setAttribute("cx", pos[0]); dot.setAttribute("cy", pos[1]);
    dot.setAttribute("r", r.toFixed(1));
    dot.setAttribute("fill", isSelected ? color : "#a99877");
    dot.setAttribute("stroke", isSelected ? "#fbf7ec" : "#e8dfc9");
    dot.setAttribute("stroke-width", isSelected ? 2 : 1.2);

    const title = document.createElementNS(svgNS, "title");
    title.textContent = computed
      ? `${region.name} — ${fmtMetric(computed)} (${fmtRecord(computed)}, ${computed.gp} GP in ${windowLabel()})`
      : `${region.name} — no games in ${windowLabel()}`;

    g.appendChild(halo);
    g.appendChild(dot);
    g.appendChild(title);
    g.addEventListener("click", () => toggleRegion(region.id));
    dotsG.appendChild(g);
    const entry = mapEls.get(region.id) ?? { cells: [], dots: [], states: [] };
    entry.dots.push(g);
    mapEls.set(region.id, entry);

    if (isSelected) {
      const label = document.createElementNS(svgNS, "text");
      label.setAttribute("x", pos[0]);
      label.setAttribute("y", pos[1] - r - 6);
      label.setAttribute("text-anchor", "middle");
      label.setAttribute("class", "map-label");
      label.textContent = region.name;
      labelsG.appendChild(label);
    }
  }
}

function toggleRegion(id) {
  const sel = selectedIds();
  setSelected(sel.includes(id) ? sel.filter((s) => s !== id) : [...sel, id]);
  renderAll();
}

/* ─── Rankings ───────────────────────────────────────────────────── */

function renderRankings({ ranked, idle }) {
  const box = document.getElementById("rankings");
  const emptyBox = document.getElementById("empty-state");
  const loadBox = document.getElementById("loading");
  const meta = document.getElementById("results-meta");
  const title = document.getElementById("results-title");
  box.innerHTML = "";

  loadBox.classList.add("hidden");
  emptyBox.classList.toggle("hidden", ranked.length + idle.length > 0);

  title.textContent = state.metric === "winpct" ? "Win % ranking"
    : state.metric === "wins" ? "Total wins ranking"
    : state.metric === "wwins" ? "Weighted wins ranking"
    : state.metric === "wwinspct" ? "Weighted win % ranking" : "Performance index ranking";
  const teamCount = new Set(ranked.flatMap((r) => r.active.map((t) => t.league + t.id))).size;
  meta.textContent = `${windowLabel()} · ${ranked.length} region${ranked.length === 1 ? "" : "s"} · ${teamCount} team${teamCount === 1 ? "" : "s"}`;

  if (!ranked.length) return;

  const values = ranked.map(metricValue).filter((v) => v !== null && !Number.isNaN(v));
  const maxV = isPctMetric() ? 1 : Math.max(...values, 1);
  const minV = Math.min(...values, 0);

  for (let i = 0; i < ranked.length; i++) {
    const r = ranked[i];
    const card = el("div", "rank-card" + (i === 0 ? " leader" : ""));
    card.dataset.region = r.region.id;
    if (r.color) {
      card.style.borderLeftColor = r.color;
      if (i === 0) card.style.boxShadow = `inset 4px 0 0 ${r.color}, var(--shadow)`;
    }

    const main = el("div", "rank-main");
    const num = el("div", "rank-num", String(i + 1));
    if (r.color) num.style.color = r.color;
    main.appendChild(num);
    main.appendChild(el("div", "rank-name", r.region.name));

    const logos = el("div", "rank-logos");
    for (const t of r.active) {
      if (t.team.logo) {
        const img = document.createElement("img");
        img.src = t.team.logo; img.alt = t.team.short || t.team.name; img.loading = "lazy";
        img.title = `${t.team.name} (${LEAGUES[t.league].label})`;
        logos.appendChild(img);
      }
    }
    main.appendChild(logos);

    const stat = el("div", "rank-stat");
    stat.appendChild(el("div", "rank-value", fmtMetric(r)));
    stat.appendChild(el("div", "rank-sub", `${fmtRecord(r)} · ${r.gp} GP`));
    main.appendChild(stat);
    card.appendChild(main);

    const v = metricValue(r);
    const bar = el("div", "rank-bar");
    const fill = el("i");
    let pct = 6;
    if (v !== null && !Number.isNaN(v)) {
      if (isPctMetric()) pct = Math.max(2, v * 100);
      else pct = Math.max(2, 8 + 92 * ((v - minV) / ((maxV - minV) || 1)));
    }
    fill.style.width = `${Math.min(pct, 100)}%`;
    if (r.color) fill.style.background = r.color;
    bar.appendChild(fill);
    card.appendChild(bar);

    // expandable team breakdown
    const bd = el("div", "breakdown hidden");
    for (const t of [...r.teams].sort((a, b) => (b.stats?.gp ?? 0) - (a.stats?.gp ?? 0))) {
      const row = el("div", "team-row");
      if (t.team?.logo) {
        const img = document.createElement("img");
        img.src = t.team.logo; img.alt = ""; img.loading = "lazy";
        row.appendChild(img);
      }
      row.appendChild(el("span", "league-tag", LEAGUES[t.league].label));
      row.appendChild(el("span", "team-name", t.team?.name ?? t.id));
      if (t.stats && t.stats.gp > 0) {
        const streak = streakFor(t.league, t.id, t.stats);
        if (streak && streak.count > 1) {
          row.appendChild(el("span", `streak ${streak.kind.toLowerCase()}`, `${streak.kind}${streak.count}`));
        }
      }
      const stats = el("span", "team-stats");
      if (t.stats && t.stats.gp > 0) {
        const wpct = ((t.stats.w + 0.5 * t.stats.d) / t.stats.gp) * 100;
        stats.append(
          el("b", null, `${t.stats.w}–${t.stats.l}${t.stats.d ? `–${t.stats.d}` : ""}`),
          document.createTextNode(` · ${wpct.toFixed(0)}% · ${t.stats.gp} GP`)
        );
      } else {
        stats.textContent = "no games in window";
      }
      row.appendChild(stats);
      bd.appendChild(row);
    }
    card.onclick = () => {
      bd.classList.toggle("hidden");
      card.classList.toggle("open");
    };
    card.addEventListener("mouseenter", () => setMapHighlight(r.region.id, true));
    card.addEventListener("mouseleave", () => setMapHighlight(r.region.id, false));
    card.appendChild(bd);
    box.appendChild(card);
  }

  for (const r of idle) {
    const card = el("div", "rank-card");
    card.appendChild(el("div", "rank-name", `${r.region.name} — no games in this window`));
    box.appendChild(card);
  }
}

function renderAll() {
  renderControls();
  const computed = computeAll();
  renderMap(computed);
  renderRegionChips();
  renderRankings(computed);
}

/* ─── Custom region modal ────────────────────────────────────────── */

const modal = { picked: new Set() };

function openModal() {
  modal.picked = new Set();
  document.getElementById("custom-name").value = "";
  document.getElementById("team-search").value = "";
  renderPicker();
  document.getElementById("custom-count").textContent = "0 teams selected";
  document.getElementById("custom-save").disabled = true;
  document.getElementById("modal").classList.remove("hidden");
  document.getElementById("custom-name").focus();
}

function closeModal() { document.getElementById("modal").classList.add("hidden"); }

function renderPicker() {
  const box = document.getElementById("team-picker");
  box.innerHTML = "";
  const q = document.getElementById("team-search").value.trim().toLowerCase();
  for (const key of state.leagues) {
    const ds = dataStore[key];
    if (!ds) continue;
    const entries = Object.entries(ds.teams)
      .map(([id, t]) => ({ id, ...t }))
      .filter((t) => !q || t.name.toLowerCase().includes(q) || t.abbr.toLowerCase().includes(q))
      .sort((a, b) => a.name.localeCompare(b.name));
    if (!entries.length) continue;
    box.appendChild(el("div", "picker-group-label", LEAGUES[key].label));
    for (const t of entries) {
      const row = el("div", "picker-row");
      const on = modal.picked.has(`${key}|${t.abbr}`);
      if (t.logo) {
        const img = document.createElement("img");
        img.src = t.logo; img.alt = ""; img.loading = "lazy";
        row.appendChild(img);
      }
      row.appendChild(el("span", null, t.name));
      row.appendChild(el("span", "pk-league", t.abbr));
      if (on) row.style.background = "var(--accent-dim)";
      row.onclick = () => {
        const k = `${key}|${t.abbr}`;
        if (modal.picked.has(k)) modal.picked.delete(k);
        else modal.picked.add(k);
        renderPicker();
        document.getElementById("custom-count").textContent = `${modal.picked.size} team${modal.picked.size === 1 ? "" : "s"} selected`;
        document.getElementById("custom-save").disabled = modal.picked.size === 0;
      };
      box.appendChild(row);
    }
  }
}

function saveCustom() {
  const name = document.getElementById("custom-name").value.trim() || "My Region";
  const teams = [...modal.picked].map((k) => k.split("|"));
  const id = `c${Date.now()}`;
  state.custom.push({ id, name, teams });
  setSelected([...selectedIds(), id]);
  closeModal(); renderAll();
}

/* ─── Boot ───────────────────────────────────────────────────────── */

function wireUi() {
  document.getElementById("btn-all").onclick = () => {
    setSelected(allRegions().map((r) => r.id));
    renderAll();
  };
  document.getElementById("btn-clear").onclick = () => { setSelected([]); renderAll(); };
  document.getElementById("btn-custom").onclick = openModal;
  document.getElementById("modal-close").onclick = closeModal;
  document.getElementById("modal").addEventListener("click", (e) => {
    if (e.target === document.getElementById("modal")) closeModal();
  });
  document.getElementById("team-search").addEventListener("input", renderPicker);
  document.getElementById("custom-save").onclick = saveCustom;
  document.getElementById("n-stepper").addEventListener("click", (e) => {
    const b = e.target.closest("button[data-n]");
    if (!b) return;
    state.n = Math.min(25, Math.max(3, state.n + Number(b.dataset.n)));
    saveState(); renderAll();
  });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeModal(); });

  if (!document.getElementById("btn-refresh")) {
    const btn = el("button", "btn small", "↻ refresh");
    btn.id = "btn-refresh";
    btn.title = "Fetch the latest scores from ESPN right now";
    btn.onclick = liveRefresh;
    document.querySelector(".freshness-wrap").appendChild(btn);
  }
}

async function boot() {
  wireUi();
  renderAll();
  await Promise.all([loadIndex(), loadMap()]);
  await loadActiveLeagues();
  renderFreshness();
  renderAll();
  setTimeout(() => { liveRefresh().catch(() => {}); }, 400);
}

boot();
