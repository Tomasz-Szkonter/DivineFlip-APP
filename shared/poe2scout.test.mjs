import { describe, it, expect, vi, afterEach } from 'vitest';
import { fetchSnapshot, classifyLeague, chooseLeague, getJSON } from './poe2scout.mjs';

// ---- a tiny fake poe2scout --------------------------------------------------------------------
const cur = (ApiId, Text, CategoryApiId = 'currency') => ({
  ApiId, Text, CategoryApiId, ItemId: ApiId.length, IconUrl: `https://web.poecdn.com//gen/image/x/${ApiId}.png`,
});
const side = (RelativePrice, VolumeTraded = 100, StockValue = 1000) => ({
  RelativePrice: String(RelativePrice), VolumeTraded, StockValue: String(StockValue), ValueTraded: '0', HighestStock: 1,
});
// RelativePrice ~ value in exalted. divine = 400 ex, chaos = 30 ex.
// Omen: ex book 1000 ex; divine book 2.75 div (=1100 ex); chaos book 35 cha (=1050 ex).
const PAIRS = [
  { CurrencyOne: cur('divine', 'Divine Orb'), CurrencyTwo: cur('exalted', 'Exalted Orb'), CurrencyOneData: side(400), CurrencyTwoData: side(1) },
  { CurrencyOne: cur('chaos', 'Chaos Orb'), CurrencyTwo: cur('exalted', 'Exalted Orb'), CurrencyOneData: side(30), CurrencyTwoData: side(1) },
  { CurrencyOne: cur('omen', 'Omen of Light', 'ritual'), CurrencyTwo: cur('exalted', 'Exalted Orb'), CurrencyOneData: side(1000, 50), CurrencyTwoData: side(1, 9000, 5e5) },
  { CurrencyOne: cur('divine', 'Divine Orb'), CurrencyTwo: cur('omen', 'Omen of Light', 'ritual'), CurrencyOneData: side(400, 800, 7e5), CurrencyTwoData: side(1100, 20) },
  { CurrencyOne: cur('omen', 'Omen of Light', 'ritual'), CurrencyTwo: cur('chaos', 'Chaos Orb'), CurrencyOneData: side(1050, 30), CurrencyTwoData: side(30, 700, 2e4) },
  // item/item pair: must be ignored
  { CurrencyOne: cur('omen', 'Omen of Light', 'ritual'), CurrencyTwo: cur('vaal', 'Vaal Orb'), CurrencyOneData: side(1000), CurrencyTwoData: side(5) },
];
const LEAGUES = [
  { Value: 'Old League', ShortName: 'old', IsCurrent: true, DivinePrice: 300, ChaosDivinePrice: 10 },
  { Value: 'HC New League', ShortName: 'newhc', IsCurrent: true, DivinePrice: 300, ChaosDivinePrice: 10 },
  { Value: 'New League', ShortName: 'new', IsCurrent: true, DivinePrice: 390, ChaosDivinePrice: 13 },
  { Value: 'Standard', ShortName: 'standard', IsCurrent: false, DivinePrice: 100, ChaosDivinePrice: 5 },
];
const SNAP = {
  'Old League': { Epoch: 7200, Volume: 5e6 },
  'New League': { Epoch: 7200, Volume: 9e7 },
  'HC New League': { Epoch: 7200, Volume: 1e5 },
};
const jsonRes = (body) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json; charset=utf-8' } });

function fakeApi({ html = false } = {}) {
  const calls = [];
  const fn = vi.fn(async (url) => {
    calls.push(url);
    if (html) return new Response('<!DOCTYPE html><html></html>', { status: 200, headers: { 'content-type': 'text/html' } });
    const u = new URL(url);
    const path = decodeURIComponent(u.pathname);
    if (path === '/poe2/Leagues') return jsonRes(LEAGUES);
    const m = path.match(/^\/poe2\/Leagues\/([^/]+)\/(.+)$/);
    if (!m) return new Response('nope', { status: 404 });
    const [, league, rest] = m;
    if (rest === 'ExchangeSnapshot') return jsonRes(SNAP[league] || { Epoch: 0, Volume: 0 });
    if (rest === 'SnapshotPairs') return jsonRes(league === 'Old League' ? [] : PAIRS);
    if (rest === 'Currencies/ByCategory') {
      const cat = u.searchParams.get('category');
      const logs = (p) => [{ Price: null }, { Price: p }, { Price: p * 0.9 }]; // newest-first, newest null
      const items = cat === 'currency'
        ? [{ ApiId: 'divine', PriceLogs: logs(400) }, { ApiId: 'chaos', PriceLogs: logs(30) }]
        : cat === 'ritual' ? [{ ApiId: 'omen', PriceLogs: logs(1000) }] : [];
      return jsonRes({ CurrentPage: 1, Pages: 1, Total: items.length, Items: items });
    }
    return new Response('nope', { status: 404 });
  });
  vi.stubGlobal('fetch', fn);
  return calls;
}

afterEach(() => vi.unstubAllGlobals());

describe('league selection', () => {
  it('classifies hardcore and permanent leagues', () => {
    expect(classifyLeague({ Value: 'HC Forbidden Rites', ShortName: 'forbiddenriteshc', IsCurrent: true })).toMatchObject({ hc: true, permanent: false, current: true });
    expect(classifyLeague({ Value: 'Hardcore', ShortName: 'hardcore' })).toMatchObject({ hc: true, permanent: true });
    expect(classifyLeague({ Value: 'Standard', ShortName: 'standard' })).toMatchObject({ hc: false, permanent: true });
    expect(classifyLeague({ Value: 'Conquerors of Wraeclast', ShortName: 'conquerors' })).toMatchObject({ hc: false, permanent: false });
  });

  it('chooses the busiest league among the fresh ones', () => {
    const p = [
      { league: 'stale-but-huge', epoch: 0, volume: 1e12 },
      { league: 'a', epoch: 36000, volume: 5 },
      { league: 'b', epoch: 32400, volume: 50 }, // 1 h older: still fresh
    ];
    expect(chooseLeague(p).league).toBe('b');
    expect(chooseLeague([{ league: 'x', epoch: null }, { league: 'y', epoch: null }]).league).toBe('x');
  });
});

describe('fetchSnapshot (mocked poe2scout)', () => {
  it('auto-picks the active softcore league and normalizes the three books', async () => {
    fakeApi();
    const s = await fetchSnapshot({ source: 'test', withSpark: true, retries: 0 });
    expect(s.league).toBe('New League');
    expect(s.schema).toBe(3);
    expect(s.epoch).toBe(7200);
    expect(s.divinePrice).toBe(400);
    expect(s.chaosPrice).toBe(30);
    expect(s.items).toHaveLength(1); // base currencies are rates, not items; item/item pairs ignored
    const o = s.items[0];
    expect(o).toMatchObject({ id: 'omen', name: 'Omen of Light', cat: 'ritual', ex: 1000, div: 2.75, cha: 35 });
    expect(o.vol).toBe(20); // thinnest book (divine: 20 units/h)
    expect(o.liq.div).toEqual({ s: 7e5, v: 800 }); // receive side = the divine side of that book
    expect(o.icon).toBe('/gen/image/x/omen.png');
    expect(o.spark).toEqual([900, 1000]); // chronological, null bucket dropped
    expect(s.rateHist.div['6h']).toEqual([360, 400]);
    expect(s.leagues.map((l) => l.name)).toEqual(['Old League', 'HC New League', 'New League', 'Standard']);
    expect(s.warnings).toEqual([]);
  });

  it('honours a pinned league and the hardcore switch', async () => {
    fakeApi();
    expect((await fetchSnapshot({ league: 'new', retries: 0 })).league).toBe('New League');
    fakeApi();
    expect((await fetchSnapshot({ hardcore: true, retries: 0 })).league).toBe('HC New League');
  });

  it('warns and falls back when a pinned league no longer exists', async () => {
    fakeApi();
    const s = await fetchSnapshot({ league: 'Runes of Aldur', retries: 0 });
    expect(s.league).toBe('New League');
    expect(s.warnings[0]).toMatch(/not found/);
  });

  it('refuses to publish an empty league instead of overwriting good data', async () => {
    fakeApi();
    await expect(fetchSnapshot({ league: 'Old League', retries: 0 })).rejects.toThrow(/tradeable items/);
  });

  it('fails loudly (no retries) when the API base serves a web page', async () => {
    const calls = fakeApi({ html: true });
    await expect(getJSON('https://poe2scout.com/api/poe2/Leagues', { retries: 3 })).rejects.toThrow(/API base URL moved/);
    expect(calls).toHaveLength(1);
  });
});
