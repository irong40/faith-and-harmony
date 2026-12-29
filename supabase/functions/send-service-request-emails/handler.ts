import { corsHeaders, esc, json, subjectLine } from "../_shared/mail.ts";
import type { ServiceDeps } from "../_shared/service.ts";

interface ServiceRequestEmailData {
  clientName: string;
  clientEmail: string;
  clientPhone: string;
  preferredContactMethod: string;
  serviceName: string;
  projectTitle?: string;
  projectDescription: string;
  budgetRange?: string;
  targetStartDate?: string;
  targetEndDate?: string;
  metadata?: Record<string, any>;
}

export async function handleServiceRequestEmails(req: Request, deps: ServiceDeps): Promise<Response> {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });
  if (req.method !== "POST") return json(405, { error: "POST only" });
  const caller = await deps.authorize(req);
  if (!caller.ok) return json(caller.status ?? 401, { error: caller.reason });
  try {
    const data: ServiceRequestEmailData = await req.json();

    // Format metadata for display
    const formatMetadata = (metadata: Record<string, any> | undefined): string => {
      if (!metadata || Object.keys(metadata).length === 0) return "No additional details provided";
      
      return Object.entries(metadata)
        .filter(([_, value]) => value !== null && value !== undefined && value !== '')
        .map(([key, value]) => {
          const formattedKey = key.replace(/([A-Z])/g, ' $1').replace(/^./, str => str.toUpperCase());
          const formattedValue = Array.isArray(value) ? value.join(', ') : String(value);
          return `<li><strong>${esc(formattedKey)}:</strong> ${esc(formattedValue)}</li>`;
        })
        .join('');
    };

    // Send confirmation to client
    await deps.sendMail({
      from: "Faith and Harmony <info@faithandharmonyllc.com>",
      to: data.clientEmail,
      subject: subjectLine(`We Received Your Service Request - ${data.serviceName}`),
      html: `
        <!DOCTYPE html>
        <html>
        <head>
          <style>
            body { font-family: 'Segoe UI', Tahoma, Geneva, Verdana, sans-serif; line-height: 1.6; color: #2b0a3d; }
            .container { max-width: 600px; margin: 0 auto; padding: 20px; }
            .header { background: #2b0a3d; color: #dfae62; padding: 30px; text-align: center; border-radius: 10px 10px 0 0; }
            .header h1 { margin: 0; font-size: 24px; }
            .content { background: #fff; padding: 30px; border: 1px solid #eae3d9; }
            .highlight { background: #eae3d9; padding: 20px; border-radius: 8px; margin: 20px 0; }
            .footer { background: #eae3d9; padding: 20px; text-align: center; border-radius: 0 0 10px 10px; font-size: 14px; }
            .gold { color: #dfae62; }
          </style>
        </head>
        <body>
          <div class="container">
            <div class="header">
              <h1>Faith and Harmony LLC</h1>
              <p class="gold">Rooted in Purpose, Driven by Service</p>
            </div>
            <div class="content">
              <h2>Thank you, ${esc(data.clientName)}!</h2>
              <p>We've received your request for <strong>${esc(data.serviceName)}</strong> and are excited to learn more about your project.</p>
              
              <div class="highlight">
                <h3 style="margin-top: 0;">What Happens Next?</h3>
                <ol>
                  <li>We'll review your request within 24-48 hours</li>
                  <li>We'll reach out via your preferred method: <strong>${esc(data.preferredContactMethod)}</strong></li>
                  <li>We'll schedule a discovery call to discuss your project in detail</li>
                </ol>
              </div>

              <h3>Your Request Summary:</h3>
              <ul>
                <li><strong>Service:</strong> ${esc(data.serviceName)}</li>
                ${data.projectTitle ? `<li><strong>Project Title:</strong> ${esc(data.projectTitle)}</li>` : ''}
                ${data.budgetRange ? `<li><strong>Budget Range:</strong> ${esc(data.budgetRange)}</li>` : ''}
                ${data.targetStartDate ? `<li><strong>Target Start:</strong> ${esc(data.targetStartDate)}</li>` : ''}
              </ul>

              <p>If you have any questions before we reach out, feel free to reply to this email.</p>
              
              <p>Best regards,<br><strong>The Faith and Harmony Team</strong></p>
            </div>
            <div class="footer">
              <p>&copy; 2025 Faith and Harmony LLC. All rights reserved.</p>
              <p>info@faithandharmonyllc.com</p>
            </div>
          </div>
        </body>
        </html>
      `,
    });

    // Send notification to admin
    await deps.sendMail({
      from: "Faith and Harmony <info@faithandharmonyllc.com>",
      to: "info@faithandharmonyllc.com",
      subject: subjectLine(`🔔 New Service Request: ${data.serviceName} from ${data.clientName}`),
      html: `
        <!DOCTYPE html>
        <html>
        <head>
          <style>
            body { font-family: 'Segoe UI', Tahoma, Geneva, Verdana, sans-serif; line-height: 1.6; color: #333; }
            .container { max-width: 700px; margin: 0 auto; padding: 20px; }
            .header { background: #2b0a3d; color: #dfae62; padding: 20px; border-radius: 10px 10px 0 0; }
            .content { background: #fff; padding: 30px; border: 1px solid #ddd; }
            .section { margin-bottom: 25px; padding-bottom: 20px; border-bottom: 1px solid #eee; }
            .section:last-child { border-bottom: none; }
            .label { font-weight: bold; color: #2b0a3d; }
            .value { margin-top: 5px; }
            .highlight { background: #f9f9f9; padding: 15px; border-radius: 8px; border-left: 4px solid #dfae62; }
            ul { margin: 10px 0; padding-left: 20px; }
          </style>
        </head>
        <body>
          <div class="container">
            <div class="header">
              <h1>🔔 New Service Request</h1>
            </div>
            <div class="content">
              <div class="section">
                <h2>Contact Information</h2>
                <p><span class="label">Name:</span> ${esc(data.clientName)}</p>
                <p><span class="label">Email:</span> <a href="mailto:${esc(data.clientEmail)}">${esc(data.clientEmail)}</a></p>
                <p><span class="label">Phone:</span> <a href="tel:${esc(data.clientPhone)}">${esc(data.clientPhone)}</a></p>
                <p><span class="label">Preferred Contact:</span> ${esc(data.preferredContactMethod)}</p>
              </div>

              <div class="section">
                <h2>Service Details</h2>
                <p><span class="label">Service:</span> ${esc(data.serviceName)}</p>
                ${data.projectTitle ? `<p><span class="label">Project Title:</span> ${esc(data.projectTitle)}</p>` : ''}
                <div class="highlight">
                  <p class="label">Project Description:</p>
                  <p>${esc(data.projectDescription)}</p>
                </div>
              </div>

              <div class="section">
                <h2>Timeline & Budget</h2>
                <p><span class="label">Budget Range:</span> ${esc(data.budgetRange || 'Not specified')}</p>
                <p><span class="label">Target Start:</span> ${esc(data.targetStartDate || 'Not specified')}</p>
                <p><span class="label">Target Completion:</span> ${esc(data.targetEndDate || 'Not specified')}</p>
              </div>

              ${data.metadata && Object.keys(data.metadata).length > 0 ? `
              <div class="section">
                <h2>Service-Specific Details</h2>
                <ul>
                  ${formatMetadata(data.metadata)}
                </ul>
              </div>
              ` : ''}
            </div>
          </div>
        </body>
        </html>
      `,
    });

    return json(200, { success: true });
  } catch (error: unknown) {
    console.error("send-service-request-emails failed:", error instanceof Error ? error.message : error);
    return json(500, { error: "Email could not be sent" });
  }
}
