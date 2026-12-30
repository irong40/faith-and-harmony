// Tests for the rules process-drip runs on each due row: due date, batch size, claim,
// opt-out, lead status, retries and the tracking row. They drive handleDrip against an
// in-memory database that really filters, updates and limits, and returns only the
// columns a select asks for, so a dropped filter or column changes the result.
// Run: deno test --allow-read process-drip/drip_rules.spec.ts (from supabase/functions)
import { assert, assertEquals, assertFalse, assertStringIncludes } from 'https://deno.land/std@0.190.0/testing/asserts.ts';
import { BATCH_LIMIT, handleDrip, isSystemicSendError, MAX_ATTEMPTS, MIN_GIVE_UP_MS } from './handler.ts';
import { getTemplate } from './templates.ts';
import type { DripDeps, OutgoingMail } from './handler.ts';

type Row = Record<string, unknown>;
interface Q {
  table: string;
  op: 'select' | 'update' | 'insert' | 'upsert';
  payload?: Row;
  filters: Array<['eq' | 'lte', string, unknown]>;
  columns?: string;
  orders: Array<{ col: string; asc: boolean; nullsFirst: boolean }>;
}

const NOW = new Date('2026-12-30T14:00:00Z');
const SUPABASE_URL = 'https://proj.example.test';

function project(row: Row, columns?: string): Row {
  if (!columns || columns.trim() === '*') return { ...row };
  const out: Row = {};
  for (const c of columns.split(',').map((x) => x.trim())) out[c] = row[c];
  return out;
}

interface MemOpts {
  /** Return an error message to make this call fail. */
  fail?: (q: Q) => string | null;
  /** Called once after the due rows were read, before anything else (a concurrent run). */
  afterFetch?: (tables: Record<string, Row[]>) => void;
  /** Make the NOT NULL on email_tracking.lead_id real. */
  trackingLeadNotNull?: boolean;
  /** Make the database trigger real: an empty lead needs the [drip-v2] body marker. */
  trackingNeedsMarker?: boolean;
}

function memDb(tables: Record<string, Row[]>, opts: MemOpts = {}) {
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
        const row: Row = { id: `${table}-${n}`, ...(table === 'email_tracking' ? { tracking_id: `tid-${n}` } : {}), ...q.payload };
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

const brandRow = {
  company_name: 'Sentinel Aerial Inspections', tagline: 'Professional Drone Services',
  color_primary: '#1C1C1C', color_accent: '#FF6B35', color_cta: '#FF6B35', color_light: '#F5F5F0',
  from_email: 'info@example.test', reply_to: 'reply@example.test',
};

let seq = 0;
function sched(over: Row = {}): Row {
  seq++;
  return {
    id: `s-${seq}`, lead_id: null, recipient_email: `client${seq}@example.test`, recipient_name: 'Pat Client',
    sequence_type: 'post_delivery', sequence_step: 2, status: 'pending',
    scheduled_for: '2026-12-30T13:00:00Z', attempt_count: 0, skip_reason: null, sent_at: null, email_tracking_id: null,
    context: { property_address: '12 Main St', job_preset: 're_pro', delivery_date: '2026-12-01' },
    ...over,
  };
}

type SendErr = { message: string; name?: string; statusCode?: number };
function setup(scheduled: Row[], extra: Record<string, Row[]> = {}, opts: MemOpts = {}, sendMode: 'ok' | 'fail' | ((m: OutgoingMail) => string | SendErr | null) = 'ok') {
  const clock = { t: new Date(NOW) };
  const tables: Record<string, Row[]> = { scheduled_emails: scheduled, brands: [{ slug: 'sai', ...brandRow }], email_tracking: [], email_suppressions: [], drone_leads: [], outreach_log: [], ...extra };
  const m = memDb(tables, opts);
  const sent: OutgoingMail[] = [];
  const deps: DripDeps = {
    db: m.db,
    authorize: async () => ({ ok: true, caller: 'pipeline' }),
    send: async (mail) => {
      sent.push(mail);
      const fail = sendMode === 'ok' ? null : sendMode === 'fail' ? 'resend refused' : sendMode(mail);
      return fail ? { error: typeof fail === 'string' ? { message: fail } : fail } : { data: { id: 'msg-1' } };
    },
    now: () => clock.t,
    supabaseUrl: SUPABASE_URL,
  };
  return { deps, sent, tables, log: m.log, clock };
}
const go = async (t: ReturnType<typeof setup>) =>
  await (await handleDrip(new Request('https://x.test/', { method: 'POST' }), t.deps)).json();
const byId = (t: ReturnType<typeof setup>, id: unknown) => t.tables.scheduled_emails.find((r) => r.id === id)!;

// ---------------------------------------------------------------------------
// Due date, order and batch size
// ---------------------------------------------------------------------------
Deno.test('due: a row due later than now is not sent; a row due now or earlier is', async () => {
  const future = sched({ scheduled_for: '2026-12-30T14:00:01Z' });
  const exact = sched({ scheduled_for: '2026-12-30T14:00:00.000Z' });
  const past = sched({ scheduled_for: '2026-12-29T13:00:00Z' });
  const t = setup([future, exact, past]);
  const body = await go(t);
  assertEquals(body.sent, 2);
  assertEquals(byId(t, future.id).status, 'pending');
  assertEquals(byId(t, exact.id).status, 'sent');
  assertEquals(byId(t, past.id).status, 'sent');
});

Deno.test('due: only pending rows are read (sent, skipped and cancelled are left alone)', async () => {
  const t = setup([sched({ status: 'sent' }), sched({ status: 'skipped' }), sched({ status: 'cancelled' }), sched()]);
  const body = await go(t);
  assertEquals(body.processed, 1);
  assertEquals(t.sent.length, 1);
});

Deno.test('due: nothing due answers processed 0 and touches nothing else', async () => {
  const t = setup([sched({ scheduled_for: '2027-01-01T00:00:00Z' })]);
  const body = await go(t);
  assertEquals(body, { processed: 0, message: 'No emails due' });
  assertEquals(t.log.length, 1);
});

Deno.test(`batch: at most ${BATCH_LIMIT} rows a run, oldest due first`, async () => {
  const rows = Array.from({ length: 25 }, (_, i) => sched({ scheduled_for: `2026-12-${String(29 + (i % 2)).padStart(2, '0')}T${String(i % 2 ? 1 : 0).padStart(2, '0')}:00:${String(i).padStart(2, '0')}Z` }));
  const t = setup(rows);
  const body = await go(t);
  assertEquals(body.processed, BATCH_LIMIT);
  assertEquals(t.sent.length, BATCH_LIMIT);
  const left = t.tables.scheduled_emails.filter((r) => r.status === 'pending');
  assertEquals(left.length, 5);
  const newestSent = Math.max(...t.tables.scheduled_emails.filter((r) => r.status === 'sent').map((r) => Date.parse(String(r.scheduled_for))));
  const oldestLeft = Math.min(...left.map((r) => Date.parse(String(r.scheduled_for))));
  assert(newestSent <= oldestLeft, 'the 20 oldest went first');
});

Deno.test('batch: one row that fails does not stop the rows after it', async () => {
  const t = setup([sched({ recipient_email: 'bad@example.test' }), sched({ recipient_email: 'good@example.test' })], {}, {}, (m) => m.to[0] === 'bad@example.test' ? 'resend refused' : null);
  const body = await go(t);
  assertEquals(body.sent, 1);
  assertEquals(body.failed, 1);
});

// ---------------------------------------------------------------------------
// Claim: one run, one mail
// ---------------------------------------------------------------------------
Deno.test('claim: a sent row records its time and its tracking row', async () => {
  const r = sched();
  const t = setup([r]);
  await go(t);
  const row = byId(t, r.id);
  assertEquals(row.status, 'sent');
  assertEquals(row.sent_at, NOW.toISOString());
  assertEquals(row.email_tracking_id, t.tables.email_tracking[0].id);
  assertEquals(t.tables.email_tracking[0].status, 'sent');
});

Deno.test('claim: a row another run took first is not mailed, and its tracking row is marked failed', async () => {
  const r = sched();
  const t = setup([r], {}, { afterFetch: (tb) => { tb.scheduled_emails[0].status = 'sent'; } });
  const body = await go(t);
  assertEquals(t.sent.length, 0);
  assertEquals(body.skipped, 1);
  assertEquals(body.sent, 0);
  assertEquals(t.tables.email_tracking[0].status, 'failed');
  assertStringIncludes(String(t.tables.email_tracking[0].error_message), 'Duplicate claim');
});

Deno.test('claim: the claim is made before the mail goes out', async () => {
  const r = sched();
  let statusAtSend = '';
  const t = setup([r]);
  const origSend = t.deps.send!;
  t.deps.send = async (m) => { statusAtSend = String(byId(t, r.id).status); return await origSend(m); };
  await go(t);
  assertEquals(statusAtSend, 'sent');
});

Deno.test('claim: a database error on the claim sends nothing and is not counted against the row', async () => {
  const r = sched();
  const t = setup([r], {}, { fail: (q) => q.table === 'scheduled_emails' && q.op === 'update' && q.payload?.status === 'sent' ? 'db down' : null });
  const body = await go(t);
  assertEquals(t.sent.length, 0);
  assertEquals(body.failed, 1);
  assertEquals(byId(t, r.id).status, 'pending');
  assertEquals(byId(t, r.id).attempt_count, 0);
});

// ---------------------------------------------------------------------------
// Opt-out
// ---------------------------------------------------------------------------
const lead = (status: string) => ({ id: 'lead-1', status, email: 'lead@example.test' });
const outreach = (over: Row = {}) => sched({ lead_id: 'lead-1', sequence_type: 'outreach_drip', sequence_step: 2, recipient_email: 'lead@example.test', context: {}, ...over });

Deno.test('opt-out: an unsubscribed address is not mailed and the row is closed with a reason', async () => {
  const r = outreach();
  const t = setup([r], { drone_leads: [lead('contacted')], email_suppressions: [{ email: 'lead@example.test', token: 'tok-x', suppressed_at: '2026-12-01T00:00:00Z' }] });
  const body = await go(t);
  assertEquals(t.sent.length, 0);
  assertEquals(body.skipped, 1);
  assertEquals(byId(t, r.id).status, 'skipped');
  assertEquals(byId(t, r.id).skip_reason, 'Recipient unsubscribed');
  assertEquals(t.tables.email_tracking.length, 0);
});

Deno.test('opt-out: marketing mail carries that address\'s unsubscribe link, the opt-out wording and the postal address', async () => {
  const r = outreach();
  const t = setup([r], { drone_leads: [lead('contacted')], email_suppressions: [{ email: 'lead@example.test', token: 'tok-abc', suppressed_at: null }] });
  await go(t);
  assertEquals(t.sent.length, 1);
  assertStringIncludes(t.sent[0].html, `${SUPABASE_URL}/functions/v1/email-unsubscribe?t=tok-abc`);
  assertStringIncludes(t.sent[0].html, 'Unsubscribe');
  assertStringIncludes(t.sent[0].html, '4221 Quailshire Ct');
});

Deno.test('opt-out: a first-contact address gets a token made for it and then the link', async () => {
  const r = outreach();
  const t = setup([r], { drone_leads: [lead('new')] });
  await go(t);
  assertEquals(t.tables.email_suppressions.length, 1);
  assertEquals(t.tables.email_suppressions[0].email, 'lead@example.test');
  assertEquals(t.tables.email_suppressions[0].source, 'drip:outreach_drip');
  assertStringIncludes(t.sent[0].html, `email-unsubscribe?t=${t.tables.email_suppressions[0].token}`);
});

Deno.test('opt-out: the construction sequence is marketing too (link present)', async () => {
  const r = outreach({ sequence_type: 'outreach_construction', sequence_step: 1 });
  const t = setup([r], { drone_leads: [lead('new')] });
  await go(t);
  assertStringIncludes(t.sent[0].html, 'email-unsubscribe?t=');
});

Deno.test('opt-out: when the opt-out state cannot be read nothing is mailed and the row stays pending', async () => {
  const r = outreach();
  const t = setup([r], { drone_leads: [lead('contacted')] }, { fail: (q) => q.table === 'email_suppressions' && q.op === 'select' ? 'read failed' : null });
  const body = await go(t);
  assertEquals(t.sent.length, 0);
  assertEquals(body.failed, 1);
  assertEquals(byId(t, r.id).status, 'pending');
  assertEquals(t.tables.email_tracking.length, 0);
});

Deno.test('opt-out: an address with no token is not mailed', async () => {
  const r = outreach();
  const t = setup([r], { drone_leads: [lead('contacted')], email_suppressions: [{ email: 'lead@example.test', token: null, suppressed_at: null }] });
  await go(t);
  assertEquals(t.sent.length, 0);
});

Deno.test('opt-out: a failed token write alone does not stop a mail whose token can be read', async () => {
  const r = outreach();
  const t = setup([r], { drone_leads: [lead('contacted')], email_suppressions: [{ email: 'lead@example.test', token: 'tok-1', suppressed_at: null }] }, { fail: (q) => q.op === 'upsert' ? 'write failed' : null });
  await go(t);
  assertEquals(t.sent.length, 1);
});

// Post-delivery step 2 asks how the job went and step 4 offers another flight: both are
// treated as promotion. Step 3 is not queued by the trigger and stays service mail.
const CLIENT = 'client1@example.test';
const pd = (step: number, over: Row = {}) => sched({ sequence_type: 'post_delivery', sequence_step: step, recipient_email: CLIENT, ...over });
const optedOut = [{ email: CLIENT, token: 'tok-out', suppressed_at: '2026-12-01T00:00:00Z' }];

for (const step of [2, 4]) {
  Deno.test(`opt-out: an opted-out address gets no post-delivery step ${step}; the row is closed with a reason`, async () => {
    const r = pd(step);
    const t = setup([r], { email_suppressions: structuredClone(optedOut) });
    const body = await go(t);
    assertEquals(t.sent.length, 0);
    assertEquals(body.skipped, 1);
    assertEquals(byId(t, r.id).status, 'skipped');
    assertEquals(byId(t, r.id).skip_reason, 'Recipient unsubscribed');
    assertEquals(t.tables.email_tracking.length, 0);
  });

  Deno.test(`opt-out: post-delivery step ${step} carries a working unsubscribe link and the postal address`, async () => {
    const t = setup([pd(step)], { email_suppressions: [{ email: CLIENT, token: 'tok-ok', suppressed_at: null }] });
    await go(t);
    assertEquals(t.sent.length, 1);
    assertStringIncludes(t.sent[0].html, `${SUPABASE_URL}/functions/v1/email-unsubscribe?t=tok-ok`);
    assertStringIncludes(t.sent[0].html, 'Unsubscribe');
    assertStringIncludes(t.sent[0].html, '4221 Quailshire Ct');
    assertStringIncludes(t.sent[0].html, 'You received this because we recently delivered work for you.');
    assertFalse(t.sent[0].html.includes('may be useful to your business'));
  });

  Deno.test(`opt-out: post-delivery step ${step} with an unreadable opt-out state is held, not sent, not counted`, async () => {
    const r = pd(step);
    const t = setup([r], {}, { fail: (q) => q.table === 'email_suppressions' && q.op === 'select' ? 'read failed' : null });
    const body = await go(t);
    assertEquals(t.sent.length, 0);
    assertEquals(body.failed, 1);
    assertEquals(byId(t, r.id).status, 'pending');
    assertEquals(byId(t, r.id).attempt_count, 0);
  });
}

Deno.test('opt-out: both post-delivery mails to an opted-out address are refused, and a normal address next to it still gets both', async () => {
  const rows = [pd(2), pd(4), pd(2, { recipient_email: 'other@example.test' }), pd(4, { recipient_email: 'other@example.test' })];
  const t = setup(rows, { email_suppressions: structuredClone(optedOut) });
  await go(t);
  assertEquals(t.sent.map((m) => m.to[0]).sort(), ['other@example.test', 'other@example.test']);
});

Deno.test('opt-out: the address is matched without regard to capital letters or spaces', async () => {
  const t = setup([pd(2, { recipient_email: 'Client1@Example.test' })], { email_suppressions: structuredClone(optedOut) });
  await go(t);
  assertEquals(t.sent.length, 0);
  assertEquals(t.tables.email_suppressions.length, 1);
});

Deno.test('opt-out: a client with no lead gets a token made for the address (no lead needed), keyed in lower case', async () => {
  const t = setup([pd(2, { recipient_email: 'New.Client@Example.test', lead_id: null })]);
  await go(t);
  assertEquals(t.tables.email_suppressions.length, 1);
  assertEquals(t.tables.email_suppressions[0].email, 'new.client@example.test');
  assertEquals(t.tables.email_suppressions[0].source, 'drip:post_delivery');
  assertStringIncludes(t.sent[0].html, `email-unsubscribe?t=${t.tables.email_suppressions[0].token}`);
});

Deno.test('opt-out: post-delivery step 3 stays service mail: no suppression lookup, no link', async () => {
  const t = setup([pd(3)], { email_suppressions: structuredClone(optedOut) });
  await go(t);
  assertEquals(t.sent.length, 1);
  assertFalse(t.log.some((q) => q.table === 'email_suppressions'));
  assertFalse(t.sent[0].html.includes('email-unsubscribe'));
});

Deno.test('opt-out: cold outreach keeps its own opt-out wording', async () => {
  const t = setup([outreach()], { drone_leads: [lead('contacted')] });
  await go(t);
  assertStringIncludes(t.sent[0].html, 'may be useful to your business');
});

// ---------------------------------------------------------------------------
// Lead status
// ---------------------------------------------------------------------------
Deno.test('lead: an outreach row for a lead who became a client is skipped with a reason', async () => {
  const r = outreach();
  const t = setup([r], { drone_leads: [lead('client')] });
  const body = await go(t);
  assertEquals(t.sent.length, 0);
  assertEquals(body.skipped, 1);
  assertEquals(byId(t, r.id).skip_reason, 'Lead already converted to client');
});

Deno.test('lead: an outreach row for a lead who said not interested is skipped with a reason', async () => {
  const r = outreach();
  const t = setup([r], { drone_leads: [lead('contacted')], outreach_log: [{ lead_id: 'lead-1', outcome: 'not_interested' }] });
  await go(t);
  assertEquals(t.sent.length, 0);
  assertEquals(byId(t, r.id).skip_reason, 'Lead marked not interested');
});

Deno.test('lead: another lead\'s not-interested note does not stop this lead', async () => {
  const t = setup([outreach()], { drone_leads: [lead('contacted')], outreach_log: [{ lead_id: 'lead-OTHER', outcome: 'not_interested' }, { lead_id: 'lead-1', outcome: 'email_sent' }] });
  await go(t);
  assertEquals(t.sent.length, 1);
});

Deno.test('lead: a non-outreach row for a lead who is a client still sends (the check is for cold outreach only)', async () => {
  const t = setup([sched({ lead_id: 'lead-1', sequence_type: 'vapi_followup', sequence_step: 1, recipient_email: 'lead@example.test', context: {} })], { drone_leads: [lead('client')] });
  await go(t);
  assertEquals(t.sent.length, 1);
});

Deno.test('lead: a row with no lead (post-delivery) reads no lead and no outreach log', async () => {
  const t = setup([sched()]);
  await go(t);
  assertFalse(t.log.some((q) => q.table === 'drone_leads' || (q.table === 'outreach_log' && q.op === 'select')));
});

Deno.test('lead: step 1 of cold outreach moves a new lead to contacted and logs the mail; step 2 and a contacted lead do not', async () => {
  const a = setup([outreach({ sequence_step: 1 })], { drone_leads: [lead('new')] });
  await go(a);
  assertEquals(a.tables.drone_leads[0].status, 'contacted');
  assertEquals(a.tables.outreach_log.filter((x) => x.outcome === 'email_sent').length, 1);
  const b = setup([outreach({ sequence_step: 2 })], { drone_leads: [lead('new')] });
  await go(b);
  assertEquals(b.tables.drone_leads[0].status, 'new');
  const c = setup([outreach({ sequence_step: 1 })], { drone_leads: [lead('replied')] });
  await go(c);
  assertEquals(c.tables.drone_leads[0].status, 'replied');
});

Deno.test('lead: a failed outreach log write after a sent mail is reported but does not undo the send', async () => {
  const r = outreach({ sequence_step: 2 });
  const t = setup([r], { drone_leads: [lead('contacted')] }, { fail: (q) => q.table === 'outreach_log' && q.op === 'insert' ? 'log failed' : null });
  const body = await go(t);
  assertEquals(body.sent, 1);
  assertEquals(byId(t, r.id).status, 'sent');
  assert(body.errors.some((e: string) => e.includes('outreach_log')));
});

Deno.test('template: a step with no template is skipped with a reason and nothing is mailed', async () => {
  const r = sched({ sequence_step: 9 });
  const t = setup([r]);
  const body = await go(t);
  assertEquals(t.sent.length, 0);
  assertEquals(body.skipped, 1);
  assertEquals(byId(t, r.id).skip_reason, 'No template for post_delivery step 9');
});

// ---------------------------------------------------------------------------
// The tracking row (post-delivery rows have no lead)
// ---------------------------------------------------------------------------
Deno.test('tracking: a post-delivery row with no lead is tracked and mailed (lead_id may be empty)', async () => {
  const r = sched();
  const t = setup([r], {}, { trackingLeadNotNull: false });
  const body = await go(t);
  assertEquals(body.sent, 1);
  assertEquals(t.tables.email_tracking[0].lead_id, null);
  assertStringIncludes(t.sent[0].html, `${SUPABASE_URL}/functions/v1/track-email?t=${t.tables.email_tracking[0].tracking_id}&a=open`);
});

Deno.test('tracking: with the old NOT NULL still in place the row is not mailed and is held, never counted (the fault this branch fixes)', async () => {
  const r = sched();
  const t = setup([r], {}, { trackingLeadNotNull: true });
  for (let i = 0; i < 40; i++) { await go(t); t.clock.t = new Date(t.clock.t.getTime() + 2 * 3600e3); r.scheduled_for = t.clock.t.toISOString(); }
  assertEquals(t.sent.length, 0);
  assertEquals(byId(t, r.id).status, 'pending');
  assertEquals(byId(t, r.id).attempt_count, 0);
  const once = setup([sched()], {}, { trackingLeadNotNull: true });
  assertEquals((await go(once)).failed, 1, 'one failure is reported once');
});

Deno.test('tracking: the tracking body starts with the [drip-v2] marker the database trigger needs; without it an empty lead is refused', async () => {
  const r = sched();
  const ok = setup([r], {}, { trackingNeedsMarker: true });
  await go(ok);
  assertEquals(ok.sent.length, 1);
  assert(String(ok.tables.email_tracking[0].body).startsWith('[drip-v2]'));
  const o = outreach();
  const withLead = setup([o], { drone_leads: [lead('contacted')] }, { trackingNeedsMarker: true });
  await go(withLead);
  assertEquals(withLead.sent.length, 1);
});

Deno.test('tracking: a lead-linked row keeps its lead on the tracking row', async () => {
  const t = setup([outreach()], { drone_leads: [lead('contacted')] }, { trackingLeadNotNull: true });
  await go(t);
  assertEquals(t.tables.email_tracking[0].lead_id, 'lead-1');
  assertEquals(t.sent.length, 1);
});

// ---------------------------------------------------------------------------
// Retries: a bad day never closes real mail; a row that is itself bad is closed only
// after 5 counted failures AND 3 days, with a reason the office watchdog finds
// ---------------------------------------------------------------------------
const HOUR = 3600e3, DAY = 24 * HOUR;
const advance = (t: ReturnType<typeof setup>, ms: number) => { t.clock.t = new Date(t.clock.t.getTime() + ms); };
/** The watchdog looks for this in skipped rows (health-watchdog.sh: skip_reason like *Send failed*). */
const WATCHDOG_WORDS = 'Send failed';
const bad = 'bad@example.test';
const rejectBad = (m: OutgoingMail) => (m.to[0] === bad ? { message: 'The recipient address is not valid', name: 'validation_error', statusCode: 422 } : null);
const outreachRow = (n: number, over: Row = {}) => outreach({ id: `o-${n}`, lead_id: `lead-${n}`, recipient_email: `lead${n}@example.test`, scheduled_for: '2026-12-30T08:00:00Z', ...over });

Deno.test('limits: 5 attempts and 3 days, pinned to their literal values', () => {
  assertEquals(MAX_ATTEMPTS, 5);
  assertEquals(MIN_GIVE_UP_MS, 3 * 24 * 60 * 60 * 1000);
  assertEquals(MIN_GIVE_UP_MS, 259200000);
});

Deno.test('retries: a refused send in a run where nothing else was mailed is held, not counted, with the watchdog words', async () => {
  const r = sched();
  const t = setup([r], {}, {}, 'fail');
  const body = await go(t);
  assertEquals(body.failed, 1);
  const row = byId(t, r.id);
  assertEquals(row.status, 'pending');
  assertEquals(row.attempt_count, 0);
  assertEquals(row.sent_at, null);
  assertEquals(row.email_tracking_id, null);
  assertEquals(row.last_failed_at, NOW.toISOString());
  assertEquals(row.skip_reason, 'Send failed (will retry): resend refused');
});

Deno.test('outage: Resend refuses everything for 11 days (as in April); every outreach mail still goes out afterwards, none counted', async () => {
  const rows = [outreachRow(1), outreachRow(2), outreachRow(3)];
  let down = true;
  const t = setup(rows, { drone_leads: [1, 2, 3].map((n) => ({ id: `lead-${n}`, status: 'contacted', email: `lead${n}@example.test` })) }, {},
    () => (down ? { message: 'The faithandharmonyllc.com domain is not verified', name: 'validation_error', statusCode: 403 } : null));
  for (let i = 0; i < 11 * 6; i++) { await go(t); advance(t, 4 * HOUR); } // every 4 hours is stricter than the 6 runs a day it really is
  for (const r of rows) {
    assertEquals(byId(t, r.id).status, 'pending');
    assertEquals(byId(t, r.id).attempt_count, 0);
    assertEquals(byId(t, r.id).first_failed_at ?? null, null);
  }
  down = false;
  await go(t);
  assertEquals(rows.map((r) => byId(t, r.id).status), ['sent', 'sent', 'sent']);
});

Deno.test('outage: the same 11 days with a validation-style error and 60 rows waiting: nothing is lost, all 60 go out over three runs', async () => {
  const rows = Array.from({ length: 60 }, (_, i) => outreachRow(i + 1));
  const leads = rows.map((r) => ({ id: r.lead_id, status: 'contacted', email: r.recipient_email }));
  let down = true;
  const t = setup(rows, { drone_leads: leads }, {}, () => (down ? { message: 'Invalid request', name: 'validation_error', statusCode: 422 } : null));
  for (let i = 0; i < 70; i++) { await go(t); advance(t, 4 * HOUR); }
  assertEquals(rows.filter((r) => byId(t, r.id).attempt_count !== 0 || byId(t, r.id).status !== 'pending').length, 0);
  down = false;
  for (let i = 0; i < 3; i++) await go(t);
  assertEquals(rows.filter((r) => byId(t, r.id).status === 'sent').length, 60);
});

Deno.test('outage: a database fault in the tracking table for days closes nothing', async () => {
  const r = outreachRow(1);
  const t = setup([r], { drone_leads: [{ id: 'lead-1', status: 'contacted', email: 'lead1@example.test' }] }, { fail: (q) => (q.table === 'email_tracking' && q.op === 'insert' ? 'db down' : null) });
  for (let i = 0; i < 60; i++) { await go(t); advance(t, 4 * HOUR); }
  assertEquals(byId(t, r.id).status, 'pending');
  assertEquals(byId(t, r.id).attempt_count, 0);
});

Deno.test('outage: an unreadable opt-out list for days closes nothing', async () => {
  const r = outreachRow(1);
  const t = setup([r], { drone_leads: [{ id: 'lead-1', status: 'contacted', email: 'lead1@example.test' }] }, { fail: (q) => (q.table === 'email_suppressions' ? 'read failed' : null) });
  for (let i = 0; i < 60; i++) { await go(t); advance(t, 4 * HOUR); }
  assertEquals(byId(t, r.id).status, 'pending');
  assertEquals(byId(t, r.id).attempt_count, 0);
  assertEquals(t.sent.length, 0);
});

Deno.test('own fault: a row refused while other mail goes out is counted, and is closed only at the first failing run 3 days after its first counted failure', async () => {
  const badRow = sched({ recipient_email: bad, id: 'bad-1', scheduled_for: '2026-12-30T13:00:00Z', sequence_step: 3 });
  const t = setup([badRow], {}, {}, rejectBad);
  const start = t.clock.t.getTime();
  let closedAt = -1;
  for (let i = 0; i <= 40; i++) {
    t.tables.scheduled_emails.push(sched({ id: `good-${i}`, scheduled_for: t.clock.t.toISOString(), sequence_step: 3 }));
    await go(t);
    const row = byId(t, 'bad-1');
    if (row.status === 'skipped') { closedAt = t.clock.t.getTime() - start; break; }
    assertEquals(row.status, 'pending');
    assertEquals(row.attempt_count, i + 1);
    advance(t, 2 * HOUR);
  }
  assertEquals(closedAt, 3 * DAY, 'closed at exactly 72 hours after the first counted failure');
  const row = byId(t, 'bad-1');
  assertEquals(row.closed_at, t.clock.t.toISOString());
  assert(String(row.skip_reason).startsWith(`${WATCHDOG_WORDS}, gave up after`), String(row.skip_reason));
  assertStringIncludes(String(row.skip_reason), 'Last error: The recipient address is not valid');
});

Deno.test('own fault: 5 counted failures within one day do not close the row', async () => {
  const badRow = sched({ recipient_email: bad, id: 'bad-1', scheduled_for: '2026-12-30T13:00:00Z', sequence_step: 3 });
  const t = setup([badRow], {}, {}, rejectBad);
  for (let i = 0; i < 12; i++) { t.tables.scheduled_emails.push(sched({ id: `g${i}`, scheduled_for: t.clock.t.toISOString(), sequence_step: 3 })); await go(t); advance(t, 2 * HOUR); }
  assertEquals(byId(t, 'bad-1').status, 'pending');
  assertEquals(byId(t, 'bad-1').attempt_count, 12);
});

Deno.test('own fault: 4 counted failures over 10 days do not close the row; the 5th does', async () => {
  const badRow = sched({ recipient_email: bad, id: 'bad-1', scheduled_for: '2026-12-30T13:00:00Z', sequence_step: 3, attempt_count: 3, first_failed_at: new Date(NOW.getTime() - 10 * DAY).toISOString() });
  const t = setup([badRow], {}, {}, rejectBad);
  t.tables.scheduled_emails.push(sched({ id: 'g1', sequence_step: 3 }));
  await go(t);
  assertEquals(byId(t, 'bad-1').status, 'pending');
  assertEquals(byId(t, 'bad-1').attempt_count, 4);
  t.tables.scheduled_emails.push(sched({ id: 'g2', sequence_step: 3 }));
  await go(t);
  assertEquals(byId(t, 'bad-1').status, 'skipped');
  assertEquals(byId(t, 'bad-1').attempt_count, 5);
});

for (const [name, err] of [
  ['rate limit 429', { message: 'Too many requests', name: 'rate_limit_exceeded', statusCode: 429 }],
  ['server error 500', { message: 'Internal error', name: 'application_error', statusCode: 500 }],
  ['bad key 401', { message: 'API key is invalid', name: 'invalid_api_key', statusCode: 401 }],
  ['domain 403', { message: 'The domain is not verified', name: 'validation_error', statusCode: 403 }],
  ['daily quota', { message: 'You have reached your daily email sending quota', name: 'daily_quota_exceeded' }],
  ['network', { message: 'fetch failed' }],
] as Array<[string, SendErr]>) {
  Deno.test(`own fault: a ${name} error is never counted against a row, even when other mail went out`, async () => {
    const badRow = sched({ recipient_email: bad, id: 'bad-1', sequence_step: 3 });
    const t = setup([badRow, sched({ id: 'good', sequence_step: 3 })], {}, {}, (m) => (m.to[0] === bad ? err : null));
    const body = await go(t);
    assertEquals(body.sent, 1);
    assertEquals(byId(t, 'bad-1').status, 'pending');
    assertEquals(byId(t, 'bad-1').attempt_count, 0);
    assert(isSystemicSendError(err));
  });
}

Deno.test('own fault: a plain recipient-specific error is not classed as systemic', () => {
  assertFalse(isSystemicSendError({ message: 'The recipient address is not valid', name: 'validation_error', statusCode: 422 }));
});

Deno.test('own fault: a template that throws for one row is counted at once, even in a run that sent nothing', async () => {
  const hostile = sched({ id: 'boom', context: new Proxy({}, { get() { throw new Error('boom'); }, ownKeys() { throw new Error('boom'); }, has() { throw new Error('boom'); } }) });
  const t = setup([hostile]);
  const body = await go(t);
  assertEquals(body.failed, 1);
  assertEquals(byId(t, 'boom').attempt_count, 1);
  assertEquals(byId(t, 'boom').status, 'pending');
  assertEquals(String(byId(t, 'boom').skip_reason).startsWith('Send failed (will retry, attempt 1 of 5)'), true);
});

Deno.test('batch: 20 rows that are each at fault cannot keep a good row out of the batch', async () => {
  const badRows = Array.from({ length: BATCH_LIMIT }, (_, i) => sched({ id: `b${i}`, recipient_email: bad, scheduled_for: `2026-12-29T01:00:${String(i).padStart(2, '0')}Z`, sequence_step: 3 }));
  const t = setup(badRows, {}, {}, rejectBad);
  await go(t); // nothing else to mail: held, not counted
  t.tables.scheduled_emails.push(sched({ id: 'good', scheduled_for: '2026-12-30T13:30:00Z', sequence_step: 3 }));
  const body = await go(t);
  assertEquals(body.sent, 1);
  assertEquals(byId(t, 'good').status, 'sent');
});

Deno.test('watchdog: every reason this function writes for a row it holds or closes starts with or contains "Send failed"', async () => {
  const held = sched({ id: 'h' });
  const t1 = setup([held], {}, {}, 'fail');
  await go(t1);
  assertStringIncludes(String(byId(t1, 'h').skip_reason), WATCHDOG_WORDS);
  const counted = sched({ id: 'c', recipient_email: bad, sequence_step: 3 });
  const t2 = setup([counted, sched({ id: 'g', sequence_step: 3 })], {}, {}, rejectBad);
  await go(t2);
  assertStringIncludes(String(byId(t2, 'c').skip_reason), WATCHDOG_WORDS);
  const late = sched({ id: 'l', scheduled_for: new Date(NOW.getTime() - 5 * DAY).toISOString() });
  const t3 = setup([late]);
  await go(t3);
  assertEquals(byId(t3, 'l').status, 'skipped');
  assertStringIncludes(String(byId(t3, 'l').skip_reason), WATCHDOG_WORDS);
});

Deno.test('retries: a row that failed in one run and succeeds in the next is sent once', async () => {
  const r = sched();
  let calls = 0;
  const t = setup([r], {}, {}, () => (++calls < 3 ? 'resend refused' : null));
  await go(t); await go(t); await go(t);
  assertEquals(byId(t, r.id).status, 'sent');
  assertEquals(t.sent.length, 3);
  await go(t);
  assertEquals(t.sent.length, 3);
});

Deno.test('retries: an error reason is one line and at most 150 characters', async () => {
  const r = sched();
  const t = setup([r], {}, {}, () => `bad\r\nBcc: x${'y'.repeat(400)}`);
  await go(t);
  const reason = String(byId(t, r.id).skip_reason);
  assertFalse(/[\r\n]/.test(reason));
  assert(reason.length <= 'Send failed (will retry): '.length + 150);
});

Deno.test('retries: before the migration (no new columns) holds and sends still work, written without them', async () => {
  const r = sched();
  const t = setup([r], {}, { fail: (q) => (q.table === 'scheduled_emails' && ((q.payload && ('last_failed_at' in q.payload || 'attempt_count' in q.payload || 'closed_at' in q.payload)) || q.orders.some((o) => o.col === 'last_failed_at')) ? 'column last_failed_at does not exist' : null) }, 'fail');
  const body = await go(t);
  assertEquals(body.processed, 1);
  assertEquals(body.failed, 1);
  const row = byId(t, r.id);
  assertEquals(row.status, 'pending');
  assertEquals(row.email_tracking_id, null);
  assertStringIncludes(String(row.skip_reason), 'Send failed (will retry)');
  assertFalse(body.errors.some((e: string) => e.startsWith('Revert:')));
});

Deno.test('retries: any other error on the counter write is reported, not hidden behind a fallback', async () => {
  const badRow = sched({ recipient_email: bad, id: 'bad-1', sequence_step: 3 });
  const t = setup([badRow, sched({ id: 'g', sequence_step: 3 })], {}, { fail: (q) => (q.table === 'scheduled_emails' && q.payload && 'attempt_count' in q.payload ? 'permission denied for table scheduled_emails' : null) }, rejectBad);
  const body = await go(t);
  assert(body.errors.some((e: string) => e.includes('Attempt count for bad-1 not saved')), JSON.stringify(body.errors));
  assertEquals(byId(t, 'bad-1').attempt_count, 0);
});

Deno.test('retries: when the row cannot be put back at all the failure is reported loudly', async () => {
  const r = sched();
  const t = setup([r], {}, { fail: (q) => (q.table === 'scheduled_emails' && q.op === 'update' && q.payload?.status === 'pending' ? 'db down' : null) }, 'fail');
  const body = await go(t);
  assert(body.errors.some((e: string) => e.startsWith('Revert:')));
});

Deno.test('retries: an unexpected error before the claim holds the row and does not count it', async () => {
  const r = sched();
  const t = setup([r]);
  const orig = t.deps.db.from;
  t.deps.db.from = (table: string) => { if (table === 'email_tracking') throw new Error('boom'); return orig(table); };
  const body = await go(t);
  assertEquals(body.failed, 1);
  assertEquals(byId(t, r.id).status, 'pending');
  assertEquals(byId(t, r.id).attempt_count, 0);
});

Deno.test('retries: a row cancelled by hand while its send was failing is not put back to pending', async () => {
  const r = sched();
  const t = setup([r], {}, {}, 'fail');
  const origSend = t.deps.send!;
  t.deps.send = async (m) => { byId(t, r.id).status = 'cancelled'; return await origSend(m); };
  await go(t);
  assertEquals(byId(t, r.id).status, 'cancelled');
});

// ---------------------------------------------------------------------------
// Too late for the wording
// ---------------------------------------------------------------------------
const daysAgo = (n: number) => new Date(NOW.getTime() - n * DAY - HOUR).toISOString();

Deno.test('late: step 2 ("about a week since") is sent up to 3 days late and closed, with a visible reason, after that', async () => {
  const ok = sched({ id: 'ok', scheduled_for: daysAgo(2) });
  const late = sched({ id: 'late', scheduled_for: daysAgo(4) });
  const t = setup([ok, late]);
  const body = await go(t);
  assertEquals(t.sent.length, 1);
  assertEquals(byId(t, 'ok').status, 'sent');
  assertEquals(byId(t, 'late').status, 'skipped');
  assertEquals(body.skipped, 1);
  assertEquals(byId(t, 'late').closed_at, NOW.toISOString());
  assert(/^Send failed, too late to send: due 4 days ago/.test(String(byId(t, 'late').skip_reason)), String(byId(t, 'late').skip_reason));
});

Deno.test('late: step 4 ("about a month since") is sent up to 10 days late and closed after that', async () => {
  const t = setup([pd(4, { id: 'a', recipient_email: 'a@example.test', scheduled_for: daysAgo(9) }), pd(4, { id: 'b', recipient_email: 'b@example.test', scheduled_for: daysAgo(11) })]);
  await go(t);
  assertEquals(byId(t, 'a').status, 'sent');
  assertEquals(byId(t, 'b').status, 'skipped');
  assertStringIncludes(String(byId(t, 'b').skip_reason), 'too late');
});

Deno.test('late: after an 11-day outage the post-delivery mails are closed with the reason and the outreach mails go out', async () => {
  const rows = [sched({ id: 'pd2', scheduled_for: '2026-12-30T13:00:00Z' }), outreachRow(1)];
  let down = true;
  const t = setup(rows, { drone_leads: [{ id: 'lead-1', status: 'contacted', email: 'lead1@example.test' }] }, {}, () => (down ? { message: 'domain not verified', statusCode: 403 } : null));
  for (let i = 0; i < 11 * 6; i++) { await go(t); advance(t, 4 * HOUR); }
  down = false;
  await go(t);
  assertEquals(byId(t, 'o-1').status, 'sent');
  assertEquals(byId(t, 'pd2').status, 'skipped');
  assertStringIncludes(String(byId(t, 'pd2').skip_reason), 'Send failed, too late to send');
});

Deno.test('late: outreach rows and steps without a date in the wording are never closed for lateness', async () => {
  const t = setup([outreachRow(1, { scheduled_for: '2026-11-01T13:00:00Z' }), sched({ id: 's3', sequence_step: 3, scheduled_for: '2026-11-01T13:00:00Z' })], { drone_leads: [{ id: 'lead-1', status: 'contacted', email: 'lead1@example.test' }] });
  await go(t);
  assertEquals(t.sent.length, 2);
});

Deno.test('late: if the too-late row cannot be closed it is counted as failed, not hidden', async () => {
  const t = setup([sched({ id: 'late', scheduled_for: daysAgo(5) })], {}, { fail: (q) => (q.table === 'scheduled_emails' && q.op === 'update' ? 'db down' : null) });
  const body = await go(t);
  assertEquals(body.failed, 1);
  assertEquals(t.sent.length, 0);
});

// ---------------------------------------------------------------------------
// Subject line when the job has no site address
// ---------------------------------------------------------------------------
Deno.test('subject: with no site address step 2 reads naturally for every job type, with no em dash', () => {
  const presets = ['re_basic', 're_pro', 'luxury', 'commercial', 'adiat', 'adiat_roof', 'adiat_insurance', 'thermal_inspection', 'construction', 'hybrid_bc', 'mapping', 'survey_civil', 'corridor_mapping', 'mining_volumetrics', 'forestry_chm', 'scene_reconstruction', 'wildlife_census_thermal', 'vegetation', 'gaussian_splat', 'video', 'cemetery', 'something_new'];
  const brand = { navy: '#1C1C1C', sky: '#FF6B35', accent: '#FF6B35', light: '#F5F5F0', companyName: 'Sentinel Aerial Inspections', tagline: 't', fromEmail: 'a@example.test', replyTo: 'a@example.test', phone: '757.843.8772', website: 'example.test', postalAddress: '1 Main St' };
  for (const p of presets) {
    const tpl = getTemplate('post_delivery', 2, { recipient_name: 'Pat Client', recipient_email: 'c@example.test', lead_id: null as unknown as string, context: { job_preset: p } }, brand)!;
    assert(/^How did we do on your [a-z0-9 ]+\?$/i.test(tpl.subject), `${p}: ${tpl.subject}`);
    assertFalse(tpl.subject.includes('deliverables'));
    assertFalse(/[\u2012-\u2015]/.test(tpl.subject));
  }
  const withSite = getTemplate('post_delivery', 2, { recipient_name: 'Pat', recipient_email: 'c@example.test', lead_id: null as unknown as string, context: { property_address: '12 Main St', job_preset: 're_pro' } }, brand)!;
  assertEquals(withSite.subject, 'How did we do at 12 Main St?');
});

Deno.test('own fault: the status code alone marks 401, 403, 429 and every 5xx as hitting everyone', () => {
  for (const statusCode of [401, 403, 429, 500, 502, 503]) assert(isSystemicSendError({ message: 'x', statusCode }), String(statusCode));
  assertFalse(isSystemicSendError({ message: 'x', statusCode: 422 }));
  assertFalse(isSystemicSendError({ message: 'x', statusCode: 400 }));
});
