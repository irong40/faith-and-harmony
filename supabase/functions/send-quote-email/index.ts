import { createClient } from "https://esm.sh/@supabase/supabase-js@2.86.0";
import { makeAuthorizer } from "../_shared/caller_auth.ts";
import { resendRefusal } from "../_shared/mail_reason.ts";
import { handleSendQuote } from "./handler.ts";

// verify_jwt stays true (as live). The gateway only proves a token is valid, and the public key is one,
// so handler.ts checks for a signed-in admin. No service key is trusted: the only caller is the CRM page.
function deps() {
  const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const authorize = makeAuthorizer({
    trustedKeys: [],
    getUser: (jwt) => db.auth.getUser(jwt),
    isAdmin: async (userId) => await db.rpc("has_role", { _user_id: userId, _role: "admin" }),
  });
  return { authorize, db, send };
}

async function send(mail: { from: string; to: string; replyTo: string; subject: string; html: string }): Promise<string> {
  const key = Deno.env.get("RESEND_API_KEY");
  if (!key) throw new Error("RESEND_API_KEY not configured");
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({ from: mail.from, to: [mail.to], reply_to: mail.replyTo, subject: mail.subject, html: mail.html }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data?.id) throw resendRefusal(res.status, data);
  return data.id;
}

Deno.serve((req) => handleSendQuote(req, deps()));
