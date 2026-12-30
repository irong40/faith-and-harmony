// Formal quote email (Sentinel). Only a signed-in admin may send it: the one real caller is the CRM
// quote page (useQuoteActions.ts). Anyone else, including a signed-in non-admin and the public key,
// is refused before anything is read. The recipient and every value in the mail come from the saved
// quote and its request, escaped; the request body carries only the quote id.
import type { Authorize } from "../_shared/caller_auth.ts";
import { corsHeaders, esc, isUuid, json, subjectLine } from "../_shared/mail.ts";

// deno-lint-ignore no-explicit-any
type Db = any;

export interface OutgoingMail {
  from: string;
  to: string;
  replyTo: string;
  subject: string;
  html: string;
}
export interface SendQuoteDeps {
  authorize: Authorize;
  db: Db;
  /** Resolves to the Resend id; throws if Resend refuses. */
  send: (mail: OutgoingMail) => Promise<string>;
}

/** Used when the request has no brand row. Same fallbacks as main's brand-from-database version. */
const DEFAULT_BRAND = {
  navy: "#1C1C1C",
  sky: "#FF6B35",
  accent: "#FF6B35",
  companyName: "Sentinel Aerial Inspections",
  tagline: "Professional Drone Services — Hampton Roads",
  fromEmail: "quotes@sentinelaerialinspections.com",
  replyTo: "info@faithandharmonyllc.com",
  baseUrl: "https://faithandharmonyllc.com",
};
export type Brand = typeof DEFAULT_BRAND;
const COLOR = /^#[0-9a-fA-F]{3,8}$/;
const EMAIL_ADDR = /^[^\s@<>"',;()]+@[^\s@<>"',;()]+\.[^\s@<>"',;()]+$/;
const text = (v: unknown, fallback: string, max = 120) => {
  const s = typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f<>"]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max) : "";
  return s || fallback;
};
const pick = (v: unknown, ok: (s: string) => boolean, fallback: string) => (typeof v === "string" && ok(v.trim()) ? v.trim() : fallback);

/** The brand of the request, from the brands table, with a fallback for every field. Colors, addresses and the link base are checked, because they go into style attributes, headers and links. */
export function resolveBrand(row: Record<string, unknown> | null | undefined): Brand {
  const d = DEFAULT_BRAND;
  if (!row) return d;
  return {
    navy: pick(row.color_primary, (s) => COLOR.test(s), d.navy),
    sky: pick(row.color_cta, (s) => COLOR.test(s), d.sky),
    accent: pick(row.color_accent, (s) => COLOR.test(s), d.accent),
    companyName: text(row.company_name, d.companyName),
    tagline: text(row.tagline, d.tagline),
    fromEmail: pick(row.from_email, (s) => EMAIL_ADDR.test(s), d.fromEmail),
    replyTo: pick(row.reply_to, (s) => EMAIL_ADDR.test(s), d.replyTo),
    baseUrl: pick(row.base_url, (s) => /^https:\/\/[A-Za-z0-9.-]+(:\d+)?$/.test(s.replace(/\/$/, "")), d.baseUrl).replace(/\/$/, ""),
  };
}
const MAX_LINE_ITEMS = 50;
const EMAIL = /^[^\s@<>"',;()]+@[^\s@<>"',;()]+\.[^\s@<>"',;()]+$/;

const money = (v: unknown) => (Number.isFinite(Number(v)) ? Number(v) : 0).toFixed(2);

export function quoteHtml(BRAND: Brand, q: {
  id: string;
  name: unknown;
  jobType: unknown;
  lineItems: unknown;
  total: unknown;
  deposit: unknown;
  notes: unknown;
  token: unknown;
  expiresAt: unknown;
}): string {
  const items = (Array.isArray(q.lineItems) ? q.lineItems : []).slice(0, MAX_LINE_ITEMS);
  const acceptanceUrl = `${BRAND.baseUrl}/quote/${encodeURIComponent(String(q.token ?? ""))}`;
  const expiry = q.expiresAt && !Number.isNaN(Date.parse(String(q.expiresAt)))
    ? new Date(String(q.expiresAt)).toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "UTC" })
    : "30 days from receipt";
  const rows = items.map((it: Record<string, unknown>) => {
    const qty = Number(it?.quantity), price = Number(it?.unit_price);
    const line = (Number.isFinite(qty) ? qty : 0) * (Number.isFinite(price) ? price : 0);
    return `
        <tr>
          <td style="padding:10px 12px;color:#374151;border-bottom:1px solid #e5e7eb;">${esc(it?.description)}</td>
          <td style="padding:10px 12px;color:#374151;border-bottom:1px solid #e5e7eb;text-align:center;">${esc(Number.isFinite(qty) ? qty : 0)}</td>
          <td style="padding:10px 12px;color:#374151;border-bottom:1px solid #e5e7eb;text-align:right;">$${money(price)}</td>
          <td style="padding:10px 12px;color:#374151;border-bottom:1px solid #e5e7eb;text-align:right;">$${money(line)}</td>
        </tr>`;
  }).join("");
  const notes = q.notes ? esc(String(q.notes).slice(0, 2000)).replace(/\r?\n/g, "<br>") : "";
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
            <h1 style="color:${BRAND.accent};margin:0;font-size:24px;font-weight:700;letter-spacing:1px;">${esc(BRAND.companyName)}</h1>
            <p style="color:#ffffff;margin:8px 0 0;font-size:13px;opacity:0.85;">${esc(BRAND.tagline)}</p>
          </td>
        </tr>
        <tr>
          <td style="padding:40px;">
            <h2 style="color:${BRAND.navy};margin:0 0 8px;font-size:20px;">Your Quote is Ready</h2>
            <p style="color:#6b7280;margin:0 0 24px;font-size:13px;">This quote expires on ${esc(expiry)}</p>
            <p style="color:#374151;margin:0 0 24px;line-height:1.6;">Hi ${esc(q.name)},</p>
            <p style="color:#374151;margin:0 0 32px;line-height:1.6;">
              Thank you for your interest in ${esc(q.jobType ?? "our services")}. Please find your quote below. Use the button at the bottom to accept or decline.
            </p>

            <table width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #e5e7eb;border-radius:6px;overflow:hidden;margin-bottom:24px;">
              <tr style="background-color:#f8fafc;">
                <th style="padding:10px 12px;text-align:left;font-size:12px;font-weight:600;color:#6b7280;text-transform:uppercase;letter-spacing:0.05em;">Description</th>
                <th style="padding:10px 12px;text-align:center;font-size:12px;font-weight:600;color:#6b7280;text-transform:uppercase;letter-spacing:0.05em;">Qty</th>
                <th style="padding:10px 12px;text-align:right;font-size:12px;font-weight:600;color:#6b7280;text-transform:uppercase;letter-spacing:0.05em;">Unit Price</th>
                <th style="padding:10px 12px;text-align:right;font-size:12px;font-weight:600;color:#6b7280;text-transform:uppercase;letter-spacing:0.05em;">Total</th>
              </tr>
              ${rows || '<tr><td colspan="4" style="padding:16px 12px;color:#9ca3af;font-style:italic;text-align:center;">No line items</td></tr>'}
              <tr style="background-color:#f8fafc;">
                <td colspan="3" style="padding:12px;text-align:right;font-weight:600;color:${BRAND.navy};">Total</td>
                <td style="padding:12px;text-align:right;font-weight:700;color:${BRAND.navy};font-size:16px;">$${money(q.total)}</td>
              </tr>
            </table>

            <table width="100%" cellpadding="12" style="background-color:#fef9ec;border:1px solid #fcd34d;border-radius:6px;margin-bottom:32px;">
              <tr>
                <td>
                  <p style="margin:0;font-weight:600;color:${BRAND.navy};font-size:14px;">Deposit Required to Schedule</p>
                  <p style="margin:6px 0 0;color:#374151;font-size:14px;">
                    A deposit of <strong>$${money(q.deposit)}</strong> is due upon acceptance to reserve your date. The remaining balance is due Net 15 after delivery.
                  </p>
                </td>
              </tr>
            </table>

            ${notes ? `
            <table width="100%" cellpadding="12" style="background-color:#f8fafc;border-radius:6px;margin-bottom:32px;">
              <tr>
                <td>
                  <p style="margin:0 0 6px;font-weight:600;color:${BRAND.navy};font-size:13px;text-transform:uppercase;letter-spacing:0.05em;">Notes</p>
                  <p style="margin:0;color:#374151;font-size:14px;line-height:1.6;">${notes}</p>
                </td>
              </tr>
            </table>` : ""}

            <table width="100%" cellpadding="0" cellspacing="0" style="margin-bottom:24px;">
              <tr><td align="center">
                <a href="${esc(acceptanceUrl)}"
                   style="display:inline-block;background-color:${BRAND.sky};color:#ffffff;font-weight:700;font-size:15px;padding:14px 40px;border-radius:6px;text-decoration:none;letter-spacing:0.5px;">
                  View and Respond to Quote
                </a>
              </td></tr>
            </table>

            <p style="color:#9ca3af;font-size:12px;text-align:center;margin:0;">
              Or copy this link: <a href="${esc(acceptanceUrl)}" style="color:${BRAND.sky};">${esc(acceptanceUrl)}</a>
            </p>
          </td>
        </tr>
        <tr>
          <td style="background-color:#f8fafc;padding:20px 40px;text-align:center;border-top:1px solid #e5e7eb;">
            <p style="color:#9ca3af;font-size:12px;margin:0;">${esc(BRAND.companyName)} &mdash; Hampton Roads, VA</p>
            <p style="color:#9ca3af;font-size:12px;margin:4px 0 0;">Quote ID: ${esc(q.id.slice(0, 8).toUpperCase())}</p>
          </td>
        </tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;
}

export async function handleSendQuote(req: Request, deps: SendQuoteDeps): Promise<Response> {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });
  if (req.method !== "POST") return json(405, { error: "POST only" });

  // Caller first: nothing is read, parsed or sent for anyone but an admin.
  const caller = await deps.authorize(req).catch(() => ({ ok: false, status: 401, reason: "token check failed" }));
  if (!caller.ok) return json(caller.status ?? 401, { error: caller.reason ?? "unauthorized" });

  try {
    const body = await req.json().catch(() => null);
    const quoteId = body?.quote_id;
    if (!isUuid(quoteId)) return json(400, { error: "quote_id is required" });

    const { data: quote, error: quoteErr } = await deps.db
      .from("quotes")
      .select("id, status, line_items, total, deposit_amount, notes, acceptance_token, expires_at, quote_requests ( name, email, job_type, brands ( slug, company_name, tagline, color_primary, color_accent, color_cta, color_light, from_email, reply_to, base_url ) )")
      .eq("id", quoteId)
      .single();
    if (quoteErr || !quote) return json(404, { error: "Quote not found" });

    if (quote.status !== "sent" && quote.status !== "revised") {
      return json(422, { error: `Cannot email a quote in '${esc(quote.status)}' status. Status must be 'sent' or 'revised'.` });
    }
    const request = Array.isArray(quote.quote_requests) ? quote.quote_requests[0] : quote.quote_requests;
    const to = typeof request?.email === "string" ? request.email.trim() : "";
    if (!EMAIL.test(to)) return json(422, { error: "Quote request has no customer email" });

    const brandRow = Array.isArray(request.brands) ? request.brands[0] : request.brands;
    const brand = resolveBrand(brandRow);
    const html = quoteHtml(brand, {
      id: quote.id,
      name: request.name,
      jobType: request.job_type,
      lineItems: quote.line_items,
      total: quote.total,
      deposit: quote.deposit_amount,
      notes: quote.notes,
      token: quote.acceptance_token,
      expiresAt: quote.expires_at,
    });
    try {
      const id = await deps.send({
        from: `${brand.companyName} <${brand.fromEmail}>`,
        to,
        replyTo: brand.replyTo,
        subject: subjectLine(`Your Quote from ${brand.companyName}`),
        html,
      });
      console.log("Quote email sent:", id, "quote:", quoteId);
      return json(200, { success: true, email_id: id });
    } catch (e) {
      console.error("Quote email refused:", e instanceof Error ? e.name : "unknown");
      return json(502, { error: "Failed to send quote email" });
    }
  } catch (err) {
    console.error("Unexpected error:", err instanceof Error ? err.name : "unknown");
    return json(500, { error: "Internal error" });
  }
}
