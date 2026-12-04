import React, { useEffect, useMemo, useRef, useState } from 'react';
import { bestLoop, valuesInEx, buildOpportunities, rankOpportunities, topFlips, robustFlips, lotSize } from './lib/arb.js';

const LS = 'divineflip.react.v1';
const SETTINGS_VERSION = 3;
const ENV_LIVE_URL = import.meta.env.VITE_LIVE_URL || '';
const SNAPSHOT_URL = `${import.meta.env.BASE_URL}data/snapshot.json`;
const ICON_HOST = 'https://web.poecdn.com/';
// Market data older than this (by its poe2scout hour) is flagged in the ticker.
const AGE_OLD_H = 2;
const AGE_STALE_H = 6;

// The three base currencies. label = abbreviation, cls = themed color class, name = full name.
const CUR = {
  ex: { label: 'EX', cls: 'exalted', name: 'Exalted' },
  div: { label: 'DIV', cls: 'divine', name: 'Divine' },
  cha: { label: 'CHA', cls: 'chaos', name: 'Chaos' },
};

const DEFAULTS = {
  minMargin: '1.5', minVol: '50',
  capDiv: '30', capEx: '0', goldPerUnit: '350',
  cDiv: '198', cIE: '1380', cID: '7.2', cCha: '21.5', cICha: '', cUnits: '30',
  sortKey: 'score', sortDir: 'desc', search: '', buyCur: 'any', sellCur: 'any', showImplied: false,
  persistentOnly: false, robustOnly: false,
  topMinFlowDiv: '1', // Top flips: min value (in Divine) traded per hour through both books
  // league '' = auto: follow whatever league is active (survives league launches like 1.0).
  league: '', hiddenCats: [], liveUrl: ENV_LIVE_URL, v: SETTINGS_VERSION,
};

const num = (v) => { const n = parseFloat(v); return Number.isFinite(n) ? n : 0; };
const fmt = (n, d = 2) =>
  n == null || !Number.isFinite(Number(n)) ? '—' : Number(n).toLocaleString(undefined, { maximumFractionDigits: d });
const r6 = (n) => (Number.isFinite(Number(n)) ? Number(Number(n).toPrecision(6)) : 0);

function loadSettings() {
  try {
    const s = JSON.parse(localStorage.getItem(LS));
    if (s && typeof s === 'object') {
      const merged = { ...DEFAULTS, ...s };
      // Migrate only the stale legacy defaults to the redesigned behavior;
      // any deliberate customization (other sortKey / a non-'0' minVol) is kept.
      if (merged.sortKey === 'ppg') merged.sortKey = 'score';
      if (merged.minVol === '0' || merged.minVol === 0) merged.minVol = '50';
      // Legacy ex/div-only direction filter -> buy/sell currency filter.
      if (merged.direction) {
        if (merged.direction === 'fwd') { merged.buyCur = 'ex'; merged.sellCur = 'div'; }
        else if (merged.direction === 'rev') { merged.buyCur = 'div'; merged.sellCur = 'ex'; }
        delete merged.direction;
      }
      // v1 silently pinned the first league it ever saw (e.g. "Runes of Aldur"), which would keep
      // "Live now" on a dead league after a launch. Reset to auto once.
      if (!(merged.v >= 2)) merged.league = '';
      // v<3 stored the categories that were ON, so any category that appeared later (new league
      // content, e.g. 1.0) was silently hidden. v3 stores the ones switched OFF. Reset once.
      if (!(merged.v >= 3) || !Array.isArray(merged.hiddenCats)) merged.hiddenCats = [];
      delete merged.cats;
      merged.v = SETTINGS_VERSION;
      return merged;
    }
  } catch { /* ignore */ }
  return { ...DEFAULTS };
}

function looseItem(o) {
  if (!o || typeof o !== 'object') return null;
  const name = o.name || o.Text || o.text || '?';
  const ex = num(o.CurrentPrice ?? o.currentPrice ?? o.price ?? o.ex);
  if (!ex) return null;
  const div = o.div != null ? num(o.div) : null;
  const cha = o.cha != null ? num(o.cha) : null;
  const cat = (o.cat || o.CategoryApiId || o.category || 'currency').toString().toLowerCase();
  const vol = num(o.CurrentQuantity ?? o.vol ?? o.Quantity ?? 0);
  // Pass through liq/spark/seen/band/icon when pasting a full DivineFlip snapshot (else absent).
  return {
    id: o.id || o.ApiId, name, cat, ex, div, cha, vol, liq: o.liq, spark: o.spark, seen: o.seen,
    band: o.band, icon: o.icon || o.IconUrl,
  };
}

const iconSrc = (icon) => (!icon ? null : /^https?:/i.test(icon) ? icon : ICON_HOST + icon.replace(/^\/+/, '/'));

// Item icon from poecdn; hides itself if the image fails (offline / renamed asset).
function ItemIcon({ icon }) {
  const [bad, setBad] = useState(false);
  const src = iconSrc(icon);
  if (!src || bad) return null;
  return <img className="icon" src={src} alt="" loading="lazy" decoding="async" onError={() => setBad(true)} />;
}

// "Seen 5/6" — the same-direction edge appeared in n of the last hourly readings.
function SeenBadge({ o }) {
  if (o.seenOf == null) return null;
  const cls = o.persist >= 0.75 ? 'hi' : o.persist >= 0.5 ? 'mid' : 'lo';
  return (
    <span className={`seen ${cls}`}
      title={`This ${o.buyCur.toUpperCase()}→${o.sellCur.toUpperCase()} edge showed up in ${o.seenN} of the last ${o.seenOf} hourly market readings. Prices are hourly averages, so a one-off gap is often noise; a persistent one is more likely real.`}>
      {o.seenN}/{o.seenOf}
    </span>
  );
}

// Worst-case margin from GGG's hourly price range, shown under the average margin.
function WorstLine({ r }) {
  if (r.worstPct == null) return null;
  const cls = r.robust ? 'hi' : r.robust === false ? 'lo' : 'na';
  const title = r.robust
    ? 'Held for every trade this hour (GGG): buying at the highest price and selling at the lowest still profits.'
    : r.robust === false
      ? 'The two books’ price ranges overlapped this hour (GGG): at the worst prices this loop loses.'
      : 'Too few trades this hour (< 5 units on a book) to judge the range.';
  return (
    <div className={`worst ${cls}`} title={title}>
      worst {r.worstPct > 0 ? '+' : ''}{fmt(r.worstPct, 1)}%
    </div>
  );
}

// Age of the market reading (poe2scout hour), not of our fetch.
function dataAge(snapshot, now = Date.now()) {
  const ep = snapshot && Number(snapshot.epoch);
  if (!ep) return null;
  const h = Math.max(0, (now / 1000 - ep) / 3600);
  const label = h < 1 ? `${Math.round(h * 60)} min ago` : h < 48 ? `${h.toFixed(1)} h ago` : `${Math.round(h / 24)} days ago`;
  return { h, label, cls: h >= AGE_STALE_H ? 'age-stale' : h >= AGE_OLD_H ? 'age-old' : '' };
}

const RefreshIcon = ({ spin }) => (
  <svg className={spin ? 'spin' : ''} width="15" height="15" viewBox="0 0 24 24" fill="none"
    stroke="currentColor" strokeWidth="2.2"><path d="M21 12a9 9 0 1 1-2.6-6.4" /><path d="M21 3v6h-6" /></svg>
);
const BoltIcon = () => (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><path d="M13 2 4.5 13H11l-1 9 8.5-11H12l1-9z" /></svg>
);
const BookIcon = () => (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"
    strokeLinecap="round" strokeLinejoin="round"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20" /><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z" /></svg>
);

// Tiny inline-SVG sparkline of a price series (newest point on the right). Tinted by the
// overall 7-day trend: green when the latest price is up vs the first, rose when down.
function Sparkline({ data, w = 116, h = 30 }) {
  if (!Array.isArray(data) || data.length < 2) return null;
  const min = Math.min(...data), max = Math.max(...data), span = max - min || 1;
  const stepX = w / (data.length - 1);
  const pts = data.map((v, i) => `${(i * stepX).toFixed(1)},${(h - ((v - min) / span) * (h - 4) - 2).toFixed(1)}`);
  const up = data[data.length - 1] >= data[0];
  const color = up ? 'var(--profit)' : 'var(--loss)';
  return (
    <svg className="spark" width={w} height={h} viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" aria-hidden="true">
      <polyline points={pts.join(' ')} fill="none" stroke={color} strokeWidth="1.6" strokeLinejoin="round" strokeLinecap="round" />
      <circle cx={(w).toFixed(1)} cy={pts[pts.length - 1].split(',')[1]} r="2" fill={color} />
    </svg>
  );
}

export default function App() {
  const [settings, setSettings] = useState(loadSettings);
  const [snapshot, setSnapshot] = useState(null);
  // The league the pipeline / Worker auto-picks — NOT necessarily the one on screen, which can be a
  // league the user chose in Scan settings. Labels the "Auto" option.
  const [activeLeague, setActiveLeague] = useState('');
  const [status, setStatus] = useState({ msg: 'Loading live market…', kind: 'warn' });
  const [busy, setBusy] = useState(null); // 'refresh' | 'live' | null
  const [calUnits, setCalUnits] = useState('');
  const [calGold, setCalGold] = useState('');
  const [rawJson, setRawJson] = useState('');
  const [openRow, setOpenRow] = useState(null); // expanded table row, keyed by item name
  const [openFlip, setOpenFlip] = useState(null); // expanded TOP FLIPS card, keyed by item name
  const [guideOpen, setGuideOpen] = useState(false); // "How to read a flip" slideout

  const setField = (k, v) => setSettings((s) => ({ ...s, [k]: v }));
  const effectiveLiveUrl = (settings.liveUrl || '').trim() || ENV_LIVE_URL;
  const prevSnapRef = useRef(null); // last applied snapshot — source for carry-forward fields
  const [, setTick] = useState(0); // re-render every minute so the data-age label stays honest

  // persist settings
  useEffect(() => {
    try { localStorage.setItem(LS, JSON.stringify(settings)); } catch { /* ignore */ }
  }, [settings]);

  useEffect(() => {
    const t = setInterval(() => setTick((n) => n + 1), 60000);
    return () => clearInterval(t);
  }, []);

  // The Worker can't compute edge persistence (it has no history), so carry each item's `seen`
  // forward from the committed snapshot of the SAME league. buildOpportunities ignores it if the
  // loop direction has since flipped.
  function carrySeen(data, prev) {
    if (!prev || prev.league !== data.league) return;
    const seen = new Map(prev.items.filter((i) => i.seen).map((i) => [i.id || i.name, i.seen]));
    if (!seen.size) return;
    for (const it of data.items) {
      if (!it.seen && seen.has(it.id || it.name)) it.seen = seen.get(it.id || it.name);
    }
  }

  // GGG's hourly price ranges (`band`) come only from the pipeline and describe ONE market hour:
  // carry them onto Worker data of the same league and the same hour, never across hours.
  function carryBands(data, prev) {
    if (!prev || prev.league !== data.league || !prev.epoch || prev.epoch !== data.epoch) return;
    const band = new Map(prev.items.filter((i) => i.band).map((i) => [i.id || i.name, i.band]));
    if (!band.size) return;
    for (const it of data.items) {
      if (!it.band && band.has(it.id || it.name)) it.band = band.get(it.id || it.name);
    }
    if (!data.ggg && prev.ggg) data.ggg = prev.ggg;
  }

  // A snapshot is "full schema" once it carries the multi-currency / liquidity fields.
  const isFull = (snap) => !!snap && snap.chaosPrice != null;

  function applySnapshot(data, live, chosen = false) {
    if (!data || !Array.isArray(data.items)) throw new Error('missing items[]');
    // Don't let a stale Worker (old 2-currency schema, no chaos/liquidity) clobber a richer
    // committed snapshot — that would empty Top Flips and blank the Chaos rate.
    if (live && !isFull(data) && isFull(prevSnapRef.current)) {
      setStatus({
        msg: 'Live Worker returned old-format data (no Chaos / liquidity). Redeploy it — '
          + '<code>cd worker &amp;&amp; wrangler deploy</code> — to enable live Chaos + two-way data. '
          + 'Keeping the committed snapshot.',
        kind: 'warn',
      });
      return;
    }
    // The Worker can lag the committed pipeline until it's redeployed (and never computes
    // persistence). Carry slow-moving rich fields forward so a live swap never drops a feature.
    const prev = prevSnapRef.current;
    if (!data.rateHist && prev?.rateHist && prev.league === data.league) data.rateHist = prev.rateHist;
    carrySeen(data, prev);
    carryBands(data, prev);
    prevSnapRef.current = data;
    setSnapshot(data);
    const real = data.items.filter((i) => i.div != null).length;
    const oldFmt = isFull(data)
      ? ''
      : ' ⚠ old-format data — redeploy the Worker / refresh the snapshot to enable Chaos + liquidity.';
    const age = dataAge(data);
    const ageWarn = age && age.h >= AGE_STALE_H
      ? ` ⚠ This market reading is ${age.label} — the data pipeline may be down; prices are NOT current.`
      : '';
    const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
    const warns = Array.isArray(data.warnings) && data.warnings.length ? ` ⚠ ${data.warnings.map(esc).join(' ')}` : '';
    setStatus({
      msg: `${live ? 'Live now' : 'Loaded'}: ${data.items.length} items · ${real} with a Divine book · `
        + `source "${esc(data.source)}" · ${esc(data.league)}`
        + `${chosen ? ' (chosen in Scan settings — pick “Auto” there to follow the active league)' : ''}.`
        + `${oldFmt}${ageWarn}${warns} Confirm the in-game rate in the calculator before trading.`,
      kind: oldFmt || ageWarn ? 'warn' : 'ok',
    });
  }

  async function loadFrom(url, live) {
    setBusy(live ? 'live' : 'refresh');
    setStatus({ msg: live ? 'Fetching live market via Worker…' : 'Loading market snapshot…', kind: 'warn' });
    try {
      const res = await fetch(url, { headers: { accept: 'application/json' } });
      if (!res.ok) {
        // The Worker returns { error } on 502 — surface its reason (e.g. "API base URL moved").
        const body = await res.json().catch(() => null);
        const err = new Error(body && body.error ? body.error : `HTTP ${res.status}`);
        err.explained = !!(body && body.error); // the Worker ran and said why (e.g. no data for a league)
        throw err;
      }
      const data = await res.json();
      // A live request naming a league = the user's choice; everything else is the auto pick.
      const chosen = live && /[?&]league=/.test(url);
      applySnapshot(data, live, chosen);
      if (!chosen && data && data.league) setActiveLeague(data.league);
      return true;
    } catch (e) {
      const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
      const have = prevSnapRef.current;
      const shown = `Showing the committed snapshot (${esc(have?.league || '')}`
        + `${dataAge(have) ? `, market data ${dataAge(have).label}` : ''})`;
      setStatus(live && have
        ? {
          msg: e.explained
            ? `Live fetch failed: ${esc(e.message)} ${shown}.`
            : `Live Worker unavailable (${esc(e.message)}). ${shown} — redeploy the Worker if this persists.`,
          kind: 'warn',
        }
        : {
          msg: `Couldn't load data (${esc(e.message)}). The calculator still works — open Diagnostics to paste JSON.`,
          kind: 'err',
        });
      return false;
    } finally {
      setBusy(null);
    }
  }

  // league '' = auto (the Worker picks the active league, same rule as the pipeline).
  const liveUrlFor = (league) =>
    league ? `${effectiveLiveUrl}${effectiveLiveUrl.includes('?') ? '&' : '?'}league=${encodeURIComponent(league)}` : effectiveLiveUrl;

  // Live-first on mount: paint the committed snapshot instantly, then swap to the live
  // Worker; if the Worker fails, the committed snapshot stays. "Live now" is the default.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const ok = await loadFrom(`${SNAPSHOT_URL}?t=${Date.now()}`, false);
      if (cancelled || !effectiveLiveUrl) return;
      await loadFrom(liveUrlFor(settings.league), true).catch(() => ok);
    })();
    return () => { cancelled = true; };
  }, []); // eslint-disable-line

  const refresh = () => loadFrom(`${SNAPSHOT_URL}?t=${Date.now()}`, false);
  const liveNow = () => {
    if (!effectiveLiveUrl) return;
    loadFrom(liveUrlFor(settings.league), true);
  };

  const d = snapshot ? num(snapshot.divinePrice) : 0;
  const ch = snapshot ? num(snapshot.chaosPrice) : 0;

  const opps = useMemo(() => {
    if (!snapshot) return [];
    const capInEx = num(settings.capEx) + num(settings.capDiv) * d;
    return buildOpportunities(snapshot.items, d, {
      // No volume floor here: the table applies "Min volume/h" itself, and the headline has its
      // own liquidity rule (value traded per hour), so a table slider never hides a top flip.
      minVol: 0,
      goldPerUnit: num(settings.goldPerUnit),
      capInEx,
      chaosPrice: ch,
    });
  }, [snapshot, d, ch, settings.capEx, settings.capDiv, settings.goldPerUnit]);

  const allCats = useMemo(() => {
    const set = new Set((snapshot?.items || []).map((i) => i.cat).filter(Boolean));
    return [...set].sort();
  }, [snapshot]);

  // Store the categories switched OFF, so a category that appears later is shown by default.
  const catActive = (c) => !settings.hiddenCats.includes(c);
  const toggleCat = (c) =>
    setSettings((s) => ({
      ...s,
      hiddenCats: s.hiddenCats.includes(c) ? s.hiddenCats.filter((x) => x !== c) : [...s.hiddenCats, c],
    }));

  // Headline TOP FLIPS — a global ranking, independent of the table controls
  // below (so typing a search query never empties it).
  // With GGG's hourly price ranges: edges that held all hour, with >= N Divine/h of value through
  // both books (scales with the economy). Without them (Live data newer than the last pipeline
  // run, GGG down): the older average-price rules.
  const hasRanges = useMemo(() => opps.some((o) => o.worstPct != null), [opps]);
  const minFlowDiv = num(settings.topMinFlowDiv);
  const flips = useMemo(
    () => (hasRanges
      ? robustFlips(opps, { minFlowEx: minFlowDiv * d, n: 5 })
      : topFlips(opps, { minVol: num(settings.minVol), n: 5 })),
    [opps, hasRanges, minFlowDiv, d, settings.minVol],
  );

  const passesFilters = (o) => {
    if ((o.vol || 0) < num(settings.minVol)) return false;
    if (!catActive(o.cat)) return false;
    // Rows without a real cross-market edge (~0% by construction) are gated on the toggle +
    // volume floor only — never on min-margin, or the toggle would be a no-op.
    if (!o.hasEdge) return settings.showImplied;
    if (o.marginPct < num(settings.minMargin)) return false;
    if (settings.persistentOnly && !(o.persist != null && o.persist >= 0.5)) return false;
    if (settings.robustOnly && o.robust !== true) return false;
    if (settings.buyCur !== 'any' && o.buyCur !== settings.buyCur) return false;
    if (settings.sellCur !== 'any' && o.sellCur !== settings.sellCur) return false;
    const q = settings.search.trim().toLowerCase();
    if (q && !o.name.toLowerCase().includes(q)) return false;
    return true;
  };

  const view = useMemo(
    () => rankOpportunities(opps.filter(passesFilters), settings.sortKey, { limit: 60, dir: settings.sortDir }),
    [opps, settings.minVol, settings.hiddenCats, settings.showImplied, settings.minMargin, settings.buyCur, settings.sellCur, settings.search, settings.sortKey, settings.sortDir, settings.persistentOnly, settings.robustOnly], // eslint-disable-line
  );

  // Empty table → say which filter emptied it (each count = rows that filter alone hides).
  const emptyReasons = () => {
    if (!snapshot) return [];
    const edges = opps.filter((o) => o.hasEdge);
    const mv = num(settings.minVol), mm = num(settings.minMargin);
    const q = settings.search.trim().toLowerCase();
    const out = [];
    const add = (label, n) => { if (n > 0) out.push(`${label} hides ${n}`); };
    if (settings.league) out.push(`league is set to “${settings.league}” (${snapshot.items.length} items on poe2scout)`);
    add(`min volume/h ${fmt(mv, 0)}`, snapshot.items.filter((i) => num(i.vol) < mv).length);
    add(`min margin ${fmt(mm)}%`, edges.filter((o) => o.marginPct < mm).length);
    add('switched-off categories', edges.filter((o) => !catActive(o.cat)).length);
    if (settings.persistentOnly) add('“Persistent only”', edges.filter((o) => !(o.persist != null && o.persist >= 0.5)).length);
    if (settings.robustOnly) {
      add(edges.some((o) => o.worstPct != null) ? '“Robust only”' : '“Robust only” (this data has no GGG price ranges yet)',
        edges.filter((o) => o.robust !== true).length);
    }
    if (settings.buyCur !== 'any') add(`Buy: ${CUR[settings.buyCur].label}`, edges.filter((o) => o.buyCur !== settings.buyCur).length);
    if (settings.sellCur !== 'any') add(`Sell: ${CUR[settings.sellCur].label}`, edges.filter((o) => o.sellCur !== settings.sellCur).length);
    if (q) add(`search “${settings.search.trim()}”`, edges.filter((o) => !o.name.toLowerCase().includes(q)).length);
    return out;
  };
  const FILTER_KEYS = ['minMargin', 'minVol', 'search', 'buyCur', 'sellCur', 'showImplied', 'persistentOnly', 'robustOnly', 'hiddenCats', 'league'];
  const resetFilters = () => {
    const wasPinned = !!settings.league;
    setSettings((s) => ({ ...s, ...Object.fromEntries(FILTER_KEYS.map((k) => [k, DEFAULTS[k]])) }));
    if (wasPinned && effectiveLiveUrl) loadFrom(liveUrlFor(''), true); // back to the active league
  };
  const pickLeague = (league) => {
    setField('league', league);
    if (effectiveLiveUrl) loadFrom(liveUrlFor(league), true); // show the effect now, not next visit
  };

  const sortBy = (key) =>
    setSettings((s) => ({ ...s, sortKey: key, sortDir: s.sortKey === key && s.sortDir === 'desc' ? 'asc' : 'desc' }));
  const toggleRow = (name) => setOpenRow((cur) => (cur === name ? null : name));
  const toggleFlip = (name) => setOpenFlip((cur) => (cur === name ? null : name));
  const sortTh = (label, k) => (
    <th className={`sortable${settings.sortKey === k ? ' active' : ''}`} onClick={() => sortBy(k)}>
      {label}{settings.sortKey === k && <span className="arrow">{settings.sortDir === 'desc' ? '▼' : '▲'}</span>}
    </th>
  );

  // 3-currency calculator. Reuses bestLoop over the manually-entered rates; with the Chaos
  // fields blank it reduces to the classic Ex/Div edge (numerically identical to analyze()).
  const calc = useMemo(() => {
    const dd = num(settings.cDiv), iE = num(settings.cIE), pid = num(settings.cID);
    const cc = num(settings.cCha), iCha = num(settings.cICha);
    const units = num(settings.cUnits) || 1, gpu = num(settings.goldPerUnit);
    if (!dd || !iE || !pid) return null;
    const item = { ex: iE, div: pid, cha: iCha > 0 ? iCha : null };
    const rates = { divinePrice: dd, chaosPrice: cc };
    const vals = valuesInEx(item, rates);
    // Guards off: manual entry carries no liquidity data and we want the raw edge.
    const loop = bestLoop(item, rates, { exFloor: 0, minRecvVol: 0, minRecvStock: -1 });
    const perUnit = loop ? loop.perUnit : 0;
    const marginPct = loop ? loop.marginPct : 0;
    const grossTotal = perUnit * units, goldTotal = gpu * units;
    return {
      vals, buyCur: loop ? loop.buyCur : 'ex', sellCur: loop ? loop.sellCur : 'div',
      perUnit, marginPct, units, dd,
      grossTotal, goldTotal, profitPerGold: goldTotal > 0 ? grossTotal / goldTotal : 0,
    };
  }, [settings.cDiv, settings.cIE, settings.cID, settings.cCha, settings.cICha, settings.cUnits, settings.goldPerUnit]);

  const pickRow = (r) =>
    setSettings((s) => ({
      ...s,
      cIE: String(r6(r.ex)),
      // Calculator stays Ex/Div-anchored; fall back to the implied divine price for a
      // chaos-route flip that has no independent divine book (so the field isn't blank).
      cID: String(r6(r.div != null ? r.div : (d ? r.ex / d : num(s.cID)))),
      cICha: r.cha != null ? String(r6(r.cha)) : '',
      cCha: String(r6(ch || num(s.cCha))),
      cDiv: String(Math.round(d || num(s.cDiv))),
    }));

  const calibrate = () => {
    const u = num(calUnits), g = num(calGold);
    if (u > 0 && g > 0) {
      setField('goldPerUnit', String(Math.round(g / u)));
      setStatus({ msg: `Gold/unit set to ${Math.round(g / u)} from your trade.`, kind: 'ok' });
    }
  };

  const parsePasted = () => {
    try {
      const j = JSON.parse(rawJson);
      let data;
      if (j && Array.isArray(j.items)) data = j;
      else {
        const arr = Array.isArray(j) ? j : (j.Items || j.items || j.data || []);
        const items = arr.map(looseItem).filter(Boolean);
        if (!items.length) throw new Error('no recognizable items');
        data = { league: j.league || 'pasted', divinePrice: num(settings.cDiv), updated: new Date().toISOString(), source: 'pasted', items };
      }
      applySnapshot(data, false);
    } catch (e) {
      setStatus({ msg: 'Could not parse JSON: ' + e.message, kind: 'err' });
    }
  };

  const age = dataAge(snapshot);
  const fetchedLabel = snapshot?.updated
    ? new Date(snapshot.updated).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
    : '—';
  // Data-driven league list (the snapshot carries poe2scout's current + permanent leagues).
  const leagueOptions = [...new Set([
    ...((snapshot?.leagues || []).filter((l) => l.current).map((l) => l.name)),
    snapshot?.league, settings.league,
    ...((snapshot?.leagues || []).filter((l) => !l.current).map((l) => l.name)),
  ].filter(Boolean))];
  const maxVol = Math.max(...view.map((r) => r.vol), 1);

  return (
    <>
      <div className="topbar">
        <div className="logo"><span className="dot" /><span className="d">Divine</span><span className="f">Flip</span></div>
        <div className="ticker">
          <Stat label={settings.league && snapshot?.league === settings.league ? 'League · chosen' : 'League'} small>
            {snapshot ? snapshot.league : <span className="skel" />}
          </Stat>
          <Stat label="1 Divine">
            {snapshot ? <Rate parts={[[fmt(d, 0), 'ex', 'exalted'], ch ? [fmt(d / ch, 1), 'cha', 'chaos'] : null]} /> : <span className="skel" />}
          </Stat>
          <Stat label="1 Exalted">
            {d ? <Rate parts={[[fmt(1 / d, 4), 'div', 'divine'], ch ? [fmt(1 / ch, 4), 'cha', 'chaos'] : null]} /> : '—'}
          </Stat>
          <Stat label="1 Chaos">
            {ch ? <Rate parts={[[fmt(ch), 'ex', 'exalted'], d ? [fmt(ch / d, 4), 'div', 'divine'] : null]} /> : '—'}
          </Stat>
          <Stat label="Items"><span className="num">{snapshot ? fmt(snapshot.items.length, 0) : '—'}</span></Stat>
          <Stat label="Market data" small>
            {age
              ? <span className={age.cls} title={`poe2scout hourly reading of ${new Date(snapshot.epoch * 1000).toLocaleString()} · fetched ${fetchedLabel}`}>{age.label}</span>
              : fetchedLabel}
          </Stat>
          <button className="ghost" disabled={busy === 'refresh'} onClick={refresh} title="Reload the committed snapshot (same-origin)">
            <RefreshIcon spin={busy === 'refresh'} /> Refresh
          </button>
          <button
            className="ghost live-btn"
            disabled={!effectiveLiveUrl || busy === 'live'}
            onClick={liveNow}
            title={effectiveLiveUrl ? 'Fetch a fresh market snapshot via your Cloudflare Worker' : 'Set VITE_LIVE_URL (or the field in Settings) to a deployed Worker to enable live fetch'}
          >
            <BoltIcon /> {busy === 'live' ? 'Fetching…' : 'Live now'}
          </button>
        </div>
      </div>

      <div className="wrap">
        <div className={`banner ${status.kind}`}><span dangerouslySetInnerHTML={{ __html: status.msg }} /></div>

        {/* Currency rates + 7-day price history (EX is the base unit) */}
        {snapshot && (
          <div className="rates">
            <RateTile cur="ex" valEx={1} note="base unit — always 1 ex" />
            <RateTile cur="div" valEx={d} hist={snapshot.rateHist?.div} note="price history unavailable (refresh data)" />
            <RateTile cur="cha" valEx={ch} hist={snapshot.rateHist?.cha} note="price history unavailable (refresh data)" />
          </div>
        )}

        {/* TOP FLIPS: headline cards */}
        {snapshot && (flips.length > 0 || hasRanges) && (
          <section className="topflips-section">
            <div className="ch" style={{ marginBottom: 12 }}>
              <h2>Top flips</h2>
              <span className="live">live</span>
              <span className="muted" style={{ fontSize: 12 }}>
                {hasRanges
                  ? <>held for every trade this hour (GGG) · ≥ {fmt(minFlowDiv)} div/h traded through both books · ranked by worst-case margin × value traded × persistence · click a card for the breakdown</>
                  : <>no GGG price ranges for this hour — ranked on hourly averages (margin × liquidity × persistence) · click a card for the breakdown</>}
              </span>
              <button className="ghost guide-btn" style={{ marginLeft: 'auto' }} onClick={() => setGuideOpen(true)}>
                <BookIcon /> How to read a flip
              </button>
            </div>
            {flips.length === 0 && (
              <p className="muted" style={{ margin: '0 0 6px', fontSize: 13 }}>
                No flip held for every trade this hour with ≥ {fmt(minFlowDiv)} div of value traded through both books.
                Lower the bar in Scan settings → <i>Top flips: min traded / h</i>, or browse the table below.
              </p>
            )}
            <div className="topflips">
              {flips.map((f) => {
                const open = openFlip === f.name;
                const buy = CUR[f.buyCur], sell = CUR[f.sellCur];
                return (
                  <div key={f.name} className={`flipcard sell-${f.sellCur}${open ? ' open' : ''}`} onClick={() => toggleFlip(f.name)} title="Click for the full breakdown">
                    <div className="fc-top">
                      <ItemIcon icon={f.icon} />
                      <span className="iname">{f.name}</span>
                      <span className="cat">{f.cat || '—'}</span>
                      {f.spark && <Sparkline data={f.spark} w={64} h={20} />}
                      <span className={`chev${open ? ' open' : ''}`} style={{ marginLeft: 'auto' }}>⌄</span>
                    </div>
                    <div className="fc-act">
                      Buy with <b className={buy.cls}>{buy.name}</b> → Sell for <b className={sell.cls}>{sell.name}</b>
                      <span className="twoway ok" title="Two-way liquid — the sell side has stock to fill">✓</span>
                      <SeenBadge o={f} />
                    </div>
                    <div className="fc-big">
                      {f.robust
                        ? <span className="big profit" title="Worst case this hour: bought at the highest price, sold at the lowest (GGG)">+{fmt(f.worstPct, 1)}%</span>
                        : <span className="big profit">+{fmt(f.marginPct)}%</span>}
                      <span className="fc-per num">{fmt(f.perUnit)} <span className="exalted">ex</span>/flip</span>
                    </div>
                    {f.robust && (
                      <div className="fc-real">
                        worst case · held all hour · average <span className="num">+{fmt(f.marginPct)}%</span>
                      </div>
                    )}
                    <div className="fc-real">
                      {f.flowEx != null
                        ? <>≈ <span className="num">{fmt(f.flowEx / d, 2)}</span> <span className="divine">div</span>/h traded through both books · ceiling ≈ <span className="num profit">{fmt(f.realisticTotal, 0)}</span> <span className="exalted">ex</span>/h</>
                        : <>~<span className="num">{fmt(f.vol, 0)}</span> units/h traded · ceiling ≈ <span className="num profit">{fmt(f.realisticTotal, 0)}</span> <span className="exalted">ex</span>/h</>}
                    </div>
                    <div className="fc-small">
                      <span className="num">{fmt(f.ppg * 1000)}</span> /1k gold · <span className="num">{fmt(num(settings.goldPerUnit), 0)}</span> gold/flip
                      {' · '}buy <span className={`num ${buy.cls}`}>{fmt(f.buyValEx)}</span> · sell <span className={`num ${sell.cls}`}>{fmt(f.sellValEx)}</span> <span className="exalted">ex</span>
                    </div>
                    {open && (
                      <div className="fc-expand" onClick={(e) => e.stopPropagation()}>
                        <FlipDetail
                          r={f} d={d} ch={ch} goldPerUnit={num(settings.goldPerUnit)}
                          onSend={() => pickRow(f)} onGuide={() => setGuideOpen(true)}
                        />
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </section>
        )}

        {/* HERO: best flips */}
        <div className="card hero">
          <div className="ch">
            <h2>Best flips to hunt</h2>
            <span className="live">live</span>
            {snapshot && <span className="src">source: {snapshot.source}</span>}
          </div>
          <p className="sub">
            Search, filter and sort the full book across the <b className="exalted">EX</b> / <b className="divine">DIV</b> /{' '}
            <b className="chaos">CHA</b> markets — each flip buys on the cheapest and sells on the richest. Rows marked{' '}
            <span className="pill">implied</span> have no real cross-market edge (≈0%) and are hidden until you toggle them
            on; a <span className="oneway">✗</span> means the sell side has no stock to fill. Click any row for the full
            breakdown, then confirm the live in-game rate in the calculator before you trade.
          </p>

          <div className="controls">
            <input
              className="search" type="text" placeholder="Search item…"
              value={settings.search} onChange={(e) => setField('search', e.target.value)}
            />
            <select value={settings.buyCur} onChange={(e) => setField('buyCur', e.target.value)} title="Buy-side currency">
              <option value="any">Buy: any</option>
              <option value="ex">Buy: EX</option>
              <option value="div">Buy: DIV</option>
              <option value="cha">Buy: CHA</option>
            </select>
            <select value={settings.sellCur} onChange={(e) => setField('sellCur', e.target.value)} title="Sell-side currency">
              <option value="any">Sell: any</option>
              <option value="ex">Sell: EX</option>
              <option value="div">Sell: DIV</option>
              <option value="cha">Sell: CHA</option>
            </select>
            <div className="sortpills">
              <span className={`sortpill${settings.sortKey === 'score' ? ' on' : ''}`} onClick={() => setField('sortKey', 'score')}>Smart score</span>
              <span className={`sortpill${settings.sortKey === 'liq' ? ' on' : ''}`} onClick={() => setField('sortKey', 'liq')}>Liquidity / safety</span>
            </div>
            <div className="slider">
              <label>Min % margin · <span className="num">{fmt(num(settings.minMargin))}</span></label>
              <input type="range" min="0" max="10" step="0.5" value={num(settings.minMargin)} onChange={(e) => setField('minMargin', e.target.value)} />
            </div>
            <div className="slider">
              <label>Min volume/h · <span className="num">{fmt(num(settings.minVol), 0)}</span></label>
              <input type="range" min="0" max="1000" step="10" value={num(settings.minVol)} onChange={(e) => setField('minVol', e.target.value)} />
            </div>
            <label className="implied-toggle">
              <input type="checkbox" checked={settings.showImplied} onChange={(e) => setField('showImplied', e.target.checked)} />
              Show implied
            </label>
            <label className="implied-toggle" title="Only edges that showed up (same direction) in at least half of the recent hourly readings">
              <input type="checkbox" checked={settings.persistentOnly} onChange={(e) => setField('persistentOnly', e.target.checked)} />
              Persistent only
            </label>
            <label className="implied-toggle" title="Only edges that held for every trade this hour (GGG data): buying at the hour's highest price and selling at its lowest still profits, on at least 5 units per book">
              <input type="checkbox" checked={settings.robustOnly} onChange={(e) => setField('robustOnly', e.target.checked)} />
              Robust only
            </label>
          </div>
          <div className="chips" style={{ marginBottom: 14 }}>
            {allCats.length === 0
              ? <span className="muted" style={{ fontSize: 12 }}>—</span>
              : allCats.map((c) => (
                <span key={c} className={`chip${catActive(c) ? ' on' : ''}`} onClick={() => toggleCat(c)}>{c}</span>
              ))}
          </div>

          <div className="scrollx">
            {!snapshot ? (
              <table><tbody><tr><td className="empty">Pulling snapshot…</td></tr></tbody></table>
            ) : view.length === 0 ? (
              <table><tbody><tr><td className="empty">
                {(() => {
                  const why = emptyReasons();
                  return (
                    <>
                      <div>No flips match your filters{why.length ? <>: {why.join(' · ')}</> : null}.</div>
                      <button className="btn sec" style={{ marginTop: 10, width: 'auto', padding: '8px 18px' }} onClick={resetFilters}>Reset filters</button>
                      <div className="muted" style={{ marginTop: 8, fontSize: 12 }}>
                        Or toggle <b style={{ color: 'var(--purple)' }}>Show implied</b> for high-volume targets.
                      </div>
                    </>
                  );
                })()}
              </td></tr></tbody></table>
            ) : (
              <table className="fliptable">
                <thead><tr>
                  <th>#</th><th>Item</th><th>Action</th>
                  {sortTh('Margin %', 'margin')}
                  {sortTh('Profit/flip', 'perUnit')}
                  {sortTh('Vol/h', 'vol')}
                  <th aria-label="expand" />
                </tr></thead>
                <tbody>
                  {view.map((r, i) => {
                    const pc = r.perUnit > 0 ? 'profit' : '';
                    const open = openRow === r.name;
                    return (
                      <React.Fragment key={r.name + i}>
                        <tr className={open ? 'open' : ''} onClick={() => toggleRow(r.name)}>
                          <td className="rank">{i + 1}</td>
                          <td>
                            <ItemIcon icon={r.icon} />
                            <span className="iname">{r.name}</span>
                            <span className="cat">{r.cat || '—'}</span>
                            {!r.hasEdge && <span className="pill">implied</span>}
                          </td>
                          <td>
                            <span className={`dir sell-${r.sellCur}`}>Buy {CUR[r.buyCur].label}→{CUR[r.sellCur].label}</span>
                            {r.hasEdge && (r.twoWay
                              ? <span className="twoway" title="Two-way liquid — the sell side has stock to fill">✓</span>
                              : <span className="oneway" title="One-way — the sell side has no stock; you may not be able to sell back">✗</span>)}
                            {r.hasEdge && <SeenBadge o={r} />}
                          </td>
                          <td className={`num ${pc}`}>
                            {fmt(r.marginPct)}%
                            <WorstLine r={r} />
                          </td>
                          <td className={`num ${pc}`}>{fmt(r.perUnit)} <span className="exalted">ex</span></td>
                          <td className="num">
                            <div className="volcell">
                              <span>{fmt(r.vol, 0)}<span className="vph">/h</span></span>
                              <div className="bar"><i style={{ width: `${Math.max(4, (r.vol / maxVol) * 100)}%`, background: 'var(--purple)' }} /></div>
                            </div>
                          </td>
                          <td className="chevcell"><span className={`chev${open ? ' open' : ''}`}>⌄</span></td>
                        </tr>
                        {open && (
                          <tr className="rowdetail">
                            <td colSpan={7}>
                              <FlipDetail
                                r={r} d={d} ch={ch} goldPerUnit={num(settings.goldPerUnit)}
                                onSend={() => pickRow(r)} onGuide={() => setGuideOpen(true)}
                              />
                            </td>
                          </tr>
                        )}
                      </React.Fragment>
                    );
                  })}
                </tbody>
              </table>
            )}
          </div>
        </div>

        {/* CALCULATOR + SETTINGS */}
        <div className="grid">
          <div className="card">
            <div className="ch"><h2>Live flip calculator</h2></div>
            <p className="sub">Enter the rates you read in-game. This is your source of truth — instant, offline, gold-aware. Leave the Chaos row blank for a plain Ex/Div flip.</p>
            <div className="r2">
              <Field label="1 Divine = ? Exalted" value={settings.cDiv} onChange={(v) => setField('cDiv', v)} />
              <Field label="Units to flip" value={settings.cUnits} onChange={(v) => setField('cUnits', v)} />
            </div>
            <div className="r2">
              <Field label="Item price in Exalted" labelClass="exalted" value={settings.cIE} onChange={(v) => setField('cIE', v)} />
              <Field label="Item price in Divine" labelClass="divine" value={settings.cID} onChange={(v) => setField('cID', v)} />
            </div>
            <div className="r2">
              <Field label="1 Chaos = ? Exalted" labelClass="chaos" value={settings.cCha} onChange={(v) => setField('cCha', v)} />
              <Field label="Item price in Chaos (optional)" labelClass="chaos" value={settings.cICha} onChange={(v) => setField('cICha', v)} />
            </div>
            {calc ? (
              <div className="verdict">
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10 }}>
                  <div className={`verbig ${calc.perUnit > 0 ? 'profit' : 'loss'}`}>
                    {calc.marginPct > 0 ? '+' : ''}{fmt(calc.marginPct)}%
                    <span className="muted" style={{ fontSize: 14, fontWeight: 500 }}> / loop</span>
                  </div>
                  <span className={`dir sell-${calc.sellCur}`}>{CUR[calc.buyCur].label} → Item → {CUR[calc.sellCur].label}</span>
                </div>
                <p style={{ margin: '10px 0 14px', fontSize: 13.5 }}>
                  Buy item with <b className={CUR[calc.buyCur].cls}>{CUR[calc.buyCur].name}</b> → sell for{' '}
                  <b className={CUR[calc.sellCur].cls}>{CUR[calc.sellCur].name}</b> → convert back to Exalted
                </p>
                {calc.vals.ex != null && <KV k="Value via Exalted market"><span className="num">{fmt(calc.vals.ex)} <span className="exalted">ex</span></span></KV>}
                {calc.vals.div != null && <KV k="Value via Divine market"><span className="num">{fmt(calc.vals.div)} <span className="exalted">ex</span> <span className="muted">({fmt(num(settings.cID), 3)} div)</span></span></KV>}
                {calc.vals.cha != null && <KV k="Value via Chaos market"><span className="num">{fmt(calc.vals.cha)} <span className="exalted">ex</span> <span className="muted">({fmt(num(settings.cICha), 3)} cha)</span></span></KV>}
                <KV k="Profit / unit (pre-gold)"><span className={`num ${calc.perUnit > 0 ? 'profit' : 'loss'}`}>{fmt(calc.perUnit)} ex</span></KV>
                <KV k={`Gross profit · ${fmt(calc.units, 0)} units`}><span className={`num ${calc.perUnit > 0 ? 'profit' : 'loss'}`}>{fmt(calc.grossTotal)} ex ({fmt(calc.grossTotal / calc.dd, 2)} div)</span></KV>
                <KV k="Est. gold cost"><span className="num">{fmt(calc.goldTotal, 0)} gold</span></KV>
                <KV k="Profit / 1000 gold"><span className={`num ${calc.perUnit > 0 ? 'profit' : 'loss'}`}>{fmt(calc.profitPerGold * 1000)} ex</span></KV>
                {calc.marginPct < 1 && (
                  <p className="muted" style={{ fontSize: 12, marginTop: 12 }}>
                    ⚠ Thin margin — spread, rounding &amp; gold can erase it. Re-check the live rates.
                  </p>
                )}
              </div>
            ) : (
              <div className="verdict"><span className="loss">Enter the Divine rate and both item prices.</span></div>
            )}
          </div>

          <div>
            <div className="card" style={{ marginBottom: 16 }}>
              <div className="ch"><h2>Your capital</h2></div>
              <div className="r2">
                <Field label="Divine orbs" labelClass="divine" value={settings.capDiv} onChange={(v) => setField('capDiv', v)} />
                <Field label="Exalted orbs" labelClass="exalted" value={settings.capEx} onChange={(v) => setField('capEx', v)} />
              </div>
              <p className="sub" style={{ margin: '10px 0 0' }}>
                Rankings assume unlimited capital. These only drive the “units / total @ capital” figures shown when you expand a flip.
              </p>
            </div>

            <div className="card" style={{ marginBottom: 16 }}>
              <div className="ch"><h2>Gold model</h2></div>
              <Field label="Gold per unit traded (per loop)" value={settings.goldPerUnit} onChange={(v) => setField('goldPerUnit', v)} />
              <details>
                <summary>Calibrate from a real trade</summary>
                <div className="r2" style={{ marginTop: 8 }}>
                  <div><label>Units traded</label><input type="number" placeholder="50" value={calUnits} onChange={(e) => setCalUnits(e.target.value)} /></div>
                  <div><label>Gold it cost</label><input type="number" placeholder="17500" value={calGold} onChange={(e) => setCalGold(e.target.value)} /></div>
                </div>
                <button className="btn sec" style={{ marginTop: 10 }} onClick={calibrate}>Set gold/unit</button>
              </details>
            </div>

            <div className="card">
              <div className="ch"><h2>Scan settings</h2></div>
              <label>League (Live Worker query · committed snapshot is always the active league)</label>
              <select value={settings.league} onChange={(e) => pickLeague(e.target.value)}>
                <option value="">Auto — active league{activeLeague ? ` (${activeLeague})` : ''}</option>
                {leagueOptions.map((l) => <option key={l} value={l}>{l}</option>)}
              </select>
              <label>Live Worker URL (VITE_LIVE_URL override)</label>
              <input placeholder="https://divineflip-proxy.<you>.workers.dev" value={settings.liveUrl} onChange={(e) => setField('liveUrl', e.target.value)} />
              <div className="r2">
                <Field label="Min % margin" value={settings.minMargin} onChange={(v) => setField('minMargin', v)} step="0.5" />
                <Field label="Min volume" value={settings.minVol} onChange={(v) => setField('minVol', v)} step="10" />
              </div>
              <Field
                label="Top flips: min traded / h (div, through both books)"
                value={settings.topMinFlowDiv} onChange={(v) => setField('topMinFlowDiv', v)} step="0.5"
              />
              <p className="sub" style={{ margin: '10px 0 0' }}>
                Search, direction, category and the min sliders live in the “Best flips to hunt” controls bar above.
              </p>
              <details style={{ marginTop: 12 }}>
                <summary>Diagnostics / manual paste</summary>
                {snapshot && (
                  <pre style={{ marginTop: 8 }}>
{`source:   ${snapshot.source}   schema: ${snapshot.schema ?? 'v2'}   realm: ${snapshot.realm ?? 'poe2'}
league:   ${snapshot.league}
divine:   ${snapshot.divinePrice} ex   chaos: ${snapshot.chaosPrice} ex
market:   ${snapshot.epoch ? new Date(snapshot.epoch * 1000).toISOString() : '—'}${age ? ` (${age.label})` : ''}
fetched:  ${snapshot.updated}
items:    ${snapshot.items.length}   with persistence: ${snapshot.items.filter((i) => i.seen).length}   with GGG range: ${snapshot.items.filter((i) => i.band).length}
ggg:      ${snapshot.ggg ? `${new Date(snapshot.ggg.hour * 1000).toISOString().slice(11, 16)} UTC · ${snapshot.ggg.markets} markets · ${snapshot.ggg.mapped} items matched` : 'none (Live data newer than the last pipeline run, or GGG unavailable)'}
warnings: ${(snapshot.warnings || []).join(' | ') || 'none'}
sample:   ${JSON.stringify(snapshot.items[0] || {}, null, 0)}`}
                  </pre>
                )}
                <p className="sub" style={{ margin: '8px 0' }}>
                  Paste a DivineFlip snapshot, or a raw poe2scout currency JSON, and Parse.
                </p>
                <textarea placeholder="paste JSON…" value={rawJson} onChange={(e) => setRawJson(e.target.value)} />
                <button className="btn sec" style={{ marginTop: 8 }} onClick={parsePasted}>Parse pasted JSON</button>
              </details>
            </div>
          </div>
        </div>

        <div className="foot">
          DivineFlip · personal analysis tool · data via <a href="https://poe2scout.com" target="_blank" rel="noopener noreferrer">poe2scout</a>.<br />
          Not affiliated with or endorsed by Grinding Gear Games. The live in-game rate in the calculator is always the source of truth.
        </div>
      </div>

      <GuideDrawer open={guideOpen} onClose={() => setGuideOpen(false)} />
    </>
  );
}

function Stat({ label, children, small }) {
  return (
    <div className="stat">
      <div className="lbl">{label}</div>
      <div className="val" style={small ? { fontSize: 13 } : undefined}>{children}</div>
    </div>
  );
}
function Field({ label, labelClass, value, onChange, step }) {
  return (
    <div>
      <label className={labelClass}>{label}</label>
      <input type="number" step={step} value={value} onChange={(e) => onChange(e.target.value)} />
    </div>
  );
}
function KV({ k, children }) {
  return <div className="kv"><span className="k">{k}</span>{children}</div>;
}
// One-line multi-unit rate, e.g. "200 ex · 9.1 cha". parts = [[value, unit, colorClass]|null, ...]
function Rate({ parts }) {
  const items = parts.filter(Boolean);
  return (
    <>
      {items.map(([val, unit, cls], i) => (
        <React.Fragment key={unit}>
          {i > 0 && <span className="faint" style={{ fontSize: 11 }}>{' · '}</span>}
          <span className={`num ${cls}`}>{val}</span>{' '}
          <span className={cls} style={{ fontSize: 11 }}>{unit}</span>
        </React.Fragment>
      ))}
    </>
  );
}
// Rate-history windows. Schema v3 ships each window as its own series ({ '7d':[...], ... });
// older snapshots shipped one hourly array that we slice (n = hours).
const RATE_WINDOWS = [{ label: '7d', n: 168 }, { label: '1d', n: 24 }, { label: '6h', n: 6 }];
const windowSeries = (hist, w) =>
  Array.isArray(hist) ? hist.slice(-w.n) : (hist && Array.isArray(hist[w.label]) ? hist[w.label] : []);

// One timeframe: label, % change over the window, and a mini price sparkline.
function MiniChart({ label, data }) {
  const chg = data.length > 1 ? (data[data.length - 1] / data[0] - 1) * 100 : 0;
  return (
    <div className="rt-chart">
      <div className="rt-chart-top">
        <span className="rt-tf">{label}</span>
        <span className={`rt-chg num ${chg >= 0 ? 'profit' : 'loss'}`}>{chg >= 0 ? '+' : ''}{fmt(chg, 1)}%</span>
      </div>
      <Sparkline data={data} w={86} h={26} />
    </div>
  );
}

// Base-currency tile: value in exalted + 7d / 1d / 6h price-history graphs (hourly source).
function RateTile({ cur, valEx, hist, note }) {
  const c = CUR[cur];
  const has = RATE_WINDOWS.some((w) => windowSeries(hist, w).length > 1);
  return (
    <div className={`rate-tile sell-${cur}`}>
      <div className="rt-head">
        <span className={`rt-name ${c.cls}`}>1 {c.name}</span>
        <span className="rt-val num">
          {valEx === 1 ? '1.00' : fmt(valEx, valEx < 10 ? 2 : 0)} <span className="exalted">ex</span>
        </span>
      </div>
      {has ? (
        <div className="rt-charts">
          {RATE_WINDOWS.map((w) => {
            const data = windowSeries(hist, w);
            return data.length > 1 ? <MiniChart key={w.label} label={w.label} data={data} /> : null;
          })}
        </div>
      ) : (
        <div className="rt-note muted">{note || 'history unavailable'}</div>
      )}
    </div>
  );
}

// Shared expanded detail: the full number breakdown + a plain-English explainer.
// Used by both the TOP FLIPS cards and the "Best flips to hunt" table rows.
function FlipDetail({ r, d, ch, goldPerUnit, onSend, onGuide }) {
  const pc = r.perUnit > 0 ? 'profit' : '';
  const buy = CUR[r.buyCur], sell = CUR[r.sellCur];
  const buyPrice = r.buyValEx; // ex you pay for one unit on the cheap book
  const sellPrice = r.sellValEx; // ex one unit is worth on the rich book
  // Per-market value-in-ex (only the markets this item actually has a book on).
  const markets = [
    { cur: 'ex', valEx: r.ex, native: r.ex, unit: 'ex' },
    { cur: 'div', valEx: r.div != null ? r.div * d : null, native: r.div, unit: 'div' },
    { cur: 'cha', valEx: r.cha != null ? r.cha * ch : null, native: r.cha, unit: 'cha' },
  ].filter((m) => m.valEx != null);
  // Step-by-step playbook amounts (per 1 item; you start and end holding the SELL currency).
  const CUR_EX = { ex: 1, div: d, cha: ch }; // 1 unit of each currency, in exalted
  const NATIVE = { ex: r.ex, div: r.div, cha: r.cha }; // item's price in each currency
  const buyN = NATIVE[r.buyCur]; // buy-currency paid per 1 item
  const sellN = NATIVE[r.sellCur]; // sell-currency received per 1 item
  // The Currency Exchange only accepts integer "give : get" ratios and trades whole orbs/items,
  // so a per-1-item plan is unexecutable when prices are sub-orb (buy 0.1 ex, sell 1.3 cha).
  // Quote the loop in whole lots: `lot` items priced as round buy/sell-currency totals.
  const lot = lotSize(buyN, sellN);
  const buyLot = Math.round(lot * buyN); // whole buy-currency given per lot
  const sellLot = Math.round(lot * sellN); // whole sell-currency received per lot
  const sellEx = CUR_EX[r.sellCur] || 0; // 1 sell-currency, in ex
  const buyEx = CUR_EX[r.buyCur] || 0; // 1 buy-currency, in ex
  const netLotEx = r.perUnit * lot; // ex profit per lot (matches perUnit exactly)
  const netLot = sellEx ? netLotEx / sellEx : null; // ...expressed in the sell currency you keep
  const goldPerLot = goldPerUnit * lot;
  const capLots = Math.floor((r.units || 0) / lot); // whole lots you can run now (depth-capped via r.units)
  const runLots = Math.max(1, capLots);
  const buyRun = buyLot * runLots; // total buy-currency to stock for the run (whole)
  const buyRunEx = buyRun * buyEx; // its exalted value (shown when buying with non-ex)
  const stop = (fn) => (e) => { e.stopPropagation(); fn(); };
  return (
    <div className="fd">
      <div className="rd-grid">
        {markets.map((m) => (
          <KV key={m.cur} k={<>Value via <b className={CUR[m.cur].cls}>{CUR[m.cur].label}</b> market{m.cur === r.buyCur ? ' · buy' : m.cur === r.sellCur ? ' · sell' : ''}</>}>
            <span className="num">{fmt(m.valEx)} <span className="exalted">ex</span>{m.cur !== 'ex' && <span className="muted"> ({fmt(m.native, 3)} {m.unit})</span>}</span>
          </KV>
        ))}
        <KV k="Profit / unit"><span className={`num ${pc}`}>{fmt(r.perUnit)} ex</span></KV>
        <KV k={`Hourly ceiling · all ~${fmt(r.vol, 0)} units/h`}><span className={`num ${pc}`}>{fmt(r.realisticTotal, 0)} ex/h</span></KV>
        <KV k="Profit / 1000 gold"><span className={`num ${pc}`}>{fmt(r.ppg * 1000)} ex</span></KV>
        <KV k="Gold for 1 h of flow"><span className="num">{fmt(goldPerUnit * r.vol, 0)} gold</span></KV>
        <KV k="Traded / hour (thinner book)"><span className="num">{fmt(r.vol, 0)}/h</span></KV>
        <KV k="Two-way liquidity">{r.twoWay
          ? <span className="num profit">✓ {fmt(r.recvVol, 0)}/h</span>
          : <span className="num loss">✗ one-way</span>}</KV>
        <KV k="Persistence">{r.seenOf != null
          ? <span className={`num ${r.persist >= 0.5 ? 'profit' : 'loss'}`}>{fmt(r.seenN, 0)} of last {fmt(r.seenOf, 0)} readings</span>
          : <span className="num muted">— (needs ≥ 2 hourly readings)</span>}</KV>
        <KV k="Worst case this hour (GGG)">{r.worstPct != null
          ? <span className={`num ${r.robust ? 'profit' : r.robust === false ? 'loss' : ''}`}>
            {r.worstPct > 0 ? '+' : ''}{fmt(r.worstPct, 1)}% · {r.robust ? 'held all hour' : r.robust === false ? 'ranges overlap' : 'too few trades'}
          </span>
          : <span className="num muted">— (no GGG range for this hour)</span>}</KV>
        {r.buyBand && r.sellBand && (
          <KV k="Range this hour · buy / sell book">
            <span className="num">
              {fmt(r.buyBand[0], 4)}–{fmt(r.buyBand[1], 4)} <span className={buy.cls}>{buy.label}</span>
              {' / '}{fmt(r.sellBand[0], 4)}–{fmt(r.sellBand[1], 4)} <span className={sell.cls}>{sell.label}</span>
            </span>
          </KV>
        )}
        <KV k="Units @ your capital"><span className="num">{fmt(r.units, 0)}</span></KV>
        <KV k="Total @ your capital"><span className={`num ${pc}`}>{fmt(r.totalProfit, 0)} ex</span></KV>
      </div>

      {r.hasEdge && (
        <div className="playbook">
          <div className="plain-h">
            How to run this loop — you start &amp; end holding <b className={sell.cls}>{sell.name}</b>
            {lot > 1 && <span className="muted"> · trade in whole lots of {fmt(lot, 0)}</span>}
          </div>
          <ol className="steps">
            <li>
              <span className="step-n">1</span>
              Stock up: convert some <b className={sell.cls}>{sell.name}</b> into{' '}
              <span className={`num ${buy.cls}`}>{fmt(buyRun, 0)}</span> <b className={buy.cls}>{buy.name}</b>
              {r.buyCur !== 'ex' && <span className="muted"> (≈{fmt(buyRunEx, 0)} ex)</span>}
              <span className="muted"> — funds {fmt(runLots, 0)} {runLots === 1 ? 'lot' : 'lots'}</span>
            </li>
            <li>
              <span className="step-n">2</span>
              Buy order&nbsp;
              <span className="ratio">
                <span className={`num ${buy.cls}`}>{fmt(buyLot, 0)}</span> {buy.label} : <span className="num">{fmt(lot, 0)}</span> {r.name}
              </span>
              <span className="muted"> — give {buy.name}, get {fmt(lot, 0)} {r.name}</span>
            </li>
            <li>
              <span className="step-n">3</span>
              Sell order&nbsp;
              <span className="ratio">
                <span className="num">{fmt(lot, 0)}</span> {r.name} : <span className={`num ${sell.cls}`}>{fmt(sellLot, 0)}</span> {sell.label}
              </span>
              <span className="muted"> — give {fmt(lot, 0)} {r.name}, get {sell.name}</span>
            </li>
            <li className="step-result">
              <span className="step-n">✓</span>
              Net <span className="num profit">+{fmt(netLot)}</span> <b className={sell.cls}>{sell.name}</b>
              <span className="muted"> (≈{fmt(netLotEx)} ex)</span> per lot of {fmt(lot, 0)}, minus ~<span className="num">{fmt(goldPerLot, 0)}</span> gold in fees
            </li>
          </ol>
          <div className="pb-scale muted">
            At your capital: ~<span className="num">{fmt(r.units, 0)}</span> units (~<span className="num">{fmt(capLots, 0)}</span> lots) → ~<span className="num profit">{fmt(r.totalProfit, 0)}</span> ex
            for ~<span className="num">{fmt(goldPerUnit * r.units, 0)}</span> gold. The whole market trades ~{fmt(r.vol, 0)} units/h on the thinner book — capturing
            all of it would be ≈ <span className="num profit">{fmt(r.realisticTotal, 0)}</span> ex/h; you'll realistically get a fraction.
          </div>
        </div>
      )}

      {r.spark && (
        <div className="fd-spark">
          <span className="plain-h">7-day price (ex)</span>
          <Sparkline data={r.spark} w={180} h={36} />
          <span className="muted" style={{ fontSize: 11 }}>{fmt(r.spark[0])} → {fmt(r.spark[r.spark.length - 1])} ex</span>
        </div>
      )}

      <div className="plain">
        <div className="plain-h">What these numbers mean</div>
        <ul>
          <li>
            <b>The play:</b> buy 1 <b>{r.name}</b> on the <b className={buy.cls}>{buy.name}</b> market
            for ~<span className="num">{fmt(buyPrice)}</span> ex, then sell it on the <b className={sell.cls}>{sell.name}</b>{' '}
            market for ~<span className="num">{fmt(sellPrice)}</span> ex. You keep the gap.
          </li>
          <li>
            <b>Two-way liquidity {r.twoWay ? '✓' : '✗'}</b> — {r.twoWay
              ? <>the <b className={sell.cls}>{sell.name}</b> book has real stock ({fmt(r.recvStock)}) and volume ({fmt(r.recvVol, 0)}) to sell into, so the loop actually closes.</>
              : <>the <b className={sell.cls}>{sell.name}</b> book shows little/no stock to sell into — this edge may be <i>one-way</i> (you can buy but not sell back). Treat it with caution.</>}
          </li>
          <li><b>Margin {fmt(r.marginPct)}%</b> — your pile of ex grows this much every time you complete one full loop (before gold fees).</li>
          <li><b>Profit/flip {fmt(r.perUnit)} ex</b> — what you net for pushing a single unit through the loop.</li>
          <li><b>Volume {fmt(r.vol, 0)}/h</b> — units traded in the last hour on the thinner of the two books. Higher = your buy/sell orders actually get filled; low volume = you may sit unfilled.</li>
          <li><b>Hourly ceiling {fmt(r.realisticTotal, 0)} ex/h</b> — profit <i>if</i> you captured every one of the ~{fmt(r.vol, 0)} units the market trades per hour. Other traders share that flow and prices move — treat it as a ceiling, not a promise.</li>
          {r.seenOf != null && (
            <li><b>Persistence {fmt(r.seenN, 0)}/{fmt(r.seenOf, 0)}</b> — the same {buy.label}→{sell.label} gap showed up in {fmt(r.seenN, 0)} of the last {fmt(r.seenOf, 0)} hourly readings. poe2scout prices are hourly averages per book, so a one-off gap is often noise; a recurring one is more likely a real, repeatable edge.</li>
          )}
          {r.worstPct != null && r.buyBand && r.sellBand && (
            <li>
              <b>Worst case {r.worstPct > 0 ? '+' : ''}{fmt(r.worstPct, 1)}%</b> — GGG's own data shows the price range of every trade this hour:
              one {r.name} went for {fmt(r.buyBand[0], 4)}–{fmt(r.buyBand[1], 4)} {buy.label} on the <b className={buy.cls}>{buy.name}</b> book
              and {fmt(r.sellBand[0], 4)}–{fmt(r.sellBand[1], 4)} {sell.label} on the <b className={sell.cls}>{sell.name}</b> book.{' '}
              {r.robust
                ? 'Even buying at the highest and selling at the lowest of those prices made money, so the gap held all hour — not just on the averages.'
                : r.robust === false
                  ? 'At the worst of those prices this loop loses money: the average edge may simply not be there when you trade.'
                  : 'Fewer than 5 units traded on one of the books — too few trades to judge the range.'}
            </li>
          )}
          <li><b>Profit / 1000 gold {fmt(r.ppg * 1000)} ex</b> — the exchange charges gold per trade; this is the ex you earn per 1,000 gold of fees. Higher = more gold-efficient.</li>
          <li><b>@ your capital</b> — with the orbs you entered in Settings → Your capital you can run ~<span className="num">{fmt(r.units, 0)}</span> loops now for ~<span className="num">{fmt(r.totalProfit, 0)}</span> ex. This is just a personal figure — it never affects the ranking.</li>
        </ul>
        <p className="plain-warn">⚠ These are hourly-average prices and the reading can be over an hour old. Confirm both live rates in the calculator before you trade.</p>
      </div>

      <div className="rd-actions">
        <button className="btn sec" onClick={stop(onSend)}>Send to calculator</button>
        <button className="btn sec" onClick={stop(onGuide)}>How to read this →</button>
      </div>
    </div>
  );
}

// Right-hand slideout: a worked example of how to read & act on a flip, using the
// Omen of Light numbers from the screenshot. Static, illustrative data on purpose.
function GuideDrawer({ open, onClose }) {
  const EX = [
    ['Action', 'Buy Ex→Div'],
    ['Margin %', '17.02%'],
    ['Profit / flip', '200.8 ex'],
    ['Vol/h', '1,471'],
    ['Persistence', '5 of last 6 readings'],
    ['Worst case this hour (GGG)', '+6.4% · held all hour'],
    ['Value via Exalted market', '1,179.83 ex'],
    ['Value via Divine market', '1,380.63 ex (6.888 div)'],
    ['Profit / unit', '200.8 ex'],
    ['Hourly ceiling · all ~1,471 units/h', '295,379 ex/h'],
    ['Profit / 1000 gold', '573.72 ex'],
    ['Gold for 1 h of flow', '514,850 gold'],
    ['Units @ your capital', '5'],
    ['Total @ your capital', '1,004 ex'],
  ];
  return (
    <>
      <div className={`drawer-backdrop${open ? ' open' : ''}`} onClick={onClose} />
      <aside className={`drawer${open ? ' open' : ''}`} role="dialog" aria-modal="true" aria-label="How to read a flip" aria-hidden={!open}>
        <div className="drawer-head">
          <h2>How to read a flip</h2>
          <button className="drawer-close" onClick={onClose} aria-label="Close guide">✕</button>
        </div>
        <div className="drawer-body">
          <div className="guide-note">
            <b>Worked example — Omen of Light.</b> The numbers below are <b>illustrative example data</b> (not a live quote).
            Your real values will differ — and are usually smaller — but the way you read and act on them is exactly the same.
          </div>

          <h3>1 · Why the edge exists</h3>
          <p>
            The in-game Currency Exchange runs a <b>separate order book for every pair</b>. So one item has a price vs{' '}
            <b className="exalted">Exalted</b>, vs <b className="divine">Divine</b> <i>and</i> vs <b className="chaos">Chaos</b> —
            each can drift apart. DivineFlip compares all three and picks the play that <b>buys on the cheapest market and
            sells on the richest</b>; that gap is the whole game.
          </p>
          <p>
            One catch: a price gap is only tradeable if the market you sell <i>into</i> actually has currency on offer. A{' '}
            <span className="twoway">✓</span> means the sell side is <b>two-way liquid</b> (real stock + volume to fill your
            order); a <span className="oneway">✗</span> means it's <b>one-way</b> — you could buy but get stuck unable to sell
            back. Top flips only ever show two-way edges.
          </p>

          <h3>2 · The example row</h3>
          <div className="guide-row">
            {EX.map(([k, v]) => (
              <div className="kv" key={k}><span className="k">{k}</span><span className="num">{v}</span></div>
            ))}
          </div>

          <h3>3 · What each number tells you</h3>
          <ul className="guide-list">
            <li><b>Action — Buy Ex→Div.</b> The loop direction. Here: spend <b className="exalted">Exalted</b> to buy the Omen, sell the Omen for <b className="divine">Divine</b>, convert that Divine back to Exalted. (A <span className="dir rev">Buy Div→Ex</span> row runs the opposite way.)</li>
            <li><b>Value via Exalted market — 1,179.83 ex.</b> What one Omen costs on the Exalted book. This is your <b>buy price</b>.</li>
            <li><b>Value via Divine market — 1,380.63 ex (6.888 div).</b> What one Omen is worth on the Divine book, shown in ex. This is your effective <b>sell price</b> after converting the Divine back to Exalted.</li>
            <li><b>Margin % — 17.02%.</b> The sell value is 17% above the buy cost, so your ex stack grows ~17% per completed loop (before gold).</li>
            <li><b>Profit / flip — 200.8 ex.</b> The ex you net on a single unit: 1,380.63 − 1,179.83.</li>
            <li><b>Vol/h — 1,471.</b> Units traded in the last hour on the thinner book. High volume = your orders fill fast; thin volume = you may not get filled at the shown price.</li>
            <li><b>Persistence — 5 of last 6 readings.</b> poe2scout publishes one hourly <i>average</i> per book, so a gap seen once can be timing noise. The same-direction gap recurring hour after hour is the signal you want. Top flips hide edges seen in fewer than half of the recent readings.</li>
            <li><b>Worst case this hour — +6.4% · held all hour.</b> From GGG's own Currency Exchange data, which records the lowest and highest price traded on every book each hour. The worst case buys at the hour's <i>highest</i> price on the buy book and sells at its <i>lowest</i> on the sell book. Positive on at least 5 units per book = the gap held for every trade that hour (<b>Robust only</b> shows just these). <b>Top flips</b> only ever shows such flips with at least 1 Divine of value traded per hour through both books (adjustable in Scan settings), ranked by worst case × value traded × persistence — the big number on a card is the worst case. “Ranges overlap” = at the worst prices the loop loses — the average edge may not be there when you trade. Also shown under the margin in the table.</li>
            <li><b>Hourly ceiling — 295,379 ex/h.</b> Profit if you captured the <i>entire</i> hourly flow (200.8 × 1,471). A ceiling — other traders share that flow and prices move as you trade.</li>
            <li><b>Profit / 1000 gold — 573.72 ex.</b> The exchange burns gold per trade. This is your ex earned per 1,000 gold of fees — a gold-efficiency score.</li>
            <li><b>Gold for 1 h of flow — 514,850 gold.</b> The gold you'd spend in fees to flip all ~1,471 units. Make sure you actually have the gold.</li>
            <li><b>Units / Total @ your capital — 5 · 1,004 ex.</b> Based on the orbs you typed into Settings → Your capital: how many loops you can afford <i>right now</i> and the ex that yields. Purely personal — it never changes the ranking.</li>
          </ul>

          <h3>4 · How to actually trade it</h3>
          <ol className="guide-list">
            <li>Open the in-game <b>Currency Exchange</b> and find the item.</li>
            <li><b>Confirm both live rates yourself</b> and punch them into DivineFlip's calculator — the data are hourly averages and can be over an hour old, so the live rate is the only source of truth.</li>
            <li>If the edge still holds, run the loop in the shown direction: buy on the cheap book → sell on the rich book → convert back.</li>
            <li><b>Start small</b> to confirm your orders actually fill, then scale up while the gap and the volume hold.</li>
            <li>Re-check often. Arbitrage gaps close fast as others trade the same edge.</li>
          </ol>

          <div className="guide-note">
            ⚠ <b>Reminder:</b> these figures are an example for illustration only. Trade on your own freshly-confirmed numbers, mind the gold cost, and never assume you can clear the whole book.
          </div>
        </div>
      </aside>
    </>
  );
}
