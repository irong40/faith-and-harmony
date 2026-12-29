import { corsHeaders, esc, isUuid, json, subjectLine } from "../_shared/mail.ts";
import type { ServiceDeps } from "../_shared/service.ts";

// Faith and Harmony Branding - consistent with all emails
const BRAND = {
  purple: "#2b0a3d",
  gold: "#dfae62",
  cream: "#eae3d9",
  companyName: "Faith and Harmony LLC",
  tagline: "Rooted in Purpose. Driven by Service.",
  email: "info@faithandharmonyllc.com",
  website: "faithandharmonyllc.com",
};

interface NotificationRequest {
  type: "new_user_message" | "admin_reply";
  conversation_id: string;
  sender_name: string;
  sender_email: string;
  content: string;
  subject: string;
}

export async function handleMessageNotification(req: Request, deps: ServiceDeps): Promise<Response> {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });
  if (req.method !== "POST") return json(405, { error: "POST only" });
  const caller = await deps.authorize(req);
  if (!caller.ok) return json(caller.status ?? 401, { error: caller.reason });
  try {
    const body: NotificationRequest = await req.json();

    let emailTo: string;
    let emailSubject: string;
    let emailHtml: string;

    if (body.type === "new_user_message") {
      // Notify admin about new message from user
      emailTo = BRAND.email;
      emailSubject = `New Message: ${body.subject}`;
      emailHtml = `
        <!DOCTYPE html>
        <html>
        <head>
          <meta charset="utf-8">
          <meta name="viewport" content="width=device-width, initial-scale=1.0">
        </head>
        <body style="font-family: 'Segoe UI', Tahoma, Geneva, Verdana, sans-serif; margin: 0; padding: 0; background-color: #f5f5f5;">
          <table width="100%" cellpadding="0" cellspacing="0" style="max-width: 600px; margin: 0 auto; background-color: white;">
            <tr>
              <td style="background: linear-gradient(135deg, ${BRAND.purple} 0%, #4a1259 100%); padding: 24px; text-align: center;">
                <h1 style="color: ${BRAND.gold}; margin: 0; font-size: 22px;">New Message Received</h1>
              </td>
            </tr>
            <tr>
              <td style="padding: 30px;">
                <p style="color: #333;"><strong style="color: ${BRAND.purple};">From:</strong> ${esc(body.sender_name)} (${esc(body.sender_email)})</p>
                <p style="color: #333;"><strong style="color: ${BRAND.purple};">Subject:</strong> ${esc(body.subject)}</p>
                <div style="background: ${BRAND.cream}; padding: 20px; border-radius: 8px; margin: 20px 0; border-left: 4px solid ${BRAND.gold};">
                  <p style="margin: 0; white-space: pre-wrap; color: #333;">${esc(body.content)}</p>
                </div>
                <p style="text-align: center;">
                  <a href="https://${BRAND.website}/admin/messages?conversation=${esc(body.conversation_id)}" 
                     style="background: linear-gradient(135deg, ${BRAND.gold} 0%, #c9973e 100%); color: ${BRAND.purple}; padding: 14px 28px; text-decoration: none; border-radius: 6px; display: inline-block; font-weight: 600;">
                    View & Reply
                  </a>
                </p>
                <p style="color: #666; font-size: 12px; margin-top: 30px; text-align: center;">
                  This is an automated notification from ${BRAND.companyName}.
                </p>
              </td>
            </tr>
          </table>
        </body>
        </html>
      `;
    } else if (body.type === "admin_reply") {
      // Notify user about admin's reply
      if (!isUuid(body.conversation_id)) return json(400, { error: "conversation_id required" });
      const { data: conversation, error } = await deps.db
        .from("conversations")
        .select("customer_email")
        .eq("id", body.conversation_id)
        .maybeSingle();
      if (error) throw new Error(`conversation lookup: ${error.message}`);
      if (!conversation?.customer_email) return json(404, { error: "Conversation not found" });
      emailTo = conversation.customer_email;
      emailSubject = `Re: ${body.subject} - Faith and Harmony`;
      emailHtml = `
        <!DOCTYPE html>
        <html>
        <head>
          <meta charset="utf-8">
          <meta name="viewport" content="width=device-width, initial-scale=1.0">
        </head>
        <body style="font-family: 'Segoe UI', Tahoma, Geneva, Verdana, sans-serif; margin: 0; padding: 0; background-color: #f5f5f5;">
          <table width="100%" cellpadding="0" cellspacing="0" style="max-width: 600px; margin: 0 auto; background-color: white;">
            <!-- Header -->
            <tr>
              <td style="background: linear-gradient(135deg, ${BRAND.purple} 0%, #4a1259 100%); padding: 32px; text-align: center;">
                <h1 style="color: ${BRAND.gold}; margin: 0; font-size: 26px; font-weight: 700;">${BRAND.companyName}</h1>
                <p style="color: rgba(255,255,255,0.9); margin: 10px 0 0 0; font-size: 13px; font-style: italic;">${BRAND.tagline}</p>
              </td>
            </tr>
            
            <!-- Content -->
            <tr>
              <td style="padding: 32px;">
                <h2 style="color: ${BRAND.purple}; margin: 0 0 16px 0;">You Have a New Message</h2>
                <p style="color: #333; line-height: 1.6;">Hello ${esc(body.sender_name)},</p>
                <p style="color: #333; line-height: 1.6;">We have responded to your message regarding "${esc(body.subject)}".</p>
                
                <div style="background: ${BRAND.cream}; padding: 20px; border-radius: 8px; margin: 24px 0; border-left: 4px solid ${BRAND.gold};">
                  <p style="margin: 0; white-space: pre-wrap; color: #333;">${esc(body.content)}</p>
                </div>
                
                <p style="text-align: center;">
                  <a href="https://${BRAND.website}/messages" 
                     style="background: linear-gradient(135deg, ${BRAND.gold} 0%, #c9973e 100%); color: ${BRAND.purple}; padding: 14px 28px; text-decoration: none; border-radius: 6px; display: inline-block; font-weight: 600;">
                    View Full Conversation
                  </a>
                </p>
              </td>
            </tr>
            
            <!-- Footer -->
            <tr>
              <td style="background-color: ${BRAND.purple}; padding: 24px; text-align: center;">
                <p style="color: ${BRAND.gold}; font-size: 14px; font-weight: 600; margin: 0;">${BRAND.companyName}</p>
                <p style="color: rgba(255,255,255,0.7); font-size: 12px; margin: 8px 0 0 0;">
                  <a href="https://${BRAND.website}" style="color: ${BRAND.gold}; text-decoration: none;">${BRAND.website}</a>
                </p>
                <p style="color: rgba(255,255,255,0.5); font-size: 11px; margin: 12px 0 0 0;">
                  This is an automated notification. Please do not reply to this email.
                </p>
              </td>
            </tr>
          </table>
        </body>
        </html>
      `;
    } else {
      return json(400, { error: "Unknown notification type" });
    }

    await deps.sendMail({
      from: `Faith and Harmony <${BRAND.email}>`,
      to: emailTo,
      subject: subjectLine(emailSubject),
      html: emailHtml,
    });
    return json(200, { success: true });
  } catch (error: unknown) {
    console.error("send-message-notification failed:", error instanceof Error ? error.message : error);
    return json(500, { error: "Email could not be sent" });
  }
}
