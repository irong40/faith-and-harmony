// square-webhook: Square sends "invoice.payment_made" and resends the notice until it gets a 2xx. The rules:
// a notice we could not act on is answered with an error (so Square resends); the same notice handled twice is
// harmless (one receipt, one delivery mail); the signature check is as strict as before.
// Run: DENO_NO_PACKAGE_JSON=1 deno test --no-lock --node-modules-dir=none --allow-env <this file>
// deno-lint-ignore-file no-explicit-any
import { releaseServe, served } from "../_shared/serve_capture.ts"; // first
import "./test_env.ts"; // second
import "./index.ts";
import { assert, assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { pinClock, SQUARE_HOST, World } from "../_shared/test_world.ts";

releaseServe();
const QUOTE = "33333333-3333-4333-8333-333333333333";
const JOB = "44444444-4444-4444-8444-444444444444";
const URL_ = "https://hooks.test/square-webhook";
const KEY = "whsec-test-key";

async function sign(body: string, key = KEY, url = URL_) {
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(url + body));
  return btoa(String.fromCharCode(...new Uint8Array(sig)));
}
const notice = (invoiceId = "inv:1", type = "invoice.payment_made", number = "SAI-BAL-" + JOB.toUpperCase()) => JSON.stringify({ type, event_id: "ev-1", data: { id: invoiceId, object: { invoice: { invoice_number: number, payment_requests: [{ tenders: [{ payment_id: "PAY-1" }] }] } } } });
const pay = (over: Record<string, unknown> = {}) => ({ id: "pay-1", quote_id: QUOTE, payment_type: "balance", status: "pending", amount: 468.75, customer_email: "c@example.com", square_invoice_id: "inv:1", square_invoice_url: "https://sq.test/i", job_id: JOB, receipt_sent_at: null, ...over });

async function scenario(fn: (w: World, send: (body?: string, sig?: string | null) => Promise<{ status: number; body: any }>, mails: { receipt: number; delivery: number }, clock: ReturnType<typeof pinClock>) => Promise<void>, setup: (w: World) => void = () => {}, _unused = 0) {
  const w = new World();
  w.served = served;
  w.jobs.push({ id: JOB, quote_id: QUOTE, status: "complete" });
  const mails = { receipt: 0, delivery: 0 };
  served.set("send-payment-receipt-email", () => { mails.receipt++; return Promise.resolve(Response.json({ success: true })); });
  // like the real function: after a good send the job is "delivered"
  served.set("drone-delivery-email", () => { mails.delivery++; const j = w.jobs.find((x) => x.id === JOB); if (j) j.status = "delivered"; return Promise.resolve(Response.json({ success: true })); });
  setup(w);
  const restore = w.install();
  const clock = pinClock();
  const saved = [console.error, console.log, console.warn];
  console.error = () => {};
  console.log = () => {};
  console.warn = () => {};
  const send = async (body = notice(), sig: string | null | undefined = undefined) => {
    const s = sig === undefined ? await sign(body) : sig;
    const res = await served.get("square-webhook")!(new Request("http://x.test/fn", { method: "POST", body, headers: s ? { "X-Square-Hmacsha256-Signature": s } : {} }));
    return { status: res.status, body: await res.json() };
  };
  try {
    await fn(w, send, mails, clock);
    for (const h of w.hosts) assert(["db.test", SQUARE_HOST].includes(h), h);
  } finally {
    [console.error, console.log, console.warn] = saved;
    clock.restore();
    restore();
    served.delete("send-payment-receipt-email");
    served.delete("drone-delivery-email");
  }
}

Deno.test("signature: missing, wrong key and wrong body are refused (401) and change nothing", async () => {
  await scenario(async (w, send, mails) => {
    assertEquals((await send(notice(), null)).status, 401);
    assertEquals((await send(notice(), await sign(notice(), "other-key"))).status, 401);
    assertEquals((await send(notice(), await sign(notice("inv:2")))).status, 401);
    assertEquals([w.payments[0].status, mails.receipt], ["pending", 0]);
  }, (w) => w.payments.push(pay()));
});

Deno.test("a good notice marks the balance paid, the job paid, and sends one receipt and one delivery mail", async () => {
  await scenario(async (w, send, mails) => {
    const r = await send();
    assertEquals([r.status, r.body.processed], [200, true]);
    assertEquals([w.payments[0].status, w.payments[0].square_payment_id, w.jobs[0].status], ["paid", "PAY-1", "delivered"]);
    assertEquals([mails.receipt, mails.delivery], [1, 1]);
    assert(w.payments[0].receipt_sent_at);
  }, (w) => w.payments.push(pay()));
});

Deno.test("R1-2: the same notice twice is harmless: no second receipt, no second delivery mail, paid stays paid", async () => {
  await scenario(async (w, send, mails) => {
    assertEquals((await send()).status, 200);
    const paidAt = w.payments[0].paid_at;
    assertEquals((await send()).status, 200);
    assertEquals([mails.receipt, mails.delivery, w.payments[0].paid_at], [1, 1, paidAt]);
  }, (w) => w.payments.push(pay()));
});

Deno.test("R1-2: the database cannot be read: the answer is an error so Square sends the notice again, and nothing is marked", async () => {
  await scenario(async (w, send) => {
    const r = await send();
    assertEquals(r.status, 500);
    assertEquals(w.payments[0].status, "pending");
    w.faults.length = 0;
    assertEquals((await send()).status, 200, "the resend works");
    assertEquals(w.payments[0].status, "paid");
  }, (w) => { w.payments.push(pay()); w.fault({ times: 99, match: (r) => r.method === "GET" && r.path.endsWith("/payments") }); });
});

Deno.test("R1-2: the payment cannot be saved as paid: the answer is an error so Square sends the notice again", async () => {
  await scenario(async (w, send) => {
    assertEquals((await send()).status, 500);
    assertEquals(w.payments[0].status, "pending");
    w.faults.length = 0;
    assertEquals((await send()).status, 200);
    assertEquals(w.payments[0].status, "paid");
  }, (w) => { w.payments.push(pay()); w.fault({ times: 99, match: (r) => r.method === "PATCH" && r.path.endsWith("/payments") }); });
});

Deno.test("R2-1: the same notice four times in a row: one receipt, one delivery mail, the job never moves back", async () => {
  await scenario(async (w, send, mails) => {
    for (let i = 0; i < 4; i++) assertEquals((await send()).status, 200);
    assertEquals([mails.receipt, mails.delivery, w.jobs[0].status], [1, 1, "delivered"]);
  }, (w) => w.payments.push(pay()));
});

Deno.test("R2-1: four notices at the same moment: one receipt, one delivery mail, nothing lost (the losers are told to try again, not to give up)", async () => {
  await scenario(async (w, send, mails) => {
    const rs = await Promise.all([send(), send(), send(), send()]);
    assert(rs.every((r) => r.status === 200 || r.status === 500));
    assertEquals([mails.receipt, mails.delivery], [1, 1]);
    const again = await send();
    assertEquals(again.status, 200, "a later repeat finds everything done");
    assertEquals([mails.receipt, mails.delivery, w.jobs[0].status, w.payments[0].status], [1, 1, "delivered", "paid"]);
    assert(w.payments[0].receipt_sent_at);
  }, (w) => { w.payments.push(pay()); w.yieldEachRequest = true; });
});

Deno.test("R2-1: a late notice after the job has moved on (delivered, processing) never moves it back and never mails delivery", async () => {
  for (const later of ["delivered", "processing", "qa", "photos_delivered"]) {
    await scenario(async (w, send, mails) => {
      assertEquals((await send()).status, 200);
      w.jobs[0].status = later; // the job moved on after the first notice
      assertEquals((await send()).status, 200);
      assertEquals([w.jobs[0].status, mails.delivery, mails.receipt], [later, later === "delivered" ? 1 : 1, 1], later);
    }, (w) => w.payments.push(pay()));
  }
});

Deno.test("R2-1: a notice for a job already past 'paid' when the payment arrives (never moved by us) sends the receipt but no delivery mail and does not touch the job", async () => {
  await scenario(async (w, send, mails) => {
    assertEquals((await send()).status, 200);
    assertEquals([w.jobs[0].status, mails.delivery, mails.receipt], ["processing", 0, 1]);
  }, (w) => { w.payments.push(pay()); w.jobs[0].status = "processing"; });
});

Deno.test("R2-1: a slow first answer (the delivery function hangs past the time limit): Square repeats the notice, the repeat does not send a second delivery mail", async () => {
  await scenario(async (w, send, mails, clock) => {
    served.set("drone-delivery-email", (req) => { mails.delivery++; return new Promise((_res, rej) => req.signal.addEventListener("abort", () => rej(req.signal.reason))); });
    // the first answer is an error because the delivery call timed out; the mail may have gone
    const first = await send();
    assertEquals(first.status, 500);
    // Square repeats at once: the claim is held, so nothing is sent again
    const second = await send();
    assertEquals([second.status, mails.delivery], [500, 1]);
    // much later the claim is old enough to be taken as dead; the job is still 'paid', so it is tried again
    clock.advance(6 * 60_000);
    served.set("drone-delivery-email", () => { mails.delivery++; w.jobs[0].status = "delivered"; return Promise.resolve(Response.json({ success: true })); });
    assertEquals((await send()).status, 200);
    assertEquals([mails.delivery, mails.receipt, w.jobs[0].status], [2, 1, "delivered"]);
  }, (w) => w.payments.push(pay()), 8_500);
});

Deno.test("R2-2/3: the receipt is refused: the customer still gets the delivery, the receipt stays unsent, the team is alerted, and the repeat sends it once", async () => {
  await scenario(async (w, send, mails) => {
    served.set("send-payment-receipt-email", () => { mails.receipt++; return Promise.resolve(Response.json({ error: "Resend refused" }, { status: 502 })); });
    const first = await send();
    assertEquals(first.status, 500, "Square is told to try again");
    assertEquals([mails.delivery, w.jobs[0].status], [1, "delivered"], "delivery was not blocked");
    assertEquals(w.payments[0].receipt_sent_at, null, "a refused receipt is not recorded as sent");
    assertEquals(w.notifications.filter((n) => n.type === "system").length, 1);
    served.set("send-payment-receipt-email", () => { mails.receipt++; return Promise.resolve(Response.json({ success: true })); });
    assertEquals((await send()).status, 200);
    assertEquals((await send()).status, 200);
    assertEquals([mails.receipt, mails.delivery], [2, 1], "one refused try, one good send, then none; delivery once");
    assert(w.payments[0].receipt_sent_at);
  }, (w) => w.payments.push(pay()));
});

Deno.test("R2-2: the delivery mail is refused: the team is alerted, the answer is an error, the repeat tries it again and the receipt is not sent twice", async () => {
  await scenario(async (w, send, mails) => {
    served.set("drone-delivery-email", () => { mails.delivery++; return Promise.resolve(Response.json({ error: "x" }, { status: 502 })); });
    assertEquals((await send()).status, 500);
    assertEquals(w.notifications.filter((n) => n.type === "system").length, 1);
    assertEquals([w.jobs[0].status, mails.receipt], ["paid", 1]);
    served.set("drone-delivery-email", () => { mails.delivery++; w.jobs[0].status = "delivered"; return Promise.resolve(Response.json({ success: true })); });
    assertEquals((await send()).status, 200);
    assertEquals([mails.delivery, mails.receipt, w.jobs[0].status], [2, 1, "delivered"]);
  }, (w) => w.payments.push(pay()));
});

Deno.test("R2-1: the paid update that changes no row is not taken as success", async () => {
  await scenario(async (w, send) => {
    assertEquals((await send()).status, 500);
    assertEquals(w.payments[0].status, "pending");
  }, (w) => { w.payments.push(pay()); w.fault({ times: 99, reply: [], match: (r) => r.method === "PATCH" && r.path.endsWith("/payments") && r.body?.status === "paid" }); });
});

Deno.test("R2-7: a paid notice for one of our invoices that matches no row alerts the team; one for an ordinary Square invoice does not", async () => {
  await scenario(async (w, send) => {
    assertEquals((await send(notice("inv:zzz"))).status, 200);
    assertEquals(w.notifications.filter((n) => n.type === "system").length, 1);
    assertEquals((await send(notice("inv:yyy", "invoice.payment_made", "000123"))).status, 200);
    assertEquals(w.notifications.filter((n) => n.type === "system").length, 1, "an ordinary sale causes no alert");
    assertEquals((await send(notice("inv:xxx", "invoice.payment_made", "SAI-DEP-" + QUOTE.toUpperCase()))).status, 200);
    assertEquals(w.notifications.filter((n) => n.type === "system").length, 2);
  }, (w) => w.payments.push(pay()));
});

Deno.test("a deposit payment is marked paid and sends no job mail", async () => {
  await scenario(async (w, send, mails) => {
    assertEquals((await send()).status, 200);
    assertEquals([w.payments[0].status, mails.receipt, mails.delivery, w.jobs[0].status], ["paid", 0, 0, "complete"]);
  }, (w) => w.payments.push(pay({ payment_type: "deposit", job_id: null })));
});

Deno.test("a notice for an invoice we do not know, and a notice type we do not handle, are acknowledged (200) with no change", async () => {
  await scenario(async (w, send) => {
    assertEquals((await send(notice("inv:unknown"))).status, 200);
    assertEquals((await send(notice("inv:1", "invoice.updated"))).status, 200);
    assertEquals(w.payments[0].status, "pending");
  }, (w) => w.payments.push(pay()));
});

Deno.test("two payment rows carrying one Square invoice id: nothing is changed, the team is told, the answer is 200 (a resend cannot fix it)", async () => {
  await scenario(async (w, send) => {
    assertEquals((await send()).status, 200);
    assertEquals(w.payments.map((p) => p.status), ["pending", "pending"]);
    assertEquals(w.notifications.filter((n) => n.type === "system").length, 1);
  }, (w) => { w.payments.push(pay(), pay({ id: "pay-2", payment_type: "deposit" })); });
});
