#!/usr/bin/env node
/**
 * Fetches completed games for each league from ESPN's public (unofficial) API
 * and writes compact JSON files that the static site consumes.
 *
 * Usage:
 *   node scripts/fetch-data.mjs              # incremental update (default)
 *   node scripts/fetch-data.mjs --full       # rebuild all leagues from season start
 *   node scripts/fetch-data.mjs --days 14    # only refresh the last N days
 *   node scripts/fetch-data.mjs --only nfl,nba
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const DATA_DIR = path.join(ROOT, 'data');
const API = 'https://site.api.espn.com/apis/site/v2/sports';

const LEAGUES = {
  nfl:  { path: 'football/nfl',   label: 'NFL',  start: ({ y, m }) => (m >= 9 ? y : y - 1) + '-09-01' },
  nba:  { path: 'basketball/nba', label: 'NBA',  start: ({ y, m }) => (m >= 10 ? y : y - 1) + '-09-01' },
  nhl:  { path: 'hockey/nhl',     label: 'NHL',  start: ({ y, m }) => (m >= 10 ? y : y - 1) + '-09-01' },
  mlb:  { path: 'baseball/mlb',   label: 'MLB',  start: ({ y, m }) => (m >= 3 ? y : y - 1) + '-03-01' },
  wnba: { path: 'basketball/wnba',label: 'WNBA', start: ({ y, m }) => (m >= 5 ? y : y - 1) + '-05-01' },
  mls:  { path: 'soccer/usa.1',   label: 'MLS',  start: ({ y, m }) => (m >= 2 ? y : y - 1) + '-02-01' },
};

const PRESEASON_TYPE = 1;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ymd = (d) => d.toISOString().slice(0, 10);

async function fetchJson(url, tries = 3) {
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, { headers: { 'User-Agent': 'sports-region-comparison/1.0' } });
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } catch (err) {
      if (i === tries - 1) throw err;
      await sleep(500 * (i + 1));
    }
  }
}

/** Run async tasks with limited concurrency. */
async function pool(items, limit, fn) {
  const queue = [...items];
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (queue.length) {
      const item = queue.shift();
      await fn(item);
      await sleep(120);
    }
  });
  await Promise.all(workers);
}

function parseEvent(ev) {
  try {
    if (!ev?.id || !ev?.status?.type?.completed) return null; // finals only
    const comp = ev.competitions?.[0];
    if (!comp?.competitors?.length) return null;
    const home = comp.competitors.find((c) => c.homeAway === 'home');
    const away = comp.competitors.find((c) => c.homeAway === 'away');
    if (!home?.team?.id || !away?.team?.id) return null;
    const hs = Number(home.score), as = Number(away.score);
    if (!Number.isFinite(hs) || !Number.isFinite(as)) return null;
    const seasonType = ev.season?.type ?? 2;
    if (seasonType === PRESEASON_TYPE) return null; // preseason doesn't count
    const winner = comp.competitors.find((c) => c.winner === true);
    // mark OT/SO finishes (NHL overtime losses count differently in standings)
    const shortDetail = ev.status?.type?.shortDetail ?? "";
    const isOT = /OT|SO/i.test(shortDetail);
    return {
      id: String(ev.id),
      d: ev.date.slice(0, 10),
      ts: ev.date,
      h: String(home.team.id),
      a: String(away.team.id),
      hs, as,
      w: winner ? String(winner.team.id) : null,
      st: seasonType,
      ...(isOT ? { ot: 1 } : {}),
    };
  } catch {
    return null;
  }
}

function parseTeams(payload) {
  const out = {};
  const raw = payload?.sports?.[0]?.leagues?.[0]?.teams ?? [];
  for (const entry of raw) {
    const t = entry.team ?? entry;
    if (!t?.id) continue;
    out[String(t.id)] = {
      abbr: t.abbreviation ?? t.slug ?? t.id,
      name: t.displayName ?? t.name ?? t.slug,
      short: t.shortDisplayName ?? t.displayName,
      logo: t.logos?.[0]?.href ?? null,
    };
  }
  return out;
}

function daterange(fromYmd, toYmd) {
  const days = [];
  const d = new Date(fromYmd + 'T12:00:00Z');
  const end = new Date(toYmd + 'T12:00:00Z');
  while (d <= end) { days.push(ymd(d)); d.setUTCDate(d.getUTCDate() + 1); }
  return days;
}

async function fetchDays(league, cfg, days) {
  const games = new Map();
  await pool(days, 3, async (day) => {
    const url = `${API}/${cfg.path}/scoreboard?dates=${day.replace(/-/g, '')}`;
    const payload = await fetchJson(url);
    const events = payload?.events ?? [];
    for (const ev of events) {
      const g = parseEvent(ev);
      if (g) games.set(g.id, g);
    }
  });
  return games;
}

async function updateLeague(key, mode) {
  const cfg = LEAGUES[key];
  const now = new Date();
  const today = ymd(now);
  const seasonStart = cfg.start({ y: now.getUTCFullYear(), m: now.getUTCMonth() + 1 });

  const file = path.join(DATA_DIR, `${key}.json`);
  let existing = null;
  if (existsSync(file)) {
    try { existing = JSON.parse(await readFile(file, 'utf8')); } catch { existing = null; }
  }

  let from = seasonStart;
  if (!mode.full && existing?.games?.length) {
    const last = existing.games.reduce((max, g) => (g.d > max ? g.d : max), '0000-00-00');
    const back = new Date(last + 'T12:00:00Z');
    back.setUTCDate(back.getUTCDate() - 3); // reread a few days for stat corrections
    from = ymd(back) < seasonStart ? seasonStart : ymd(back);
  }

  const days = daterange(from, today);
  const fetched = await fetchDays(key, cfg, days);

  // Merge with existing (fetched wins on conflict)
  const games = new Map((existing?.games ?? []).map((g) => [g.id, g]));
  for (const g of fetched.values()) games.set(g.id, g);
  const all = [...games.values()].sort((a, b) => (a.ts < b.ts ? -1 : 1));

  // Team metadata (fresh every run)
  const teamsPayload = await fetchJson(`${API}/${cfg.path}/teams`);
  const teams = parseTeams(teamsPayload);

  const data = {
    league: key,
    seasonStart,
    updated: new Date().toISOString(),
    teams,
    games: all,
  };
  await writeFile(file, JSON.stringify(data));
  console.log(`[${cfg.label}] games: ${all.length} (${existing?.games?.length ?? 0} -> ${all.length}), teams: ${Object.keys(teams).length}, fetched ${days.length} days from ${from}`);
  return { league: key, updated: data.updated, seasonStart, games: all.length, teams: Object.keys(teams).length };
}

async function main() {
  const args = process.argv.slice(2);
  const mode = { full: args.includes('--full'), days: null, only: null };
  const daysIdx = args.indexOf('--days');
  if (daysIdx !== -1) mode.days = Number(args[daysIdx + 1]) || null;
  const onlyIdx = args.indexOf('--only');
  if (onlyIdx !== -1) mode.only = args[onlyIdx + 1]?.split(',');

  await mkdir(DATA_DIR, { recursive: true });
  const keys = Object.keys(LEAGUES).filter((k) => !mode.only || mode.only.includes(k));

  const meta = { generated: new Date().toISOString(), leagues: {} };
  // Preserve existing meta for untouched leagues
  const metaFile = path.join(DATA_DIR, 'index.json');
  if (existsSync(metaFile)) {
    try {
      const prev = JSON.parse(await readFile(metaFile, 'utf8'));
      Object.assign(meta.leagues, prev.leagues ?? {});
    } catch { /* fresh */ }
  }

  for (const key of keys) {
    try {
      if (mode.days) {
        // narrow explicit-days mode: force a fresh range
        const cfg = LEAGUES[key];
        const to = new Date();
        const fromD = new Date(to); fromD.setUTCDate(fromD.getUTCDate() - (mode.days - 1));
        const days = daterange(ymd(fromD), ymd(to));
        const fetched = await fetchDays(key, cfg, days);
        const file = path.join(DATA_DIR, `${key}.json`);
        const existing = existsSync(file) ? JSON.parse(await readFile(file, 'utf8')) : { league: key, games: [], teams: {} };
        const games = new Map(existing.games.map((g) => [g.id, g]));
        for (const g of fetched.values()) games.set(g.id, g);
        const teamsPayload = await fetchJson(`${API}/${cfg.path}/teams`);
        const data = { league: key, seasonStart: existing.seasonStart ?? cfg.start({ y: to.getUTCFullYear(), m: to.getUTCMonth() + 1 }), updated: new Date().toISOString(), teams: { ...existing.teams, ...parseTeams(teamsPayload) }, games: [...games.values()].sort((a, b) => (a.ts < b.ts ? -1 : 1)) };
        await writeFile(file, JSON.stringify(data));
        meta.leagues[key] = { updated: data.updated, seasonStart: data.seasonStart, games: data.games.length, teams: Object.keys(data.teams).length };
        console.log(`[${cfg.label}] (last ${mode.days}d) games: ${data.games.length}`);
      } else {
        meta.leagues[key] = await updateLeague(key, mode);
      }
    } catch (err) {
      console.error(`[${LEAGUES[key].label}] FAILED: ${err.message}`);
      if (!meta.leagues[key]) meta.leagues[key] = { error: String(err.message) };
    }
  }

  await writeFile(metaFile, JSON.stringify(meta, null, 2));
  console.log(`Done. Meta written for ${Object.keys(meta.leagues).length} leagues.`);
}

main();
