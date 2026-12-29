import { createClient } from "https://esm.sh/@supabase/supabase-js@2.86.0";
import { resendSender } from "../_shared/mail.ts";
import { handleQuoteConfirmation } from "./handler.ts";

// verify_jwt stays true (as live): the Sentinel site calls with the public anon key, so the
// gateway check is not a gate. The handler's row lookup, fixed text and limits are.
Deno.serve((req) =>
  handleQuoteConfirmation(req, {
    db: createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
      auth: { persistSession: false, autoRefreshToken: false },
    }),
    sendMail: resendSender(Deno.env.get("RESEND_API_KEY")),
    now: () => new Date(),
  })
);
