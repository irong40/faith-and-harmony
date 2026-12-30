// Tests for the process-drip caller check, recipient check and escaping.
// Run: deno test --allow-read process-drip/drip_fix.spec.ts (from supabase/functions)
// No network, no database, no Resend: every dependency is a fake.
import { assert, assertEquals, assertFalse, assertStringIncludes } from 'https://deno.land/std@0.190.0/testing/asserts.ts';
import { handleDrip } from './handler.ts';
import type { DripDeps, OutgoingMail, SendResult } from './handler.ts';
import { BAD_RECIPIENT_REASON, isSingleAddress, makeDripAuthorizer, parseSecretKeys, sameKey } from './guards.ts';
import { esc, getTemplate, subjectLine } from './templates.ts';
import type { BrandConfig, TemplateContext } from './templates.ts';
import { getTemplate as liveGetTemplate } from './fixtures_live_v17_templates.ts';

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------
interface Op {
  table: string;
  op: 'select' | 'update' | 'insert' | 'upsert';
  payload?: Record<string, unknown>;
  filters: Array<[string, unknown]>;
  columns?: string;
}

type Row = Record<string, unknown>;

/** A chainable fake of the supabase-js query builder. `resolve` decides each answer. */
function fakeDb(resolve: (q: Op) => { data?: unknown; error?: { message: string } | null }) {
  const ops: Op[] = [];
  const from = (table: string) => {
    const q: Op = { table, op: 'select', filters: [] };
    // deno-lint-ignore no-explicit-any
    const builder: any = {
      select(columns?: string) { if (q.op === 'select') q.columns = columns; return builder; },
      update(payload: Row) { q.op = 'update'; q.payload = payload; return builder; },
      insert(payload: Row) { q.op = 'insert'; q.payload = payload; return builder; },
      upsert(payload: Row) { q.op = 'upsert'; q.payload = payload; return builder; },
      eq(col: string, val: unknown) { q.filters.push([col, val]); return builder; },
      lte() { return builder; },
      order() { return builder; },
      limit() { return builder; },
      single() { return builder; },
      maybeSingle() { return builder; },
      // deno-lint-ignore no-explicit-any
      then(ok: any, fail: any) {
        ops.push(q);
        const r = resolve(q);
        return Promise.resolve({ data: r.data ?? null, error: r.error ?? null }).then(ok, fail);
      },
    };
    return builder;
  };
  return { db: { from }, ops };
}

const SERVICE_KEY = 'service-key-value-0123456789';
const NOW = new Date('2026-12-30T14:00:00Z');

const brandRow = {
  company_name: 'Sentinel Aerial Inspections',
  tagline: 'Professional Drone Services',
  color_primary: '#1C1C1C',
  color_accent: '#FF6B35',
  color_cta: '#FF6B35',
  color_light: '#F5F5F0',
  from_email: 'info@example.test',
  reply_to: 'reply@example.test',
};

function dueRow(over: Row = {}): Row {
  return {
    id: 'row-1',
    lead_id: null,
    recipient_email: 'client@example.test',
    recipient_name: 'Pat Client',
    sequence_type: 'post_delivery',
    sequence_step: 2,
    status: 'pending',
    context: { property_address: '12 Main St', job_preset: 're_pro', delivery_date: '2026-12-01' },
    ...over,
  };
}

function setup(rows: Row[], opts: { skipFails?: boolean; sendNull?: boolean; sendError?: boolean } = {}) {
  const sent: OutgoingMail[] = [];
  const { db, ops } = fakeDb((q) => {
    if (q.table === 'scheduled_emails' && q.op === 'select') return { data: rows };
    if (q.table === 'brands') return { data: brandRow };
    if (q.table === 'email_suppressions' && q.op === 'select') return { data: { token: 'tok-fix', suppressed_at: null } };
    if (q.table === 'email_tracking' && q.op === 'insert') return { data: { id: 'trk-1', tracking_id: 'tid-1' } };
    if (q.table === 'scheduled_emails' && q.op === 'update') {
      if (opts.skipFails && q.payload?.status === 'skipped') return { error: { message: 'db down' } };
      return { data: [{ id: q.filters[0]?.[1] }] };
    }
    return { data: null };
  });
  let authCalls = 0;
  const deps: DripDeps = {
    db,
    authorize: async (req) => {
      authCalls++;
      return makeDripAuthorizer({ serviceKey: SERVICE_KEY, secretKeys: [] })(req);
    },
    send: opts.sendNull ? null : async (m): Promise<SendResult> => {
      sent.push(m);
      return opts.sendError ? { error: { message: 'resend said no' } } : { data: { id: 'msg-1' } };
    },
    now: () => NOW,
    supabaseUrl: 'https://proj.example.test',
  };
  return { deps, ops, sent, authCalls: () => authCalls };
}

const post = (key?: string, method = 'POST') =>
  new Request('https://proj.example.test/functions/v1/process-drip', {
    method,
    headers: key === undefined ? {} : { Authorization: `Bearer ${key}` },
  });

const touchedNothing = (ops: Op[]) => ops.length === 0;

// ---------------------------------------------------------------------------
// 1. Caller check, before any database read or mail
// ---------------------------------------------------------------------------
Deno.test('no Authorization header: 401, no database read, no mail', async () => {
  const t = setup([dueRow()]);
  const res = await handleDrip(post(undefined), t.deps);
  assertEquals(res.status, 401);
  assert(touchedNothing(t.ops));
  assertEquals(t.sent.length, 0);
});

Deno.test('the public (anon) key is refused: 401, no database read, no mail', async () => {
  const t = setup([dueRow()]);
  const res = await handleDrip(post('anon-public-key-value-abcdef'), t.deps);
  assertEquals(res.status, 401);
  assert(touchedNothing(t.ops));
  assertEquals(t.sent.length, 0);
});

Deno.test('a refused caller is refused before the missing-Resend check too', async () => {
  const t = setup([dueRow()], { sendNull: true });
  const res = await handleDrip(post('wrong'), t.deps);
  assertEquals(res.status, 401);
  assert(touchedNothing(t.ops));
});

Deno.test('the service key passes and the batch is processed', async () => {
  const t = setup([dueRow()]);
  const res = await handleDrip(post(SERVICE_KEY), t.deps);
  assertEquals(res.status, 200);
  const body = await res.json();
  assertEquals(body.sent, 1);
  assertEquals(t.sent.length, 1);
});

Deno.test('a wrong key of the same length is refused', async () => {
  const t = setup([dueRow()]);
  const res = await handleDrip(post(SERVICE_KEY.replace('s', 'x')), t.deps);
  assertEquals(res.status, 401);
  assert(touchedNothing(t.ops));
});

Deno.test('the key in the Basic scheme or without Bearer is refused', async () => {
  const t = setup([dueRow()]);
  const res = await handleDrip(
    new Request('https://x.test/', { method: 'POST', headers: { Authorization: `Basic ${SERVICE_KEY}` } }),
    t.deps,
  );
  assertEquals(res.status, 401);
  assert(touchedNothing(t.ops));
});

const SB_KEY = 'sb_secret_TESTKEYONE0123456789';
const SB_KEY2 = 'sb_secret_TESTKEYTWO0123456789';
const PUBLISHABLE = 'sb_publishable_TESTONLY0123456789';
const mkReq = (h: Record<string, string>) => new Request('https://x.test/', { method: 'POST', headers: h });
const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });

Deno.test('authorizer: the service key and every SUPABASE_SECRET_KEYS value pass, as bearer or as apikey', async () => {
  const authorize = makeDripAuthorizer({ serviceKey: SERVICE_KEY, secretKeys: [SB_KEY, SB_KEY2] });
  for (const key of [SERVICE_KEY, SB_KEY, SB_KEY2]) {
    assertEquals((await authorize(mkReq(bearer(key)))).ok, true, `bearer ${key.slice(0, 11)}`);
    assertEquals((await authorize(mkReq({ apikey: key }))).ok, true, `apikey ${key.slice(0, 11)}`);
  }
});

Deno.test('authorizer: n8n today (bearer sb_secret_, no apikey) passes when that value is registered', async () => {
  const authorize = makeDripAuthorizer({ serviceKey: undefined, secretKeys: [SB_KEY] });
  assertEquals((await authorize(mkReq(bearer(SB_KEY)))).ok, true);
});

Deno.test('authorizer: a wrong key in one header does not block a right key in the other', async () => {
  const authorize = makeDripAuthorizer({ serviceKey: SERVICE_KEY, secretKeys: [SB_KEY] });
  assertEquals((await authorize(mkReq({ ...bearer('eyJanon.public.key'), apikey: SB_KEY }))).ok, true);
  assertEquals((await authorize(mkReq({ ...bearer(SB_KEY), apikey: 'junk' }))).ok, true);
});

Deno.test('authorizer: anon, user, wrong, prefix and extended keys are refused with 401', async () => {
  const authorize = makeDripAuthorizer({ serviceKey: SERVICE_KEY, secretKeys: [SB_KEY] });
  for (const bad of ['eyJanon.public.key', 'not-a-key', SB_KEY.slice(0, 15), `${SB_KEY}x`, SB_KEY.replace('T', 't'), PUBLISHABLE, SERVICE_KEY.slice(1)]) {
    const r = await authorize(mkReq(bearer(bad)));
    assertEquals(r.ok, false, bad);
    assertEquals(r.status, 401);
    assertEquals((await authorize(mkReq({ apikey: bad }))).ok, false, `apikey ${bad}`);
  }
});

Deno.test('authorizer: no key, an empty key, Basic scheme and an oversize key are refused', async () => {
  const authorize = makeDripAuthorizer({ serviceKey: SERVICE_KEY, secretKeys: [SB_KEY] });
  for (const h of [{} as Record<string, string>, { Authorization: 'Bearer ' }, { Authorization: 'Bearer' }, { apikey: '' }, { apikey: '   ' },
    { Authorization: `Basic ${SERVICE_KEY}` }, bearer('a'.repeat(5000))]) {
    assertEquals((await authorize(mkReq(h))).ok, false, JSON.stringify(h).slice(0, 40));
  }
});

Deno.test('authorizer: an empty or missing trusted key never admits an empty or missing presented key', async () => {
  for (const cfg of [{ serviceKey: '', secretKeys: [''] }, { serviceKey: undefined, secretKeys: [] }, { serviceKey: null, secretKeys: null }, { serviceKey: '', secretKeys: undefined }]) {
    const authorize = makeDripAuthorizer(cfg);
    for (const h of [{} as Record<string, string>, { Authorization: 'Bearer ' }, { apikey: '' }, bearer('x'), { apikey: 'x' }]) {
      assertEquals((await authorize(mkReq(h))).ok, false, JSON.stringify(cfg));
    }
  }
});

Deno.test('authorizer: a publishable key is never trusted, even if it lands in the service key variable', async () => {
  const authorize = makeDripAuthorizer({ serviceKey: PUBLISHABLE, secretKeys: [PUBLISHABLE] });
  assertEquals((await authorize(mkReq(bearer(PUBLISHABLE)))).ok, false);
  assertEquals((await authorize(mkReq({ apikey: PUBLISHABLE }))).ok, false);
});

Deno.test('authorizer: a key with surrounding whitespace in the variable is not trusted', async () => {
  const authorize = makeDripAuthorizer({ serviceKey: ` ${SERVICE_KEY}`, secretKeys: [` ${SB_KEY}`] });
  assertEquals((await authorize(mkReq(bearer(SERVICE_KEY)))).ok, false);
  assertEquals((await authorize(mkReq(bearer(SB_KEY)))).ok, false);
});

Deno.test('authorizer: the legacy key can be gone, and the secret keys still work', async () => {
  const authorize = makeDripAuthorizer({ serviceKey: undefined, secretKeys: [SB_KEY] });
  assertEquals((await authorize(mkReq(bearer(SB_KEY)))).ok, true);
  assertEquals((await authorize(mkReq(bearer(SERVICE_KEY)))).ok, false);
});

Deno.test('authorizer: it makes no network call', async () => {
  const real = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (() => { calls++; return Promise.reject(new Error('no network')); }) as typeof fetch;
  try {
    const authorize = makeDripAuthorizer({ serviceKey: SERVICE_KEY, secretKeys: [SB_KEY] });
    await authorize(mkReq(bearer('other')));
    await authorize(mkReq(bearer(SB_KEY)));
  } finally {
    globalThis.fetch = real;
  }
  assertEquals(calls, 0);
});

Deno.test('parseSecretKeys keeps only sb_secret_ string values and never throws', () => {
  assertEquals(parseSecretKeys(JSON.stringify({ a: SB_KEY, b: PUBLISHABLE, c: 'sb_secret_', d: 5, e: ` ${SB_KEY2}`, f: null, g: SB_KEY2, h: `${SB_KEY} ` })), [SB_KEY, SB_KEY2]);
  assertEquals(parseSecretKeys(JSON.stringify([SB_KEY, SB_KEY2])), []);
  for (const bad of ['not json', '', '[]', 'null', '5', '"sb_secret_abc"', '{"a":', undefined, null, '{}']) {
    assertEquals(parseSecretKeys(bad as string), [], String(bad));
  }
});

Deno.test('a malformed SUPABASE_SECRET_KEYS leaves only the service key trusted', async () => {
  const authorize = makeDripAuthorizer({ serviceKey: SERVICE_KEY, secretKeys: parseSecretKeys('{not json') });
  assertEquals((await authorize(mkReq(bearer(SERVICE_KEY)))).ok, true);
  assertEquals((await authorize(mkReq(bearer(SB_KEY)))).ok, false);
});

Deno.test('handler: a registered sb_secret_ key as bearer starts the run; the public key does not', async () => {
  const t = setup([dueRow()]);
  t.deps.authorize = makeDripAuthorizer({ serviceKey: SERVICE_KEY, secretKeys: [SB_KEY] });
  assertEquals((await handleDrip(post(SB_KEY), t.deps)).status, 200);
  assertEquals(t.sent.length, 1);
  const t2 = setup([dueRow()]);
  t2.deps.authorize = makeDripAuthorizer({ serviceKey: SERVICE_KEY, secretKeys: [SB_KEY] });
  assertEquals((await handleDrip(post(PUBLISHABLE), t2.deps)).status, 401);
  assert(touchedNothing(t2.ops));
});

Deno.test('a GET with the service key is refused with 405 before any read', async () => {
  const t = setup([dueRow()]);
  const res = await handleDrip(post(SERVICE_KEY, 'GET'), t.deps);
  assertEquals(res.status, 405);
  assert(touchedNothing(t.ops));
});

Deno.test('the browser preflight (OPTIONS) is still answered without a key', async () => {
  const t = setup([dueRow()]);
  const res = await handleDrip(new Request('https://x.test/', { method: 'OPTIONS' }), t.deps);
  assertEquals(res.status, 200);
  assert(touchedNothing(t.ops));
});

Deno.test('authorized call with no Resend key: 500, nothing read', async () => {
  const t = setup([dueRow()], { sendNull: true });
  const res = await handleDrip(post(SERVICE_KEY), t.deps);
  assertEquals(res.status, 500);
  assert(touchedNothing(t.ops));
});

// ---------------------------------------------------------------------------
// 2. Recipient: exactly one address
// ---------------------------------------------------------------------------
const BAD_RECIPIENTS: Array<[string, unknown]> = [
  ['two addresses by comma', 'a@example.test, b@example.test'],
  ['two addresses by semicolon', 'a@example.test;b@example.test'],
  ['header injection by newline', 'a@example.test\nBcc: b@example.test'],
  ['carriage return', 'a@example.test\r\nBcc: b@example.test'],
  ['space inside', 'a b@example.test'],
  ['display name and angle brackets', 'Pat <a@example.test>'],
  ['two @', 'a@b@example.test'],
  ['no domain dot', 'a@localhost'],
  ['empty string', ''],
  ['null', null],
  ['number', 42],
  ['leading space', ' a@example.test'],
  ['quoted local part', '"a,b"@example.test'],
  ['over 254 characters', `${'a'.repeat(60)}@${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(63)}.example.test`],
];

for (const [label, value] of BAD_RECIPIENTS) {
  Deno.test(`recipient refused (${label}): row skipped with a reason, no mail, batch continues`, async () => {
    const t = setup([
      dueRow({ id: 'bad', recipient_email: value }),
      dueRow({ id: 'good', recipient_email: 'client@example.test' }),
    ]);
    const res = await handleDrip(post(SERVICE_KEY), t.deps);
    assertEquals(res.status, 200);
    const body = await res.json();
    assertEquals(body.skipped, 1);
    assertEquals(body.sent, 1);
    assertEquals(t.sent.length, 1);
    assertEquals(t.sent[0].to, ['client@example.test']);
    const skip = t.ops.find((o) => o.op === 'update' && o.payload?.status === 'skipped');
    assert(skip, 'the bad row is marked skipped');
    assertEquals(skip!.payload!.skip_reason, BAD_RECIPIENT_REASON);
    assertEquals(skip!.filters.find((f) => f[0] === 'id')?.[1], 'bad');
    // never claimed, tracked or logged
    assertFalse(t.ops.some((o) => o.table === 'email_tracking' && o.payload?.recipient_email === value));
    // the reason does not repeat the address
    if (typeof value === 'string' && value.length > 5) assertFalse(String(skip!.payload!.skip_reason).includes(value));
  });
}

Deno.test('a bad recipient whose skip update fails is counted as failed and the batch continues', async () => {
  const t = setup([
    dueRow({ id: 'bad', recipient_email: 'a@example.test, b@example.test' }),
    dueRow({ id: 'good' }),
  ], { skipFails: true });
  const body = await (await handleDrip(post(SERVICE_KEY), t.deps)).json();
  assertEquals(body.failed, 1);
  assertEquals(body.sent, 1);
  assertEquals(t.sent.length, 1);
});

Deno.test('sameKey: a prefix of the key, or the key plus extra characters, is not the key', () => {
  assertEquals(sameKey('secret-key-1234', 'secret-key-1234'), true);
  assertEquals(sameKey('secret-key', 'secret-key-1234'), false);
  assertEquals(sameKey('secret-key-1234-extra', 'secret-key-1234'), false);
  assertEquals(sameKey('', 'secret-key-1234'), false);
});

Deno.test('a token that is only the start of the service key is refused', async () => {
  const t = setup([dueRow()]);
  const res = await handleDrip(post(SERVICE_KEY.slice(0, 10)), t.deps);
  assertEquals(res.status, 401);
  assert(touchedNothing(t.ops));
  const res2 = await handleDrip(post(`${SERVICE_KEY}-and-more`), t.deps);
  assertEquals(res2.status, 401);
});

Deno.test('a caller check that throws refuses with 401 and touches nothing', async () => {
  const t = setup([dueRow()]);
  t.deps.authorize = async () => { throw new Error('boom'); };
  const res = await handleDrip(post(SERVICE_KEY), t.deps);
  assertEquals(res.status, 401);
  assert(touchedNothing(t.ops));
  assertEquals(t.sent.length, 0);
});

Deno.test('address check, one fault at a time', () => {
  for (const bad of ['a,b@example.test', 'a\nb@example.test', 'a\rb@example.test', 'a b@example.test', 'a;b@example.test',
    'a<b@example.test', 'a"b@example.test', 'a(b)@example.test', 'a\\b@example.test', 'a:b@example.test', 'a@exa mple.test',
    'a@example.test\n', 'a@example..test', '.a@example.test', 'a.@example.test', 'a@-example.test', 'a@example.t\u2028st']) {
    assertFalse(isSingleAddress(bad), JSON.stringify(bad));
  }
});

Deno.test('a bad-recipient row is only closed while it is still pending', async () => {
  const t = setup([dueRow({ id: 'bad', recipient_email: 'a@example.test, b@example.test' })]);
  await handleDrip(post(SERVICE_KEY), t.deps);
  const skip = t.ops.find((o) => o.op === 'update' && o.payload?.status === 'skipped')!;
  assertEquals(skip.filters, [['id', 'bad'], ['status', 'pending']]);
});

Deno.test('real-looking addresses pass: apostrophe, plus, ampersand, dots, accents', () => {
  for (const ok of ["pat.o'brien@example.com", 'a+b@example.org', 'a&b@example.org', 'first.last@sub.example.co.uk', 'élan@example.com']) {
    assert(isSingleAddress(ok), ok);
  }
});

Deno.test('an apostrophe address is mailed as typed', async () => {
  const t = setup([dueRow({ recipient_email: "pat.o'brien@example.test" })]);
  await handleDrip(post(SERVICE_KEY), t.deps);
  assertEquals(t.sent[0].to, ["pat.o'brien@example.test"]);
});

// ---------------------------------------------------------------------------
// 3. Escaping in every template, and clean subjects
// ---------------------------------------------------------------------------
const brand: BrandConfig = {
  navy: '#1C1C1C', sky: '#FF6B35', accent: '#FF6B35', light: '#F5F5F0',
  companyName: 'Sentinel Aerial Inspections', tagline: 'Professional Drone Services',
  fromEmail: 'info@example.test', replyTo: 'reply@example.test', phone: '757.843.8772',
  website: 'sentinelaerialinspections.com', postalAddress: '1 Test Way, Testville, VA 00000',
  unsubscribeUrl: 'https://proj.example.test/functions/v1/email-unsubscribe?t=tok123',
};

const ALL_KEYS: Array<[string, number]> = [
  ['outreach_drip', 1], ['outreach_drip', 2], ['outreach_drip', 3],
  ['outreach_construction', 1], ['outreach_construction', 2], ['outreach_construction', 3],
  ['post_delivery', 1], ['post_delivery', 2], ['post_delivery', 3], ['post_delivery', 4],
  ['vapi_followup', 1],
];

const HOSTILE = [
  '<script>alert(1)</script>',
  '"><img src=x onerror=alert(1)>',
  `'><svg onload=alert(1)>`,
  '<a href="https://evil.example">click</a>',
];

function ctxWith(value: string): TemplateContext {
  return {
    recipient_name: value,
    recipient_email: 'client@example.test',
    lead_id: 'lead-1',
    context: { property_address: value, service_focus: value, service_type: value, job_preset: 're_pro', delivery_date: '2026-12-01' },
  };
}

for (const [seq, step] of ALL_KEYS) {
  for (const hostile of HOSTILE) {
    Deno.test(`${seq}_${step}: hostile text is escaped in the HTML (${hostile.slice(0, 14)})`, () => {
      const out = getTemplate(seq, step, ctxWith(hostile), brand)!;
      assert(out, 'template exists');
      assertFalse(/<script|<img|<svg|<a href="https:\/\/evil/i.test(out.html), 'no live tag from saved text');
      assertFalse(out.html.includes('onerror=alert(1)>') && out.html.includes('<img src=x'), 'no raw img tag');
      // the raw text is not present verbatim wherever the template used it
      assertFalse(out.html.includes(hostile));
    });
  }
}

Deno.test('every field the templates read is escaped: name, address, focus, service type', () => {
  const marker = '<b>X</b>';
  const used: Record<string, string> = {
    'outreach_drip_1': 'service_focus', 'vapi_followup_1': 'service_type', 'post_delivery_2': 'property_address',
    'post_delivery_4': 'property_address',
  };
  for (const [key, field] of Object.entries(used)) {
    const i = key.lastIndexOf('_');
    const ctx: TemplateContext = { recipient_name: 'Pat', recipient_email: 'a@example.test', lead_id: 'l', context: { [field]: marker, job_preset: 're_pro' } };
    const out = getTemplate(key.slice(0, i), Number(key.slice(i + 1)), ctx, brand)!;
    assertStringIncludes(out.html, '&lt;b&gt;X&lt;/b&gt;');
    assertFalse(out.html.includes(marker), `${key} leaks ${field}`);
  }
});

Deno.test('brand fields from the database are escaped too', () => {
  const evil = { ...brand, companyName: 'A<b>Co', tagline: '"x"' };
  const out = getTemplate('post_delivery', 1, ctxWith('Pat'), evil)!;
  assertFalse(out.html.includes('A<b>Co'));
  assertStringIncludes(out.html, 'A&lt;b&gt;Co');
});

Deno.test('subject: one line, no control characters, at most 200 characters', () => {
  const nasty = 'Main St\r\nBcc: victim@example.test\u2028More\u0085End' + 'x'.repeat(400);
  const out = getTemplate('post_delivery', 2, ctxWith('Pat'), brand)!;
  assert(out);
  const ctx: TemplateContext = { ...ctxWith('Pat'), context: { property_address: nasty, job_preset: 're_pro' } };
  const s = getTemplate('post_delivery', 2, ctx, brand)!.subject;
  assertFalse(/[\r\n\u0085\u2028\u2029]/.test(s));
  assert(s.length <= 200);
  const s4 = getTemplate('post_delivery', 4, ctx, brand)!.subject;
  assertFalse(/[\r\n\u0085\u2028\u2029]/.test(s4));
  assert(s4.length <= 200);
  assertEquals(subjectLine('a\tb\r\nc'), 'a b c');
});

Deno.test('subject is plain text: apostrophe and ampersand are not turned into entities', () => {
  const s = getTemplate('post_delivery', 2, { ...ctxWith('Pat'), context: { property_address: "O'Brien & Sons Plaza", job_preset: 're_pro' } }, brand)!.subject;
  assertEquals(s, "How did we do at O'Brien & Sons Plaza?");
  const o = getTemplate('outreach_drip', 1, { ...ctxWith("Smith & O'Neil Roofing") }, brand)!.subject;
  assertEquals(o, "Drone inspections for Smith & O'Neil Roofing");
});

Deno.test('a saved value over 500 characters is cut before it reaches the mail', () => {
  const out = getTemplate('post_delivery', 2, { ...ctxWith('Pat'), context: { property_address: 'Z'.repeat(5000), job_preset: 're_pro' } }, brand)!;
  assertFalse(out.html.includes('Z'.repeat(501)));
  assert(out.subject.length <= 200);
});

Deno.test('context of the wrong type does not throw and does not leak', () => {
  for (const context of [null, [], 'text', 5, { property_address: { a: 1 } }, { property_address: ['x'] }, { property_address: 12345 }]) {
    // deno-lint-ignore no-explicit-any
    const ctx = { ...ctxWith('Pat'), context: context as any };
    for (const [seq, step] of ALL_KEYS) {
      const out = getTemplate(seq, step, ctx, brand);
      assert(out && out.html.length > 100, `${seq}_${step}`);
    }
  }
});

Deno.test('an unknown or inherited template name returns null', () => {
  assertEquals(getTemplate('nope', 1, ctxWith('Pat'), brand), null);
  assertEquals(getTemplate('constructor', 1, ctxWith('Pat'), brand), null);
  assertEquals(getTemplate('__proto__', 1, ctxWith('Pat'), brand), null);
});

Deno.test('esc covers the five HTML characters and null', () => {
  assertEquals(esc(`<>&"'`), '&lt;&gt;&amp;&quot;&#39;');
  assertEquals(esc(null), '');
});

// ---------------------------------------------------------------------------
// 4. Live (v17) output and new output side by side, for ordinary names
// ---------------------------------------------------------------------------
function decodeEntities(html: string): string {
  return html.replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

const ORDINARY_NAMES = [
  'Pat Client', "Maureen O'Brien", 'Smith & Sons Roofing', "A&B Roofing, Inc.", 'José Álvarez', 'Hampton Roads Builders LLC',
  "D'Angelo & Daughters", 'Mary-Jane Watson',
];
const ORDINARY_ADDRESSES = ['12 Main St, Norfolk, VA 23510', "5 O'Hara Ln, Chesapeake, VA 23320", '100 Smith & Wesson Way, Hampton, VA 23666', ''];

for (const [seq, step] of ALL_KEYS) {
  Deno.test(`live v17 vs new, ${seq}_${step}: same subject, same text once entities are decoded`, () => {
    let compared = 0;
    for (const name of ORDINARY_NAMES) {
      for (const address of ORDINARY_ADDRESSES) {
        const ctx: TemplateContext = {
          recipient_name: name, recipient_email: 'client@example.test', lead_id: 'l1',
          context: { property_address: address, job_preset: 're_pro', delivery_date: '2026-12-01', service_focus: 'roof inspections', service_type: 'roof inspection' },
        };
        const live = liveGetTemplate(seq, step, ctx, brand)!;
        const now = getTemplate(seq, step, ctx, brand)!;
        // The one deliberate change: with no site, step 2's subject no longer reads
        // "your listing photos deliverables" (see templates.spec: subject for every job type).
        const expectedSubject = seq === 'post_delivery' && step === 2 && address === '' ? 'How did we do on your listing photos?' : live.subject;
        assertEquals(now.subject, expectedSubject, `${name} / ${address}`);
        assertEquals(decodeEntities(now.html), live.html, `${name} / ${address}`);
        compared++;
      }
    }
    assertEquals(compared, ORDINARY_NAMES.length * ORDINARY_ADDRESSES.length);
  });
}

Deno.test('live v17 vs new: a name with no special character gives byte-identical HTML', () => {
  for (const [seq, step] of ALL_KEYS) {
    const ctx = ctxWith('Pat Client');
    ctx.context = { property_address: '12 Main St', job_preset: 're_pro', delivery_date: '2026-12-01' };
    assertEquals(getTemplate(seq, step, ctx, brand)!.html, liveGetTemplate(seq, step, ctx, brand)!.html);
  }
});

// ---------------------------------------------------------------------------
// 5. The mail that is sent: sender, reply-to, subject, body
// ---------------------------------------------------------------------------
Deno.test('sent mail: same sender, reply-to and subject as before, text escaped, tracking pixel kept', async () => {
  const t = setup([dueRow({
    recipient_name: "Maureen O'Brien & Sons",
    context: { property_address: "5 O'Hara Ln & Co", job_preset: 're_pro', delivery_date: '2026-12-01' },
  })]);
  const body = await (await handleDrip(post(SERVICE_KEY), t.deps)).json();
  assertEquals(body.sent, 1);
  const m = t.sent[0];
  assertEquals(m.from, 'Sentinel Aerial Inspections <info@example.test>');
  assertEquals(m.reply_to, 'reply@example.test');
  assertEquals(m.subject, "How did we do at 5 O'Hara Ln & Co?");
  assertStringIncludes(m.html, 'Hi Maureen,');
  assertStringIncludes(m.html, "5 O&#39;Hara Ln &amp; Co");
  assertStringIncludes(m.html, 'track-email?t=tid-1&a=open');
});

Deno.test('sent mail: a hostile address cannot add a tag or a subject line', async () => {
  const t = setup([dueRow({
    context: { property_address: '<script>alert(1)</script>\r\nBcc: victim@example.test', job_preset: 're_pro', delivery_date: '2026-12-01' },
  })]);
  await handleDrip(post(SERVICE_KEY), t.deps);
  const m = t.sent[0];
  assertFalse(m.html.includes('<script'));
  assertFalse(/[\r\n]/.test(m.subject));
  assertEquals(m.to, ['client@example.test']);
});

Deno.test('a refused send is reverted to pending and counted, and the batch continues', async () => {
  const t = setup([dueRow({ id: 'a' }), dueRow({ id: 'b' })], { sendError: true });
  const body = await (await handleDrip(post(SERVICE_KEY), t.deps)).json();
  assertEquals(body.failed, 2);
  assertEquals(t.sent.length, 2);
  const reverts = t.ops.filter((o) => o.op === 'update' && o.payload?.status === 'pending');
  assertEquals(reverts.length, 2);
});

Deno.test('a sender name with a line break cannot break the From header', async () => {
  const t = setup([dueRow()]);
  const saved = brandRow.company_name;
  brandRow.company_name = 'Sentinel\r\nBcc: victim@example.test';
  try {
    await handleDrip(post(SERVICE_KEY), t.deps);
  } finally {
    brandRow.company_name = saved;
  }
  assertFalse(/[\r\n]/.test(t.sent[0].from));
});
