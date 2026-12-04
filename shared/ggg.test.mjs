import { describe, it, expect, vi, afterEach } from 'vitest';
import { priceRange, matchScoutToGgg, gggBands, fetchGggHour, latestGggHour, GGG_BASE_IDS } from './ggg.mjs';

const EX = GGG_BASE_IDS.ex;
const DIV = GGG_BASE_IDS.div;
const M = (s) => `Metadata/Items/Currency/${s}`;
const SCOUT_ID = { [EX]: 'exalted', [DIV]: 'divine', [GGG_BASE_IDS.cha]: 'chaos' };

// One book described once, rendered both as GGG's market and as poe2scout's raw pair.
// lo / hi = [item amount, base amount] of the hour's two extreme exchange ratios.
const spec = (meta, api, base, units, baseUnits, lo, hi, { stock = 7, baseStock = 900, flip = false } = {}) =>
  ({ meta, api, base, units, baseUnits, lo, hi, stock, baseStock, flip });
const gggMarket = (s, league = 'L') => {
  const pair = s.flip ? [s.base, s.meta] : [s.meta, s.base];
  const two = (a, b) => ({ [s.meta]: a, [s.base]: b });
  return {
    league, market_id: pair.join('|'), market_pair: pair,
    volume_traded: two(s.units, s.baseUnits),
    lowest_stock: two(1, 1), highest_stock: two(s.stock, s.baseStock),
    lowest_ratio: two(...s.lo), highest_ratio: two(...s.hi),
  };
};
// poe2scout reports GGG's id as `BaseItemTypeId`; withMeta: false simulates it missing.
const scoutPair = (s, { withMeta = true } = {}) => {
  const item = [{ ApiId: s.api, ...(withMeta ? { BaseItemTypeId: s.meta } : {}) }, { VolumeTraded: s.units, HighestStock: s.stock }];
  const base = [{ ApiId: SCOUT_ID[s.base], BaseItemTypeId: s.base }, { VolumeTraded: s.baseUnits, HighestStock: s.baseStock }];
  const [a, b] = s.flip ? [base, item] : [item, base];
  return { CurrencyOne: a[0], CurrencyOneData: a[1], CurrencyTwo: b[0], CurrencyTwoData: b[1] };
};

// Omen: ex book 50 units for 50 000 ex (range 900–1100 ex), div book 20 units for 55 div (2.5–3 div).
const OMEN_EX = spec(M('OmenX'), 'omen', EX, 50, 50000, [1, 1100], [1, 900], { flip: true });
const OMEN_DIV = spec(M('OmenX'), 'omen', DIV, 20, 55, [2, 5], [1, 3]);
const DIV_EX = spec(DIV, 'divine', EX, 100, 40000, [1, 420], [1, 380], { stock: 50, baseStock: 99 });

describe('priceRange', () => {
  it('prices the item in the counter currency whichever way the pair is listed', () => {
    expect(priceRange(gggMarket(OMEN_EX), M('OmenX'), EX)).toEqual([900, 1100, 50]);
    expect(priceRange(gggMarket({ ...OMEN_EX, flip: false }), M('OmenX'), EX)).toEqual([900, 1100, 50]);
    expect(priceRange(gggMarket(OMEN_DIV), M('OmenX'), DIV)).toEqual([2.5, 3, 20]);
  });

  it('has no range for an hour without trades', () => {
    expect(priceRange(gggMarket({ ...OMEN_EX, units: 0, lo: [0, 0], hi: [0, 0] }), M('OmenX'), EX)).toBeNull();
  });
});

describe('matchScoutToGgg', () => {
  it('matches an item on units + highest stock, across its books', () => {
    const books = [OMEN_EX, OMEN_DIV];
    const ids = matchScoutToGgg(books.map(scoutPair), books.map((b) => gggMarket(b)));
    expect([...ids]).toEqual([['omen', M('OmenX')]]);
  });

  it('gives an id that two items land on to neither', () => {
    const a = spec(M('Twin'), 'a', EX, 3, 30, [1, 10], [1, 10]);
    const b = { ...a, api: 'b' };
    expect(matchScoutToGgg([scoutPair(a), scoutPair(b)], [gggMarket(a)]).size).toBe(0);
  });

  it('resolves an ambiguous item once its look-alike is claimed elsewhere', () => {
    // GGG has two identical-looking ex books (P, Q); item "p" also has a div book only P has.
    const p = spec(M('P'), 'p', EX, 4, 40, [1, 10], [1, 10]);
    const q = spec(M('Q'), 'q', EX, 4, 40, [1, 10], [1, 10]);
    const pDiv = spec(M('P'), 'p', DIV, 4, 1, [4, 1], [4, 1]);
    const ids = matchScoutToGgg([p, q, pDiv].map(scoutPair), [p, q, pDiv].map((s) => gggMarket(s)));
    expect(ids.get('p')).toBe(M('P'));
    expect(ids.get('q')).toBe(M('Q'));
  });
});

describe('gggBands', () => {
  const books = [OMEN_EX, OMEN_DIV, DIV_EX];

  it('returns per-book ranges for items (by BaseItemTypeId) and the base rates', () => {
    const g = gggBands({ pairs: books.map((b) => scoutPair(b)), markets: books.map((b) => gggMarket(b)) });
    expect(g.bands.get('omen')).toEqual({ ex: [900, 1100, 50], div: [2.5, 3, 20] });
    expect(g.rates.div).toEqual([380, 420, 100]);
    expect(g.rates.cha).toBeNull();
    expect(g).toMatchObject({ mapped: 1, checked: 2, verified: 2 });
  });

  it('falls back to matching on units + stock when BaseItemTypeId is missing', () => {
    const g = gggBands({ pairs: books.map((b) => scoutPair(b, { withMeta: false })), markets: books.map((b) => gggMarket(b)) });
    expect(g.bands.get('omen')).toEqual({ ex: [900, 1100, 50], div: [2.5, 3, 20] });
  });

  it('takes no range from a book whose units differ (another hour)', () => {
    const otherHour = [{ ...OMEN_EX, units: 51 }, { ...OMEN_DIV, baseUnits: 60 }, DIV_EX].map((b) => gggMarket(b));
    const g = gggBands({ pairs: books.map((b) => scoutPair(b)), markets: otherHour });
    expect(g.bands.size).toBe(0);
    expect(g).toMatchObject({ checked: 2, verified: 0 });
  });
});

describe('fetching the feed', () => {
  afterEach(() => vi.unstubAllGlobals());
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

  it('reads a published hour and treats 404 as "not published yet"', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url) => (url.endsWith('/7200')
      ? json({ next_change_id: 10800, markets: [gggMarket(OMEN_EX)] })
      : json({ next_change_id: 10800, markets: [] }, 404))));
    expect(await fetchGggHour(7200)).toMatchObject({ hour: 7200, next: 10800, markets: [expect.any(Object)] });
    expect(await fetchGggHour(10800)).toEqual({ hour: 10800, next: 10800, markets: null });
  });

  it('finds the newest published hour with one request', async () => {
    const f = vi.fn(async () => json({ next_change_id: 10800, markets: [] }, 404));
    vi.stubGlobal('fetch', f);
    expect(await latestGggHour({ now: 11500 * 1000 })).toBe(7200);
    expect(f).toHaveBeenCalledTimes(1);
    expect(f.mock.calls[0][0]).toBe('https://web.poecdn.com/api/currency-exchange/poe2/10800');
  });

  it('retries a server error, then gives up', async () => {
    const f = vi.fn(async () => json({}, 503));
    vi.stubGlobal('fetch', f);
    await expect(fetchGggHour(7200, { retries: 1 })).rejects.toThrow(/HTTP 503/);
    expect(f).toHaveBeenCalledTimes(2);
  });
});
