// src/lib/arb.js
//
// Core triangular-arbitrage math.
//
// Unit of account = Exalted (E). An item is observed on up to three independent order
// books — Exalted, Divine and Chaos — so it carries a (possibly different) exalted value
// via each: valEx = ex, valDiv = div * divinePrice, valCha = cha * chaosPrice. The best
// loop buys the item on the CHEAPEST market and sells it on the RICHEST; the gap is the
// triangular arbitrage edge. A loop is only real if the SELL (receive) side is two-way
// liquid — otherwise you can buy but never sell back (the "Verisium" false positive).
//
// analyze() is the original 2-market (ex/div) helper, kept byte-compatible for the
// calculator. bestLoop() is the N-market generalization.

const CURRENCIES = ['ex', 'div', 'cha'];

/**
 * Original Ex<->item<->Div edge. UNCHANGED — the live calculator depends on this exact
 * shape. d = ex per divine, iE = item's exalted price, pItemDiv = item's divine price,
 * iDx = pItemDiv * d = item's value via the Divine market.
 *
 *   forward (iDx > iE)  => loop Ex  -> buy Item -> sell for Div -> convert to Ex
 *   reverse (iDx < iE)  => loop Div -> buy Item -> sell for Ex
 *
 * @param {number} d            exalted per divine
 * @param {number} iE           item's price in exalted
 * @param {number} pItemDiv     item's price in divine
 * @param {number} [units=1]    units flipped per loop
 * @param {number} [goldPerUnit=0] modelled gold fee per unit
 */
export function analyze(d, iE, pItemDiv, units = 1, goldPerUnit = 0) {
  const iDx = pItemDiv * d;
  const high = Math.max(iE, iDx);
  const low = Math.min(iE, iDx);
  const perUnit = high - low;
  const marginPct = low > 0 ? (perUnit / low) * 100 : 0;
  const forward = iDx > iE;
  const grossTotal = perUnit * units;
  const goldTotal = goldPerUnit * units;
  return {
    iE,
    iDx,
    d,
    pItemDiv,
    perUnit,
    marginPct,
    forward,
    units,
    grossTotal,
    goldTotal,
    profitPerGold: goldTotal > 0 ? grossTotal / goldTotal : 0,
  };
}

/**
 * Value-in-exalted of an item via each market it has a book on.
 * @returns {{ex:?number, div:?number, cha:?number}} null where the item has no book.
 */
export function valuesInEx(item, { divinePrice = 0, chaosPrice = 0 } = {}) {
  return {
    ex: item.ex > 0 ? item.ex : null,
    div: item.div > 0 && divinePrice ? item.div * divinePrice : null,
    cha: item.cha > 0 && chaosPrice ? item.cha * chaosPrice : null,
  };
}

/**
 * Generalize the 2-market (ex/div) edge to N markets over {ex, div, cha}: buy on the
 * cheapest market, sell on the richest. The sell (receive) side must be two-way liquid.
 *
 * @param {{ex:?number, div:?number, cha:?number, liq?:object}} item
 * @param {{divinePrice:number, chaosPrice:number}} rates
 * @param {{minRecvVol?:number, minRecvStock?:number, exFloor?:number}} [opts]
 * @returns {{buyCur, sellCur, buyValEx, sellValEx, perUnit, marginPct, twoWay,
 *           recvStock, recvVol, vals} | null}  null when fewer than 2 tradeable markets.
 */
export function bestLoop(
  item,
  { divinePrice = 0, chaosPrice = 0 } = {},
  { minRecvVol = 5, minRecvStock = 0, exFloor = 0.05 } = {},
) {
  const vals = valuesInEx(item, { divinePrice, chaosPrice });
  // Markets with a usable price above the rounding-artifact floor.
  const markets = CURRENCIES.filter((c) => vals[c] != null && vals[c] >= exFloor);
  if (markets.length < 2) return null;

  let buyCur = markets[0];
  let sellCur = markets[0];
  for (const c of markets) {
    if (vals[c] < vals[buyCur]) buyCur = c;
    if (vals[c] > vals[sellCur]) sellCur = c;
  }
  if (buyCur === sellCur) return null;

  const buyValEx = vals[buyCur];
  const sellValEx = vals[sellCur];
  const perUnit = sellValEx - buyValEx;
  const marginPct = buyValEx > 0 ? (perUnit / buyValEx) * 100 : 0;

  // Two-way liquidity: you can always add a buy order against existing stock on the cheap
  // book; the risk is the rich book has no counter-currency stock to sell INTO. Check the
  // receive side (liq[sellCur]). Missing liq => unknown => treat as one-way (conservative).
  const recv = (item.liq && item.liq[sellCur]) || null;
  const recvStock = recv ? recv.s ?? 0 : 0;
  const recvVol = recv ? recv.v ?? 0 : 0;
  const twoWay = !!recv && recvStock > minRecvStock && recvVol >= minRecvVol;

  return { buyCur, sellCur, buyValEx, sellValEx, perUnit, marginPct, twoWay, recvStock, recvVol, vals };
}

/** Units a book must trade in the hour before its price range means anything (1 trade = a point). */
export const ROBUST_MIN_UNITS = 5;

/**
 * Worst case of a loop over the hour, from GGG's per-book price range (item.band[cur] =
 * [lowest, highest, units] price in that currency): buy at the hour's HIGHEST price on the buy
 * book, sell at its LOWEST on the sell book, convert at the hourly average rate. worstPct > 0
 * means the gap held for every trade that hour — not just on the averages.
 *
 * @returns {{worstPct: ?number, robust: ?boolean}}  robust: true = held all hour on enough
 *   trades; false = the ranges overlap (worst case is a loss); null = no range / too few trades.
 */
export function worstCase(item, loop, { divinePrice = 0, chaosPrice = 0 } = {}, { minUnits = ROBUST_MIN_UNITS } = {}) {
  const none = { worstPct: null, robust: null };
  if (!loop || !item || !item.band) return none;
  const buy = item.band[loop.buyCur];
  const sell = item.band[loop.sellCur];
  if (!Array.isArray(buy) || !Array.isArray(sell)) return none;
  const rate = { ex: 1, div: divinePrice, cha: chaosPrice };
  const buyHi = buy[1] * rate[loop.buyCur];
  const sellLo = sell[0] * rate[loop.sellCur];
  if (!(buyHi > 0 && sellLo > 0)) return none;
  const worstPct = (sellLo / buyHi - 1) * 100;
  if (worstPct <= 0) return { worstPct, robust: false };
  const enough = (buy[2] || 0) >= minUnits && (sell[2] || 0) >= minUnits;
  return { worstPct, robust: enough ? true : null };
}

/**
 * Smallest whole-number lot for a flip. In-game the Currency Exchange only accepts integer
 * "give : get" ratios and trades whole orbs/items, so a per-1-item plan with sub-orb prices
 * (e.g. buy at 0.1 ex, sell at 1.3 cha) is literally unexecutable. Given the item's native
 * price in the buy and sell currencies, this returns the smallest item count L (1..maxLot) for
 * which BOTH leg totals (L*buyNative, L*sellNative) land within `tol` of a whole number — i.e.
 * the smallest batch you can actually type into the exchange. Returns the lowest-error L if
 * none hits `tol` inside maxLot. Bigger lots track the true price more finely (less rounding
 * loss), which is why a fatter stack captures more of the theoretical margin.
 *
 * @param {number} buyNative   item price in the buy currency (whole-unit denominated)
 * @param {number} sellNative  item price in the sell currency
 * @param {{maxLot?:number, tol?:number}} [opts]
 * @returns {number} item count per lot (>= 1)
 */
export function lotSize(buyNative, sellNative, { maxLot = 50, tol = 0.01 } = {}) {
  const legErr = (L, per) => {
    if (!(per > 0)) return Infinity;
    const total = L * per;
    const rounded = Math.round(total);
    if (rounded < 1) return Infinity; // can't give/get zero of a currency
    return Math.abs(rounded - total) / total;
  };
  let best = 1;
  let bestErr = Infinity;
  for (let L = 1; L <= maxLot; L++) {
    const e = Math.max(legErr(L, buyNative), legErr(L, sellNative));
    if (e < bestErr) { bestErr = e; best = L; }
    if (e <= tol) return L;
  }
  return best;
}

/**
 * Smart score = margin weighted by a log of liquidity, so a fat margin isn't
 * buried by a mega-volume item while thin books are still demoted.
 * NOTE: log10(1 + vol) only spans ~1.7 (vol 50) to ~5.0 (vol ~90k), so the
 * volume penalty is gentle — treat the weighting as tunable.
 *
 * `persist` (0..1, optional) is the share of recent hourly readings that showed the same edge.
 * poe2scout prices are HOURLY AVERAGES per book, so a one-hour gap is often timing noise; an edge
 * that keeps reappearing is structural. When known, it scales the score by 0.4..1.0.
 */
export function scoreOf(marginPct, vol, persist = null) {
  const base = marginPct * Math.log10(1 + (vol || 0));
  return persist == null ? base : base * (0.4 + 0.6 * persist);
}

/** Direction key of a loop, e.g. "ex>div". */
export const dirKey = (o) => `${o.buyCur}>${o.sellCur}`;

/**
 * Compact record of one hourly reading's real edges, for the rolling persistence history:
 * `{ [itemId]: ["ex>div", marginPct] }` — only genuine, two-way, positive edges are kept.
 */
export function edgeRecord(opps) {
  const rec = {};
  for (const o of opps) {
    if (!o.hasEdge || !o.twoWay || !(o.marginPct > 0)) continue;
    rec[o.id || o.name] = [dirKey(o), Math.round(o.marginPct * 10) / 10];
  }
  return rec;
}

/**
 * Append a reading to the rolling edge history (pure). Same epoch => replaces the last reading
 * (the cron runs more often than poe2scout's hourly snapshot); league change => starts over.
 * Keeps at most `maxEntries` readings, none older than `maxAgeH` hours before the newest.
 *
 * @param {{league?:string, entries?:Array<{epoch:number, e:object}>}|null} hist
 * @param {{league:string, epoch:number, e:object}} reading
 */
export function pushEdgeHistory(hist, reading, { maxEntries = 12, maxAgeH = 24 } = {}) {
  const sameLeague = hist && hist.league === reading.league && Array.isArray(hist.entries);
  let entries = sameLeague ? hist.entries.filter((x) => x && x.epoch != null) : [];
  if (reading.epoch == null) return { league: reading.league, entries };
  entries = entries.filter((x) => x.epoch < reading.epoch);
  entries.push({ epoch: reading.epoch, e: reading.e || {} });
  const cutoff = reading.epoch - maxAgeH * 3600;
  entries = entries.filter((x) => x.epoch >= cutoff).slice(-maxEntries);
  return { league: reading.league, entries };
}

/**
 * How persistent is an edge? Counts the readings (current included) in which `id` showed an edge
 * in the SAME direction. Returns `{ n, of, avg }` (avg = mean margin over the hits).
 */
export function persistenceOf(entries, id, dir) {
  let n = 0;
  let sum = 0;
  for (const x of entries || []) {
    const hit = x.e && x.e[id];
    if (hit && hit[0] === dir) {
      n += 1;
      sum += hit[1];
    }
  }
  const of = (entries || []).length;
  return { n, of, avg: n ? sum / n : 0 };
}

/**
 * Turn normalized snapshot items into ranked arbitrage opportunities, comparing value
 * across all three markets (ex/div/cha) and flagging two-way liquidity.
 *
 * Items without a real divine quote (`div == null`) and no chaos edge fall back to a
 * 0%-margin "implied" opp, flagged `hasRealDiv: false` (the UI hides them by default).
 *
 * @param {Array<{name,cat,ex,div,cha,vol,liq}>} rows
 * @param {number} d  exalted per divine (snapshot.divinePrice)
 * @param {{minVol?:number, goldPerUnit?:number, capInEx?:number, chaosPrice?:number,
 *          minRecvVol?:number, minRecvStock?:number, exFloor?:number}} [opts]
 */
export function buildOpportunities(
  rows,
  d,
  {
    minVol = 0,
    goldPerUnit = 0,
    capInEx = 0,
    chaosPrice = 0,
    minRecvVol = 5,
    minRecvStock = 0,
    exFloor = 0.05,
  } = {},
) {
  return rows
    .filter((r) => r.ex > 0)
    .map((r) => {
      const hasRealDiv = r.div != null;
      const pItemDiv = hasRealDiv ? r.div : d ? r.ex / d : 0;
      const loop = bestLoop(
        r,
        { divinePrice: d || 0, chaosPrice },
        { minRecvVol, minRecvStock, exFloor },
      );

      const marginPct = loop ? loop.marginPct : 0;
      const perUnit = loop ? loop.perUnit : 0;
      const buyCur = loop ? loop.buyCur : 'ex';
      const sellCur = loop ? loop.sellCur : 'div';
      const buyValEx = loop ? loop.buyValEx : r.ex;
      const sellValEx = loop ? loop.sellValEx : r.ex;

      // `vol` = units traded in the last HOUR on the thinner book (poe2scout readings are hourly
      // digests, not cumulative counters).
      const vol = r.vol || 0;
      const unitPrice = buyValEx > 0 ? buyValEx : r.ex;
      // Loops you can fund, then capped by the hourly flow — you can't flip more units in an
      // hour than the thinner book trades in an hour (kills the "67k loops on a 57-unit book"
      // fantasy). When volume is unknown (0) fall back to the affordable count.
      const affordable = unitPrice > 0 ? Math.floor(capInEx / unitPrice) : 0;
      const units = vol > 0 ? Math.min(affordable, vol) : affordable;
      // Persistence (pipeline-computed): seen = [hits, readings, "buy>sell"]. Only trusted when it
      // describes the SAME direction this loop runs now (a carried-forward value may be stale).
      const seenOk =
        !!loop &&
        Array.isArray(r.seen) &&
        r.seen[1] >= 2 &&
        (r.seen[2] == null || r.seen[2] === `${loop.buyCur}>${loop.sellCur}`);
      const persist = seenOk ? r.seen[0] / r.seen[1] : null;
      const wc = worstCase(r, loop, { divinePrice: d || 0, chaosPrice });
      // GGG per-book ranges of THIS loop, and the value (ex) that moved through the thinner of its
      // two books this hour (units on that book × its average price). null without GGG ranges.
      const buyBand = loop && r.band ? r.band[loop.buyCur] || null : null;
      const sellBand = loop && r.band ? r.band[loop.sellCur] || null : null;
      const flowEx = buyBand && sellBand ? Math.min(buyBand[2] * loop.buyValEx, sellBand[2] * loop.sellValEx) : null;
      return {
        id: r.id || r.name,
        name: r.name,
        cat: r.cat,
        icon: r.icon || null,
        vol,
        spark: r.spark || null,
        ex: r.ex,
        div: pItemDiv,
        cha: r.cha ?? null,
        marginPct,
        // forward kept as a compat field for any un-migrated reference; the UI renders from
        // buyCur/sellCur. True for the classic ex->div-style loop.
        forward: loop ? loop.sellCur === 'div' || (loop.sellCur === 'cha' && loop.buyCur === 'ex') : true,
        buyCur,
        sellCur,
        buyValEx,
        sellValEx,
        twoWay: loop ? loop.twoWay : false,
        recvStock: loop ? loop.recvStock : 0,
        recvVol: loop ? loop.recvVol : 0,
        perUnit,
        ppg: goldPerUnit > 0 ? perUnit / goldPerUnit : 0,
        totalProfit: perUnit * units,
        units,
        // hasRealDiv: an independent Divine book exists (calculator/pickRow use it).
        hasRealDiv,
        // hasEdge: a genuine cross-market loop exists (>=2 markets, real price gap). Replaces
        // hasRealDiv as the "is this a real flip vs an implied ~0% artifact" signal, so an
        // item with a chaos book but no divine book still counts as a real edge.
        hasEdge: !!loop,
        hunt: vol * r.ex,
        persist,
        seenN: seenOk ? r.seen[0] : null,
        seenOf: seenOk ? r.seen[1] : null,
        // GGG hourly price range (pipeline only): worst-case margin + "held all hour" flag, and
        // the two books' ranges in their own currency for the detail view.
        worstPct: wc.worstPct,
        robust: wc.robust,
        buyBand,
        sellBand,
        flowEx,
        // Headline ranking for robust edges: the smart score on the WORST-case margin and value flow.
        robustScore: wc.robust ? scoreOf(wc.worstPct, flowEx, persist) : 0,
        // Smart score (margin x liquidity x persistence) and the hourly-flow profit ceiling
        // (= perUnit x units traded per hour; you'll only ever capture a share of it).
        score: scoreOf(marginPct, vol, persist),
        realisticTotal: perUnit * vol,
      };
    })
    .filter((r) => r.vol >= minVol);
}

const SORTERS = {
  score: (a, b) => b.score - a.score,
  margin: (a, b) => b.marginPct - a.marginPct,
  perUnit: (a, b) => b.perUnit - a.perUnit,
  ppg: (a, b) => b.ppg - a.ppg,
  total: (a, b) => b.totalProfit - a.totalProfit,
  vol: (a, b) => b.vol - a.vol,
  liq: (a, b) => b.hunt - a.hunt,
};

/**
 * Sort + slice opportunities by one of the SORTERS keys.
 *  - "score"  smart score = margin x liquidity (default for the table)
 *  - "margin" % margin            - "perUnit" profit per unit
 *  - "ppg"    profit per gold     - "total"   total profit at capital
 *  - "vol"    units traded
 *  - "liq"    liquidity / safety (hunt = vol * ex), ignores the margin filter
 * `dir` is 'desc' by default; 'asc' reverses the order.
 * `requireTwoWay` drops one-way (unsellable) flips; `maxMargin` drops absurd margins
 * unless the flip is confirmed two-way. Both default to off, preserving legacy behavior.
 */
export function rankOpportunities(
  opps,
  sortKey,
  { minMargin = 0, limit = 40, dir = 'desc', maxMargin = Infinity, requireTwoWay = false } = {},
) {
  let rows = sortKey === 'liq' ? [...opps] : [...opps].filter((r) => r.marginPct >= minMargin);
  if (requireTwoWay) rows = rows.filter((r) => r.twoWay);
  if (maxMargin !== Infinity) rows = rows.filter((r) => r.twoWay || r.marginPct <= maxMargin);
  rows.sort(SORTERS[sortKey] || SORTERS.ppg);
  if (dir === 'asc') rows.reverse();
  return rows.slice(0, limit);
}

/**
 * The headline "TOP FLIPS" when GGG's hourly price ranges are available (the default since
 * 2026-12-04). Instead of capping the AVERAGE margin (thin books fake 300–30,000 % averages), it
 * requires the edge to have held for every trade of the hour:
 *   - robust      worst case (buy at the hour's highest, sell at its lowest) > 0 on >= 5 units/book
 *   - minFlowEx   value moving through the THINNER of the loop's two books per hour, in ex — pass
 *                 N × divinePrice so the bar scales with the economy (league starts are cheap)
 *   - minPersist  as in topFlips: once >= 3 hourly readings exist, seen in >= this share of them
 * Ranked by robustScore = worst-case margin × log(value flow) × persistence.
 */
export function robustFlips(opps, { minFlowEx = 0, n = 5, minPersist = 0.5 } = {}) {
  return opps
    .filter(
      (o) =>
        o.hasEdge &&
        o.twoWay &&
        o.robust === true &&
        o.flowEx != null &&
        o.flowEx >= minFlowEx &&
        !(o.seenOf >= 3 && o.persist < minPersist),
    )
    .sort((a, b) => b.robustScore - a.robustScore)
    .slice(0, n);
}

/**
 * Fallback headline when there are NO GGG price ranges (e.g. Live data newer than the last
 * pipeline run): real, two-way-liquid edges, ranked by smart score. The headline
 * bar is deliberately STRICTER than the per-row `twoWay` badge (which only asks "can the loop
 * close at all"): a real flip needs the SELL side to be genuinely liquid (`recvVol >= minRecvVol`)
 * and a believable margin (`<= maxMargin`). Live data shows thin/stale books otherwise fabricate
 * 300–2000% "edges" you can't actually capture. The full table still shows everything, badged.
 *   - minRecvVol  receive-side VolumeTraded floor for the headline (default 500)
 *   - maxMargin   realistic margin ceiling; above this it's almost always stale/illiquid (default 80%)
 *   - minPersist  once >= 3 hourly readings exist, the edge must have shown up (same direction) in
 *                 at least this share of them — one-hour blips are usually averaging noise (0.5)
 */
export function topFlips(
  opps,
  { minVol = 50, n = 5, maxMargin = 80, minRecvVol = 500, minPersist = 0.5 } = {},
) {
  const pool = opps.filter(
    (o) =>
      o.hasEdge &&
      o.twoWay &&
      o.recvVol >= minRecvVol &&
      o.vol >= minVol &&
      o.marginPct > 0 &&
      o.marginPct <= maxMargin &&
      !(o.seenOf >= 3 && o.persist < minPersist),
  );
  return rankOpportunities(pool, 'score', { limit: n });
}
