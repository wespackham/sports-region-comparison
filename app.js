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
  { id: "winpct", label: "Win %", hint: "Win % — draws count as half a win, weighted by games played" },
  { id: "wins",   label: "Wins",  hint: "Total wins across every team in the region" },
  { id: "index",  label: "Index", hint: "Avg scoring margin as % of the league's avg game total — comparable across sports" },
];

const MONTH_NAMES = ["January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December"];

/* ─── State ───────────────────────────────────────────────────────── */

const DEFAULT_STATE = {
  mode: "city",
  leagues: [...LEAGUE_KEYS],
  timeframe: "1w",
  month: null,
  n: 10,
  metric: "winpct",
  selected: { city: ["carolinas", "atlanta"], state: [] },
  custom: [],
};

const state = loadState();
const dataStore = {};     // league -> dataset {teams, games, updated, ...}
const loadPromises = {};  // league -> Promise<dataset|null>
let dataMeta = null;      // parsed data/index.json
let mapData = null;       // parsed assets/us-map.json
let mapSkeleton = false;  // whether the static svg layer is drawn
let liveRefreshed = false;

function loadState() {
  try {
    const saved = JSON.parse(localStorage.getItem("region-faceoff") || "null");
    if (saved && typeof saved === "object") {
      // migrate pre-mode selections ({selected: [..]} -> {selected: {city: [..]}})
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
      ds._teamGames = null; // lazy index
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

/** Index each team's games (sorted newest first) for "last N games" windows. */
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
    if (st === 1) return null; // preseason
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
      ds._teamGames = null; // reindex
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
  if (tf === "lastN") return null; // handled per team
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

/** Streak from the team's most recent games in the window, e.g. "W4" or "L2". */
function streakFor(league, teamId, stats) {
  const games = [...stats.games].sort((a, b) => (a.ts < b.ts ? 1 : -1));
  if (!games.length) return null;
  const res = (g) => (g.w === teamId ? "W" : (g.w === null || g.w === undefined ? "D" : "L"));
  const first = res(games[0]);
  let count = 0;
  for (const g of games) { if (res(g) === first) count++; else break; }
  return { kind: first, count };
}

/** League-wide average total points per game inside the window (for the index metric). */
function leagueAvgTotal(league, tf, n) {
  const ds = dataStore[league];
  if (!ds) return null;
  let games;
  if (tf === "lastN") {
    games = ds.games.slice(-Math.max(200, n * LEAGUE_KEYS.length)); // recent sample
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
    return { region, teams, active: [], gp: 0, w: 0, l: 0, d: 0, winpct: null, wins: 0, index: null };
  }
  let gp = 0, w = 0, l = 0, d = 0, margin = 0;
  const avgCache = {};
  for (const t of active) {
    const s = t.stats;
    gp += s.gp; w += s.w; l += s.l; d += s.d;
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
    index: (margin / gp) * 100,
  };
}

function computeAll() {
  const tf = state.timeframe, n = state.n;
  const regions = allRegions().filter((r) => selectedIds().includes(r.id));
  const computed = regions.map((r) => computeRegion(r, tf, n));
  const ranked = computed
    .filter((r) => r.gp > 0)
    .sort((a, b) => (metricValue(b) ?? -Infinity) - (metricValue(a) ?? -Infinity));
  const idle = computed.filter((r) => r.gp === 0);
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

function metricValue(r) {
  if (state.metric === "winpct") return r.winpct;
  if (state.metric === "wins") return r.wins;
  return r.index;
}

function fmtMetric(r) {
  const v = metricValue(r);
  if (v === null || v === undefined || Number.isNaN(v)) return "—";
  if (state.metric === "winpct") return `${(v * 100).toFixed(1)}%`;
  if (state.metric === "wins") return String(v);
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
        if (state.leagues.length === 1) return; // keep at least one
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
    chip.onclick = () => {
      setSelected(on ? sel.filter((s) => s !== region.id) : [...sel, region.id]);
      renderAll();
    };
    box.appendChild(chip);
  }

  // custom-region delete buttons (city mode only)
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
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", `0 0 ${mapData.w} ${mapData.h}`);
  svg.setAttribute("role", "img");
  const statesG = document.createElementNS("http://www.w3.org/2000/svg", "g");
  statesG.id = "map-states";
  for (const [abbr, d] of Object.entries(mapData.states)) {
    const p = document.createElementNS("http://www.w3.org/2000/svg", "path");
    p.setAttribute("d", d);
    p.dataset.abbr = abbr;
    statesG.appendChild(p);
  }
  const dotsG = document.createElementNS("http://www.w3.org/2000/svg", "g");
  dotsG.id = "map-dots";
  svg.appendChild(statesG);
  svg.appendChild(dotsG);
  box.appendChild(svg);
  mapSkeleton = true;
}

function renderMap({ ranked, idle }) {
  const card = document.getElementById("map-card");
  if (!mapData) { card.classList.add("hidden"); return; }
  card.classList.remove("hidden");
  document.getElementById("map-title").textContent = state.mode === "state" ? "Map — states" : "Map — cities & metros";
  document.getElementById("map-legend").textContent = state.mode === "state"
    ? "shaded states have franchises · dot size = metric value · click to toggle"
    : "dot size = metric value · click a dot to toggle the region";

  if (!mapSkeleton) buildMapSkeleton();

  const byValue = new Map();
  for (const r of ranked) byValue.set(r.region.id, r);
  for (const r of idle) byValue.set(r.region.id, r);

  const values = ranked.map(metricValue).filter((v) => v !== null && !Number.isNaN(v));
  const maxV = state.metric === "winpct" ? 1 : Math.max(...values, 1);
  const minV = Math.min(...values, 0);
  const norm = (v) => (v === null || Number.isNaN(v)) ? 0 : Math.max(0, Math.min(1, 8 + 92 * ((v - minV) / ((maxV - minV) || 1))) / 100);

  const sel = new Set(selectedIds());
  const statesG = document.getElementById("map-states");
  const dotsG = document.getElementById("map-dots");
  const svgNS = "http://www.w3.org/2000/svg";

  // state shading (state mode)
  if (state.mode === "state") {
    for (const p of statesG.children) {
      const abbr = p.dataset.abbr;
      const id = `st:${abbr}`;
      p.classList.add("clickable");
      p.classList.toggle("has-teams", byValue.has(id) || [...allRegions()].some((r) => r.id === id));
      p.classList.toggle("selected", sel.has(id));
      p.onclick = () => { toggleRegion(id); };
    }
  } else {
    for (const p of statesG.children) {
      p.classList.remove("clickable", "has-teams", "selected");
      p.onclick = null;
    }
  }

  // dots
  dotsG.innerHTML = "";
  const anchors = state.mode === "state" ? mapData.stateDots : mapData.dots;
  for (const region of allRegions()) {
    const pos = anchors[region.id];
    if (!pos) continue; // e.g. custom regions have no anchor
    const computed = byValue.get(region.id);
    const v = computed ? metricValue(computed) : null;
    const isSelected = sel.has(region.id);

    const g = document.createElementNS(svgNS, "g");
    g.setAttribute("class", "region-dot");

    const halo = document.createElementNS(svgNS, "circle");
    halo.setAttribute("cx", pos[0]); halo.setAttribute("cy", pos[1]);
    halo.setAttribute("r", 11);
    halo.setAttribute("fill", "transparent");
    halo.style.pointerEvents = "all"; // easier click target

    const dot = document.createElementNS(svgNS, "circle");
    const r = computed && v !== null ? 4 + 7 * norm(v) : 4;
    dot.setAttribute("cx", pos[0]); dot.setAttribute("cy", pos[1]);
    dot.setAttribute("r", r.toFixed(1));
    dot.setAttribute("fill", isSelected ? "var(--accent)" : "#a99877");
    dot.setAttribute("stroke", isSelected ? "var(--accent-strong)" : "#fbf7ec");
    dot.setAttribute("stroke-width", isSelected ? 1.6 : 1.2);

    const title = document.createElementNS(svgNS, "title");
    title.textContent = computed
      ? `${region.name} — ${fmtMetric(computed)} (${fmtRecord(computed)}, ${computed.gp} GP in ${windowLabel()})`
      : `${region.name} — no games in ${windowLabel()}`;

    g.appendChild(halo);
    g.appendChild(dot);
    g.appendChild(title);
    g.addEventListener("click", () => toggleRegion(region.id));
    dotsG.appendChild(g);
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
    : state.metric === "wins" ? "Total wins ranking" : "Performance index ranking";
  const teamCount = new Set(ranked.flatMap((r) => r.active.map((t) => t.league + t.id))).size;
  meta.textContent = `${windowLabel()} · ${ranked.length} region${ranked.length === 1 ? "" : "s"} · ${teamCount} team${teamCount === 1 ? "" : "s"}`;

  if (!ranked.length) return;

  const values = ranked.map(metricValue).filter((v) => v !== null && !Number.isNaN(v));
  const maxV = state.metric === "winpct" ? 1 : Math.max(...values, 1);
  const minV = Math.min(...values, 0);

  for (let i = 0; i < ranked.length; i++) {
    const r = ranked[i];
    const card = el("div", "rank-card" + (i === 0 ? " leader" : ""));

    const main = el("div", "rank-main");
    main.appendChild(el("div", "rank-num", String(i + 1)));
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
      if (state.metric === "winpct") pct = Math.max(2, v * 100);
      else pct = Math.max(2, 8 + 92 * ((v - minV) / ((maxV - minV) || 1)));
    }
    fill.style.width = `${Math.min(pct, 100)}%`;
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

const modal = { picked: new Set() }; // "league|abbr"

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

  // refresh button lives in the topbar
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
  // silent live refresh shortly after first paint
  setTimeout(() => { liveRefresh().catch(() => {}); }, 400);
}

boot();
