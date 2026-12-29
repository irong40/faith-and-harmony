// Triggered by the Postgres trigger on public.notifications INSERT (pg_net).
//
// The trigger has no key to send, so this endpoint is public. It is safe because
// it trusts only notification_id: recipient and text come from the saved row, the
// row must be under an hour old, and each row is mailed once. Inserting rows is
// limited to the service role and admins (migration 20261229150000).

import { corsHeaders, esc, isRecent, isUuid, json, subjectLine } from "../_shared/mail.ts";
import type { ServiceDeps } from "../_shared/service.ts";

const BRAND = {
  purple: "#2b0a3d",
  gold: "#dfae62",
  cream: "#eae3d9",
  companyName: "Faith and Harmony LLC",
  tagline: "Rooted in Purpose. Driven by Service.",
  email: "info@faithandharmonyllc.com",
  website: "faithandharmonyllc.com",
  adminEmail: "info@faithandharmonyllc.com",
};

interface NotificationRow {
  id: string;
  created_at: string;
  user_email: string;
  type: string;
  title: string;
  body: string | null;
  link: string | null;
}

const MAX_AGE_MS = 60 * 60 * 1000;

/** Only a path on our own site. "//evil.com" and ".evil.com" are not paths. */
function isAppPath(link: string | null): boolean {
  return !!link && /^\/(?![\/\\])/.test(link);
}

function buildEmailHtml(payload: NotificationRow): string {
  const linkButton = isAppPath(payload.link)
    ? `<p style="text-align: center; margin-top: 24px;">
        <a href="https://${BRAND.website}${esc(payload.link)}"
           style="background: linear-gradient(135deg, ${BRAND.gold} 0%, #c9973e 100%); color: ${BRAND.purple}; padding: 14px 28px; text-decoration: none; border-radius: 6px; display: inline-block; font-weight: 600;">
          View Details
        </a>
      </p>`
    : "";

  const typeLabel: Record<string, string> = {
    message: "New Message",
    "ticket-update": "Ticket Update",
    system: "System Alert",
    voice_order: "New Voice Order",
  };

  const heading = typeLabel[payload.type] || "Notification";

  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
</head>
<body style="font-family: 'Segoe UI', Tahoma, Geneva, Verdana, sans-serif; margin: 0; padding: 0; background-color: #f5f5f5;">
  <table width="100%" cellpadding="0" cellspacing="0" style="max-width: 600px; margin: 0 auto; background-color: white;">
    <tr>
      <td style="background: linear-gradient(135deg, ${BRAND.purple} 0%, #4a1259 100%); padding: 24px; text-align: center;">
        <h1 style="color: ${BRAND.gold}; margin: 0; font-size: 22px;">${heading}</h1>
      </td>
    </tr>
    <tr>
      <td style="padding: 30px;">
        <h2 style="color: ${BRAND.purple}; margin: 0 0 12px 0; font-size: 18px;">${esc(payload.title)}</h2>
        <div style="background: ${BRAND.cream}; padding: 20px; border-radius: 8px; margin: 16px 0; border-left: 4px solid ${BRAND.gold};">
          <p style="margin: 0; white-space: pre-wrap; color: #333;">${esc(payload.body)}</p>
        </div>
        ${linkButton}
        <p style="color: #666; font-size: 12px; margin-top: 30px; text-align: center;">
          This is an automated notification from ${BRAND.companyName}.
        </p>
      </td>
    </tr>
    <tr>
      <td style="background-color: ${BRAND.purple}; padding: 16px; text-align: center;">
        <p style="color: ${BRAND.gold}; font-size: 13px; font-weight: 600; margin: 0;">${BRAND.companyName}</p>
        <p style="color: rgba(255,255,255,0.6); font-size: 11px; margin: 6px 0 0 0;">
          <a href="https://${BRAND.website}" style="color: ${BRAND.gold}; text-decoration: none;">${BRAND.website}</a>
        </p>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

export async function handleNotificationEmail(req: Request, deps: ServiceDeps): Promise<Response> {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });
  if (req.method !== "POST") return json(405, { error: "POST only" });
  try {
    const notification_id = (await req.json().catch(() => null))?.notification_id;
    if (!isUuid(notification_id)) return json(400, { error: "notification_id required" });

    const { data: row, error } = await deps.db
      .from("notifications")
      .select("id, user_email, type, title, body, link, created_at, send_email")
      .eq("id", notification_id)
      .maybeSingle();
    if (error) throw new Error(`notification lookup: ${error.message}`);
    if (!row || !isRecent(row.created_at, deps.now(), MAX_AGE_MS)) {
      return json(404, { error: "No recent notification with that id" });
    }
    if (row.send_email === false) return json(200, { success: true, skipped: true });

    // Some sources write admin@; the real inbox is info@.
    const recipient = !row.user_email || row.user_email === "admin@faithandharmonyllc.com"
      ? BRAND.adminEmail
      : row.user_email;
    const subjectPrefix: Record<string, string> = {
      message: "New Message",
      "ticket-update": "Ticket Update",
      system: "System Alert",
      voice_order: "Voice Order Received",
    };
    await deps.sendMail({
      from: `Faith and Harmony <${BRAND.email}>`,
      to: recipient,
      subject: subjectLine(`${subjectPrefix[row.type] || "Notification"}: ${row.title}`),
      html: buildEmailHtml(row),
      idempotencyKey: `notification/${row.id}`,
    });
    return json(200, { success: true });
  } catch (error: unknown) {
    console.error("notification-email failed:", error instanceof Error ? error.message : error);
    return json(500, { error: "Email could not be sent" });
  }
}
