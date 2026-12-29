import { createClient } from "https://esm.sh/@supabase/supabase-js@2.86.0";
import { handleMessageApi } from "./handler.ts";

// No stored session and no refresh timer: a function instance is short-lived.
const NO_SESSION = { auth: { persistSession: false, autoRefreshToken: false } };

Deno.serve((req) => {
  const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  return handleMessageApi(req, {
    db: createClient(supabaseUrl, serviceKey, NO_SESSION),
    // get-messages and mark-read: identity comes from the verified JWT only.
    getUser: async (token) => {
      if (!token) return null;
      const userClient = createClient(supabaseUrl, Deno.env.get("SUPABASE_ANON_KEY")!, {
        ...NO_SESSION,
        global: { headers: { Authorization: `Bearer ${token}` } },
      });
      const { data: { user }, error } = await userClient.auth.getUser();
      return error || !user ? null : user;
    },
    fetcher: fetch,
    supabaseUrl,
    serviceKey,
  });
});
