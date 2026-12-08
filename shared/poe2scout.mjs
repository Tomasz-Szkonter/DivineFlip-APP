// shared/poe2scout.mjs
//
// Single source of truth that turns the poe2scout API into DivineFlip's normalized
// snapshot. Imported by BOTH scripts/fetch-data.mjs (Node) and worker/worker.js
// (Cloudflare) so the data logic never diverges. Uses the global `fetch` available in
// Node 18+ and in Workers.
//
// See API_NOTES.md for the confirmed endpoint shapes. The key facts:
//  - `SnapshotPairs` exposes an INDEPENDENT order book per currency pair, so an item's
//    exalted-market, divine-market and chaos-market prices are observed separately. The drift
//    between them is the triangular arbitrage edge (Exalted <-> item <-> Divine <-> Chaos).
//  - Each SnapshotPairs reading is ONE HOUR's trading digest (the pairs' Volume sums exactly to
//    that hour's market Volume). So `VolumeTraded` is units traded in that hour — already a
//    per-hour rate, NOT a cumulative counter — and `RelativePrice` is the hour's average.
//
// Snapshot schema v3 (additive superset — older consumers keep working):
//   { schema, realm, league, leagues, divinePrice, chaosPrice, epoch, updated, source, warnings,
//     rateHist, items:[{ id, name, cat, icon, ex, div, cha, vol, liq:{ ex|div|cha:{s,v} }, spark }] }
//   - ex/div/cha : item price in exalted / divine / chaos (div/cha null when no book)
//   - vol        : units traded in the last hour on the THINNEST book this item has (item side)
//   - liq[cur]   : the RECEIVE-side (counter-currency) liquidity of that book — what you sell
//                  INTO. s = StockValue, v = VolumeTraded (per hour). The two-way guard.
//   - spark      : ~7 daily normalized exalted prices (chronological), only when withSpark
//   - rateHist   : { div:{ '6h':[...], '1d':[...], '7d':[...] }, cha:{...} } value-in-ex series
//                  per window (oldest -> newest), only when withSpark
//   - epoch      : ExchangeSnapshot.Epoch (unix s) — the hour the market data describes
//   - band       : (withGgg) per book [lowest, highest, units] price of the item in that currency
//                  during the hour, from GGG's own feed (shared/ggg.mjs) — worst-case margins
//   - ggg        : (withGgg) { hour, markets, mapped, items, rates:{ div, cha } } or null

import { fetchGggHour, gggBands, GGG_API } from './ggg.mjs';

export const DEFAULT_API_BASE = 'https://api.poe2scout.com';
export const DEFAULT_REALM = 'poe2';
export const SCHEMA_VERSION = 3;
const ICON_HOST = 'https://web.poecdn.com/';
const BASE_IDS = ['exalted', 'divine', 'chaos'];

const num = (v) => {
  const n = typeof v === 'number' ? v : parseFloat(v);
  return Number.isFinite(n) ? n : null;
};

// Keep ~6 significant figures: handles both 700000 (Mirror) and 0.0028 (a shard)
// cleanly while stripping floating-point noise.
const round = (n) => (n == null || !Number.isFinite(n) ? null : Number(n.toPrecision(6)));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * GET + parse JSON with a timeout, retry-with-backoff on transient failures (network, timeout,
 * 429, 5xx) and a loud, non-retried error when the server answers with a web page instead of
 * JSON — which is exactly how the Sep-2026 poe2scout move (poe2scout.com/api -> api.poe2scout.com)
 * broke the pipeline silently for three months.
 */
export async function getJSON(url, { timeoutMs = 20000, retries = 2 } = {}) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    let permanent = false;
    try {
      const res = await fetch(url, { headers: { accept: 'application/json' }, signal: ctrl.signal });
      const type = res.headers.get('content-type') || '';
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        permanent = !(res.status === 429 || res.status >= 500);
        throw new Error(`HTTP ${res.status} for ${url}${body ? ` — ${body.slice(0, 160)}` : ''}`);
      }
      if (!type.includes('json')) {
        permanent = true;
        throw new Error(
          `Expected JSON but got "${type || 'unknown'}" from ${url} — has the poe2scout API base ` +
            'URL moved? Check https://poe2scout.com for the API link and set POE2SCOUT_API.',
        );
      }
      return await res.json();
    } catch (e) {
      lastErr = e && e.name === 'AbortError' ? new Error(`Timeout after ${timeoutMs} ms for ${url}`) : e;
      if (permanent || attempt === retries) break;
      await sleep(600 * 2 ** attempt + Math.floor(Math.random() * 250));
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastErr;
}

// ---------------------------------------------------------------------------------------------
// League selection
// ---------------------------------------------------------------------------------------------

/** Tag a poe2scout league row: hardcore? permanent (Standard / Hardcore)? */
export function classifyLeague(l) {
  const name = String((l && l.Value) || '');
  const short = String((l && l.ShortName) || '');
  const permanent = /^(standard|hardcore)$/i.test(name.trim());
  const hc = /^hc\b/i.test(name) || /hardcore/i.test(name) || /hc$/i.test(short);
  return { name, short, current: !!(l && l.IsCurrent), hc, permanent };
}

/**
 * Pick the league to scan from probe results `[{ league, epoch, volume }]`. poe2scout can flag
 * SEVERAL leagues `IsCurrent` at once (an event or an old league running alongside the new one),
 * so "first IsCurrent" is not reliable. Rule: among leagues whose market snapshot is fresh
 * (within 3 h of the newest one), take the one with the most traded volume — the economy people
 * are actually playing. Falls back to the first probe when nothing has data.
 */
export function chooseLeague(probes) {
  if (!probes.length) return null;
  const epochs = probes.map((p) => p.epoch).filter((e) => e != null);
  if (!epochs.length) return probes[0];
  const newest = Math.max(...epochs);
  const fresh = probes.filter((p) => p.epoch != null && newest - p.epoch <= 3 * 3600);
  return fresh.reduce((best, p) => ((p.volume ?? -1) > (best.volume ?? -1) ? p : best), fresh[0]);
}

async function resolveLeague(base, realm, leagues, { league, hardcore = false, warnings, http }) {
  if (league) {
    const want = league.trim().toLowerCase();
    const hit = leagues.find(
      (l) => String(l.Value).toLowerCase() === want || String(l.ShortName || '').toLowerCase() === want,
    );
    if (hit) return { pick: hit, snap: null };
    warnings.push(`League "${league}" not found on poe2scout — auto-selected the active league instead.`);
  }
  let cands = leagues.filter((l) => {
    const c = classifyLeague(l);
    return c.current && !c.permanent && c.hc === !!hardcore;
  });
  if (!cands.length) cands = leagues.filter((l) => l.IsCurrent);
  if (!cands.length) cands = leagues.slice(0, 1);
  // The permanent league of the same mode (Standard / Hardcore) is probed too: when a league
  // ends, its characters — and the economy — move there.
  const perm = leagues.find((l) => {
    const c = classifyLeague(l);
    return c.permanent && c.hc === !!hardcore;
  });

  const probe = async (l) => {
    try {
      const s = await getJSON(
        `${base}/${realm}/Leagues/${encodeURIComponent(l.Value)}/ExchangeSnapshot`,
        { ...http, retries: 0 },
      );
      const e = Array.isArray(s) ? s[0] : s;
      return { league: l, epoch: num(e && e.Epoch), volume: num(e && e.Volume) };
    } catch {
      return { league: l, epoch: null, volume: null };
    }
  };
  const [probes, permProbe] = await Promise.all([
    Promise.all(cands.map(probe)),
    perm && !cands.includes(perm) ? probe(perm) : Promise.resolve(null),
  ]);

  // A league is LIVE when it has traded recently: a reading with volume within LIVE_S of the
  // newest reading anywhere. poe2scout keeps flagging ended leagues "current" (the Early Access
  // leagues closed on 2026-12-07, four days before 1.0, and stayed IsCurrent) — so if no current
  // league is live but the permanent one is, scan that until a new league starts trading.
  const all = [...probes, permProbe].filter(Boolean);
  const epochs = all.map((p) => p.epoch).filter((e) => e != null);
  const newest = epochs.length ? Math.max(...epochs) : null;
  const live = (p) => p.epoch != null && newest - p.epoch <= LIVE_S && (p.volume ?? 0) > 0;
  if (permProbe && live(permProbe) && !probes.some(live)) {
    const last = Math.max(...probes.map((p) => p.epoch ?? 0));
    const ago = last ? `${Math.round((newest - last) / 3600)} h` : 'a long time';
    warnings.push(
      `No current league has traded for ${ago} (${cands.map((l) => l.Value).join(', ')} — ended?). ` +
        `Showing ${perm.Value} until a new league starts trading.`,
    );
    return { pick: perm, snap: { epoch: permProbe.epoch, volume: permProbe.volume } };
  }
  const best = chooseLeague(probes);
  return { pick: best.league, snap: best.epoch != null ? { epoch: best.epoch, volume: best.volume } : null };
}

/** How far behind the newest reading a league may be and still count as trading. */
const LIVE_S = 3 * 3600;

/**
 * Which hour do these pairs describe? poe2scout swaps in a new hour some time after it ends, so an
 * epoch read before / alongside the pairs can be an hour off (2026-12-04: 15:00 pairs were labelled
 * 14:00, which also broke the GGG match). The pairs' `Volume`s sum EXACTLY to their hour's market
 * Volume, so match the sum against the league probe, else against the recent hourly history
 * (fetched AFTER the pairs, so it already lists their hour).
 */
async function pairsHour({ base, realm, L, pairs, probed, http, warnings }) {
  const total = pairs.reduce((a, p) => a + (num(p && p.Volume) ?? 0), 0);
  const same = (v) => v != null && total > 0 && Math.abs(v - total) <= total * 1e-6;
  if (probed && same(probed.volume)) return probed.epoch;
  const hist = await getJSON(`${base}/${realm}/Leagues/${L}/SnapshotHistory?limit=4`, http).catch(() => null);
  const rows = Array.isArray(hist && hist.Data) ? hist.Data : [];
  const hit = rows.find((r) => same(num(r.Volume)));
  if (hit) return num(hit.Epoch);
  if (total > 0) warnings.push("Couldn't confirm which hour poe2scout's data describes — the market-data age may be an hour off.");
  return probed ? probed.epoch : rows.length ? num(rows[0].Epoch) : null;
}

// ---------------------------------------------------------------------------------------------
// Book helpers
// ---------------------------------------------------------------------------------------------

// The in-book price is the hour's volume-weighted average: counter units traded / target units
// traded. That is exactly GGG's own hourly digest (poe2scout relays it; every book matched on
// 2026-12-04). Do NOT divide the two RelativePrices: each side's RelativePrice is "counter units
// received per unit × the counter's OVERALL value in ex", so their ratio squares any cross-book
// gap (a real +10 % edge read as +21 %, a real +50 % as +125 %).
// Returns the rate (target priced in the counter currency), the target's traded volume, and
// the COUNTER side's liquidity (`recv`) — the side you'd sell INTO (StockValue + VolumeTraded).
function pairRate(pair, targetApiId) {
  const oneIsTarget = pair.CurrencyOne.ApiId === targetApiId;
  const tData = oneIsTarget ? pair.CurrencyOneData : pair.CurrencyTwoData;
  const cData = oneIsTarget ? pair.CurrencyTwoData : pair.CurrencyOneData;
  if (!tData || !cData) return null;
  const tVol = num(tData.VolumeTraded) ?? 0;
  const cVol = num(cData.VolumeTraded) ?? 0;
  if (!(tVol > 0 && cVol > 0)) return null; // no trade this hour -> no price
  return {
    rate: cVol / tVol,
    vol: tVol,
    recv: {
      // num("0E-8") -> 0, so a one-sided (zero-stock) book is captured correctly.
      stock: num(cData.StockValue) ?? 0,
      vol: num(cData.VolumeTraded) ?? 0,
    },
  };
}

// Shorten a poecdn icon URL to its path (the UI re-adds the host). Keeps the snapshot lean.
function iconPath(url) {
  if (!url || typeof url !== 'string') return undefined;
  return url.startsWith(ICON_HOST) ? url.slice(ICON_HOST.length) : url;
}

// Run async `fn` over `list` with at most `limit` in flight (keeps the Worker under its
// subrequest/concurrency limits and is polite to poe2scout).
async function mapLimit(list, limit, fn) {
  const out = new Array(list.length);
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, list.length) }, async () => {
    while (i < list.length) {
      const idx = i++;
      out[idx] = await fn(list[idx], idx);
    }
  });
  await Promise.all(workers);
  return out;
}

// PriceLogs come newest-first and the newest bucket can be `null` (the hour still in progress):
// reverse to chronological and keep finite prices only.
const logSeries = (logs) =>
  (Array.isArray(logs) ? logs : [])
    .map((p) => round(num(p && p.Price)))
    .filter((p) => p != null && p > 0)
    .reverse();

// Best-effort per-item 7-day sparkline from each category's normalized PriceLogs. Never throws:
// a failed category is skipped (and noted) so the snapshot still ships.
async function fetchSparks(base, realm, leagueName, cats, { http, warnings }) {
  const map = new Map();
  await mapLimit(cats, 4, async (cat) => {
    try {
      let page = 1;
      let pages = 1;
      do {
        const url =
          `${base}/${realm}/Leagues/${encodeURIComponent(leagueName)}/Currencies/ByCategory` +
          `?category=${encodeURIComponent(cat)}&page=${page}&perPage=200`;
        const data = await getJSON(url, http);
        pages = num(data.Pages) ?? 1;
        for (const it of data.Items || []) {
          if (!it || !it.ApiId) continue;
          const series = logSeries(it.PriceLogs);
          if (series.length) map.set(it.ApiId, series);
        }
        page += 1;
      } while (page <= pages && page <= 10);
    } catch {
      warnings.push(`Sparklines unavailable for category "${cat}".`);
    }
  });
  return map;
}

// Base-currency (Divine, Chaos) value-in-exalted history for the 6h / 1d / 7d rate graphs.
// poe2scout's per-pair History endpoint returns empty arrays since the 2026 API rewrite, but the
// `currency` category's PriceLogs accept a resolution (frequencyHours) with 7–8 data points, so
// one call per window gives a clean series. Never throws.
const RATE_WINDOWS = [
  ['6h', 1], // 8 hourly points  (newest = hour in progress, usually null)
  ['1d', 4], // 8 x 4h points    ≈ 24-28 h
  ['7d', 24], // 8 daily points
];
async function fetchRateHist(base, realm, leagueName, { http, warnings }) {
  const out = { div: {}, cha: {} };
  await Promise.all(
    RATE_WINDOWS.map(async ([label, hours]) => {
      try {
        const url =
          `${base}/${realm}/Leagues/${encodeURIComponent(leagueName)}/Currencies/ByCategory` +
          `?category=currency&perPage=200&dataPoints=8&frequencyHours=${hours}`;
        const data = await getJSON(url, http);
        for (const it of data.Items || []) {
          const key = it.ApiId === 'divine' ? 'div' : it.ApiId === 'chaos' ? 'cha' : null;
          if (!key) continue;
          const s = logSeries(it.PriceLogs);
          if (s.length > 1) out[key][label] = s;
        }
      } catch {
        warnings.push(`Rate history (${label}) unavailable.`);
      }
    }),
  );
  for (const k of Object.keys(out)) if (!Object.keys(out[k]).length) delete out[k];
  return Object.keys(out).length ? out : null;
}

// ---------------------------------------------------------------------------------------------
// Main entry
// ---------------------------------------------------------------------------------------------

/**
 * Fetch and normalize a market snapshot.
 *
 * @param {object}   [opts]
 * @param {string}   [opts.apiBase]    poe2scout API base, default https://api.poe2scout.com
 * @param {string}   [opts.realm]      realm id, default "poe2"
 * @param {string}   [opts.league]     league Value or ShortName; default = the active league
 * @param {boolean}  [opts.hardcore]   auto-select the hardcore league instead of softcore
 * @param {string[]} [opts.categories] optional CategoryApiId allowlist (lowercase)
 * @param {string}   [opts.source]     stamped onto the result ("github-action" | "worker" | ...)
 * @param {boolean}  [opts.withSpark]  also fetch PriceLogs for sparklines + base-currency rate history
 * @param {number}   [opts.retries]    retries per request on transient failures (default 2)
 * @param {number}   [opts.minItems]   throw if fewer tradeable items than this (default 1) so an
 *                                     empty/half-populated league never overwrites good data
 * @param {boolean}  [opts.withGgg]    also fetch GGG's digest of the same hour for per-book price
 *                                     ranges (~1.5 MB; pipeline only — too heavy for the Worker)
 * @param {string}   [opts.gggApi]     GGG Currency Exchange API base (default GGG_API)
 */
export async function fetchSnapshot({
  apiBase = DEFAULT_API_BASE,
  realm = DEFAULT_REALM,
  league,
  hardcore = false,
  categories,
  source = 'unknown',
  withSpark = false,
  retries = 2,
  minItems = 1,
  withGgg = false,
  gggApi = GGG_API,
} = {}) {
  const base = apiBase.replace(/\/+$/, '');
  const http = { retries };
  const warnings = [];

  // 1. Leagues -> pick the requested or the active league and its headline rates.
  const leagues = await getJSON(`${base}/${realm}/Leagues`, http);
  if (!Array.isArray(leagues) || !leagues.length) throw new Error('No leagues returned from poe2scout');
  const { pick, snap: probedSnap } = await resolveLeague(base, realm, leagues, {
    league,
    hardcore,
    warnings,
    http,
  });
  const leagueName = pick.Value;
  const L = encodeURIComponent(leagueName);
  const headlineDivine = num(pick.DivinePrice);
  const chaosPerDiv = num(pick.ChaosDivinePrice); // chaos per divine

  // 2. Per-pair independent order books (one call, no pagination), then the hour they describe.
  const pairs = await getJSON(`${base}/${realm}/Leagues/${L}/SnapshotPairs`, http);
  if (!Array.isArray(pairs)) throw new Error('SnapshotPairs did not return an array');
  const epoch = await pairsHour({ base, realm, L, pairs, probed: probedSnap, http, warnings });

  // 3. Cross rates from the direct books = the rate you'd actually transact the final
  //    convert-back leg at. Fall back to the league headline / ChaosDivinePrice.
  let bookDivine = null;
  let bookChaos = null;
  for (const p of pairs) {
    if (!p || !p.CurrencyOne || !p.CurrencyTwo) continue;
    const ids = [p.CurrencyOne.ApiId, p.CurrencyTwo.ApiId];
    if (bookDivine == null && ids.includes('divine') && ids.includes('exalted')) {
      const r = pairRate(p, 'divine'); // divine priced in exalted
      if (r) bookDivine = r.rate;
    }
    if (bookChaos == null && ids.includes('chaos') && ids.includes('exalted')) {
      const r = pairRate(p, 'chaos'); // chaos priced in exalted
      if (r) bookChaos = r.rate;
    }
    if (bookDivine != null && bookChaos != null) break;
  }
  const divinePrice = bookDivine ?? headlineDivine;
  const chaosPrice = bookChaos ?? (divinePrice && chaosPerDiv ? divinePrice / chaosPerDiv : null);
  if (bookDivine == null) warnings.push('No divine/exalted book this hour — using the league headline Divine price.');

  // 4. Walk pairs; collect each item's exalted / divine / chaos book price, its volume, and
  //    each book's RECEIVE-side liquidity (the counter-currency side you sell into).
  const catFilter = categories && categories.length ? new Set(categories) : null;
  const acc = new Map(); // apiId -> accumulator
  const note = (cur) => {
    let e = acc.get(cur.ApiId);
    if (!e) {
      e = {
        name: cur.Text || cur.ApiId,
        cat: (cur.CategoryApiId || '').toLowerCase(),
        icon: iconPath(cur.IconUrl),
        books: {}, // ex|div|cha -> { price, vol, recv }
      };
      acc.set(cur.ApiId, e);
    }
    return e;
  };
  const KEY = { exalted: 'ex', divine: 'div', chaos: 'cha' };
  for (const p of pairs) {
    if (!p || !p.CurrencyOne || !p.CurrencyTwo) continue;
    const a = p.CurrencyOne.ApiId;
    const b = p.CurrencyTwo.ApiId;
    // Exactly one side must be a base currency and the other a tradeable item.
    for (const [baseId, target] of [
      [a, p.CurrencyTwo],
      [b, p.CurrencyOne],
    ]) {
      if (!KEY[baseId] || BASE_IDS.includes(target.ApiId)) continue;
      const r = pairRate(p, target.ApiId); // item priced in that base currency
      if (!r) continue;
      note(target).books[KEY[baseId]] = { price: r.rate, vol: r.vol, recv: r.recv };
    }
  }

  // 5. Emit normalized items. `ex` is required (the exalted anchor leg); `div`/`cha` are the
  //    independent divine/chaos quotes when the item has that book, else null. `vol` is the
  //    thinner book (units / hour) among the books the item actually has.
  const items = [];
  for (const [apiId, e] of acc) {
    const ex = e.books.ex;
    if (!ex || !(ex.price > 0)) continue;
    if (catFilter && !catFilter.has(e.cat)) continue;
    const liq = {};
    const vols = [];
    const price = { ex: null, div: null, cha: null };
    for (const k of ['ex', 'div', 'cha']) {
      const bk = e.books[k];
      if (!bk || !(bk.price > 0)) continue;
      price[k] = round(bk.price);
      vols.push(bk.vol);
      liq[k] = { s: round(bk.recv.stock), v: Math.round(bk.recv.vol) };
    }
    const item = {
      id: apiId,
      name: e.name,
      cat: e.cat || 'currency',
      ex: price.ex,
      div: price.div,
      cha: price.cha,
      vol: Math.round(Math.min(...vols)),
      liq,
    };
    if (e.icon) item.icon = e.icon;
    items.push(item);
  }
  if (items.length < minItems) {
    throw new Error(
      `Only ${items.length} tradeable items for league "${leagueName}" (need >= ${minItems}) — ` +
        'poe2scout may not have collected data for it yet. Keeping the previous snapshot.',
    );
  }

  // 6. GGG's digest of the same hour -> per-book price ranges (best-effort, runs alongside 7).
  const gggP = withGgg && epoch
    ? gggEnrich({ epoch, realm, league: leagueName, pairs, items, warnings, api: gggApi, retries })
    : Promise.resolve(null);

  // 7. Sparklines + base-currency rate history (best-effort, in parallel).
  let rateHist = null;
  if (withSpark) {
    const cats = [...new Set(items.map((it) => it.cat).filter(Boolean))];
    const [sparks, rh] = await Promise.all([
      fetchSparks(base, realm, leagueName, cats, { http, warnings }),
      fetchRateHist(base, realm, leagueName, { http, warnings }),
    ]);
    for (const item of items) {
      const s = sparks.get(item.id);
      if (s && s.length > 1) item.spark = s;
    }
    rateHist = rh;
  }

  const ggg = await gggP;

  // Order by liquidity (vol * ex) so the file is sensibly sorted; the UI re-ranks.
  items.sort((a, b) => b.vol * b.ex - a.vol * a.ex);

  return {
    schema: SCHEMA_VERSION,
    realm,
    league: leagueName,
    leagues: leagues
      .map(classifyLeague)
      .filter((c) => c.current || c.permanent)
      .map(({ name, short, current, hc }) => ({ name, short, current, hc })),
    divinePrice: round(divinePrice),
    chaosPrice: round(chaosPrice),
    epoch,
    rateHist,
    ...(withGgg ? { ggg } : {}),
    updated: new Date().toISOString(),
    source,
    warnings,
    items,
  };
}

// Attach GGG's hourly price range (`band`) to every item we can match, for the SAME hour as the
// poe2scout reading (poe2scout relays GGG's digests, so the hour always lines up). Never throws:
// a GGG problem costs the ranges for one run, not the snapshot.
async function gggEnrich({ epoch, realm, league, pairs, items, warnings, api, retries }) {
  const hh = new Date(epoch * 1000).toISOString().slice(11, 16);
  try {
    const g = await fetchGggHour(epoch, { realm, api, retries: Math.min(retries, 1) });
    if (!g.markets) {
      warnings.push(`GGG hasn't published the ${hh} UTC hour yet — no price ranges this run.`);
      return null;
    }
    const markets = g.markets.filter((m) => m && m.league === league);
    if (!markets.length) {
      warnings.push(`GGG's ${hh} UTC digest has no "${league}" markets — no price ranges this run.`);
      return null;
    }
    const { bands, rates, mapped, checked, verified } = gggBands({ pairs, markets });
    // Books are verified one by one (GGG units == poe2scout units). If most don't agree, the two
    // sources describe different hours: attach nothing rather than a few coincidental matches.
    if (checked && verified / checked < 0.5) {
      warnings.push(`GGG's ${hh} UTC digest doesn't match poe2scout's numbers (${verified}/${checked} books) — no price ranges this run.`);
      return { hour: epoch, markets: markets.length, mapped: 0, items: 0, checked, verified, rates: null };
    }
    let withBand = 0;
    for (const it of items) {
      const b = bands.get(it.id);
      if (b) {
        it.band = b;
        withBand++;
      }
    }
    return { hour: epoch, markets: markets.length, mapped, items: withBand, checked, verified, rates };
  } catch (e) {
    warnings.push(`GGG Currency Exchange feed unavailable (${e.message}) — no price ranges this run.`);
    return null;
  }
}
