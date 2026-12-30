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
const SECRET_PREFIX = "sb_secret_";
const PUBLISHABLE_PREFIX = "sb_publishable_";

/**
 * The server runtime's registered secret keys: SUPABASE_SECRET_KEYS is a JSON object of
 * key name to `sb_secret_...` value. Only string values that start with `sb_secret_`,
 * carry something after it and have no surrounding whitespace are kept. A missing,
 * empty or malformed variable gives []. Same rule as parseRuntimeSecretKeys in
 * inspection-review (kept local: that file is not in this function's bundle).
 */
export function parseSecretKeys(value: string | null | undefined): string[] {
  try {
    const keys: unknown = JSON.parse(value ?? "");
    if (!keys || typeof keys !== "object" || Array.isArray(keys)) return [];
    return Object.values(keys).filter((key): key is string =>
      typeof key === "string" && key.startsWith(SECRET_PREFIX) &&
      key.length > SECRET_PREFIX.length && key.trim() === key
    );
  } catch (_e) {
    return [];
  }
}

/**
 * process-drip mails clients and signs as the owner, so only a service-level key may
 * start it. Not a signed-in admin (unlike makeAuthorizer): n8n is the one caller.
 *
 * The caller is accepted when a key it presents equals, in constant time, the
 * SUPABASE_SERVICE_ROLE_KEY value or any value in SUPABASE_SECRET_KEYS. It may present
 * it as the Authorization bearer (what n8n sends today) or in the apikey header (what
 * Supabase's guide recommends). No network call. An empty key is never trusted or
 * accepted, a `sb_publishable_` value is never trusted, and a missing or malformed
 * variable only means fewer trusted keys (refuse), never an error or an admit.
 */
export function makeDripAuthorizer(opts: {
  serviceKey: string | undefined | null;
  secretKeys: string[] | undefined | null;
}): Authorize {
  const trusted = [opts.serviceKey, ...(Array.isArray(opts.secretKeys) ? opts.secretKeys : [])]
    .filter((k): k is string =>
      typeof k === "string" && k.length > 0 && k.trim() === k && !k.startsWith(PUBLISHABLE_PREFIX)
    );
  return async (req: Request) => {
    const presented: string[] = [];
    const bearer = (req.headers.get("Authorization") ?? "").trim().match(/^Bearer\s+(.+)$/i);
    if (bearer) presented.push(bearer[1].trim());
    const apikey = (req.headers.get("apikey") ?? "").trim();
    if (apikey) presented.push(apikey);
    if (presented.length === 0) return { ok: false, status: 401, reason: "missing key" };
    let ok = false;
    for (const token of presented) {
      if (token.length === 0 || token.length > MAX_TOKEN) continue;
      for (const key of trusted) if (sameKey(token, key)) ok = true;
    }
    return ok ? { ok: true, caller: "pipeline" } : { ok: false, status: 401, reason: "invalid key" };
  };
}
