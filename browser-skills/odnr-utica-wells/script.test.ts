/**
 * odnr-utica-wells script tests — run the pure helpers against a bundled
 * fixture. No daemon, no network.
 *
 * The fixture is 7 real rows from ODNR's horizontal well-head layer for two
 * counties (pulled 2026-12-01), wrapped in the exact HTML `$B html` returns
 * for a JSON page in Chromium. Statuses the fixture lacks (cancelled,
 * plugged, final restoration) are covered by small inline rows below.
 */

import { describe, it, expect } from 'bun:test';
import * as fs from 'fs';
import * as path from 'path';
import {
  parseArgs, buildWhere, buildQueryUrl, parseQueryPage, toWell, buildOutput,
  serializeOutput, PERMIT_PIPELINE_STATUSES, SERVICE_URL,
  MAX_OUTPUT_BYTES,
} from './script';

const FIXTURE = fs.readFileSync(
  path.join(import.meta.dir, 'fixtures', 'gis-ohiodnr-gov-2026-12-01.html'),
  'utf-8',
);
const FIXTURE_COUNTIES = ['CARROLL', 'HARRISON'];
const DEFAULTS = parseArgs(['--arg', 'counties=CARROLL,HARRISON']);
const withArgs = (...a: string[]) => parseArgs(['--arg', 'counties=CARROLL,HARRISON', ...a]);
const NOW = '2026-12-01T00:00:00.000Z';

describe('parseQueryPage against bundled ODNR fixture', () => {
  const page = parseQueryPage(FIXTURE);

  it('returns all 7 rows and no paging flag', () => {
    expect(page.rows).toHaveLength(7);
    expect(page.exceeded).toBe(false);
  });

  it('survives the daemon untrusted-content envelope', () => {
    const wrapped = `--- BEGIN UNTRUSTED EXTERNAL CONTENT (source: x) ---\n${FIXTURE}\n--- END UNTRUSTED EXTERNAL CONTENT ---`;
    expect(parseQueryPage(wrapped).rows).toHaveLength(7);
  });

  it('reads exceededTransferLimit so main() keeps paging', () => {
    const html = '<html><body><pre>{"features":[{"attributes":{"API_WELLNO":"1"}}],"exceededTransferLimit":true}</pre></body></html>';
    expect(parseQueryPage(html).exceeded).toBe(true);
  });

  it('decodes HTML entities inside the <pre>', () => {
    const html = '<pre>{"features":[{"attributes":{"CO_NAME":"A &amp; B &lt;LLC&gt;"}}]}</pre>';
    expect(parseQueryPage(html).rows[0].CO_NAME).toBe('A & B <LLC>');
  });

  it('throws on an ArcGIS error payload instead of returning zero wells', () => {
    const html = '<pre>{"error":{"code":400,"message":"Invalid query"}}</pre>';
    expect(() => parseQueryPage(html)).toThrow(/Invalid query/);
  });

  it('throws on a non-JSON page (e.g. an outage HTML page)', () => {
    expect(() => parseQueryPage('<html><body>Service unavailable</body></html>')).toThrow();
  });
});

describe('toWell', () => {
  const rows = parseQueryPage(FIXTURE).rows;
  const wells = rows.map(toWell);

  it('maps every fixture row to a well with non-empty key fields', () => {
    for (const w of wells) {
      expect(w).not.toBeNull();
      expect(w!.api).toMatch(/^34\d{12}$/);
      expect(w!.name.length).toBeGreaterThan(0);
      expect(w!.operator.length).toBeGreaterThan(0);
      expect(w!.status.length).toBeGreaterThan(0);
      expect(FIXTURE_COUNTIES).toContain(w!.county);
      expect(w!.wellhead).not.toBeNull();
    }
  });

  it('collapses padded names and trims operator names', () => {
    const w = wells.find(w => w!.api === '34019220730100')!;
    expect(w.name).toBe('MANGUN 22-15-5 8H');
    expect(w.operator).toBe('EOG Ohio, LLC');
  });

  it('rounds coordinates to 6 places and keeps lat/lon order', () => {
    const w = wells.find(w => w!.api === '34019225950000')!;
    expect(w.wellhead).toEqual([40.714103, -80.933115]);
    expect(w.toe).toEqual([40.74242, -80.94658]);
    expect(w.bottomHole).toEqual([40.742709, -80.946787]);
  });

  it('returns null for missing toe points and missing formation', () => {
    const gartrell = wells.find(w => w!.api === '34019227590000')!;
    expect(gartrell.toe).toBeNull();
    expect(gartrell.formation).toBeNull();
  });

  it('prefers producing formation over proposed', () => {
    expect(wells.find(w => w!.api === '34019220730100')!.formation).toBe('UTICA SHALE');
    expect(wells.find(w => w!.api === '34067219070000')!.formation).toBe('UTICASHALE');
  });

  it('drops rows with no API number', () => {
    expect(toWell({ WELL_NM: 'x' })).toBeNull();
  });
});

describe('buildOutput', () => {
  const rows = parseQueryPage(FIXTURE).rows;

  it('view=all returns summary, wells and permit API numbers (no duplicate rows)', () => {
    const out = buildOutput(rows, DEFAULTS, NOW);
    expect(out.summary.wells).toBe(7);
    expect(out.wells).toHaveLength(7);
    expect(out.permits).toBeUndefined();
    expect(out.permitApis!.length).toBe(out.summary.permitPipeline);
    const apis = new Set(out.wells!.map(w => w.api));
    for (const a of out.permitApis!) expect(apis.has(a)).toBe(true);
    expect(out.source).toBe(SERVICE_URL.replace(/\/query$/, ''));
    expect(out.pulledAt).toBe(NOW);
  });

  it('permits are exactly the permitted / drilling / drilled wells', () => {
    const out = buildOutput(rows, withArgs('--arg', 'view=permits'), NOW);
    expect(out.permits!.map(w => w.api).sort()).toEqual([
      '34019225950000', '34019227590000', '34019228560000',
      '34067214290000', '34067219070000',
    ]);
    for (const p of out.permits!) expect(PERMIT_PIPELINE_STATUSES).toContain(p.status);
  });

  it('expired, cancelled and plugged wells are not counted as permits', () => {
    const extra = ['Expired Permit', 'Cancelled', 'Plugged and Abandoned', 'Final Restoration']
      .map((st, i) => ({ API_WELLNO: `3401900000000${i}`, WL_CNTY: 'CARROLL', WL_STATUS_DESC: st }));
    const out = buildOutput([...rows, ...extra], withArgs('--arg', 'view=permits'), NOW);
    expect(out.summary.wells).toBe(11);
    const statuses = new Set(out.permits!.map(p => p.status));
    for (const s of ['Expired Permit', 'Permit Expired', 'Cancelled', 'Plugged and Abandoned', 'Final Restoration', 'Producing']) {
      expect(statuses.has(s)).toBe(false);
    }
  });

  it('summary counts by county and status add up', () => {
    const out = buildOutput(rows, DEFAULTS, NOW);
    expect(out.summary.byCounty.CARROLL).toEqual({
      Producing: 1, Drilling: 1, 'Well Drilled': 1, 'Permit Expired': 1, 'Well Permitted': 1,
    });
    expect(out.summary.byCounty.HARRISON).toEqual({ Drilling: 1, 'Well Permitted': 1 });
    const total = Object.values(out.summary.byCounty)
      .flatMap(s => Object.values(s)).reduce((a, b) => a + b, 0);
    expect(total).toBe(7);
  });

  it('lists a requested county even when it has no wells', () => {
    const out = buildOutput([], parseArgs(['--arg', 'counties=Morgan']), NOW);
    expect(out.summary.byCounty).toEqual({ MORGAN: {} });
    expect(out.summary.wells).toBe(0);
  });

  it('view=permits omits the full well list; view=summary omits both lists', () => {
    const p = buildOutput(rows, withArgs('--arg', 'view=permits'), NOW);
    expect(p.wells).toBeUndefined();
    expect(p.permits!.length).toBe(5);
    const s = buildOutput(rows, withArgs('--arg', 'view=summary'), NOW);
    expect(s.wells).toBeUndefined();
    expect(s.permits).toBeUndefined();
    expect(s.summary.permitPipeline).toBe(5);
  });

  it('serializeOutput fails clearly instead of hitting the runner 1MB truncation', () => {
    const big = Array.from({ length: 6000 }, (_, i) => ({ ...rows[0], API_WELLNO: String(34000000000000 + i) }));
    const out = buildOutput(big, DEFAULTS, NOW);
    expect(() => serializeOutput(out)).toThrow(/view=permits/);
    const small = buildOutput(rows, DEFAULTS, NOW);
    expect(Buffer.byteLength(serializeOutput(small))).toBeLessThan(MAX_OUTPUT_BYTES);
    expect(JSON.parse(serializeOutput(small)).summary.wells).toBe(7);
  });

  it('dedupes rows repeated across pages', () => {
    const out = buildOutput([...rows, ...rows], DEFAULTS, NOW);
    expect(out.summary.wells).toBe(7);
  });
});

describe('args and query building', () => {
  it('requires counties; has no built-in county default', () => {
    expect(() => parseArgs([])).toThrow(/Missing counties/);
    expect(() => parseArgs(['--arg', 'counties= , '])).toThrow(/Missing counties/);
    expect(DEFAULTS).toEqual({ counties: FIXTURE_COUNTIES, view: 'all', formation: 'utica' });
  });

  it('accepts --arg k=v, --arg=k=v and a leading -- separator', () => {
    const o = parseArgs(['--', '--arg', 'counties=belmont, monroe', '--arg=view=summary']);
    expect(o.counties).toEqual(['BELMONT', 'MONROE']);
    expect(o.view).toBe('summary');
  });

  it('rejects county names that could break the where clause', () => {
    expect(() => parseArgs(['--arg', "counties=ATHENS') OR (1=1"])).toThrow(/Bad county/);
  });

  it('rejects unknown view and formation values', () => {
    expect(() => withArgs('--arg', 'view=everything')).toThrow(/Bad view/);
    expect(() => withArgs('--arg', 'formation=clinton')).toThrow(/Bad formation/);
  });

  it('builds the Utica where clause and drops the filter for formation=all', () => {
    expect(buildWhere(DEFAULTS)).toBe(
      "WL_CNTY IN ('CARROLL','HARRISON') AND Utica_Shale=1",
    );
    expect(buildWhere({ counties: ['ATHENS'], formation: 'all' })).toBe("WL_CNTY IN ('ATHENS')");
  });

  it('query URL targets the ODNR layer with paging params', () => {
    const u = new URL(buildQueryUrl(DEFAULTS, 2000));
    expect(u.origin + u.pathname).toBe(SERVICE_URL);
    expect(u.searchParams.get('f')).toBe('json');
    expect(u.searchParams.get('returnGeometry')).toBe('false');
    expect(u.searchParams.get('resultOffset')).toBe('2000');
    expect(u.searchParams.get('resultRecordCount')).toBe('1000');
    expect(u.searchParams.get('orderByFields')).toBe('OBJECTID');
  });
});
