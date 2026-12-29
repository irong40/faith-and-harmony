import { handleProposalResponseEmail } from "./handler.ts";
import { serviceDeps } from "../_shared/service.ts";

Deno.serve((req) => handleProposalResponseEmail(req, serviceDeps()));
