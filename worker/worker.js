// worker/worker.js
//
// Cloudflare Worker that fetches poe2scout server-side (no CORS there) and returns the
// SAME normalized snapshot the GitHub Action produces, but with
// `Access-Control-Allow-Origin: *` so the browser "Live now" button can read it.
//
// Shares shared/poe2scout.mjs with scripts/fetch-data.mjs so the logic never diverges.
// Responses are cached at the edge for CACHE_SECONDS (poe2scout only publishes a new market
// reading once an hour), so many visitors cost poe2scout one fetch per window — be a good
// citizen of a free community API.
//
// Query params:  ?league=<Value|ShortName>   ?hc=1 (auto-pick the hardcore league)
// Vars (wrangler.toml [vars] or dashboard):  POE2SCOUT_API, POE2SCOUT_REALM
// Deploy:  cd worker && wrangler deploy   (see README.md)
//
// Also the BACKUP TRIGGER for the data pipeline (backup-trigger.mjs): a Cron Trigger every 10 min
// starts the "Update snapshot" workflow when GitHub's own schedule has let the site fall behind.
// GET /backup-status shows what it would do right now (dry run, never dispatches).

import { fetchSnapshot, DEFAULT_API_BASE, DEFAULT_REALM } from '../shared/poe2scout.mjs';
import { runBackupTrigger } from './backup-trigger.mjs';

const CACHE_SECONDS = 300;

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

const json = (body, status, extra = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS, ...extra },
  });

export default {
  async fetch(request, env = {}, ctx) {
    if (request.method === 'OPTIONS') return new Response(null, { headers: CORS });
    if (request.method !== 'GET') return json({ error: 'GET only' }, 405);

    const url = new URL(request.url);
    if (url.pathname === '/backup-status') return backupStatus(url, env, ctx);
    const league = url.searchParams.get('league') || undefined;
    const hardcore = /^(1|true|yes)$/i.test(url.searchParams.get('hc') || '');

    // Normalized cache key: only the params that change the payload.
    const key = new URL(url.origin + '/snapshot');
    if (league) key.searchParams.set('league', league);
    if (hardcore) key.searchParams.set('hc', '1');
    const cacheKey = new Request(key.toString(), { method: 'GET' });
    const cache = typeof caches !== 'undefined' ? caches.default : null;

    if (cache) {
      const hit = await cache.match(cacheKey);
      if (hit) {
        const res = new Response(hit.body, hit);
        res.headers.set('X-Cache', 'HIT');
        return res;
      }
    }

    try {
      const snapshot = await fetchSnapshot({
        apiBase: env.POE2SCOUT_API || DEFAULT_API_BASE,
        realm: env.POE2SCOUT_REALM || DEFAULT_REALM,
        league,
        hardcore,
        source: 'worker',
        withSpark: true,
        retries: 1, // free plan: 50 subrequests per invocation
        // Same floor as the pipeline: never serve a dead / half-populated league. On 2026-12-08
        // the ended Forbidden Rites had 5 items and "Live now" replaced the 253-item snapshot.
        minItems: 10,
      });
      const res = json(snapshot, 200, {
        'Cache-Control': `public, max-age=${CACHE_SECONDS}`,
        'X-Cache': 'MISS',
      });
      if (cache && ctx && ctx.waitUntil) ctx.waitUntil(cache.put(cacheKey, res.clone()));
      return res;
    } catch (err) {
      return json({ error: String((err && err.message) || err) }, 502, { 'Cache-Control': 'no-store' });
    }
  },

  // Cron Trigger (wrangler.toml [triggers]): the data pipeline's backup trigger.
  async scheduled(controller, env = {}, ctx) {
    const job = runBackupTrigger(env)
      .then((r) => console.log(`backup trigger: ${r.dispatched ? 'DISPATCHED' : 'idle'} — ${r.why}`, JSON.stringify(r)))
      .catch((e) => console.error('backup trigger failed:', String((e && e.message) || e)));
    if (ctx && ctx.waitUntil) ctx.waitUntil(job);
    else await job;
  },
};

// Dry run of the backup trigger for humans; cached 60 s so it can't be used to hammer GitHub.
async function backupStatus(url, env, ctx) {
  const cache = typeof caches !== 'undefined' ? caches.default : null;
  const cacheKey = new Request(url.origin + '/backup-status', { method: 'GET' });
  if (cache) {
    const hit = await cache.match(cacheKey);
    if (hit) return hit;
  }
  let body;
  try {
    body = { ...(await runBackupTrigger(env, { dryRun: true })), note: 'dry run — the cron decides the same way every 10 min' };
  } catch (e) {
    body = { error: String((e && e.message) || e) };
  }
  const res = json(body, 200, { 'Cache-Control': 'public, max-age=60' });
  if (cache && ctx && ctx.waitUntil) ctx.waitUntil(cache.put(cacheKey, res.clone()));
  return res;
}
