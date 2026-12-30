// create-balance-invoice end to end on a fake database and a fake Square that follows Square's documented rules
// (see _shared/test_world.ts). It covers the retry rework (qcheck r1, B1a to B1f and B2) and the Square request (D1).
// Run: DENO_NO_PACKAGE_JSON=1 deno test --no-lock --node-modules-dir=none --allow-env <this file>
// deno-lint-ignore-file no-explicit-any
import { releaseServe, served } from "../_shared/serve_capture.ts"; // first
import "./test_env.ts"; // second: index.ts reads the environment when it loads
import "./index.ts";
import { assert, assertEquals, assertFalse } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { pinClock, SQUARE_HOST, World } from "../_shared/test_world.ts";

releaseServe();

const JOB = "44444444-4444-4444-8444-444444444444";
const JOB_B = "55555555-4444-4444-8444-444444444444";
const QUOTE = "33333333-3333-4333-8333-333333333333";

async function scenario(fn: (w: World, call: (jobId?: string, token?: string) => Promise<{ status: number; body: any }>, clock: ReturnType<typeof pinClock>) => Promise<void>, setup: (w: World) => void = () => {}) {
  const w = new World();
  w.served = served;
  w.addQuote({ id: QUOTE }); // total 625, deposit 156.25, balance 468.75
  w.jobs.push({ id: JOB, quote_id: QUOTE, status: "complete", preview_urls: [] }, { id: JOB_B, quote_id: QUOTE, status: "complete", preview_urls: [] });
  setup(w);
  const restore = w.install();
  const clock = pinClock();
  const saved = [console.error, console.log];
  console.error = () => {};
  console.log = () => {};
  const call = async (jobId = JOB, token = "admin-jwt") => {
    const res = await served.get("create-balance-invoice")!(
      new Request("http://x.test/fn", { method: "POST", body: JSON.stringify({ job_id: jobId }), headers: { Authorization: `Bearer ${token}`, apikey: "public-anon-key" } }),
    );
    return { status: res.status, body: await res.json() };
  };
  try {
    await fn(w, call, clock);
    for (const h of w.hosts) assert(["db.test", SQUARE_HOST].includes(h), h);
  } finally {
    [console.error, console.log] = saved;
    clock.restore();
    restore();
  }
}
const published = (w: World) => w.invoices.filter((i) => i.status !== "DRAFT");
/** What send-balance-due-email reads: the balance row of this job with its saved link. */
const rowForMail = (w: World, job: string) => w.payments.find((p) => p.job_id === job && p.payment_type === "balance" && p.square_invoice_url);
const stuckRow = (over: Record<string, unknown> = {}) => ({ id: "pay-x", quote_id: QUOTE, payment_type: "balance", status: "pending", amount: 468.75, customer_email: "customer@example.com", square_invoice_id: null, square_invoice_url: null, job_id: JOB, delivery_date: null, updated_at: "2026-12-30T10:00:00.000Z", ...over });

Deno.test("gate: no token, a pilot and the public key are refused", async () => {
  await scenario(async (w, call) => {
    assert([401, 403].includes((await call(JOB, "pilot-jwt")).status));
    assert([401, 403].includes((await call(JOB, "public-anon-key")).status));
    assertEquals([w.squareCalls.length, w.payments.length], [0, 0]);
  });
});

Deno.test("D1: the balance request is one Square accepts, for the quote's balance in cents; our mail carries the link and Square sends nothing", async () => {
  await scenario(async (w, call) => {
    const r = await call();
    assertEquals(r.status, 200, JSON.stringify(r.body));
    const inv = w.invoices[0];
    assert(inv.order_id && inv.primary_recipient.customer_id);
    assertEquals(inv.payment_requests[0].computed_amount_money.amount, 46875);
    assertEquals(w.payments[0].amount, 468.75);
    assertEquals(inv.delivery_method, "SHARE_MANUALLY");
    assertEquals(w.invoiceEmailsSent, 0);
    assertEquals(w.balanceMails.length, 1);
    assertEquals(w.balanceMails[0].auth, "Bearer service-role-key");
    assertEquals(w.balanceMails[0].body.payment_id, w.payments[0].id);
    assertEquals(rowForMail(w, JOB)?.square_invoice_url, inv.public_url);
    const t = JSON.stringify([inv.title, inv.description, w.orders[0].line_items]);
    assert(t.includes("Faith and Harmony LLC"));
    assertFalse(/[\u2013\u2014]/.test(t));
  });
});

Deno.test("a quote with no deposit: the balance is the whole total", async () => {
  await scenario(async (w, call) => {
    assertEquals((await call()).status, 200);
    assertEquals(w.invoices[0].payment_requests[0].computed_amount_money.amount, 62500);
  }, (w) => { w.quotes[0].deposit_amount = null; });
});

Deno.test("nothing due: total equal to the deposit is refused before any row or Square call", async () => {
  await scenario(async (w, call) => {
    assertEquals((await call()).status, 400);
    assertEquals([w.squareCalls.length, w.payments.length], [0, 0]);
  }, (w) => { w.quotes[0].deposit_amount = 625; });
});

const steps: Array<[string, (w: World) => void]> = [
  ["customer search", (w) => w.fault({ times: 1, match: (r) => r.path === "/v2/customers/search" })],
  ["order create", (w) => w.fault({ times: 1, match: (r) => r.path === "/v2/orders" })],
  ["invoice create", (w) => w.fault({ times: 1, match: (r) => r.path === "/v2/invoices" && r.method === "POST" })],
  ["save of the draft invoice id", (w) => w.fault({ times: 99, match: (r) => r.method === "PATCH" && r.path.endsWith("/payments") && r.body && "square_invoice_id" in r.body && !("square_invoice_url" in r.body) })],
  ["publish", (w) => w.fault({ times: 1, match: (r) => r.path.endsWith("/publish") })],
  ["save of the link (B1)", (w) => w.fault({ times: 99, match: (r) => r.method === "PATCH" && r.path.endsWith("/payments") && r.body && "square_invoice_url" in r.body })],
  ["connection dropping on publish", (w) => w.fault({ times: 1, throws: true, match: (r) => r.path.endsWith("/publish") })],
];
for (const [name, inject] of steps) {
  for (const remember of [true, false]) {
    Deno.test(`B1/B1d: retry after a failed ${name} (Square ${remember ? "remembers" : "has forgotten"} its keys): one invoice, one mail, the row is never deleted`, async () => {
      await scenario(async (w, call, clock) => {
        const first = await call();
        assert(first.status >= 400, `${name}: ${first.status}`);
        assertEquals(w.payments.length, 1, "the row is kept");
        assertEquals(w.balanceMails.length, 0, "no mail before the link is saved");
        assertEquals((await call()).body.code, "in_progress");
        w.faults.length = 0;
        clock.advance(3 * 60_000);
        const retry = await call();
        assertEquals(retry.status, 200, JSON.stringify(retry.body));
        assertEquals([w.payments.length, w.invoices.length, published(w).length, w.balanceMails.length], [1, 1, 1, 1]);
        assertEquals(rowForMail(w, JOB)?.square_invoice_id, w.invoices[0].id);
        assertEquals(w.invoices[0].payment_requests[0].computed_amount_money.amount, 46875);
      }, (w) => { w.rememberKeys = remember; inject(w); });
    });
  }
}

Deno.test("B1a: job A's link save failed; running job B on the same quote is refused and makes no second invoice", async () => {
  await scenario(async (w, call, clock) => {
    assertEquals((await call(JOB)).status, 500);
    w.faults.length = 0;
    clock.advance(3 * 60_000);
    const b = await call(JOB_B);
    assertEquals([b.status, b.body.code], [409, "conflict"]);
    assertEquals([w.invoices.length, w.payments.length, w.balanceMails.length], [1, 1, 0]);
    // job A can still finish its own
    assertEquals((await call(JOB)).status, 200);
    assertEquals([w.invoices.length, published(w).length, w.balanceMails.length], [1, 1, 1]);
  }, (w) => w.fault({ times: 99, match: (r) => r.method === "PATCH" && r.path.endsWith("/payments") && r.body && "square_invoice_url" in r.body }));
});

Deno.test("B1b/B2: two runs for the same job at the same moment: one invoice, one row, one mail, and a failing run deletes nothing", async () => {
  await scenario(async (w, call) => {
    const [a, b] = await Promise.all([call(), call()]);
    assertEquals([a.status, b.status].sort(), [200, 409]);
    assertEquals([w.payments.length, w.invoices.length, w.balanceMails.length], [1, 1, 1]);
  }, (w) => { w.yieldEachRequest = true; });
  await scenario(async (w, call) => {
    const rs = await Promise.all([call(), call(), call()]);
    assertEquals(rs.filter((r) => r.status === 200).length, 0);
    assertEquals(w.payments.length, 1, "the row the second run found is still there after the first run failed");
    assertEquals(w.balanceMails.length, 0);
  }, (w) => { w.yieldEachRequest = true; w.fault({ times: 99, match: (r) => r.path === "/v2/orders" }); });
});

Deno.test("B1b: Square refuses the order: the row stays, the team is told, no mail", async () => {
  await scenario(async (w, call) => {
    const r = await call();
    assertEquals(r.status, 502);
    assertEquals(w.payments.length, 1);
    assertEquals(w.notifications.filter((n) => n.type === "system").length, 1);
    assertFalse(JSON.stringify(r.body).includes("customer@example.com"));
  }, (w) => w.fault({ times: 99, match: (r) => r.path === "/v2/orders" }));
});

Deno.test("B1c: a row the delivery trigger made (no job, amount differs) is refused; the same amount is adopted for this job", async () => {
  const trig = (amount: number) => (w: World) => w.payments.push(stuckRow({ id: "pay-t", job_id: null, amount, delivery_date: "2026-12-30T00:00:00Z", due_date: "2027-01-14T00:00:00Z" }));
  await scenario(async (w, call) => {
    const r = await call();
    assertEquals([r.status, r.body.code], [409, "conflict"]);
    assertEquals([w.squareCalls.length, w.balanceMails.length], [0, 0]);
    assertEquals(w.payments[0].amount, 625, "the trigger's row is not changed");
  }, trig(625)); // no deposit counted: total - 0
  await scenario(async (w, call) => {
    assertEquals((await call()).status, 200);
    assertEquals([w.payments.length, w.payments[0].id, w.payments[0].job_id], [1, "pay-t", JOB]);
    assertEquals(rowForMail(w, JOB)?.id, "pay-t");
    assertEquals(w.balanceMails.length, 1);
  }, trig(468.75));
});

Deno.test("B1d: the rerun finds the invoice we saved instead of rebuilding the request, even after the customer or job type changed", async () => {
  await scenario(async (w, call, clock) => {
    assertEquals((await call()).status, 500);
    const before = w.squareCalls.filter((c) => c.method === "POST" && c.path === "/v2/invoices").length;
    w.faults.length = 0;
    w.quotes[0].quote_requests.email = "new-address@example.com";
    w.quotes[0].quote_requests.job_type = "Something else";
    clock.advance(40 * 24 * 3_600_000); // a late rerun: the old due date would be in the past
    const r = await call();
    assertEquals(r.status, 200, JSON.stringify(r.body));
    assertEquals(w.squareCalls.filter((c) => c.method === "POST" && c.path === "/v2/invoices").length, before, "no second create");
    assert(w.squareCalls.some((c) => c.method === "GET" && c.path.startsWith("/v2/invoices/")), "it asked Square for the saved invoice");
    assertEquals([w.invoices.length, w.balanceMails.length], [1, 1]);
  }, (w) => w.fault({ times: 99, match: (r) => r.method === "PATCH" && r.path.endsWith("/payments") && r.body && "square_invoice_url" in r.body }));
});

Deno.test("a stuck row with no invoice id and Square having forgotten its keys: the invoice already made is found by its number", async () => {
  await scenario(async (w, call, clock) => {
    assertEquals((await call()).status, 500); // draft made, id could not be saved
    assertEquals(w.invoices.length, 1);
    w.faults.length = 0;
    clock.advance(3 * 60_000);
    assertEquals((await call()).status, 200);
    assertEquals([w.invoices.length, w.orders.length, published(w).length], [1, 1, 1]);
  }, (w) => { w.rememberKeys = false; w.fault({ times: 99, match: (r) => r.method === "PATCH" && r.path.endsWith("/payments") && r.body && "square_invoice_id" in r.body && !("square_invoice_url" in r.body) }); });
});

Deno.test("B1e: the mail is refused: the answer is an error (not 'sent'), the team is told, the link is saved", async () => {
  await scenario(async (w, call) => {
    const r = await call();
    assertEquals([r.status, r.body.code], [502, "mail_failed"]);
    assertEquals(w.notifications.filter((n) => n.type === "system").length, 1);
    assert(rowForMail(w, JOB));
  }, (w) => w.fault({ times: 99, match: (r) => r.path.endsWith("/functions/v1/send-balance-due-email") }));
});

Deno.test("B1e: Square publishes with no link: an error, the team is told, no mail", async () => {
  await scenario(async (w, call) => {
    const r = await call();
    assertEquals([r.status, r.body.code], [500, "no_link"]);
    assertEquals([w.balanceMails.length, w.notifications.filter((n) => n.type === "system").length], [0, 1]);
  }, (w) => { w.omitPublicUrl = true; });
});

Deno.test("a repeat after success is a plain 409 and makes nothing", async () => {
  await scenario(async (w, call) => {
    assertEquals((await call()).status, 200);
    const again = await call();
    assertEquals([again.status, again.body.code], [409, "already_exists"]);
    assertEquals([w.invoices.length, w.balanceMails.length, w.notifications.length], [1, 1, 0]);
  });
});

Deno.test("only a complete job can be billed", async () => {
  await scenario(async (w, call) => {
    assertEquals((await call()).status, 400);
    assertEquals(w.squareCalls.length, 0);
  }, (w) => { w.jobs[0].status = "intake"; });
});

Deno.test("two runs that find the same stuck row after the hold both try to take it: one wins, one invoice, one mail", async () => {
  await scenario(async (w, call, clock) => {
    clock.advance(10 * 60_000);
    const rs = await Promise.all([call(), call(), call()]);
    assertEquals(rs.filter((r) => r.status === 200).length, 1);
    assertEquals([w.invoices.length, w.balanceMails.length, w.payments.length], [1, 1, 1]);
  }, (w) => { w.yieldEachRequest = true; w.payments.push(stuckRow({ updated_at: "2026-12-30T10:00:00.000Z" })); });
});

// ---- round 1 ----
const mailOk = (w: World) => w.balanceMails.length;

Deno.test("R1-7: the link is saved but the mail failed: running again sends the mail (once), makes no second invoice, and a third run does nothing", async () => {
  await scenario(async (w, call) => {
    assertEquals((await call()).body.code, "mail_failed");
    assertEquals([w.invoices.length, mailOk(w)], [1, 0]);
    w.faults.length = 0;
    const again = await call();
    assertEquals(again.status, 200, JSON.stringify(again.body));
    assertEquals([w.invoices.length, mailOk(w), w.payments.length], [1, 1, 1]);
    const third = await call();
    assertEquals([third.status, third.body.code], [409, "already_exists"]);
    assertEquals([w.invoices.length, mailOk(w)], [1, 1], "no mail twice");
  }, (w) => w.fault({ times: 1, match: (r) => r.path.endsWith("/functions/v1/send-balance-due-email") }));
});

Deno.test("R1-7: a refused mail frees the send for the retry at once (no five minute wait)", async () => {
  await scenario(async (w, call) => {
    await call();
    assertEquals(w.payments[0].invoice_mail_claimed_at, null);
    assertEquals(w.payments[0].invoice_mailed_at, null);
  }, (w) => w.fault({ times: 99, match: (r) => r.path.endsWith("/functions/v1/send-balance-due-email") }));
});

Deno.test("R1-14: a mail send claimed a moment ago by another run is not sent again (409 in_progress); a claim older than five minutes that never finished is taken over", async () => {
  await scenario(async (w, call, clock) => {
    const r = await call();
    assertEquals([r.status, r.body.code], [409, "in_progress"]);
    assertEquals(mailOk(w), 0);
    clock.advance(6 * 60_000);
    const later = await call();
    assertEquals(later.status, 200, JSON.stringify(later.body));
    assertEquals([mailOk(w), w.invoices.length], [1, 1]);
  }, (w) => {
    w.payments.push(stuckRow({ id: "pay-m", square_invoice_id: null, job_id: JOB, invoice_mail_claimed_at: "2026-12-30T14:59:00.000Z", invoice_mailed_at: null, updated_at: "2026-12-30T10:00:00.000Z" }));
  });
});

Deno.test("R1-14: a slow first run overtaken by a second: the mail goes out once", async () => {
  await scenario(async (w, call) => {
    const [a, b] = await Promise.all([call(), call()]);
    assertEquals(mailOk(w), 1);
    assertEquals(w.invoices.length, 1);
    assertEquals([a.status, b.status].filter((s) => s === 200).length, 1);
  }, (w) => { w.yieldEachRequest = true; });
});

Deno.test("R1-8: an early database error is a clear 500 with a code and the team is told (not a bare 'Internal error')", async () => {
  await scenario(async (w, call) => {
    const r = await call();
    assertEquals([r.status, r.body.code], [500, "record_failed"]);
    assertEquals(w.squareCalls.length, 0);
    assertEquals(w.notifications.filter((n) => n.type === "system").length, 1);
    assert(r.body.error !== "Internal error");
  }, (w) => w.fault({ times: 99, match: (r) => r.method === "GET" && r.path.endsWith("/payments") }));
});

Deno.test("R1-3: a draft found by number for another amount is not published and the team is told", async () => {
  await scenario(async (w, call) => {
    const r = await call();
    assertEquals([r.status, r.body.code], [409, "mismatch"]);
    assertEquals(w.invoices.filter((i) => i.status !== "DRAFT").length, 0);
    assertEquals(w.notifications.filter((n) => n.type === "system").length, 1);
    assertEquals(mailOk(w), 0);
  }, (w) => {
    w.payments.push(stuckRow({ id: "pay-r" }));
    w.customers.push({ id: "CUST-SEED", email_address: "customer@example.com" });
    w.invoices.push({ id: "inv:seed-1", version: 0, status: "DRAFT", location_id: "LOC", order_id: "o", primary_recipient: { customer_id: "CUST-SEED" }, payment_requests: [{ computed_amount_money: { amount: 5, currency: "USD" } }], delivery_method: "SHARE_MANUALLY", invoice_number: "SAI-BAL-" + JOB.toUpperCase(), accepted_payment_methods: { card: true } });
  });
});

Deno.test("R1-3: invoice numbers carry the whole job id, so two jobs with the same first 8 characters never share one", async () => {
  await scenario(async (w, call) => {
    assertEquals((await call()).status, 200);
    assertEquals(w.invoices[0].invoice_number, "SAI-BAL-" + JOB.toUpperCase());
    assert(w.invoices[0].invoice_number.length <= 191);
  });
});

Deno.test("R2-12: two runs that find the same dead mail claim both try to take it: one wins, the mail goes once", async () => {
  await scenario(async (w, call) => {
    const rs = await Promise.all([call(), call(), call()]);
    assertEquals(mailOk(w), 1);
    assertEquals(rs.filter((r) => r.status === 200).length, 1);
    assertEquals(w.invoices.length, 1);
  }, (w) => {
    w.payments.push(stuckRow({ id: "pay-d", square_invoice_id: null, job_id: JOB }));
    w.yieldEachRequest = true;
  });
});

Deno.test("R2-12: a dead mail claim (older than five minutes, never finished) on a complete invoice is retaken and the mail goes once; a fresh one is not", async () => {
  const seed = (claimed: string) => (w: World) => {
    w.customers.push({ id: "CUST-S", email_address: "customer@example.com" });
    w.invoices.push({ id: "inv:s", version: 1, status: "UNPAID", location_id: "LOC", order_id: "o", primary_recipient: { customer_id: "CUST-S" }, payment_requests: [{ computed_amount_money: { amount: 46875, currency: "USD" } }], delivery_method: "SHARE_MANUALLY", invoice_number: "SAI-BAL-" + JOB.toUpperCase(), public_url: "https://sq.test/s", accepted_payment_methods: { card: true } });
    w.payments.push(stuckRow({ id: "pay-e", square_invoice_id: "inv:s", square_invoice_url: "https://sq.test/s", job_id: JOB, invoice_mail_claimed_at: claimed, invoice_mailed_at: null, updated_at: "2026-12-30T10:00:00.000Z" }));
  };
  await scenario(async (w, call) => {
    const [a, b] = await Promise.all([call(), call()]);
    assertEquals([mailOk(w), [a.status, b.status].filter((s) => s === 200).length], [1, 1]);
  }, (w) => { seed("2026-12-30T14:40:00.000Z")(w); w.yieldEachRequest = true; });
  await scenario(async (w, call) => {
    const r = await call();
    assertEquals([r.status, r.body.code, mailOk(w)], [409, "in_progress", 0]);
  }, seed("2026-12-30T14:58:00.000Z"));
});
