import type { Database } from '@/integrations/supabase/types';

type LogInsert = Database['public']['Tables']['maintenance_log']['Insert'];
export type AirDataTarget = { id: string; serial_number: string | null; model?: string | null; nickname?: string | null };
type Existing = { id: string; equipment_type: string; equipment_id: string; performed_at: string; is_test?: boolean };
type Service = {
  line: number; serial: string; service: string; equipment: string; date: string;
  performer: string; notes: string; kind: 'battery' | 'aircraft'; key: string;
};
export type AirDataRow = {
  line: number; equipment: string; serial: string; service: string; date: string;
  status: 'ready' | 'duplicate' | 'skipped' | 'review' | 'saved'; reason: string;
  payload?: LogInsert;
};

const normalize = (v: string) => v.trim().replace(/\s+/g, ' ').toLowerCase();
const serialKey = (v: string) => v.trim().toUpperCase();
const MAX_ROWS = 500;

function delimited(text: string, delimiter: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [], cell = '', quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"' && !cell) quoted = true;
    else if (c === delimiter) { row.push(cell); cell = ''; }
    else if (c === '\n') { rows.push([...row, cell]); row = []; cell = ''; }
    else cell += c;
  }
  if (quoted) throw new Error('A quoted cell did not close. Copy the whole table or use the original CSV.');
  if (row.length || cell) rows.push([...row, cell]);
  return rows.filter((r) => r.some((c) => c.trim()));
}

async function deterministicId(key: string) {
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key))).slice(0, 16);
  bytes[6] = (bytes[6] & 15) | 128; // RFC 9562 custom UUID v8.
  bytes[8] = (bytes[8] & 63) | 128;
  const h = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
  return [h.slice(0, 8), h.slice(8, 12), h.slice(12, 16), h.slice(16, 20), h.slice(20)].join('-');
}

export async function previewAirDataMaintenance(
  input: string, fleet: { aircraft: AirDataTarget[]; battery: AirDataTarget[] },
  existing: Existing[], asOf: string,
): Promise<AirDataRow[]> {
  if (!input.trim()) throw new Error('Paste the AirData report table, starting with its column headings.');
  if (input.length > 750_000) throw new Error('Report is too large. Generate a smaller date range in AirData.');
  const text = input.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const firstLine = text.split('\n').find((s) => s.trim()) ?? '';
  const [head, ...raw] = delimited(text, firstLine.includes('\t') ? '\t' : ',');
  if (!head || !raw.length) throw new Error('Copy the AirData maintenance table, including its headings and at least one row.');
  if (raw.length > MAX_ROWS) throw new Error('Limit the report to 500 rows at a time.');
  const h = head.map(normalize);
  const col = (name: string) => h.indexOf(name);
  const required = ['equipment name', 'equipment serial number', 'service name', 'service status', 'completed on'];
  if (required.some((c) => col(c) < 0 || h.lastIndexOf(c) !== col(c))) {
    throw new Error('This does not look like an AirData Maintenance Report. Copy the table with its headings, including Equipment Serial Number, Service Status and Completed On.');
  }

  const output: AirDataRow[] = [];
  const candidates: Service[] = [];
  for (const [i, record] of raw.entries()) {
    const get = (name: string) => (record[col(name)] ?? '').trim();
    const service = get('service name'), equipment = get('equipment name'), date = get('completed on');
    const line = i + 1;
    const serial = serialKey(get('equipment serial number'));
    const base = { line, service, equipment, date, serial };
    if (record.length > head.length || record.length <= Math.max(...required.map(col))) {
      output.push({ ...base, status: 'review', reason: 'Columns are missing or shifted. Copy the original table again.' });
      continue;
    }
    if (normalize(get('service status')) !== 'completed') {
      output.push({ ...base, status: 'skipped', reason: 'Not marked Completed in AirData.' });
      continue;
    }
    const parsed = new Date(date + 'T12:00:00Z');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date || date > asOf) {
      output.push({ ...base, status: 'review', reason: 'Invalid or future completion date. Set the AirData date format to YYYY-MM-DD.' });
      continue;
    }
    const label = normalize(service);
    const hasBattery = /\bbattery\b/.test(label), hasAircraft = /\b(drone|aircraft)\b/.test(label);
    const kind = hasBattery === hasAircraft ? null : hasBattery ? 'battery' : 'aircraft';
    if (!kind || !serial || /^(-+|n\/?a|unknown|null)$/i.test(serial)) {
      output.push({ ...base, status: 'review', reason: 'Missing serial or unsupported service label. Not safe to match automatically.' });
      continue;
    }
    candidates.push({
      ...base, serial, kind, performer: get('completed by'), notes: get('service notes'),
      key: JSON.stringify(['sentinel-airdata-maintenance-v1', kind, serial, label, date]),
    });
  }

  const seen = new Map<string, Service>();
  const conflicts = new Set<string>();
  for (const row of candidates) {
    const prior = seen.get(row.key);
    if (prior && (prior.notes !== row.notes || prior.performer !== row.performer)) conflicts.add(row.key);
    if (!prior) seen.set(row.key, row);
  }
  for (const row of candidates) {
    const { line, equipment, service, date, serial, kind } = row;
    const base = { line, equipment, service, date, serial };
    if (conflicts.has(row.key)) {
      output.push({ ...base, status: 'review', reason: 'Same serial, service and date have different details. Verify in AirData.' });
      continue;
    }
    if (seen.get(row.key) !== row) {
      output.push({ ...base, status: 'duplicate', reason: 'Repeated row in this report.' });
      continue;
    }
    const matches = fleet[kind].filter((item) => serialKey(item.serial_number ?? '') === serial);
    if (matches.length !== 1) {
      output.push({ ...base, status: 'review', reason: matches.length ? 'More than one CRM item has this serial.' : 'No exact serial match in CRM fleet inventory.' });
      continue;
    }
    const target = matches[0];
    const id = await deterministicId(row.key);
    if (existing.some((e) => !e.is_test && e.id === id)) {
      output.push({ ...base, status: 'duplicate', reason: 'Already imported. Existing entry will not be overwritten.' });
      continue;
    }
    if (existing.some((e) => !e.is_test && e.equipment_type === kind && e.equipment_id === target.id && e.performed_at?.slice(0, 10) === date)) {
      output.push({ ...base, status: 'review', reason: 'CRM already has service for this equipment on this date. Compare before importing.' });
      continue;
    }
    output.push({
      ...base, status: 'ready', reason: `Matched ${target.nickname || target.model || (kind === 'battery' ? 'battery' : 'aircraft')} (${target.serial_number}).`,
      payload: {
        id, airdata_imported: true, equipment_type: kind, equipment_id: target.id,
        aircraft_id: kind === 'aircraft' ? target.id : null,
        component_id: kind === 'battery' ? target.serial_number : null,
        maintenance_type: 'service', description: `AirData Maintenance Report: ${service}`,
        performed_at: date + 'T12:00:00Z', performed_by_name: row.performer || null,
        results: 'Completed (AirData)', notes: row.notes || null, cost_cents: null,
      },
    });
  }
  return output.sort((a, b) => a.line - b.line);
}
