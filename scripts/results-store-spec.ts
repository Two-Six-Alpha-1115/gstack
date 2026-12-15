/**
 * Results store spec — single source of truth for the local SQLite store that
 * saved browser-skills (and any other JSON-producing command) write into on a
 * schedule. Imported by:
 *   - lib/results-store.ts   (state machine, refresh, read path)
 *   - bin/gstack-results     (CLI)
 *   - test/results-store.test.ts
 *
 * Same contract as scripts/brain-cache-spec.ts, applied to tabular data:
 *   - every dataset has a TTL; a read past TTL is reported as stale, never blocked
 *   - a refresh that fails (or returns nothing) leaves the last good copy in place
 *   - schema version mismatch rebuilds the store from scratch
 *   - concurrent refreshes of one dataset dedup via a lease that expires
 *
 * The one deliberate difference: brain-cache refreshes inline on a stale read.
 * The results store does NOT, because a scrape can take tens of seconds and the
 * whole point is that analysis reads never wait on the network. Refresh happens
 * on the schedule (`gstack-results refresh --due` from cron/launchd) or when the
 * caller explicitly opts in with `--refresh-if-stale`.
 */

/** Bump when the SQLite layout changes. Mismatch → drop and rebuild (data re-scrapes on next refresh). */
export const RESULTS_STORE_SCHEMA_VERSION = 1;

/** Default freshness window for a dataset with no explicit --ttl. */
export const DEFAULT_TTL_MS = 24 * 3_600_000;

/** Default refresh cadence for a dataset registered with --every but no value. */
export const DEFAULT_EVERY_MS = 6 * 3_600_000;

/**
 * Minimum gap between attempts after a failed refresh, so a broken scraper on a
 * 5-minute cron doesn't hammer the target site. Capped by the dataset's own cadence.
 */
export const FAILED_RETRY_BACKOFF_MS = 15 * 60_000;

/** How long a refresh lease is honored before another process may take it over. Mirrors CACHE_REFRESH_LOCK_TIMEOUT_MS in spirit. */
export const REFRESH_LEASE_MS = 10 * 60_000;

/** Default per-run timeout for the scrape command. */
export const DEFAULT_REFRESH_TIMEOUT_S = 300;

/** Good runs kept per dataset (current + previous generations) for rollback and diffing. */
export const KEEP_GOOD_RUNS = 3;

/** Failed-run history rows older than this are pruned. */
export const FAILED_RUN_RETENTION_MS = 30 * 86_400_000;

/** Hard cap on scrape stdout accepted into the store. */
export const MAX_PAYLOAD_BYTES = 64 * 1024 * 1024;

/** Rows sampled when inferring the typed column list for a dataset's view. */
export const VIEW_COLUMN_SAMPLE_ROWS = 200;

/** Max typed columns projected into a dataset view (the raw `data` column always remains). */
export const VIEW_MAX_COLUMNS = 64;

/** Dataset names: lowercase, digits, dash, underscore. Becomes part of a SQL view name. */
export const DATASET_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** SQL view name for a dataset: `ds_<name>` with dashes folded to underscores. */
export function viewName(dataset: string): string {
  return `ds_${dataset.replace(/-/g, '_')}`;
}

/**
 * Parse "90s", "15m", "6h", "7d", or a bare millisecond integer.
 * Returns null on anything else.
 */
export function parseDuration(input: string): number | null {
  const m = /^(\d+)(ms|s|m|h|d)?$/.exec(input.trim());
  if (!m) return null;
  const n = parseInt(m[1], 10);
  if (!Number.isFinite(n) || n <= 0) return null;
  switch (m[2]) {
    case undefined:
    case 'ms': return n;
    case 's': return n * 1000;
    case 'm': return n * 60_000;
    case 'h': return n * 3_600_000;
    case 'd': return n * 86_400_000;
    default: return null;
  }
}

/** Human-readable duration for status output ("3h 12m", "45s"). */
export function formatDuration(ms: number): string {
  if (ms < 0) ms = 0;
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h ${m % 60}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}
