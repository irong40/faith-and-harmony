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

/**
 * Give back one call counted by takeRateLimit, for work that did not happen (a mail Resend refused).
 * Returns false when the counter could not be changed; the caller logs that, it cannot do more.
 */
export async function releaseRateLimit(db: any, bucket: string, key: string, windowSeconds: number): Promise<boolean> {
  try {
    const { error } = await db.rpc("release_rate_limit", {
      p_bucket: bucket,
      p_key: await sha256Hex(key),
      p_window_seconds: windowSeconds,
    });
    return !error;
  } catch (_e) {
    return false;
  }
}

/** First 64 bits of an IPv6 address as "xxxx:xxxx:xxxx:xxxx/64", or null if it is not IPv6. */
function ipv6Prefix(ip: string): string | null {
  let s = ip.split("%")[0];
  if (!s.includes(":")) return null;
  // An embedded IPv4 tail (::ffff:203.0.113.5) becomes two hex groups.
  const tail = s.match(/^(.*:)(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (tail) {
    const o = tail.slice(2).map(Number);
    if (o.some((n) => n > 255)) return null;
    s = `${tail[1]}${((o[0] << 8) | o[1]).toString(16)}:${((o[2] << 8) | o[3]).toString(16)}`;
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const rest = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  let groups: string[];
  if (halves.length === 2) {
    const fill = 8 - head.length - rest.length;
    if (fill < 1) return null;
    groups = [...head, ...Array(fill).fill("0"), ...rest];
  } else {
    groups = head;
  }
  if (groups.length !== 8 || !groups.every((g) => /^[0-9a-fA-F]{1,4}$/.test(g))) return null;
  return `${groups.slice(0, 4).map((g) => g.toLowerCase().padStart(4, "0")).join(":")}/64`;
}

/** A network address as one limiter key. IPv6 counts by its /64 (one home or office gets a whole /64); an IPv4-mapped address counts as its IPv4. */
export function networkKey(raw: string): string {
  let v = raw.trim();
  const bracket = v.match(/^\[([^\]]+)\](?::\d+)?$/);
  if (bracket) v = bracket[1];
  const v4port = v.match(/^(\d{1,3}(?:\.\d{1,3}){3}):\d+$/);
  if (v4port) v = v4port[1];
  const mapped = v.match(/^(?:0{0,4}:){0,5}ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i);
  if (mapped) return mapped[1];
  return ipv6Prefix(v) ?? v.slice(0, 64);
}

/** The caller's network address as the platform reports it, as a limiter key, or null. */
export function requestAddress(req: Request): string | null {
  const ip = req.headers.get("cf-connecting-ip") ?? req.headers.get("x-forwarded-for")?.split(",")[0];
  const v = ip?.trim();
  return v ? networkKey(v) : null;
}

export interface Admission {
  /** The caller's own network block is over its cap: refuse, nothing is saved. */
  refuse: boolean;
  /** The counter could not be read. */
  unreadable: boolean;
  /** Why the mail is held back although the request is saved: the whole function is busy, or this one inbox is. */
  heldBy: "overall" | "sender" | null;
}

/**
 * Admission for a public form that stores what it is sent. Two rules decide who is turned away:
 *  - only the caller's own network block (an IPv4 address or an IPv6 /64) can be refused, so a
 *    stranger can use up nobody's allowance but his own;
 *  - the overall cap and the per-inbox cap never stop a save. They hold back the mail.
 * Order matters for the counter table: a call refused at the address adds no other counter row,
 * and a call held by the overall cap adds no per-inbox row.
 */
export async function admitSubmission(
  db: any,
  fn: string,
  who: { address: string | null; inbox: string },
  caps: { perAddress: number; overall: number; perSender: number; windowSeconds: number },
): Promise<Admission> {
  const out: Admission = { refuse: false, unreadable: false, heldBy: null };
  if (who.address) {
    const got = await takeRateLimit(db, `${fn}:address`, who.address, caps.perAddress, caps.windowSeconds);
    if (got === "limited") return { ...out, refuse: true };
    if (got === "error") out.unreadable = true;
  }
  const all = await takeRateLimit(db, `${fn}:overall`, "all", caps.overall, caps.windowSeconds);
  if (all === "error") out.unreadable = true;
  if (all === "limited") return { ...out, heldBy: "overall" };
  const one = await takeRateLimit(db, `${fn}:sender`, who.inbox, caps.perSender, caps.windowSeconds);
  if (one === "error") out.unreadable = true;
  if (one === "limited") out.heldBy = "sender";
  return out;
}

/**
 * Tell the team, at most once an hour, that mail for saved requests is being held back. The held
 * requests themselves are in the table; this is the pointer to them. Never throws, never blocks the save.
 */
export async function alertHeld(db: any, fn: string, heldBy: "overall" | "sender", link: string): Promise<void> {
  try {
    const got = await takeRateLimit(db, `${fn}:held-alert`, "all", 1, 3600);
    if (got !== "ok") return;
    const { error } = await db.from("notifications").insert({
      user_email: "info@faithandharmonyllc.com",
      type: "system", // notifications_type_check only allows message|ticket-update|system|voice_order
      title: `Requests are being held back (${fn})`,
      body: heldBy === "overall"
        ? "The hourly mail cap was reached. New requests are still saved, but no mail goes out for them. Open the list and answer them by hand."
        : "One inbox sent more requests than the hourly cap. They are saved, but the mail for them was held. Open the list and look.",
      link,
      send_email: false,
    });
    if (error) console.error(`${fn}: held alert not saved:`, error.code);
  } catch (_e) {
    console.error(`${fn}: held alert failed`);
  }
}
