// Limits for public functions, kept in the database (public.take_rate_limit) so they hold
// across function instances. A key is hashed before it leaves the function: the table never
// holds an email address or an IP address.
// deno-lint-ignore-file no-explicit-any

export type LimitResult = "ok" | "limited" | "error";

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Count one call against (bucket, key) and say whether it is within `max` calls per window.
 * "error" means the counter could not be read (database down, or the migration is not applied).
 * Callers choose what that means: refuse (mail, data) or let the lead through (a lead form).
 */
export async function takeRateLimit(
  db: any,
  bucket: string,
  key: string,
  max: number,
  windowSeconds: number,
): Promise<LimitResult> {
  try {
    const { data, error } = await db.rpc("take_rate_limit", {
      p_bucket: bucket,
      p_key: await sha256Hex(key),
      p_max: max,
      p_window_seconds: windowSeconds,
    });
    if (error || typeof data !== "boolean") return "error";
    return data ? "ok" : "limited";
  } catch (_e) {
    return "error";
  }
}

/** The caller's network address as the platform reports it, or null. */
export function requestAddress(req: Request): string | null {
  const ip = req.headers.get("cf-connecting-ip") ?? req.headers.get("x-forwarded-for")?.split(",")[0];
  const v = ip?.trim();
  return v ? v.slice(0, 64) : null;
}
