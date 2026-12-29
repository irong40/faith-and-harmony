// Wiring shared by the mail functions: service client, caller check, Resend.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.86.0";
import { type Authorize, makeAuthorizer } from "./caller_auth.ts";
import { resendSender, type SendMail } from "./mail.ts";

// deno-lint-ignore no-explicit-any
export type Db = any;

export interface ServiceDeps {
  db: Db;
  authorize: Authorize;
  sendMail: SendMail;
  now: () => Date;
}

export function serviceDeps(): ServiceDeps {
  const url = Deno.env.get("SUPABASE_URL");
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!url || !serviceKey) throw new Error("Supabase environment is incomplete");
  const db = createClient(url, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  return {
    db,
    authorize: makeAuthorizer({
      trustedKeys: [serviceKey],
      getUser: (jwt) => db.auth.getUser(jwt),
      isAdmin: async (userId) => await db.rpc("has_role", { _user_id: userId, _role: "admin" }),
    }),
    sendMail: resendSender(Deno.env.get("RESEND_API_KEY")),
    now: () => new Date(),
  };
}
