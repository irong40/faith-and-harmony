import { describe, expect, it } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { MaintenanceLogEntry } from '@/types/fleet';
import {
  buildMaintenanceRecordHtml,
  EMPTY_HISTORY,
  entriesInPeriod,
  nextDueItems,
  NOT_A_CERTIFICATION,
  NO_NEXT_DUE,
  RECORD_TITLE,
  type MaintenanceRecordInput,
} from './maintenanceRecordPrint';

// TEST data only: no real serial numbers or registrations.
const AIRCRAFT: MaintenanceRecordInput['aircraft'] = {
  id: '00000000-0000-4000-8000-000000000001',
  model: 'TEST AIRCRAFT (sample)',
  serial_number: 'TEST-SN-0000',
  nickname: null,
  faa_registration: 'TEST-REG-0000',
  firmware_version: null,
  status: 'active',
};

const TYPES = ['inspection', 'service', 'repair', 'part_replacement', 'battery_replacement'] as const;

function entry(i: number, overrides: Partial<MaintenanceLogEntry> = {}): MaintenanceLogEntry {
  const d = new Date(Date.UTC(2026, 0, 5 + i * 4));
  return {
    id: `test-${i}`,
    equipment_id: AIRCRAFT.id,
    equipment_type: 'aircraft',
    maintenance_type: TYPES[i % TYPES.length] as MaintenanceLogEntry['maintenance_type'],
    description: `TEST entry ${i + 1}: pre-flight visual inspection of airframe, props and gimbal; arms and motors checked by hand.`,
    performed_at: d.toISOString(),
    performed_by: null,
    cost_cents: null,
    parts_used: null,
    next_due_date: i % 3 === 0 ? new Date(Date.UTC(2026, 6, 1 + i)).toISOString().slice(0, 10) : null,
    notes: null,
    created_at: d.toISOString(),
    aircraft_id: AIRCRAFT.id,
    component_id: i % 2 ? `TEST-BATT-${i}` : null,
    flight_hours_at_service: i % 4 === 0 ? null : 10 + i * 0.7,
    results: i % 2 ? 'TEST result: no defects found' : null,
    performed_by_name: i % 5 === 0 ? null : 'TEST Technician',
    evidence_url: i % 3 === 1 ? `TEST-evidence-${i}.jpg` : null,
    open_issues: i % 7 === 0 ? 'TEST open issue: prop nick to re-check' : null,
    next_due_flight_hours: i % 4 === 1 ? 50 + i : null,
    is_test: true,
    ...overrides,
  };
}

const PERIOD = { from: '2026-01-01', to: '2026-12-31' };
const BANNER = 'TEST DATA - sample record, not a real aircraft';

function input(entries: MaintenanceLogEntry[], testBanner: string | undefined = BANNER): MaintenanceRecordInput {
  return { aircraft: AIRCRAFT, entries, period: PERIOD, generatedOn: '2026-11-24', crestSrc: 'sai-crest.png', testBanner };
}

const textOf = (html: string) => html.replace(/<style>[\s\S]*?<\/style>/, '').replace(/<[^>]+>/g, ' ');

describe('buildMaintenanceRecordHtml', () => {
  it('empty history: says so, still has letterhead, next due and the signature line', () => {
    const html = buildMaintenanceRecordHtml(input([]));
    expect(html).toContain(EMPTY_HISTORY);
    expect(html).toContain(NO_NEXT_DUE);
    expect(html).toContain('Sentinel Aerial Inspections');
    expect(html).toContain('Reviewed by (name)');
    expect(html).toContain('Signature');
    expect(html).toContain(RECORD_TITLE);
  });

  it('LH-SAI v1.1: legal entity once (footer copyright), no DBA line, no header company line or email', () => {
    const html = buildMaintenanceRecordHtml(input([]));
    const header = html.slice(html.indexOf('<thead>'), html.indexOf('</thead>'));
    expect(header).not.toMatch(/Faith|Harmony|DBA|@/);
    expect(html).not.toMatch(/\(DBA\)|a\sDBA\sof/);
    expect(html.match(/Faith and Harmony LLC/g)?.length).toBe(1);
    expect(html).toContain('&copy; 2026 Faith and Harmony LLC. All rights reserved.');
    expect(html).toContain('<div>Sentinel Aerial Inspections &middot; Maintenance record, not a certification</div>');
  });

  it('writes the legal name Faith and Harmony LLC, never with "&"', () => {
    const html = buildMaintenanceRecordHtml(input(Array.from({ length: 3 }, (_, i) => entry(i))));
    expect(html).not.toMatch(/Faith\s*(&amp;|&#0*38;|&)\s*Harmony/i);
  });

  it('tagline reads Veteran-Owned Small Business with no Part 107 half', () => {
    const html = buildMaintenanceRecordHtml(input([]));
    expect(html).toContain('>Veteran-Owned Small Business<');
    expect(html).not.toMatch(/part 107/i);
  });

  it('review line states a review is still to be done, not that one happened', () => {
    const html = buildMaintenanceRecordHtml(input([]));
    expect(html).toContain('To be completed by the reviewer. Entries are as logged in the company CRM.');
    expect(html).not.toContain('Reviewed against the source records');
  });

  it('review line keeps its full wording, including the unknown-values sentence', () => {
    const html = buildMaintenanceRecordHtml(input([]));
    expect(html).toContain('Values not recorded are shown as "unknown" and were not estimated.');
  });

  it('footer right half: copyright year follows the generated date, and Generated date is kept', () => {
    const html = buildMaintenanceRecordHtml({ ...input([]), generatedOn: '2027-03-09' });
    expect(html).toContain('&copy; 2027 Faith and Harmony LLC. All rights reserved. &middot; Generated 2027-03-09');
    expect(html).not.toContain('&copy; 2026');
  });

  it('never claims certification, airworthiness or compliance outside the disclaimer', () => {
    const html = buildMaintenanceRecordHtml(input(Array.from({ length: 6 }, (_, i) => entry(i))));
    const rest = textOf(html).replace(NOT_A_CERTIFICATION, '').replace('Maintenance record, not a certification', '');
    expect(rest).not.toMatch(/certif|airworth|complian|part 107/i);
    expect(html).toContain(NOT_A_CERTIFICATION);
  });

  it('shows unknown values as "unknown", never a made-up number', () => {
    const html = buildMaintenanceRecordHtml(input([entry(0)]));
    expect(textOf(html)).toMatch(/unknown/);
  });

  it('live records leave out TEST rows and rows outside the period', () => {
    const live = [entry(1, { is_test: false }), entry(2, { is_test: true }), entry(3, { is_test: false, performed_at: '2025-06-01T00:00:00Z' })];
    expect(entriesInPeriod(input(live, '')).map((e) => e.id)).toEqual(['test-1']);
  });

  it('escapes HTML from record fields', () => {
    const html = buildMaintenanceRecordHtml(input([entry(1, { description: '<script>x</script>' })]));
    expect(html).not.toContain('<script>x');
    expect(html).toContain('&lt;script&gt;');
  });

  it('next due prints only the newest schedule per event type and component', () => {
    const base = { maintenance_type: 'inspection' as const, component_id: null, next_due_flight_hours: null };
    const march = entry(0, { ...base, id: 'mar', performed_at: '2026-03-01T12:00:00Z', next_due_date: '2026-06-01' });
    const june = entry(1, { ...base, id: 'jun', performed_at: '2026-06-01T12:00:00Z', next_due_date: '2026-09-01' });
    const batt = entry(2, { ...base, id: 'bat', component_id: 'TEST-BATT-1', performed_at: '2026-02-01T12:00:00Z', next_due_date: '2026-12-01' });
    expect(nextDueItems(input([march, june, batt])).map((e) => e.id)).toEqual(['jun', 'bat']);
    const html = buildMaintenanceRecordHtml(input([march, june, batt]));
    const nextDue = textOf(html.slice(html.indexOf('Next due')));
    expect(nextDue).toContain('2026-09-01');
  });

  it('same-day entries: next due and row order follow the later save in either input order', () => {
    const base = { maintenance_type: 'inspection' as const, component_id: 'TEST-PROP-1', next_due_flight_hours: null, performed_at: '2026-11-23T12:00:00Z' };
    const early = entry(0, { ...base, id: 'early', created_at: '2026-11-23T09:00:00Z', next_due_date: '2026-12-01' });
    const late = entry(1, { ...base, id: 'late', created_at: '2026-11-23T10:00:00Z', next_due_date: '2027-02-23' });
    expect(nextDueItems(input([early, late])).map((e) => e.id)).toEqual(['late']);
    expect(nextDueItems(input([late, early])).map((e) => e.id)).toEqual(['late']);
    expect(entriesInPeriod(input([late, early])).map((e) => e.id)).toEqual(['early', 'late']);
    expect(entriesInPeriod(input([early, late])).map((e) => e.id)).toEqual(['early', 'late']);
  });

  it('lists history oldest first with dates', () => {
    const html = buildMaintenanceRecordHtml(input([entry(2), entry(0)]));
    expect(html.indexOf('2026-01-05')).toBeLessThan(html.indexOf('2026-01-13'));
  });
});

// Writes the three sample HTML files only when asked:
//   MAINT_SAMPLES_OUT=<dir> MAINT_CREST=<file url> npx vitest run src/lib/maintenanceRecordPrint.spec.ts
const out = process.env.MAINT_SAMPLES_OUT;
describe.skipIf(!out)('sample output (TEST data)', () => {
  it('writes empty, single-page and multi-page samples', () => {
    mkdirSync(out as string, { recursive: true });
    const crest = process.env.MAINT_CREST ?? 'sai-crest.png';
    const cases: [string, MaintenanceLogEntry[]][] = [
      ['empty-history', []],
      ['single-page', Array.from({ length: 2 }, (_, i) => entry(i, { description: `TEST entry ${i + 1}: visual inspection.`, results: null, evidence_url: null }))],
      ['multi-page', Array.from({ length: 45 }, (_, i) => entry(i))],
    ];
    for (const [name, entries] of cases) {
      writeFileSync(join(out as string, `${name}.html`), buildMaintenanceRecordHtml({ ...input(entries), crestSrc: crest }));
    }
  });
});

describe('AirData print history', () => {
  it('prints the imported service without replacing the manual schedule', () => {
    const at = '2026-11-01T12:00:00Z';
    const manual = entry(0, {
      maintenance_type: 'service', component_id: null, open_issues: 'TEST airframe issue',
      performed_at: at, created_at: at, next_due_date: '2026-12-01', next_due_flight_hours: 10,
    });
    const imported = {
      ...entry(1, {
        maintenance_type: 'service', component_id: null, open_issues: null,
        performed_at: at, created_at: '2026-11-04T12:00:00Z', description: 'AirData TEST service',
        next_due_date: null, next_due_flight_hours: null,
      }), airdata_imported: true,
    };
    const r = input([imported, manual]);
    const html = buildMaintenanceRecordHtml(r);
    expect(html).toContain('AirData TEST service');
    expect(html).toContain('TEST airframe issue');
    expect(html).toContain('not supplied by AirData');
    expect.soft(nextDueItems(r).map((e) => e.id)).toEqual([manual.id]);
    expect.soft(html).not.toContain(NO_NEXT_DUE);
  });
});
