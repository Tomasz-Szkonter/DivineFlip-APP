# poe2scout API notes (re-verified live 2026-12-04)

The shipping code in `shared/poe2scout.mjs` depends on everything below. Re-verify before a league
launch with `npm run fetch-data` (it fails loudly if any assumption breaks).

## ⚠ Sep-2026 migration: the API moved

| | until 2026-09-10 | since |
| --- | --- | --- |
| Base URL | `https://poe2scout.com/api` | **`https://api.poe2scout.com`** (no `/api` prefix) |
| Backend | Python / FastAPI (`/api/openapi.json`) | .NET (`Poe2scout.Api v1`) |
| Spec | — | `GET /openapi/v1.json` · Swagger UI at `/swagger` |
| Query params | PascalCase (`Category`, `Limit`) | camelCase (`category`, `limit`, `dayCount`, …) |

The old base now serves the **website's HTML with HTTP 200**, so the pipeline failed on every run
from 2026-09-10 until GitHub disabled the cron for inactivity (2026-11-22). `getJSON()` now rejects
non-JSON responses with an explicit "API base URL moved?" error, and the base is overridable
(`POE2SCOUT_API` env / repo variable / Worker var) without a code change.

Response field names are unchanged (PascalCase JSON). Numeric fields may arrive as numbers **or**
strings (the spec types them `["number","string"]`) — always parse through `num()`.

- **Realm:** `poe2` (`GET /Realms`)
- **CORS:** the API now sends `Access-Control-Allow-Origin: *`, but we still go through the
  snapshot/Worker: one fetch fans out to ~25 requests and a 1.3 MB pairs payload, which we
  normalize to ~90 KB once instead of per visitor.

## Leagues — `GET /poe2/Leagues`

```json
{ "Value": "Forbidden Rites", "ShortName": "forbiddenrites", "IsCurrent": true,
  "DivinePrice": 415.7, "ChaosDivinePrice": 11.6, "BaseCurrencyApiId": "exalted",
  "DefaultCurrency": { "ApiId": "exalted", "RelativePrice": 1, "...": "..." }, "...": "..." }
```

- **Several leagues can be `IsCurrent: true` at once** (on 2026-12-04: Forbidden Rites, HC Forbidden
  Rites, Runes of Aldur, HC Runes of Aldur). "First `IsCurrent`" is therefore NOT reliable.
- DivineFlip's rule (`chooseLeague`): among current, non-permanent leagues of the wanted mode
  (softcore by default), probe each `ExchangeSnapshot` and take the one with the most traded volume
  among those with a fresh (≤ 3 h) reading. On 2026-12-04: Forbidden Rites 52 M ex/h vs Runes of
  Aldur 6 M ex/h. This auto-follows a launch (1.0 / "Conquerors of Wraeclast", 2026-12-11) as soon
  as the new league out-trades the old one. Pin with `LEAGUE=` if needed.
- Permanent leagues: `Standard`, `Hardcore` (excluded from auto-pick). HC detection: name starts
  with "HC" / contains `Hardcore`, or ShortName ends in `hc`.

## Per-pair order books — `GET /poe2/Leagues/{League}/SnapshotPairs`

All pair books in one call (no pagination; ~960 pairs late-league, ~2 150 mid-league):

```json
{ "CurrencyExchangeSnapshotId": 457528, "Volume": 51617.04, "BaseCurrencyApiId": "exalted",
  "CurrencyOne": { "ApiId": "vaal", "ItemId": 288, "CurrencyItemId": 11, "Text": "Vaal Orb",
                   "CategoryApiId": "currency", "IconUrl": "https://web.poecdn.com//gen/image/…png" },
  "CurrencyTwo": { "ApiId": "chaos", "...": "..." },
  "CurrencyOneData": { "RelativePrice": 6.29, "ValueTraded": 2523.1, "VolumeTraded": 401,
                       "StockValue": 3193, "HighestStock": 507 },
  "CurrencyTwoData": { "...": "..." } }
```

### What a reading IS (verified 2026-12-04)

- **One reading = one hour's trading digest.** The pairs' `Volume` sums *exactly* to that hour's
  market `Volume` from `ExchangeSnapshot` / `SnapshotHistory` (52,043,402 both). poe2scout most
  likely relays GGG's hourly Currency Exchange digests.
- ⇒ **`VolumeTraded` = units traded in that hour** — already a per-hour rate, **not** a cumulative
  counter (it goes up and down between readings). The old `vph = Δvol/Δh` derivation was wrong and
  was removed; `vol` is shown as "/h".
- ⇒ **`RelativePrice` is an hourly average** per side (≈ value in exalted;
  `ValueTraded / VolumeTraded` ≈ `RelativePrice`). Different books average over different trades, so
  part of any cross-book gap is timing noise. Even the divine/exalted rate swings ±10 % hour to hour
  in late-league data. Hence the **edge-persistence** feature (below).
- The newest reading can be **re-published** with refined numbers under the same `Epoch`
  (divine 407.9 → 463.7 within the 11:00 reading on 2026-12-04). Treat the latest hour as provisional.
- `HighestStock` = max units listed on that side during the hour; `StockValue` ≈ HighestStock ×
  price (in exalted).

### Price semantics

- **In-book exchange rate = ratio of the two RelativePrices:** `1 A = (A.RelativePrice / B.RelativePrice) · B`.
  Each book is independent, so an item reads a *different* exalted value via its exalted, divine
  and chaos books. That drift is the triangular edge.
- **Divine → exalted `d`:** from the direct `divine/exalted` book (`divinePrice`); chaos likewise
  (`chaosPrice`). Fallbacks: league `DivinePrice`, `DivinePrice / ChaosDivinePrice`.
- Cheap items quoted against an expensive currency (e.g. a 0.5 ex item on the divine book) are
  prone to absurd hourly averages from a handful of odd trades (Arcanist's Etcher: 0.5 ex on its
  exalted book, ≈151 ex via its divine book on 12 divines of volume). The strict Top-Flips filter
  (receive volume ≥ 500/h, margin ≤ 80 %, persistence) exists for exactly this.

### How `shared/poe2scout.mjs` maps it (snapshot schema v3)

| normalized field | source |
| --- | --- |
| `id` | item `ApiId` (stable key; used for persistence + carry-forward) |
| `icon` | `IconUrl` minus `https://web.poecdn.com/` (UI re-adds the host) |
| `ex` / `div` / `cha` | item's RelativePrice ratio in its item/exalted, item/divine, item/chaos book; `null` = no book |
| `vol` | `min(VolumeTraded)` of the item side across the books it has — **units/hour** on the thinnest book |
| `liq[cur]` | counter-currency (**receive**) side of the item/`cur` book: `{ s: StockValue, v: VolumeTraded }` |
| `spark` | `Currencies/ByCategory` `PriceLogs[].Price`, 7 daily points, chronological, nulls dropped |
| `seen` *(committed only)* | `[hits, readings, "buy>sell"]` from `data/edge-history.json` (see below) |
| top-level `divinePrice` / `chaosPrice` | direct `divine/exalted`, `chaos/exalted` book ratios |
| top-level `epoch` | `ExchangeSnapshot.Epoch` — the hour the reading describes; UI shows its age |
| top-level `rateHist` | `{ div:{ '6h','1d','7d' }, cha:{…} }` value-in-ex series (see ByCategory) |
| top-level `leagues` | `[{ name, short, current, hc }]` current + permanent leagues (UI dropdown) |
| top-level `warnings` | non-fatal problems (league fallback, missing history…) shown in the banner |

Base currencies (`exalted`, `divine`, `chaos`) are never emitted as items; item/item pairs are ignored.

### Edge persistence (`data/edge-history.json`)

`scripts/fetch-data.mjs` records each hourly reading's real two-way edges
(`{ epoch, e: { [id]: ["ex>div", margin] } }`, last ≤ 12 readings within 24 h, reset on league
change, same epoch replaces). Each item then gets `seen = [n, of, dir]`: the same-direction edge
appeared in `n` of the last `of` readings. Top Flips drop edges with `n/of < 0.5` once `of ≥ 3`, and
the smart score is scaled by `0.4 + 0.6·n/of`. The Worker can't compute it (no history); the page
carries `seen` forward from the committed snapshot of the same league.

## Currencies by category — `GET /poe2/Leagues/{League}/Currencies/ByCategory`

`?category=<cat>&page=1&perPage=200[&dataPoints=7|8][&frequencyHours=N][&referenceCurrency=<apiId>][&search=]`

```json
{ "CurrentPage": 1, "Pages": 1, "Total": 38, "Items": [
  { "ApiId": "divine", "ItemId": 291, "CurrencyItemId": 14, "Text": "Divine Orb", "CategoryApiId": "currency",
    "IconUrl": "…", "CurrentPrice": 415.73, "CurrentQuantity": 0,
    "PriceLogs": [{ "Price": null, "Time": "…", "Quantity": 0 }, { "Price": 390.2, "Time": "2026-12-04T00:00:00Z", "Quantity": 1116429 }] } ] }
```

- Normalized (one exalted price per item) → only implied ~0% margins; used for sparklines and the
  base-currency rate graphs.
- **`dataPoints` must be 7 or 8** (400 otherwise). `frequencyHours` sets the bucket size: 1 → 8
  hourly points, 4 → ~1 day, 24 → ~1 week. PriceLogs are newest-first and the newest bucket can be
  `null` (hour in progress). One `category=currency` call per window feeds `rateHist`.
- `referenceCurrency=divine` re-denominates `CurrentPrice` (normalized, still ~0% edge).

## Other endpoints

- `GET /poe2/Leagues/{League}/ExchangeSnapshot` — `{ Epoch, Volume, MarketCap, BaseCurrencyApiId, … }` (hourly).
- `GET /poe2/Leagues/{League}/SnapshotHistory?limit=N[&endEpoch=]` — `{ Data:[{Epoch, Volume, MarketCap}], Meta:{HasMore} }`, hourly, newest-first.
- `GET /poe2/Leagues/{League}/Currencies/Pairs/{oneItemId}/{twoItemId}/History?limit=N[&endEpoch=]` —
  **returns `History: []` for every pair tried on 2026-12-04** (ItemIds and CurrencyItemIds, both
  orders). Previously the source of `rateHist`; replaced by ByCategory PriceLogs. Re-check after
  the 1.0 launch — per-pair hourly history would allow back-filling persistence on day one.
- `GET /poe2/Leagues/{League}/Currencies/{apiId}` — one currency with `ItemMetadata` (stack size…).
- `GET /poe2/Leagues/{League}/ReferenceCurrencies` — exalted / chaos / divine with RelativePrice.
- `GET /poe2/Leagues/{League}/Items/{itemId}/DailyStatsHistory?dayCount=N` — daily OHLC.
- `GET /poe2/Leagues/{League}/Items/PriceHistory` — all non-currency items' history (1.8 MB).
- `GET /poe2/Leagues/{League}/Items`, `/Items/Categories`, `/Uniques/ByCategory`, `/Realms/{realm}/Filters`,
  `/health/live`, `/health/ready`.
