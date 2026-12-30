// send-quote-email (admin only) and send-balance-due-email (service key only, link from the payments row).
// Each test acts as a stranger, a signed-in non-admin, or the real caller, against the real code.
// Run: DENO_NO_PACKAGE_JSON=1 deno test --no-lock --node-modules-dir=none --allow-env <this file>
// deno-lint-ignore-file no-explicit-any
import { releaseServe, served } from "./serve_capture.ts"; // first: it must see Deno.serve before any index.ts loads
import "../send-quote-email/index.ts";
import "../send-balance-due-email/index.ts";
import { assert, assertEquals, assertFalse, assertStringIncludes } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { makeAuthorizer } from "./caller_auth.ts";
import { handleSendQuote } from "../send-quote-email/handler.ts";
import type { OutgoingMail } from "../send-quote-email/handler.ts";
import { handleBalanceDue, safeHttps } from "../send-balance-due-email/handler.ts";

releaseServe();

const ADMIN = "11111111-1111-4111-8111-111111111111";
const PILOT = "22222222-2222-4222-8222-222222222222";
const QUOTE = "33333333-3333-4333-8333-333333333333";
const JOB = "44444444-4444-4444-8444-444444444444";
const PAY = "55555555-5555-4555-8555-555555555555";
const OTHER_JOB = "66666666-6666-4666-8666-666666666666";
const ANON = "public-anon-key";
const SERVICE = "service-role-key";
const XSS = `<img src=x onerror="a()">`;
const EVIL = "https://evil.example/pay-now";
type Row = Record<string, any>;

const post = (body: unknown, token?: string, extra: Record<string, string> = {}) =>
  new Request("https://x.test/fn", { method: "POST", body: JSON.stringify(body), headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...extra } });

/** Admin pages send a signed-in admin's token; the anon key is a JWT but not a user. */
const adminOnly = () =>
  makeAuthorizer({
    trustedKeys: [],
    getUser: (jwt) => Promise.resolve({ data: { user: ["admin", "pilot"].includes(jwt) ? { id: jwt === "admin" ? ADMIN : PILOT } : null } }),
    isAdmin: (id) => Promise.resolve({ data: id === ADMIN }),
  });

/** Splits "a, b, rel ( x, y ), c" into top-level columns; a relation keeps its own column list. */
function parseColumns(sel: string): Array<{ name: string; inner: string | null }> {
  const out: Array<{ name: string; inner: string | null }> = [];
  let depth = 0, cur = "";
  const push = () => {
    const c = cur.trim();
    cur = "";
    if (!c) return;
    const m = /^([A-Za-z0-9_]+)\s*\(([\s\S]*)\)$/.exec(c);
    out.push(m ? { name: m[1], inner: m[2] } : { name: c, inner: null });
  };
  for (const ch of sel) {
    if (ch === "(") depth++;
    if (ch === ")") depth--;
    if (ch === "," && depth === 0) push();
    else cur += ch;
  }
  push();
  return out;
}
/** The row as the database would return it: only the columns that were asked for, relations cut the same way. */
function project(row: Row, sel: string): Row {
  const out: Row = {};
  for (const { name, inner } of parseColumns(sel)) {
    if (!(name in row)) continue;
    const v = row[name];
    out[name] = inner === null ? v : Array.isArray(v) ? v.map((r) => project(r, inner)) : v && typeof v === "object" ? project(v, inner) : v;
  }
  return out;
}

/** A table fake that answers only the filters it was asked for and only the columns it was asked for. */
function fakeDb(tables: Record<string, Row[]>) {
  const reads: string[] = [];
  const queries: Array<{ table: string; select: string; filters: [string, unknown][]; limit: number }> = [];
  return {
    reads,
    queries,
    db: {
      from(table: string) {
        reads.push(table);
        const filters: [string, unknown][] = [];
        let lim = Infinity, sel = "*";
        const rows = () => {
          queries.push({ table, select: sel, filters: [...filters], limit: lim });
          return (tables[table] ?? []).filter((r) => filters.every(([k, v]) => r[k] === v)).slice(0, lim).map((r) => (sel === "*" ? r : project(r, sel)));
        };
        const q: any = {
          select: (c: string) => ((sel = c), q),
          eq: (k: string, v: unknown) => (filters.push([k, v]), q),
          order: () => q,
          limit: (n: number) => ((lim = n), q),
          single: () => Promise.resolve(rows()[0] ? { data: rows()[0], error: null } : { data: null, error: { message: "no row" } }),
          maybeSingle: () => Promise.resolve({ data: rows()[0] ?? null, error: null }),
        };
        return q;
      },
    },
  };
}

// ============================================================== send-quote-email
const quoteRow = (over: Row = {}) => ({
  id: QUOTE,
  status: "sent",
  line_items: [{ description: "Roof inspection", quantity: 2, unit_price: 150 }],
  total: 300,
  deposit_amount: 100,
  notes: "Bring the ladder\nThanks",
  acceptance_token: "tok-123",
  expires_at: "2027-01-28T00:00:00Z",
  quote_requests: { name: "Pat Smith", email: "customer@example.com", job_type: "Roof" },
  ...over,
});
function quoteDeps(row: Row | null, failMail = false) {
  const f = fakeDb({ quotes: row ? [row] : [] });
  const mails: OutgoingMail[] = [];
  return {
    f,
    mails,
    deps: {
      authorize: adminOnly(),
      db: f.db,
      send: (m: OutgoingMail) => (failMail ? Promise.reject(new Error("Resend refused the mail (422 validation_error: secret detail)")) : (mails.push(m), Promise.resolve("mail-id"))),
    },
  };
}
const sendQuote = (t: ReturnType<typeof quoteDeps>, body: unknown, token?: string) => handleSendQuote(post(body, token), t.deps);

Deno.test("send-quote-email: nobody but a signed-in admin sends it; the public key, no key and a non-admin are refused before anything is read", async () => {
  for (const [token, status] of [[undefined, 401], [ANON, 401], ["service-key", 401], ["pilot", 403]] as const) {
    const t = quoteDeps(quoteRow());
    assertEquals((await sendQuote(t, { quote_id: QUOTE }, token)).status, status, String(token));
    assertEquals([t.f.reads.length, t.mails.length], [0, 0]);
  }
});
Deno.test("send-quote-email: the admin page's request (admin token, quote id) mails the saved request's address", async () => {
  const t = quoteDeps(quoteRow());
  const res = await sendQuote(t, { quote_id: QUOTE }, "admin");
  assertEquals(res.status, 200);
  assertEquals(t.mails.map((m) => m.to), ["customer@example.com"]);
  assertEquals(t.mails[0].from, "Sentinel Aerial Inspections <quotes@sentinelaerialinspections.com>");
  assertEquals(t.mails[0].replyTo, "info@faithandharmonyllc.com"); // main's fallback; a brand row overrides it
  assertEquals(t.mails[0].subject, "Your Quote from Sentinel Aerial Inspections");
  assertStringIncludes(t.mails[0].html, "Hi Pat Smith,");
  assertStringIncludes(t.mails[0].html, "$300.00");
  assertStringIncludes(t.mails[0].html, "https://faithandharmonyllc.com/quote/tok-123");
  assertStringIncludes(t.mails[0].html, "Bring the ladder<br>Thanks");
});
Deno.test("send-quote-email: everything from the quote and its request is escaped; the body cannot choose the address or text", async () => {
  const t = quoteDeps(quoteRow({
    notes: `${XSS}\nnext`,
    acceptance_token: `a"><script>x()</script>`,
    line_items: [{ description: XSS, quantity: "<b>", unit_price: "NaN" }, ...Array.from({ length: 80 }, (_, i) => ({ description: `item${i}`, quantity: 1, unit_price: 1 }))],
    total: "<x>",
    quote_requests: { name: XSS, email: "customer@example.com", job_type: XSS },
  }));
  const res = await sendQuote(t, { quote_id: QUOTE, email: "victim@example.com", name: XSS, notes: "pay at evil.example" }, "admin");
  assertEquals(res.status, 200);
  const html = t.mails[0].html;
  for (const bad of ["<img src=x", "<script", "victim@", "evil.example", "<b>", "<x>"]) assertFalse(html.includes(bad), bad);
  assertStringIncludes(html, "&lt;img src=x");
  assertEquals(t.mails[0].to, "customer@example.com");
  assertFalse(html.includes("item49"), "line items are capped at 50");
  assertStringIncludes(html, "item48");
});
Deno.test("send-quote-email: bad id, unknown quote, wrong status, no address, and a refused mail", async () => {
  assertEquals((await sendQuote(quoteDeps(quoteRow()), { quote_id: "x" }, "admin")).status, 400);
  assertEquals((await sendQuote(quoteDeps(quoteRow()), {}, "admin")).status, 400);
  assertEquals((await sendQuote(quoteDeps(null), { quote_id: QUOTE }, "admin")).status, 404);
  const draft = quoteDeps(quoteRow({ status: "draft" }));
  assertEquals((await sendQuote(draft, { quote_id: QUOTE }, "admin")).status, 422);
  assertEquals(draft.mails.length, 0);
  for (const email of [null, "", "not an address", 'a"b@example.com']) {
    const t = quoteDeps(quoteRow({ quote_requests: { name: "P", email, job_type: "x" } }));
    assertEquals((await sendQuote(t, { quote_id: QUOTE }, "admin")).status, 422, String(email));
    assertEquals(t.mails.length, 0);
  }
  const refused = quoteDeps(quoteRow(), true);
  const res = await sendQuote(refused, { quote_id: QUOTE }, "admin");
  assertEquals(res.status, 502);
  assertFalse((await res.text()).includes("validation_error"));
  const revised = quoteDeps(quoteRow({ status: "revised" }));
  assertEquals((await sendQuote(revised, { quote_id: QUOTE }, "admin")).status, 200);
});

Deno.test("send-quote-email: the brand comes from the request's brand row (main's behaviour), with fallbacks, and only safe values reach the mail", async () => {
  const brand = { slug: "fh", company_name: "Faith and Harmony LLC", tagline: "Hampton Roads", color_primary: "#102030", color_accent: "#aabbcc", color_cta: "#445566", color_light: "#fafafa", from_email: "quotes@faithandharmonyllc.com", reply_to: "contact@faithandharmonyllc.com", base_url: "https://fh.example.org/" };
  const t = quoteDeps(quoteRow({ quote_requests: { name: "Pat", email: "customer@example.com", job_type: "Roof", brands: brand } }));
  assertEquals((await sendQuote(t, { quote_id: QUOTE }, "admin")).status, 200);
  const m = t.mails[0];
  assertEquals([m.from, m.replyTo, m.subject], ["Faith and Harmony LLC <quotes@faithandharmonyllc.com>", "contact@faithandharmonyllc.com", "Your Quote from Faith and Harmony LLC"]);
  for (const part of ["#102030", "#aabbcc", "#445566", "Faith and Harmony LLC", "https://fh.example.org/quote/tok-123"]) assertStringIncludes(m.html, part);
  assertFalse(m.html.includes("https://faithandharmonyllc.com/quote"), "the link uses the brand's base_url");
  // the same brand given as a one-item list (how the join can return it)
  const asList = quoteDeps(quoteRow({ quote_requests: { name: "Pat", email: "customer@example.com", job_type: "Roof", brands: [brand] } }));
  await sendQuote(asList, { quote_id: QUOTE }, "admin");
  assertEquals(asList.mails[0].replyTo, "contact@faithandharmonyllc.com");
  assertFalse(m.html.includes(["Faith", "&", "Harmony"].join(" ")), "the name is never written with an ampersand");
  // no brand row: main's fallbacks
  const none = quoteDeps(quoteRow());
  await sendQuote(none, { quote_id: QUOTE }, "admin");
  assertEquals([none.mails[0].from, none.mails[0].replyTo, none.mails[0].subject], ["Sentinel Aerial Inspections <quotes@sentinelaerialinspections.com>", "info@faithandharmonyllc.com", "Your Quote from Sentinel Aerial Inspections"]);
  assertStringIncludes(none.mails[0].html, "#1C1C1C");
  // hostile brand values fall back; nothing unescaped reaches a style, a header or a link
  const bad = quoteDeps(quoteRow({ quote_requests: { name: "Pat", email: "customer@example.com", job_type: "Roof", brands: { ...brand, color_primary: "red;}</style><script>x()</script>", color_cta: "url(javascript:x)", color_accent: "expression(alert(1))", from_email: "a@b.test\r\nBcc: v@x.test", reply_to: "x y@z.test", company_name: `Evil <b>"Co"</b>`, tagline: XSS, base_url: "https://evil.example/path?x=" } } }));
  assertEquals((await sendQuote(bad, { quote_id: QUOTE }, "admin")).status, 200);
  const h = bad.mails[0];
  assertEquals([h.from, h.replyTo], ["Evil b Co /b <quotes@sentinelaerialinspections.com>", "info@faithandharmonyllc.com"]);
  for (const x of ["<script", "javascript:", "Bcc:", "<img src=x", "evil.example", "</style>", "expression("]) assertFalse((h.html + h.from + h.subject).includes(x), x);
  assertStringIncludes(h.html, "#1C1C1C");
  assert(!/[\r\n]/.test(h.from + h.subject + h.replyTo));
});
Deno.test("send-quote-email: a brand name with & is escaped in the page and kept in the header; a very long one is cut", async () => {
  const brand = { slug: "x", company_name: "Tom & Jerry Co", tagline: "Fish & Chips", from_email: "q@x.test", reply_to: "r@x.test", base_url: "https://x.test" };
  const t = quoteDeps(quoteRow({ quote_requests: { name: "Pat", email: "customer@example.com", job_type: "Roof", brands: brand } }));
  await sendQuote(t, { quote_id: QUOTE }, "admin");
  assertStringIncludes(t.mails[0].html, "Tom &amp; Jerry Co</h1>");
  assertStringIncludes(t.mails[0].html, "Fish &amp; Chips");
  assertStringIncludes(t.mails[0].html, "Tom &amp; Jerry Co &mdash;");
  assertEquals(t.mails[0].from, "Tom & Jerry Co <q@x.test>");
  const long = quoteDeps(quoteRow({ quote_requests: { name: "Pat", email: "customer@example.com", job_type: "Roof", brands: { ...brand, company_name: "N".repeat(500) } } }));
  await sendQuote(long, { quote_id: QUOTE }, "admin");
  assert(long.mails[0].from.length < 160);
});
Deno.test("send-quote-email: the mail shows the quote's own figures, dates, notes and link", async () => {
  const t = quoteDeps(quoteRow({ notes: "x".repeat(3000) + "TAIL", acceptance_token: "a'b&c d" }));
  await sendQuote(t, { quote_id: QUOTE }, "admin");
  const html = t.mails[0].html;
  for (const part of ["January 28, 2027", "$100.00", "$300.00", "interest in Roof", "Roof inspection"]) assertStringIncludes(html, part);
  assertFalse(html.includes("TAIL"), "notes are cut at 2000 characters");
  assertStringIncludes(html, "/quote/a&#39;b%26c%20d", "the token is URL-encoded, then the whole link is escaped");
  assertFalse(html.includes("a'b"), "no raw apostrophe from the token in the page");
  const hostile = quoteDeps(quoteRow({ line_items: [{ description: "x", quantity: "<b>", unit_price: 2 }], status: "revised" }));
  await sendQuote(hostile, { quote_id: QUOTE }, "admin");
  assertFalse(hostile.mails[0].html.includes("&lt;b&gt;"), "a non-number quantity shows as 0, not as text");
  const odd = quoteDeps(quoteRow({ status: "<b>draft</b>" }));
  const res = await sendQuote(odd, { quote_id: QUOTE }, "admin");
  assertEquals(res.status, 422);
  assertFalse((await res.text()).includes("<b>"));
});
Deno.test("send-quote-email: an authorizer that throws refuses the caller", async () => {
  const t = quoteDeps(quoteRow());
  const res = await handleSendQuote(post({ quote_id: QUOTE }, "admin"), { ...t.deps, authorize: () => Promise.reject(new Error("backend down")) });
  assertEquals(res.status, 401);
  assertEquals([t.f.reads.length, t.mails.length], [0, 0]);
});
Deno.test("send-quote-email: the two live brand rows (2026-12-29) give these senders", async () => {
  const sai = { slug: "sai", company_name: "Sentinel Aerial Inspections", tagline: "Professional Drone Services \u2014 Hampton Roads", color_primary: "#1C1C1C", color_accent: "#FF6B35", color_cta: "#FF6B35", color_light: "#F5F5F0", from_email: "info@faithandharmonyllc.com", reply_to: "info@faithandharmonyllc.com", base_url: "https://faithandharmonyllc.com" };
  const t = quoteDeps(quoteRow({ quote_requests: { name: "Pat", email: "customer@example.com", job_type: "Roof", brands: sai } }));
  await sendQuote(t, { quote_id: QUOTE }, "admin");
  assertEquals([t.mails[0].from, t.mails[0].replyTo], ["Sentinel Aerial Inspections <info@faithandharmonyllc.com>", "info@faithandharmonyllc.com"]);
});
Deno.test("send-quote-email: the query asks for the columns the mail needs, from the quote with this id", async () => {
  const t = quoteDeps(quoteRow());
  await sendQuote(t, { quote_id: QUOTE }, "admin");
  const q = t.f.queries[0];
  assertEquals([q.table, q.filters], ["quotes", [["id", QUOTE]]]);
  for (const col of ["id", "status", "line_items", "total", "deposit_amount", "notes", "acceptance_token", "expires_at", "quote_requests", "name", "email", "job_type", "brands"]) assertStringIncludes(q.select, col);
});

// ============================================================== send-balance-due-email
const payRow = (over: Row = {}) => ({ id: PAY, job_id: JOB, quote_id: QUOTE, payment_type: "balance", square_invoice_url: "https://squareup.com/pay-invoice/abc123", created_at: "2026-12-29T10:00:00Z", ...over });
function balDeps(opts: { payments?: Row[]; serviceKey?: string | undefined; job?: Row; quote?: Row; failMail?: boolean } = {}) {
  const f = fakeDb({
    drone_jobs: [{ id: JOB, quote_id: QUOTE, preview_urls: ["https://cdn.example/p1.jpg"], ...(opts.job ?? {}) }],
    payments: opts.payments ?? [payRow()],
    quotes: [{ id: QUOTE, total: 1000, deposit_amount: 400, quote_requests: { name: "Pat Smith", email: "customer@example.com", job_type: "Roof" }, ...(opts.quote ?? {}) }],
  });
  const mails: Row[] = [];
  return {
    f,
    mails,
    deps: {
      serviceKey: "serviceKey" in opts ? opts.serviceKey : SERVICE,
      db: f.db,
      send: (m: any) => (opts.failMail ? Promise.reject(new Error("Resend refused the mail (422 validation_error: secret detail)")) : (mails.push(m), Promise.resolve("mail-id"))),
    },
  };
}
// What create-balance-invoice sends (index.ts:311-325): service key, job, payment, and the link.
const balBody = { job_id: JOB, payment_id: PAY, square_invoice_url: "https://squareup.com/pay-invoice/abc123" };
const balance = (t: ReturnType<typeof balDeps>, body: unknown, token?: string) => handleBalanceDue(post(body, token), t.deps);

Deno.test("send-balance-due-email: only the service key; the public key, no key, an admin and a wrong key are refused before anything is read", async () => {
  for (const token of [undefined, ANON, "admin", "pilot", SERVICE + "x", SERVICE.slice(1), " "]) {
    const t = balDeps();
    assertEquals((await balance(t, balBody, token)).status, 401, String(token));
    assertEquals([t.f.reads.length, t.mails.length], [0, 0]);
  }
  for (const serviceKey of [undefined, ""]) {
    for (const token of [undefined, "", SERVICE, ANON]) {
      const t = balDeps({ serviceKey });
      assertEquals((await balance(t, balBody, token)).status, 401, `unset key, token ${token}`);
      assertEquals(t.mails.length, 0);
    }
  }
});
Deno.test("send-balance-due-email: create-balance-invoice's request mails the quote's address with the link from the payments row", async () => {
  const t = balDeps();
  const res = await balance(t, balBody, SERVICE);
  assertEquals(res.status, 200);
  assertEquals(t.mails.length, 1);
  assertEquals(t.mails[0].to, "customer@example.com");
  assertEquals(t.mails[0].from, "Sentinel Aerial Inspections <deliveries@sentinelaerialinspections.com>");
  assertEquals(t.mails[0].subject, "Balance Due for Your Roof Deliverables");
  assertEquals(t.mails[0].idempotencyKey, `balance-due/${PAY}`);
  assertStringIncludes(t.mails[0].html, `href="https://squareup.com/pay-invoice/abc123"`);
  assertStringIncludes(t.mails[0].html, "$600.00");
  assertStringIncludes(t.mails[0].html, "https://cdn.example/p1.jpg");
});
Deno.test("send-balance-due-email: a link in the request is ignored, and a payment of another job is not used", async () => {
  const t = balDeps();
  await balance(t, { ...balBody, square_invoice_url: EVIL, email: "victim@example.com", to: "victim@example.com" }, SERVICE);
  assertFalse(t.mails[0].html.includes("evil.example"));
  assertStringIncludes(t.mails[0].html, "squareup.com/pay-invoice/abc123");
  assertEquals(t.mails[0].to, "customer@example.com");
  // payment_id of another job's payment does not match this job
  const other = balDeps({ payments: [payRow({ id: PAY, job_id: OTHER_JOB })] });
  assertEquals((await balance(other, balBody, SERVICE)).status, 404);
  assertEquals(other.mails.length, 0);
  // a deposit payment is not a balance payment
  const dep = balDeps({ payments: [payRow({ payment_type: "deposit" })] });
  assertEquals((await balance(dep, balBody, SERVICE)).status, 404);
  // no payment_id: the job's balance payment is used
  const noId = balDeps();
  assertEquals((await balance(noId, { job_id: JOB }, SERVICE)).status, 200);
});
Deno.test("send-balance-due-email: a stored link that is not a Square https link, or is missing, is not mailed", async () => {
  for (const url of [null, "", "#", "http://squareup.com/pay-invoice/a", EVIL, "https://squareup.com.evil.example/p", "https://evilsquareup.com/p", "javascript:alert(1)", "https://user:pw@squareup.com/p"]) {
    const t = balDeps({ payments: [payRow({ square_invoice_url: url })] });
    assertEquals((await balance(t, balBody, SERVICE)).status, 409, String(url));
    assertEquals(t.mails.length, 0);
  }
  for (const url of ["https://squareup.com/pay-invoice/x", "https://connect.squareupsandbox.com/pay/x", "https://square.link/u/abc"]) {
    assertEquals((await balance(balDeps({ payments: [payRow({ square_invoice_url: url })] }), balBody, SERVICE)).status, 200, url);
  }
  assertEquals(safeHttps("https://squareup.com/x", ["squareup.com"]), "https://squareup.com/x");
  assertEquals(safeHttps("https://squareup.com@evil.example/x", ["squareup.com"]), null);
});
Deno.test("send-balance-due-email: & and quotes in the stored link, the name and the previews are escaped", async () => {
  const t = balDeps({
    payments: [payRow({ square_invoice_url: "https://squareup.com/pay?a=1&b='x" })],
    job: { preview_urls: ["https://cdn.example/a.jpg?x=1&y='2"] },
    quote: { quote_requests: { name: "A&B Smith", email: "customer@example.com", job_type: "R&D" } },
  });
  assertEquals((await balance(t, balBody, SERVICE)).status, 200);
  const html = t.mails[0].html;
  assertStringIncludes(html, "pay?a=1&amp;b=%27x");
  assertStringIncludes(html, "a.jpg?x=1&amp;y=%272");
  assertStringIncludes(html, "Hi A&amp;B,");
  assertStringIncludes(html, "<strong>R&amp;D</strong>");
  assertEquals(t.mails[0].subject, "Balance Due for Your R&D Deliverables");
});
Deno.test("send-balance-due-email: a key that is empty on both sides, or a different length, is refused", async () => {
  for (const [serviceKey, token] of [["", ""], [undefined, ""], ["abc", "ab"], ["abc", "abcd"], ["abc", ""], ["abc", "abd"], ["abc", "xbc"], ["abc", "axc"]] as const) {
    const t = balDeps({ serviceKey });
    assertEquals((await handleBalanceDue(new Request("https://x.test/fn", { method: "POST", body: JSON.stringify(balBody), headers: token === "" ? {} : { Authorization: `Bearer ${token}` } }), t.deps)).status, 401, `${serviceKey}/${token}`);
    assertEquals(t.mails.length, 0);
  }
  const t = balDeps({ serviceKey: "abc" });
  assertEquals((await balance(t, balBody, "abc")).status, 200);
});
Deno.test("send-balance-due-email: values from the quote and job are escaped; unsafe preview links are dropped", async () => {
  const t = balDeps({
    job: { preview_urls: [`https://cdn.example/a.jpg" onerror="x()`, "javascript:alert(1)", "https://cdn.example/ok.jpg", "https://cdn.example/b.jpg", "https://cdn.example/c.jpg"] },
    quote: { quote_requests: { name: `${XSS} Smith`, email: "customer@example.com", job_type: XSS } },
  });
  assertEquals((await balance(t, balBody, SERVICE)).status, 200);
  const html = t.mails[0].html;
  assertFalse(/<img src=x|javascript:|" onerror="x/.test(html));
  assertStringIncludes(html, "&lt;img src=x");
  assertFalse(html.includes("c.jpg"), "at most three previews");
});
Deno.test("send-balance-due-email: the queries use the job, the payment and the quote that were asked for, with the columns the mail needs", async () => {
  const t = balDeps();
  await balance(t, balBody, SERVICE);
  const by = (table: string) => t.f.queries.find((q) => q.table === table)!;
  assertEquals(by("drone_jobs").filters, [["id", JOB]]);
  assertEquals(by("quotes").filters, [["id", QUOTE]]);
  assertEquals(by("payments").filters, [["job_id", JOB], ["payment_type", "balance"], ["id", PAY]]);
  assertEquals(by("payments").limit, 1);
  for (const col of ["id", "preview_urls", "quote_id"]) assertStringIncludes(by("drone_jobs").select, col);
  for (const col of ["id", "total", "deposit_amount", "quote_requests", "name", "email", "job_type"]) assertStringIncludes(by("quotes").select, col);
  for (const col of ["id", "square_invoice_url"]) assertStringIncludes(by("payments").select, col);
  const noId = balDeps();
  await balance(noId, { job_id: JOB }, SERVICE);
  assertEquals(noId.f.queries.find((q) => q.table === "payments")!.filters, [["job_id", JOB], ["payment_type", "balance"]]);
});
Deno.test("send-balance-due-email: bad ids, unknown job, no quote, no address, a refused mail", async () => {
  assertEquals((await balance(balDeps(), { job_id: "x" }, SERVICE)).status, 400);
  assertEquals((await balance(balDeps(), { job_id: JOB, payment_id: "x" }, SERVICE)).status, 400);
  assertEquals((await balance(balDeps(), {}, SERVICE)).status, 400);
  assertEquals((await balance(balDeps(), { job_id: OTHER_JOB }, SERVICE)).status, 404);
  assertEquals((await balance(balDeps({ job: { quote_id: null } }), balBody, SERVICE)).status, 400);
  assertEquals((await balance(balDeps({ quote: { quote_requests: { name: "P", email: "nope", job_type: "x" } } }), balBody, SERVICE)).status, 400);
  const refused = balDeps({ failMail: true });
  const res = await balance(refused, balBody, SERVICE);
  assertEquals(res.status, 502);
  assertFalse((await res.text()).includes("validation_error"));
});

// ============================================================== real wiring: the deployed index.ts files, network faked
async function withNetwork<T>(opts: { quote?: Row | null; payments?: Row[] }, fn: (seen: string[], resend: Row[]) => Promise<T>): Promise<T> {
  const env = { SUPABASE_URL: "http://db.test", SUPABASE_SERVICE_ROLE_KEY: SERVICE, SUPABASE_ANON_KEY: ANON, RESEND_API_KEY: "resend-key" };
  const before = Object.keys(env).map((k) => [k, Deno.env.get(k)] as const), realFetch = globalThis.fetch, seen: string[] = [], resend: Row[] = [];
  for (const [k, v] of Object.entries(env)) Deno.env.set(k, v);
  globalThis.fetch = (async (input: Request | URL | string, init?: RequestInit) => {
    const r = new Request(input, init), u = new URL(r.url);
    seen.push(`${r.method} ${u.hostname}${u.pathname}`);
    if (u.hostname === "api.resend.com") return (resend.push({ ...(await r.json()), key: r.headers.get("idempotency-key") }), Response.json({ id: "resend-id" }));
    if (u.hostname !== "db.test") throw new Error(`an outside API was called: ${u.hostname}`);
    const jwt = r.headers.get("authorization")?.replace("Bearer ", "");
    if (u.pathname.includes("/auth/v1/user")) {
      return jwt === "admin-jwt" || jwt === "pilot-jwt" ? Response.json({ id: jwt === "admin-jwt" ? ADMIN : PILOT }) : Response.json({ msg: "invalid claim: missing sub claim" }, { status: 403 });
    }
    if (u.pathname.endsWith("/rpc/has_role")) { const a = await r.json(); return Response.json(a._role === "admin" && a._user_id === ADMIN); }
    if (u.pathname.endsWith("/rest/v1/quotes")) return opts.quote ? Response.json(opts.quote) : new Response(null, { status: 406 });
    if (u.pathname.endsWith("/rest/v1/drone_jobs")) return Response.json({ id: JOB, quote_id: QUOTE, preview_urls: [] });
    if (u.pathname.endsWith("/rest/v1/payments")) return opts.payments?.[0] ? Response.json(opts.payments[0]) : new Response(null, { status: 406 });
    return Response.json({ message: "stub" }, { status: 400 });
  }) as typeof fetch;
  try {
    return await fn(seen, resend);
  } finally {
    globalThis.fetch = realFetch;
    for (const [k, v] of before) v === undefined ? Deno.env.delete(k) : Deno.env.set(k, v);
  }
}
const handlerOf = (slug: string) => {
  const h = served.get(slug);
  if (!h) throw new Error(`${slug} did not register a handler`);
  return h;
};
const withKey = (r: Request, token?: string) => {
  const headers = new Headers(r.headers);
  if (token) headers.set("Authorization", `Bearer ${token}`);
  headers.set("apikey", ANON);
  return new Request(r, { headers });
};

Deno.test("real wiring send-quote-email: the public key, no key, the service key and a non-admin are refused; a signed-in admin sends", async () => {
  const h = handlerOf("send-quote-email");
  await withNetwork({ quote: quoteRow() }, async (seen, resend) => {
    for (const [token, status] of [[undefined, 401], [ANON, 403], [SERVICE, 403], ["pilot-jwt", 403]] as const) {
      const res = await h(withKey(post({ quote_id: QUOTE }), token));
      assert([401, 403].includes(res.status), `${token}: ${res.status}`);
      assert(status >= 401);
    }
    assertEquals(resend.length, 0);
    assertFalse(seen.some((s) => s.includes("/rest/v1/quotes")), "refused callers read nothing");
    const res = await h(withKey(post({ quote_id: QUOTE }), "admin-jwt"));
    assertEquals(res.status, 200);
    assertEquals(resend.length, 1);
    assertEquals(resend[0].to, ["customer@example.com"]);
    assertEquals(resend[0].reply_to, "info@faithandharmonyllc.com");
  });
});
Deno.test("real wiring send-balance-due-email: with no service key in the environment nothing is sent, whatever is presented", async () => {
  const h = handlerOf("send-balance-due-email");
  await withNetwork({ quote: { id: QUOTE, total: 1000, deposit_amount: 400, quote_requests: { name: "Pat", email: "customer@example.com", job_type: "Roof" } }, payments: [payRow()] }, async (_seen, resend) => {
    Deno.env.delete("SUPABASE_SERVICE_ROLE_KEY");
    for (const token of [undefined, "", "x", "undefined", ANON]) {
      const res = await (async () => h(withKey(post(balBody), token)))().catch(() => new Response(null, { status: 500 }));
      assert(res.status !== 200, `${token}: ${res.status}`);
    }
    assertEquals(resend.length, 0);
  });
});
Deno.test("real wiring send-balance-due-email: only the service key sends, with the link from the payments row", async () => {
  const h = handlerOf("send-balance-due-email");
  await withNetwork({ quote: { id: QUOTE, total: 1000, deposit_amount: 400, quote_requests: { name: "Pat", email: "customer@example.com", job_type: "Roof" } }, payments: [payRow()] }, async (seen, resend) => {
    for (const token of [undefined, ANON, "admin-jwt", "pilot-jwt"]) assertEquals((await h(withKey(post(balBody), token))).status, 401, String(token));
    assertEquals([resend.length, seen.filter((s) => s.includes("/rest/v1/")).length], [0, 0]);
    const res = await h(withKey(post({ ...balBody, square_invoice_url: EVIL }), SERVICE));
    assertEquals(res.status, 200);
    assertEquals(resend.length, 1);
    assertEquals([resend[0].to, resend[0].from, resend[0].subject], [["customer@example.com"], "Sentinel Aerial Inspections <deliveries@sentinelaerialinspections.com>", "Balance Due for Your Roof Deliverables"]);
    assertStringIncludes(resend[0].html, "https://squareup.com/pay-invoice/abc123");
    assertFalse(resend[0].html.includes("evil.example"));
    assertEquals(resend[0].key, `balance-due/${PAY}`);
  });
});
