import { handleTrackedEmail } from "./handler.ts";
import { serviceDeps } from "../_shared/service.ts";

Deno.serve((req) => handleTrackedEmail(req, serviceDeps()));
