// In-memory database and setup helper shared by the process-drip rule tests.
import { handleDrip } from './handler.ts';
import type { DripDeps, OutgoingMail } from './handler.ts';

export type Row = Record<string, unknown>;
export interface Q {
  table: string;
  op: 'select' | 'update' | 'insert' | 'upsert';
  payload?: Row;
  filters: Array<['eq' | 'lte', string, unknown]>;
  columns?: string;
  orders: Array<{ col: string; asc: boolean; nullsFirst: boolean }>;
}

export const NOW = new Date('2026-12-30T14:00:00Z');
export const SUPABASE_URL = 'https://proj.example.test';

function project(row: Row, columns?: string): Row {
  if (!columns || columns.trim() === '*') return { ...row };
  const out: Row = {};
  for (const c of columns.split(',').map((x) => x.trim())) out[c] = row[c];
  return out;
}

export interface MemOpts {
  /** Return an error message to make this call fail. */
  fail?: (q: Q) => string | null;
  /** Called once after the due rows were read, before anything else (a concurrent run). */
  afterFetch?: (tables: Record<string, Row[]>) => void;
  /** Make the NOT NULL on email_tracking.lead_id real. */
  trackingLeadNotNull?: boolean;
  /** Make the database trigger real: an empty lead needs the [drip-v2] body marker. */
  trackingNeedsMarker?: boolean;
  clock?: () => Date;
}

export function memDb(tables: Record<string, Row[]>, opts: MemOpts = {}) {
  const log: Q[] = [];
  let n = 0;
  let fetched = false;
  const from = (table: string) => {
    const q: Q = { table, op: 'select', filters: [], orders: [] };
    let lim = Infinity, single: 'one' | 'maybe' | null = null, wantRows = false;
    // deno-lint-ignore no-explicit-any
    const b: any = {
      select(columns?: string) { if (q.op === 'select') q.columns = columns; else { wantRows = true; q.columns = columns; } return b; },
      update(p: Row) { q.op = 'update'; q.payload = p; return b; },
      insert(p: Row) { q.op = 'insert'; q.payload = p; return b; },
      upsert(p: Row) { q.op = 'upsert'; q.payload = p; return b; },
      eq(c: string, v: unknown) { q.filters.push(['eq', c, v]); return b; },
      lte(c: string, v: unknown) { q.filters.push(['lte', c, v]); return b; },
      order(c: string, o?: { ascending?: boolean; nullsFirst?: boolean }) { q.orders.push({ col: c, asc: o?.ascending !== false, nullsFirst: o?.nullsFirst === true }); return b; },
      limit(k: number) { lim = k; return b; },
      single() { single = 'one'; return b; },
      maybeSingle() { single = 'maybe'; return b; },
      // deno-lint-ignore no-explicit-any
      then(ok: any, bad: any) { return Promise.resolve(run()).then(ok, bad); },
    };
    const rows = () => (tables[table] ??= []);
    const matches = (r: Row) => q.filters.every(([k, c, v]) => k === 'eq' ? r[c] === v : String(r[c]) <= String(v));
    function run() {
      log.push(q);
      const failMsg = opts.fail?.(q);
      if (failMsg) return { data: null, error: { message: failMsg } };
      if (q.op === 'select') {
        let out = rows().filter(matches);
        if (q.orders.length) {
          out = [...out].sort((x, y) => {
            for (const o of q.orders) {
              const a = x[o.col] ?? null, b2 = y[o.col] ?? null;
              if (a === b2) continue;
              if (a === null) return o.nullsFirst ? -1 : 1;
              if (b2 === null) return o.nullsFirst ? 1 : -1;
              return (String(a) < String(b2) ? -1 : 1) * (o.asc ? 1 : -1);
            }
            return 0;
          });
        }
        out = out.slice(0, lim);
        const res = out.map((r) => project(r, q.columns));
        if (table === 'scheduled_emails' && !fetched) { fetched = true; opts.afterFetch?.(tables); }
        if (single === 'one') return res[0] ? { data: res[0], error: null } : { data: null, error: { message: 'no rows' } };
        if (single === 'maybe') return { data: res[0] ?? null, error: null };
        return { data: res, error: null };
      }
      if (q.op === 'update') {
        const hit = rows().filter(matches);
        for (const r of hit) Object.assign(r, q.payload);
        return { data: wantRows ? hit.map((r) => project(r, q.columns)) : null, error: null };
      }
      if (q.op === 'insert') {
        if (table === 'email_tracking' && opts.trackingLeadNotNull && (q.payload?.lead_id ?? null) === null) {
          return { data: null, error: { message: 'null value in column "lead_id" violates not-null constraint' } };
        }
        if (table === 'email_tracking' && opts.trackingNeedsMarker && (q.payload?.lead_id ?? null) === null && !String(q.payload?.body ?? '').startsWith('[drip-v2]')) {
          return { data: null, error: { message: 'email_tracking.lead_id may be empty only for process-drip v2 rows' } };
        }
        n++;
        const row: Row = { id: `${table}-${n}`, ...(table === 'email_tracking' ? { tracking_id: `tid-${n}`, created_at: (opts.clock?.() ?? NOW).toISOString() } : {}), ...q.payload };
        rows().push(row);
        const res = project(row, q.columns);
        return { data: single ? res : [res], error: null };
      }
      // upsert on email, ignore duplicates (email_suppressions)
      if (!rows().some((r) => r.email === q.payload?.email)) {
        n++;
        rows().push({ token: `tok-${n}`, suppressed_at: null, ...q.payload });
      }
      return { data: null, error: null };
    }
    return b;
  };
  return { db: { from }, log, tables };
}

export const brandRow = {
  company_name: 'Sentinel Aerial Inspections', tagline: 'Professional Drone Services',
  color_primary: '#1C1C1C', color_accent: '#FF6B35', color_cta: '#FF6B35', color_light: '#F5F5F0',
  from_email: 'info@example.test', reply_to: 'reply@example.test',
};

let seq = 0;
export function sched(over: Row = {}): Row {
  seq++;
  return {
    id: `s-${seq}`, lead_id: null, recipient_email: `client${seq}@example.test`, recipient_name: 'Pat Client',
    sequence_type: 'post_delivery', sequence_step: 2, status: 'pending',
    scheduled_for: '2026-12-30T13:00:00Z', attempt_count: 0, skip_reason: null, sent_at: null, email_tracking_id: null,
    context: { property_address: '12 Main St', job_preset: 're_pro', delivery_date: '2026-12-01' },
    ...over,
  };
}

export type SendErr = { message: string; name?: string; statusCode?: number };
export function setup(scheduled: Row[], extra: Record<string, Row[]> = {}, opts: MemOpts = {}, sendMode: 'ok' | 'fail' | ((m: OutgoingMail, key: string) => string | SendErr | null) = 'ok') {
  const clock = { t: new Date(NOW) };
  opts = { ...opts, clock: () => clock.t };
  const tables: Record<string, Row[]> = { scheduled_emails: scheduled, brands: [{ slug: 'sai', ...brandRow }], email_tracking: [], email_suppressions: [], drone_leads: [], outreach_log: [], ...extra };
  const m = memDb(tables, opts);
  const sent: OutgoingMail[] = [];
  const keys: string[] = [];
  const deps: DripDeps = {
    db: m.db,
    authorize: async () => ({ ok: true, caller: 'pipeline' }),
    send: async (mail, key) => {
      sent.push(mail);
      keys.push(key);
      const fail = sendMode === 'ok' ? null : sendMode === 'fail' ? 'resend refused' : sendMode(mail, key);
      return fail ? { error: typeof fail === 'string' ? { message: fail } : fail } : { data: { id: 'msg-1' } };
    },
    now: () => clock.t,
    supabaseUrl: SUPABASE_URL,
  };
  return { deps, sent, keys, tables, log: m.log, clock };
}
export const go = async (t: ReturnType<typeof setup>) =>
  await (await handleDrip(new Request('https://x.test/', { method: 'POST' }), t.deps)).json();
export const byId = (t: ReturnType<typeof setup>, id: unknown) => t.tables.scheduled_emails.find((r) => r.id === id)!;
