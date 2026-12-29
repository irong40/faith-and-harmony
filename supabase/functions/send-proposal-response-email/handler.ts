// Called from the customer's proposal page, which has no login. The approval
// token is the only input trusted: proposal, client, notes and the response
// itself are read from the database, never from the request.

import { corsHeaders, esc, isRecent, json, sendAll, subjectLine } from "../_shared/mail.ts";
import type { ServiceDeps } from "../_shared/service.ts";

// SAI Brand constants (matches sentinel-landing)
const SAI = {
  name: "Sentinel Aerial Inspections",
  tagline: "Professional Drone Services",
  email: "info@sentinelaerialinspections.com",
  website: "sentinelaerialinspections.com",
  orange: "#e85d26",
  orangeDark: "#c44a1a",
  dark950: "#0a0a0a",
  dark900: "#0f0f0f",
  dark800: "#1a1a1a",
  cream: "#f0ebe4",
  creamDim: "#d9d0c4",
};

const MAX_AGE_MS = 60 * 60 * 1000;
const RESPONSES = ["approved", "declined", "revision_requested"];

const getActionDetails = (action: string) => {
  switch (action) {
    case 'approved':
      return {
        emoji: '✅',
        label: 'Approved',
        color: '#22c55e',
        adminSubject: 'Proposal Approved',
        customerSubject: 'Your Proposal Has Been Approved',
        customerMessage: 'Thank you for approving our proposal! We\'re excited to get started on your project.',
        nextSteps: 'We\'ll be in touch within 24 hours to discuss the next steps and get your project underway.',
      };
    case 'declined':
      return {
        emoji: '❌',
        label: 'Declined',
        color: '#ef4444',
        adminSubject: 'Proposal Declined',
        customerSubject: 'Proposal Response Received',
        customerMessage: 'We\'ve received your response regarding our proposal.',
        nextSteps: 'Thank you for considering us. If your needs change in the future, we\'d be happy to help. Feel free to reach out anytime.',
      };
    case 'revision_requested':
      return {
        emoji: '📝',
        label: 'Revision Requested',
        color: '#f59e0b',
        adminSubject: 'Proposal Revision Requested',
        customerSubject: 'Your Revision Request Has Been Received',
        customerMessage: 'We\'ve received your request for changes to the proposal.',
        nextSteps: 'Our team will review your feedback and send an updated proposal within 48 hours.',
      };
    default:
      return {
        emoji: '📋',
        label: 'Updated',
        color: '#6b7280',
        adminSubject: 'Proposal Update',
        customerSubject: 'Proposal Update',
        customerMessage: 'Your proposal status has been updated.',
        nextSteps: 'We\'ll be in touch soon.',
      };
  }
};

export async function handleProposalResponseEmail(req: Request, deps: ServiceDeps): Promise<Response> {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });
  if (req.method !== "POST") return json(405, { error: "POST only" });
  try {
    const body = await req.json().catch(() => ({}));
    const token = body?.token ?? body?.proposal?.approval_token;
    if (typeof token !== "string" || token.length < 16 || token.length > 200) {
      return json(400, { error: "token required" });
    }

    const { data: proposal, error } = await deps.db
      .from("proposals")
      .select("id, proposal_number, title, total, status, customer_notes, updated_at, service_requests!inner(client_name, client_email)")
      .eq("approval_token", token)
      .maybeSingle();
    if (error) throw new Error(`proposal lookup: ${error.message}`);
    // One answer for every miss, so the reply says nothing about a token.
    if (
      !proposal?.service_requests?.client_email ||
      !RESPONSES.includes(proposal.status) ||
      !isRecent(proposal.updated_at, deps.now(), MAX_AGE_MS)
    ) {
      return json(404, { error: "No recent response for this proposal" });
    }
    const action: string = proposal.status;
    // The page saves notes only with these two; an approval can still carry old ones.
    const customerNotes: string | null = action === "approved" ? null : proposal.customer_notes;
    const client = {
      name: proposal.service_requests.client_name,
      email: proposal.service_requests.client_email,
    };
    // Same row, same response, same key: a replay sends nothing new.
    const key = `proposal-response/${proposal.id}/${action}/${proposal.updated_at}`;

    const actionDetails = getActionDetails(action);
    const timestamp = new Date(proposal.updated_at).toLocaleString('en-US', {
      dateStyle: 'full',
      timeStyle: 'short',
      timeZone: 'America/New_York',
    });

    // Send admin notification email
    const adminHtml = `
      <!DOCTYPE html>
      <html>
        <head>
          <meta charset="utf-8">
          <meta name="viewport" content="width=device-width, initial-scale=1.0">
        </head>
        <body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; margin: 0; padding: 0; background-color: #f9fafb;">
          <div style="max-width: 600px; margin: 0 auto; padding: 40px 20px;">
            <div style="background-color: ${SAI.dark950}; padding: 30px; text-align: center; border-radius: 8px 8px 0 0;">
              <h1 style="color: ${SAI.orange}; margin: 0; font-size: 24px;">${SAI.name}</h1>
              <p style="color: rgba(255,255,255,0.7); margin: 8px 0 0 0; font-size: 14px;">Proposal Response Notification</p>
            </div>

            <div style="background-color: white; padding: 30px; border-radius: 0 0 8px 8px; box-shadow: 0 2px 8px rgba(0,0,0,0.1);">
              <div style="text-align: center; margin-bottom: 24px;">
                <span style="font-size: 48px;">${actionDetails.emoji}</span>
                <h2 style="color: ${actionDetails.color}; margin: 12px 0 0 0;">${actionDetails.adminSubject}</h2>
              </div>

              <div style="background-color: #f3f4f6; padding: 20px; border-radius: 8px; margin-bottom: 24px;">
                <h3 style="margin: 0 0 12px 0; color: #374151;">Proposal Details</h3>
                <p style="margin: 6px 0; color: #6b7280;"><strong>Number:</strong> ${esc(proposal.proposal_number)}</p>
                <p style="margin: 6px 0; color: #6b7280;"><strong>Title:</strong> ${esc(proposal.title)}</p>
                <p style="margin: 6px 0; color: #6b7280;"><strong>Total:</strong> $${(proposal.total ?? 0).toLocaleString()}</p>
              </div>

              <div style="background-color: #f3f4f6; padding: 20px; border-radius: 8px; margin-bottom: 24px;">
                <h3 style="margin: 0 0 12px 0; color: #374151;">Client Information</h3>
                <p style="margin: 6px 0; color: #6b7280;"><strong>Name:</strong> ${esc(client.name)}</p>
                <p style="margin: 6px 0; color: #6b7280;"><strong>Email:</strong> ${esc(client.email)}</p>
              </div>

              ${customerNotes ? `
              <div style="background-color: #fef3c7; padding: 20px; border-radius: 8px; margin-bottom: 24px; border-left: 4px solid #f59e0b;">
                <h3 style="margin: 0 0 12px 0; color: #92400e;">Customer Notes</h3>
                <p style="margin: 0; color: #78350f; white-space: pre-wrap;">${esc(customerNotes)}</p>
              </div>
              ` : ''}

              <p style="color: #9ca3af; font-size: 12px; text-align: center; margin-top: 24px;">
                Action taken on ${timestamp}
              </p>
            </div>
          </div>
        </body>
      </html>
    `;

    // Send customer confirmation email
    const customerHtml = `
      <!DOCTYPE html>
      <html>
        <head>
          <meta charset="utf-8">
          <meta name="viewport" content="width=device-width, initial-scale=1.0">
        </head>
        <body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; margin: 0; padding: 0; background-color: #f9fafb;">
          <div style="max-width: 600px; margin: 0 auto; padding: 40px 20px;">
            <div style="background-color: ${SAI.dark950}; padding: 30px; text-align: center; border-radius: 8px 8px 0 0;">
              <h1 style="color: ${SAI.orange}; margin: 0; font-size: 24px;">${SAI.name}</h1>
              <p style="color: rgba(255,255,255,0.7); margin: 8px 0 0 0; font-size: 14px;">${SAI.tagline}</p>
            </div>

            <div style="background-color: white; padding: 30px; border-radius: 0 0 8px 8px; box-shadow: 0 2px 8px rgba(0,0,0,0.1);">
              <h2 style="color: #1f2937; margin: 0 0 16px 0;">Hello ${esc(client.name)},</h2>

              <p style="color: #4b5563; line-height: 1.6; margin-bottom: 24px;">
                ${actionDetails.customerMessage}
              </p>

              <div style="background-color: #f3f4f6; padding: 20px; border-radius: 8px; margin-bottom: 24px;">
                <p style="margin: 0 0 8px 0; color: #6b7280;"><strong>Proposal:</strong> ${esc(proposal.proposal_number)}</p>
                <p style="margin: 0; color: #6b7280;"><strong>Project:</strong> ${esc(proposal.title)}</p>
              </div>

              <div style="background-color: ${actionDetails.color}15; padding: 20px; border-radius: 8px; border-left: 4px solid ${actionDetails.color}; margin-bottom: 24px;">
                <h3 style="margin: 0 0 8px 0; color: #1f2937;">Next Steps</h3>
                <p style="margin: 0; color: #4b5563;">${actionDetails.nextSteps}</p>
              </div>

              <p style="color: #4b5563; line-height: 1.6;">
                If you have any questions, please don't hesitate to reach out.
              </p>

              <p style="color: #4b5563; margin-top: 24px;">
                Best regards,<br>
                <strong>The ${SAI.name} Team</strong>
              </p>
            </div>

            <div style="text-align: center; padding: 20px;">
              <p style="color: #9ca3af; font-size: 12px; margin: 0;">
                ${SAI.name} | ${SAI.email}
              </p>
              <p style="color: #d1d5db; font-size: 11px; margin: 8px 0 0 0;">
                \u00a9 ${new Date(proposal.updated_at).getFullYear()} ${SAI.name}. All rights reserved.
              </p>
            </div>
          </div>
        </body>
      </html>
    `;

    await sendAll(deps.sendMail, [
    // Admin notification
    {
      from: `Sentinel Aerial Inspections <${SAI.email}>`,
      to: SAI.email,
      idempotencyKey: `${key}/admin`,
      subject: subjectLine(`${actionDetails.emoji} ${actionDetails.adminSubject} - ${proposal.proposal_number}`),
      html: adminHtml,
    },
    // Customer confirmation
    {
      from: `Sentinel Aerial Inspections <${SAI.email}>`,
      to: client.email,
      idempotencyKey: `${key}/client`,
      subject: subjectLine(`${actionDetails.customerSubject} - ${proposal.proposal_number}`),
      html: customerHtml,
    },
    ]);

    return json(200, { success: true });
  } catch (error: unknown) {
    console.error("send-proposal-response-email failed:", error instanceof Error ? error.message : error);
    return json(500, { error: "Email could not be sent" });
  }
}
