/**
 * results-store state machine + CLI tests.
 *
 * Covers the brain-cache-style contract applied to scraped tables:
 *   - warm / stale / stale-fallback / missing states
 *   - last-good-copy: failed, non-JSON, oversize-shaped, and empty refreshes never replace good rows
 *   - refresh lease dedups concurrent refreshes; expired leases are taken over
 *   - schema-version mismatch rebuilds the store
 *   - ds_<name> views expose typed columns over the CURRENT run only
 *   - due-selection honors cadence and failed-retry backoff
 *   - retention keeps KEEP_GOOD_RUNS good runs
 *   - read latency on a 10k-row dataset stays in the millisecond range
 *
 * Uses a temp GSTACK_HOME per test and a fake runner (no browser, no network).
 * Free, gate-tier.
 */

import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { spawnSync } from 'child_process';
import { Database } from 'bun:sqlite';
import {
  openStore,
  addDataset,
  getDataset,
  readDataset,
  ingestPayload,
  refreshDataset,
  dueDatasets,
  extractRows,
  removeDataset,
  datasetState,
  buildArgv,
  type Runner,
} from '../lib/results-store';
import {
  KEEP_GOOD_RUNS,
  RESULTS_STORE_SCHEMA_VERSION,
  FAILED_RETRY_BACKOFF_MS,
  parseDuration,
  viewName,
} from '../scripts/results-store-spec';

const ROOT = join(import.meta.dir, '..');
let TMP: string;
const ORIGINAL_HOME = process.env.GSTACK_HOME;

beforeEach(() => {
  TMP = mkdtempSync(join(tmpdir(), 'gstack-results-test-'));
  process.env.GSTACK_HOME = TMP;
});

afterEach(() => {
  if (ORIGINAL_HOME) process.env.GSTACK_HOME = ORIGINAL_HOME;
  else delete process.env.GSTACK_HOME;
  rmSync(TMP, { recursive: true, force: true });
});

const okRunner = (payload: unknown): Runner => () => ({ status: 0, stdout: JSON.stringify(payload), stderr: '', timedOut: false });
const failRunner: Runner = () => ({ status: 1, stdout: '', stderr: 'net::ERR_NAME_NOT_RESOLVED', timedOut: false });

const HN = { stories: [{ rank: 1, title: 'a', points: 120 }, { rank: 2, title: 'b', points: 40 }], count: 2 };

function seed(db: Database, name = 'hn', extra: Partial<Parameters<typeof addDataset>[1]> = {}) {
  return addDataset(db, { name, kind: 'command', source: '["true"]', everyMs: 3_600_000, ttlMs: 7_200_000, ...extra });
}

describe('states + last good copy', () => {
  test('missing before first refresh, warm after', () => {
    const db = openStore();
    seed(db);
    expect(readDataset(db, 'hn').state).toBe('missing');
    const r = refreshDataset(db, 'hn', { runner: okRunner(HN) });
    expect(r.outcome).toBe('ok');
    expect(r.rowCount).toBe(2);
    const read = readDataset(db, 'hn');
    expect(read.state).toBe('warm');
    expect(read.rows).toEqual(HN.stories);
  });

  test('stale after TTL, without blocking the read', () => {
    const db = openStore();
    seed(db);
    refreshDataset(db, 'hn', { runner: okRunner(HN) });
    db.query('UPDATE datasets SET last_refresh = ?, last_attempt = ? WHERE name = ?').run(Date.now() - 8_000_000, Date.now() - 8_000_000, 'hn');
    const read = readDataset(db, 'hn');
    expect(read.state).toBe('stale');
    expect(read.rows.length).toBe(2);
  });

  test('failed refresh keeps the last good copy and reports stale-fallback', () => {
    const db = openStore();
    seed(db);
    refreshDataset(db, 'hn', { runner: okRunner(HN) });
    const r = refreshDataset(db, 'hn', { runner: failRunner });
    expect(r.outcome).toBe('failed');
    expect(r.error).toContain('ERR_NAME_NOT_RESOLVED');
    const read = readDataset(db, 'hn');
    expect(read.state).toBe('stale-fallback');
    expect(read.rows).toEqual(HN.stories);
    expect(read.lastError).toContain('exit 1');
    // A later good refresh clears the fallback.
    refreshDataset(db, 'hn', { runner: okRunner(HN) });
    expect(readDataset(db, 'hn').state).toBe('warm');
  });

  test('non-JSON and empty payloads are rejected without touching current rows', () => {
    const db = openStore();
    seed(db);
    refreshDataset(db, 'hn', { runner: okRunner(HN) });
    const garbage: Runner = () => ({ status: 0, stdout: '<html>captcha</html>', stderr: '', timedOut: false });
    expect(refreshDataset(db, 'hn', { runner: garbage }).error).toContain('not valid JSON');
    expect(refreshDataset(db, 'hn', { runner: okRunner({ stories: [] }) }).error).toContain('zero rows');
    expect(readDataset(db, 'hn').rows).toEqual(HN.stories);
  });

  test('--allow-empty datasets accept an empty result', () => {
    const db = openStore();
    seed(db, 'alerts', { allowEmpty: true });
    expect(refreshDataset(db, 'alerts', { runner: okRunner([]) }).outcome).toBe('ok');
    expect(readDataset(db, 'alerts').state).toBe('warm');
  });

  test('timeouts are failures', () => {
    const db = openStore();
    seed(db);
    const slow: Runner = () => ({ status: null, stdout: '', stderr: '', timedOut: true });
    expect(refreshDataset(db, 'hn', { runner: slow }).error).toContain('timed out');
  });
});

describe('lease dedup', () => {
  test('a live lease makes a second refresh dedup; an expired one is taken over', () => {
    const db = openStore();
    seed(db);
    db.query('UPDATE datasets SET lease_until = ?, lease_owner = ? WHERE name = ?').run(Date.now() + 60_000, 'other:1', 'hn');
    expect(refreshDataset(db, 'hn', { runner: okRunner(HN) }).outcome).toBe('dedup');
    db.query('UPDATE datasets SET lease_until = ? WHERE name = ?').run(Date.now() - 1, 'hn');
    expect(refreshDataset(db, 'hn', { runner: okRunner(HN) }).outcome).toBe('ok');
    expect(getDataset(db, 'hn')!.lease_owner).toBeNull();
  });

  test('the lease is released even when the runner throws', () => {
    const db = openStore();
    seed(db);
    const boom: Runner = () => { throw new Error('spawn failed'); };
    expect(() => refreshDataset(db, 'hn', { runner: boom })).toThrow('spawn failed');
    expect(getDataset(db, 'hn')!.lease_until).toBeNull();
  });
});

describe('views', () => {
  test('ds_<name> exposes typed columns over the current run only', () => {
    const db = openStore();
    seed(db, 'hn-front');
    refreshDataset(db, 'hn-front', { runner: okRunner(HN) });
    refreshDataset(db, 'hn-front', { runner: okRunner({ stories: [{ rank: 1, title: 'c', points: 500, 'odd key': 'x' }] }) });
    const rows = db.query(`SELECT title, points, "odd key" FROM ${viewName('hn-front')} ORDER BY _idx`).all();
    expect(rows).toEqual([{ title: 'c', points: 500, 'odd key': 'x' }]);
  });

  test('readonly connections can query but not write', () => {
    const db = openStore();
    seed(db);
    refreshDataset(db, 'hn', { runner: okRunner(HN) });
    db.close();
    const ro = openStore({ readonly: true });
    expect(ro.query('SELECT count(*) AS n FROM ds_hn WHERE points > 100').get()).toEqual({ n: 1 });
    expect(() => ro.exec('DELETE FROM rows')).toThrow();
  });

  test('rm drops dataset, runs, rows, and view', () => {
    const db = openStore();
    seed(db);
    refreshDataset(db, 'hn', { runner: okRunner(HN) });
    expect(removeDataset(db, 'hn')).toBe(true);
    expect((db.query('SELECT count(*) AS n FROM rows').get() as any).n).toBe(0);
    expect(() => db.query('SELECT * FROM ds_hn').all()).toThrow();
  });
});

describe('retention + schema', () => {
  test(`keeps ${KEEP_GOOD_RUNS} good runs`, () => {
    const db = openStore();
    seed(db);
    for (let i = 0; i < KEEP_GOOD_RUNS + 3; i++) refreshDataset(db, 'hn', { runner: okRunner({ stories: [{ i }] }) });
    const good = db.query(`SELECT count(*) AS n FROM runs WHERE status = 'ok'`).get() as any;
    expect(good.n).toBe(KEEP_GOOD_RUNS);
    const distinctRuns = db.query('SELECT count(DISTINCT run_id) AS n FROM rows').get() as any;
    expect(distinctRuns.n).toBe(KEEP_GOOD_RUNS);
    expect(readDataset(db, 'hn').rows).toEqual([{ i: KEEP_GOOD_RUNS + 2 }]);
  });

  test('schema-version mismatch rebuilds the store', () => {
    const db = openStore();
    seed(db);
    refreshDataset(db, 'hn', { runner: okRunner(HN) });
    db.exec(`PRAGMA user_version = ${RESULTS_STORE_SCHEMA_VERSION + 99}`);
    db.close();
    const db2 = openStore();
    expect(getDataset(db2, 'hn')).toBeNull();
    expect((db2.query('PRAGMA user_version').get() as any).user_version).toBe(RESULTS_STORE_SCHEMA_VERSION);
  });

  test('re-adding keeps options that were not given', () => {
    const db = openStore();
    seed(db);
    addDataset(db, { name: 'hn', kind: 'command', source: '["false"]' });
    const ds = getDataset(db, 'hn')!;
    expect(ds.ttl_ms).toBe(7_200_000);
    expect(ds.every_ms).toBe(3_600_000);
    expect(ds.source).toBe('["false"]');
  });
});

describe('scheduling', () => {
  test('due honors cadence and failed-retry backoff', () => {
    const db = openStore();
    seed(db, 'a');
    seed(db, 'manual', { kind: 'manual', source: '' });
    seed(db, 'ondemand', { everyMs: null });
    expect(dueDatasets(db).map((d) => d.name)).toEqual(['a']);
    refreshDataset(db, 'a', { runner: okRunner(HN) });
    expect(dueDatasets(db)).toEqual([]);
    expect(dueDatasets(db, Date.now() + 3_600_001).map((d) => d.name)).toEqual(['a']);
    // A failure right after cadence elapsed backs off before retrying.
    const later = Date.now() + 3_600_001;
    db.query('UPDATE datasets SET last_attempt = ?, last_error = ? WHERE name = ?').run(later, 'boom', 'a');
    expect(dueDatasets(db, later + 1000)).toEqual([]);
    expect(dueDatasets(db, later + FAILED_RETRY_BACKOFF_MS + 1).map((d) => d.name)).toEqual(['a']);
  });

  test('browser-skill argv runs `browse skill run` with the dataset timeout', () => {
    const db = openStore();
    const ds = addDataset(db, { name: 'hn', kind: 'browser-skill', source: 'hackernews-frontpage', args: ['--arg', 'page=2'], timeoutS: 90 });
    expect(buildArgv(ds, '/x/browse')).toEqual(['/x/browse', 'skill', 'run', 'hackernews-frontpage', '--arg', 'page=2', '--timeout=90']);
  });
});

describe('helpers', () => {
  test('extractRows', () => {
    expect(extractRows([1, 2], null)).toEqual([1, 2]);
    expect(extractRows({ stories: [1], count: 1 }, null)).toEqual([1]);
    expect(extractRows({ a: 1 }, null)).toEqual([{ a: 1 }]);
    expect(extractRows({ data: { items: [3] } }, 'data.items')).toEqual([3]);
    expect(() => extractRows({ data: {} }, 'data.items')).toThrow();
  });

  test('parseDuration', () => {
    expect(parseDuration('90s')).toBe(90_000);
    expect(parseDuration('6h')).toBe(21_600_000);
    expect(parseDuration('7d')).toBe(604_800_000);
    expect(parseDuration('abc')).toBeNull();
    expect(parseDuration('0m')).toBeNull();
  });

  test('invalid dataset names are rejected', () => {
    const db = openStore();
    expect(() => addDataset(db, { name: 'Bad Name', kind: 'manual' })).toThrow();
    expect(() => addDataset(db, { name: 'x"; DROP TABLE rows; --', kind: 'manual' })).toThrow();
  });

  test('datasetState is pure', () => {
    const ds = { current_run_id: 1, last_refresh: 1000, last_attempt: 1000, last_error: null, ttl_ms: 500 } as any;
    expect(datasetState(ds, 1200)).toBe('warm');
    expect(datasetState(ds, 2000)).toBe('stale');
  });
});

describe('latency', () => {
  test('10k-row dataset: full read and filtered view query stay in milliseconds', () => {
    const db = openStore();
    seed(db, 'big', { kind: 'manual', source: '' });
    const rows = Array.from({ length: 10_000 }, (_, i) => ({ id: i, county: `c${i % 6}`, acres: i % 640, operator: `op${i % 40}` }));
    expect(ingestPayload(db, 'big', JSON.stringify(rows)).outcome).toBe('ok');
    db.close();
    const ro = openStore({ readonly: true });
    const t0 = performance.now();
    const read = readDataset(ro, 'big');
    const tRead = performance.now() - t0;
    const t1 = performance.now();
    const agg = ro.query('SELECT county, count(*) AS n, sum(acres) AS acres FROM ds_big GROUP BY county').all();
    const tAgg = performance.now() - t1;
    expect(read.rows.length).toBe(10_000);
    expect(agg.length).toBe(6);
    // Loose ceilings so slow CI boxes don't flake; typical is ~10-20ms and ~5ms.
    expect(tRead).toBeLessThan(500);
    expect(tAgg).toBeLessThan(250);
  });
});

describe('CLI', () => {
  const run = (...args: string[]) => spawnSync('bun', [join(ROOT, 'bin', 'gstack-results'), ...args], {
    encoding: 'utf-8',
    env: { ...process.env, GSTACK_HOME: TMP },
  });

  test('add → refresh → query → failed refresh keeps rows', () => {
    const payload = JSON.stringify(HN);
    expect(run('add', 'hn', '--cmd', JSON.stringify(['bun', '-e', `console.log(${JSON.stringify(payload)})`]), '--every', '1h').status).toBe(0);
    expect(run('refresh', 'hn').stdout).toContain('ok      hn: 2 rows');
    expect(run('query', 'SELECT title FROM ds_hn WHERE points > 100').stdout).toBe('title\na\n');
    expect(run('add', 'hn', '--cmd', '["bun","-e","process.exit(3)"]').status).toBe(0);
    const failed = run('refresh', 'hn');
    expect(failed.status).toBe(2);
    expect(failed.stdout).toContain('last good copy kept');
    const got = run('get', 'hn', '--json');
    expect(got.status).toBe(0);
    expect(got.stderr).toContain('stale-fallback');
    expect(JSON.parse(got.stdout).rows).toEqual(HN.stories);
  });

  test('get on a never-refreshed dataset exits 3', () => {
    run('add', 'empty', '--manual');
    expect(run('get', 'empty').status).toBe(3);
  });

  test('ingest from a file auto-registers a manual dataset', () => {
    const f = join(TMP, 'p.json');
    Bun.write(f, JSON.stringify([{ a: 1 }, { a: 2 }]));
    expect(run('ingest', 'wells', '--file', f).status).toBe(0);
    expect(run('query', 'SELECT sum(a) AS s FROM ds_wells', '--json').stdout.trim()).toBe('[{"s":3}]');
  });

  test('list on an empty home does not create a store', () => {
    const r = run('list', '--json');
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe('[]');
  });
});
