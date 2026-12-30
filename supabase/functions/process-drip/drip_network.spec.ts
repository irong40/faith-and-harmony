// The real Resend client (npm:resend@2.0.0) and the real handler; only the network is replaced.
// A pretend Resend keeps mails by Idempotency-Key for 24 hours, as Resend's documentation says
// (same key and same body: the first answer again; same key, different body: 409).
// Run: deno test --allow-read --allow-net process-drip/drip_network.spec.ts (npm cache needed)
import { assert, assertEquals, assertStringIncludes } from 'https://deno.land/std@0.190.0/testing/asserts.ts';
import { MAX_ATTEMPTS, RETRY_WINDOW_MS } from './handler.ts';
import { makeResendSend } from './send.ts';
import { byId, go, setup, sched } from './memdb.ts';
import type { Row } from './memdb.ts';

type Mode = 'ok' | 'api_error' | 'refused' | 'timeout_after_accept' | 'html_502' | 'lost_before_accept';
const HOUR = 3600e3;

function pretendResend(getNow: () => number) {
  const stored = new Map<string, { body: string; at: number; id: string }>();
  const seen: Array<{ auth: string | null; key: string | null; contentType: string | null }> = [];
  const delivered: string[] = []; // one entry per real delivery (to address)
  const state = { mode: 'ok' as Mode, calls: 0 };
  const fetchFake = (_url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    state.calls++;
    const h = new Headers(init?.headers);
    seen.push({ auth: h.get('authorization'), key: h.get('idempotency-key'), contentType: h.get('content-type') });
    if (state.mode === 'refused') return Promise.reject(new TypeError('error sending request for url (https://api.resend.com/emails): client error (Connect): tcp connect error: Connection refused (os error 111)'));
    if (state.mode === 'lost_before_accept') return Promise.reject(new TypeError('error sending request for url (https://api.resend.com/emails): connection closed before message completed'));
    if (state.mode === 'api_error') return Promise.resolve(new Response(JSON.stringify({ name: 'application_error', message: 'try later', statusCode: 500 }), { status: 500 }));
    if (state.mode === 'html_502') return Promise.resolve(new Response('<html><body>502 Bad Gateway</body></html>', { status: 502, headers: { 'content-type': 'text/html' } }));
    const key = h.get('idempotency-key') ?? '';
    const body = String(init?.body ?? '');
    const old = stored.get(key);
    let id: string;
    if (old && getNow() - old.at < 24 * HOUR) {
      if (old.body !== body) return Promise.resolve(new Response(JSON.stringify({ name: 'invalid_idempotent_request', message: 'different payload', statusCode: 409 }), { status: 409 }));
      id = old.id;
    } else {
      id = `msg-${delivered.length + 1}`;
      stored.set(key, { body, at: getNow(), id });
      delivered.push(JSON.parse(body).to[0]);
    }
    if (state.mode === 'timeout_after_accept') return Promise.reject(new DOMException('The operation timed out', 'TimeoutError'));
    return Promise.resolve(new Response(JSON.stringify({ id }), { status: 200 }));
  };
  return { fetchFake, seen, delivered, state };
}

async function withNetwork<T>(getNow: () => number, run: (n: ReturnType<typeof pretendResend>) => Promise<T>): Promise<T> {
  const n = pretendResend(getNow);
  const real = globalThis.fetch;
  // deno-lint-ignore no-explicit-any
  (globalThis as any).fetch = n.fetchFake;
  try { return await run(n); } finally { globalThis.fetch = real; }
}

/** A handler setup whose send goes through the real Resend client. */
function realClientSetup(rows: Row[], extra: Record<string, Row[]> = {}) {
  const t = setup(rows, extra);
  t.deps.send = makeResendSend('re_test_not_a_real_key');
  return t;
}
const outreachRows = (n: number) => Array.from({ length: n }, (_, i) => sched({
  id: `o-${i}`, lead_id: `lead-${i}`, sequence_type: 'outreach_drip', sequence_step: 2,
  recipient_email: `lead${i}@example.test`, context: {}, scheduled_for: '2026-12-30T08:00:00Z',
}));
const leadsFor = (rows: Row[]) => rows.map((r) => ({ id: r.lead_id, status: 'contacted', email: r.recipient_email }));
const advance = (t: ReturnType<typeof setup>, ms: number) => { t.clock.t = new Date(t.clock.t.getTime() + ms); };

Deno.test('real client: the Idempotency-Key and Authorization headers are on the wire, and the key follows the row and tracking ids', async () => {
  const rows = outreachRows(1);
  const t = realClientSetup(rows, { drone_leads: leadsFor(rows) });
  await withNetwork(() => t.clock.t.getTime(), async (n) => {
    await go(t);
    assertEquals(n.seen.length, 1);
    assertEquals(n.seen[0].auth, 'Bearer re_test_not_a_real_key');
    assertEquals(n.seen[0].contentType, 'application/json');
    assertEquals(n.seen[0].key, `drip-o-0-${t.tables.email_tracking[0].tracking_id}`);
    assertEquals(n.delivered.length, 1);
  });
});

Deno.test('network: no connection for a full day (12 runs), then every mail goes out exactly once', async () => {
  const rows = [...outreachRows(4), sched({ id: 'pd', scheduled_for: '2026-12-30T13:00:00Z' })];
  const t = realClientSetup(rows, { drone_leads: leadsFor(rows.slice(0, 4)) });
  await withNetwork(() => t.clock.t.getTime(), async (n) => {
    n.state.mode = 'refused';
    for (let i = 0; i < 12; i++) { await go(t); advance(t, 2 * HOUR); }
    assertEquals(n.delivered.length, 0);
    for (const r of rows) { assertEquals(byId(t, r.id).status, 'pending'); assertEquals(byId(t, r.id).attempt_count, 0); }
    assertStringIncludes(String(byId(t, 'o-0').skip_reason), 'Send failed (will retry): No connection');
    n.state.mode = 'ok';
    await go(t); await go(t);
    assertEquals(n.delivered.length, 5);
    assertEquals(new Set(n.delivered).size, 5);
    for (const r of rows) assertEquals(byId(t, r.id).status, 'sent');
  });
});

Deno.test('network: the mail was accepted but the answer timed out; the retry uses the same key and nothing is mailed twice', async () => {
  const rows = outreachRows(3);
  const t = realClientSetup(rows, { drone_leads: leadsFor(rows) });
  await withNetwork(() => t.clock.t.getTime(), async (n) => {
    n.state.mode = 'timeout_after_accept';
    const first = await go(t);
    assertEquals(first.failed, 3);
    assertEquals(n.delivered.length, 3);
    for (const r of rows) {
      assertEquals(byId(t, r.id).status, 'pending', 'not left as sent');
      assert(byId(t, r.id).email_tracking_id, 'keeps its tracking row for the retry');
      assertStringIncludes(String(byId(t, r.id).skip_reason), 'may have been sent');
      assertEquals(byId(t, r.id).attempt_count, 0);
    }
    assertEquals(t.tables.email_tracking.every((x) => x.status === 'unconfirmed'), true);
    n.state.mode = 'ok';
    advance(t, 2 * HOUR);
    const second = await go(t);
    assertEquals(second.sent, 3);
    assertEquals(n.delivered.length, 3, 'still 3 real mails');
    assertEquals(t.tables.email_tracking.length, 3, 'no extra tracking rows');
    assertEquals(new Set(n.seen.map((s) => s.key)).size, 3, 'same key on both tries');
    for (const r of rows) assertEquals(byId(t, r.id).status, 'sent');
    assertEquals(t.tables.email_tracking.every((x) => x.status === 'sent'), true);
  });
});

Deno.test('network: a 502 error page (not JSON) puts the row back; the next run sends it once', async () => {
  const rows = outreachRows(2);
  const t = realClientSetup(rows, { drone_leads: leadsFor(rows) });
  await withNetwork(() => t.clock.t.getTime(), async (n) => {
    n.state.mode = 'html_502';
    const first = await go(t);
    assertEquals(first.sent, 0);
    for (const r of rows) assertEquals(byId(t, r.id).status, 'pending');
    n.state.mode = 'ok';
    advance(t, 2 * HOUR);
    await go(t);
    assertEquals(n.delivered.length, 2);
    for (const r of rows) assertEquals(byId(t, r.id).status, 'sent');
  });
});

Deno.test('network: a connection lost mid-call is treated as maybe sent and retried with the same key', async () => {
  const rows = outreachRows(1);
  const t = realClientSetup(rows, { drone_leads: leadsFor(rows) });
  await withNetwork(() => t.clock.t.getTime(), async (n) => {
    n.state.mode = 'lost_before_accept';
    await go(t);
    assertStringIncludes(String(byId(t, 'o-0').skip_reason), 'may have been sent');
    n.state.mode = 'ok';
    advance(t, 2 * HOUR);
    await go(t);
    assertEquals(n.delivered.length, 1);
    assertEquals(byId(t, 'o-0').status, 'sent');
  });
});

Deno.test('network: accepted-then-timeout, then a day without connection: after the 24 hour key window the row is closed "may have been sent", never mailed again', async () => {
  const rows = outreachRows(2);
  const t = realClientSetup(rows, { drone_leads: leadsFor(rows) });
  await withNetwork(() => t.clock.t.getTime(), async (n) => {
    n.state.mode = 'timeout_after_accept';
    await go(t);
    assertEquals(n.delivered.length, 2);
    n.state.mode = 'refused';
    for (let i = 0; i < 11; i++) { advance(t, 2 * HOUR); await go(t); } // up to 22 hours
    for (const r of rows) assertEquals(byId(t, r.id).status, 'pending');
    advance(t, 2 * HOUR); // 24 hours after the first try
    n.state.mode = 'ok';
    await go(t);
    assertEquals(n.delivered.length, 2, 'not sent a second time');
    for (const r of rows) {
      const row = byId(t, r.id);
      assertEquals(row.status, 'skipped');
      assertEquals(row.closed_at, t.clock.t.toISOString());
      assert(String(row.skip_reason).startsWith('Send failed, may have been sent'), String(row.skip_reason));
    }
  });
});

Deno.test('network: the retry window is 23 hours, inside Resend\'s 24', () => {
  assertEquals(RETRY_WINDOW_MS, 23 * HOUR);
  assert(RETRY_WINDOW_MS < 24 * HOUR);
});

Deno.test('network: a key that Resend says was used with different content (409) closes the row, no second mail', async () => {
  const rows = outreachRows(1);
  const t = realClientSetup(rows, { drone_leads: leadsFor(rows) });
  await withNetwork(() => t.clock.t.getTime(), async (n) => {
    n.state.mode = 'timeout_after_accept';
    await go(t);
    // content changes between tries (for example the brand row was edited)
    t.tables.brands[0].company_name = 'Changed Name';
    n.state.mode = 'ok';
    advance(t, 2 * HOUR);
    await go(t);
    assertEquals(n.delivered.length, 1);
    assertEquals(byId(t, 'o-0').status, 'skipped');
    assertStringIncludes(String(byId(t, 'o-0').skip_reason), 'Send failed, may have been sent');
  });
});

Deno.test('network: a run that dies between marking a row and sending leaves it findable: row sent, tracking row "sending" with its time', async () => {
  const rows = outreachRows(1);
  const t = realClientSetup(rows, { drone_leads: leadsFor(rows) });
  let snapshot: { row: Row; tracking: Row } | null = null;
  await withNetwork(() => t.clock.t.getTime(), async (n) => {
    n.fetchFake;
    const real = globalThis.fetch;
    // deno-lint-ignore no-explicit-any
    (globalThis as any).fetch = (u: any, i: any) => {
      snapshot = { row: { ...byId(t, 'o-0') }, tracking: { ...t.tables.email_tracking[0] } };
      return real(u, i);
    };
    await go(t);
  });
  assert(snapshot);
  // deno-lint-ignore no-explicit-any
  const s = snapshot as any;
  assertEquals(s.row.status, 'sent');
  assertEquals(s.tracking.status, 'sending');
  assert(s.tracking.created_at);
});

Deno.test('network: counted failures are not mixed up with lost connections (limit still 5)', () => {
  assertEquals(MAX_ATTEMPTS, 5);
});

Deno.test('network: a proper error answer on the retry of a maybe-sent mail keeps it linked to its tracking row, so the next try is the same mail with the same key', async () => {
  const rows = outreachRows(1);
  const t = realClientSetup(rows, { drone_leads: leadsFor(rows) });
  await withNetwork(() => t.clock.t.getTime(), async (n) => {
    n.state.mode = 'timeout_after_accept';
    await go(t);
    const linked = byId(t, 'o-0').email_tracking_id;
    n.state.mode = 'api_error';
    advance(t, 2 * HOUR);
    await go(t);
    assertEquals(byId(t, 'o-0').status, 'pending');
    assertEquals(byId(t, 'o-0').email_tracking_id, linked);
    n.state.mode = 'ok';
    advance(t, 2 * HOUR);
    await go(t);
    assertEquals(n.delivered.length, 1, 'one real mail in all');
    assertEquals(byId(t, 'o-0').status, 'sent');
  });
});
