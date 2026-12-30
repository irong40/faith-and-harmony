import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { alertTeam } from "../_shared/team_alert.ts";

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
    .select("id, quote_id, job_id, status, payment_type, customer_email, receipt_sent_at")
    .eq("square_invoice_id", squareInvoiceId);

  if (fetchError) return fail("DB lookup failed", fetchError);

  const rows = found ?? [];
  if (rows.length === 0) {
    console.warn(`No payment found for square_invoice_id=${squareInvoiceId}`);
    return new Response(
      JSON.stringify({ received: true, processed: false, reason: "no matching payment" }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  }
  if (rows.length > 1) {
    // A resend cannot fix this; a person has to. Say so and stop the resends.
    await alertTeam(supabase, {
      title: "Square payment matches more than one payment record",
      body: `Square invoice ${squareInvoiceId} is saved on ${rows.length} payment records (${rows.map((r: { id: string }) => r.id).join(", ")}). The payment was not recorded. Check Payments and Square.`,
      link: "/admin/drone-jobs",
    });
    return new Response(
      JSON.stringify({ received: true, processed: false, reason: "more than one matching payment" }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  }
  const payment = rows[0];

  // Mark payment as paid (a notice that finds it already paid skips this and goes on to finish the rest)
  if (payment.status !== "paid") {
    const { data: marked, error: updateError } = await supabase
      .from("payments")
      .update({
        status: "paid",
        paid_at: new Date().toISOString(),
        square_payment_id: squarePaymentId,
      })
      .eq("id", payment.id)
      .select("id");

    if (updateError || !marked || marked.length !== 1) return fail("Failed to record payment", updateError);
    console.log(`Payment ${payment.id} (${payment.payment_type}) marked paid. quote=${payment.quote_id}`);
  } else {
    console.log(`Payment ${payment.id} already marked paid`);
  }

  // Balance payment lifecycle: update job status, send receipt, release deliverables
  if (payment.payment_type === "balance") {
    // Find the drone_job: prefer direct job_id, fall back to quote_id lookup
    let jobId: string | null = payment.job_id ?? null;

    if (!jobId && payment.quote_id) {
      const { data: jobRow, error: jobLookupError } = await supabase
        .from("drone_jobs")
        .select("id")
        .eq("quote_id", payment.quote_id)
        .maybeSingle();
      if (jobLookupError) return fail("Job lookup failed", jobLookupError);
      jobId = jobRow?.id ?? null;
    }

    if (jobId) {
      // Receipt: sent once. Not sent yet means this run sends it; a refusal is answered with an error so Square resends.
      if (!payment.receipt_sent_at) {
        let receiptOk = false;
        try {
          const receiptResp = await fetch(
            `${SUPABASE_URL}/functions/v1/send-payment-receipt-email`,
            {
              method: "POST",
              headers: {
                Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
                "Content-Type": "application/json",
              },
              body: JSON.stringify({ job_id: jobId, payment_id: payment.id }),
            }
          );
          receiptOk = receiptResp.ok;
          if (!receiptOk) console.error(`Receipt email trigger returned ${receiptResp.status}`);
        } catch (receiptErr) {
          console.error("Receipt email trigger failed:", receiptErr);
        }
        if (!receiptOk) return fail("Receipt mail not sent");
        const { error: stampError } = await supabase
          .from("payments")
          .update({ receipt_sent_at: new Date().toISOString() })
          .eq("id", payment.id);
        if (stampError) console.error("Receipt sent but not recorded:", stampError);
      }

      // The job moves to paid once, after the receipt. The run that makes the move is the one that sends the delivery mail.
      const { data: moved, error: jobUpdateError } = await supabase
        .from("drone_jobs")
        .update({ status: "paid" })
        .eq("id", jobId)
        .neq("status", "paid")
        .select("id");
      if (jobUpdateError) return fail(`Failed to update drone_jobs.status to paid for job ${jobId}`, jobUpdateError);
      const movedNow = !!moved && moved.length === 1;

      // Delivery mail: only by the run that moved the job to paid.
      if (movedNow) {
        try {
          const deliveryResp = await fetch(
            `${SUPABASE_URL}/functions/v1/drone-delivery-email`,
            {
              method: "POST",
              headers: {
                Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
                "Content-Type": "application/json",
              },
              body: JSON.stringify({ job_id: jobId }),
            }
          );
          if (!deliveryResp.ok) {
            console.error(`Delivery email trigger returned ${deliveryResp.status}`);
            await alertTeam(supabase, {
              title: "Paid job: delivery mail not sent",
              body: `Job ${jobId} was paid but the delivery mail was refused (status ${deliveryResp.status}). Send the delivery from the job page.`,
              link: "/admin/drone-jobs/" + jobId,
            });
          }
        } catch (deliveryErr) {
          console.error("Delivery email trigger failed:", deliveryErr);
          await alertTeam(supabase, {
            title: "Paid job: delivery mail not sent",
            body: `Job ${jobId} was paid but the delivery mail call failed. Send the delivery from the job page.`,
            link: "/admin/drone-jobs/" + jobId,
          });
        }
      }
    } else {
      console.warn(`Balance payment ${payment.id} has no associated drone_job (no job_id or quote_id match)`);
    }
  }

  return new Response(
    JSON.stringify({
      received: true,
      processed: true,
      payment_id: payment.id,
      payment_type: payment.payment_type,
      new_status: "paid",
    }),
    { status: 200, headers: { "Content-Type": "application/json" } }
  );
});
