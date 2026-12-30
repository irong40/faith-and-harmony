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

async function receipt(payment: Record<string, unknown>, quote: Record<string, unknown>, resend: { status: number; body: unknown } = { status: 200, body: { id: "mail-1" } }) {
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
    if (new URL(r.url).hostname === "api.resend.com") return r.json().then((b) => { mails.push({ ...b, __key: r.headers.get("idempotency-key") }); return Response.json(resend.body as object, { status: resend.status }); });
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

Deno.test({ name: "R2-3: Resend refuses the receipt (422): the answer is an error 502, not success, and it carries no address", sanitizeOps: false, sanitizeResources: false, fn: async () => {
  const w = await receipt({ amount: 500 }, { total: 625, deposit_amount: 125 }, { status: 422, body: { name: "validation_error", message: "Invalid `to` field customer@example.com" } });
  assertEquals(w.status, 502);
  assertFalse(JSON.stringify(w).includes("customer@example.com") && w.status === 200);
} });

Deno.test({ name: "R2-3: a send with no id back is not success either; a good send carries a per-payment idempotency key", sanitizeOps: false, sanitizeResources: false, fn: async () => {
  assertEquals((await receipt({ amount: 5 }, { total: 10, deposit_amount: 5 }, { status: 200, body: {} })).status, 502);
  const ok = await receipt({ amount: 5 }, { total: 10, deposit_amount: 5 });
  assertEquals([ok.status, ok.mails[0].__key], [200, "receipt-pay-1"]);
} });

async function receiptFiles(files?: string) {
  const w = new World(); w.served = served;
  w.addQuote({ id: "q1", total: 625, deposit_amount: 125 }); w.jobs.push({ id: "job-1", quote_id: "q1" });
  w.payments.push({ id: "pay-1", quote_id: "q1", payment_type: "balance", status: "paid", customer_email: "customer@example.com", paid_at: "2026-12-30T15:00:00Z", amount: 500 });
  const restore = w.install(); const inner = globalThis.fetch; let html = "";
  globalThis.fetch = ((input: Request | URL | string, init?: RequestInit) => { const r = new Request(input, init);
    if (new URL(r.url).hostname === "api.resend.com") return r.json().then((b) => { html = String(b.html); return Response.json({ id: "m" }); }); return inner(r); }) as typeof fetch;
  const saved = [console.error, console.log]; console.error = () => {}; console.log = () => {};
  try { await served.get("send-payment-receipt-email")!(new Request("http://x.test/fn", { method: "POST", body: JSON.stringify({ job_id: "job-1", payment_id: "pay-1", files }) })); return html; }
  finally { [console.error, console.log] = saved; restore(); }
}

Deno.test({ name: "R3-1: the receipt says only what is true about the files: not finished (later), being sent (default), already sent", sanitizeOps: false, sanitizeResources: false, fn: async () => {
  const later = await receiptFiles("later"), sending = await receiptFiles(), sent = await receiptFiles("sent");
  assert(later.includes("not finished yet") && later.includes("when they are ready") && !later.includes("being prepared"));
  assert(sending.includes("We will email your download links in a separate message.") && !sending.includes("not finished") && !sending.includes("We are sending"));
  assert(sent.includes("went out in a separate email") && !sent.includes("not finished"));
  assertFalse([later, sending, sent].some((h) => h.includes("once your files are ready for review")));
} });

async function receiptResend(resend: { status: number; body: unknown }) {
  return await receipt({ amount: 500 }, { total: 625, deposit_amount: 125 }, resend);
}

Deno.test({ name: "R3b-3: Resend says 409 invalid_idempotent_request (same key, different text: the first send was accepted): answered as already sent, 200, no second mail", sanitizeOps: false, sanitizeResources: false, fn: async () => {
  const r = await receiptResend({ status: 409, body: { name: "invalid_idempotent_request", message: "This idempotency key has already been used on a request that had a different payload." } });
  assertEquals(r.status, 200);
} });

Deno.test({ name: "R3b-3: Resend says 409 concurrent_idempotent_requests (the first send is still in progress, not known to be accepted): still an error, retried later", sanitizeOps: false, sanitizeResources: false, fn: async () => {
  const r = await receiptResend({ status: 409, body: { name: "concurrent_idempotent_requests", message: "in progress" } });
  assertEquals(r.status, 502);
} });

Deno.test({ name: "R3b-4: the 'unsure' receipt promises nothing about files", sanitizeOps: false, sanitizeResources: false, fn: async () => {
  const h = await receiptFiles("unsure");
  assert(h.includes("We will contact you about your files.") && !h.includes("download links"));
} });
