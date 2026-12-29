import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.0";
import { handleParseOffer } from "./handler.ts";

Deno.serve((req) =>
  handleParseOffer(req, {
    secret: Deno.env.get("MARKETPLACE_PARSE_SECRET"),
    db: () => createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false, autoRefreshToken: false } }),
  })
);
