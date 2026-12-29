import { handleNotificationEmail } from "./handler.ts";
import { serviceDeps } from "../_shared/service.ts";

Deno.serve((req) => handleNotificationEmail(req, serviceDeps()));
