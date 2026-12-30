// deno-lint-ignore-file no-explicit-any
import { corsHeaders, inboxKey, isMailableAddress, subjectLine } from "../_shared/mail.ts";
import { admitSubmission, alertHeld, releaseRateLimit, requestAddress, takeRateLimitW } from "../_shared/rate_limit.ts";

export interface QuoteRequestDeps {
  db: any;
  /** Plain-text mail through Resend. Resolves to an error object or nothing, like the Resend client. */
  sendText: ((m: { from: string; to: string[]; cc?: string[]; reply_to: string; subject: string; text: string }) => Promise<{ error?: { message: string } | null } | void>) | null;
  fetcher: typeof fetch;
  supabaseUrl: string;
  serviceKey: string;
}

/**
 * Public form: bounded input, and how often one inbox, one network address (an IPv6 counts by
 * its /64) and everyone may submit. Only the caller's own network address can be refused, and
 * nothing is saved for a refused call. The per-inbox and overall caps never stop a save: the
 * request is saved and the mail for it is held, and the team is told (see admitSubmission).
 */
export const LIMITS = {
  text: 200,
  email: 254,
  description: 8000,
  perSender: 5,
  perAddress: 20,
  overall: 120,
  windowSeconds: 3600,
  /** One address gets at most this many automatic replies a day; shared with quote-confirmation-email. */
  repliesPerRecipient: 2,
  replyWindowSeconds: 86400,
};

// OPORD drafting is handled by the LOCAL pull poller (opord_intake.py watch),
// which polls quote_requests for web-form leads and drafts proposals — so this
// function just persists + emails the lead. No webhook forward, no exposed port,
// no secrets. (The draft links back via opord_proposals.quote_request_id.)

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const isoDate = (v: unknown): string | null =>
  typeof v === "string" && ISO_DATE.test(v.trim()) ? v.trim() : null;

const clean = (v: unknown): string | null => {
  const s = (v ?? "").toString().trim();
  return s ? s : null;
};
/** A tracking tag is stored cut to the same length as the other short fields, never refused: a lead with a long tag is still a lead. */
const tag = (v: unknown): string | null => clean(v)?.slice(0, LIMITS.text) ?? null;

export async function handleQuoteRequest(req: Request, deps: QuoteRequestDeps): Promise<Response> {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    const body = await req.json();

    // ── Honeypot: a filled hidden field means a bot. Ack 200, do nothing. ──
    if (clean(body.website_hp)) {
      return new Response(JSON.stringify({ success: true }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // ── Normalize new (public /quote form) and legacy payloads ──────────────
    // New: { raw_intake, source, full_name, email, phone, company, job_type,
    //        location, target_date, deliverable_pref, referral_source, utm_* }
    // Legacy: { name, email, phone, service_type, preferred_date, message, utm_* }
    const name = clean(body.full_name) ?? clean(body.name);
    const email = clean(body.email);
    const phone = clean(body.phone);
    const company = clean(body.company);
    const location = clean(body.location);
    const jobType = clean(body.job_type) ?? clean(body.service_type);
    const targetDate = isoDate(body.target_date) ?? isoDate(body.preferred_date);
    // Anything but drone work is a Faith and Harmony LLC lead, not a Sentinel one.
    const serviceLine = clean(body.service_line);
    const isGeneral = serviceLine !== null && serviceLine !== "drone";
    const brandSlug = isGeneral ? "fh" : "sai";
    const siteName = isGeneral ? "Faith and Harmony LLC" : "Sentinel";
    const source = clean(body.source) ?? (body.raw_intake ? "web_form" : "web");

    // description is NOT NULL in quote_requests — always provide something.
    // raw_intake (the composed prose) is the canonical description for new leads.
    const rawIntake = clean(body.raw_intake);
    const description =
      rawIntake ??
      clean(body.message) ??
      [jobType, targetDate ? `target date: ${targetDate}` : null].filter(Boolean).join(" — ") ??
      "Quote request";

    if (!name || !email) {
      return new Response(
        JSON.stringify({ error: "Missing required fields (name, email)" }),
        { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    // Bounded input: a public form must not store or mail unbounded text.
    const tooLong = [name, phone, company, location, jobType, source].some((v) => v !== null && v.length > LIMITS.text) ||
      email.length > LIMITS.email || description.length > LIMITS.description;
    if (tooLong || !isMailableAddress(email)) {
      return new Response(
        JSON.stringify({ error: "A field is too long or the email address is not valid" }),
        { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    // Limits, kept in the database (hold across instances). A lead form must not lose a real
    // lead because the counter is down, so an unreadable counter lets the request through
    // (the confirmation mail has its own limits that fail closed).
    const supabase = deps.db;
    const admit = await admitSubmission(
      supabase,
      "quote-request",
      { address: requestAddress(req), inbox: inboxKey(email) },
      { perAddress: LIMITS.perAddress, overall: LIMITS.overall, perSender: LIMITS.perSender, windowSeconds: LIMITS.windowSeconds },
    );
    if (admit.refuse) {
      return new Response(
        JSON.stringify({ error: "Too many requests. Please call us or try again later." }),
        { status: 429, headers: { ...corsHeaders, "Content-Type": "application/json", "Retry-After": String(LIMITS.windowSeconds) } }
      );
    }
    if (admit.unreadable) console.error("quote-request: limiter unreadable, letting the request through");
    // Past the overall or per-inbox cap the request is still saved; only the mail is held.
    const held = admit.heldBy !== null;
    // ── Persist the lead (service role bypasses RLS) ────────────────────────
    const { data: quoteRow, error: dbError } = await supabase
      .from("quote_requests")
      .insert({
        name,
        email,
        phone,
        address: location,        // form `location` → quote_requests.address
        job_type: jobType,
        description,              // form `raw_intake` → quote_requests.description
        preferred_date: targetDate,
        source,
        status: "new",
        brand_slug: brandSlug,
        utm_source: tag(body.utm_source),
        utm_medium: tag(body.utm_medium),
        utm_campaign: tag(body.utm_campaign),
        utm_content: tag(body.utm_content),
        utm_term: tag(body.utm_term),
      })
      .select("id")
      .single();

    if (dbError) {
      console.error("Failed to insert quote_request:", dbError.code);
      // Continue — never lose the lead; email below is the fallback record.
    } else {
      console.log("Quote request saved:", quoteRow.id);
    }

    // OPORD draft is generated asynchronously by the local pull poller
    // (opord_intake.py watch) from the saved raw_intake — nothing to forward here.

    if (held && admit.heldBy) {
      console.warn(`quote-request: held (${admit.heldBy} cap), mail not sent; saved: ${quoteRow ? "yes" : "no"}`);
      await alertHeld(supabase, "quote-request", admit.heldBy, "/admin/quote-requests", { table: "quote_requests", one: "quote request", many: "quote requests" });
    }

    // ── Notify the team (reply-to prospect) ─────────────────────────────────
    // teamMailed is true only when Resend accepted it. If the row is not saved either, nothing
    // anywhere records this lead, and the visitor must be told it did not work.
    let teamMailed = false;
    if (held) {
      // Mail held: the saved row and the hourly alert are the record.
    } else if (deps.sendText) {
      const emailBody = `New quote request from the ${siteName} website.

Name: ${name}${company ? ` (${company})` : ""}
Email: ${email}
Phone: ${phone ?? "(none)"}
Location: ${location ?? "(none)"}
Job Type: ${jobType ?? "(not sure)"}
Target Date: ${targetDate ?? "(flexible)"}

Details:
${description}
${quoteRow ? `\nQuote Request ID: ${quoteRow.id}` : ""}
Reply directly to this email to respond to the prospect.`;

      try {
        const sent = await deps.sendText({
          from: `${isGeneral ? "Faith and Harmony LLC" : "Sentinel Aerial"} Inquiries <info@faithandharmonyllc.com>`,
          to: ["info@faithandharmonyllc.com"],
          cc: ["draopierce@faithandharmonyllc.com"],
          reply_to: email, // resend 2.0.0 sends the payload as-is: the API field is reply_to
          subject: subjectLine(`New Quote Request: ${jobType ?? "general"} from ${name}`),
          text: emailBody,
        });
        // The sender answers { error } when Resend refuses; it does not throw.
        if (sent && sent.error) {
          console.warn("Notification email refused by Resend (non-fatal)"); // Resend's text can quote the address, so it is not logged
        } else {
          teamMailed = true;
          console.log("Quote request email sent");
        }
      } catch (mailErr) {
        console.warn("Notification email failed (non-fatal):", mailErr instanceof Error ? mailErr.name : "unknown");
      }
    } else {
      console.error("RESEND_API_KEY not configured");
    }

    // Not saved and not mailed: no record of this lead exists. Say so; do not report success.
    if (!quoteRow && !teamMailed) {
      return new Response(
        JSON.stringify({ error: "We could not record your request. Please call 757.843.8772 or email info@faithandharmonyllc.com." }),
        { status: 503, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    // ── In-app bell + prospect confirmation (existing behavior, non-fatal) ──
    if (quoteRow) {
      // Held by the overall cap: the one hourly alert replaces a bell per request (a flood would bury the real ones).
      const { error: notifError } = admit.heldBy === "overall" ? { error: null } : await supabase.from("notifications").insert({
        user_email: "info@faithandharmonyllc.com",
        type: "system", // notifications_type_check only allows message|ticket-update|system|voice_order
        title: `New web quote request from ${name}`,
        body: `${jobType ?? "general"}${description ? `: ${description.substring(0, 150)}` : ""}`,
        link: "/admin/quote-requests",
        send_email: false,
      });
      if (notifError) console.error("Bell notification failed (non-fatal):", notifError.code);

      if (held) {
        // No automatic reply while held.
      } else if (isGeneral) {
        // quote-confirmation-email is Sentinel branded, so general leads get
        // their own plain reply. It repeats nothing the visitor typed.
        const replyKey = inboxKey(email);
        const slot = deps.sendText
          ? await takeRateLimitW(supabase, "quote-confirmation:recipient", replyKey, LIMITS.repliesPerRecipient, LIMITS.replyWindowSeconds)
          : null;
        // The reply count is for mail that went out: a reply Resend clearly refused (it answered with an error) gives
        // it back, to the day it was taken in. A send that threw or lost its answer keeps the count: it may have gone out.
        const giveReplyBack = async () => {
          if (!(await releaseRateLimit(supabase, "quote-confirmation:recipient", replyKey, slot?.windowStart ?? null))) {
            console.error("General confirmation: a count could not be given back");
          }
        };
        if (slot?.result === "ok" && deps.sendText) {
          try {
            const sent = await deps.sendText({
              from: "Faith and Harmony LLC <info@faithandharmonyllc.com>",
              to: [email],
              reply_to: "info@faithandharmonyllc.com",
              subject: "We received your request | Faith and Harmony LLC",
              text: `Thank you for contacting Faith and Harmony LLC. We received your request and will reply within one business day.

If you need to add anything, reply to this email or call 757.843.8772.

Reference: ${String(quoteRow.id).slice(0, 8).toUpperCase()}

Faith and Harmony LLC
Chesapeake, Virginia
faithandharmonyllc.com`,
            });
            if (sent && sent.error) {
              console.warn("General confirmation refused by Resend (non-fatal)");
              await giveReplyBack();
            }
          } catch (replyEx) {
            // No answer: the mail may have gone out, and this send has no idempotency key. The count is kept.
            console.warn("General confirmation failed (non-fatal):", replyEx instanceof Error ? replyEx.name : "unknown");
          }
        }
      } else {
        try {
          // Only the row id: the function looks the recipient up on the saved row and sends fixed text.
          const res = await deps.fetcher(`${deps.supabaseUrl}/functions/v1/quote-confirmation-email`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${deps.serviceKey}`,
            },
            body: JSON.stringify({ request_id: quoteRow.id }),
          });
          if (!res.ok) console.warn("Confirmation email not sent (non-fatal):", res.status);
        } catch (confirmErr) {
          console.warn("Confirmation email failed (non-fatal):", confirmErr instanceof Error ? confirmErr.name : "unknown");
        }
      }
    }

    // Lead is saved + emailed; return 200 regardless of forward/email outcome.
    return new Response(
      JSON.stringify({ success: true, quote_request_id: quoteRow?.id ?? null }),
      { headers: { ...corsHeaders, "Content-Type": "application/json" } }
    );
  } catch (error) {
    console.error("Quote request error:", error instanceof Error ? error.name : "unknown");
    return new Response(
      JSON.stringify({ error: "Failed to process quote request" }),
      { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } }
    );
  }
}
