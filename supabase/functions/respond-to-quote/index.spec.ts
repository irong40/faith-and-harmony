// respond-to-quote end to end with the real create-deposit-invoice behind it, on a fake database and fake Square.
// The rules: one accepted quote makes at most one deposit invoice; a failure is never silent; a customer is not
// left "accepted" when nobody can know the invoice is missing.
// Run: DENO_NO_PACKAGE_JSON=1 deno test --no-lock --node-modules-dir=none --allow-env <this file>
// deno-lint-ignore-file no-explicit-any
import { releaseServe, served } from "../_shared/serve_capture.ts"; // first
import "./test_env.ts"; // second
import "./index.ts";
import "../create-deposit-invoice/index.ts";
import { assert, assertEquals, assertFalse } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { pinClock, SQUARE_HOST, World } from "../_shared/test_world.ts";

releaseServe();
const QUOTE = "33333333-3333-4333-8333-333333333333";
const TOKEN = "tok-" + QUOTE + "-0123456789";

async function scenario(fn: (w: World, accept: (action?: string) => Promise<{ status: number; body: any }>, clock: ReturnType<typeof pinClock>) => Promise<void>, setup: (w: World) => void = () => {}) {
  const w = new World();
  w.served = served;
  w.addQuote({ id: QUOTE, status: "sent" });
  setup(w);
  const restore = w.install();
  const clock = pinClock();
  const saved = [console.error, console.log];
  console.error = () => {};
  console.log = () => {};
  const accept = async (action = "accept") => {
    const res = await served.get("respond-to-quote")!(new Request("http://x.test/fn", { method: "POST", body: JSON.stringify({ token: TOKEN, action }) }));
    return { status: res.status, body: await res.json() };
  };
  try {
    await fn(w, accept, clock);
    for (const h of w.hosts) assert(["db.test", SQUARE_HOST].includes(h), h);
  } finally {
    [console.error, console.log] = saved;
    clock.restore();
    restore();
  }
}
const published = (w: World) => w.invoices.filter((i) => i.status !== "DRAFT");
const alerts = (w: World) => w.notifications.filter((n) => n.type === "system");

Deno.test("accepting a quote makes the deposit invoice before the customer is answered", async () => {
  await scenario(async (w, accept) => {
    const r = await accept();
    assertEquals([r.status, r.body.new_status], [200, "accepted"]);
    assertEquals([published(w).length, w.invoiceEmailsSent, w.payments.length, w.jobs.length], [1, 1, 1, 1]);
    assertEquals(w.payments[0].amount, 156.25);
    assertEquals(alerts(w).length, 0, "nothing to report");
  });
});

Deno.test("D3: two accepts at the same moment: one wins, one invoice, one job, one email", async () => {
  await scenario(async (w, accept) => {
    const [a, b] = await Promise.all([accept(), accept()]);
    assertEquals([a.status, b.status].sort(), [200, 409]);
    assertEquals([w.invoices.length, published(w).length, w.payments.length, w.invoiceEmailsSent, w.jobs.length], [1, 1, 1, 1, 1]);
  }, (w) => { w.yieldEachRequest = true; });
});

Deno.test("D3: two accepts at the same moment even when the quote check is skipped by a slow database still make one invoice", async () => {
  // the unique index is the second line of defence: here the quote row is read by both before either writes
  await scenario(async (w, accept) => {
    const rs = await Promise.all([accept(), accept(), accept()]);
    assertEquals(rs.filter((r) => r.status === 200).length, 1);
    assertEquals([w.invoices.length, w.payments.length, w.invoiceEmailsSent], [1, 1, 1]);
  }, (w) => { w.yieldEachRequest = true; });
});

Deno.test("D2: Square refuses, the customer is answered 'accepted', and the team is told in the same request (not later, not never)", async () => {
  await scenario(async (w, accept) => {
    const r = await accept();
    assertEquals([r.status, r.body.new_status], [200, "accepted"]);
    assertEquals(alerts(w).length, 1, "the team is told before the reply");
    const n = alerts(w)[0];
    assertEquals(n.user_email, "info@faithandharmonyllc.com");
    assertEquals(n.send_email, true);
    assertFalse(/customer@example\.com|square-test-token|service-role-key/.test(JSON.stringify(n)), "no address or key in the alert");
    assert(n.body.includes("33333333"), "names the quote");
    assertEquals(w.payments.length, 1, "the record exists for the retry");
  }, (w) => w.fault({ times: 99, match: (r) => r.path === "/v2/orders" }));
});

Deno.test("D2: the deposit function does not answer at all: unknown, the team is told, the customer stays accepted", async () => {
  await scenario(async (w, accept) => {
    const r = await accept();
    assertEquals(r.status, 200);
    assertEquals(alerts(w).length, 1);
    assert(alerts(w)[0].body.includes("no answer"));
  }, (w) => w.fault({ times: 99, throws: true, match: (r) => r.path.includes("/functions/v1/create-deposit-invoice") }));
});

Deno.test("the invoice failed AND the team cannot be told: the customer is not left accepted, the quote goes back to sent", async () => {
  await scenario(async (w, accept, clock) => {
    const r = await accept();
    assertEquals(r.status, 503);
    assertFalse(/\u2014/.test(JSON.stringify(r.body)));
    assertEquals(w.quotes[0].status, "sent");
    assertEquals(w.quotes[0].accepted_at, null);
    assertEquals(w.notifications.length, 0);
    // and once the platform is back, the same link works
    w.faults.length = 0;
    clock.advance(3 * 60_000); // the held row from the failed try is free again
    const again = await accept();
    assertEquals(again.status, 200);
    assertEquals([w.invoices.length, w.payments.length], [1, 1]);
  }, (w) => {
    w.fault({ times: 1, match: (r) => r.path === "/v2/orders" });
    w.fault({ times: 99, match: (r) => r.method === "POST" && r.path.endsWith("/notifications") });
  });
});

Deno.test("retry after a failed invoice: the customer opens the link again, the hold passes, one invoice results", async () => {
  await scenario(async (w, accept, clock) => {
    assertEquals((await accept()).status, 200);
    assertEquals(published(w).length, 0);
    clock.advance(3 * 60_000);
    const again = await accept();
    assertEquals(again.status, 409, "the quote is already accepted; the page says so as before");
    assertEquals([w.invoices.length, published(w).length, w.invoiceEmailsSent, w.payments.length], [1, 1, 1, 1]);
    assertEquals((await accept()).status, 409);
    assertEquals([w.invoices.length, w.invoiceEmailsSent], [1, 1], "a third click makes nothing");
  }, (w) => w.fault({ times: 1, match: (r) => r.path === "/v2/orders" }));
});

Deno.test("an accepted quote asked again while an invoice is in progress adds no second invoice", async () => {
  await scenario(async (w, accept) => {
    await accept();
    const before = w.squareCalls.length;
    const r = await accept();
    assertEquals(r.status, 409);
    assertEquals(w.squareCalls.length, before, "the held row stops the retry before Square");
  }, (w) => w.fault({ times: 1, match: (r) => r.path === "/v2/orders" }));
});

Deno.test("decline never touches Square and never alerts; a declined quote cannot be accepted", async () => {
  await scenario(async (w, accept) => {
    assertEquals((await accept("decline")).status, 200);
    assertEquals((await accept("accept")).status, 409);
    assertEquals([w.squareCalls.length, w.payments.length, alerts(w).length, w.jobs.length], [0, 0, 0, 0]);
  });
});

Deno.test("a $0 deposit: accepted, no invoice, nobody alerted", async () => {
  await scenario(async (w, accept) => {
    assertEquals((await accept()).status, 200);
    assertEquals([w.squareCalls.length, w.payments.length, alerts(w).length], [0, 0, 0]);
  }, (w) => { w.quotes[0].deposit_amount = 0; });
});
