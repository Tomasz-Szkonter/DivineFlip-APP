import { describe, it, expect, vi, afterEach } from 'vitest';
import { decide, runBackupTrigger, MIN_GAP_MIN, STALE_MIN } from './backup-trigger.mjs';

const NOW = Date.parse('2026-12-04T17:20:00Z');
const ago = (min) => new Date(NOW - min * 60000).toISOString();
const H15 = Date.parse('2026-12-04T15:00:00Z') / 1000;
const H16 = H15 + 3600;

describe('decide', () => {
  const snap = { epoch: H15, updated: ago(40) };

  it('stays idle while a run is queued or running, or one just started', () => {
    expect(decide({ lastRun: { status: 'in_progress', created_at: ago(90) }, snap, latestEpoch: H16, now: NOW }).kick).toBe(false);
    expect(decide({ lastRun: { status: 'completed', created_at: ago(MIN_GAP_MIN - 1) }, snap, latestEpoch: H16, now: NOW }).kick).toBe(false);
  });

  it('kicks when poe2scout has a newer hour than the site', () => {
    const d = decide({ lastRun: { status: 'completed', created_at: ago(40) }, snap, latestEpoch: H16, now: NOW });
    expect(d).toMatchObject({ kick: true });
    expect(d.why).toMatch(/poe2scout has 2026-12-04T16:00Z/);
  });

  it('kicks when the site has not updated for a long time (league switch, stuck hour)', () => {
    const old = { epoch: H15, updated: ago(STALE_MIN + 1) };
    expect(decide({ lastRun: { status: 'completed', created_at: ago(80) }, snap: old, latestEpoch: H15, now: NOW }).kick).toBe(true);
  });

  it('stays idle when the site is current', () => {
    expect(decide({ lastRun: { status: 'completed', created_at: ago(40) }, snap, latestEpoch: H15, now: NOW })).toMatchObject({ kick: false });
  });

  it('kicks when the published snapshot cannot be read', () => {
    expect(decide({ lastRun: null, snap: null, latestEpoch: null, now: NOW }).kick).toBe(true);
  });
});

describe('runBackupTrigger (mocked GitHub + poe2scout + Pages)', () => {
  afterEach(() => vi.unstubAllGlobals());
  const ENV = {
    GH_TOKEN: 'github_pat_SECRET', GH_REPO: 'me/repo', GH_WORKFLOW: 'update-data.yml', GH_REF: 'main',
    SNAPSHOT_URL: 'https://me.github.io/repo/data/snapshot.json', POE2SCOUT_API: 'https://api.poe2scout.com',
  };
  const json = (b, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });
  function fake({ runs = [{ created_at: ago(40), status: 'completed' }], ghStatus = 200, latest = H16 } = {}) {
    const calls = [];
    vi.stubGlobal('fetch', vi.fn(async (url, init = {}) => {
      calls.push({ url, init });
      if (url.startsWith('https://api.github.com/repos/me/repo/actions/workflows/update-data.yml/runs')) {
        return ghStatus === 200 ? json({ workflow_runs: runs }) : json({ message: 'Bad credentials' }, ghStatus);
      }
      if (url.endsWith('/dispatches')) return new Response(null, { status: 204 });
      if (url.startsWith(ENV.SNAPSHOT_URL)) return json({ league: 'Forbidden Rites', epoch: H15, updated: ago(40) });
      if (url.includes('/Leagues/Forbidden%20Rites/ExchangeSnapshot')) return json({ Epoch: latest });
      return json({}, 404);
    }));
    return calls;
  }

  it('dispatches the workflow on the configured branch when the site is behind', async () => {
    const calls = fake();
    const r = await runBackupTrigger(ENV, { now: NOW });
    expect(r).toMatchObject({ configured: true, kick: true, dispatched: true });
    const d = calls.find((c) => c.url.endsWith('/dispatches'));
    expect(d.url).toBe('https://api.github.com/repos/me/repo/actions/workflows/update-data.yml/dispatches');
    expect(d.init.method).toBe('POST');
    expect(JSON.parse(d.init.body)).toEqual({ ref: 'main' });
    expect(d.init.headers.authorization).toBe('Bearer github_pat_SECRET');
    expect(d.init.headers['user-agent']).toBeTruthy(); // GitHub rejects requests without one
    expect(JSON.stringify(r)).not.toContain('SECRET'); // the summary never echoes the token
  });

  it('never dispatches in a dry run (/backup-status)', async () => {
    const calls = fake();
    const r = await runBackupTrigger(ENV, { now: NOW, dryRun: true });
    expect(r).toMatchObject({ kick: true, dispatched: false });
    expect(calls.some((c) => c.url.endsWith('/dispatches'))).toBe(false);
  });

  it('stays idle when the site is current', async () => {
    const calls = fake({ latest: H15 });
    expect(await runBackupTrigger(ENV, { now: NOW })).toMatchObject({ kick: false, dispatched: false });
    expect(calls.some((c) => c.url.endsWith('/dispatches'))).toBe(false);
  });

  it('does not fire blindly when GitHub rejects the token', async () => {
    const calls = fake({ ghStatus: 401 });
    const r = await runBackupTrigger(ENV, { now: NOW });
    expect(r).toMatchObject({ kick: false });
    expect(r.errors.join(' ')).toMatch(/check GH_TOKEN/);
    expect(calls.some((c) => c.url.endsWith('/dispatches'))).toBe(false);
  });

  it('reports a missing configuration instead of calling anything', async () => {
    const calls = fake();
    expect(await runBackupTrigger({ ...ENV, GH_TOKEN: '' }, { now: NOW })).toMatchObject({ configured: false, kick: false });
    expect(calls).toHaveLength(0);
  });
});
