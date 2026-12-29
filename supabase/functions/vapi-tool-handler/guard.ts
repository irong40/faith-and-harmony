// Who may call vapi-tool-handler. Vapi sends the shared secret with each tool call, either as
// the `x-vapi-secret` header (Vapi's server "secret" setting) or as `Authorization: Bearer <secret>`
// (a custom credential). Anything else, including the public anon key, is refused.

/** Tool calls in one request. Vapi sends one at a time or a few in parallel. */
export const MAX_TOOL_CALLS_PER_REQUEST = 5;
/** Customer lookups in one request. */
export const MAX_LOOKUPS_PER_REQUEST = 1;

function same(a: string, b: string): boolean {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export type VapiCheck = { ok: true } | { ok: false; status: number; reason: string };

export function callerIsVapi(req: Request, secret: string | undefined): VapiCheck {
  if (!secret) return { ok: false, status: 503, reason: "not configured" };
  const header = req.headers.get("x-vapi-secret") ?? "";
  const bearer = /^Bearer\s+(.+)$/i.exec((req.headers.get("Authorization") ?? "").trim())?.[1]?.trim() ?? "";
  if (same(header, secret) || same(bearer, secret)) return { ok: true };
  return { ok: false, status: 401, reason: "unauthorized" };
}
