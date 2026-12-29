// Branch 2: the quote mail relay, the Vapi tool handler and the marketplace offer parser.
// Each test acts as a stranger or as the real caller against the real handler.
// Run: DENO_NO_PACKAGE_JSON=1 deno test --no-lock --node-modules-dir=none --allow-env <this file>
// deno-lint-ignore-file no-explicit-any
import { releaseServe, served } from "./serve_capture.ts"; // first: it must see Deno.serve before any index.ts loads
import "../quote-confirmation-email/index.ts";
import "../quote-request/index.ts";
import "../vapi-tool-handler/index.ts";
import "../parse-marketplace-offer/index.ts";
import { assert, assertEquals, assertFalse, assertStringIncludes } from "https://deno.land/std@0.224.0/assert/mod.ts";
import type { Mail } from "./mail.ts";
import { handleQuoteConfirmation, LIMITS as CONF, confirmationHtml } from "../quote-confirmation-email/handler.ts";
import { handleQuoteRequest, LIMITS as QR } from "../quote-request/handler.ts";
import { handleVapiRequest } from "../vapi-tool-handler/handler.ts";
import { callerIsVapi, MAX_LOOKUPS_PER_REQUEST, MAX_TOOL_CALLS_PER_REQUEST } from "../vapi-tool-handler/guard.ts";
import { handleParseOffer } from "../parse-marketplace-offer/handler.ts";

releaseServe();

const NOW = new Date("2026-12-29T15:00:00Z");
const ID = "11111111-1111-4111-8111-111111111111";
const ID2 = "22222222-2222-4222-8222-222222222222";
const ANON = "public-anon-key";
const XSS = `<img src=x onerror="a()">`;
const VICTIM = "victim@example.com";
type Row = Record<string, any>;

const req = (url: string, init: { body?: unknown; headers?: Record<string, string>; method?: string } = {}) =>
  new Request(url, { method: init.method ?? "POST", body: init.body === undefined ? undefined : JSON.stringify(init.body), headers: init.headers });

/** A database with a shared limiter (like the real one) and simple tables. */
function fakeDb(tables: Record<string, Row[]> = {}, opts: { counters?: Map<string, number>; limiterBroken?: boolean } = {}) {
  const counters = opts.counters ?? new Map<string, number>();
  const writes: Row[] = [];
  return {
    counters,
    writes,
    db: {
      rpc: (name: string, a: Row) => {
        if (name !== "take_rate_limit" || opts.limiterBroken) return Promise.resolve({ data: null, error: { message: "no function" } });
        const key = `${a.p_bucket}|${a.p_key}`;
        const n = (counters.get(key) ?? 0) + 1;
        counters.set(key, n);
        return Promise.resolve({ data: n <= a.p_max, error: null });
      },
      from(table: string) {
        const filters: [string, unknown][] = [];
        let inserted = false;
        const hits = () => (tables[table] ?? []).filter((r) => filters.every(([k, v]) => r[k] === v));
        const q: any = {
          select: () => q,
          eq: (k: string, v: unknown) => (filters.push([k, v]), q),
          insert: (row: Row) => ((inserted = true), writes.push({ table, ...row }), q),
          single: () => Promise.resolve(inserted ? { data: { id: ID, ...(table === "zeitview_jobs" ? { source: "zeitview" } : {}) }, error: null } : { data: hits()[0] ?? null, error: null }),
          maybeSingle: () => Promise.resolve({ data: hits()[0] ?? null, error: null }),
          then: (ok: (v: unknown) => unknown) => Promise.resolve({ data: null, error: null }).then(ok),
        };
        return q;
      },
    },
  };
}

// ============================================================== quote-confirmation-email
const recent = (s = 60) => new Date(NOW.getTime() - s * 1000).toISOString();
const row = (over: Row = {}) => ({ id: ID, email: "customer@example.com", created_at: recent(), ...over });
function confDeps(tables: Record<string, Row[]>, opts: Parameters<typeof fakeDb>[1] = {}, failMail = false) {
  const f = fakeDb(tables, opts);
  const mails: Mail[] = [];
  return {
    f,
    mails,
    deps: {
      db: f.db,
      now: () => NOW,
      sendMail: (m: Mail) => (failMail ? Promise.reject(new Error("Resend refused the mail (422 validation_error: secret detail)")) : (mails.push(m), Promise.resolve("mail-id"))),
    },
  };
}
// The two real callers' request bodies.
const sentinelBody = { request_id: ID, name: "Pat", email: "customer@example.com", job_type: "roof", description: "Roof leak", brand_slug: "sai" };
const sentinelHeaders = { Authorization: `Bearer ${ANON}`, "Content-Type": "application/json" }; // submit-quote.ts:130
const quoteRequestHeaders = { Authorization: "Bearer service-key", "Content-Type": "application/json" };
const conf = (body: unknown, headers: Record<string, string> = sentinelHeaders) => req("https://x.test/fn", { body, headers });

Deno.test("quote-confirmation-email: the Sentinel site's call (public key, row it just saved) still sends the confirmation", async () => {
  const t = confDeps({ quote_requests: [row()] });
  const res = await handleQuoteConfirmation(conf(sentinelBody), t.deps);
  assertEquals(res.status, 200);
  assertEquals(t.mails.map((m) => m.to), ["customer@example.com"]);
  assertEquals(t.mails[0].from, "Sentinel Aerial Inspections <quotes@sentinelaerialinspections.com>");
  assertEquals(t.mails[0].replyTo, "inquiries@sentinelaerialinspections.com");
  // A row Sentinel flagged as spam but did not honeypot-skip still gets its confirmation: status is not checked.
  const flagged = confDeps({ quote_requests: [row({ status: "suspected_spam" })] });
  assertEquals((await handleQuoteConfirmation(conf(sentinelBody), flagged.deps)).status, 200);
  assertEquals(flagged.mails.length, 1);
});
Deno.test("quote-confirmation-email: quote-request's call (service key) works the same", async () => {
  const t = confDeps({ quote_requests: [row()] });
  assertEquals((await handleQuoteConfirmation(conf({ request_id: ID }, quoteRequestHeaders), t.deps)).status, 200);
  assertEquals(t.mails.length, 1);
});
Deno.test("quote-confirmation-email: the old relay is closed: the address and the text come from the saved row, not the request", async () => {
  const t = confDeps({ quote_requests: [row()] });
  await handleQuoteConfirmation(conf({ request_id: ID, name: XSS, email: VICTIM, job_type: XSS, description: `${XSS} PAY NOW at evil.example` }), t.deps);
  assertEquals(t.mails.map((m) => m.to), ["customer@example.com"]); // never the victim
  const sent = t.mails[0].html + t.mails[0].subject;
  assertFalse(/PAY NOW|evil\.example|<img src=x|victim@/.test(sent));
  // The mail has no variable text except the reference (8 characters of the row id).
  assertEquals(t.mails[0].html, confirmationHtml(ID));
  assertEquals(confirmationHtml(ID).replace(/Reference: [0-9A-F]{8}/, ""), confirmationHtml(ID2).replace(/Reference: [0-9A-F]{8}/, ""));
});
Deno.test("quote-confirmation-email: no row, an old row, a row without an address or a bad id sends nothing", async () => {
  for (const [tables, body, status] of [
    [{ quote_requests: [] }, { request_id: ID }, 404],
    [{ quote_requests: [row({ created_at: recent(16 * 60) })] }, { request_id: ID }, 404],
    [{ quote_requests: [row({ email: null })] }, { request_id: ID }, 404],
    [{ quote_requests: [row({ email: "not an address" })] }, { request_id: ID }, 404],
    [{ quote_requests: [row()] }, { request_id: "x" }, 400],
    [{ quote_requests: [row()] }, {}, 400],
    [{ quote_requests: [row()] }, { request_id: ID2 }, 404],
  ] as const) {
    const t = confDeps(tables as any);
    assertEquals((await handleQuoteConfirmation(conf(body), t.deps)).status, status, JSON.stringify(body));
    assertEquals(t.mails.length, 0);
  }
});
Deno.test("quote-confirmation-email: one confirmation per row", async () => {
  const t = confDeps({ quote_requests: [row()] });
  const first = await handleQuoteConfirmation(conf(sentinelBody), t.deps);
  const second = await handleQuoteConfirmation(conf(sentinelBody), t.deps);
  assertEquals([first.status, (await first.json()).sent, second.status, (await second.json()).sent], [200, true, 200, false]);
  assertEquals(t.mails.length, 1);
});
Deno.test("quote-confirmation-email: one address gets at most 2 a day, even from different rows an attacker saved", async () => {
  const rows = [1, 2, 3, 4].map((i) => row({ id: `0000000${i}-0000-4000-8000-000000000000`, email: i % 2 ? "Victim@Example.com" : "victim@example.com" }));
  const counters = new Map<string, number>();
  const got: number[] = [];
  const mails: Mail[] = [];
  for (const r of rows) {
    const t = confDeps({ quote_requests: [r] }, { counters }); // a new instance each time
    got.push((await handleQuoteConfirmation(conf({ request_id: r.id }), t.deps)).status);
    mails.push(...t.mails);
  }
  assertEquals(got, [200, 200, 429, 429]);
  assertEquals(mails.length, CONF.perRecipient);
});
Deno.test("quote-confirmation-email: everyone together is limited, and the count holds across instances", async () => {
  const counters = new Map<string, number>();
  let sent = 0, refused = 0;
  for (let i = 0; i < CONF.overall + 4; i++) {
    const id = `${String(i).padStart(8, "0")}-0000-4000-8000-000000000000`;
    const t = confDeps({ quote_requests: [row({ id, email: `u${i}@example.com` })] }, { counters });
    (await handleQuoteConfirmation(conf({ request_id: id }), t.deps)).status === 200 ? sent++ : refused++;
  }
  assertEquals([sent, refused], [CONF.overall, 4]);
});
Deno.test("quote-confirmation-email: a broken counter refuses, and a refused mail does not leak Resend's detail", async () => {
  const broken = confDeps({ quote_requests: [row()] }, { limiterBroken: true });
  assertEquals((await handleQuoteConfirmation(conf(sentinelBody), broken.deps)).status, 503);
  assertEquals(broken.mails.length, 0);
  const refused = confDeps({ quote_requests: [row()] }, {}, true);
  const res = await handleQuoteConfirmation(conf(sentinelBody), refused.deps);
  assertEquals(res.status, 502);
  assertFalse((await res.text()).includes("validation_error"));
});

// ============================================================== quote-request
function qrDeps(opts: Parameters<typeof fakeDb>[1] = {}, noMail = false) {
  const f = fakeDb({}, opts);
  const texts: Row[] = [], calls: Row[] = [];
  return {
    f,
    texts,
    calls,
    deps: {
      db: f.db,
      sendText: noMail ? null : ((m: Row) => (texts.push(m), Promise.resolve({ error: null }))) as any,
      fetcher: ((url: string, init: RequestInit) => (calls.push({ url, auth: (init.headers as Row).Authorization, body: JSON.parse(String(init.body)) }), Promise.resolve(new Response("{}")))) as unknown as typeof fetch,
      supabaseUrl: "https://db.test",
      serviceKey: "service-key",
    },
  };
}
// What QuoteForm.tsx / RequestQuoteForm.tsx send: no Authorization header at all.
const formBody = { raw_intake: "Roof inspection please", source: "web_form", full_name: "Pat Smith", email: "pat@example.com", phone: "757", company: "Co", job_type: "roof", location: "Norfolk" };
const qr = (body: unknown, ip = "203.0.113.7") => req("https://x.test/functions/v1/quote-request", { body, headers: { "Content-Type": "application/json", "cf-connecting-ip": ip } });

Deno.test("quote-request: the public form (no Authorization header) still saves, tells the team, and asks for the confirmation by row id only", async () => {
  const t = qrDeps();
  const res = await handleQuoteRequest(qr(formBody), t.deps);
  assertEquals(res.status, 200);
  assert(t.f.writes.some((w) => w.table === "quote_requests" && w.email === "pat@example.com" && w.brand_slug === "sai"));
  assert(t.f.writes.some((w) => w.table === "notifications"));
  assertEquals(t.texts.map((m) => m.to), [["info@faithandharmonyllc.com"]]);
  assertEquals(t.calls.length, 1);
  assertEquals(t.calls[0].url, "https://db.test/functions/v1/quote-confirmation-email");
  assertEquals(t.calls[0].auth, "Bearer service-key");
  assertEquals(t.calls[0].body, { request_id: ID }); // nothing the visitor typed
});
Deno.test("quote-request: a hostile body cannot carry text or an address into the confirmation mail", async () => {
  const t = qrDeps();
  await handleQuoteRequest(qr({ ...formBody, raw_intake: `${XSS} pay at evil.example`, message: XSS, full_name: XSS, email: VICTIM }), t.deps);
  assertEquals(JSON.stringify(t.calls[0].body), JSON.stringify({ request_id: ID }));
});
Deno.test("quote-request: the general (Faith and Harmony) reply is limited to 2 a day per address", async () => {
  const counters = new Map<string, number>();
  const replies: number[] = [];
  for (let i = 0; i < 4; i++) {
    const t = qrDeps({ counters });
    await handleQuoteRequest(qr({ ...formBody, service_line: "web", email: "Victim@example.com" }, `198.51.100.${i}`), t.deps);
    replies.push(t.texts.filter((m) => (m.to as string[]).includes("Victim@example.com") || (m.to as string[]).includes("victim@example.com")).length);
    assertEquals(t.calls.length, 0); // general path never calls the Sentinel function
  }
  assertEquals(replies.length, 4);
  assertEquals(replies.reduce((a, b) => a + b, 0), QR.repliesPerRecipient);
});
Deno.test("quote-request: limits per sender, per address and overall; a down counter lets the lead through", async () => {
  let counters = new Map<string, number>();
  for (let i = 0; i < QR.perSender; i++) assertEquals((await handleQuoteRequest(qr(formBody, `192.0.2.${i}`), qrDeps({ counters }).deps)).status, 200);
  const over = await handleQuoteRequest(qr({ ...formBody, email: "PAT@example.com" }, "192.0.2.99"), qrDeps({ counters }).deps);
  assertEquals(over.status, 429);
  assertEquals(over.headers.get("Retry-After"), String(QR.windowSeconds));
  counters = new Map();
  for (let i = 0; i < QR.perAddress; i++) assertEquals((await handleQuoteRequest(qr({ ...formBody, email: `a${i}@example.com` }, "192.0.2.1"), qrDeps({ counters }).deps)).status, 200);
  assertEquals((await handleQuoteRequest(qr({ ...formBody, email: "a99@example.com" }, "192.0.2.1"), qrDeps({ counters }).deps)).status, 429);
  counters = new Map();
  let ok = 0, no = 0;
  for (let i = 0; i < QR.overall + 3; i++) (await handleQuoteRequest(qr({ ...formBody, email: `o${i}@example.com` }, `10.${i >> 8}.${i & 255}.1`), qrDeps({ counters }).deps)).status === 200 ? ok++ : no++;
  assertEquals([ok, no], [QR.overall, 3]);
  const down = qrDeps({ limiterBroken: true });
  assertEquals((await handleQuoteRequest(qr(formBody), down.deps)).status, 200);
  assert(down.f.writes.some((w) => w.table === "quote_requests"));
});
Deno.test("quote-request: caps, a bad address and the honeypot", async () => {
  for (const bad of [{ email: "no at sign" }, { email: 'a"b@example.com' }, { raw_intake: "x".repeat(QR.description + 1) }, { full_name: "n".repeat(QR.text + 1) }, { phone: "9".repeat(QR.text + 1) }]) {
    const t = qrDeps();
    assertEquals((await handleQuoteRequest(qr({ ...formBody, ...bad }), t.deps)).status, 400, JSON.stringify(bad).slice(0, 40));
    assertEquals([t.f.writes.length, t.texts.length, t.calls.length, t.f.counters.size], [0, 0, 0, 0]);
  }
  const hp = qrDeps();
  assertEquals((await handleQuoteRequest(qr({ ...formBody, website_hp: "bot" }), hp.deps)).status, 200);
  assertEquals([hp.f.writes.length, hp.texts.length], [0, 0]);
  assertEquals((await handleQuoteRequest(qr({ email: "a@example.com" }), qrDeps().deps)).status, 400);
});

// ============================================================== vapi-tool-handler
const SECRET = "vapi-test-secret";
function vapiDeps(o: { secret?: string | undefined } = { secret: SECRET }) {
  const secret = o.secret;
  const tables: Record<string, Row[]> = {};
  const f = fakeDb(tables);
  const looked: string[] = [];
  const db: any = {
    from: (table: string) => {
      if (table === "clients") looked.push("clients");
      const q: any = { select: () => q, or: () => q, eq: () => q, not: () => q, order: () => q, limit: () => Promise.resolve({ data: table === "clients" ? [{ id: "c1", name: "Pat", email: "p@example.com", phone: "+17575550100", company: null }] : [], error: null }) };
      return q;
    },
  };
  return { deps: { secret, db: () => db }, looked, f };
}
const toolBody = (calls: Row[]) => ({ message: { type: "tool-calls", toolCallList: calls } });
const lookup = (id: string, phone = "757-555-0100") => ({ id, name: "lookup_customer", arguments: { phone_number: phone } });
const vapi = (body: unknown, headers: Record<string, string> = {}) => req("https://x.test/functions/v1/vapi-tool-handler", { body, headers: { "Content-Type": "application/json", ...headers } });

Deno.test("vapi-tool-handler: until the secret is set on the function, every request is refused, even with a header", async () => {
  for (const configured of [undefined, ""]) {
    for (const headers of [{}, { "x-vapi-secret": "" }, { "x-vapi-secret": SECRET }, { Authorization: `Bearer ${ANON}` }, { Authorization: "Bearer " }] as Record<string, string>[]) {
      const t = vapiDeps({ secret: configured });
      assertEquals((await handleVapiRequest(vapi(toolBody([lookup("1")]), headers), t.deps)).status, 503, JSON.stringify(headers));
      assertEquals(t.looked.length, 0);
    }
  }
});
Deno.test("vapi-tool-handler: Vapi with the secret (either header) is served; the public key and a wrong secret are not", async () => {
  for (const headers of [{ "x-vapi-secret": SECRET }, { Authorization: `Bearer ${SECRET}` }] as Record<string, string>[]) {
    const t = vapiDeps();
    const res = await handleVapiRequest(vapi(toolBody([lookup("1")]), headers), t.deps);
    assertEquals(res.status, 200);
    assertStringIncludes((await res.json()).results[0].result, "Pat");
  }
  for (const headers of [{}, { Authorization: `Bearer ${ANON}`, apikey: ANON }, { "x-vapi-secret": "nope" }, { "x-vapi-secret": SECRET + "x" }, { Authorization: `Bearer ${SECRET.slice(1)}` }] as Record<string, string>[]) {
    const t = vapiDeps();
    assertEquals((await handleVapiRequest(vapi(toolBody([lookup("1")]), headers), t.deps)).status, 401, JSON.stringify(headers));
    assertEquals(t.looked.length, 0);
  }
  assertEquals(callerIsVapi(vapi({}), SECRET).ok, false);
});
Deno.test("vapi-tool-handler: one customer lookup per request, and a cap on tool calls", async () => {
  const t = vapiDeps();
  const res = await handleVapiRequest(vapi(toolBody([lookup("1", "757-555-0100"), lookup("2", "757-555-0101"), lookup("3", "757-555-0102")]), { "x-vapi-secret": SECRET }), t.deps);
  const out = (await res.json()).results;
  assertEquals(t.looked.length, MAX_LOOKUPS_PER_REQUEST);
  assertStringIncludes(out[0].result, "Pat");
  assertEquals(out.slice(1).map((r: Row) => r.result), ["Only one customer lookup can be made at a time.", "Only one customer lookup can be made at a time."]);
  const many = Array.from({ length: 6 }, (_, i) => lookup(String(i)));
  assertEquals(MAX_TOOL_CALLS_PER_REQUEST, 5);
  const t2 = vapiDeps();
  assertEquals((await handleVapiRequest(vapi(toolBody(many), { "x-vapi-secret": SECRET }), t2.deps)).status, 400);
  assertEquals(t2.looked.length, 0);
  // A body that is not a tool call, or has a list that is not a list.
  assertEquals((await handleVapiRequest(vapi({ message: { type: "other" } }, { "x-vapi-secret": SECRET }), vapiDeps().deps)).status, 400);
  const odd = await handleVapiRequest(vapi({ message: { type: "tool-calls", toolCallList: "x" } }, { "x-vapi-secret": SECRET }), vapiDeps().deps);
  assertEquals((await odd.json()).results, []);
});
Deno.test("vapi-tool-handler: pricing and availability still work for Vapi", async () => {
  const realFetch = globalThis.fetch;
  const seen: string[] = [];
  const env = [["SUPABASE_URL", "http://db.test"], ["SUPABASE_SERVICE_ROLE_KEY", "service-key"]] as const;
  const before = env.map(([k]) => [k, Deno.env.get(k)] as const);
  for (const [k, v] of env) Deno.env.set(k, v);
  globalThis.fetch = ((u: string) => (seen.push(String(u)), Promise.resolve(Response.json({ count: 2, readable_dates: "Jan 5 and Jan 6" })))) as typeof fetch;
  try {
    const t = vapiDeps();
    const res = await handleVapiRequest(vapi(toolBody([{ id: "a", name: "check_availability", arguments: { start_date: "2027-01-04", end_date: "2027-01-10" } }]), { "x-vapi-secret": SECRET }), t.deps);
    assertStringIncludes((await res.json()).results[0].result, "2 dates available");
    assert(seen[0].startsWith("http://db.test/functions/v1/availability-check?"));
  } finally {
    globalThis.fetch = realFetch;
    for (const [k, v] of before) v === undefined ? Deno.env.delete(k) : Deno.env.set(k, v);
  }
});

// ============================================================== parse-marketplace-offer
const parseSecret = "parse-test-secret";
function parseDeps(o: { secret?: string | undefined } = { secret: parseSecret }) {
  const secret = o.secret;
  const f = fakeDb({});
  return { f, deps: { secret, db: () => f.db } };
}
const offerBody = {
  gmail_id: "g1",
  from: "Zeitview <noreply@zeitview.com>",
  subject: "Zeitview Mission Request - Norfolk",
  body: "PAYOUT\n$120\nLOCATION\n1 Main St, Norfolk, VA 23510\nFLIGHT DATE\n2027-01-05\nSHOT LIST\nExterior\nINSTRUCTIONS\nCall first\nSee Mission Details",
};
const offer = (body: unknown, headers: Record<string, string> = {}) => req("https://x.test/fn", { body, headers: { "Content-Type": "application/json", ...headers } });
Deno.test("parse-marketplace-offer: with no secret configured nothing is accepted, whatever it sends", async () => {
  for (const configured of [undefined, ""]) {
    for (const headers of [{}, { "x-parse-secret": "" }, { "x-parse-secret": parseSecret }] as Record<string, string>[]) {
      const t = parseDeps({ secret: configured });
      assertEquals((await handleParseOffer(offer(offerBody, headers), t.deps)).status, 503);
      assertEquals(t.f.writes.length, 0);
    }
  }
});
Deno.test("parse-marketplace-offer: the secret is required; Paula's routine, which sends none, is refused", async () => {
  // The routine's curl (see the Paula routine copy) sends only Content-Type. It is also blocked by the proxy today.
  const routine = parseDeps();
  assertEquals((await handleParseOffer(offer(offerBody), routine.deps)).status, 401);
  assertEquals(routine.f.writes.length, 0);
  for (const sent of ["wrong", parseSecret + "x", ANON]) {
    const t = parseDeps();
    assertEquals((await handleParseOffer(offer(offerBody, { "x-parse-secret": sent }), t.deps)).status, 401);
    assertEquals(t.f.writes.length, 0);
  }
  const ok = parseDeps();
  const res = await handleParseOffer(offer(offerBody, { "x-parse-secret": parseSecret }), ok.deps);
  assertEquals(res.status, 200);
  assert(ok.f.writes.some((w) => w.table === "zeitview_jobs" && w.status === "offered" && w.source === "zeitview" && w.payout === 120));
});
Deno.test("parse-marketplace-offer: other senders are skipped, long fields are refused", async () => {
  const t = parseDeps();
  const skipped = await handleParseOffer(offer({ ...offerBody, from: "x@evil.example" }, { "x-parse-secret": parseSecret }), t.deps);
  assertEquals((await skipped.json()).skipped, "not a marketplace sender");
  for (const bad of [{ body: "x".repeat(50_001) }, { subject: "s".repeat(501) }, { gmail_id: "g".repeat(101) }, { from: 5 }]) {
    assertEquals((await handleParseOffer(offer({ ...offerBody, ...bad }, { "x-parse-secret": parseSecret }), parseDeps().deps)).status, 400);
  }
});

Deno.test("mail: a reply address reaches Resend as reply_to, and only when given", async () => {
  const sent: Row[] = [];
  const fake = ((_u: string, init: RequestInit) => (sent.push(JSON.parse(String(init.body))), Promise.resolve(Response.json({ id: "x" })))) as unknown as typeof fetch;
  const { resendSender } = await import("./mail.ts");
  const send = resendSender("k", fake);
  await send({ from: "a@x.test", to: "b@x.test", subject: "s", html: "h", replyTo: "r@x.test" });
  await send({ from: "a@x.test", to: "b@x.test", subject: "s", html: "h" });
  assertEquals([sent[0].reply_to, "reply_to" in sent[1]], ["r@x.test", false]);
});

// ============================================================== real wiring: the deployed index.ts files
async function withNetwork<T>(extraEnv: Record<string, string>, fn: (seen: string[], resend: Row[]) => Promise<T>, row: Row | null = null): Promise<T> {
  const env = { SUPABASE_URL: "http://db.test", SUPABASE_SERVICE_ROLE_KEY: "service-key", SUPABASE_ANON_KEY: ANON, RESEND_API_KEY: "resend-key", ...extraEnv };
  const before = Object.keys(env).map((k) => [k, Deno.env.get(k)] as const), realFetch = globalThis.fetch, seen: string[] = [], resend: Row[] = [];
  const counters = new Map<string, number>();
  for (const [k, v] of Object.entries(env)) Deno.env.set(k, v);
  globalThis.fetch = (async (input: Request | URL | string, init?: RequestInit) => {
    const r = new Request(input, init), u = new URL(r.url);
    seen.push(`${u.hostname}${u.pathname}`);
    if (u.hostname === "api.resend.com") return (resend.push(await r.json()), Response.json({ id: "resend-id" }));
    if (u.hostname !== "db.test") throw new Error(`an outside API was called: ${u.hostname}`);
    if (u.pathname.endsWith("/rpc/take_rate_limit")) {
      const a = await r.json();
      const k = `${a.p_bucket}|${a.p_key}`, n = (counters.get(k) ?? 0) + 1;
      counters.set(k, n);
      return Response.json(n <= a.p_max);
    }
    if (u.pathname.endsWith("/rest/v1/quote_requests") && r.method === "GET") return row ? Response.json(row) : new Response(null, { status: 406 });
    if (u.pathname.endsWith("/rest/v1/quote_requests") && r.method === "POST") return Response.json({ id: ID }, { status: 201 });
    if (u.pathname.endsWith("/rest/v1/zeitview_jobs")) return r.method === "POST" ? Response.json({ id: ID, source: "zeitview" }, { status: 201 }) : new Response(null, { status: 406 });
    if (u.pathname.endsWith("/rest/v1/notifications")) return new Response(null, { status: 201 });
    if (u.pathname.includes("/functions/v1/")) return Response.json({ ok: true });
    return Response.json([], { status: 200 });
  }) as typeof fetch;
  try {
    return await fn(seen, resend);
  } finally {
    globalThis.fetch = realFetch;
    for (const [k, v] of before) v === undefined ? Deno.env.delete(k) : Deno.env.set(k, v);
  }
}
const handlerOf = (slug: string) => served.get(slug)!;

Deno.test("real wiring quote-confirmation-email: the Sentinel site's request (public key) mails the saved row's address with fixed text; a hostile body cannot redirect it", async () => {
  const h = handlerOf("quote-confirmation-email");
  await withNetwork({}, async (_seen, resend) => {
    const own = await h(conf(sentinelBody));
    assertEquals(own.status, 200);
    const evil = await h(conf({ request_id: ID2, email: VICTIM, name: XSS, description: XSS }, quoteRequestHeaders));
    assertEquals((await evil.json()).sent, false); // the stub answers with the same saved row: already confirmed, so nothing more goes out
    assertEquals(resend.map((m) => m.to), [["customer@example.com"]]); // and never the address in the body
    assertFalse(/<img src=x|victim@/.test(JSON.stringify(resend)));
  }, { id: ID, email: "customer@example.com", created_at: new Date().toISOString() });
  await withNetwork({}, async (_seen, resend) => {
    assertEquals((await h(conf(sentinelBody))).status, 404); // no such row
    assertEquals(resend.length, 0);
  }, null);
});
Deno.test("real wiring quote-request: a form post saves, mails the team, and the confirmation call carries only the row id", async () => {
  const h = handlerOf("quote-request");
  await withNetwork({}, async (seen, resend) => {
    const res = await h(qr(formBody));
    assertEquals(res.status, 200);
    assert(seen.includes("db.test/functions/v1/quote-confirmation-email"));
    assertEquals(resend.map((m) => m.to), [["info@faithandharmonyllc.com"]]);
  });
});
Deno.test("real wiring vapi-tool-handler: refused until VAPI_TOOL_SECRET is set, then only Vapi's secret", async () => {
  const h = handlerOf("vapi-tool-handler");
  const call = (headers: Record<string, string>) => h(vapi(toolBody([{ id: "p", name: "get_package_pricing", arguments: {} }]), headers));
  await withNetwork({}, async () => {
    assertEquals((await call({ "x-vapi-secret": SECRET })).status, 503);
    assertEquals((await call({ Authorization: `Bearer ${ANON}` })).status, 503);
  });
  await withNetwork({ VAPI_TOOL_SECRET: SECRET }, async () => {
    assertEquals((await call({ Authorization: `Bearer ${ANON}`, apikey: ANON })).status, 401);
    assertEquals((await call({})).status, 401);
    assertEquals((await call({ "x-vapi-secret": SECRET })).status, 200);
  });
});
Deno.test("real wiring parse-marketplace-offer: refused until MARKETPLACE_PARSE_SECRET is set, then only that secret", async () => {
  const h = handlerOf("parse-marketplace-offer");
  await withNetwork({}, async (seen) => {
    assertEquals((await h(offer(offerBody, { "x-parse-secret": "anything" }))).status, 503);
    assertFalse(seen.some((s) => s.includes("zeitview_jobs")));
  });
  await withNetwork({ MARKETPLACE_PARSE_SECRET: parseSecret }, async () => {
    assertEquals((await h(offer(offerBody))).status, 401);
    assertEquals((await h(offer(offerBody, { "x-parse-secret": parseSecret }))).status, 200);
  });
});
