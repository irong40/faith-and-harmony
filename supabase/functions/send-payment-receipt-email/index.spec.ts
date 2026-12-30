// The receipt shows the amounts in dollars. payments.amount, quotes.total and quotes.deposit_amount are numeric(10,2)
// dollars (read from the live schema 2026-12-29), so a $500.00 payment must read $500.00, not $5.00.
// Resend is faked at the network edge: any host other than the fake database and Resend throws.
// Run: DENO_NO_PACKAGE_JSON=1 deno test --no-lock --node-modules-dir=none --allow-env <this file>
// deno-lint-ignore-file no-explicit-any
import { releaseServe, served } from "../_shared/serve_capture.ts"; // first
import "./test_env.ts"; // second
import "./index.ts";
import { assert, assertEquals, assertFalse } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { World } from "../_shared/test_world.ts";

releaseServe();

async function receipt(payment: Record<string, unknown>, quote: Record<string, unknown>) {
  const w = new World();
  w.served = served;
  w.addQuote({ id: "q1", ...quote });
  w.jobs.push({ id: "job-1", quote_id: "q1" });
  w.payments.push({ id: "pay-1", quote_id: "q1", payment_type: "balance", status: "paid", customer_email: "customer@example.com", paid_at: "2026-12-30T15:00:00Z", ...payment });
  const restore = w.install();
  const inner = globalThis.fetch;
  const mails: any[] = [];
  globalThis.fetch = ((input: Request | URL | string, init?: RequestInit) => {
    const r = new Request(input, init);
    if (new URL(r.url).hostname === "api.resend.com") return r.json().then((b) => { mails.push(b); return Response.json({ id: "mail-1" }); });
    return inner(r);
  }) as typeof fetch;
  const saved = [console.error, console.log];
  console.error = () => {};
  console.log = () => {};
  try {
    const res = await served.get("send-payment-receipt-email")!(new Request("http://x.test/fn", { method: "POST", body: JSON.stringify({ job_id: "job-1", payment_id: "pay-1" }) }));
    return { status: res.status, html: String(mails[0]?.html ?? ""), mails };
  } finally {
    [console.error, console.log] = saved;
    restore();
  }
}

Deno.test({ name: "a $500.00 balance reads $500.00 everywhere on the receipt, and the total and deposit lines are in dollars too", sanitizeOps: false, sanitizeResources: false, fn: async () => {
  const r = await receipt({ amount: 500 }, { total: 625, deposit_amount: 125 });
  assertEquals(r.status, 200);
  assertEquals(r.mails.length, 1);
  assertEquals(r.html.match(/\$500\.00/g)?.length, 2, "Amount Paid and Balance Paid");
  assert(r.html.includes("$625.00"), "total");
  assert(r.html.includes("$125.00"), "deposit");
  assertFalse(/\$5\.00|\$6\.25|\$1\.25/.test(r.html), "no hundredth amounts");
} });

Deno.test({ name: "cents and odd values: $468.75 stays $468.75; an amount that arrives as text from the database is read as dollars", sanitizeOps: false, sanitizeResources: false, fn: async () => {
  const r = await receipt({ amount: "468.75" }, { total: "625.00", deposit_amount: "156.25" });
  assert(r.html.includes("$468.75") && r.html.includes("$625.00") && r.html.includes("$156.25"));
} });
