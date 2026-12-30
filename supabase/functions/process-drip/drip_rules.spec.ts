// Tests for the rules process-drip runs on each due row: due date, batch size, claim,
// opt-out, lead status, retries and the tracking row. They drive handleDrip against an
// in-memory database that really filters, updates and limits, and returns only the
// columns a select asks for, so a dropped filter or column changes the result.
// Run: deno test --allow-read process-drip/drip_rules.spec.ts (from supabase/functions)
import { assert, assertEquals, assertFalse, assertStringIncludes } from 'https://deno.land/std@0.190.0/testing/asserts.ts';
import { BATCH_LIMIT, handleDrip, MAX_ATTEMPTS } from './handler.ts';
import type { DripDeps, OutgoingMail } from './handler.ts';

type Row = Record<string, unknown>;
interface Q {
  table: string;
  op: 'select' | 'update' | 'insert' | 'upsert';
  payload?: Row;
  filters: Array<['eq' | 'lte', string, unknown]>;
  columns?: string;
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
}

function memDb(tables: Record<string, Row[]>, opts: MemOpts = {}) {
  const log: Q[] = [];
  let n = 0;
  let fetched = false;
  const from = (table: string) => {
    const q: Q = { table, op: 'select', filters: [] };
    let orderCol: string | null = null, asc = true, lim = Infinity, single: 'one' | 'maybe' | null = null, wantRows = false;
    // deno-lint-ignore no-explicit-any
    const b: any = {
      select(columns?: string) { if (q.op === 'select') q.columns = columns; else { wantRows = true; q.columns = columns; } return b; },
      update(p: Row) { q.op = 'update'; q.payload = p; return b; },
      insert(p: Row) { q.op = 'insert'; q.payload = p; return b; },
      upsert(p: Row) { q.op = 'upsert'; q.payload = p; return b; },
      eq(c: string, v: unknown) { q.filters.push(['eq', c, v]); return b; },
      lte(c: string, v: unknown) { q.filters.push(['lte', c, v]); return b; },
      order(c: string, o?: { ascending?: boolean }) { orderCol = c; asc = o?.ascending !== false; return b; },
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
        if (orderCol) { const c = orderCol; out = [...out].sort((x, y) => (String(x[c]) < String(y[c]) ? -1 : 1) * (asc ? 1 : -1)); }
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

function setup(scheduled: Row[], extra: Record<string, Row[]> = {}, opts: MemOpts = {}, sendMode: 'ok' | 'fail' | ((m: OutgoingMail) => string | null) = 'ok') {
  const tables: Record<string, Row[]> = { scheduled_emails: scheduled, brands: [{ slug: 'sai', ...brandRow }], email_tracking: [], email_suppressions: [], drone_leads: [], outreach_log: [], ...extra };
  const m = memDb(tables, opts);
  const sent: OutgoingMail[] = [];
  const deps: DripDeps = {
    db: m.db,
    authorize: async () => ({ ok: true, caller: 'pipeline' }),
    send: async (mail) => {
      sent.push(mail);
      const fail = sendMode === 'ok' ? null : sendMode === 'fail' ? 'resend refused' : sendMode(mail);
      return fail ? { error: { message: fail } } : { data: { id: 'msg-1' } };
    },
    now: () => NOW,
    supabaseUrl: SUPABASE_URL,
  };
  return { deps, sent, tables, log: m.log };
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
  const past = sched({ scheduled_for: '2026-12-01T13:00:00Z' });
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
  const rows = Array.from({ length: 25 }, (_, i) => sched({ scheduled_for: `2026-12-${String(10 + i % 20).padStart(2, '0')}T13:00:${String(i).padStart(2, '0')}Z` }));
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

Deno.test('claim: a database error on the claim sends nothing and counts one attempt', async () => {
  const r = sched();
  const t = setup([r], {}, { fail: (q) => q.table === 'scheduled_emails' && q.op === 'update' && q.payload?.status === 'sent' ? 'db down' : null });
  const body = await go(t);
  assertEquals(t.sent.length, 0);
  assertEquals(body.failed, 1);
  assertEquals(byId(t, r.id).status, 'pending');
  assertEquals(byId(t, r.id).attempt_count, 1);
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

Deno.test('opt-out: post-delivery mail is service mail: no suppression lookup and no unsubscribe link', async () => {
  const t = setup([sched()], { email_suppressions: [{ email: 'client1@example.test', token: 't', suppressed_at: '2026-12-01T00:00:00Z' }] });
  await go(t);
  assertEquals(t.sent.length, 1);
  assertFalse(t.log.some((q) => q.table === 'email_suppressions'));
  assertFalse(t.sent[0].html.includes('Unsubscribe'));
  assertFalse(t.sent[0].html.includes('email-unsubscribe'));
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

Deno.test('tracking: with the old NOT NULL still in place the row is not mailed and is counted (the fault this branch fixes)', async () => {
  const r = sched();
  const t = setup([r], {}, { trackingLeadNotNull: true });
  const body = await go(t);
  assertEquals(body.sent, 0);
  assertEquals(body.failed, 1);
  assertEquals(t.sent.length, 0);
  assertEquals(byId(t, r.id).attempt_count, 1);
});

Deno.test('tracking: a lead-linked row keeps its lead on the tracking row', async () => {
  const t = setup([outreach()], { drone_leads: [lead('contacted')] }, { trackingLeadNotNull: true });
  await go(t);
  assertEquals(t.tables.email_tracking[0].lead_id, 'lead-1');
  assertEquals(t.sent.length, 1);
});

// ---------------------------------------------------------------------------
// Retries: a row that always fails stops, with a reason
// ---------------------------------------------------------------------------
Deno.test(`retries: a refused send goes back to pending with the count and the last error, up to ${MAX_ATTEMPTS - 1} times`, async () => {
  const r = sched();
  const t = setup([r], {}, {}, 'fail');
  for (let i = 1; i < MAX_ATTEMPTS; i++) {
    await go(t);
    const row = byId(t, r.id);
    assertEquals(row.status, 'pending', `after attempt ${i}`);
    assertEquals(row.attempt_count, i);
    assertEquals(row.sent_at, null);
    assertEquals(row.email_tracking_id, null);
    assertEquals(row.skip_reason, `Send failed (will retry, attempt ${i} of ${MAX_ATTEMPTS}): resend refused`);
  }
  assertEquals(t.sent.length, MAX_ATTEMPTS - 1);
});

Deno.test(`retries: the ${MAX_ATTEMPTS}th failure closes the row as skipped with a reason, and later runs do not touch it`, async () => {
  const r = sched();
  const t = setup([r], {}, {}, 'fail');
  for (let i = 0; i < MAX_ATTEMPTS; i++) await go(t);
  const row = byId(t, r.id);
  assertEquals(row.status, 'skipped');
  assertEquals(row.attempt_count, MAX_ATTEMPTS);
  assertEquals(row.skip_reason, `Gave up after ${MAX_ATTEMPTS} failed attempts. Last error: resend refused`);
  const before = t.sent.length;
  const body = await go(t);
  assertEquals(body, { processed: 0, message: 'No emails due' });
  assertEquals(t.sent.length, before);
});

Deno.test('retries: BATCH_LIMIT rows that always fail cannot block a good row for ever', async () => {
  const bad = Array.from({ length: BATCH_LIMIT }, (_, i) => sched({ recipient_email: `bad${i}@example.test`, scheduled_for: `2026-12-01T13:00:${String(i).padStart(2, '0')}Z` }));
  const good = sched({ recipient_email: 'good@example.test', scheduled_for: '2026-12-29T13:00:00Z' });
  const t = setup([...bad, good], {}, {}, (m) => m.to[0].startsWith('bad') ? 'resend refused' : null);
  let runs = 0;
  while (byId(t, good.id).status === 'pending' && runs < 20) { await go(t); runs++; }
  assertEquals(byId(t, good.id).status, 'sent');
  assertEquals(runs, MAX_ATTEMPTS + 1);
  assert(bad.every((r) => byId(t, r.id).status === 'skipped'));
});

Deno.test('retries: a row that failed before succeeds on a later run and is sent once', async () => {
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
  assert(reason.length <= `Send failed (will retry, attempt 1 of ${MAX_ATTEMPTS}): `.length + 150);
});

Deno.test('retries: an old row with no attempt_count counts from zero', async () => {
  const row = sched();
  delete row.attempt_count;
  const t = setup([row], {}, {}, 'fail');
  await go(t);
  assertEquals(byId(t, row.id).attempt_count, 1);
});

Deno.test('retries: before the migration (no attempt_count column) the revert still happens without it', async () => {
  const r = sched();
  const t = setup([r], {}, { fail: (q) => q.table === 'scheduled_emails' && q.op === 'update' && q.payload && 'attempt_count' in q.payload ? 'column attempt_count does not exist' : null }, 'fail');
  const body = await go(t);
  assertEquals(body.failed, 1);
  const row = byId(t, r.id);
  assertEquals(row.status, 'pending');
  assertEquals(row.email_tracking_id, null);
  assertStringIncludes(String(row.skip_reason), 'Send failed (will retry');
  assertFalse(body.errors.some((e: string) => e.startsWith('Revert:')));
});

Deno.test('retries: when the row cannot be updated at all the failure is reported loudly', async () => {
  const r = sched();
  const t = setup([r], {}, { fail: (q) => q.table === 'scheduled_emails' && q.op === 'update' && q.payload?.status === 'pending' ? 'db down' : null }, 'fail');
  const body = await go(t);
  assert(body.errors.some((e: string) => e.startsWith('Revert:')));
});

Deno.test('retries: an unexpected error before the claim counts an attempt; the row stays pending', async () => {
  const r = sched();
  const t = setup([r], {}, {}, 'ok');
  const orig = t.deps.db.from;
  t.deps.db.from = (table: string) => { if (table === 'email_tracking') throw new Error('boom'); return orig(table); };
  const body = await go(t);
  assertEquals(body.failed, 1);
  assertEquals(byId(t, r.id).status, 'pending');
  assertEquals(byId(t, r.id).attempt_count, 1);
});

Deno.test('retries: a held opt-out row counts attempts and is closed after the limit, never mailed', async () => {
  const r = outreach();
  const t = setup([r], { drone_leads: [lead('contacted')] }, { fail: (q) => q.table === 'email_suppressions' && q.op === 'select' ? 'read failed' : null });
  await go(t);
  assertEquals(byId(t, r.id).attempt_count, 1);
  for (let i = 1; i < MAX_ATTEMPTS; i++) await go(t);
  assertEquals(byId(t, r.id).status, 'skipped');
  assertStringIncludes(String(byId(t, r.id).skip_reason), 'Gave up after');
  assertEquals(t.sent.length, 0);
});

Deno.test('retries: a row cancelled by hand while its send was failing is not put back to pending', async () => {
  const r = sched();
  const t = setup([r], {}, {}, 'fail');
  const origSend = t.deps.send!;
  t.deps.send = async (m) => { byId(t, r.id).status = 'cancelled'; return await origSend(m); };
  await go(t);
  assertEquals(byId(t, r.id).status, 'cancelled');
});
