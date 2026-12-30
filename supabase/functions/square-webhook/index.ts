import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { alertTeam } from "../_shared/team_alert.ts";
import { claimMarker, finishMarker, releaseMarker } from "../_shared/claim.ts";

// A job moves to "paid" only from a status before it. A later notice never moves a job backwards.
const BEFORE_PAID = ["intake", "scheduled", "captured", "uploaded", "ingested", "complete"];
// Statuses where the files already went out. Any other status that is not "paid" means the work is not ready.
const DELIVERED = ["delivered", "photos_delivered"];
// Square repeats a notice that is not answered in 10 seconds, so each mail call gets less than that.
const MAIL_CALL_MS = Number(Deno.env.get("WEBHOOK_MAIL_TIMEOUT_MS") ?? "8000");
// Invoice numbers of the invoices this system makes; any other invoice in the Square account is an ordinary sale.
const OUR_INVOICE_PREFIXES = ["SAI-DEP-", "SAI-BAL-"];

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const SQUARE_WEBHOOK_SIGNATURE_KEY = Deno.env.get("SQUARE_WEBHOOK_SIGNATURE_KEY")!;

// Webhook URL must match exactly what you registered in Square Dashboard
// Square signs: URL + raw body
const WEBHOOK_URL = Deno.env.get("SQUARE_WEBHOOK_URL") ??
  `${SUPABASE_URL}/functions/v1/square-webhook`;

// Validate Square HMAC-SHA256 webhook signature
// Square computes: HMAC-SHA256(key, webhookUrl + rawBody) then base64-encodes
async function validateSquareSignature(
  signatureHeader: string | null,
  rawBody: string
): Promise<boolean> {
  if (!signatureHeader || !SQUARE_WEBHOOK_SIGNATURE_KEY) {
    return false;
  }

  try {
    const encoder = new TextEncoder();
    const keyData = encoder.encode(SQUARE_WEBHOOK_SIGNATURE_KEY);
    const messageData = encoder.encode(WEBHOOK_URL + rawBody);

    const cryptoKey = await crypto.subtle.importKey(
      "raw",
      keyData,
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"]
    );

    const signatureBuffer = await crypto.subtle.sign("HMAC", cryptoKey, messageData);
    const computedSignature = btoa(
      String.fromCharCode(...new Uint8Array(signatureBuffer))
    );

    // Timing-safe comparison
    if (computedSignature.length !== signatureHeader.length) {
      return false;
    }

    let mismatch = 0;
    for (let i = 0; i < computedSignature.length; i++) {
      mismatch |= computedSignature.charCodeAt(i) ^ signatureHeader.charCodeAt(i);
    }
    return mismatch === 0;
  } catch (err) {
    console.error("Signature validation error:", err);
    return false;
  }
}

Deno.serve(async (req) => {
  // Only accept POST
  if (req.method !== "POST") {
    return new Response(
      JSON.stringify({ error: "Method not allowed" }),
      { status: 405, headers: { "Content-Type": "application/json" } }
    );
  }

  // Read raw body FIRST (needed for HMAC before JSON.parse)
  const rawBody = await req.text();
  const signatureHeader = req.headers.get("X-Square-Hmacsha256-Signature");

  // Validate HMAC signature
  const isValid = await validateSquareSignature(signatureHeader, rawBody);
  if (!isValid) {
    console.warn("Square webhook: invalid signature");
    return new Response(
      JSON.stringify({ error: "Invalid signature" }),
      { status: 401, headers: { "Content-Type": "application/json" } }
    );
  }

  let event: Record<string, unknown>;
  try {
    event = JSON.parse(rawBody);
  } catch {
    return new Response(
      JSON.stringify({ error: "Invalid JSON body" }),
      { status: 400, headers: { "Content-Type": "application/json" } }
    );
  }

  const eventType = event.type as string;
  const eventId = event.event_id as string;

  console.log(`Square webhook received: type=${eventType}, event_id=${eventId}`);

  // Only process invoice.payment_made -- acknowledge all others
  if (eventType !== "invoice.payment_made") {
    return new Response(
      JSON.stringify({ received: true, processed: false, reason: "event type not handled" }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  }

  // Extract Square invoice ID from event
  const data = event.data as Record<string, unknown>;
  const squareInvoiceId = data?.id as string | undefined;

  if (!squareInvoiceId) {
    console.error("invoice.payment_made event missing data.id");
    return new Response(
      JSON.stringify({ error: "Missing invoice ID in event data" }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  }

  // Extract payment ID from the event (may be nested)
  let squarePaymentId: string | null = null;
  try {
    const invoiceObj = (data?.object as Record<string, unknown>)?.invoice as Record<string, unknown>;
    const paymentRequests = invoiceObj?.payment_requests as Array<Record<string, unknown>>;
    if (paymentRequests?.[0]?.tenders) {
      const tenders = paymentRequests[0].tenders as Array<Record<string, unknown>>;
      squarePaymentId = (tenders[0]?.payment_id as string) ?? null;
    }
  } catch {
    // squarePaymentId stays null -- not critical
  }

  let invoiceNumber = "";
  try {
    const inv = (data?.object as Record<string, unknown>)?.invoice as Record<string, unknown>;
    invoiceNumber = typeof inv?.invoice_number === "string" ? inv.invoice_number : "";
  } catch {
    // unreadable: treated as possibly ours below
  }

  const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false, autoRefreshToken: false } });
  // Square resends a notice until it gets a 2xx. Anything we could not read or save is answered with an error so
  // that it does; everything below can run twice on the same notice without harm.
  const fail = (what: string, detail?: unknown) => {
    console.error(`Square webhook: ${what}`, detail ?? "");
    return new Response(JSON.stringify({ error: what }), { status: 500, headers: { "Content-Type": "application/json" } });
  };

  // Find the matching payment row by Square invoice ID
  const { data: found, error: fetchError } = await supabase
    .from("payments")
    .select("id, quote_id, job_id, status, payment_type, customer_email")
    .eq("square_invoice_id", squareInvoiceId);

  if (fetchError) return fail("DB lookup failed", fetchError);

  const rows = found ?? [];
  if (rows.length === 0) {
    console.warn(`No payment found for square_invoice_id=${squareInvoiceId}`);
    // An invoice of ours that was paid and matches no row is money we cannot place: tell the team. Any other invoice
    // in this Square account (a sale made in Square by hand) is not ours and is acknowledged quietly.
    const ours = invoiceNumber === "" || OUR_INVOICE_PREFIXES.some((p) => invoiceNumber.startsWith(p));
    if (ours) {
      // If the team cannot be told, answer an error: Square repeats the notice and the alert is tried again.
      const told = await alertTeam(supabase, {
        title: "A paid Square invoice matches no payment record",
        body: `Square reports invoice ${squareInvoiceId}${invoiceNumber ? ` (number ${invoiceNumber})` : ""} paid, but no payment record carries that invoice id. Find the payment in Square and the quote or job it belongs to, and record it by hand.`,
        link: "/admin/drone-jobs",
      });
      if (!told) return fail("Team alert not saved (no matching payment)");
    }
    return new Response(
      JSON.stringify({ received: true, processed: false, reason: "no matching payment" }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  }
  if (rows.length > 1) {
    // A resend cannot fix this; a person has to. Say so and stop the resends.
    const told = await alertTeam(supabase, {
      title: "Square payment matches more than one payment record",
      body: `Square invoice ${squareInvoiceId} is saved on ${rows.length} payment records (${rows.map((r: { id: string }) => r.id).join(", ")}). The payment was not recorded. Check Payments and Square.`,
      link: "/admin/drone-jobs",
    });
    if (!told) return fail("Team alert not saved (more than one matching payment)");
    return new Response(
      JSON.stringify({ received: true, processed: false, reason: "more than one matching payment" }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  }
  const payment = rows[0];

  // Mark payment as paid. Only the notice that changes the row does the marking; a repeat, or a notice that loses the
  // race, finds it paid and goes on to finish whatever is still undone (every step below can run twice safely).
  if (payment.status !== "paid") {
    const { data: marked, error: updateError } = await supabase
      .from("payments")
      .update({ status: "paid", paid_at: new Date().toISOString(), square_payment_id: squarePaymentId })
      .eq("id", payment.id)
      .neq("status", "paid")
      .select("id");
    if (updateError) return fail("Failed to record payment", updateError);
    if (!marked || marked.length !== 1) {
      // Nothing changed: either another notice just marked it, or the row is gone. Look again; only "paid" is fine.
      const { data: again, error: againError } = await supabase.from("payments").select("id, status").eq("id", payment.id).maybeSingle();
      if (againError || !again || again.status !== "paid") return fail("Failed to record payment", againError);
    } else {
      console.log(`Payment ${payment.id} (${payment.payment_type}) marked paid. quote=${payment.quote_id}`);
    }
  } else {
    console.log(`Payment ${payment.id} already marked paid`);
  }

  if (payment.payment_type !== "balance") return done(payment);

  // Balance payment lifecycle: job to paid, receipt, delivery. Find the drone_job: the row's job, else by quote.
  // A person has to fix a missing job or two jobs on one quote, and a repeat cannot: tell the team and stop the repeats.
  const stuck = async (title: string, body: string) => {
    console.warn(`Square webhook: ${title}`);
    if (!(await alertTeam(supabase, { title, body, link: "/admin/drone-jobs" }))) return fail(`Team alert not saved (${title})`);
    return done(payment);
  };
  let jobId: string | null = payment.job_id ?? null;
  if (!jobId && payment.quote_id) {
    const { data: jobRows, error: jobLookupError } = await supabase.from("drone_jobs").select("id").eq("quote_id", payment.quote_id);
    if (jobLookupError) return fail("Job lookup failed", jobLookupError);
    if ((jobRows ?? []).length > 1) {
      return stuck("Paid balance: more than one job on the quote", `Payment ${payment.id} was paid, but its quote has ${(jobRows ?? []).length} jobs (${(jobRows ?? []).map((j: { id: string }) => j.id).join(", ")}), so no receipt or delivery went out. Decide which job it belongs to and send both by hand.`);
    }
    jobId = jobRows?.[0]?.id ?? null;
  }
  if (!jobId) {
    return stuck("Paid balance has no job", `Payment ${payment.id} was paid but no job is linked to it, so no receipt or delivery went out. Find the job and send both by hand.`);
  }

  // The job moves to paid only from an earlier status. "delivered" (or anything later) never goes back.
  const { error: moveError } = await supabase.from("drone_jobs").update({ status: "paid" }).eq("id", jobId).in("status", BEFORE_PAID).select("id");
  if (moveError) return fail(`Failed to move job ${jobId} to paid`, moveError);
  const { data: job, error: jobError } = await supabase.from("drone_jobs").select("id, status").eq("id", jobId).maybeSingle();
  if (jobError) return fail("Job lookup failed", jobError);
  if (!job) {
    return stuck("Paid balance: its job is gone", `Payment ${payment.id} was paid, but the job it names (${jobId}) no longer exists, so no receipt or delivery went out. Find the customer's job and send both by hand.`);
  }
  // The receipt and the delivery are independent: neither waits for, or is blocked by, the other. Each is claimed
  // first, so two notices at the same moment send one of each, and each ends by being recorded or released.
  const [receipt, delivery] = await Promise.all([
    step(supabase, payment.id, { claimCol: "receipt_claimed_at", doneCol: "receipt_sent_at" }, "send-payment-receipt-email", { job_id: jobId, payment_id: payment.id }, "Receipt mail not sent", `Payment ${payment.id} (job ${jobId}) was paid, but the receipt mail was not sent. It is tried again when Square repeats the notice; if it keeps failing, check the customer's address.`, `The receipt mail for payment ${payment.id} (job ${jobId}) got no answer in time and may have gone out. Do not send it again by hand; check the customer's inbox first.`),
    job.status === "paid"
      ? step(supabase, payment.id, { claimCol: "delivery_claimed_at" }, "drone-delivery-email", { job_id: jobId }, "Delivery mail not sent", `Job ${jobId} was paid but its delivery mail was refused. Check that the job has a client with an email, and a files link. It is tried again when Square repeats the notice, so fix that first.`, `The delivery mail for job ${jobId} got no answer in time and may have gone out. Do not send it again by hand: if the job now shows Delivered, the customer has the files. The notice is repeated and the delivery is tried again only if the job is still Paid.`)
      : DELIVERED.includes(job.status) ? Promise.resolve("skipped" as const) : waiting(supabase, payment.id, jobId, job.status),
  ]);
  // A failed or unfinished step is answered with an error so Square repeats the notice; a repeat does only what is
  // still undone. Square stops after 12 tries in all (the first and 11 repeats) over 24 hours; the alerts say what to do by hand.
  if (receipt === "failed" || receipt === "busy" || delivery === "failed" || delivery === "busy") {
    return fail(`Not finished: receipt ${receipt}, delivery ${delivery}`);
  }
  return done(payment);
});

function done(payment: { id: string; payment_type: string }): Response {
  return new Response(
    JSON.stringify({ received: true, processed: true, payment_id: payment.id, payment_type: payment.payment_type, new_status: "paid" }),
    { status: 200, headers: { "Content-Type": "application/json" } }
  );
}

/** Claim one mail step, call its function with a short timeout, then record it or release it. */
// deno-lint-ignore no-explicit-any
async function step(db: any, paymentId: string, cols: { claimCol: string; doneCol?: string }, slug: string, body: unknown, title: string, text: string, timeoutText: string): Promise<"done" | "sent" | "busy" | "failed"> {
  let claim: "claimed" | "done" | "busy";
  try {
    claim = await claimMarker(db, paymentId, cols);
  } catch (e) {
    console.error(`Square webhook: ${slug} claim failed`, e instanceof Error ? e.message : "");
    return "failed";
  }
  if (claim === "done") return "done";
  if (claim === "busy") return "busy";
  let ok = false;
  let definite = false; // a refusal answered by the function, as against no answer at all
  let keyConflict = false; // Resend said the receipt's key was used with other text: never taken as sent
  try {
    const res = await fetch(`${SUPABASE_URL}/functions/v1/${slug}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(MAIL_CALL_MS),
    });
    ok = res.ok;
    definite = !res.ok;
    if (!res.ok) {
      console.error(`${slug} answered ${res.status}`);
      keyConflict = (await res.json().catch(() => null))?.code === "resend_key_conflict";
    }
  } catch (e) {
    console.error(`${slug} call failed`, e instanceof Error ? e.name : "");
  }
  if (ok) {
    if (cols.doneCol && !(await finishMarker(db, paymentId, cols.doneCol))) {
      // Sent but not recorded: the claim stays, so nothing sends it again for five minutes. Say so.
      await alertTeam(db, { title: `${title.replace(" not sent", "")} sent, not recorded`, body: `${text.split(" was ")[0]}: the mail went out but could not be recorded as sent. Do not send it again by hand.`, link: "/admin/drone-jobs" });
    }
    return "sent";
  }
  // A refusal frees the step for the next notice. No answer at all (a timeout) keeps the claim: the mail may have
  // gone, so nothing repeats it until the claim is old enough to be taken as dead.
  if (keyConflict) {
    // Not sent, not recorded as sent. Repeats would meet the same answer, so say it once and stop them. If the alert
    // cannot be saved the answer stays an error and the repeat says it.
    const link = `/admin/drone-jobs?receipt=${paymentId}`;
    const { data: seen } = await db.from("notifications").select("id").eq("link", link).limit(1);
    const told = (seen ?? []).length > 0 || await alertTeam(db, { title: "Receipt not sent: check Resend", body: `Resend answered that the receipt for payment ${paymentId} uses a key it has seen before with other content. The receipt is NOT recorded as sent and the customer may not have it. Check the Resend log for it; send it by hand if it is missing.`, link });
    if (!told) await releaseMarker(db, paymentId, cols.claimCol);
    return told ? "done" : "failed";
  }
  if (definite) await releaseMarker(db, paymentId, cols.claimCol);
  await alertTeam(db, definite ? { title, body: text, link: "/admin/drone-jobs" } : { title: title.replace(" not sent", " may have been sent"), body: timeoutText, link: "/admin/drone-jobs" });
  return "failed";
}

/** The customer has paid but the job is not at a stage where the files can go out. Tell the team once per payment.
 *  The alert's own row is the record that it was saved (its link carries the payment id), so a repeat of the notice,
 *  or a retry of a failing receipt, never alerts again, and a notice that finds the step held by another run answers
 *  an error until the alert is known to be saved. A lost alert is worse than a rare second one. */
// deno-lint-ignore no-explicit-any
async function waiting(db: any, paymentId: string, jobId: string, status: string): Promise<"done" | "sent" | "busy" | "failed"> {
  const link = `/admin/drone-jobs?waiting=${paymentId}`;
  const saved = async (): Promise<boolean | null> => {
    const { data, error } = await db.from("notifications").select("id").eq("link", link).limit(1);
    return error ? null : (data ?? []).length > 0;
  };
  const before = await saved();
  if (before === null) return "failed";
  if (before) return "done";
  let claim: "claimed" | "done" | "busy";
  try {
    claim = await claimMarker(db, paymentId, { claimCol: "delivery_claimed_at" });
  } catch (e) {
    console.error("Square webhook: waiting claim failed", e instanceof Error ? e.message : "");
    return "failed";
  }
  // Held by another run that has not saved the alert yet (or died before it did): not known to be saved, so an error.
  if (claim !== "claimed") return "failed";
  const again = await saved();
  if (again) return "done";
  const told = await alertTeam(db, {
    title: "Customer has paid and is waiting for the files",
    body: `Payment ${paymentId} for job ${jobId} was paid, but the job is in status "${status}", so the files were not sent. When the work is ready, press "Send Delivery" in the "Send Delivery Email" card on the job's Delivery tab (it reads "Resend Delivery" if a delivery went out before), or "Send to Client" and then "Send Email" on the Delivery Review page. The job page's button needs uploaded files; on Delivery Review a Drive link is enough, so use "Send to Client" there for Sortie jobs. Either needs the client to have an email.`,
    link,
  });
  if (!told) {
    await releaseMarker(db, paymentId, "delivery_claimed_at");
    return "failed";
  }
  return "sent";
}
