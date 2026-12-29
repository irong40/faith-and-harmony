import { handleDocumentGenerator } from "./handler.ts";
import { serviceDeps } from "../_shared/service.ts";

Deno.serve((req) => handleDocumentGenerator(req, serviceDeps()));
