// Shared caller check for server-to-server + admin edge functions.
// Moved verbatim from drone-delivery-email/delivery.ts.

/** Who may trigger a delivery. See makeAuthorizer. */
export interface CallerCheck {
  ok: boolean;
  status?: number;
  reason?: string;
  caller?: string;
}
export type Authorize = (req: Request) => Promise<CallerCheck>;

/** Constant-time string comparison for bearer keys. */
function sameKey(a: string, b: string): boolean {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/**
 * The delivery function emails a client and, since the one-layout change, signs
 * a link to their private report. It runs with verify_jwt = false (callers
 * include server-to-server webhooks), so it authenticates here, before any
 * lookup, signing or sending:
 *   - a trusted pipeline key (the service-role key, used by square-webhook and
 *     the n8n delivery workflow, plus any key in DELIVERY_TRUSTED_KEYS), or
 *   - a signed-in user whom has_role() confirms is an admin (the CRM pages).
 * Anything else is refused.
 */
export function makeAuthorizer(opts: {
  trustedKeys: Array<string | undefined | null>;
  // deno-lint-ignore no-explicit-any
  getUser: (jwt: string) => Promise<{ data: { user: { id: string } | null } | null; error?: any }>;
  // deno-lint-ignore no-explicit-any
  isAdmin: (userId: string) => Promise<{ data: any; error?: any }>;
}): Authorize {
  const keys = opts.trustedKeys.filter((k): k is string => typeof k === "string" && k.length > 0);
  return async (req: Request) => {
    const header = req.headers.get("Authorization") ?? "";
    const match = /^Bearer\s+(.+)$/i.exec(header.trim());
    if (!match) return { ok: false, status: 401, reason: "missing bearer token" };
    const token = match[1].trim();
    if (keys.some((k) => sameKey(token, k))) return { ok: true, caller: "pipeline" };
    try {
      const { data, error } = await opts.getUser(token);
      const user = data?.user;
      if (error || !user) return { ok: false, status: 401, reason: "invalid token" };
      const role = await opts.isAdmin(user.id);
      if (role.error || role.data !== true) {
        return { ok: false, status: 403, reason: "admin role required" };
      }
      return { ok: true, caller: `admin:${user.id}` };
    } catch (_e) {
      return { ok: false, status: 401, reason: "token check failed" };
    }
  };
}
