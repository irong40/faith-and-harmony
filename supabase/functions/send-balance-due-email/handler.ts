// Balance due email (Sentinel). Only the service key may call it: its one real caller is
// create-balance-invoice, which sends the service key. The "Pay Now" link is read from the saved
// payments row, never from the request, so nobody can aim a customer at their own link. Every
// value that goes into the mail is escaped.
import { refusalReason } from "../_shared/mail_reason.ts";
import { corsHeaders, esc, isUuid, json, subjectLine } from "../_shared/mail.ts";

// deno-lint-ignore no-explicit-any
type Db = any;

export interface BalanceDueDeps {
  /** The project's service-role key. Empty or unset means every call is refused. */
  serviceKey: string | undefined;
  db: Db;
  /** Resolves to the Resend id; throws if Resend refuses. */
  send: (mail: { from: string; to: string; subject: string; html: string; idempotencyKey: string }) => Promise<string>;
}

const BRAND = {
  navy: "#0f1e36",
  sky: "#3b82f6",
  accent: "#f59e0b",
  light: "#f0f4f8",
  companyName: "Sentinel Aerial Inspections",
  tagline: "Veteran-Owned Aerial Services \u2014 Hampton Roads, VA",
  email: "deliveries@sentinelaerialinspections.com",
  website: "sentinelaerialinspections.com",
  location: "Hampton Roads, Virginia",
};
const EMAIL = /^[^\s@<>"',;()]+@[^\s@<>"',;()]+\.[^\s@<>"',;()]+$/;
/** Where Square invoices live. A link anywhere else is not sent. */
const PAY_HOSTS = ["squareup.com", "squareupsandbox.com", "square.link"];

function same(a: string, b: string): boolean {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export function safeHttps(value: unknown, hosts?: string[]): string | null {
  try {
    const u = new URL(String(value));
    if (u.protocol !== "https:" || u.username || u.password) return null;
    if (hosts && !hosts.some((h) => u.hostname === h || u.hostname.endsWith("." + h))) return null;
    return u.toString();
  } catch {
    return null;
  }
}

export function balanceHtml(v: { subject: string; firstName: string; jobType: string; balance: string; payUrl: string; previews: string[] }): string {
  const previewHtml = v.previews.length > 0
    ? '<div style="text-align: center; margin: 24px 0;">' +
      v.previews.map((url) => `<img src="${esc(url)}" alt="Preview" style="width: 180px; border-radius: 8px; margin: 4px; display: inline-block;" />`).join("") +
      "</div>"
    : "";
  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${esc(v.subject)}</title>
</head>
<body style="font-family: 'Segoe UI', Tahoma, Geneva, Verdana, sans-serif; margin: 0; padding: 0; background-color: #eef2f7;">
  <table width="100%" cellpadding="0" cellspacing="0" style="max-width: 600px; margin: 0 auto; background-color: white; border-radius: 8px; overflow: hidden; margin-top: 24px; margin-bottom: 24px; box-shadow: 0 2px 8px rgba(0,0,0,0.08);">
    <tr>
      <td style="background: linear-gradient(135deg, ${BRAND.navy} 0%, #1a3152 100%); padding: 32px; text-align: center;">
        <h1 style="color: white; margin: 0; font-size: 22px; font-weight: 700; letter-spacing: 0.5px;">
          ${BRAND.companyName}
        </h1>
        <p style="color: rgba(255,255,255,0.7); margin: 8px 0 0 0; font-size: 12px; letter-spacing: 0.5px;">
          ${BRAND.tagline}
        </p>
      </td>
    </tr>
    <tr>
      <td style="background: linear-gradient(135deg, ${BRAND.sky} 0%, #2563eb 100%); padding: 20px; text-align: center;">
        <h2 style="color: white; margin: 0; font-size: 20px; font-weight: 700;">Your Aerial Deliverables Are Ready</h2>
        <p style="color: rgba(255,255,255,0.85); margin: 6px 0 0 0; font-size: 13px;">Balance payment required to access full resolution files</p>
      </td>
    </tr>
    <tr>
      <td style="padding: 32px;">
        <p style="color: #1a1a1a; line-height: 1.6; margin: 0 0 16px 0; font-size: 15px;">
          Hi ${esc(v.firstName)},
        </p>
        <p style="color: #333; line-height: 1.6; margin: 0 0 24px 0; font-size: 15px;">
          Your <strong>${esc(v.jobType)}</strong> deliverables have been processed and are ready for release.
          Below are watermarked previews of your aerial content. Full resolution files will be delivered after payment.
        </p>

        ${previewHtml}

        <div style="background-color: ${BRAND.light}; border-radius: 8px; padding: 20px; margin: 24px 0; text-align: center;">
          <p style="color: #666; font-size: 13px; margin: 0 0 4px 0; text-transform: uppercase; letter-spacing: 0.5px;">Balance Due</p>
          <p style="color: ${BRAND.navy}; font-size: 32px; font-weight: 700; margin: 0;">${esc(v.balance)}</p>
          <p style="color: #888; font-size: 12px; margin: 8px 0 0 0;">Net 15 payment terms</p>
        </div>

        <div style="text-align: center; margin: 28px 0;">
          <a href="${esc(v.payUrl)}"
             style="background: linear-gradient(135deg, ${BRAND.accent} 0%, #d97706 100%); color: white; padding: 16px 48px; text-decoration: none; border-radius: 8px; display: inline-block; font-weight: 700; font-size: 18px; letter-spacing: 0.3px;">
            Pay Now
          </a>
          <p style="color: #888; font-size: 12px; margin: 12px 0 0 0;">
            Secure payment powered by Square
          </p>
        </div>

        <div style="text-align: center; margin: 32px 0 0 0; padding: 24px; background-color: #f8f9fb; border-radius: 8px;">
          <p style="color: #555; line-height: 1.6; margin: 0; font-size: 14px;">
            Questions about your invoice? Reply to this email and we will be happy to help.
          </p>
        </div>
      </td>
    </tr>
    <tr>
      <td style="background-color: ${BRAND.navy}; padding: 24px; text-align: center;">
        <p style="color: white; font-size: 14px; font-weight: 600; margin: 0;">${BRAND.companyName}</p>
        <p style="color: rgba(255,255,255,0.6); font-size: 12px; margin: 6px 0 0 0;">
          ${BRAND.location}
        </p>
        <p style="color: rgba(255,255,255,0.5); font-size: 12px; margin: 8px 0 0 0;">
          <a href="https://${BRAND.website}" style="color: rgba(255,255,255,0.7); text-decoration: none;">${BRAND.website}</a>
          &nbsp;|&nbsp;
          <a href="mailto:${BRAND.email}" style="color: rgba(255,255,255,0.7); text-decoration: none;">${BRAND.email}</a>
        </p>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

export async function handleBalanceDue(req: Request, deps: BalanceDueDeps): Promise<Response> {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });
  if (req.method !== "POST") return json(405, { error: "POST only" });

  // Service key only. Checked before the body is read; an unset key refuses everyone.
  const token = /^Bearer\s+(.+)$/i.exec((req.headers.get("Authorization") ?? "").trim())?.[1]?.trim() ?? "";
  if (!deps.serviceKey || !same(token, deps.serviceKey)) return json(401, { error: "unauthorized" });

  try {
    const body = await req.json().catch(() => null);
    const jobId = body?.job_id;
    const paymentId = body?.payment_id ?? null;
    // Anything else in the body, including a square_invoice_url, is ignored.
    if (!isUuid(jobId)) return json(400, { error: "job_id is required" });
    if (paymentId !== null && !isUuid(paymentId)) return json(400, { error: "payment_id is not valid" });

    const { data: job, error: jobError } = await deps.db.from("drone_jobs").select("id, preview_urls, quote_id").eq("id", jobId).single();
    if (jobError || !job) return json(404, { error: "Job not found" });
    if (!job.quote_id) return json(400, { error: "Job has no associated quote" });

    // The invoice link comes from the payments row for this job's balance.
    let payQuery = deps.db.from("payments").select("id, job_id, quote_id, payment_type, square_invoice_url").eq("job_id", jobId).eq("payment_type", "balance");
    if (paymentId) payQuery = payQuery.eq("id", paymentId);
    const { data: payment } = await payQuery.order("created_at", { ascending: false }).limit(1).maybeSingle();
    if (!payment) return json(404, { error: "No balance payment found for this job" });
    const payUrl = safeHttps(payment.square_invoice_url, PAY_HOSTS);
    if (!payUrl) return json(409, { error: "The payment has no Square invoice link yet" });

    const { data: quote, error: quoteError } = await deps.db.from("quotes").select("id, total, deposit_amount, quote_requests(name, email, job_type)").eq("id", job.quote_id).single();
    if (quoteError || !quote) return json(404, { error: "Quote not found" });
    const requestInfo = Array.isArray(quote.quote_requests) ? quote.quote_requests[0] : quote.quote_requests;
    const to = typeof requestInfo?.email === "string" ? requestInfo.email.trim() : "";
    if (!EMAIL.test(to)) return json(400, { error: "Customer email not found on quote request" });

    const clientName = String(requestInfo.name ?? "Client");
    const jobType = String(requestInfo.job_type ?? "Aerial Services");
    const balanceAmount = Number(quote.total) - Number(quote.deposit_amount);
    const previews = (Array.isArray(job.preview_urls) ? job.preview_urls : []).slice(0, 3).map((u: unknown) => safeHttps(u)).filter((u: string | null): u is string => !!u);
    const subject = subjectLine("Balance Due for Your " + jobType + " Deliverables");
    const html = balanceHtml({
      subject,
      firstName: clientName.split(" ")[0],
      jobType,
      balance: "$" + (Number.isFinite(balanceAmount) ? balanceAmount : 0).toFixed(2),
      payUrl,
      previews,
    });
    try {
      const id = await deps.send({
        from: `${BRAND.companyName} <${BRAND.email}>`,
        to,
        subject,
        html,
        idempotencyKey: `balance-due/${payment.id}`,
      });
      console.log("Balance due email sent:", id);
      return json(200, { success: true, email_sent_to: to });
    } catch (e) {
      console.error("Balance due email refused:", "payment:", payment.id, refusalReason(e));
      return json(502, { error: "Failed to send balance due email" });
    }
  } catch (error) {
    console.error("Balance due email error:", error instanceof Error ? error.name : "unknown");
    return json(500, { error: "Internal error" });
  }
}
