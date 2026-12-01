/**
 * results-store — local SQLite store for scraped datasets.
 *
 * Saved browser-skills (`$B skill run <name>`) or any command that prints JSON
 * write into this store on a schedule. Analyses read stored tables in
 * milliseconds and never wait on a scrape.
 *
 * Layout: one database at $GSTACK_HOME/results/results.db (WAL mode).
 *
 *   datasets  one row per registered dataset: source, TTL, cadence, pointer to
 *             the current good run, last refresh/attempt/error, refresh lease
 *   runs      every refresh attempt (ok or failed), with row count and error
 *   rows      the scraped rows, one JSON document per row, keyed by run
 *   ds_<name> a view per dataset over the CURRENT good run, with typed columns
 *             inferred from the rows' top-level keys plus the raw `data` JSON
 *
 * State machine (same shape as bin/gstack-brain-cache, see scripts/results-store-spec.ts):
 *   warm            current good copy is within TTL
 *   stale           past TTL, no failed attempt since the last good refresh
 *   stale-fallback  past TTL or not, the most recent attempt FAILED; serving last good copy
 *   missing         no good copy has ever been stored
 *
 * Last-good-copy rule: a refresh only moves `current_run_id` after the new rows
 * are fully written inside one transaction. A failed scrape, a non-JSON payload,
 * an oversize payload, or an empty row set (unless the dataset allows empty)
 * records a failed run and leaves readers on the previous copy.
 *
 * Zero side effects on import. All paths derive from GSTACK_HOME at call time,
 * so tests can point at a temp dir.
 */

import { Database } from 'bun:sqlite';
import { existsSync, mkdirSync, accessSync, statSync, constants, unlinkSync } from 'fs';
import { join, dirname } from 'path';
import { homedir, hostname } from 'os';
import { createHash } from 'crypto';
import { spawnSync } from 'child_process';
import {
  RESULTS_STORE_SCHEMA_VERSION,
  DEFAULT_TTL_MS,
  FAILED_RETRY_BACKOFF_MS,
  REFRESH_LEASE_MS,
  DEFAULT_REFRESH_TIMEOUT_S,
  KEEP_GOOD_RUNS,
  FAILED_RUN_RETENTION_MS,
  MAX_PAYLOAD_BYTES,
  VIEW_COLUMN_SAMPLE_ROWS,
  VIEW_MAX_COLUMNS,
  DATASET_NAME_RE,
  viewName,
} from '../scripts/results-store-spec';

// ─── Types ──────────────────────────────────────────────────────

export type SourceKind = 'browser-skill' | 'command' | 'manual';

export interface DatasetRecord {
  name: string;
  source_kind: SourceKind;
  /** Skill name for browser-skill; JSON argv array for command; '' for manual. */
  source: string;
  /** JSON array of extra args passed to the skill/command. */
  args_json: string;
  /** Dotted path into the JSON payload where the row array lives (e.g. "stories"). */
  rows_path: string | null;
  ttl_ms: number;
  /** Refresh cadence; null = only refreshed on demand. */
  every_ms: number | null;
  timeout_s: number;
  allow_empty: number;
  current_run_id: number | null;
  last_refresh: number | null;
  last_attempt: number | null;
  last_error: string | null;
  lease_until: number | null;
  lease_owner: string | null;
  created_at: number;
}

export type ReadState = 'warm' | 'stale' | 'stale-fallback' | 'missing';

export interface ReadResult {
  dataset: string;
  state: ReadState;
  rows: unknown[];
  rowCount: number;
  refreshedAt: number | null;
  ageMs: number | null;
  lastError: string | null;
}

export interface RefreshResult {
  dataset: string;
  outcome: 'ok' | 'failed' | 'dedup';
  rowCount?: number;
  error?: string;
  durationMs: number;
}

export interface AddDatasetOptions {
  name: string;
  kind: SourceKind;
  source?: string;
  args?: string[];
  rowsPath?: string | null;
  ttlMs?: number;
  everyMs?: number | null;
  timeoutS?: number;
  allowEmpty?: boolean;
}

// ─── Paths + open ───────────────────────────────────────────────

export function gstackHome(): string {
  return process.env.GSTACK_HOME || join(homedir(), '.gstack');
}

export function storePath(): string {
  return process.env.GSTACK_RESULTS_DB || join(gstackHome(), 'results', 'results.db');
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS datasets (
  name            TEXT PRIMARY KEY,
  source_kind     TEXT NOT NULL CHECK (source_kind IN ('browser-skill','command','manual')),
  source          TEXT NOT NULL DEFAULT '',
  args_json       TEXT NOT NULL DEFAULT '[]',
  rows_path       TEXT,
  ttl_ms          INTEGER NOT NULL,
  every_ms        INTEGER,
  timeout_s       INTEGER NOT NULL,
  allow_empty     INTEGER NOT NULL DEFAULT 0,
  current_run_id  INTEGER,
  last_refresh    INTEGER,
  last_attempt    INTEGER,
  last_error      TEXT,
  lease_until     INTEGER,
  lease_owner     TEXT,
  created_at      INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS runs (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  dataset      TEXT NOT NULL,
  started_at   INTEGER NOT NULL,
  finished_at  INTEGER,
  status       TEXT NOT NULL CHECK (status IN ('running','ok','failed')),
  row_count    INTEGER,
  payload_sha  TEXT,
  error        TEXT
);
CREATE INDEX IF NOT EXISTS runs_dataset ON runs(dataset, id);
CREATE TABLE IF NOT EXISTS rows (
  run_id  INTEGER NOT NULL,
  idx     INTEGER NOT NULL,
  data    TEXT NOT NULL,
  PRIMARY KEY (run_id, idx)
) WITHOUT ROWID;
`;

/**
 * Open (and if needed create or rebuild) the store. Read-only opens skip
 * creation and migration so an analysis can never mutate state.
 */
export function openStore(opts: { readonly?: boolean; path?: string } = {}): Database {
  const path = opts.path ?? storePath();
  if (opts.readonly) {
    if (!existsSync(path)) throw new StoreMissingError(path);
    const db = new Database(path, { readonly: true });
    db.exec('PRAGMA busy_timeout = 5000;');
    return db;
  }
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new Database(path, { create: true });
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
  const version = (db.query('PRAGMA user_version').get() as { user_version: number }).user_version;
  if (version !== RESULTS_STORE_SCHEMA_VERSION) {
    if (version !== 0) rebuild(db);
    db.exec(SCHEMA_SQL);
    db.exec(`PRAGMA user_version = ${RESULTS_STORE_SCHEMA_VERSION};`);
  }
  return db;
}

/** Schema-version mismatch: drop everything (views included) and start clean. */
function rebuild(db: Database): void {
  const objs = db.query(`SELECT type, name FROM sqlite_master WHERE type IN ('view','table') AND name NOT LIKE 'sqlite_%'`).all() as Array<{ type: string; name: string }>;
  db.transaction(() => {
    for (const o of objs.filter((x) => x.type === 'view')) db.exec(`DROP VIEW IF EXISTS ${quoteIdent(o.name)}`);
    for (const o of objs.filter((x) => x.type === 'table')) db.exec(`DROP TABLE IF EXISTS ${quoteIdent(o.name)}`);
  })();
}

export class StoreMissingError extends Error {
  constructor(path: string) {
    super(`No results store at ${path}. Register a dataset first: gstack-results add <name> --skill <skill>`);
  }
}

// ─── Dataset registry ───────────────────────────────────────────

export function validateName(name: string): void {
  if (!DATASET_NAME_RE.test(name)) {
    throw new Error(`Invalid dataset name "${name}". Use lowercase letters, digits, "-" and "_" (max 64 chars).`);
  }
}

export function addDataset(db: Database, o: AddDatasetOptions): DatasetRecord {
  validateName(o.name);
  if (o.kind === 'browser-skill' && !o.source) throw new Error('browser-skill datasets need --skill <name>');
  if (o.kind === 'command') {
    let argv: unknown;
    try { argv = JSON.parse(o.source ?? ''); } catch { argv = null; }
    if (!Array.isArray(argv) || argv.length === 0 || !argv.every((a) => typeof a === 'string')) {
      throw new Error('command datasets need --cmd as a JSON array of strings, e.g. \'["bun","run","scrape.ts"]\'');
    }
  }
  // Re-adding an existing dataset redefines its source; options left out keep their current values.
  const prev = getDataset(db, o.name);
  const now = Date.now();
  db.query(`
    INSERT INTO datasets (name, source_kind, source, args_json, rows_path, ttl_ms, every_ms, timeout_s, allow_empty, created_at)
    VALUES ($name, $kind, $source, $args, $rows, $ttl, $every, $timeout, $empty, $now)
    ON CONFLICT(name) DO UPDATE SET
      source_kind = excluded.source_kind, source = excluded.source, args_json = excluded.args_json,
      rows_path = excluded.rows_path, ttl_ms = excluded.ttl_ms, every_ms = excluded.every_ms,
      timeout_s = excluded.timeout_s, allow_empty = excluded.allow_empty
  `).run({
    $name: o.name,
    $kind: o.kind,
    $source: o.source ?? '',
    $args: o.args !== undefined ? JSON.stringify(o.args) : (prev?.args_json ?? '[]'),
    $rows: o.rowsPath !== undefined ? o.rowsPath : (prev?.rows_path ?? null),
    $ttl: o.ttlMs ?? prev?.ttl_ms ?? DEFAULT_TTL_MS,
    $every: o.everyMs !== undefined ? o.everyMs : (prev?.every_ms ?? null),
    $timeout: o.timeoutS ?? prev?.timeout_s ?? DEFAULT_REFRESH_TIMEOUT_S,
    $empty: o.allowEmpty !== undefined ? (o.allowEmpty ? 1 : 0) : (prev?.allow_empty ?? 0),
    $now: now,
  });
  return getDataset(db, o.name)!;
}

export function getDataset(db: Database, name: string): DatasetRecord | null {
  return (db.query('SELECT * FROM datasets WHERE name = ?').get(name) as DatasetRecord | null) ?? null;
}

export function listDatasets(db: Database): DatasetRecord[] {
  return db.query('SELECT * FROM datasets ORDER BY name').all() as DatasetRecord[];
}

export function removeDataset(db: Database, name: string): boolean {
  const ds = getDataset(db, name);
  if (!ds) return false;
  db.transaction(() => {
    db.exec(`DROP VIEW IF EXISTS ${quoteIdent(viewName(name))}`);
    db.query('DELETE FROM rows WHERE run_id IN (SELECT id FROM runs WHERE dataset = ?)').run(name);
    db.query('DELETE FROM runs WHERE dataset = ?').run(name);
    db.query('DELETE FROM datasets WHERE name = ?').run(name);
  })();
  return true;
}

// ─── State + read path (never touches the network) ──────────────

export function datasetState(ds: DatasetRecord, now = Date.now()): ReadState {
  if (ds.current_run_id == null || ds.last_refresh == null) return 'missing';
  // last_error is cleared by every good refresh, so its presence means the newest attempt failed.
  if (ds.last_error) return 'stale-fallback';
  return now - ds.last_refresh > ds.ttl_ms ? 'stale' : 'warm';
}

export function readDataset(db: Database, name: string, opts: { limit?: number } = {}): ReadResult {
  const ds = getDataset(db, name);
  if (!ds) throw new Error(`Unknown dataset "${name}". See: gstack-results list`);
  const state = datasetState(ds);
  const now = Date.now();
  if (state === 'missing') {
    return { dataset: name, state, rows: [], rowCount: 0, refreshedAt: null, ageMs: null, lastError: ds.last_error };
  }
  const limit = opts.limit && opts.limit > 0 ? opts.limit : -1;
  const raw = db.query('SELECT data FROM rows WHERE run_id = ? ORDER BY idx LIMIT ?').all(ds.current_run_id, limit) as Array<{ data: string }>;
  const total = (db.query('SELECT row_count FROM runs WHERE id = ?').get(ds.current_run_id) as { row_count: number } | null)?.row_count ?? raw.length;
  return {
    dataset: name,
    state,
    rows: raw.map((r) => JSON.parse(r.data)),
    rowCount: total,
    refreshedAt: ds.last_refresh,
    ageMs: now - (ds.last_refresh as number),
    lastError: state === 'stale-fallback' ? ds.last_error : null,
  };
}

/** Run an arbitrary read-only SQL query. Use a connection from openStore({ readonly: true }). */
export function queryStore(db: Database, sql: string, params: unknown[] = []): unknown[] {
  return db.query(sql).all(...(params as any[]));
}

// ─── Write path: ingest a payload as the new good copy ──────────

/**
 * Turn a scrape payload into a row array.
 *   rows_path set      → follow the dotted path; must land on an array
 *   top-level array    → use it
 *   object with exactly one array-valued key → use that array
 *   any other object   → a single row
 */
export function extractRows(payload: unknown, rowsPath: string | null): unknown[] {
  if (rowsPath) {
    let cur: any = payload;
    for (const key of rowsPath.split('.').filter(Boolean)) {
      if (cur == null || typeof cur !== 'object') { cur = undefined; break; }
      cur = cur[key];
    }
    if (!Array.isArray(cur)) throw new Error(`rows path "${rowsPath}" does not point at an array in the payload`);
    return cur;
  }
  if (Array.isArray(payload)) return payload;
  if (payload && typeof payload === 'object') {
    const arrays = Object.entries(payload as Record<string, unknown>).filter(([, v]) => Array.isArray(v));
    if (arrays.length === 1) return arrays[0][1] as unknown[];
    return [payload];
  }
  throw new Error('payload is not a JSON object or array');
}

/**
 * Store `payload` as the dataset's new current copy. Throws (and records a
 * failed run) if the payload is unusable; the previous good copy stays live.
 */
export function ingestPayload(db: Database, name: string, payloadText: string, startedAt = Date.now()): RefreshResult {
  const ds = getDataset(db, name);
  if (!ds) throw new Error(`Unknown dataset "${name}"`);
  let rows: unknown[];
  try {
    if (Buffer.byteLength(payloadText, 'utf-8') > MAX_PAYLOAD_BYTES) {
      throw new Error(`payload exceeds ${MAX_PAYLOAD_BYTES} bytes`);
    }
    let parsed: unknown;
    try { parsed = JSON.parse(payloadText); } catch { throw new Error('payload is not valid JSON'); }
    rows = extractRows(parsed, ds.rows_path);
    if (rows.length === 0 && !ds.allow_empty) {
      throw new Error('payload had zero rows; keeping last good copy (register with --allow-empty if empty is legitimate)');
    }
  } catch (err: any) {
    const msg = String(err?.message ?? err);
    recordFailure(db, name, startedAt, msg);
    return { dataset: name, outcome: 'failed', error: msg, durationMs: Date.now() - startedAt };
  }

  const sha = createHash('sha256').update(payloadText).digest('hex').slice(0, 16);
  const finishedAt = Date.now();
  db.transaction(() => {
    const runId = Number(db.query(
      `INSERT INTO runs (dataset, started_at, finished_at, status, row_count, payload_sha) VALUES (?, ?, ?, 'ok', ?, ?)`,
    ).run(name, startedAt, finishedAt, rows.length, sha).lastInsertRowid);
    const ins = db.prepare('INSERT INTO rows (run_id, idx, data) VALUES (?, ?, ?)');
    for (let i = 0; i < rows.length; i++) ins.run(runId, i, JSON.stringify(rows[i]));
    db.query(`
      UPDATE datasets SET current_run_id = ?, last_refresh = ?, last_attempt = ?, last_error = NULL WHERE name = ?
    `).run(runId, finishedAt, finishedAt, name);
    rebuildView(db, name, rows);
    pruneRuns(db, name);
  })();
  return { dataset: name, outcome: 'ok', rowCount: rows.length, durationMs: finishedAt - startedAt };
}

function recordFailure(db: Database, name: string, startedAt: number, error: string): void {
  const now = Date.now();
  db.transaction(() => {
    db.query(`INSERT INTO runs (dataset, started_at, finished_at, status, error) VALUES (?, ?, ?, 'failed', ?)`)
      .run(name, startedAt, now, error.slice(0, 4000));
    db.query('UPDATE datasets SET last_attempt = ?, last_error = ? WHERE name = ?').run(now, error.slice(0, 4000), name);
  })();
}

/** Keep the newest KEEP_GOOD_RUNS good runs (and their rows); drop old failed-run history. */
function pruneRuns(db: Database, name: string): void {
  const stale = db.query(`
    SELECT id FROM runs WHERE dataset = ? AND status = 'ok' ORDER BY id DESC LIMIT -1 OFFSET ?
  `).all(name, KEEP_GOOD_RUNS) as Array<{ id: number }>;
  for (const { id } of stale) {
    db.query('DELETE FROM rows WHERE run_id = ?').run(id);
    db.query('DELETE FROM runs WHERE id = ?').run(id);
  }
  db.query(`DELETE FROM runs WHERE dataset = ? AND status != 'ok' AND started_at < ?`)
    .run(name, Date.now() - FAILED_RUN_RETENTION_MS);
}

/**
 * (Re)create ds_<name> over the dataset's current run. Columns are the union of
 * top-level keys across a sample of rows, so `SELECT title, points FROM ds_hn`
 * works without json_extract. The raw row stays available as `data`.
 */
function rebuildView(db: Database, name: string, rows: unknown[]): void {
  const keys: string[] = [];
  const seen = new Set<string>();
  for (const row of rows.slice(0, VIEW_COLUMN_SAMPLE_ROWS)) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
    for (const k of Object.keys(row)) {
      if (seen.has(k) || k === 'data' || k === '_idx' || k.length > 128) continue;
      seen.add(k);
      keys.push(k);
      if (keys.length >= VIEW_MAX_COLUMNS) break;
    }
    if (keys.length >= VIEW_MAX_COLUMNS) break;
  }
  const cols = keys.map((k) => `json_extract(r.data, ${quoteLiteral('$.' + jsonPathKey(k))}) AS ${quoteIdent(k)}`);
  const view = quoteIdent(viewName(name));
  db.exec(`DROP VIEW IF EXISTS ${view}`);
  db.exec(`
    CREATE VIEW ${view} AS
    SELECT r.idx AS _idx${cols.length ? ', ' + cols.join(', ') : ''}, r.data AS data
    FROM rows r JOIN datasets d ON r.run_id = d.current_run_id
    WHERE d.name = ${quoteLiteral(name)}
  `);
}

// ─── Refresh: run the scraper under a lease ─────────────────────

/** Atomically claim the dataset's refresh lease. False = someone else holds a live lease. */
function acquireLease(db: Database, name: string, owner: string, ttlMs: number): boolean {
  const now = Date.now();
  const res = db.query(`
    UPDATE datasets SET lease_until = ?, lease_owner = ?
    WHERE name = ? AND (lease_until IS NULL OR lease_until < ?)
  `).run(now + ttlMs, owner, name, now);
  return res.changes === 1;
}

function releaseLease(db: Database, name: string, owner: string): void {
  db.query('UPDATE datasets SET lease_until = NULL, lease_owner = NULL WHERE name = ? AND lease_owner = ?').run(name, owner);
}

export interface Runner {
  (argv: string[], timeoutS: number): { status: number | null; stdout: string; stderr: string; timedOut: boolean };
}

const defaultRunner: Runner = (argv, timeoutS) => {
  const r = spawnSync(argv[0], argv.slice(1), {
    encoding: 'utf-8',
    timeout: timeoutS * 1000,
    maxBuffer: MAX_PAYLOAD_BYTES + 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const timedOut = (r.error as any)?.code === 'ETIMEDOUT' || r.signal === 'SIGTERM';
  return { status: r.status, stdout: r.stdout ?? '', stderr: (r.stderr ?? '') || (r.error ? String(r.error.message) : ''), timedOut };
};

/** Build the argv that produces a dataset's payload. */
export function buildArgv(ds: DatasetRecord, browseBin?: string): string[] {
  const extra = JSON.parse(ds.args_json || '[]') as string[];
  if (ds.source_kind === 'browser-skill') {
    const bin = browseBin ?? resolveBrowseBin();
    // The daemon enforces its own per-skill timeout; give it the same budget.
    return [bin, 'skill', 'run', ds.source, ...extra, `--timeout=${ds.timeout_s}`];
  }
  if (ds.source_kind === 'command') return [...(JSON.parse(ds.source) as string[]), ...extra];
  throw new Error(`Dataset "${ds.name}" is manual; feed it with: gstack-results ingest ${ds.name} < payload.json`);
}

export function refreshDataset(db: Database, name: string, opts: { runner?: Runner; browseBin?: string } = {}): RefreshResult {
  const ds = getDataset(db, name);
  if (!ds) throw new Error(`Unknown dataset "${name}"`);
  const started = Date.now();
  const owner = `${hostname()}:${process.pid}:${started}`;
  if (!acquireLease(db, name, owner, Math.max(REFRESH_LEASE_MS, (ds.timeout_s + 60) * 1000))) {
    return { dataset: name, outcome: 'dedup', durationMs: 0 };
  }
  try {
    let argv: string[];
    try {
      argv = buildArgv(ds, opts.browseBin);
    } catch (err: any) {
      recordFailure(db, name, started, String(err?.message ?? err));
      return { dataset: name, outcome: 'failed', error: String(err?.message ?? err), durationMs: Date.now() - started };
    }
    const r = (opts.runner ?? defaultRunner)(argv, ds.timeout_s);
    if (r.timedOut || r.status !== 0) {
      const why = r.timedOut ? `timed out after ${ds.timeout_s}s` : `exit ${r.status}`;
      const msg = `${why}${r.stderr ? ': ' + r.stderr.trim().slice(0, 2000) : ''}`;
      recordFailure(db, name, started, msg);
      return { dataset: name, outcome: 'failed', error: msg, durationMs: Date.now() - started };
    }
    return ingestPayload(db, name, r.stdout, started);
  } finally {
    releaseLease(db, name, owner);
  }
}

/** Datasets whose cadence has elapsed (and that aren't in failed-retry backoff). */
export function dueDatasets(db: Database, now = Date.now()): DatasetRecord[] {
  return listDatasets(db).filter((ds) => {
    if (ds.every_ms == null || ds.source_kind === 'manual') return false;
    if (ds.lease_until != null && ds.lease_until > now) return false;
    const lastGood = ds.last_refresh ?? 0;
    if (now - lastGood < ds.every_ms) return false;
    if (ds.last_error && ds.last_attempt != null) {
      const backoff = Math.min(FAILED_RETRY_BACKOFF_MS, ds.every_ms);
      if (now - ds.last_attempt < backoff) return false;
    }
    return true;
  });
}

/** Refresh every due dataset, one at a time (scrapes share one browser daemon). */
export function refreshDue(db: Database, opts: { runner?: Runner; browseBin?: string } = {}): RefreshResult[] {
  return dueDatasets(db).map((ds) => refreshDataset(db, ds.name, opts));
}

// ─── browse binary discovery (mirrors make-pdf/src/browseClient.ts) ─

export function resolveBrowseBin(env: NodeJS.ProcessEnv = process.env): string {
  const candidates = [
    env.GSTACK_BROWSE_BIN,
    env.BROWSE_BIN,
    join(dirname(import.meta.dir), 'browse', 'dist', 'browse'),
    join(homedir(), '.claude', 'skills', 'gstack', 'browse', 'dist', 'browse'),
  ].filter((p): p is string => !!p);
  for (const p of candidates) {
    if (isExecutableFile(p)) return p;
  }
  throw new Error(
    'gstack-results needs the browse binary to run browser-skills. Tried:\n' +
    candidates.map((c) => `  - ${c}`).join('\n') +
    '\nRun ./setup in your gstack install, or export GSTACK_BROWSE_BIN=/path/to/browse.',
  );
}

function isExecutableFile(p: string): boolean {
  try {
    if (!statSync(p).isFile()) return false;
    accessSync(p, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

// ─── SQL quoting helpers ────────────────────────────────────────

export function quoteIdent(s: string): string {
  return `"${s.replace(/"/g, '""')}"`;
}

function quoteLiteral(s: string): string {
  return `'${s.replace(/'/g, "''")}'`;
}

/** JSON path segment for a key; quote anything that isn't a plain identifier. */
function jsonPathKey(k: string): string {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(k) ? k : `"${k.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/** Test helper: remove the store file and its WAL siblings. */
export function deleteStoreFiles(path = storePath()): void {
  for (const p of [path, `${path}-wal`, `${path}-shm`]) {
    try { unlinkSync(p); } catch (err: any) { if (err?.code !== 'ENOENT') throw err; }
  }
}
