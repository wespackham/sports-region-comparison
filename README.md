# Region Faceoff — sports.p4ck.org

Compare pro sports **regions** — cities, metros, states — across the NFL, NBA, NHL,
MLB, MLS and WNBA over any time frame. Example: **Charlotte** (Panthers, Hornets,
Charlotte FC) vs **Atlanta** (Falcons, Hawks, Braves, Dream, Atlanta United).

Live at **https://sports.p4ck.org** (Cloudflare Pages, auto-deploys on every push to `main`).

## Features

- **Grouping modes** — *City / metro* (hand-curated preset regions + custom builder)
  or *Whole state* (every franchise in a state lumped together; California's 21 teams
  vs Texas's 13).
- **Timeframes** — 1 week / 2 weeks / 1 month / 3 months / any calendar month
  ("By month" dropdown) / season to date / last N games per team (N = 1–25; N is
  interpreted per-sport, so "last 3 games" spans a month in the NFL and 3 days in the NBA).
- **Metrics** (six, all ranked best→worst):
  - **Win %** — draws count as half a win; regions weighted by games played.
  - **Wins** — raw total.
  - **Weighted** — wins scaled by season length: NFL win (of 17) = ~4.8× an NBA win
    (of 82); MLB (of 162) ≈ 0.5×. Grows with team count.
  - **Weighted %** — weighted wins ÷ weighted games played; team-count-neutral.
  - **Streak** — combined momentum: each team's current win streak (+) / loss streak (−),
    summed across the region.
  - **Index** — avg scoring margin as % of the league's avg game total, so NFL and NHL
    margins are comparable.
- **Map** — real US geography (pre-projected us-atlas), clickable in both modes:
  - *City mode*: Voronoi territory cells (broadcast-map style), selected regions get
    team-logo clusters + labels when ≤ 6 regions are selected; above that the map
    auto-simplifies to metric-sized dots and the logos/details move to the hover popup.
  - *State mode*: rank-colored states (choropleth).
  - **Color key: blue = best, red = worst**, everywhere (map + rank cards).
  - Hover popup follows the cursor with per-team records, win %, streak badges.
- **Record conventions** — NHL shows W–L–OTL (OT/SO losses are a separate column;
  OTL counts as a loss for win %). All other leagues count OT games as plain W/L.
  Soccer draws count as half a win in win %.
- **Data freshness** — daily GitHub Action commits a snapshot (12:00 UTC) + a silent
  client-side live refresh of the last 4 days from ESPN on page load (↻ button to redo).

## How it works

```
ESPN public API ──(daily GitHub Action, scripts/fetch-data.mjs)──▶ data/*.json (committed)
                                                                       │
GitHub push ──▶ Cloudflare Pages auto-deploy ◀── site reads ────────────┘
                                    + browser-side live refresh from ESPN
```

- **Static site** — vanilla HTML/CSS/JS, no build step, no runtime dependencies.
  `assets/vendor/d3-delaunay.min.js` is the only vendored lib (Voronoi cells).
- `scripts/fetch-data.mjs` — pulls completed games from ESPN's public (unofficial)
  scoreboard API day-by-day and writes compact JSON per league into `data/`.
  Supports `--full` (rebuild from season start), `--days N`, `--only league1,league2`.
- `scripts/build-map.mjs` — pre-projects US state geometry + computes region anchors
  into `assets/us-map.json` so the browser needs no mapping library. Only rerun if
  presets/anchors change.
- `.github/workflows/update-data.yml` — daily cron, commits refreshed data; the push
  triggers Cloudflare Pages automatically. ~35 builds/month on the free tier (limit 500).

## Local development

```bash
npm install                       # dev-only deps (d3-geo, topojson-client) for the map build

node scripts/fetch-data.mjs --full   # rebuild all leagues from season start
node scripts/fetch-data.mjs          # incremental (recent days, merged)
node scripts/fetch-data.mjs --only nhl --full
node scripts/build-map.mjs           # only if presets/anchors changed

python3 -m http.server 8080          # serve → http://localhost:8080
```

## ESPN API notes (learned the hard way)

- Base: `https://site.api.espn.com/apis/site/v2/sports/{sport}/{league}/...`
  Paths: `football/nfl`, `basketball/nba`, `basketball/wnba`, `baseball/mlb`,
  `hockey/nhl`, `soccer/usa.1`. CORS is open (`access-control-allow-origin: *`).
- **Date ranges are broken** (`dates=YYYYMMDD-YYYYMMDD` returns 0 events) — fetch
  per-day and merge by event id.
- `status.type.completed` gates finals only; `season.type == 1` = preseason (filtered out).
- `status.type.shortDetail` carries `Final/OT` / `Final/SO` → the NHL OTL signal.
- `winner` flag on competitors: absent/false on both sides ⇒ draw (soccer, NFL/MLB ties).
- Team abbreviations are league-specific and quirky: NBA `NY`(Knicks) `GS`(Warriors)
  `UTAH`(Jazz) `NO`(Pelicans); NHL `NJ` `UTAH`(Mammoth); MLB `CHW`(White Sox)
  `LAA`(Angels); WNBA `GS`. Always verify against live data.
- The `teams` endpoint includes logos (`team.logos[0].href`, ESPN CDN).

## Gotchas / design decisions

- NHL/NBA season start = **Sept 1** (not Oct 1) to catch early/Global-Series openers;
  MLB = Mar 1, WNBA = May 1, MLS = Feb 1, NFL = Sept 1. Preseason is filtered anyway.
- Season-start logic lives in `LEAGUES` in `scripts/fetch-data.mjs`.
- Region IDs: city presets use slugs (`atlanta`), state regions use `st:XX`; the map
  asset keys anchors by those IDs — **if you add/rename a preset region, rerun
  `build-map.mjs`** or the new region won't appear on the map (site degrades gracefully).
- Selections/settings persist in localStorage (`region-faceoff`), per grouping mode.
- The `CNAME` file in the repo is inert (Cloudflare serves the domain; GitHub Pages
  still mirrors at wespackham.github.io/sports-region-comparison).

## Deployment

- **Cloudflare Pages** — Git integration, framework none, build command empty,
  output dir `/`. Custom domain `sports.p4ck.org` auto-configured (DNS + SSL) since
  the domain's nameservers are on Cloudflare.
- GitHub repo: `wespackham/sports-region-comparison`.
