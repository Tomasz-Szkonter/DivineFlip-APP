#!/usr/bin/env node
// scripts/fetch-data.mjs
//
// Fetches the live poe2scout market server-side (no CORS in Node) and writes the
// normalized snapshot the deployed page reads same-origin. Run by the
// .github/workflows/update-data.yml cron, or locally via `npm run fetch-data`.
//
// Also maintains a small rolling EDGE HISTORY (data/edge-history.json, committed but not
// deployed): one compact record of real two-way edges per hourly poe2scout reading. From it each
// item gets `seen: [hits, readings, "buy>sell"]` — how often the same-direction edge showed up
// recently. poe2scout prices are hourly averages per book, so persistence separates structural
// gaps from one-hour averaging noise.
//
// Env overrides:
//   LEAGUE="Conquerors of Wraeclast"   pin a league (Value or ShortName); default = auto-detect
//   HARDCORE=1                          auto-detect the hardcore league instead
//   POE2SCOUT_API=https://...           API base (default https://api.poe2scout.com)
//   POE2SCOUT_REALM=poe2                realm id

import { writeFile, mkdir, readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fetchSnapshot, DEFAULT_API_BASE, DEFAULT_REALM } from '../shared/poe2scout.mjs';
import {
  buildOpportunities,
  edgeRecord,
  pushEdgeHistory,
  persistenceOf,
  dirKey,
} from '../src/lib/arb.js';

const here = dirname(fileURLToPath(import.meta.url));
const OUT = resolve(here, '../public/data/snapshot.json');
const HIST = resolve(here, '../data/edge-history.json');

async function readJSON(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch {
    return null;
  }
}

// Record this reading's edges, then stamp each item with its persistence over the window.
function attachPersistence(snapshot, hist) {
  const opps = buildOpportunities(snapshot.items, snapshot.divinePrice, {
    chaosPrice: snapshot.chaosPrice,
  });
  const next = pushEdgeHistory(hist, {
    league: snapshot.league,
    epoch: snapshot.epoch,
    e: edgeRecord(opps),
  });
  const byId = new Map(opps.map((o) => [o.id, o]));
  for (const item of snapshot.items) {
    const o = byId.get(item.id);
    if (!o || !o.hasEdge) continue;
    const dir = dirKey(o);
    const p = persistenceOf(next.entries, item.id, dir);
    if (p.of >= 2) item.seen = [p.n, p.of, dir];
  }
  return next;
}

async function main() {
  const snapshot = await fetchSnapshot({
    apiBase: process.env.POE2SCOUT_API || DEFAULT_API_BASE,
    realm: process.env.POE2SCOUT_REALM || DEFAULT_REALM,
    league: process.env.LEAGUE || undefined,
    hardcore: /^(1|true|yes)$/i.test(process.env.HARDCORE || ''),
    source: 'github-action',
    withSpark: true,
    minItems: 10, // never replace a good snapshot with a half-populated league
    // GGG's own digest of the same hour -> per-book price ranges (worst-case margins).
    // GGG=0 turns it off; GGG_API overrides the base if GGG ever moves it.
    withGgg: !/^(0|false|no|off)$/i.test(process.env.GGG || ''),
    ...(process.env.GGG_API ? { gggApi: process.env.GGG_API } : {}),
  });

  const hist = attachPersistence(snapshot, await readJSON(HIST));

  await mkdir(dirname(OUT), { recursive: true });
  await mkdir(dirname(HIST), { recursive: true });
  await writeFile(OUT, JSON.stringify(snapshot, null, 2) + '\n', 'utf8');
  await writeFile(HIST, JSON.stringify(hist) + '\n', 'utf8');

  const withDiv = snapshot.items.filter((i) => i.div != null).length;
  const withCha = snapshot.items.filter((i) => i.cha != null).length;
  const withSeen = snapshot.items.filter((i) => i.seen).length;
  console.log(`Wrote ${OUT}`);
  console.log(
    `  league=${snapshot.league}  divinePrice=${snapshot.divinePrice}  chaosPrice=${snapshot.chaosPrice}  ` +
      `epoch=${snapshot.epoch ? new Date(snapshot.epoch * 1000).toISOString() : '—'}\n` +
      `  items=${snapshot.items.length}  (divine book: ${withDiv}, chaos book: ${withCha}, ` +
      `persistence: ${withSeen} over ${hist.entries.length} reading(s))` +
      (snapshot.ggg
        ? `\n  GGG ${new Date(snapshot.ggg.hour * 1000).toISOString().slice(11, 16)} UTC: ${snapshot.ggg.markets} markets, ` +
          `${snapshot.ggg.mapped} items matched, ${snapshot.ggg.items} with a price range`
        : ''),
  );
  for (const w of snapshot.warnings) console.warn(`  ⚠ ${w}`);
}

main().catch((err) => {
  console.error('fetch-data failed:', err && err.message ? err.message : err);
  process.exit(1);
});
