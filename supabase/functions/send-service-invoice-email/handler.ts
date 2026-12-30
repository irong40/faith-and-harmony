import { corsHeaders, esc, isUuid, json, subjectLine } from "../_shared/mail.ts";
import { requireCaller } from "../_shared/gate.ts";
import type { ServiceDeps } from "../_shared/service.ts";

interface LineItem {
  description: string;
  quantity?: number;
  unit_price?: number;
  amount: number;
}

export async function handleServiceInvoiceEmail(req: Request, deps: ServiceDeps): Promise<Response> {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });
  if (req.method !== "POST") return json(405, { error: "POST only" });
  // Only the service key or a signed-in admin. This used to be open: anyone with an
  // invoice id could make us re-send that invoice.
  const caller = await requireCaller(req, deps.authorize);
  if (!caller.ok) return caller.response;

  try {
    const { invoiceId } = await req.json();
    if (!isUuid(invoiceId)) return json(400, { error: "invoiceId must be an invoice id" });

    // Fetch invoice with customer data
    const { data: invoice, error: invoiceError } = await deps.db
      .from("invoices")
      .select(`
        *,
        customers (name, email, company_name)
      `)
      .eq("id", invoiceId)
      .single();

    if (invoiceError || !invoice) return json(404, { error: "Invoice not found" });

    const customerEmail = invoice.customers?.email;
    const customerName = invoice.customers?.name || "Valued Customer";

    if (!customerEmail) return json(400, { error: "Customer email not found" });

    const baseUrl = Deno.env.get("SITE_URL") || "https://faithandharmonyllc.com";
    const invoiceUrl = `${baseUrl}/invoice/${encodeURIComponent(String(invoice.view_token))}`;

    const formatDate = (dateStr: string) => {
      return new Date(dateStr).toLocaleDateString("en-US", {
        year: "numeric",
        month: "long",
        day: "numeric",
      });
    };

    const formatCurrency = (amount: number) => {
      return new Intl.NumberFormat("en-US", {
        style: "currency",
        currency: "USD",
      }).format(amount);
    };

    const lineItems = (invoice.line_items as LineItem[]) || [];
    const lineItemsHtml = lineItems
      .map(
        (item) => `
        <tr>
          <td style="padding: 12px; border-bottom: 1px solid #e5e7eb;">${esc(item.description)}</td>
          <td style="padding: 12px; border-bottom: 1px solid #e5e7eb; text-align: right;">${esc(formatCurrency(item.amount))}</td>
        </tr>
      `
      )
      .join("");

    const emailHtml = `
      <!DOCTYPE html>
      <html>
      <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
      </head>
      <body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; margin: 0; padding: 0; background-color: #f3f4f6;">
        <div style="max-width: 600px; margin: 0 auto; background-color: white;">
          <!-- Header -->
          <div style="background-color: #7c3aed; padding: 24px; text-align: center;">
            <h1 style="color: white; margin: 0; font-size: 24px;">Faith and Harmony LLC</h1>
          </div>
          
          <!-- Content -->
          <div style="padding: 32px;">
            <h2 style="color: #1f2937; margin: 0 0 16px 0;">Invoice ${esc(invoice.invoice_number)}</h2>
            
            <p style="color: #4b5563; line-height: 1.6;">
              Hello ${esc(customerName)},
            </p>
            
            <p style="color: #4b5563; line-height: 1.6;">
              Please find your invoice details below. Payment is due by <strong>${esc(formatDate(invoice.due_date))}</strong>.
            </p>
            
            <!-- Invoice Summary -->
            <div style="background-color: #f9fafb; border-radius: 8px; padding: 24px; margin: 24px 0;">
              <table style="width: 100%; border-collapse: collapse;">
                <thead>
                  <tr>
                    <th style="padding: 12px; text-align: left; border-bottom: 2px solid #e5e7eb; color: #6b7280; font-weight: 600;">Description</th>
                    <th style="padding: 12px; text-align: right; border-bottom: 2px solid #e5e7eb; color: #6b7280; font-weight: 600;">Amount</th>
                  </tr>
                </thead>
                <tbody>
                  ${lineItemsHtml}
                </tbody>
                <tfoot>
                  <tr>
                    <td style="padding: 12px; font-weight: 600;">Subtotal</td>
                    <td style="padding: 12px; text-align: right;">${esc(formatCurrency(invoice.subtotal))}</td>
                  </tr>
                  ${
                    invoice.discount > 0
                      ? `
                  <tr>
                    <td style="padding: 12px; color: #059669;">Discount</td>
                    <td style="padding: 12px; text-align: right; color: #059669;">-${esc(formatCurrency(invoice.discount))}</td>
                  </tr>
                  `
                      : ""
                  }
                  <tr style="background-color: #7c3aed;">
                    <td style="padding: 16px; font-weight: bold; color: white; font-size: 18px;">Total Due</td>
                    <td style="padding: 16px; text-align: right; font-weight: bold; color: white; font-size: 18px;">${esc(formatCurrency(invoice.total))}</td>
                  </tr>
                </tfoot>
              </table>
            </div>
            
            ${
              invoice.payment_terms
                ? `
            <div style="margin: 24px 0;">
              <h3 style="color: #1f2937; margin: 0 0 8px 0; font-size: 14px;">Payment Terms</h3>
              <p style="color: #4b5563; margin: 0; line-height: 1.6;">${esc(invoice.payment_terms)}</p>
            </div>
            `
                : ""
            }
            
            <!-- CTA Button -->
            <div style="text-align: center; margin: 32px 0;">
              <a href="${esc(invoiceUrl)}" style="display: inline-block; background-color: #7c3aed; color: white; text-decoration: none; padding: 16px 32px; border-radius: 8px; font-weight: 600;">View Invoice & Pay Online</a>
            </div>
            
            <!-- Payment Options -->
            <div style="border-top: 1px solid #e5e7eb; padding-top: 24px; margin-top: 24px;">
              <h3 style="color: #1f2937; margin: 0 0 16px 0;">Payment Options</h3>
              <p style="color: #4b5563; margin: 0 0 8px 0;"><strong>PayPal:</strong> paypal.me/faithharmonyllc</p>
              <p style="color: #4b5563; margin: 0 0 8px 0;"><strong>Cash App:</strong> $FaithHarmonyLLC</p>
              <p style="color: #6b7280; font-size: 14px; margin-top: 16px;">
                Please include <strong>${esc(invoice.invoice_number)}</strong> as the payment reference.
              </p>
            </div>
          </div>
          
          <!-- Footer -->
          <div style="background-color: #f9fafb; padding: 24px; text-align: center; border-top: 1px solid #e5e7eb;">
            <p style="color: #6b7280; margin: 0; font-size: 14px;">
              Faith and Harmony LLC<br>
              Virginia Beach, VA<br>
              info@faithandharmonyllc.com
            </p>
          </div>
        </div>
      </body>
      </html>
    `;

    let emailId: string;
    try {
      emailId = await deps.sendMail({
        from: "Faith and Harmony <invoices@faithandharmonyllc.com>",
        to: customerEmail,
        subject: subjectLine(`Invoice ${invoice.invoice_number} - ${formatCurrency(invoice.total)} Due`),
        html: emailHtml,
      });
    } catch (error) {
      console.error("Error sending invoice email:", error instanceof Error ? error.message : "mail refused");
      return json(500, { error: "The invoice email could not be sent" });
    }

    console.log("Invoice email sent");
    return json(200, { success: true, emailId });
  } catch (error: unknown) {
    console.error("Error sending invoice email:", error instanceof Error ? error.name : "unknown");
    return json(500, { error: "Could not send the invoice email" });
  }
}
