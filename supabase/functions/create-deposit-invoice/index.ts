import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { makeAuthorizer } from "../_shared/caller_auth.ts";
import { isUuid } from "../_shared/mail.ts";
import { alertTeam } from "../_shared/team_alert.ts";
import { runInvoiceFlow } from "../_shared/invoice_flow.ts";
import { dateInDays, dollarsToCents, percentLabel, plainText } from "../_shared/square_invoice.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const SQUARE_ACCESS_TOKEN = Deno.env.get("SQUARE_ACCESS_TOKEN")!;
const SQUARE_LOCATION_ID = Deno.env.get("SQUARE_LOCATION_ID")!;
const SQUARE_ENV = Deno.env.get("SQUARE_ENVIRONMENT") ?? "sandbox";

const SQUARE_BASE =
  SQUARE_ENV === "production"
    ? "https://connect.squareup.com"
    : "https://connect.squareupsandbox.com";

const SQUARE_API_VERSION = "2024-01-18";

// Every answer says whether Square may have been touched; the caller only treats "no" as a sure failure.
const reply = (status: number, body: Record<string, unknown>) =>
  new Response(JSON.stringify({ square_touched: false, ...body }), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });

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
    // Caller check: the service key (respond-to-quote triggers this when a customer accepts a quote)
    // or a signed-in admin. Anything else, including the public key, is refused.
    const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const authorize = makeAuthorizer({
      trustedKeys: [SUPABASE_SERVICE_ROLE_KEY],
      getUser: (jwt) => supabase.auth.getUser(jwt),
      isAdmin: async (userId) => await supabase.rpc("has_role", { _user_id: userId, _role: "admin" }),
    });
    const caller = await authorize(req);
    if (!caller.ok) {
      return new Response(
        JSON.stringify({ error: caller.reason ?? "unauthorized" }),
        { status: caller.status ?? 401, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    const body = await req.json();
    const { quote_id } = body as { quote_id: string };

    if (!quote_id) {
      return reply(400, { error: "quote_id is required" });
    }
    if (!isUuid(quote_id)) {
      return reply(400, { error: "quote_id is not valid" });
    }

    // Fetch the quote with the customer's details from quote_requests
    const { data: quote, error: quoteError } = await supabase
      .from("quotes")
      .select("id, status, total, deposit_amount, quote_requests (name, email, job_type)")
      .eq("id", quote_id)
      .maybeSingle();

    if (quoteError || !quote) {
      return reply(404, { error: "Quote not found" });
    }

    // Guard: only accepted quotes trigger deposit
    if (quote.status !== "accepted") {
      return reply(400, { error: `Quote status must be 'accepted'. Current: ${quote.status}` });
    }

    const requestInfo = Array.isArray(quote.quote_requests) ? quote.quote_requests[0] : quote.quote_requests;
    if (!requestInfo?.email) {
      return reply(400, { error: "Customer email not found on quote request" });
    }

    // The deposit is what the quote says it is, in dollars (quotes.deposit_amount is numeric(10,2)).
    const depositDollars = Number(quote.deposit_amount ?? 0);
    const depositCents = dollarsToCents(depositDollars);
    const totalCents = dollarsToCents(quote.total);
    if (!Number.isFinite(depositCents) || !Number.isFinite(totalCents) || depositCents < 0 || depositCents > totalCents) {
      return reply(400, { error: "The quote's deposit is not a valid amount", code: "bad_amount" });
    }
    if (depositCents === 0) {
      // Nothing is owed up front. No invoice, no payments row (the table requires an amount above 0).
      return reply(200, { success: true, skipped: "no deposit is due on this quote" });
    }

    const shortId = quote_id.slice(0, 8).toUpperCase();
    const pct = percentLabel(quote.deposit_amount, quote.total);
    const label = pct ? `Deposit (${pct})` : "Deposit";
    const job = plainText(requestInfo.job_type, "aerial services");

    const result = await runInvoiceFlow({
      db: supabase,
      square: { base: SQUARE_BASE, token: SQUARE_ACCESS_TOKEN, locationId: SQUARE_LOCATION_ID, version: SQUARE_API_VERSION },
      type: "deposit",
      quoteId: quote_id,
      amountDollars: depositCents / 100,
      amountCents: depositCents,
      email: requestInfo.email,
      name: requestInfo.name,
      deliveryMethod: "EMAIL",
      invoiceNumber: `SAI-DEP-${quote_id.toUpperCase()}`, // the whole id: a short one could be shared by two quotes
      title: "Sentinel Aerial Inspections - Deposit Invoice",
      description: `${label} for ${job}, job ${shortId}. Faith and Harmony LLC.`,
      lineName: `${label} - ${job}`,
      dueDate: dateInDays(3),
      idemKey: `dep-${quote_id}`,
    });

    if (result.ok) {
      console.log(`Deposit invoice ready: payment=${result.paymentId}, square=${result.invoiceId}, quote=${quote_id}`);
      return reply(200, { success: true, payment_id: result.paymentId, square_invoice_id: result.invoiceId, square_invoice_url: result.invoiceUrl });
    }
    console.error(`Deposit invoice not completed for quote ${quote_id}: ${result.code}: ${result.message}`);
    if (result.invoiceId) console.error("RECONCILIATION NEEDED: Square invoice", result.invoiceId, "payment", result.paymentId, "quote", quote_id);
    if (result.code === "mismatch") {
      // A Square invoice exists for this quote but not for what the quote now says. Nothing was published.
      await alertTeam(supabase, {
        title: "Deposit invoice does not match the quote",
        body: `Quote ${shortId}: the Square invoice for the deposit does not match the quote (amount or customer). Nothing new was made and nothing further was published by this run. Check the quote and the invoice in Square, fix or cancel the invoice there, then press Retry deposit invoice on the job's Billing tab.`,
        link: "/admin/pipeline",
      });
    }
    const status = result.code === "already_exists" || result.code === "in_progress" || result.code === "conflict" || result.code === "mismatch" ? 409 : result.code === "square_failed" ? 502 : 500;
    return reply(status, {
      error: result.code === "already_exists" ? "Deposit invoice already exists for this quote" : result.message,
      code: result.code,
      payment_id: result.paymentId,
      square_invoice_id: result.invoiceId,
      square_touched: result.squareTouched,
    });
  } catch (err) {
    console.error("Unexpected error:", err instanceof Error ? err.message : "unknown");
    return reply(500, { error: "Internal error" });
  }
});
