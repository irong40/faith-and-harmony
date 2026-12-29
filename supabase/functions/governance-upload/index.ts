import { handleGovernanceUpload } from "./handler.ts";

Deno.serve((req) =>
  handleGovernanceUpload(req, {
    secret: Deno.env.get("GOVERNANCE_UPLOAD_SECRET"),
    supabaseUrl: Deno.env.get("SUPABASE_URL") ?? "",
    serviceKey: Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "",
    fetcher: fetch,
  })
);
