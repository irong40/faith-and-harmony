import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.0";
import { resendTextSender } from "../_shared/mail.ts";
import { handleQuoteRequest } from "./handler.ts";

Deno.serve((req) => {
  const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  return handleQuoteRequest(req, {
    db: createClient(supabaseUrl, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } }),
    // Sender must be a verified Resend identity (info@faithandharmonyllc.com is). Null when the key is unset.
    sendText: resendTextSender(Deno.env.get("RESEND_API_KEY")),
    fetcher: fetch,
    supabaseUrl,
    serviceKey,
  });
});
