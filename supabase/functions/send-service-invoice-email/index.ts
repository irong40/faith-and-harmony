import { handleServiceInvoiceEmail } from "./handler.ts";
import { serviceDeps } from "../_shared/service.ts";

Deno.serve((req) => handleServiceInvoiceEmail(req, serviceDeps()));
