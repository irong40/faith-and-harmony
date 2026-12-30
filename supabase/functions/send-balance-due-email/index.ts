import { createClient } from "https://esm.sh/@supabase/supabase-js@2.86.0";
import { resendRefusal } from "../_shared/mail_reason.ts";
import { handleBalanceDue } from "./handler.ts";

// verify_jwt stays true (as live). The only caller is create-balance-invoice, with the service key,
// and handler.ts accepts nothing else.
async function send(mail: { from: string; to: string; subject: string; html: string; idempotencyKey: string }): Promise<string> {
  const key = Deno.env.get("RESEND_API_KEY");
  if (!key) throw new Error("RESEND_API_KEY not configured");
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", "Idempotency-Key": mail.idempotencyKey },
    body: JSON.stringify({ from: mail.from, to: [mail.to], subject: mail.subject, html: mail.html }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data?.id) throw resendRefusal(res.status, data);
  return data.id;
}

Deno.serve((req) => {
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  const db = createClient(Deno.env.get("SUPABASE_URL")!, serviceKey ?? "", { auth: { persistSession: false, autoRefreshToken: false } });
  return handleBalanceDue(req, { serviceKey, db, send });
});
