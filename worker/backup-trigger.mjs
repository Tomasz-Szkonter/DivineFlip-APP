// worker/backup-trigger.mjs
//
// Backup for GitHub's unreliable schedule (on 2026-12-04 the re-enabled "Update snapshot" cron
// didn't fire for hours). A Cloudflare Cron Trigger calls runBackupTrigger() every 10 minutes; it
// starts the workflow through the GitHub API (workflow_dispatch) ONLY when the site is behind:
//
//   1. skip if a run is queued / running, or one started < MIN_GAP_MIN ago (GitHub's own schedule
//      or our last dispatch is handling it — this also rate-limits retries while poe2scout is down);
//   2. kick if poe2scout has a newer market hour than the published snapshot, or the site hasn't
//      been updated for STALE_MIN (covers a league switch, where the old league stops updating).
//
// While GitHub's schedule works, this stays idle. Needs (wrangler.toml [vars] + one secret):
//   GH_TOKEN      secret — fine-grained token, ONLY this repo, permission "Actions: Read and write"
//   GH_REPO       "owner/name"          GH_WORKFLOW  workflow file name     GH_REF  branch
//   SNAPSHOT_URL  the published snapshot.json      POE2SCOUT_API  (shared with the proxy)

export const MIN_GAP_MIN = 25;
export const STALE_MIN = 75;
const UA = 'divineflip-backup-trigger';

const iso = (epoch) => (epoch != null ? new Date(epoch * 1000).toISOString().slice(0, 16) + 'Z' : '?');
const minutesSince = (t, now) => (now - Date.parse(t)) / 60000;

/**
 * Pure decision (unit-tested). All inputs may be null when a lookup failed.
 * @param {{ lastRun: ?{created_at:string, status:string}, snap: ?{epoch:?number, updated:?string},
 *           latestEpoch: ?number, now: number }} s
 * @returns {{ kick: boolean, why: string }}
 */
export function decide({ lastRun, snap, latestEpoch, now }, { minGapMin = MIN_GAP_MIN, staleMin = STALE_MIN } = {}) {
  if (lastRun) {
    if (lastRun.status === 'queued' || lastRun.status === 'in_progress' || lastRun.status === 'waiting') {
      return { kick: false, why: `a run is already ${lastRun.status}` };
    }
    const runAge = minutesSince(lastRun.created_at, now);
    if (runAge < minGapMin) return { kick: false, why: `last run started ${runAge.toFixed(0)} min ago` };
  }
  if (!snap || !snap.updated || !Number.isFinite(Date.parse(snap.updated))) {
    return { kick: true, why: 'published snapshot unreadable' };
  }
  const age = minutesSince(snap.updated, now);
  if (latestEpoch != null && snap.epoch != null && latestEpoch > snap.epoch) {
    return { kick: true, why: `poe2scout has ${iso(latestEpoch)}, the site shows ${iso(snap.epoch)}` };
  }
  if (age >= staleMin) return { kick: true, why: `site not updated for ${age.toFixed(0)} min` };
  return { kick: false, why: `up to date (hour ${iso(snap.epoch)}, updated ${age.toFixed(0)} min ago)` };
}

async function getJson(url, init = {}) {
  const res = await fetch(url, init);
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url.split('?')[0]}`);
  return res.json();
}

function gh(env, path, init = {}) {
  return fetch(`https://api.github.com/repos/${env.GH_REPO}${path}`, {
    ...init,
    headers: {
      accept: 'application/vnd.github+json',
      authorization: `Bearer ${env.GH_TOKEN}`,
      'x-github-api-version': '2022-11-28',
      'user-agent': UA,
      ...(init.headers || {}),
    },
  });
}

/**
 * Look everything up, decide, and (unless dryRun) start the workflow.
 * @returns {Promise<object>} a summary for logs / the /backup-status page (never the token)
 */
export async function runBackupTrigger(env, { now = Date.now(), dryRun = false } = {}) {
  const missing = ['GH_TOKEN', 'GH_REPO', 'GH_WORKFLOW', 'SNAPSHOT_URL'].filter((k) => !env[k]);
  if (missing.length) return { configured: false, kick: false, why: `not configured: ${missing.join(', ')}` };
  const wf = encodeURIComponent(env.GH_WORKFLOW);
  const errors = [];

  // Last run of the workflow (any trigger).
  let lastRun = null;
  try {
    const res = await gh(env, `/actions/workflows/${wf}/runs?per_page=1`);
    if (!res.ok) throw new Error(`GitHub API HTTP ${res.status}${res.status === 401 || res.status === 403 ? ' — check GH_TOKEN (expired? needs Actions: read & write on this repo)' : ''}`);
    const r = (await res.json()).workflow_runs?.[0];
    if (r) lastRun = { created_at: r.created_at, status: r.status, conclusion: r.conclusion, event: r.event };
  } catch (e) {
    errors.push(String(e.message || e));
  }

  // What the site currently serves (cache-busted: Pages caches for 10 min).
  let snap = null;
  try {
    const s = await getJson(`${env.SNAPSHOT_URL}?t=${now}`);
    snap = { league: s.league, epoch: s.epoch ?? null, updated: s.updated ?? null };
  } catch (e) {
    errors.push(`snapshot: ${e.message || e}`);
  }

  // poe2scout's newest hour for that league.
  let latestEpoch = null;
  if (snap && snap.league) {
    try {
      const api = (env.POE2SCOUT_API || 'https://api.poe2scout.com').replace(/\/+$/, '');
      const realm = env.POE2SCOUT_REALM || 'poe2';
      const x = await getJson(`${api}/${realm}/Leagues/${encodeURIComponent(snap.league)}/ExchangeSnapshot`, {
        headers: { accept: 'application/json' },
      });
      const e = Number((Array.isArray(x) ? x[0] : x)?.Epoch);
      latestEpoch = Number.isFinite(e) ? e : null;
    } catch (e) {
      errors.push(`poe2scout: ${e.message || e}`);
    }
  }

  // Can't see GitHub's run list (bad token, API down): don't fire blindly every 10 minutes.
  if (!lastRun && errors.some((m) => m.startsWith('GitHub API'))) {
    return { configured: true, kick: false, why: 'GitHub API unreachable — not dispatching', errors, snap, latestEpoch };
  }

  const d = decide({ lastRun, snap, latestEpoch, now });
  const out = { configured: true, ...d, lastRun, snap, latestEpoch, errors };
  if (!d.kick || dryRun) return { ...out, dispatched: false };

  const res = await gh(env, `/actions/workflows/${wf}/dispatches`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ref: env.GH_REF || 'main' }),
  });
  if (res.status !== 204) {
    const body = await res.text().catch(() => '');
    return { ...out, dispatched: false, errors: [...errors, `dispatch HTTP ${res.status} ${body.slice(0, 160)}`] };
  }
  return { ...out, dispatched: true };
}
