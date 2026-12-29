import { handleMessageNotification } from "./handler.ts";
import { serviceDeps } from "../_shared/service.ts";

Deno.serve((req) => handleMessageNotification(req, serviceDeps()));
