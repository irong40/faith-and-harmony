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
  served.set("drone-delivery-email", () => { mails.delivery++; const j = w.jobs.find((x) => x.id === JOB); if (j) { j.status = "delivered"; j.delivery_sent_at = "2026-12-30T15:00:00Z"; } return Promise.resolve(Response.json({ success: true })); });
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

Deno.test("R2-1: a late notice after the job has moved on never moves it back and never mails delivery; reopened work (not delivered) is told to the team once, delivered or photos_delivered is not", async () => {
  for (const later of ["delivered", "photos_delivered", "processing", "qa", "revision", "cancelled"]) {
    await scenario(async (w, send, mails, clock) => {
      assertEquals((await send()).status, 200);
      w.jobs[0].status = later; // the job moved on (or was reopened) after the first notice
      clock.advance(10 * 60_000); // Square's repeat comes later; the first notice's claim is old
      assertEquals((await send()).status, 200);
      assertEquals([w.jobs[0].status, mails.delivery, mails.receipt], [later, 1, 1], later);
      assertEquals(waitingAlerts(w).length, ["delivered", "photos_delivered"].includes(later) ? 0 : 1, later);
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

// ---------------------------------------------------------------- round 3
const alerts = (w: World) => w.notifications.filter((n) => n.type === "system");
const NOT_READY = ["processing", "review_pending", "qa", "revision", "failed", "cancelled", "video_grading", "video_editing", "video_exporting"];

Deno.test("R3-1: a balance paid while the job is still being worked on (nine statuses): one team alert, no delivery, one receipt, and repeats do not alert again", async () => {
  for (const st of NOT_READY) {
    await scenario(async (w, send, mails) => {
      assertEquals((await send()).status, 200, st);
      for (let i = 0; i < 3; i++) assertEquals((await send()).status, 200, st);
      assertEquals([mails.delivery, w.jobs[0].status, alerts(w).length], [0, st, 1], st);
      const a = alerts(w)[0];
      assert(/paid and is waiting/.test(a.title) && a.body.includes(`"${st}"`) && a.body.includes(JOB) && /Send Delivery Email/.test(a.body), st + ": " + a.title + " / " + a.body);
      assertEquals(mails.receipt, 1, st);
    }, (w) => { w.payments.push(pay()); w.jobs[0].status = st; });
  }
});

Deno.test("R3-1: no waiting alert when the files already went out (delivered, photos_delivered) or when this notice delivers them", async () => {
  for (const st of ["delivered", "photos_delivered", "complete"]) {
    await scenario(async (w, send, mails) => {
      assertEquals((await send()).status, 200);
      assertEquals(alerts(w).length, 0, st);
      assertEquals(mails.receipt, 1, st);
    }, (w) => { w.payments.push(pay()); w.jobs[0].status = st; });
  }
});

Deno.test("R3-1: the team cannot be told that a paid customer is waiting: the answer is an error, and the repeat tells them once", async () => {
  await scenario(async (w, send) => {
    assertEquals((await send()).status, 500);
    assertEquals(alerts(w).length, 0);
    w.faults.length = 0;
    assertEquals((await send()).status, 200);
    assertEquals((await send()).status, 200);
    assertEquals(alerts(w).length, 1);
  }, (w) => { w.payments.push(pay()); w.jobs[0].status = "qa"; w.fault({ times: 99, match: (r) => r.method === "POST" && r.path.endsWith("/notifications") }); });
});

Deno.test("R3-1: four notices at the same moment for a job in processing: one alert", async () => {
  await scenario(async (w, send) => {
    await Promise.all([send(), send(), send(), send()]);
    assertEquals((await send()).status, 200);
    assertEquals(alerts(w).length, 1);
  }, (w) => { w.payments.push(pay()); w.jobs[0].status = "processing"; w.yieldEachRequest = true; });
});

Deno.test("R3-4: an alert that cannot be saved is answered with an error (unmatched paid invoice, and two rows on one invoice), so Square repeats", async () => {
  await scenario(async (w, send) => {
    assertEquals((await send(notice("inv:zzz"))).status, 500);
    assertEquals((await send()).status, 500);
    w.faults.length = 0;
    assertEquals((await send(notice("inv:zzz"))).status, 200);
    assertEquals((await send()).status, 200);
    assertEquals(alerts(w).length, 2);
  }, (w) => { w.payments.push(pay(), pay({ id: "pay-2", payment_type: "deposit" })); w.fault({ times: 99, match: (r) => r.method === "POST" && r.path.endsWith("/notifications") }); });
});

Deno.test("R3-4: a paid balance whose job is gone, or that has no job, or whose quote has two jobs: the team is told once with the cause, and the answer is 200 (twelve useless repeats help nobody)", async () => {
  const cases: [string, (w: World) => void, RegExp][] = [
    ["job deleted", (w) => { w.payments.push(pay()); w.jobs.length = 0; }, /no longer exists/],
    ["no job at all", (w) => { w.payments.push(pay({ job_id: null })); w.jobs.length = 0; }, /no job is linked/],
    ["two jobs on the quote", (w) => { w.payments.push(pay({ job_id: null })); w.jobs.push({ id: "job-2", quote_id: QUOTE, status: "complete" }); }, /2 jobs/],
  ];
  for (const [name, setup, re] of cases) {
    await scenario(async (w, send, mails) => {
      const r = await send();
      assertEquals(r.status, 200, name);
      assertEquals([alerts(w).length, mails.receipt, mails.delivery], [1, 0, 0], name);
      assert(re.test(alerts(w)[0].body), name + ": " + alerts(w)[0].body);
      assertEquals(w.payments[0].status, "paid", name);
    }, setup);
  }
});

Deno.test("R3-4: the 'Paid balance has no job' alert is the one the team sees, and is retried when it cannot be saved", async () => {
  await scenario(async (w, send) => {
    assertEquals((await send()).status, 500);
    w.faults.length = 0;
    assertEquals((await send()).status, 200);
    assertEquals(alerts(w).map((a) => a.title), ["Paid balance has no job"]);
  }, (w) => { w.payments.push(pay({ job_id: null })); w.jobs.length = 0; w.fault({ times: 99, match: (r) => r.method === "POST" && r.path.endsWith("/notifications") }); });
});

Deno.test("R3-8: the receipt is held by another run: the answer is an error (not 200), no second receipt, delivery is not blocked", async () => {
  await scenario(async (w, send, mails, clock) => {
    const r = await send();
    assertEquals(r.status, 500);
    assertEquals([mails.receipt, mails.delivery, w.jobs[0].status], [0, 1, "delivered"]);
    clock.advance(6 * 60_000); // the other run is taken to have died
    assertEquals((await send()).status, 200);
    assertEquals(mails.receipt, 1);
  }, (w) => w.payments.push(pay({ receipt_claimed_at: new Date("2026-12-30T15:00:00Z").toISOString() })));
});

Deno.test("R3-7: alert texts are true: a refused receipt does not say the files are on their way; a refused delivery names the likely cause; a timed-out delivery says it may have gone and does not invite a send by hand", async () => {
  await scenario(async (w, send, mails) => {
    served.set("send-payment-receipt-email", () => Promise.resolve(Response.json({ error: "x" }, { status: 502 })));
    served.set("drone-delivery-email", () => Promise.resolve(Response.json({ error: "No client email found for this job" }, { status: 400 })));
    assertEquals((await send()).status, 500);
    const t = alerts(w).map((a) => a.title + " | " + a.body).join("\n");
    assertEquals(alerts(w).length, 2);
    assert(!/on their way/.test(t), t);
    assert(/client with an email, and a files link/.test(t), t);
    assert(mails.receipt === 0);
  }, (w) => w.payments.push(pay()));
  await scenario(async (w, send, mails) => {
    served.set("drone-delivery-email", (req) => { mails.delivery++; return new Promise((_r, rej) => req.signal.addEventListener("abort", () => rej(req.signal.reason))); });
    assertEquals((await send()).status, 500);
    const a = alerts(w).find((x) => /delivery/i.test(x.title))!;
    assert(/may have/.test(a.title + a.body) && !/not sent/.test(a.title + a.body) && /Do not send it again by hand/.test(a.body) && !/send the delivery from the job page/.test(a.body), a.title + " | " + a.body);
  }, (w) => w.payments.push(pay()));
});

// ---------------------------------------------------------------- round 3, review 3
const waitingAlerts = (w: World) => alerts(w).filter((n) => /waiting/.test(n.title));

Deno.test("R3b-2: the first run dies after taking the claim and before saving the alert: the repeat is answered with an ERROR (never 200), and once the claim is old the alert is saved", async () => {
  await scenario(async (w, send, _m, clock) => {
    const r = await send();
    assertEquals([r.status, waitingAlerts(w).length], [500, 0], "claim held, alert not saved: not known to be told");
    assertEquals((await send()).status, 500);
    clock.advance(6 * 60_000);
    assertEquals((await send()).status, 200);
    assertEquals(waitingAlerts(w).length, 1);
    assertEquals((await send()).status, 200);
    assertEquals(waitingAlerts(w).length, 1, "and not again");
  }, (w) => { w.payments.push(pay({ delivery_claimed_at: "2026-12-30T15:00:00.000Z" })); w.jobs[0].status = "processing"; });
});

Deno.test("R3b-2: the first run saved the alert but its answer was lost: the repeat finds the saved alert and answers 200, without a second one", async () => {
  await scenario(async (w, send) => {
    const r = await send();
    assertEquals([r.status, waitingAlerts(w).length], [200, 1]);
  }, (w) => {
    w.payments.push(pay({ delivery_claimed_at: "2026-12-30T15:00:00.000Z" })); w.jobs[0].status = "processing";
    w.notifications.push({ type: "system", title: "Customer has paid and is waiting for the files", link: "/admin/drone-jobs?waiting=pay-1" });
  });
});

Deno.test("R3b-9: the receipt keeps failing on a job in work: the 'waiting' alert is sent once, not with every retry over the day", async () => {
  await scenario(async (w, send, _m, clock) => {
    served.set("send-payment-receipt-email", () => Promise.resolve(Response.json({ error: "x" }, { status: 502 })));
    for (let i = 0; i < 6; i++) { assertEquals((await send()).status, 500); clock.advance(7 * 60_000); }
    assertEquals(waitingAlerts(w).length, 1);
  }, (w) => { w.payments.push(pay()); w.jobs[0].status = "qa"; });
});

Deno.test("R3b-5: the waiting alert names the buttons as the screens show them, and what to do when the job has only a Drive link", async () => {
  await scenario(async (w, send) => {
    await send();
    const b = waitingAlerts(w)[0].body;
    for (const t of ['"Send Delivery"', '"Send Delivery Email"', "Delivery tab", '"Send to Client"', '"Send Email"', "Delivery Review", "Drive link is enough", "Sortie", "client to have an email"]) assert(b.includes(t), t);
  }, (w) => { w.payments.push(pay()); w.jobs[0].status = "processing"; });
});

Deno.test("R3b-2: the saved-alert check itself cannot be read: the answer is an error (not 200), and the repeat alerts once", async () => {
  await scenario(async (w, send) => {
    assertEquals((await send()).status, 500);
    assertEquals(waitingAlerts(w).length, 0);
    w.faults.length = 0;
    assertEquals((await send()).status, 200);
    assertEquals(waitingAlerts(w).length, 1);
  }, (w) => { w.payments.push(pay()); w.jobs[0].status = "processing"; w.fault({ times: 99, match: (r) => r.method === "GET" && r.path.endsWith("/notifications") }); });
});

Deno.test("R4-3: a job reopened after a delivery (a delivery is on record) and then paid: the team is told, not left with an answer of 200 and nothing said", async () => {
  await scenario(async (w, send, mails) => {
    const r = await send();
    assertEquals([r.status, mails.delivery, waitingAlerts(w).length], [200, 0, 1]);
  }, (w) => { w.payments.push(pay()); w.jobs[0].status = "revision"; w.jobs[0].delivery_sent_at = "2026-12-29T10:00:00Z"; });
});

Deno.test("R4-2: Resend answers that the receipt's key was used with other content (409): the receipt is NOT recorded as sent, the team is told once to check Resend, and the repeats do not alert again", async () => {
  await scenario(async (w, send, mails, clock) => {
    served.set("send-payment-receipt-email", () => { mails.receipt++; return Promise.resolve(Response.json({ error: "x", code: "resend_key_conflict" }, { status: 502 })); });
    assertEquals((await send()).status, 200);
    assertEquals(w.payments[0].receipt_sent_at, null, "never recorded as sent");
    assertEquals(alerts(w).filter((a) => /check Resend/.test(a.title)).length, 1);
    assert(!/sent by Resend|was sent/.test(alerts(w)[0].body));
    assertEquals((await send()).status, 500, "the receipt step is still held by the first run");
    clock.advance(6 * 60_000);
    assertEquals((await send()).status, 200);
    assertEquals(alerts(w).filter((a) => /check Resend/.test(a.title)).length, 1, "once, even when the receipt is tried again");
    assertEquals([mails.delivery, w.payments[0].receipt_sent_at], [1, null]);
  }, (w) => w.payments.push(pay()));
});

Deno.test("R4-2: that alert cannot be saved: the answer is an error, the claim is released, and the repeat says it", async () => {
  await scenario(async (w, send) => {
    served.set("send-payment-receipt-email", () => Promise.resolve(Response.json({ error: "x", code: "resend_key_conflict" }, { status: 502 })));
    assertEquals((await send()).status, 500);
    w.faults.length = 0;
    assertEquals((await send()).status, 200);
    assertEquals(alerts(w).filter((a) => /check Resend/.test(a.title)).length, 1);
    assertEquals(w.payments[0].receipt_sent_at, null);
  }, (w) => { w.payments.push(pay()); w.fault({ times: 99, match: (r) => r.method === "POST" && r.path.endsWith("/notifications") }); });
});

Deno.test("R4-7: the claim on the waiting alert cannot be taken: the answer is an error, never 200", async () => {
  await scenario(async (w, send) => {
    assertEquals((await send()).status, 500);
    assertEquals(waitingAlerts(w).length, 0);
    w.faults.length = 0;
    assertEquals((await send()).status, 200);
    assertEquals(waitingAlerts(w).length, 1);
  }, (w) => { w.payments.push(pay()); w.jobs[0].status = "qa"; w.fault({ times: 99, match: (r) => r.method === "PATCH" && r.path.endsWith("/payments") && r.body && "delivery_claimed_at" in r.body }); });
});

Deno.test("R4-7: another run saves the waiting alert between this run's first look and its claim: the second look finds it, so there is still one alert", async () => {
  await scenario(async (w, send) => {
    assertEquals((await send()).status, 200);
    assertEquals(waitingAlerts(w).length, 1);
  }, (w) => {
    w.payments.push(pay()); w.jobs[0].status = "qa"; let done = false;
    w.fault({ times: Infinity, match: (r) => { if (!done && r.method === "PATCH" && r.path.endsWith("/payments") && r.body && "delivery_claimed_at" in r.body) { done = true; w.notifications.push({ type: "system", title: "Customer has paid and is waiting for the files", link: "/admin/drone-jobs?waiting=pay-1" }); } return false; } });
  });
});
