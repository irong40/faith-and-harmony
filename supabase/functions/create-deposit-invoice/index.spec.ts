// create-deposit-invoice, run end to end against a fake database and a fake Square that follows Square's
// documented rules (see _shared/test_world.ts). Nothing outside the fakes is reachable: any other host throws.
// Run: DENO_NO_PACKAGE_JSON=1 deno test --no-lock --node-modules-dir=none --allow-env <this file>
// deno-lint-ignore-file no-explicit-any
import { releaseServe, served } from "../_shared/serve_capture.ts"; // first
import "./test_env.ts"; // second: index.ts reads the environment when it loads
import "./index.ts";
import { assert, assertEquals, assertFalse, assertMatch } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { ADMIN, pinClock, SQUARE_HOST, World } from "../_shared/test_world.ts";

releaseServe();

const QUOTE = "33333333-3333-4333-8333-333333333333";
const QUOTE2 = "44444444-3333-4333-8333-333333333333";
const SERVICE = "service-role-key";

async function scenario(fn: (w: World, call: (token?: string, body?: unknown) => Promise<{ status: number; body: any }>, clock: ReturnType<typeof pinClock>) => Promise<void>, setup: (w: World) => void = () => {}) {
  const w = new World();
  w.served = served;
  w.addQuote({ id: QUOTE });
  setup(w);
  const restore = w.install();
  const clock = pinClock();
  const logs = [console.error, console.log];
  console.error = () => {};
  console.log = () => {};
  const call = async (token: string | undefined = SERVICE, body: unknown = { quote_id: QUOTE }) => {
    const res = await served.get("create-deposit-invoice")!(
      new Request("http://x.test/fn", { method: "POST", body: JSON.stringify(body), headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), apikey: "public-anon-key" } }),
    );
    return { status: res.status, body: await res.json() };
  };
  try {
    await fn(w, call, clock);
    for (const h of w.hosts) assert(["db.test", SQUARE_HOST].includes(h), h);
  } finally {
    [console.error, console.log] = logs;
    clock.restore();
    restore();
  }
}
const published = (w: World) => w.invoices.filter((i) => i.status !== "DRAFT");
const text = (w: World) => JSON.stringify(w.invoices.map((i) => [i.title, i.description])) + JSON.stringify(w.orders.map((o) => o.line_items));

Deno.test("gate: the public key, no key and a signed-in non-admin are refused before anything is read", async () => {
  await scenario(async (w, call) => {
    for (const [token, ok] of [[undefined, [401]], ["public-anon-key", [401, 403]], ["pilot-jwt", [403]], ["service-role-keyx", [401, 403]]] as const) {
      // `undefined` would fall back to the default token in call(), so send an empty header explicitly
      const res = await call(token === undefined ? "" : token);
      assert((ok as readonly number[]).includes(res.status), `${token}: ${res.status}`);
    }
    assertEquals(w.squareCalls.length, 0);
    assertEquals(w.payments.length, 0);
  });
});

Deno.test("D1: the invoice request is one Square accepts (order, customer, payment method) and the invoice is published and emailed once", async () => {
  await scenario(async (w, call) => {
    const r = await call();
    assertEquals(r.status, 200, JSON.stringify(r.body));
    assertEquals(published(w).length, 1);
    const inv = w.invoices[0];
    assert(inv.order_id && inv.primary_recipient.customer_id);
    assert(Object.values(inv.accepted_payment_methods).some((v) => v === true));
    assertEquals(w.invoiceEmailsSent, 1);
    assertEquals(w.payments.length, 1);
    assertEquals(w.payments[0].square_invoice_id, inv.id);
    assertEquals(w.payments[0].square_invoice_url, inv.public_url);
    assertEquals(w.payments[0].status, "pending");
  });
});

Deno.test("D5: the amount is the quote's deposit and the words use the quote's real percentage, whatever it is", async () => {
  for (const [total, deposit, cents, label] of [[625, 156.25, 15625, "25%"], [1000, 333.33, 33333, "33.33%"], [800, 400, 40000, "50%"], [100.1, 10.01, 1001, "10%"], [17.4, 4.35, 435, "25%"], [1.15, 1.15, 115, "100%"]] as const) {
    await scenario(async (w, call) => {
      const r = await call();
      assertEquals(r.status, 200, JSON.stringify(r.body));
      assertEquals(w.orders[0].total_money.amount, cents);
      assertEquals(w.invoices[0].payment_requests[0].computed_amount_money.amount, cents);
      assertEquals(w.payments[0].amount, cents / 100);
      assert(text(w).includes(`(${label})`), text(w));
      if (label !== "50%") assertFalse(text(w).includes("50%"), "a fixed 50% label must not appear");
    }, (w) => { w.quotes[0].total = total; w.quotes[0].deposit_amount = deposit; });
  }
});

Deno.test("customer-facing text: names Faith and Harmony LLC, has no em dash, no ampersand spelling, and nothing from the request can add a line", async () => {
  await scenario(async (w, call) => {
    await call();
    const t = text(w);
    assert(t.includes("Faith and Harmony LLC"));
    assertFalse(t.includes("\u2014") || t.includes("\u2013"), "no em or en dash");
    assertFalse(/Faith\s*&\s*Harmony/.test(t));
    assertFalse(/[\r\n]/.test(w.orders[0].line_items[0].name), "free text is one line");
    assert(w.orders[0].line_items[0].name.length < 120);
  }, (w) => { w.quotes[0].quote_requests.job_type = "Roof\r\nInspection " + "x".repeat(500); });
});

Deno.test("a repeat call after success makes nothing new: one invoice, one row, one email", async () => {
  await scenario(async (w, call) => {
    assertEquals((await call()).status, 200);
    const again = await call();
    assertEquals([again.status, again.body.code], [409, "already_exists"]);
    assertEquals([w.invoices.length, w.payments.length, w.invoiceEmailsSent], [1, 1, 1]);
  });
});

Deno.test("D3: two calls at the same moment make one row, one invoice, one email", async () => {
  await scenario(async (w, call) => {
    const [a, b] = await Promise.all([call(), call()]);
    assertEquals([a.status, b.status].sort(), [200, 409]);
    assertEquals([w.payments.length, w.invoices.length, published(w).length, w.invoiceEmailsSent], [1, 1, 1, 1]);
    assertEquals(w.payments[0].square_invoice_url, w.invoices[0].public_url);
  }, (w) => { w.yieldEachRequest = true; });
});

// Every step that can fail, then a retry. The retry must finish the job with exactly one invoice.
const steps: Array<[string, (w: World) => void]> = [
  ["customer search", (w) => w.fault({ times: 1, match: (r) => r.path === "/v2/customers/search" })],
  ["customer create", (w) => w.fault({ times: 1, match: (r) => r.path === "/v2/customers" && r.method === "POST" })],
  ["order create", (w) => w.fault({ times: 1, match: (r) => r.path === "/v2/orders" })],
  ["invoice create", (w) => w.fault({ times: 1, match: (r) => r.path === "/v2/invoices" && r.method === "POST" })],
  ["save of the draft invoice id", (w) => w.fault({ times: 99, match: (r) => r.method === "PATCH" && r.path.endsWith("/payments") && r.body && "square_invoice_id" in r.body && !("square_invoice_url" in r.body) })],
  ["publish", (w) => w.fault({ times: 1, match: (r) => r.path.endsWith("/publish") })],
  ["save of the link after publishing", (w) => w.fault({ times: 99, match: (r) => r.method === "PATCH" && r.path.endsWith("/payments") && r.body && "square_invoice_url" in r.body })],
  ["the connection dropping on publish", (w) => w.fault({ times: 1, throws: true, match: (r) => r.path.endsWith("/publish") })],
];
for (const [name, inject] of steps) {
  for (const remember of [true, false]) {
    Deno.test(`retry after a failed ${name} (Square ${remember ? "remembers" : "has forgotten"} the keys): exactly one invoice, and it is the right one`, async () => {
      await scenario(async (w, call, clock) => {
        const first = await call();
        assert(first.status >= 400, `${name} should fail the first call, got ${first.status}`);
        assertEquals(w.payments.length, 1, "the record exists whatever failed");
        assertEquals(w.invoiceEmailsSent <= 1, true);
        // an immediate retry is held back, so it cannot race the first run
        const tooSoon = await call();
        assertEquals(tooSoon.body.code, "in_progress");
        // the fault clears (the platform recovers) and the retry is made after the hold
        w.faults.length = 0;
        clock.advance(3 * 60_000);
        const retry = await call();
        assertEquals(retry.status, 200, JSON.stringify(retry.body));
        assertEquals(w.payments.length, 1);
        assertEquals(w.invoices.length, 1, "one Square invoice");
        assertEquals(published(w).length, 1);
        assertEquals(w.invoiceEmailsSent, 1, "the customer is emailed once");
        assertEquals(w.orders.length, remember ? 1 : w.orders.length, "with keys remembered the retry reuses the same order");
        assert(w.orders.length <= 2);
        assertEquals(w.payments[0].square_invoice_id, w.invoices[0].id);
        assertEquals(w.payments[0].square_invoice_url, w.invoices[0].public_url);
        assertEquals(w.invoices[0].payment_requests[0].computed_amount_money.amount, 15625);
        // and a third call changes nothing
        assertEquals((await call()).body.code, "already_exists");
        assertEquals(w.invoices.length, 1);
      }, (w) => { w.rememberKeys = remember; inject(w); });
    });
  }
}

Deno.test("a failure after Square published still leaves our record: the row holds the invoice id", async () => {
  await scenario(async (w, call) => {
    const r = await call();
    assertEquals(r.status, 500);
    assertEquals(r.body.square_invoice_id, w.invoices[0].id);
    assertEquals(w.payments[0].square_invoice_id, w.invoices[0].id, "recorded before the publish");
    assertEquals(published(w).length, 1);
  }, (w) => w.fault({ times: 99, match: (r) => r.method === "PATCH" && r.path.endsWith("/payments") && r.body && "square_invoice_url" in r.body }));
});

Deno.test("D4: nothing is published unless our record exists first; a database that is down stops the call before Square", async () => {
  await scenario(async (w, call) => {
    const r = await call();
    assertEquals(r.status, 500);
    assertEquals(w.squareCalls.length, 0);
    assertEquals(w.invoices.length, 0);
  }, (w) => w.fault({ times: 99, match: (r) => r.method === "POST" && r.path.endsWith("/payments") }));
});

Deno.test("D4: a $0 deposit makes no invoice and no row and does not count as a failure", async () => {
  await scenario(async (w, call) => {
    const r = await call();
    assertEquals([r.status, r.body.success], [200, true]);
    assertEquals([w.squareCalls.length, w.payments.length], [0, 0]);
  }, (w) => { w.quotes[0].deposit_amount = 0; });
});

Deno.test("a deposit larger than the total is refused before any row or Square call", async () => {
  await scenario(async (w, call) => {
    assertEquals((await call()).status, 400);
    assertEquals([w.squareCalls.length, w.payments.length], [0, 0]);
  }, (w) => { w.quotes[0].deposit_amount = 700; });
});

Deno.test("only an accepted quote gets an invoice, and an unknown or malformed id gets none", async () => {
  await scenario(async (w, call) => {
    assertEquals((await call()).status, 400);
    assertEquals((await call(SERVICE, { quote_id: "not-a-uuid" })).status, 400);
    assertEquals((await call(SERVICE, { quote_id: QUOTE2 })).status, 404);
    assertEquals(w.squareCalls.length, 0);
  }, (w) => { w.quotes[0].status = "sent"; });
});

Deno.test("a signed-in admin may run it too", async () => {
  await scenario(async (w, call) => {
    assertEquals((await call("admin-jwt")).status, 200);
    assertEquals(w.invoices.length, 1);
    assert(ADMIN.length > 0);
  });
});

Deno.test("a row the delivery trigger made: adopted when its amount matches, refused (no Square call) when it differs", async () => {
  const trig = (amount: number) => (w: World) => w.payments.push({ id: "pay-t", quote_id: QUOTE, payment_type: "deposit", status: "pending", amount, customer_email: "customer@example.com", square_invoice_id: null, square_invoice_url: null, job_id: null, delivery_date: "2026-12-30T00:00:00Z", updated_at: "2026-12-30T10:00:00.000Z" });
  await scenario(async (w, call) => {
    assertEquals((await call()).status, 200);
    assertEquals([w.payments.length, w.payments[0].id, w.invoices.length], [1, "pay-t", 1]);
  }, trig(156.25));
  await scenario(async (w, call) => {
    const r = await call();
    assertEquals([r.status, r.body.code], [409, "conflict"]);
    assertEquals(w.squareCalls.length, 0);
  }, trig(200));
});

Deno.test("a paid or waived row with no Square invoice is never invoiced over", async () => {
  await scenario(async (w, call) => {
    const r = await call();
    assertEquals([r.status, r.body.code], [409, "conflict"]);
    assertEquals(w.squareCalls.length, 0);
  }, (w) => w.payments.push({ id: "pay-w", quote_id: QUOTE, payment_type: "deposit", status: "waived", amount: 156.25, customer_email: "x@example.com", square_invoice_id: null, square_invoice_url: null, job_id: null, updated_at: "2026-12-30T10:00:00.000Z" }));
});

Deno.test("Square's error text (it can repeat the customer's address) never reaches the answer", async () => {
  await scenario(async (w, call) => {
    const r = await call();
    assertEquals(r.status, 502);
    assertFalse(JSON.stringify(r.body).includes("customer@example.com"));
    assertFalse(JSON.stringify(r.body).includes("secret detail"));
    assertMatch(r.body.error, /Square refused/);
  }, (w) => w.fault({ times: 1, match: (r) => r.path === "/v2/orders" }));
});

Deno.test("the Square token is never in an answer", async () => {
  await scenario(async (w, call) => {
    const r = await call();
    assertFalse(JSON.stringify(r.body).includes("square-test-token"));
    assert(w.squareCalls.length > 0);
  });
});

Deno.test("a stuck row whose Square invoice was cancelled is not paved over: the answer names the problem and nothing new is made", async () => {
  await scenario(async (w, call, clock) => {
    assertEquals((await call()).status, 502); // draft made and saved on the row; the publish fails
    w.faults.length = 0;
    w.invoices[0].status = "CANCELED"; // somebody cancelled it in Square
    clock.advance(3 * 60_000);
    const r = await call();
    assertEquals(r.status, 502);
    assert(/CANCELED/.test(r.body.error), r.body.error);
    assertEquals([w.invoices.length, w.invoiceEmailsSent], [1, 0]);
  }, (w) => w.fault({ times: 99, match: (r) => r.path.endsWith("/publish") }));
});

Deno.test("a save that changes no row is a failure, not a success (the answer is an error and the invoice id is still reported)", async () => {
  await scenario(async (w, call) => {
    const r = await call();
    assertEquals(r.status, 500);
    assertEquals(r.body.square_invoice_id, w.invoices[0].id);
    assertEquals(w.payments[0].square_invoice_url, null);
  }, (w) => w.fault({ times: 99, reply: [], match: (r) => r.method === "PATCH" && r.path.endsWith("/payments") && r.body && "square_invoice_url" in r.body }));
});

// ---- round 1: what an invoice already in Square must match, full ids, corrected emails, long lists ----
const aliveQuote = (w: World) => w.quotes[0];
const seedDraft = (w: World, over: Record<string, unknown> = {}) => {
  w.customers.push({ id: "CUST-SEED", email_address: "customer@example.com" });
  w.invoices.push({ id: "inv:seed-1", version: 0, status: "DRAFT", location_id: "LOC", order_id: "ord-seed", primary_recipient: { customer_id: "CUST-SEED" }, payment_requests: [{ request_type: "BALANCE", computed_amount_money: { amount: 15625, currency: "USD" } }], delivery_method: "EMAIL", invoice_number: "SAI-DEP-" + QUOTE.toUpperCase(), title: "t", description: "d", accepted_payment_methods: { card: true }, ...over });
};
const rowNoInvoice = (w: World) => w.payments.push({ id: "pay-s", quote_id: QUOTE, payment_type: "deposit", status: "pending", amount: 156.25, customer_email: "customer@example.com", square_invoice_id: null, square_invoice_url: null, job_id: null, delivery_date: null, updated_at: "2026-12-30T10:00:00.000Z", invoice_mail_claimed_at: null, invoice_mailed_at: null });
const publishCalls = (w: World) => w.squareCalls.filter((c: any) => String(c.path).endsWith("/publish"));

Deno.test("R1-3: a draft found by number is published only when amount, currency and customer match", async () => {
  await scenario(async (w, call) => {
    const r = await call();
    assertEquals(r.status, 200, JSON.stringify(r.body));
    assertEquals(published(w).length, 1);
    assertEquals(w.invoices.length, 1, "the matching draft was used, none made");
  }, (w) => { rowNoInvoice(w); seedDraft(w); });
});

for (const [what, over] of [
  ["a different amount", { payment_requests: [{ request_type: "BALANCE", computed_amount_money: { amount: 99999, currency: "USD" } }] }],
  ["a different currency", { payment_requests: [{ request_type: "BALANCE", computed_amount_money: { amount: 15625, currency: "CAD" } }] }],
  ["two payment requests", { payment_requests: [{ computed_amount_money: { amount: 10000, currency: "USD" } }, { computed_amount_money: { amount: 5625, currency: "USD" } }] }],
  ["a different customer", { primary_recipient: { customer_id: "CUST-OTHER" } }],
] as Array<[string, Record<string, unknown>]>) {
  Deno.test(`R1-3: a draft found by number with ${what} is NOT published, nothing new is made, the team is told, the answer is 409 mismatch`, async () => {
    await scenario(async (w, call) => {
      const r = await call();
      assertEquals([r.status, r.body.code], [409, "mismatch"]);
      assertEquals(publishCalls(w).length, 0, "never published");
      assertEquals([published(w).length, w.invoices.length, w.invoiceEmailsSent], [0, 1, 0]);
      const a = w.notifications.filter((n) => n.type === "system");
      assertEquals(a.length, 1);
      assert(a[0].body.includes(QUOTE.slice(0, 8)) || a[0].body.includes("Quote"));
      assertEquals(w.payments.length, 1, "the row stays");
    }, (w) => { rowNoInvoice(w); seedDraft(w, over); });
  });
}

Deno.test("R1-3: an invoice that is already published for another amount is left alone and reported, not accepted as 'done'", async () => {
  await scenario(async (w, call) => {
    const r = await call();
    assertEquals([r.status, r.body.code], [409, "mismatch"]);
    assertEquals(w.notifications.filter((n) => n.type === "system").length, 1);
    assertEquals(w.payments[0].square_invoice_url, null, "no link is recorded for the wrong invoice");
  }, (w) => { rowNoInvoice(w); seedDraft(w, { status: "UNPAID", public_url: "https://sq.test/x", payment_requests: [{ computed_amount_money: { amount: 1, currency: "USD" } }] }); });
});

Deno.test("R1-3: two quotes whose ids start with the same 8 characters get different invoice numbers, within Square's limits, and neither adopts the other's draft", async () => {
  const Q_A = "33333333-3333-4333-8333-333333333333";
  const Q_B = "33333333-aaaa-4333-8333-333333333333";
  await scenario(async (w, call) => {
    assertEquals((await call(SERVICE, { quote_id: Q_A })).status, 200);
    assertEquals((await call(SERVICE, { quote_id: Q_B })).status, 200);
    const nums = w.invoices.map((i) => i.invoice_number);
    assertEquals(new Set(nums).size, 2);
    for (const n of nums) assert(n.length <= 191, n);
    for (const c of w.squareCalls) { const k = c.body?.idempotency_key; if (k) assert(k.length <= 192, k); }
    assertEquals([published(w).length, w.payments.length], [2, 2]);
  }, (w) => { w.quotes.length = 0; w.addQuote({ id: Q_A }); w.addQuote({ id: Q_B }); });
});

Deno.test("R1-13: the customer's email is corrected after a run died before the draft id was saved: the retry works (no reused idempotency key)", async () => {
  await scenario(async (w, call, clock) => {
    assertEquals((await call()).status, 502);
    w.faults.length = 0;
    w.quotes[0].quote_requests.email = "fixed@example.com";
    clock.advance(3 * 60_000);
    const r = await call();
    assertEquals(r.status, 200, JSON.stringify(r.body));
    assertEquals(published(w).length, 1);
    assertEquals(published(w)[0].primary_recipient.customer_id, w.customers.find((c) => c.email_address === "fixed@example.com")!.id);
    assertEquals(w.payments.length, 1);
  }, (w) => w.fault({ times: 99, match: (r) => r.path === "/v2/invoices" && r.method === "POST" }));
});

Deno.test("R1-13: the email is corrected after a draft was saved but never published: the unseen draft is deleted and one new invoice goes to the new address", async () => {
  await scenario(async (w, call, clock) => {
    assertEquals((await call()).status, 502); // draft made and saved, publish refused
    w.faults.length = 0;
    w.quotes[0].quote_requests.email = "fixed@example.com";
    clock.advance(3 * 60_000);
    const r = await call();
    assertEquals(r.status, 200, JSON.stringify(r.body));
    assertEquals([published(w).length, w.invoices.length, w.deletedInvoices.length, w.payments.length], [1, 1, 1, 1]);
    assertEquals(w.invoiceEmailsSent, 1);
  }, (w) => w.fault({ times: 99, match: (r) => r.path.endsWith("/publish") }));
});

Deno.test("R1-3: our own invoice is found even when it is on the second page of a long list", async () => {
  await scenario(async (w, call) => {
    const r = await call();
    assertEquals(r.status, 200, JSON.stringify(r.body));
    assertEquals([w.invoices.filter((i) => i.invoice_number === "SAI-DEP-" + QUOTE.toUpperCase()).length, published(w).filter((i) => i.invoice_number.startsWith("SAI-DEP")).length], [1, 1]);
  }, (w) => {
    rowNoInvoice(w);
    w.customers.push({ id: "CUST-SEED", email_address: "customer@example.com" });
    for (let i = 0; i < 130; i++) w.invoices.push({ id: "inv:fill-" + i, version: 0, status: "UNPAID", location_id: "LOC", primary_recipient: { customer_id: "CUST-X" }, payment_requests: [], invoice_number: "OTHER-" + i });
    seedDraft(w);
  });
});

Deno.test("R1-8: an early database error (cannot read the payment row) is a clear 500 with a code, and nothing is sent to Square", async () => {
  await scenario(async (w, call) => {
    const r = await call();
    assertEquals([r.status, r.body.code], [500, "record_failed"]);
    assertEquals(w.squareCalls.length, 0);
    assertEquals(r.body.square_touched, false);
  }, (w) => w.fault({ times: 99, match: (r) => r.method === "GET" && r.path.endsWith("/payments") }));
});
void aliveQuote;

Deno.test("R2-8: an invoice found by number for another customer is refused on EVERY try, never saved as ours and never published", async () => {
  await scenario(async (w, call, clock) => {
    for (let i = 0; i < 3; i++) {
      const r = await call();
      assertEquals([r.status, r.body.code], [409, "mismatch"], `try ${i + 1}`);
      assertEquals(w.payments[0].square_invoice_id, null, "the foreign invoice is never saved on our row");
      clock.advance(3 * 60_000);
    }
    assertEquals([publishCalls(w).length, published(w).length, w.invoices.length], [0, 0, 1]);
  }, (w) => { rowNoInvoice(w); seedDraft(w, { primary_recipient: { customer_id: "CUST-OTHER" } }); });
});

Deno.test("R2-10: the mismatch alert does not claim the invoice was left unpublished, and names the Billing tab", async () => {
  await scenario(async (w, call) => {
    await call();
    const a = w.notifications.filter((n) => n.type === "system");
    assertEquals(a.length, 1);
    assertFalse(/was not published/i.test(a[0].body), a[0].body);
    assert(a[0].body.includes("Billing tab"));
  }, (w) => { rowNoInvoice(w); seedDraft(w, { status: "UNPAID", public_url: "https://sq.test/x", payment_requests: [{ computed_amount_money: { amount: 1, currency: "USD" } }] }); });
});
