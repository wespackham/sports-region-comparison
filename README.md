# Region Faceoff — sports.p4ck.org

Compare pro sports **regions** — cities, metros, states — across the NFL, NBA, NHL,
MLB, MLS and WNBA over any time frame. Example: **The Carolinas** (Panthers, Hornets,
Hurricanes, Charlotte FC) vs **Atlanta** (Falcons, Hawks, Braves, Dream, Atlanta United).

**Metrics**
- **Win %** — draws count as half a win; regions are weighted by games played so a
  region with two active teams isn't diluted by an idle one.
- **Total wins** — raw sum of wins across every team in the region.
- **Index** — average scoring margin expressed as a % of the league's average game
  total, so NFL and NHL margins are comparable. A region averaging +8.4 wins its
  games by 8.4% more than the average game of its leagues.

**Timeframes** — last week, 2 weeks, month, 3 months, season to date, or the last N
games per team (N is adjustable; "last 3 games" means something different in the
NFL than in the NBA, and the site handles that per-sport).

## How it works

- Static site (vanilla HTML/CSS/JS, no build step) hosted on **GitHub Pages**.
- `scripts/fetch-data.mjs` pulls completed games from ESPN's public scoreboard API
  and writes compact JSON per league into `data/`.
- A scheduled GitHub Action runs the fetcher **daily at 12:00 UTC** and commits
  refreshed data. Manual runs (including full rebuilds) via the Actions tab.
- The site additionally does a **live client-side refresh** of the last few days
  from ESPN on page load and via the ↻ button, layered on top of the snapshot.

## Local development

```bash
# rebuild all league data from the start of each league's current season
node scripts/fetch-data.mjs --full

# incremental update (default; fetches only recent days and merges)
node scripts/fetch-data.mjs

# serve the site
python3 -m http.server 8080
# → http://localhost:8080
```

## Deployment

Hosted at **https://sports.p4ck.org** via GitHub Pages (custom domain, see `CNAME`).
DNS: `CNAME sports.p4ck.org → wespackham.github.io`.
