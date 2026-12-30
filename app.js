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
  { id: "season", label: "Season" },
  { id: "lastN",  label: "Last N" },
];

const METRICS = [
  { id: "winpct", label: "Win %", hint: "Win % — draws count as half a win, weighted by games played" },
  { id: "wins",   label: "Wins",  hint: "Total wins across every team in the region" },
  { id: "index",  label: "Index", hint: "Avg scoring margin as % of the league's avg game total — comparable across sports" },
];

/* ─── State ───────────────────────────────────────────────────────── */

const DEFAULT_STATE = {
  leagues: [...LEAGUE_KEYS],
  timeframe: "1w",
  n: 10,
  metric: "winpct",
  selected: ["carolinas", "atlanta"],
  custom: [],
};

const state = loadState();
const dataStore = {};     // league -> dataset {teams, games, updated, ...}
const loadPromises = {};  // league -> Promise<dataset|null>
let dataMeta = null;      // parsed data/index.json
let liveRefreshed = false;

function loadState() {
  try {
    const saved = JSON.parse(localStorage.getItem("region-faceoff") || "null");
    if (saved && typeof saved === "object") {
      return {
        ...DEFAULT_STATE,
        ...saved,
        leagues: (saved.leagues || DEFAULT_STATE.leagues).filter((l) => LEAGUES[l]),
        selected: Array.isArray(saved.selected) ? saved.selected : DEFAULT_STATE.selected,
        custom: Array.isArray(saved.custom) ? saved.custom : [],
      };
    }
  } catch { /* ignore */ }
  return structuredClone(DEFAULT_STATE);
}

function saveState() {
  localStorage.setItem("region-faceoff", JSON.stringify({
    leagues: [...state.leagues],
    timeframe: state.timeframe,
    n: state.n,
    metric: state.metric,
    selected: state.selected,
    custom: state.custom,
  }));
}

/* ─── Data loading ───────────────────────────────────────────────── */

async function loadIndex() {
  try {
    dataMeta = await (await fetch("data/index.json")).json();
  } catch { dataMeta = null; }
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
  let anyNew = 0, ok = 0;

  await Promise.all([...state.leagues].map(async (key) => {
    const ds = dataStore[key];
    if (!ds) return;
    try {
      const days = [];
      for (let i = 0; i < 4; i++) {
        const d = new Date(Date.now() - i * 86400000);
        days.push(ymd(d));
      }
      const results = await Promise.all(days.map(async (day) => {
        const res = await fetch(`https://site.api.espn.com/apis/site/v2/sports/${LEAGUES[key].path}/scoreboard?dates=${day}&limit=100`);
        if (!res.ok) throw new Error(res.status);
        return res.json();
      }));
      let added = 0;
      for (const payload of results) {
        for (const ev of payload?.events ?? []) {
          const g = parseLiveEvent(ev);
          if (g && !ds.games.some((x) => x.id === g.id)) { ds.games.push(g); added++; }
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
      anyNew += added; ok++;
      ds.updated = new Date().toISOString();
    } catch (err) {
      console.warn(`live refresh failed for ${key}`, err);
    }
  }));

  if (btn) { btn.disabled = false; btn.textContent = "↻ refresh"; }
  liveRefreshed = ok > 0;
  renderFreshness();
  render();
  return anyNew;
}

/* ─── Stats engine ───────────────────────────────────────────────── */

function cutoffIso(days) {
  return new Date(Date.now() - (days - 1) * 86400000).toISOString();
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

/** Stats for one team inside the current window. */
function teamWindowStats(league, teamId, tf, n) {
  const ds = dataStore[league];
  if (!ds) return null;
  let games;
  if (tf === "lastN") {
    games = (teamGamesIndex(ds).get(teamId) ?? []).slice(0, n);
  } else if (tf === "season") {
    games = ds.games.filter((g) => g.h === teamId || g.a === teamId);
  } else {
    const cut = cutoffIso(TIMEFRAMES.find((t) => t.id === tf).days);
    games = ds.games.filter((g) => g.ts >= cut && (g.h === teamId || g.a === teamId));
  }
  let w = 0, l = 0, d = 0, pf = 0, pa = 0;
  for (const g of games) {
    const home = g.h === teamId;
    const mine = home ? g.hs : g.as;
    const theirs = home ? g.as : g.hs;
    pf += mine; pa += theirs;
    if (g.w === teamId) w++;
    else if (g.w === null || g.w === undefined) d++;
    else l++;
  }
  return { gp: games.length, w, l, d, pf, pa, games };
}

/** League-wide average total points per game inside the window (for the index metric). */
function leagueAvgTotal(league, tf, n) {
  const ds = dataStore[league];
  if (!ds) return null;
  let games;
  if (tf === "lastN") {
    games = ds.games.slice(-Math.max(200, n * LEAGUE_KEYS.length)); // recent sample
  } else if (tf === "season") {
    games = ds.games;
  } else {
    const cut = cutoffIso(TIMEFRAMES.find((t) => t.id === tf).days);
    games = ds.games.filter((g) => g.ts >= cut);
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

/* ─── Rendering ──────────────────────────────────────────────────── */

const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
};

function fmtDate(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

function relTime(iso) {
  if (!iso) return "—";
  const mins = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
  if (mins < 2) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.round(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.round(hrs / 24)}d ago`;
}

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

function allRegions() {
  return [...window.PRESET_REGIONS, ...state.custom];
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
        leagueDataset(key).then(render);
      }
      saveState(); renderAll();
    };
    box.appendChild(b);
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

function renderControls() {
  renderLeaguePills();
  renderSegmented("timeframe-seg", TIMEFRAMES, state.timeframe, (id) => {
    state.timeframe = id; saveState(); renderAll();
  });
  document.getElementById("n-stepper").classList.toggle("hidden", state.timeframe !== "lastN");
  document.getElementById("n-value").textContent = state.n;
  renderSegmented("metric-seg", METRICS, state.metric, (id) => {
    state.metric = id; saveState(); renderAll();
  });
  document.getElementById("metric-hint").textContent = METRICS.find((m) => m.id === state.metric).hint;
}

function renderRegionChips() {
  const box = document.getElementById("region-chips");
  box.innerHTML = "";
  for (const region of allRegions()) {
    const on = state.selected.includes(region.id);
    const chip = el("button", "region-chip" + (on ? " on" : ""));
    chip.type = "button";
    chip.appendChild(el("span", null, region.name));
    const activeCount = resolveRegionTeams(region).length;
    chip.appendChild(el("span", "cnt", `${activeCount}`));
    chip.title = resolveRegionTeams(region).map((t) => t.team.name).join(", ");
    chip.onclick = () => {
      state.selected = on ? state.selected.filter((s) => s !== region.id) : [...state.selected, region.id];
      saveState(); renderAll();
    };
    box.appendChild(chip);
  }
  // custom region delete buttons
  for (const chip of box.querySelectorAll(".region-chip")) {
    const region = allRegions().find((r) => r.name === chip.firstChild.textContent);
    if (region && region.id.startsWith("c")) {
      const del = el("button", "btn small danger", "✕");
      del.type = "button";
      del.onclick = (e) => {
        e.stopPropagation();
        state.custom = state.custom.filter((c) => c.id !== region.id);
        state.selected = state.selected.filter((s) => s !== region.id);
        saveState(); renderAll();
      };
      chip.appendChild(del);
    }
  }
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
  if (r.d > 0) s += `–${r.d} OT`;
  return s;
}

function renderRankings() {
  const box = document.getElementById("rankings");
  const emptyBox = document.getElementById("empty-state");
  const loadBox = document.getElementById("loading");
  const meta = document.getElementById("results-meta");
  const title = document.getElementById("results-title");
  box.innerHTML = "";

  const regions = allRegions().filter((r) => state.selected.includes(r.id));
  const computed = regions.map((r) => computeRegion(r, state.timeframe, state.n));
  const ranked = computed
    .filter((r) => r.gp > 0)
    .sort((a, b) => (metricValue(b) ?? -Infinity) - (metricValue(a) ?? -Infinity));
  const idle = computed.filter((r) => r.gp === 0);

  loadBox.classList.toggle("hidden", true);
  emptyBox.classList.toggle("hidden", ranked.length + idle.length > 0);

  const tf = TIMEFRAMES.find((t) => t.id === state.timeframe);
  title.textContent = state.metric === "winpct" ? "Win % ranking"
    : state.metric === "wins" ? "Total wins ranking" : "Performance index ranking";
  const windowLabel = state.timeframe === "lastN" ? `last ${state.n} games`
    : state.timeframe === "season" ? "season to date" : tf.label.toLowerCase();
  const teamCount = new Set(ranked.flatMap((r) => r.active.map((t) => t.league + t.id))).size;
  meta.textContent = `${windowLabel} · ${ranked.length} region${ranked.length === 1 ? "" : "s"} · ${teamCount} teams`;

  if (!ranked.length) return;

  const values = ranked.map(metricValue).filter((v) => v !== null && !Number.isNaN(v));
  const maxV = state.metric === "winpct" ? 1 : Math.max(...values, 1);
  const minV = Math.min(...values, 0);

  for (let i = 0; i < ranked.length; i++) {
    const r = ranked[i];
    const card = el("div", "rank-card");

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
      const stats = el("span", "team-stats");
      if (t.stats && t.stats.gp > 0) {
        const wpct = ((t.stats.w + 0.5 * t.stats.d) / t.stats.gp) * 100;
        stats.innerHTML = "";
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
  renderRegionChips();
  renderRankings();
}

/* ─── Custom region modal ────────────────────────────────────────── */

const modal = {
  picked: new Set(), // "league|abbr"
};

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

function closeModal() {
  document.getElementById("modal").classList.add("hidden");
}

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
  state.selected.push(id);
  saveState(); closeModal(); renderAll();
}

/* ─── Boot ───────────────────────────────────────────────────────── */

function wireUi() {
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

  // refresh button lives in the topbar (injected if missing)
  if (!document.getElementById("btn-refresh")) {
    const f = document.getElementById("freshness");
    const btn = el("button", "btn small", "↻ refresh");
    btn.id = "btn-refresh";
    btn.title = "Fetch the latest scores from ESPN right now";
    btn.onclick = liveRefresh;
    f.parentElement.appendChild(btn);
  }
}

async function boot() {
  wireUi();
  renderAll();
  await loadIndex();
  await loadActiveLeagues();
  renderFreshness();
  renderAll();
  // try a silent live refresh shortly after first paint
  setTimeout(() => { liveRefresh().catch(() => {}); }, 400);
}

boot();
