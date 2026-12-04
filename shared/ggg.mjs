// shared/ggg.mjs
//
// GGG's official Currency Exchange history (public, no auth since Jul 2026):
//   GET https://web.poecdn.com/api/currency-exchange/<realm>/<hour>
//   https://www.pathofexile.com/developer/docs/reference#currency-exchange
//
// One response = one hour's digest of every market (pair of currencies), keyed by base-item
// METADATA ids ("Metadata/Items/Currency/CurrencyModValues" = Divine Orb), per side:
//   volume_traded   units of that side traded in the hour
//   lowest/highest_stock
//   lowest/highest_ratio   two amounts { A: a, B: b } = an exchange rate of a A : b B. "lowest" /
//                          "highest" are the min / max of (market_pair[0] per market_pair[1])
//                          seen in the hour; the hour's average (volume ratio) always lies
//                          inside them (verified on all 809 traded markets, 2026-12-04).
//
// poe2scout relays these same digests (every SnapshotPairs volume matched GGG's to the unit), so
// GGG adds what poe2scout drops: the hour's price RANGE per book. DivineFlip uses it for a
// worst-case margin. Behaviour verified 2026-12-04:
//   - an hour is published shortly after it ends; the current/future hour answers 404 with
//     { next_change_id: <first unpublished hour>, markets: [] } and a 1-year Cache-Control —
//     never cache that response;
//   - no CORS headers (browsers can't call it directly) — pipeline / Worker only;
//   - ~1.5 MB JSON per hour (~90 KB gzipped), all leagues of the realm in one document.

export const GGG_API = 'https://web.poecdn.com/api/currency-exchange';
export const HOUR = 3600;
/** GGG metadata ids of the three base currencies, keyed like the snapshot's books. */
export const GGG_BASE_IDS = {
  ex: 'Metadata/Items/Currency/CurrencyAddModToRare',
  div: 'Metadata/Items/Currency/CurrencyModValues',
  cha: 'Metadata/Items/Currency/CurrencyRerollRare',
};
const SCOUT_BASE = { exalted: 'ex', divine: 'div', chaos: 'cha' }; // poe2scout ApiId -> book key

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const n = (v) => {
  const x = typeof v === 'number' ? v : parseFloat(v);
  return Number.isFinite(x) ? x : 0;
};
const round = (x) => Number(x.toPrecision(6));

/**
 * Fetch one hourly digest. Resolves { hour, next, markets } — `markets` is null when GGG has
 * not published that hour yet (HTTP 404), and `next` is then the first unpublished hour.
 * Retries network errors / 429 / 5xx.
 */
export async function fetchGggHour(hour, { realm = 'poe2', api = GGG_API, timeoutMs = 30000, retries = 1 } = {}) {
  const url = `${api}/${realm}/${hour}`;
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    let permanent = false;
    try {
      // no-store: the "not published yet" 404 carries a 1-year max-age.
      const res = await fetch(url, { headers: { accept: 'application/json' }, signal: ctrl.signal, cache: 'no-store' });
      if (res.status === 404) {
        const body = await res.json().catch(() => null);
        return { hour, next: n(body && body.next_change_id) || null, markets: null };
      }
      if (!res.ok) {
        permanent = !(res.status === 429 || res.status >= 500);
        throw new Error(`HTTP ${res.status} for ${url}`);
      }
      const body = await res.json();
      if (!body || !Array.isArray(body.markets)) {
        permanent = true;
        throw new Error(`Unexpected GGG response shape from ${url}`);
      }
      return { hour, next: n(body.next_change_id) || null, markets: body.markets };
    } catch (e) {
      lastErr = e && e.name === 'AbortError' ? new Error(`Timeout after ${timeoutMs} ms for ${url}`) : e;
      if (permanent || attempt === retries) break;
      await sleep(800 * (attempt + 1));
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastErr;
}

/** The newest published hour (unix s), found with a single request for the current hour. */
export async function latestGggHour({ now = Date.now(), ...opts } = {}) {
  const current = Math.floor(now / 1000 / HOUR) * HOUR;
  const r = await fetchGggHour(current, opts);
  if (r.markets) return current;
  if (!r.next) throw new Error('GGG did not report its next unpublished hour');
  return r.next - HOUR;
}

/**
 * An item's price range on one market, in COUNTER units per item:
 * [lowest, highest, item units traded], or null when the hour had no trade.
 */
export function priceRange(market, item, counter) {
  const rate = (r) => (r && n(r[item]) > 0 && n(r[counter]) > 0 ? n(r[counter]) / n(r[item]) : null);
  const a = rate(market.lowest_ratio);
  const b = rate(market.highest_ratio);
  const units = n(market.volume_traded && market.volume_traded[item]);
  if (a == null || b == null || !(units > 0)) return null;
  return [round(Math.min(a, b)), round(Math.max(a, b)), units];
}

/**
 * Map poe2scout ApiIds to GGG metadata ids for the SAME hour. GGG publishes no names, and icon
 * art paths don't match metadata ids (Greater/Perfect orbs share art), so we join on the
 * market itself: for every item|base book, the GGG market with the same base currency, the same
 * units traded on both sides and the same highest stock on both sides. Candidates are
 * intersected across the item's books, then ids already claimed by another item are removed.
 * (2026-12-04: 491 of 507 items unique, 0 conflicts; the rest had no trades that hour.)
 *
 * @param {Array} pairs   poe2scout SnapshotPairs (raw)
 * @param {Array} markets GGG markets of ONE league for the same hour
 * @returns {Map<string,string>} ApiId -> metadata id (unique matches only)
 */
export function matchScoutToGgg(pairs, markets) {
  // Index GGG markets that involve a base currency by "baseKey|itemUnits|baseUnits|itemHi|baseHi".
  const index = new Map();
  for (const m of markets) {
    if (!m || !Array.isArray(m.market_pair) || m.market_pair.length !== 2) continue;
    for (const [k, baseId] of Object.entries(GGG_BASE_IDS)) {
      if (!m.market_pair.includes(baseId)) continue;
      const it = m.market_pair[0] === baseId ? m.market_pair[1] : m.market_pair[0];
      if (Object.values(GGG_BASE_IDS).includes(it)) continue;
      const key = [k, n(m.volume_traded?.[it]), n(m.volume_traded?.[baseId]), n(m.highest_stock?.[it]), n(m.highest_stock?.[baseId])].join('|');
      const list = index.get(key);
      if (list) list.push(it);
      else index.set(key, [it]);
    }
  }
  const cand = new Map(); // ApiId -> candidate metadata ids
  for (const p of pairs) {
    if (!p || !p.CurrencyOne || !p.CurrencyTwo) continue;
    const sides = [
      [p.CurrencyOne, p.CurrencyOneData],
      [p.CurrencyTwo, p.CurrencyTwoData],
    ];
    const bi = sides.findIndex(([c]) => SCOUT_BASE[c.ApiId]);
    if (bi < 0 || SCOUT_BASE[sides[1 - bi][0].ApiId]) continue; // need exactly one base side
    const [bc, bd] = sides[bi];
    const [ic, id] = sides[1 - bi];
    if (!bd || !id) continue;
    const key = [SCOUT_BASE[bc.ApiId], n(id.VolumeTraded), n(bd.VolumeTraded), n(id.HighestStock), n(bd.HighestStock)].join('|');
    const hits = index.get(key) || [];
    const prev = cand.get(ic.ApiId);
    cand.set(ic.ApiId, prev ? prev.filter((x) => hits.includes(x)) : [...hits]);
  }
  // Resolve in rounds: an item with exactly one unclaimed candidate gets it — unless another
  // item also lands on that id this round (a contested id is given to nobody). Claimed ids are
  // then removed from the ambiguous items and we go again.
  const out = new Map();
  for (;;) {
    const claimed = new Set(out.values());
    const fresh = new Map(); // metadata id -> ApiIds that now point only at it
    for (const [api, c] of cand) {
      if (out.has(api)) continue;
      const left = c.filter((x) => !claimed.has(x));
      if (left.length === 1) fresh.set(left[0], (fresh.get(left[0]) || []).concat(api));
    }
    let added = 0;
    for (const [meta, apis] of fresh) {
      if (apis.length === 1) {
        out.set(apis[0], meta);
        added++;
      }
    }
    if (!added) break;
  }
  return out;
}

/**
 * Per-item hourly price ranges from GGG for one league + hour.
 * @returns {{ bands: Map<string,object>, rates: {div:?Array, cha:?Array}, mapped: number }}
 *   bands: ApiId -> { ex|div|cha: [lowest, highest, units] } (price of the item in that currency)
 *   rates: the divine / chaos price range in exalted
 */
export function gggBands({ pairs, markets }) {
  const ids = matchScoutToGgg(pairs, markets);
  const byPair = new Map();
  for (const m of markets) if (m && Array.isArray(m.market_pair)) byPair.set([...m.market_pair].sort().join('|'), m);
  const market = (a, b) => byPair.get([a, b].sort().join('|'));
  const bands = new Map();
  for (const [api, meta] of ids) {
    const band = {};
    for (const [k, baseId] of Object.entries(GGG_BASE_IDS)) {
      const m = market(meta, baseId);
      const r = m && priceRange(m, meta, baseId);
      if (r) band[k] = r;
    }
    if (Object.keys(band).length) bands.set(api, band);
  }
  const rate = (cur) => {
    const m = market(GGG_BASE_IDS[cur], GGG_BASE_IDS.ex);
    return (m && priceRange(m, GGG_BASE_IDS[cur], GGG_BASE_IDS.ex)) || null;
  };
  return { bands, rates: { div: rate('div'), cha: rate('cha') }, mapped: ids.size };
}
