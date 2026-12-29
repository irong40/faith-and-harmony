import { corsHeaders, esc, json, subjectLine } from "../_shared/mail.ts";
import type { ServiceDeps } from "../_shared/service.ts";

interface SendEmailRequest {
  leadId: string;
  recipientEmail: string;
  subject: string;
  body: string;
}

export async function handleTrackedEmail(req: Request, deps: ServiceDeps): Promise<Response> {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });
  if (req.method !== "POST") return json(405, { error: "POST only" });
  const caller = await deps.authorize(req);
  if (!caller.ok) return json(caller.status ?? 401, { error: caller.reason });
  try {
    const supabase = deps.db;
    const { leadId, recipientEmail, subject, body }: SendEmailRequest = await req.json();
    
    // Create tracking record first to get tracking ID
    const { data: trackingRecord, error: trackingError } = await supabase
      .from('email_tracking')
      .insert({
        lead_id: leadId,
        recipient_email: recipientEmail,
        subject,
        body,
        status: 'sending'
      })
      .select()
      .single();

    if (trackingError) {
      console.error('Failed to create tracking record:', trackingError);
      throw new Error('Failed to create tracking record');
    }

    const trackingId = trackingRecord.tracking_id;
    const trackingPixelUrl = `${Deno.env.get("SUPABASE_URL")}/functions/v1/track-email?t=${trackingId}&a=open`;
    
    // Convert plain text body to HTML with tracking pixel
    const htmlBody = `
      <!DOCTYPE html>
      <html>
      <head>
        <meta charset="utf-8">
        <style>
          body { font-family: Arial, sans-serif; line-height: 1.6; color: #333; }
          .signature { margin-top: 30px; padding-top: 20px; border-top: 1px solid #eee; }
          .signature-name { font-weight: bold; color: #1a1a2e; }
          .signature-company { color: #666; }
        </style>
      </head>
      <body>
        ${body.split('\n').map(line => `<p>${esc(line) || '&nbsp;'}</p>`).join('')}
        <div class="signature">
          <p class="signature-name">Faith and Harmony LLC</p>
          <p class="signature-company">Professional Aerial Photography Services</p>
          <p><a href="https://faithandharmonyllc.com?ref=${trackingId}">faithandharmonyllc.com</a></p>
        </div>
        <img src="${trackingPixelUrl}" width="1" height="1" style="display:none;" alt="" />
      </body>
      </html>
    `;

    let emailId: string;
    try {
      emailId = await deps.sendMail({
        from: 'Faith and Harmony <info@faithandharmonyllc.com>',
        to: recipientEmail,
        subject: subjectLine(subject),
        html: htmlBody,
      });
    } catch (sendError) {
      await supabase
        .from('email_tracking')
        .update({
          status: 'failed',
          error_message: sendError instanceof Error ? sendError.message : String(sendError),
        })
        .eq('id', trackingRecord.id);
      throw sendError;
    }

    // Update tracking record as sent
    await supabase
      .from('email_tracking')
      .update({ status: 'sent' })
      .eq('id', trackingRecord.id);

    // Log outreach
    await supabase
      .from('outreach_log')
      .insert({
        lead_id: leadId,
        contact_method: 'email',
        outcome: 'sent',
        notes: `Sent AI-drafted email: "${subject}"`
      });

    return json(200, { success: true, trackingId, emailId });
  } catch (error: unknown) {
    console.error("send-tracked-email failed:", error instanceof Error ? error.message : error);
    return json(500, { error: "Email could not be sent" });
  }
}
