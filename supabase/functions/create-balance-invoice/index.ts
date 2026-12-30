import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { claimMail, finishMail, releaseMail, runInvoiceFlow } from "../_shared/invoice_flow.ts";
import { dateInDays, dollarsToCents, plainText } from "../_shared/square_invoice.ts";
import { alertTeam } from "../_shared/team_alert.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const SUPABASE_ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY")!;
const SQUARE_ACCESS_TOKEN = Deno.env.get("SQUARE_ACCESS_TOKEN")!;
const SQUARE_LOCATION_ID = Deno.env.get("SQUARE_LOCATION_ID")!;
const SQUARE_ENV = Deno.env.get("SQUARE_ENVIRONMENT") ?? "sandbox";

const SQUARE_BASE =
  SQUARE_ENV === "production"
    ? "https://connect.squareup.com"
    : "https://connect.squareupsandbox.com";

const SQUARE_API_VERSION = "2024-01-18";

const reply = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  if (req.method !== "POST") {
    return new Response(
      JSON.stringify({ error: "Method not allowed" }),
      { status: 405, headers: { ...corsHeaders, "Content-Type": "application/json" } }
    );
  }

  try {
    // Auth guard — validate caller is authenticated admin
    const authHeader = req.headers.get("Authorization");
    if (!authHeader) {
      return new Response(
        JSON.stringify({ error: "Authorization header required" }),
        { status: 401, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    const token = authHeader.replace("Bearer ", "");
    const userClient = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
      global: { headers: { Authorization: `Bearer ${token}` } },
      auth: { persistSession: false, autoRefreshToken: false },
    });

    const { data: { user }, error: authError } = await userClient.auth.getUser();
    if (authError || !user) {
      return new Response(
        JSON.stringify({ error: "Invalid authentication" }),
        { status: 401, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
      auth: { persistSession: false, autoRefreshToken: false },
    });

    // Check admin role
    const { data: roleData } = await supabase
      .from("user_roles")
      .select("role")
      .eq("user_id", user.id)
      .eq("role", "admin")
      .maybeSingle();

    if (!roleData) {
      return new Response(
        JSON.stringify({ error: "Admin access required" }),
        { status: 403, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    const body = await req.json();
    const { job_id } = body as { job_id: string };

    if (!job_id) {
      return new Response(
        JSON.stringify({ error: "job_id is required" }),
        { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    // Look up the drone job
    const { data: job, error: jobError } = await supabase
      .from("drone_jobs")
      .select("id, quote_id, preview_urls, status")
      .eq("id", job_id)
      .single();

    if (jobError || !job) {
      return new Response(
        JSON.stringify({ error: "Job not found" }),
        { status: 404, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    // Guard: job must be in 'complete' status (processing finished, ready for billing)
    if (job.status !== "complete") {
      return new Response(
        JSON.stringify({ error: "Job status must be 'complete'. Current: " + job.status }),
        { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    if (!job.quote_id) {
      return new Response(
        JSON.stringify({ error: "Job has no associated quote" }),
        { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    // Fetch quote with customer info
    const { data: quote, error: quoteError } = await supabase
      .from("quotes")
      .select("id, total, deposit_amount, quote_requests(name, email, job_type)")
      .eq("id", job.quote_id)
      .maybeSingle();

    if (quoteError || !quote) {
      return reply(404, { error: "Quote not found" });
    }

    const requestInfo = Array.isArray(quote.quote_requests)
      ? quote.quote_requests[0]
      : quote.quote_requests;

    if (!requestInfo?.email) {
      return reply(400, { error: "Customer email not found on quote request" });
    }

    // quotes.total and quotes.deposit_amount are dollars (numeric(10,2)); so is payments.amount. Square wants cents.
    const balanceCents = dollarsToCents(quote.total) - dollarsToCents(quote.deposit_amount ?? 0);
    if (!Number.isFinite(balanceCents) || balanceCents <= 0) {
      return reply(400, { error: "No balance is due on this quote", code: "bad_amount" });
    }
    const shortId = job_id.slice(0, 8).toUpperCase();
    const jobType = plainText(requestInfo.job_type, "aerial services");

    // The row, the invoice, its link and the rules for a rerun are in _shared/invoice_flow.ts.
    const result = await runInvoiceFlow({
      db: supabase,
      square: { base: SQUARE_BASE, token: SQUARE_ACCESS_TOKEN, locationId: SQUARE_LOCATION_ID, version: SQUARE_API_VERSION },
      type: "balance",
      quoteId: job.quote_id,
      jobId: job_id,
      amountDollars: balanceCents / 100,
      amountCents: balanceCents,
      email: requestInfo.email,
      name: requestInfo.name,
      deliveryMethod: "SHARE_MANUALLY", // our own mail carries the link; Square sends nothing
      invoiceNumber: "SAI-BAL-" + job_id.toUpperCase(), // the whole id: a short one could be shared by two jobs
      title: "Sentinel Aerial Inspections - Balance Invoice",
      description: "Balance due for " + jobType + " job " + shortId + ". Faith and Harmony LLC.",
      lineName: "Balance Due - " + jobType,
      dueDate: dateInDays(15),
      idemKey: "bal-" + job_id,
    });

    let payment: { id: string };
    let publishedInvoice: { id: string | undefined; public_url: string | null | undefined };
    if (result.ok) {
      payment = { id: result.paymentId };
      publishedInvoice = { id: result.invoiceId, public_url: result.invoiceUrl };
    } else if (result.code === "already_exists" && result.invoiceUrl && !result.mailedAt) {
      // The invoice and its link are saved but the customer's mail was never confirmed sent (a crash or a refused
      // mail). Running this again sends it. Nothing is made in Square.
      payment = { id: result.paymentId! };
      publishedInvoice = { id: result.invoiceId, public_url: result.invoiceUrl };
    } else {
      console.error("Balance invoice not completed for job " + job_id + ": " + result.code + ": " + result.message);
      if (result.invoiceId) console.error("RECONCILIATION NEEDED: Square invoice", result.invoiceId, "payment", result.paymentId, "job", job_id);
      if (result.code !== "already_exists" && result.code !== "in_progress") {
        await alertTeam(supabase, {
          title: result.code === "mismatch" ? "Balance invoice does not match the quote" : "Balance invoice needs attention",
          body: `Job ${shortId}: the balance invoice was not completed (${result.code}). Payment record ${result.paymentId ?? "none"}. Press Send Balance Invoice on the job's Billing tab again after two minutes; if it repeats, check the Square invoice list.`,
          link: "/admin/drone-jobs/" + job_id,
        });
      }
      const status = result.code === "already_exists" || result.code === "in_progress" || result.code === "conflict" || result.code === "mismatch" ? 409 : result.code === "square_failed" ? 502 : 500;
      return reply(status, {
        error: result.code === "already_exists" ? "Balance invoice already exists for this quote" : result.message,
        code: result.code,
        existing_payment_id: result.paymentId,
        payment_id: result.paymentId,
        existing_square_invoice_id: result.invoiceId,
        square_invoice_id: result.invoiceId,
      });
    }

    // The customer's mail, sent once: claim it, send it, record it. A claim that died is taken again after five minutes.
    const claimed = await claimMail(supabase, payment);
    if (claimed === "sent_already") {
      return reply(409, { error: "Balance invoice already exists for this quote", code: "already_exists", payment_id: payment.id, square_invoice_id: publishedInvoice.id });
    }
    if (claimed === "busy") {
      return reply(409, { error: "The balance mail is being sent by another run", code: "in_progress", payment_id: payment.id });
    }
    let mailSent = true;
    try {
      const emailResp = await fetch(
        SUPABASE_URL + "/functions/v1/send-balance-due-email",
        {
          method: "POST",
          headers: {
            "Authorization": "Bearer " + SUPABASE_SERVICE_ROLE_KEY,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            job_id: job_id,
            payment_id: payment.id,
            square_invoice_url: publishedInvoice.public_url,
          }),
        }
      );
      if (!emailResp.ok) {
        console.error("Balance due email refused, status " + emailResp.status);
        mailSent = false;
      }
    } catch (_emailError) {
      console.error("Balance due email call failed");
      mailSent = false;
    }
    if (!mailSent) {
      await releaseMail(supabase, payment.id);
      await alertTeam(supabase, {
        title: "Balance invoice made, mail not sent",
        body: `Job ${shortId}: the invoice exists and is saved (payment ${payment.id}) but the balance mail was not sent. Press Send Balance Invoice on the job's Billing tab: it sends the mail and makes no second invoice.`,
        link: "/admin/drone-jobs/" + job_id,
      });
      return reply(502, { error: "Invoice created but the customer mail was not sent", code: "mail_failed", payment_id: payment.id, square_invoice_id: publishedInvoice.id });
    }
    if (!(await finishMail(supabase, payment.id))) {
      // Sent, but not recorded as sent: a later run could send it again. Tell the team rather than guess.
      console.error("Balance mail sent but not recorded, payment " + payment.id);
      await alertTeam(supabase, {
        title: "Balance mail sent, not recorded",
        body: `Job ${shortId}: the balance mail went out but could not be marked sent (payment ${payment.id}). Do not press Send Balance Invoice again for this job.`,
        link: "/admin/drone-jobs/" + job_id,
      });
    }

    console.log("Balance invoice created: payment=" + payment.id + ", square=" + publishedInvoice.id + ", job=" + job_id);

    return new Response(
      JSON.stringify({
        success: true,
        payment_id: payment.id,
        square_invoice_id: publishedInvoice.id,
        square_invoice_url: publishedInvoice.public_url,
      }),
      { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" } }
    );
  } catch (err) {
    console.error("Unexpected error:", err);
    return new Response(
      JSON.stringify({ error: "Internal error" }),
      { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } }
    );
  }
});
