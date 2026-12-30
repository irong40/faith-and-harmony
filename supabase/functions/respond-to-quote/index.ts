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
 * Makes the deposit invoice and waits. If it did not work, the team is told (bell + mail row). Returns
 * "not_recorded" only when the invoice definitely failed and the team could not be told either.
 */
// deno-lint-ignore no-explicit-any
async function ensureDeposit(supabase: any, quoteId: string): Promise<"ok" | "alerted" | "not_recorded"> {
  const r = await requestDepositInvoice(fetch, SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, quoteId);
  if (r.outcome === "ok") return "ok";
  const short = quoteId.slice(0, 8).toUpperCase();
  const detail = r.outcome === "failed" ? `answer ${r.status}${r.code ? " " + r.code : ""}` : `no answer (${r.reason})`;
  console.error(`Deposit invoice not confirmed for quote ${quoteId}: ${detail}`);
  const told = await alertTeam(supabase, {
    title: "Accepted quote has no deposit invoice",
    body: `Quote ${short} was accepted by the customer but its deposit invoice was not confirmed (${detail}). Check Payments for this quote, then run Create Deposit Invoice again after two minutes. The customer sees only that the quote was accepted.`,
    link: "/admin/quotes",
  });
  if (told) return "alerted";
  return r.outcome === "failed" ? "not_recorded" : "alerted";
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
      .select("id, status, request_id")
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
      await ensureDeposit(supabase, quote.id);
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
      if (deposit === "not_recorded") {
        // The invoice failed AND nobody could be told. Do not leave the customer "accepted" with no one aware:
        // put the quote back and ask them to try again.
        await supabase.from("quotes").update({ status: quote.status, accepted_at: null }).eq("id", quote.id).eq("status", "accepted");
        return new Response(
          JSON.stringify({ error: "We could not complete your acceptance just now. Please try again in a few minutes, or contact Faith and Harmony LLC." }),
          { status: 503, headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
      }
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
