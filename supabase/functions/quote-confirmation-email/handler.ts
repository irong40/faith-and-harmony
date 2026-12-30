// Quote request confirmation (Sentinel). Callers: quote-request (service key) and the Sentinel
// website's submit-quote server action (public anon key), both right after saving the row.
// So this function cannot ask for a login. Instead it trusts nothing the caller sends except
// the id of a saved quote_requests row:
//   - the recipient is the address on that row, never one from the request;
//   - the mail is fixed text, with nothing the visitor typed (that was the relay);
//   - the row must be under 15 minutes old, and gets one confirmation (30 days);
//   - one inbox gets at most 2 a day (plus-tagged spellings and Gmail dot spellings count as one
//     inbox), and everyone together 60 an hour, counted in the database so it holds across function
//     instances.
//   - send attempts are capped as well, 5 per row and 120 an hour overall, and an attempt is never
//     given back, so a stream of refused sends (Resend down, a bad key) cannot run unbounded.
// A refused send gives its mail counts back, to the hour they were taken in, so it can be tried again;
// a mail that went out keeps them, so it is never sent twice (and Resend's idempotency key covers a
// send whose answer was lost).
//
// ACCEPTED (qcheck r1 finding 9): a stranger who types a customer's address can use up that customer's
// two confirmations for the day (and 60 of them the hourly count). The request itself is still saved
// and the team is told, so the customer is not lost, only the automatic reply.
import { corsHeaders, esc, inboxKey, isMailableAddress, isRecent, isUuid, json } from "../_shared/mail.ts";
import type { SendMail } from "../_shared/mail.ts";
import { alertHeld, releaseRateLimit, takeRateLimitW } from "../_shared/rate_limit.ts";

// deno-lint-ignore no-explicit-any
type Db = any;

export interface ConfirmDeps {
  db: Db;
  sendMail: SendMail;
  now: () => Date;
}

export const LIMITS = {
  maxAgeMs: 15 * 60_000,
  /** Sends tried for one row, refused ones included and never given back: a loop of retries ends. */
  attemptsPerRow: 5,
  perRow: 1,
  rowWindow: 30 * 86400,
  perRecipient: 2,
  recipientWindow: 86400,
  overall: 60,
  overallWindow: 3600,
  /** Send attempts in an hour, everyone together, refused ones included and never given back. Apart from `overall`, which counts mails sent. */
  attemptsOverall: 120,
  attemptsOverallWindow: 3600,
};

const QUOTES = { table: "quote_requests", one: "quote request", many: "quote requests" };

const BRAND = {
  navy: "#0f1e36",
  accent: "#f59e0b",
  companyName: "Sentinel Aerial Inspections",
  tagline: "Veteran-Owned Aerial Services — Hampton Roads, VA",
  fromEmail: "quotes@sentinelaerialinspections.com",
  replyTo: "inquiries@sentinelaerialinspections.com",
};

/** Fixed text. The only variable is the first 8 characters of the row id. */
export function confirmationHtml(requestId: string): string {
  return `
<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"></head>
<body style="margin:0;padding:0;font-family:'Segoe UI',Tahoma,Geneva,Verdana,sans-serif;background-color:#f0f4f8;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background-color:#f0f4f8;padding:40px 20px;">
    <tr><td align="center">
      <table width="600" cellpadding="0" cellspacing="0" style="background-color:#ffffff;border-radius:8px;overflow:hidden;box-shadow:0 4px 6px rgba(0,0,0,0.1);">
        <tr>
          <td style="background-color:${BRAND.navy};padding:36px 40px;text-align:center;">
            <h1 style="color:${BRAND.accent};margin:0;font-size:24px;font-weight:700;letter-spacing:1px;">${BRAND.companyName}</h1>
            <p style="color:#ffffff;margin:8px 0 0;font-size:13px;opacity:0.85;">${BRAND.tagline}</p>
          </td>
        </tr>
        <tr>
          <td style="padding:40px;">
            <h2 style="color:${BRAND.navy};margin:0 0 16px;font-size:20px;">Request Received</h2>
            <p style="color:#374151;margin:0 0 12px;line-height:1.6;">Hello,</p>
            <p style="color:#374151;margin:0 0 24px;line-height:1.6;">
              We received your quote request and will review it shortly. You can expect a response within one business day.
            </p>
            <p style="color:#374151;margin:0 0 8px;line-height:1.6;">Questions? Reply to this email or call us directly.</p>
            <p style="color:#374151;margin:0;line-height:1.6;">Thank you for considering Sentinel Aerial Inspections.</p>
          </td>
        </tr>
        <tr>
          <td style="background-color:#f8fafc;padding:20px 40px;text-align:center;border-top:1px solid #e5e7eb;">
            <p style="color:#9ca3af;font-size:12px;margin:0;">${BRAND.companyName} &mdash; Hampton Roads, VA</p>
            <p style="color:#9ca3af;font-size:12px;margin:4px 0 0;">Reference: ${esc(requestId.slice(0, 8).toUpperCase())}</p>
          </td>
        </tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;
}

export async function handleQuoteConfirmation(req: Request, deps: ConfirmDeps): Promise<Response> {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });
  if (req.method !== "POST") return json(405, { error: "POST only" });

  try {
    const body = await req.json().catch(() => null);
    const requestId = body?.request_id;
    if (!isUuid(requestId)) return json(400, { error: "request_id is required" });

    // Everything else in the request body is ignored.
    const { data: row } = await deps.db.from("quote_requests").select("id, email, created_at").eq("id", requestId).maybeSingle();
    const email = typeof row?.email === "string" ? row.email.trim() : "";
    if (!row || !isMailableAddress(email) || !isRecent(row.created_at, deps.now(), LIMITS.maxAgeMs)) {
      return json(404, { error: "No recent request found" });
    }

    // Cheapest refusal first. Counts taken here are given back unless the mail goes out.
    const taken: Array<[string, string, string | null]> = [];
    const giveBack = async () => {
      // Each count goes back to the hour it was taken in, or nowhere.
      for (const [bucket, key, windowStart] of taken) {
        if (!(await releaseRateLimit(deps.db, bucket, key, windowStart))) console.error("Confirmation: a count could not be given back");
      }
    };

    // Bounded attempts for one row, never given back. A counter that cannot be read refuses.
    const tries = await takeRateLimitW(deps.db, "quote-confirmation:attempts", row.id, LIMITS.attemptsPerRow, LIMITS.rowWindow);
    if (tries.result === "error") return json(503, { error: "Please try again later." });
    if (tries.result === "limited") return json(429, { error: "Too many attempts for this request." });

    const gates: Array<[string, string, number, number]> = [
      ["quote-confirmation:row", row.id, LIMITS.perRow, LIMITS.rowWindow],
      ["quote-confirmation:recipient", inboxKey(email), LIMITS.perRecipient, LIMITS.recipientWindow],
      ["quote-confirmation:overall", "all", LIMITS.overall, LIMITS.overallWindow],
    ];
    for (const [bucket, key, max, window] of gates) {
      const taking = await takeRateLimitW(deps.db, bucket, key, max, window);
      const got = taking.result;
      if (got === "error") {
        await giveBack();
        return json(503, { error: "Please try again later." });
      }
      if (got === "limited") {
        // This call was counted by the refusal too: give back its own count and the earlier ones.
        // When the refusal is the row's, only this call's extra count goes; the first send keeps its own.
        taken.push([bucket, key, taking.windowStart]);
        await giveBack();
        // A second call for the same row is a retry or a replay of a send that is done or under way: success, nothing sent.
        if (bucket.endsWith(":row")) return json(200, { success: true, sent: false });
        // The lead is saved; only the mail is held. Log it without the address and tell the team once an hour.
        console.warn(`Confirmation held (${bucket.endsWith(":overall") ? "overall" : "inbox"} cap), mail not sent`);
        await alertHeld(deps.db, "quote-confirmation-email", bucket.endsWith(":overall") ? "overall" : "sender", "/admin/quote-requests", QUOTES);
        return json(429, { error: "Too many confirmations. Please try again later." });
      }
      taken.push([bucket, key, taking.windowStart]);
    }

    // The overall attempts count comes last, just before the send, so only a call that is really about to
    // send uses it: not a replay of a row already sent, not a call refused by the row, inbox or mail cap.
    // It is never given back (refused sends count), and it is not the mails-sent count above.
    const allTries = await takeRateLimitW(deps.db, "quote-confirmation:attempts-overall", "all", LIMITS.attemptsOverall, LIMITS.attemptsOverallWindow);
    if (allTries.result === "error") {
      await giveBack();
      return json(503, { error: "Please try again later." });
    }
    if (allTries.result === "limited") {
      await giveBack();
      // Mail is held for everyone: the lead is saved, so tell the team (once an hour) like the other overall hold.
      console.warn("Confirmation held (attempts cap), mail not sent");
      await alertHeld(deps.db, "quote-confirmation-email", "overall", "/admin/quote-requests", QUOTES);
      return json(429, { error: "Too many attempts. Please try again later." });
    }

    try {
      const id = await deps.sendMail({
        from: `${BRAND.companyName} <${BRAND.fromEmail}>`,
        to: email,
        replyTo: BRAND.replyTo,
        subject: "Quote Request Received — Sentinel Aerial Inspections",
        html: confirmationHtml(row.id),
        idempotencyKey: `quote-confirmation/${row.id}`,
      });
      console.log("Confirmation email sent:", id);
      return json(200, { success: true, sent: true, email_id: id });
    } catch (error) {
      // Resend's text can quote the address it refused, so only its status number is logged.
      console.error("Confirmation email refused: status", (error instanceof Error ? error.message.match(/\((\d{3})\b/)?.[1] : undefined) ?? "unknown");
      // Nothing went out: give the counts back so the same request can be tried again.
      await giveBack();
      return json(502, { error: "Failed to send confirmation email" });
    }
  } catch (err) {
    console.error("Unexpected error:", err instanceof Error ? err.name : "unknown");
    return json(500, { error: "Internal error" });
  }
}
