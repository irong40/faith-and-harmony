import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { requestDepositInvoice } from "./deposit.ts";
import { alertTeam } from "../_shared/team_alert.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

type QuoteAction = "accept" | "decline";

interface RespondRequest {
  token: string;
  action: QuoteAction;
  decline_reason?: string;
}

// Statuses that prevent the customer from taking further action
const TERMINAL_STATUSES = ["accepted", "declined", "expired", "draft"];
const ACTIONABLE_STATUSES = ["sent", "revised"];

/**
 * Makes the deposit invoice and waits. If it is not confirmed the team is told (bell + mail row), but that alert is
 * never the only record: the deposit row (made before Square is called) and the accepted quote stay in the database,
 * and the Payments panel shows an accepted quote with no confirmed deposit invoice. Nothing is reopened.
 * `alert` is false for a customer opening the link again: that is a repair attempt, not a new failure.
 */
// deno-lint-ignore no-explicit-any
async function ensureDeposit(supabase: any, quoteId: string, alert = true): Promise<"ok" | "pending_team"> {
  const r = await requestDepositInvoice(fetch, SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, quoteId);
  if (r.outcome === "ok") return "ok";
  // A healthy run in progress, or a mismatch the deposit function already reported, is not a new problem.
  if (r.outcome === "failed" && (r.code === "in_progress" || r.code === "mismatch")) return "pending_team";
  const short = quoteId.slice(0, 8).toUpperCase();
  const detail = r.outcome === "failed" ? `answer ${r.status}${r.code ? " " + r.code : ""}` : `no answer (${r.reason})`;
  console.error(`Deposit invoice not confirmed for quote ${quoteId}: ${detail}`);
  if (!alert) return "pending_team";
  const maybe = r.outcome === "unknown" || r.touched;
  const told = await alertTeam(supabase, {
    title: "Accepted quote has no confirmed deposit invoice",
    body: `Quote ${quoteId} was accepted by the customer but its deposit invoice is not confirmed (${detail}). ` +
      (maybe
        ? "An invoice for it may already exist in Square (published but not recorded here), so check Square and Payments for this quote before doing anything else, then press Retry deposit invoice on the job's Billing tab. "
        : "Nothing was sent to Square. Press Retry deposit invoice on the job's Billing tab. ") +
      "The customer was told only that the quote is accepted and we will follow up.",
    link: "/admin/drone-jobs",
  });
  if (!told) console.error(`Team alert could not be saved for quote ${quoteId}; the deposit row and the accepted quote are the record`);
  return "pending_team";
}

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

  const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  try {
    const body: RespondRequest = await req.json();
    const { token, action, decline_reason } = body;

    // Input validation
    if (!token || token.length < 10) {
      return new Response(
        JSON.stringify({ error: "Invalid token" }),
        { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    if (action !== "accept" && action !== "decline") {
      return new Response(
        JSON.stringify({ error: "action must be 'accept' or 'decline'" }),
        { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    // Fetch the quote by token — include request_id for job creation
    const { data: quote, error: fetchError } = await supabase
      .from("quotes")
      .select("id, status, request_id, expires_at")
      .eq("acceptance_token", token)
      .maybeSingle();

    if (fetchError) {
      console.error("DB error fetching quote:", fetchError);
      return new Response(
        JSON.stringify({ error: "Failed to retrieve quote" }),
        { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    if (!quote) {
      return new Response(
        JSON.stringify({ error: "Quote not found" }),
        { status: 404, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    // A quote already accepted: asking again for the deposit invoice is safe (it makes none if one exists), so a
    // customer who clicks the link again repairs a deposit invoice that failed the first time.
    if (quote.status === "accepted" && action === "accept") {
      await ensureDeposit(supabase, quote.id, false);
    }

    // Guard: only 'sent' and 'revised' quotes are actionable
    if (TERMINAL_STATUSES.includes(quote.status)) {
      return new Response(
        JSON.stringify({
          error: `This quote cannot be modified. Current status: ${quote.status}.`,
          status: quote.status,
        }),
        { status: 409, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    // The page hides Accept after the expiry date; the server refuses it too.
    if (action === "accept" && quote.expires_at && Date.parse(quote.expires_at) < Date.now()) {
      return new Response(
        JSON.stringify({ error: "This quote has expired. Please contact Faith and Harmony LLC for a new one.", status: "expired" }),
        { status: 409, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    // Build update payload
    const now = new Date().toISOString();
    const updatePayload =
      action === "accept"
        ? { status: "accepted" as const, accepted_at: now }
        : {
            status: "declined" as const,
            declined_at: now,
            decline_reason: decline_reason?.trim() || null,
          };

    // One change decides it: the update only matches while the quote is still open. Two accepts at once, or an
    // accept and a decline, cannot both win.
    const { data: changed, error: updateError } = await supabase
      .from("quotes")
      .update(updatePayload)
      .eq("id", quote.id)
      .in("status", ACTIONABLE_STATUSES)
      .select("id");

    if (updateError) {
      console.error("DB error updating quote:", updateError);
      return new Response(
        JSON.stringify({ error: "Failed to update quote" }),
        { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }
    if (!changed || changed.length !== 1) {
      return new Response(
        JSON.stringify({ error: "This quote was just updated by another request. Please refresh.", status: "changed" }),
        { status: 409, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    // On acceptance: create drone_job, then make the deposit invoice and wait for the answer.
    if (action === "accept") {
      // Create drone_job from quote via DB function
      const { data: jobResult, error: jobError } = await supabase
        .rpc("create_drone_job_from_quote", { p_quote_id: quote.id });

      if (jobError) {
        console.error("Failed to create drone_job from quote:", jobError);
      } else {
        console.log(`Drone job created: ${jobResult}`);
      }

      const deposit = await ensureDeposit(supabase, quote.id);
      console.log(`Quote ${quote.id} accepted via token`);
      return new Response(
        JSON.stringify({
          success: true,
          action,
          new_status: updatePayload.status,
          deposit,
          ...(deposit === "pending_team" ? { message: "Your quote is accepted. Faith and Harmony LLC will follow up with your deposit invoice." } : {}),
        }),
        { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    console.log(`Quote ${quote.id} ${action}ed via token`);
    return new Response(
      JSON.stringify({ success: true, action, new_status: updatePayload.status }),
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
