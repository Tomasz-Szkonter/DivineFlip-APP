import { describe, it, expect, vi, afterEach } from 'vitest';
import { fetchSnapshot, classifyLeague, chooseLeague, getJSON } from './poe2scout.mjs';

// ---- a tiny fake poe2scout --------------------------------------------------------------------
// GGG metadata ids — poe2scout reports them per currency as `BaseItemTypeId`.
const G = (s) => `Metadata/Items/Currency/${s}`;
const GID = { exalted: G('CurrencyAddModToRare'), divine: G('CurrencyModValues'), chaos: G('CurrencyRerollRare'), omen: G('OmenOfLight') };
const cur = (ApiId, Text, CategoryApiId = 'currency') => ({
  ApiId, Text, CategoryApiId, ItemId: ApiId.length, IconUrl: `https://web.poecdn.com//gen/image/x/${ApiId}.png`,
  ...(GID[ApiId] ? { BaseItemTypeId: GID[ApiId] } : {}),
});
const side = (RelativePrice, VolumeTraded, StockValue = 1000) => ({
  RelativePrice: String(RelativePrice), VolumeTraded, StockValue: String(StockValue), ValueTraded: '0', HighestStock: 1,
});
// poe2scout's overall value (ex) per currency. Omen's 1050 deliberately differs from its in-book
// prices — that's what exposed the old "RelativePrice ratio" bug (it squared every gap).
const GLOBAL = { exalted: 1, divine: 400, chaos: 30, omen: 1050, vaal: 5 };
// One hour of an A|B book: aVol units of A traded against bVol units of B. Like the real API,
// a side's RelativePrice = (counter units received per unit) × the counter's overall value.
// `Volume` (the pair's traded value) is 1 per pair here: PAIRS sum to 6 = the 7200 hour's Volume.
const book = (a, b, aVol, bVol, { aStock = 1000, bStock = 1000 } = {}) => ({
  Volume: 1, CurrencyOne: a, CurrencyTwo: b,
  CurrencyOneData: side(aVol ? (bVol / aVol) * GLOBAL[b.ApiId] : 0, aVol, aStock),
  CurrencyTwoData: side(bVol ? (aVol / bVol) * GLOBAL[a.ApiId] : 0, bVol, bStock),
});
const DIV = cur('divine', 'Divine Orb'), EX = cur('exalted', 'Exalted Orb'), CHA = cur('chaos', 'Chaos Orb');
const OMEN = cur('omen', 'Omen of Light', 'ritual');
// divine = 400 ex, chaos = 30 ex. Omen: ex book 1000 ex; divine book 2.75 div (=1100 ex);
// chaos book 35 cha (=1050 ex).
const PAIRS = [
  book(DIV, EX, 100, 40000),
  book(CHA, EX, 300, 9000),
  book(OMEN, EX, 50, 50000, { bStock: 5e5 }),
  book(DIV, OMEN, 55, 20, { aStock: 7e5 }),
  book(OMEN, CHA, 30, 1050, { bStock: 2e4 }),
  book(OMEN, cur('vaal', 'Vaal Orb'), 10, 2000), // item/item pair: must be ignored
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
const jsonRes = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8' } });

// poe2scout's hourly market history, newest first. The 10800 hour already exists, but PAIRS still
// describe 7200 (Volume 6) — the race that mislabelled 15:00 data as 14:00 on 2026-12-04.
const HIST = { Data: [{ Epoch: 10800, Volume: 1234 }, { Epoch: 7200, Volume: 6 }], Meta: { HasMore: true } };

// GGG's digest of the same hour (7200) for "New League": the same books as PAIRS (units traded
// on both sides), plus the hour's price ranges.
const gMarket = (a, b, aUnits, bUnits, lo, hi) => {
  const two = (x, y) => ({ [GID[a]]: x, [GID[b]]: y });
  return {
    league: 'New League', market_id: `${GID[a]}|${GID[b]}`, market_pair: [GID[a], GID[b]],
    volume_traded: two(aUnits, bUnits), lowest_stock: two(1, 1), highest_stock: two(1, 1),
    lowest_ratio: two(...lo), highest_ratio: two(...hi),
  };
};
const GGG_HOUR = {
  next_change_id: 10800,
  markets: [
    gMarket('divine', 'exalted', 100, 40000, [1, 390], [1, 410]),
    gMarket('chaos', 'exalted', 300, 9000, [1, 29], [1, 31]),
    gMarket('omen', 'exalted', 50, 50000, [1, 950], [1, 1060]),
    gMarket('divine', 'omen', 55, 20, [5, 2], [3, 1]),
    gMarket('omen', 'chaos', 30, 1050, [1, 33], [1, 36]),
    { ...gMarket('omen', 'exalted', 9, 9, [1, 1], [1, 1]), league: 'Other League' }, // filtered out
  ],
};

function fakeApi({ html = false, ggg = 'ok', hist = HIST, snap = SNAP } = {}) {
  const calls = [];
  const fn = vi.fn(async (url) => {
    calls.push(url);
    if (html) return new Response('<!DOCTYPE html><html></html>', { status: 200, headers: { 'content-type': 'text/html' } });
    const u = new URL(url);
    if (u.hostname === 'web.poecdn.com') {
      if (ggg === 'down') return jsonRes({}, 503);
      return u.pathname === '/api/currency-exchange/poe2/7200' ? jsonRes(GGG_HOUR) : jsonRes({ next_change_id: 10800, markets: [] }, 404);
    }
    const path = decodeURIComponent(u.pathname);
    if (path === '/poe2/Leagues') return jsonRes(LEAGUES);
    const m = path.match(/^\/poe2\/Leagues\/([^/]+)\/(.+)$/);
    if (!m) return new Response('nope', { status: 404 });
    const [, league, rest] = m;
    if (rest === 'ExchangeSnapshot') return jsonRes(snap[league] || { Epoch: 0, Volume: 0 });
    if (rest === 'SnapshotHistory') return jsonRes(hist);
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
    expect(o.liq.div).toEqual({ s: 7e5, v: 55 }); // receive side = the divine side of that book
    expect(o.icon).toBe('/gen/image/x/omen.png');
    expect(o.spark).toEqual([900, 1000]); // chronological, null bucket dropped
    expect(s.rateHist.div['6h']).toEqual([360, 400]);
    expect(s.leagues.map((l) => l.name)).toEqual(['Old League', 'HC New League', 'New League', 'Standard']);
    expect(s.warnings).toEqual([]);
  });

  it('prices books from traded volumes, so a cross-book gap is not squared', async () => {
    fakeApi();
    const o = (await fetchSnapshot({ retries: 0 })).items[0];
    // Real gap: divine book 2.75 div × 400 = 1100 ex vs ex book 1000 ex -> +10 %.
    // The old RelativePrice-ratio maths gave ex = 1000²/1050 ≈ 952 and div ≈ 2.88 (1100²/1050/400),
    // i.e. +21 % = 1.1² — it squared every cross-book ratio.
    expect(o.ex).toBe(1000);
    expect((o.div * 400) / o.ex - 1).toBeCloseTo(0.1, 10);
  });

  it('attaches GGG\'s hourly price range to each matched item (withGgg)', async () => {
    const calls = fakeApi();
    const s = await fetchSnapshot({ withGgg: true, retries: 0 });
    expect(calls).toContain('https://web.poecdn.com/api/currency-exchange/poe2/7200'); // same hour as poe2scout
    expect(s.items[0].band).toEqual({ ex: [950, 1060, 50], div: [2.5, 3, 20], cha: [33, 36, 30] });
    expect(s.ggg).toEqual({
      hour: 7200, markets: 5, mapped: 1, items: 1, checked: 3, verified: 3,
      rates: { div: [390, 410, 100], cha: [29, 31, 300] },
    });
    expect(s.warnings).toEqual([]);
  });

  it('labels the pairs with the hour their volume belongs to, not the newest hour', async () => {
    // League probe says 7200 / 9e7 and the history's newest hour is 10800 — but PAIRS sum to 6,
    // which only the 7200 hour has.
    const calls = fakeApi();
    const s = await fetchSnapshot({ withGgg: true, retries: 0 });
    expect(s.epoch).toBe(7200);
    expect(calls.some((c) => c.includes('/SnapshotHistory'))).toBe(true);
    expect(calls).not.toContain('https://web.poecdn.com/api/currency-exchange/poe2/10800');
  });

  it('warns when the hour of the pairs cannot be confirmed', async () => {
    fakeApi({ hist: { Data: [{ Epoch: 10800, Volume: 1 }] } });
    const s = await fetchSnapshot({ retries: 0 });
    expect(s.epoch).toBe(7200); // falls back to the league probe
    expect(s.warnings[0]).toMatch(/Couldn't confirm which hour/);
  });

  it('keeps the snapshot when the GGG feed is down (warning, no ranges)', async () => {
    fakeApi({ ggg: 'down' });
    const s = await fetchSnapshot({ withGgg: true, retries: 0 });
    expect(s.items[0].band).toBeUndefined();
    expect(s.ggg).toBeNull();
    expect(s.warnings[0]).toMatch(/GGG Currency Exchange feed unavailable/);
  });

  it('does not touch GGG unless asked (the Worker)', async () => {
    const calls = fakeApi();
    const s = await fetchSnapshot({ retries: 0 });
    expect(calls.some((c) => c.includes('poecdn'))).toBe(false);
    expect('ggg' in s).toBe(false);
  });

  it('honours a pinned league and the hardcore switch', async () => {
    fakeApi();
    expect((await fetchSnapshot({ league: 'new', retries: 0 })).league).toBe('New League');
    fakeApi();
    expect((await fetchSnapshot({ hardcore: true, retries: 0 })).league).toBe('HC New League');
  });

  it('switches to Standard when every "current" league has stopped trading (league ended)', async () => {
    // 2026-12-08: the Early Access leagues closed on Dec 7 but poe2scout still flags them current,
    // while Standard trades every hour.
    const H = 7200 + 23 * 3600;
    fakeApi({ snap: { ...SNAP, Standard: { Epoch: H, Volume: 8e8 } } });
    const s = await fetchSnapshot({ retries: 0 });
    expect(s.league).toBe('Standard');
    expect(s.warnings[0]).toMatch(/No current league has traded for 23 h .*Showing Standard/);
  });

  it('stays on a trading league even when Standard is busier', async () => {
    fakeApi({ snap: { ...SNAP, Standard: { Epoch: 7200, Volume: 9e9 } } });
    expect((await fetchSnapshot({ retries: 0 })).league).toBe('New League');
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
