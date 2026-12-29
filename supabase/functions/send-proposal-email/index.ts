import { handleProposalEmail } from "./handler.ts";
import { serviceDeps } from "../_shared/service.ts";

Deno.serve((req) => handleProposalEmail(req, serviceDeps()));
