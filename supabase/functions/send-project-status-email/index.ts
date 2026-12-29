import { handleProjectStatusEmail } from "./handler.ts";
import { serviceDeps } from "../_shared/service.ts";

Deno.serve((req) => handleProjectStatusEmail(req, serviceDeps()));
