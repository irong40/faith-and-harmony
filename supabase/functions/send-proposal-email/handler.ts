import { corsHeaders, esc, json, subjectLine } from "../_shared/mail.ts";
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

interface ProposalEmailRequest {
  proposal: {
    proposal_number: string;
    title: string;
    total: number;
    valid_until: string;
    approval_token: string;
  };
  client: {
    name: string;
    email: string;
    company_name?: string;
  };
  deliverables: Array<{ name: string; description: string }>;
}

// The proposal page lives only on these hosts. The caller's Origin header picks
// one of them; anything else gets the default.
const PROPOSAL_ORIGINS = [
  "https://www.faithandharmonyllc.com",
  "https://faithandharmonyllc.com",
  "https://trestle.sentinelaerialinspections.com",
];

export async function handleProposalEmail(req: Request, deps: ServiceDeps): Promise<Response> {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });
  if (req.method !== "POST") return json(405, { error: "POST only" });
  const caller = await deps.authorize(req);
  if (!caller.ok) return json(caller.status ?? 401, { error: caller.reason });
  try {
    const { proposal, client, deliverables }: ProposalEmailRequest = await req.json();

    const requested = req.headers.get("origin") ?? "";
    const origin = PROPOSAL_ORIGINS.includes(requested) ? requested : PROPOSAL_ORIGINS[0];
    const proposalUrl = `${origin}/proposal/${encodeURIComponent(proposal.approval_token)}`;

    const deliverablesHtml = deliverables
      .map(d => `<li style="margin-bottom: 8px;"><strong>${esc(d.name)}</strong>: ${esc(d.description)}</li>`)
      .join("");

    const emailHtml = `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
</head>
<body style="margin: 0; padding: 0; font-family: 'Segoe UI', Tahoma, Geneva, Verdana, sans-serif; background-color: #f5f5f5;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background-color: #f5f5f5; padding: 40px 20px;">
    <tr>
      <td align="center">
        <table width="600" cellpadding="0" cellspacing="0" style="background-color: #ffffff; border-radius: 8px; overflow: hidden; box-shadow: 0 4px 6px rgba(0,0,0,0.1);">
          <!-- Header -->
          <tr>
            <td style="background: ${SAI.dark950}; padding: 40px 40px 30px; text-align: center;">
              <h1 style="color: ${SAI.orange}; margin: 0; font-size: 28px; font-weight: 700;">${SAI.name}</h1>
              <p style="color: ${SAI.cream}; margin: 10px 0 0; font-size: 14px; opacity: 0.9;">${SAI.tagline}</p>
            </td>
          </tr>

          <!-- Content -->
          <tr>
            <td style="padding: 40px;">
              <h2 style="color: ${SAI.dark800}; margin: 0 0 20px; font-size: 24px;">Your Proposal is Ready</h2>

              <p style="color: #333; font-size: 16px; line-height: 1.6; margin: 0 0 20px;">
                Dear ${esc(client.name)},
              </p>

              <p style="color: #333; font-size: 16px; line-height: 1.6; margin: 0 0 20px;">
                Thank you for your interest in working with ${SAI.name}. We're excited to present our proposal for your project.
              </p>

              <!-- Proposal Summary Box -->
              <table width="100%" cellpadding="0" cellspacing="0" style="background-color: #fdf6f3; border-radius: 8px; margin: 25px 0;">
                <tr>
                  <td style="padding: 25px;">
                    <p style="margin: 0 0 8px; color: #666; font-size: 12px; text-transform: uppercase; letter-spacing: 1px;">Proposal</p>
                    <h3 style="margin: 0 0 15px; color: ${SAI.dark800}; font-size: 20px;">${esc(proposal.title)}</h3>
                    <table width="100%" cellpadding="0" cellspacing="0">
                      <tr>
                        <td style="color: #666; font-size: 14px; padding: 5px 0;">Proposal #:</td>
                        <td style="color: #333; font-size: 14px; padding: 5px 0; text-align: right; font-weight: 600;">${esc(proposal.proposal_number)}</td>
                      </tr>
                      <tr>
                        <td style="color: #666; font-size: 14px; padding: 5px 0;">Total:</td>
                        <td style="color: ${SAI.orange}; font-size: 18px; padding: 5px 0; text-align: right; font-weight: 700;">$${proposal.total.toLocaleString()}</td>
                      </tr>
                      <tr>
                        <td style="color: #666; font-size: 14px; padding: 5px 0;">Valid Until:</td>
                        <td style="color: #333; font-size: 14px; padding: 5px 0; text-align: right;">${new Date(proposal.valid_until).toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' })}</td>
                      </tr>
                    </table>
                  </td>
                </tr>
              </table>

              <!-- Deliverables -->
              <h4 style="color: ${SAI.dark800}; margin: 25px 0 15px; font-size: 16px;">What's Included:</h4>
              <ul style="color: #333; font-size: 14px; line-height: 1.6; padding-left: 20px; margin: 0 0 25px;">
                ${deliverablesHtml}
              </ul>

              <!-- CTA Button -->
              <table width="100%" cellpadding="0" cellspacing="0">
                <tr>
                  <td align="center" style="padding: 20px 0;">
                    <a href="${proposalUrl}" style="display: inline-block; background: linear-gradient(135deg, ${SAI.orange} 0%, ${SAI.orangeDark} 100%); color: #ffffff; text-decoration: none; padding: 16px 40px; border-radius: 8px; font-size: 16px; font-weight: 700; text-transform: uppercase; letter-spacing: 1px;">View Full Proposal</a>
                  </td>
                </tr>
              </table>

              <p style="color: #666; font-size: 14px; line-height: 1.6; margin: 20px 0 0; text-align: center;">
                Click the button above to view the complete proposal, including detailed scope of work, terms, and approval options.
              </p>
            </td>
          </tr>

          <!-- Footer -->
          <tr>
            <td style="background-color: ${SAI.dark950}; padding: 30px 40px; text-align: center;">
              <p style="color: ${SAI.orange}; margin: 0 0 10px; font-size: 14px; font-weight: 600;">${SAI.name}</p>
              <p style="color: #ffffff; margin: 0 0 5px; font-size: 12px; opacity: 0.8;">${SAI.email}</p>
              <p style="color: #ffffff; margin: 0; font-size: 12px; opacity: 0.6;">\u00a9 ${new Date().getFullYear()} ${SAI.name}. All rights reserved.</p>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>
    `;

    await deps.sendMail({
      from: `Sentinel Aerial Inspections <${SAI.email}>`,
      to: client.email,
      subject: subjectLine(`Your Proposal: ${proposal.title} (${proposal.proposal_number})`),
      html: emailHtml,
    });

    // Our own copy. The client already has the proposal, so a refused copy is
    // logged, not returned: an error here makes the admin page send it again.
    await deps.sendMail({
      from: `Sentinel Aerial Inspections <${SAI.email}>`,
      to: SAI.email,
      subject: subjectLine(`Proposal Sent: ${proposal.proposal_number} - ${client.name}`),
      html: `
        <h2>Proposal Sent</h2>
        <p><strong>Proposal:</strong> ${esc(proposal.proposal_number)}</p>
        <p><strong>Client:</strong> ${esc(client.name)} (${esc(client.email)})</p>
        <p><strong>Title:</strong> ${esc(proposal.title)}</p>
        <p><strong>Total:</strong> $${proposal.total.toLocaleString()}</p>
        <p><strong>Valid Until:</strong> ${esc(proposal.valid_until)}</p>
      `,
    }).catch((error) => console.error("send-proposal-email admin copy failed:", error instanceof Error ? error.message : error));

    return json(200, { success: true });
  } catch (error: unknown) {
    console.error("send-proposal-email failed:", error instanceof Error ? error.message : error);
    return json(500, { error: "Email could not be sent" });
  }
}
