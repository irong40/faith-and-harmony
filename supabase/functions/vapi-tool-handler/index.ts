import { handleVapiRequest } from "./handler.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

Deno.serve((req) =>
  handleVapiRequest(req, {
    secret: Deno.env.get("VAPI_TOOL_SECRET"),
    db: () => createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false, autoRefreshToken: false } }),
  })
);
