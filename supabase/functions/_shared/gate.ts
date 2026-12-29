// Caller gate for the public (verify_jwt = false) functions that spend money or
// write data. Only the service-role key or a signed-in admin passes. The public
// anon key is a valid JWT but not a user, so it is refused (401), and a signed-in
// non-admin is refused (403). Fails closed: any error while checking refuses.
import { type Authorize } from "./caller_auth.ts";
import { json } from "./mail.ts";

/** Id of the signed-in admin, or null for the service key. `caller` comes from makeAuthorizer. */
export function adminIdOf(caller: string | undefined): string | null {
  return caller?.startsWith("admin:") ? caller.slice("admin:".length) : null;
}

/** Returns a refusal Response, or the caller label when the request may go on. */
export async function requireCaller(
  req: Request,
  authorize: Authorize,
): Promise<{ ok: true; caller: string } | { ok: false; response: Response }> {
  try {
    const check = await authorize(req);
    if (check.ok && check.caller) return { ok: true, caller: check.caller };
    return { ok: false, response: json(check.status ?? 401, { error: check.reason ?? "not allowed" }) };
  } catch (_e) {
    return { ok: false, response: json(401, { error: "caller check failed" }) };
  }
}
