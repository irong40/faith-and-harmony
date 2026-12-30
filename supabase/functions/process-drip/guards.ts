// Checks that run before process-drip reads the database or sends mail.
import type { Authorize } from "../_shared/caller_auth.ts";

// ---------------------------------------------------------------------------
// Recipient: exactly one mailbox address.
// Same rule as isMailableAddress on fix/open-spend-functions-20261229
// (_shared/mail.ts there). Kept local so this branch does not edit _shared/mail.ts
// and collide with that branch; fold the two together once both are merged.
// It accepts what real mailboxes use (apostrophe, plus, ampersand, slash, accented
// letters) and refuses everything that could end a header or start a second
// address: space, tab, CR, LF, NEL, line and paragraph separators, angle brackets,
// comma, semicolon, colon, quotes, parentheses, brackets, backslash, a second @.
// ---------------------------------------------------------------------------
const LOCAL_CHAR = String.raw`[\p{L}\p{N}\p{M}!#$%&'*+/=?^_\x60{|}~-]`;
const LOCAL = new RegExp(`^${LOCAL_CHAR}+(?:\\.${LOCAL_CHAR}+)*$`, "u");
const LABEL = /^[\p{L}\p{N}\p{M}](?:[\p{L}\p{N}\p{M}-]*[\p{L}\p{N}\p{M}])?$/u;

export function isSingleAddress(value: unknown): value is string {
  if (typeof value !== "string" || value.length < 6 || value.length > 254) return false;
  const at = value.indexOf("@");
  if (at < 1 || at !== value.lastIndexOf("@")) return false;
  const local = value.slice(0, at), domain = value.slice(at + 1);
  if (local.length > 64 || domain.length > 253 || !LOCAL.test(local)) return false;
  const labels = domain.split(".");
  return labels.length >= 2 && labels.every((l) => l.length <= 63 && LABEL.test(l));
}

/** Reason written to scheduled_emails.skip_reason. Never contains the address. */
export const BAD_RECIPIENT_REASON = "Recipient is not exactly one valid email address";

// ---------------------------------------------------------------------------
// Caller: the service key, and nothing else.
// ---------------------------------------------------------------------------

/** Constant-time string comparison for bearer keys. */
export function sameKey(a: string, b: string): boolean {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

const MAX_TOKEN = 4096;

/**
 * process-drip mails clients and signs as the owner, so only a service-level key may
 * start it. Not a signed-in admin (unlike makeAuthorizer): n8n is the one caller.
 *
 * SUPABASE_SERVICE_ROLE_KEY inside a function can be the legacy JWT while n8n sends the
 * newer `sb_secret_` key, and the two strings differ. So a token that is not equal to a
 * trusted key is tried against the project's own Auth admin API (`probe`), which only a
 * service-level key of either form can pass. The anon key, a signed-in user's token and
 * garbage all fail it. The probe makes no change and runs before any database read or mail.
 */
export function makeDripAuthorizer(opts: {
  trustedKeys: Array<string | undefined | null>;
  probe: (token: string) => Promise<boolean>;
}): Authorize {
  const keys = opts.trustedKeys.filter((k): k is string => typeof k === "string" && k.length > 0);
  return async (req: Request) => {
    const header = req.headers.get("Authorization") ?? "";
    const match = header.trim().match(/^Bearer\s+(.+)$/i);
    if (!match) return { ok: false, status: 401, reason: "missing bearer token" };
    const token = match[1].trim();
    if (token.length > MAX_TOKEN) return { ok: false, status: 401, reason: "invalid token" };
    if (keys.some((k) => sameKey(token, k))) return { ok: true, caller: "pipeline" };
    try {
      if (await opts.probe(token)) return { ok: true, caller: "pipeline" };
    } catch (_e) {
      return { ok: false, status: 401, reason: "token check failed" };
    }
    return { ok: false, status: 401, reason: "invalid token" };
  };
}

/** The probe used in production: GET the Auth admin user list (one row) with the presented key. */
export function authAdminProbe(supabaseUrl: string, fetcher: typeof fetch = fetch) {
  return async (token: string): Promise<boolean> => {
    const res = await fetcher(`${supabaseUrl}/auth/v1/admin/users?page=1&per_page=1`, {
      method: "GET",
      headers: { apikey: token, Authorization: `Bearer ${token}` },
    });
    await res.body?.cancel();
    return res.status === 200;
  };
}
