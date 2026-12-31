# AGENTS.md — context for AI agents working on this repo

**What this is:** "Region Faceoff" — a static site comparing groups of pro sports
teams (cities, metros, states) across NFL/NBA/NHL/MLB/MLS/WNBA over adjustable
timeframes. Live at https://sports.p4ck.org via Cloudflare Pages (auto-deploys on
push to `main`). GitHub repo: `wespackham/sports-region-comparison` (owner's gh CLI
is authenticated as `wespackham`).

## Architecture (no build step — keep it that way)

- `index.html` / `styles.css` / `app.js` — the entire site. Vanilla JS, all logic
  client-side. `presets.js` holds city-region presets, team→state mappings, and
  state names as `window.*` globals.
- `data/<league>.json` — committed game logs per league:
  `{ league, seasonStart, updated, teams: {id → {abbr,name,short,logo}}, games: [{id, d, ts, h, a, hs, as, w, st, ot?}] }`
  where `w` = winning team id or null (draw), `st` = ESPN season type (1=preseason,
  excluded), `ot` = OT/SO finish flag (only *displayed* for NHL).
- `data/index.json` — snapshot freshness metadata.
- `assets/us-map.json` — pre-projected state paths (`states`), city anchors (`dots`,
  keyed by region id), state centroids (`stateDots`). Built by `scripts/build-map.mjs`
  (needs `npm install` first; downloads us-atlas into `scripts/.cache`, gitignored).
- `assets/vendor/d3-delaunay.min.js` — vendored UMD, exposes `window.d3.Delaunay`
  for the Voronoi territory layer.
- `.github/workflows/update-data.yml` — daily 12:00 UTC cron: runs the fetcher,
  auto-commits data. That commit triggers Cloudflare Pages. Expect remote pushes to
  race your local commits — `git pull --rebase` before pushing.

## Where things live in app.js

- `LEAGUES`/`TIMEFRAMES`/`METRICS`/`SEASON_GAMES`/`BLUE_RED` — config constants at top.
- `state` + localStorage (`region-faceoff`) — mode (city|state), leagues, timeframe,
  month, n, metric, per-mode selections, custom regions. Selections are namespaced
  per mode (`selected: {city: [], state: []}`).
- Stats engine: `gamesInWindow` → `teamWindowStats` → `computeRegion` → `computeAll`
  (assigns rank-based blue→red colors). NHL is the only league with a separate OTL
  column (`stats.otl`); soccer draws = half-win; draws count in `d`.
- Rendering: `renderControls` (mode/leagues/timeframe/month/metric), `renderMap`
  (skeleton built once; Voronoi cells clipped to land; dense mode >6 selected regions
  drops logo clusters/labels, popup still carries them), `renderRegionChips`,
  `renderRankings`, hover popup (`showPopup`/`attachPopup`, reads `lastComputed`),
  card↔map hover sync via `mapEls`.

## Critical gotchas

- **ESPN API quirks** — see README's "ESPN API notes"; most important: date-range
  queries return 0 events (fetch per day), NHL/NBA season start is Sept 1 (early
  openers), preseason = season type 1, abbreviations are quirky per league
  (NBA `NY`/`GS`/`UTAH`/`NO`, NHL `NJ`/`UTAH`, MLB `CHW`/`LAA`, NFL `WSH`/`LV`).
- **Adding/renaming a preset region requires rerunning `scripts/build-map.mjs`** —
  the map anchors are keyed by region id in `assets/us-map.json`. Missing anchors
  don't crash; the region just won't show on the map.
- `git pull --rebase` before every push (the daily bot commits data).
- Verify JS with `node --check app.js` before committing; there is no test suite.
- Data files are minified JSON; don't hand-edit them — rerun the fetcher.

## Verification workflow that has worked well

1. `node scripts/fetch-data.mjs [--full] --only <league>` and diff counts.
2. Cross-check a team's record against ESPN's own: scoreboard `records[].summary`
   is `W-L-OTL` for NHL (e.g. CAR 30-6-3), `W-L` elsewhere. The team schedule
   endpoint (`.../teams/CAR/schedule`) is the authoritative game list.
3. `python3 -m http.server 8080` + curl asset 200s (no headless browser here —
   logic checks run in Node with the real data files).

## Deployment state (as of 2026-12-31)

- Domain: `sports.p4ck.org` — DNS on Cloudflare, Pages custom domain auto-configured,
  HTTPS enforced. GitHub Pages mirror still on (`CNAME` file inert). Do not re-add
  the custom domain to GitHub Pages (it would fight Cloudflare's DNS).
- Owner's goals to preserve: accurate, consistently-updating data; clean tan/parchment
  aesthetic (NOT neon yellow); blue=best/red=worst color key; city-vs-city accuracy
  (Carolinas was split into Charlotte + Raleigh at the owner's request); weighted
  metrics so team count doesn't dominate.
