import { handleGenerateLeads } from "./handler.ts";
import { serviceDeps } from "../_shared/service.ts";

Deno.serve((req) => {
  const deps = serviceDeps();
  return handleGenerateLeads(req, {
    db: deps.db,
    authorize: deps.authorize,
    fetcher: fetch,
    now: deps.now,
    serperApiKey: Deno.env.get("SERPER_API_KEY"),
    hunterApiKey: Deno.env.get("HUNTER_API_KEY"),
    anthropicApiKey: Deno.env.get("ANTHROPIC_API_KEY"),
  });
});
