# DivineFlip — PoE2 Currency Exchange Arbitrage

Detects **triangular arbitrage** across the three base currencies of the *Path of Exile 2* in-game
Currency Exchange — **Exalted (EX) ↔ item ↔ Divine (DIV) ↔ Chaos (CHA)** — gold-fee aware.
Vite + React, deployable free to GitHub Pages.

## The edge

The Currency Exchange runs an **independent order book per pair**, so one item has a separate rate vs
**EX**, vs **DIV** and vs **CHA**. When they drift, you profit by **buying on the cheapest market and
selling on the richest**, then converting back:

> 1 Divine = 198 ex · 1 Omen of Light = 1380 ex · 1 Omen = 7.2 div
> Loop **Ex → buy Omen → sell for Divine → convert to Ex** = `7.2 × 198 − 1380 = +45.6 ex (+3.30%)`.
> DivineFlip compares all three markets and tells you the exact buy→sell route to run.

poe2scout's `SnapshotPairs` endpoint exposes those independent per-pair rates, so DivineFlip surfaces
**real** edges (not just normalized ~0% implied gaps). See [API_NOTES.md](API_NOTES.md) for the full,
verified data mapping. Rows without a real cross-market edge are labelled **`implied`**.

**Edge persistence (kills averaging noise).** poe2scout publishes one *hourly average* per book, so a
gap seen once is often just timing noise. The pipeline keeps a rolling history of edges and badges
each flip with how often the same-direction gap recurred (e.g. **5/6** = in 5 of the last 6 hourly
readings). Top Flips hide edges seen in fewer than half of the recent readings, and the smart score
favours persistent ones.

**Worst case from GGG's own data (kills averaging artifacts).** GGG publishes an official hourly
Currency Exchange digest with the *lowest and highest* price traded on every book. The pipeline
attaches that range to each item, and every flip gets a **worst-case margin**: buy at the hour's
highest price on the buy book, sell at its lowest on the sell book. Positive on ≥ 5 units per book
= **robust** (the gap held for every trade that hour); the table shows it under the margin and
**Robust only** filters for it.

**Top Flips = robust flips with real money behind them.** The headline only shows two-way flips that
held all hour, aren't proven one-offs (persistence) and moved at least **1 Divine of value per hour
through both books** of the loop (adjustable in Scan settings; set in Divine so it scales with the
economy — Exalted prices collapse at a league start). They're ranked by worst-case margin × value
traded × persistence, and the big number on each card is the worst case. Without GGG ranges (e.g.
Live data newer than the last pipeline run) it falls back to the older average-price rules
(receive volume ≥ 500/h, margin ≤ 80 %) and says so.

**Two-way liquidity (kills false positives).** A fat price gap is worthless if the market you'd sell
*into* has no stock — you could buy but never sell back. Each book also carries its **receive-side**
liquidity, so every flip is flagged **two-way ✓ / one-way ✗**, and the headline **Top Flips** only
shows genuinely two-sided, realistically-sized edges (the full table shows everything, badged). The
live in-game rate (in the calculator) is always the final source of truth.

## How the data gets to the browser (CORS is the whole problem)

The poe2scout API lives at **`https://api.poe2scout.com`** (it moved from `poe2scout.com/api` in
Sep 2026 — see [API_NOTES.md](API_NOTES.md)). One scan fans out to ~25 requests and a 1.3 MB pairs
payload, so we normalize it **once** server-side instead of in every visitor's browser. Two paths
produce the *same* normalized JSON, so the app is source-agnostic:

1. **Baseline snapshot (default, free):** the **Update snapshot** Action runs `scripts/fetch-data.mjs`
   twice an hour, commits `public/data/snapshot.json` + `data/edge-history.json`, and **redeploys
   Pages** when the data changed (bot pushes can't trigger the normal deploy, so it calls
   `deploy.yml` itself). The page loads the snapshot **same-origin**. If a fetch fails, the Action
   opens a **"Data pipeline is failing"** issue (one email) and closes it on recovery.
2. **"Live now" (on-demand):** a Cloudflare Worker (`worker/`) fetches poe2scout server-side and
   returns the same JSON with `Access-Control-Allow-Origin: *`, edge-cached for 5 min. Configure via
   `VITE_LIVE_URL` (or the field in Settings). Unset → the button is disabled with a tooltip.

`shared/poe2scout.mjs` holds the one normalization function imported by **both** the Node script and
the Worker, so the logic never diverges.

### Normalized JSON the UI consumes (schema v3)

```jsonc
{ "schema": 3, "realm": "poe2", "league": "Forbidden Rites",
  "leagues": [{ "name": "Forbidden Rites", "short": "forbiddenrites", "current": true, "hc": false }],
  "divinePrice": 463.7, "chaosPrice": 30.98,
  "epoch": 1796382000,                          // the poe2scout HOUR this reading describes
  "updated": "2026-12-04T13:05:00Z", "source": "github-action | worker | sample",
  "warnings": [],                               // non-fatal problems, shown in the banner
  "rateHist": { "div": { "6h": [..], "1d": [..], "7d": [..] }, "cha": { .. } },  // value in ex
  "items": [ {
    "id": "omen-of-light", "name": "Omen of Light", "cat": "ritual",
    "icon": "/gen/image/…/Omen.png",            // poecdn path (host re-added by the UI)
    "ex": 1183.6, "div": 6.92, "cha": 58.16,   // item price in EX / DIV / CHA (div/cha null if no book)
    "vol": 1993,                                // units traded in the last HOUR on the thinnest book
    "liq": { "ex": { "s": 182589, "v": 2489057 },   // per-book RECEIVE-side liquidity (sell-into side)
             "div": { "s": 9974430, "v": 87890 },   //   s = StockValue, v = VolumeTraded (per hour)
             "cha": { "s": 737690, "v": 117875 } },
    "spark": [840, 737, 858, 1175, 1473, 1409, 1337], // ~7-day daily EX price, chronological
    "seen": [5, 6, "ex>div"],                   // persistence (committed pipeline only)
    "band": { "ex": [1105, 1240, 2489], "div": [6.7, 7.1, 1993] }  // GGG hourly [low, high, units] per book
  } ],
  "ggg": { "hour": 1796396400, "markets": 1094, "mapped": 447, "items": 236, "checked": 806, "verified": 806,
           "rates": { "div": [350, 462, 370], "cha": [22, 48, 572] } }  // committed pipeline only
}
```
`div`/`cha` = the item's independent Divine/Chaos-market price, or `null` → no book on that market.
`chaosPrice` = ex per chaos (from the direct `chaos/exalted` book). `liq[cur]` is the counter-currency
("receive") side of each book, used for the two-way-liquidity guard. The schema is an additive superset —
older consumers that only read `ex`/`div`/`vol` keep working. (v2's `vph` was removed: poe2scout's
`VolumeTraded` is already per hour, so the delta it was derived from was meaningless.)

Book prices are the hour's **volume ratio** (counter units ÷ item units traded). Until 2026-12-04 they
were computed as a ratio of poe2scout's `RelativePrice`s, which **squared every cross-book gap**
(a real +10 % showed as +21 %) — see [API_NOTES.md](API_NOTES.md#price-semantics-corrected-2026-12-04).

## Develop

```bash
npm install
npm run dev            # http://localhost:5173
npm test               # vitest: arbitrage math + the poe2scout client against a mocked API
npm run build          # -> dist/  (base './' so it works on a Pages subpath)
npm run fetch-data     # regenerate public/data/snapshot.json (+ edge history) from the live API
```

`fetch-data` env overrides: `LEAGUE="Conquerors of Wraeclast"` (pin a league; default = auto-detect
the active one), `HARDCORE=1`, `POE2SCOUT_API=https://…` (if poe2scout moves again),
`POE2SCOUT_REALM=poe2`, `GGG=0` (skip GGG's price ranges), `GGG_API=https://…` (if GGG moves the feed).

`public/data/snapshot.json` ships as live data refreshed by `npm run fetch-data` / the Action.
`public/data/snapshot.sample.json` is a tiny deterministic seed (the Omen example); copy it over
`snapshot.json` if you ever want a fixed offline starting point.

## Gold fee model

GGG never published the formula (it scales with units traded and item rarity). It's a tunable
**gold per unit** (default `350`). Calibrate from a real trade in Settings →
`goldPerUnit = totalGold / units`.

## Deploy

### 1. GitHub Pages (the app + the 30-min snapshot)
1. Create a **public** repo (public = unlimited free Actions) and push this project.
2. **Settings → Pages → Build and deployment → Source: GitHub Actions.**
3. Push to `main` (or run the **Deploy to GitHub Pages** workflow). App goes live at
   `https://<user>.github.io/<repo>/`.
4. The **Update snapshot** workflow runs at :07 and :37 (and on demand, optionally with a league),
   commits fresh data and redeploys Pages. Scheduled runs on public repos can be delayed or skipped,
   sometimes for hours — set up the **backup trigger** (section 3).
5. ⚠ GitHub **disables scheduled workflows after 60 days without repository activity**. If the
   Actions tab shows *Update snapshot* as disabled, click **Enable workflow**. (Healthy data commits
   count as activity; a long outage doesn't.)
6. Optional repo **Variables**: `LEAGUE` (pin a league), `POE2SCOUT_API` (API base override),
   `VITE_LIVE_URL` (Worker URL baked into the build).

### 2. Cloudflare Worker (the "Live now" button — optional)
```bash
npm i -g wrangler
cd worker
wrangler login
wrangler deploy        # prints https://divineflip-proxy.<you>.workers.dev
```
Then make the app use it, either:
- **Locally / per-browser:** paste the URL into Settings → *Live Worker URL*, or
- **Baked into the build:** set repo variable `VITE_LIVE_URL`
  (Settings → Secrets and variables → Actions → **Variables**) and redeploy. For local dev, copy
  `.env.example` to `.env` and set `VITE_LIVE_URL`.

The Worker reads `POE2SCOUT_API` / `POE2SCOUT_REALM` from `wrangler.toml` `[vars]` (or the dashboard),
accepts `?league=<name|short>` and `?hc=1`, and edge-caches each response for 5 minutes. **Redeploy it
whenever `shared/*.mjs` or `worker/*` changes** — it bundles a copy at deploy time.

### 3. Backup trigger for the data updates (recommended)

GitHub's schedule is unreliable (after re-enabling it on 2026-12-04 it didn't fire for hours). The
same Worker runs a **Cloudflare Cron Trigger every 10 minutes** (`worker/backup-trigger.mjs`) that
starts *Update snapshot* through the GitHub API — but only when the site is behind: poe2scout has a
newer hour than the published snapshot, or the site hasn't updated for 75 minutes. It stays idle while
a run is queued/running or one started in the last 25 minutes, so it never piles up runs, and it
does nothing while GitHub's own schedule keeps up.

1. **Create a token** on GitHub: *Settings → Developer settings → Personal access tokens →
   Fine-grained tokens → Generate new token*. Repository access: **Only select repositories →
   this repo**. Repository permissions: **Actions → Read and write** (nothing else). Pick an
   expiration and note it — when the token expires the backup silently stops.
2. **Store it in the Worker** (it's encrypted there; never commit it or paste it anywhere else):
   ```bash
   cd worker
   npx wrangler secret put GH_TOKEN     # paste the token when asked
   npx wrangler deploy                  # also activates the */10 cron in wrangler.toml
   ```
3. **Check it:** open `https://divineflip-proxy.<you>.workers.dev/backup-status` — a dry run showing
   what the trigger would do right now (`"configured": true`, no `errors`). Live logs:
   `npx wrangler tail` (look for `backup trigger: idle|DISPATCHED`).

`GH_REPO`, `GH_WORKFLOW`, `GH_REF` and `SNAPSHOT_URL` live in `wrangler.toml` `[vars]` — change them if
you fork or rename the repo.

## League-launch runbook (e.g. PoE2 1.0 — *Conquerors of Wraeclast*, 2026-12-11)

1. Nothing to change in code: the pipeline and Worker auto-pick the busiest *current* softcore league
   that is still trading, so they switch as soon as poe2scout lists the new league and it out-trades
   the old one.
2. **When a league ends** before the next one starts (the Early Access leagues closed on 2026-12-07,
   four days before 1.0, while poe2scout kept flagging them "current"), no current league has traded
   for 3 h, so DivineFlip shows **Standard** (Hardcore in HC mode) with a banner warning, and switches
   back automatically once the new league trades. Standard's economy is very different (≈ 2,200 ex per
   divine on 2026-12-08) — big "edges" there need extra care.
3. Until poe2scout has data for the new league, fetches for it fail on purpose (fewer than 10 items) and
   the last good snapshot stays up — the Worker ("Live now") applies the same floor. To force the
   switch early: run **Update snapshot** manually with the league name, or set the `LEAGUE` repo
   variable (remove it later so auto-detect resumes).
4. Persistence restarts with each league (needs ≥ 2 hourly readings, ≥ 3 to filter Top Flips).
5. Early-league economies move fast: expect big, short-lived edges. Trust persistent ones and always
   confirm rates in-game.

## Project layout

```
index.html                     Vite entry (mounts src/main.jsx)
src/main.jsx  src/App.jsx       React app (ticker, hero ranking, calculator, settings, diagnostics)
src/styles.css                 dark theme (ported from the prototype)
src/lib/arb.js  arb.test.js    core arbitrage math (+ edge persistence) + vitest tests
shared/poe2scout.mjs           API client + normalization — shared by the Node script AND the Worker
shared/ggg.mjs                 GGG Currency Exchange feed: hourly price ranges, poe2scout id matching
shared/*.test.mjs              client tests against a mocked poe2scout / GGG feed
scripts/fetch-data.mjs         Node fetch -> public/data/snapshot.json + data/edge-history.json
worker/worker.js  wrangler.toml Cloudflare "Live now" proxy (edge-cached) + cron backup trigger
worker/backup-trigger.mjs      starts "Update snapshot" when GitHub's schedule lets the site fall behind
public/data/snapshot.json      committed live snapshot (auto-refreshed, deployed)
data/edge-history.json         rolling hourly edge history for persistence (committed, not deployed)
public/data/snapshot.sample.json  deterministic seed (Omen example)
.github/workflows/             update-data.yml (cron + alert issue + redeploy) + deploy.yml (Pages)
prototype.html                 the original single-file prototype (kept for reference)
```

---
Not affiliated with or endorsed by Grinding Gear Games. Data courtesy of
[poe2scout](https://poe2scout.com).
