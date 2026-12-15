/**
 * odnr-utica-wells — pull Ohio ODNR horizontal Utica/Point Pleasant wells and
 * permits for a set of counties, and emit one JSON document.
 *
 * Source: ODNR Division of Oil & Gas public well map service (ArcGIS REST),
 *   https://gis.ohiodnr.gov/arcgis/rest/services/DOG_Services/Oilgas_Wells_public/MapServer/4
 *   (layer 4 = "Horizontal Well Head"). This is the same service that backs
 *   ODNR's Oil & Gas Well Locator map, so it reflects current well status.
 *
 * Why the REST query and not the map page: the query returns structured rows
 * in ~60-400ms per 1,000 wells. Driving the map UI would take seconds and
 * return less. The daemon navigates to the query URL and we read the JSON
 * back out of the page, so the skill still runs through the normal
 * browse-client path (scoped token, no direct network from the script).
 *
 * Args (via `$B skill run odnr-utica-wells --arg key=value`):
 *   counties  comma list of Ohio county names. Required: there is no built-in
 *             default, so each caller names its own area of interest.
 *   view      all | permits | summary. Default: all.
 *               all      = summary + every well + the API numbers of the
 *                          permit pipeline (about 700KB for ~2,500 wells; the skill runner caps stdout at 1MB)
 *               permits  = summary + full rows for the permit pipeline only
 *               summary  = county x status counts only
 *   formation utica | all. Default: utica (Utica_Shale = 1).
 *
 * Output protocol (matches hackernews-frontpage):
 *   stdout = one JSON document; exit 0 on success, nonzero on failure.
 *
 * Pure helpers (`buildQueryUrl`, `parseQueryPage`, `toWell`, `buildOutput`,
 * `serializeOutput`)
 * are exported so script.test.ts can run them against the bundled fixture
 * without the daemon or the network.
 */

import { browse } from './_lib/browse-client';

export const SERVICE_URL =
  'https://gis.ohiodnr.gov/arcgis/rest/services/DOG_Services/Oilgas_Wells_public/MapServer/4/query';

/** Statuses that mean a live permit not yet on production. */
export const PERMIT_PIPELINE_STATUSES = ['Well Permitted', 'Drilling', 'Well Drilled'];

/** ArcGIS caps this layer at 1,000 rows per request. */
export const PAGE_SIZE = 1000;
/** Safety stop: 20 pages = 20,000 wells, far above any Ohio county set. */
const MAX_PAGES = 20;

export const OUT_FIELDS = [
  'API_WELLNO', 'WELL_NM', 'CO_NAME', 'WL_STATUS_DESC', 'WL_CNTY', 'WL_TWP',
  'ProposedFormation', 'ProducingFormation1', 'Utica_Shale', 'Marcellus_Shale',
  'WH_LAT', 'WH_LONG', 'HEEL_LAT83', 'HEEL_LONG83', 'TOE_LAT83', 'TOE_LONG83',
  'BH_LAT', 'BH_LONG',
];

export type View = 'all' | 'permits' | 'summary';
export type Formation = 'utica' | 'all';

export interface Options {
  counties: string[];
  view: View;
  formation: Formation;
}

/** [lat, lon] in decimal degrees, rounded to 6 places (~0.1 m). */
export type Point = [number, number];

export interface Well {
  /** 14-digit Ohio API number (34 + county + well + sidetrack). */
  api: string;
  name: string;
  operator: string;
  status: string;
  county: string;
  township: string | null;
  /** Producing formation if reported, else the proposed (permitted) formation. */
  formation: string | null;
  wellhead: Point | null;
  heel: Point | null;
  toe: Point | null;
  bottomHole: Point | null;
}

export interface Output {
  source: string;
  pulledAt: string;
  counties: string[];
  formation: Formation;
  summary: {
    wells: number;
    permitPipeline: number;
    byCounty: Record<string, Record<string, number>>;
  };
  /** view=permits: full rows for wells in PERMIT_PIPELINE_STATUSES. */
  permits?: Well[];
  /** view=all: API numbers of those same wells (rows are already in `wells`). */
  permitApis?: string[];
  /** view=all: every well. */
  wells?: Well[];
}

/** `$B skill run` truncates stdout at 1MB; fail clearly before that. */
export const MAX_OUTPUT_BYTES = 1_000_000;

// ─── Pure helpers ───────────────────────────────────────────────

export function parseArgs(argv: string[]): Options {
  const kv: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    let a = argv[i];
    if (a === '--') continue;
    if (a === '--arg') { a = argv[++i] ?? ''; }
    else if (a.startsWith('--arg=')) { a = a.slice('--arg='.length); }
    const eq = a.indexOf('=');
    if (eq > 0) kv[a.slice(0, eq).trim().toLowerCase()] = a.slice(eq + 1).trim();
  }

  const counties = (kv.counties ?? '')
    .split(',').map(c => c.trim().toUpperCase()).filter(Boolean);
  if (counties.length === 0) {
    throw new Error('Missing counties: pass --arg counties=COUNTY1,COUNTY2');
  }
  for (const c of counties) {
    // County names go into a SQL-ish where clause; allow letters, spaces only.
    if (!/^[A-Z][A-Z ]{1,30}$/.test(c)) throw new Error(`Bad county name: "${c}"`);
  }

  const view = (kv.view ?? 'all').toLowerCase();
  if (view !== 'all' && view !== 'permits' && view !== 'summary') {
    throw new Error(`Bad view "${view}" (use all, permits, or summary)`);
  }
  const formation = (kv.formation ?? 'utica').toLowerCase();
  if (formation !== 'utica' && formation !== 'all') {
    throw new Error(`Bad formation "${formation}" (use utica or all)`);
  }
  return { counties, view, formation };
}

export function buildWhere(opts: Pick<Options, 'counties' | 'formation'>): string {
  const list = opts.counties.map(c => `'${c}'`).join(',');
  const parts = [`WL_CNTY IN (${list})`];
  if (opts.formation === 'utica') parts.push('Utica_Shale=1');
  return parts.join(' AND ');
}

export function buildQueryUrl(opts: Pick<Options, 'counties' | 'formation'>, offset: number): string {
  const params = new URLSearchParams({
    f: 'json',
    where: buildWhere(opts),
    outFields: OUT_FIELDS.join(','),
    returnGeometry: 'false',
    orderByFields: 'OBJECTID',
    resultOffset: String(offset),
    resultRecordCount: String(PAGE_SIZE),
  });
  return `${SERVICE_URL}?${params.toString()}`;
}

export interface QueryPage {
  rows: Record<string, unknown>[];
  /** ArcGIS sets this when more rows exist past this page. */
  exceeded: boolean;
}

/**
 * Pull the ArcGIS JSON body back out of the page HTML the daemon returns.
 * Chromium renders a JSON response inside a single <pre>. The daemon may also
 * wrap the HTML in an untrusted-content envelope; we ignore everything outside
 * the <pre>. Throws on an ArcGIS error payload so a bad query never looks
 * like "zero wells".
 */
export function parseQueryPage(html: string): QueryPage {
  const pre = html.match(/<pre\b[^>]*>([\s\S]*?)<\/pre>/i);
  const body = decodeHtmlEntities(pre ? pre[1] : html).trim();
  const start = body.indexOf('{');
  const end = body.lastIndexOf('}');
  if (start < 0 || end < start) throw new Error('ODNR response had no JSON body');

  let json: any;
  try {
    json = JSON.parse(body.slice(start, end + 1));
  } catch (err) {
    throw new Error(`ODNR response was not valid JSON: ${(err as Error).message}`);
  }
  if (json.error) {
    throw new Error(`ODNR query error ${json.error.code ?? ''}: ${json.error.message ?? 'unknown'}`);
  }
  if (!Array.isArray(json.features)) throw new Error('ODNR response had no features array');
  return {
    rows: json.features.map((f: any) => f?.attributes ?? {}),
    exceeded: json.exceededTransferLimit === true,
  };
}

function str(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const s = v.replace(/\s+/g, ' ').trim();
  return s.length ? s : null;
}

function point(lat: unknown, lon: unknown): Point | null {
  if (typeof lat !== 'number' || typeof lon !== 'number') return null;
  if (!isFinite(lat) || !isFinite(lon) || lat === 0 || lon === 0) return null;
  return [Math.round(lat * 1e6) / 1e6, Math.round(lon * 1e6) / 1e6];
}

export function toWell(a: Record<string, unknown>): Well | null {
  const api = str(a.API_WELLNO);
  if (!api) return null;
  return {
    api,
    name: str(a.WELL_NM) ?? '',
    operator: str(a.CO_NAME) ?? '',
    status: str(a.WL_STATUS_DESC) ?? 'Unknown',
    county: str(a.WL_CNTY) ?? '',
    township: str(a.WL_TWP),
    formation: str(a.ProducingFormation1) ?? str(a.ProposedFormation),
    wellhead: point(a.WH_LAT, a.WH_LONG),
    heel: point(a.HEEL_LAT83, a.HEEL_LONG83),
    toe: point(a.TOE_LAT83, a.TOE_LONG83),
    bottomHole: point(a.BH_LAT, a.BH_LONG),
  };
}

export function buildOutput(rows: Record<string, unknown>[], opts: Options, pulledAt: string): Output {
  // Dedupe on API number: paging by OBJECTID should not repeat rows, but a
  // service-side edit between page requests could.
  const byApi = new Map<string, Well>();
  for (const r of rows) {
    const w = toWell(r);
    if (w && !byApi.has(w.api)) byApi.set(w.api, w);
  }
  const wells = [...byApi.values()];

  const byCounty: Record<string, Record<string, number>> = {};
  for (const c of opts.counties) byCounty[c] = {};
  for (const w of wells) {
    const bucket = (byCounty[w.county] ??= {});
    bucket[w.status] = (bucket[w.status] ?? 0) + 1;
  }

  const permits = wells.filter(w => PERMIT_PIPELINE_STATUSES.includes(w.status));

  const out: Output = {
    source: SERVICE_URL.replace(/\/query$/, ''),
    pulledAt,
    counties: opts.counties,
    formation: opts.formation,
    summary: { wells: wells.length, permitPipeline: permits.length, byCounty },
  };
  if (opts.view === 'permits') out.permits = permits;
  if (opts.view === 'all') {
    out.permitApis = permits.map(w => w.api);
    out.wells = wells;
  }
  return out;
}

export function serializeOutput(out: Output): string {
  const json = JSON.stringify(out);
  const bytes = Buffer.byteLength(json);
  if (bytes > MAX_OUTPUT_BYTES) {
    throw new Error(
      `Output is ${bytes} bytes, over the ${MAX_OUTPUT_BYTES}-byte skill output limit. ` +
      `Use --arg view=permits or --arg view=summary, or fewer counties.`,
    );
  }
  return json;
}

function decodeHtmlEntities(s: string): string {
  return s
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'")
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&');
}

// ─── Main entry (only when run as a script, not when imported by tests) ─

if (import.meta.main) {
  await main();
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  const rows: Record<string, unknown>[] = [];
  for (let page = 0; page < MAX_PAGES; page++) {
    await browse.goto(buildQueryUrl(opts, page * PAGE_SIZE));
    const { rows: pageRows, exceeded } = parseQueryPage(await browse.html());
    rows.push(...pageRows);
    if (!exceeded || pageRows.length === 0) break;
  }
  const output = buildOutput(rows, opts, new Date().toISOString());
  process.stdout.write(serializeOutput(output) + '\n');
}
