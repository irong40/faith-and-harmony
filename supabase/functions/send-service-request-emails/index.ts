import { handleServiceRequestEmails } from "./handler.ts";
import { serviceDeps } from "../_shared/service.ts";

Deno.serve((req) => handleServiceRequestEmails(req, serviceDeps()));
