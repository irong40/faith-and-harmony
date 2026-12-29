import { handleGenerateProposal } from "./handler.ts";
import { serviceDeps } from "../_shared/service.ts";

Deno.serve((req) =>
  handleGenerateProposal(req, {
    authorize: serviceDeps().authorize,
    fetcher: fetch,
    apiKey: Deno.env.get("ANTHROPIC_API_KEY"),
  })
);
