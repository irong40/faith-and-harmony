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

export interface Taken {
  result: LimitResult;
  /** The window the call was counted in, as the database reports it. Needed to give the call back to the same window. */
  windowStart: string | null;
}

/**
 * Like takeRateLimit, but also says which window the call was counted in, so a count given back
 * goes to that window and no other. Needs migration 20261230100000 (take_rate_limit_w).
 */
export async function takeRateLimitW(
  db: any,
  bucket: string,
  key: string,
  max: number,
  windowSeconds: number,
): Promise<Taken> {
  try {
    const { data, error } = await db.rpc("take_rate_limit_w", {
      p_bucket: bucket,
      p_key: await sha256Hex(key),
      p_max: max,
      p_window_seconds: windowSeconds,
    });
    if (error || !data || typeof data.allowed !== "boolean" || typeof data.window_start !== "string") {
      return { result: "error", windowStart: null };
    }
    return { result: data.allowed ? "ok" : "limited", windowStart: data.window_start };
  } catch (_e) {
    return { result: "error", windowStart: null };
  }
}

/**
 * Give back one call counted by takeRateLimitW, for work that did not happen (a mail Resend refused).
 * It goes to the window the call was counted in; if that window is gone it goes nowhere.
 * Returns false when the counter could not be changed; the caller logs that, it cannot do more.
 */
export async function releaseRateLimit(db: any, bucket: string, key: string, windowStart: string | null): Promise<boolean> {
  if (!windowStart) return false;
  try {
    const { error } = await db.rpc("release_rate_limit_at", {
      p_bucket: bucket,
      p_key: await sha256Hex(key),
      p_window_start: windowStart,
    });
    return !error;
  } catch (_e) {
    return false;
  }
}

/** The eight 16-bit groups of an IPv6 address (lower case, 4 digits), or null if it is not one. */
function ipv6Groups(ip: string): string[] | null {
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
  return groups.map((g) => g.toLowerCase().padStart(4, "0"));
}

/**
 * A network address as one limiter key. IPv6 counts by its /64 (one home or office gets a whole /64).
 * An IPv4-mapped address (::ffff:203.0.113.5, or the same written in hex, ::ffff:cb00:7105) counts as its IPv4.
 */
export function networkKey(raw: string): string {
  let v = raw.trim();
  const bracket = v.match(/^\[([^\]]+)\](?::\d+)?$/);
  if (bracket) v = bracket[1];
  const v4port = v.match(/^(\d{1,3}(?:\.\d{1,3}){3}):\d+$/);
  if (v4port) v = v4port[1];
  const g = ipv6Groups(v);
  if (!g) return v.slice(0, 64);
  if (g.slice(0, 5).every((x) => x === "0000") && g[5] === "ffff") {
    const hi = parseInt(g[6], 16), lo = parseInt(g[7], 16);
    return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
  }
  return `${g.slice(0, 4).join(":")}/64`;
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

const SITE = "https://faithandharmonyllc.com";

/** What a held request is called in the alert, and where it is stored (for the count). */
export interface HeldKind {
  table: string;
  one: string;
  many: string;
  /** Count only rows where this column equals this value (messages: sender_type = user). */
  where?: [string, string];
}

async function countSince(db: any, table: string, seconds: number, where?: [string, string]): Promise<number | null> {
  try {
    let q = db.from(table).select("id", { count: "exact", head: true }).gte("created_at", new Date(Date.now() - seconds * 1000).toISOString());
    if (where) q = q.eq(where[0], where[1]);
    const { count, error } = await q;
    return !error && typeof count === "number" ? count : null;
  } catch (_e) {
    return null;
  }
}

/** A uuid fixed by the inputs (a SHA-256 cut to uuid shape), so the same alert hour always has the same notification id. */
async function fixedUuid(seed: string): Promise<string> {
  const h = (await sha256Hex(seed)).slice(0, 32).split("");
  h[12] = "4"; // version nibble
  h[16] = "8"; // variant nibble
  const x = h.join("");
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20, 32)}`;
}

const isDuplicate = (e: any) => e?.code === "23505" || /duplicate key/i.test(String(e?.message ?? ""));

/**
 * Tell the team that mail for saved requests is being held back: one notification row, which the live
 * trigger also mails, at most once per clock hour for each function and each kind of hold.
 * The row's id is fixed by (function, kind, hour), and notifications.id is the primary key, so the
 * database itself refuses a second row for the same hour: no counter, nothing to use up.
 *  - an insert that fails leaves nothing behind, so the next held request tries again;
 *  - an insert that was saved but whose answer was lost is a duplicate on the next try, which counts
 *    as "already sent": the alert does not repeat;
 *  - a duplicate means the hour's alert exists, and the caller just carries on.
 * The text is fixed; the only variable is a count of what was saved in the last hour. Never throws,
 * never blocks the save. Cost: every held request after the first makes one insert that the database
 * refuses as a duplicate.
 */
export async function alertHeld(
  db: any,
  fn: string,
  heldBy: "overall" | "sender",
  link: string,
  what: HeldKind,
  nowMs: number = Date.now(),
): Promise<void> {
  try {
    const id = await fixedUuid(`held-alert|${fn}|${heldBy}|${Math.floor(nowMs / 3_600_000)}`);
    const n = await countSince(db, what.table, 3600, what.where);
    const saved = n === null ? `Several ${what.many} were` : `${n} ${n === 1 ? what.one : what.many} ${n === 1 ? "was" : "were"}`;
    const { error } = await db.from("notifications").insert({
      id,
      user_email: "info@faithandharmonyllc.com",
      type: "system", // notifications_type_check only allows message|ticket-update|system|voice_order
      title: `Held ${what.many} need an answer`,
      body: heldBy === "overall"
        ? `The hourly mail cap was reached, so no mail goes out for new ${what.many}. ${saved} saved in the last hour. Some of the held ${what.many} may be real customers waiting for an answer. Open the list and answer them by hand: ${SITE}${link}`
        : `One inbox went over its limit, so mail for its ${what.many} is held. ${saved} saved in the last hour. Some of the held ${what.many} may be real customers waiting for an answer. Open the list and check: ${SITE}${link}`,
      link,
      send_email: true,
    });
    if (error && !isDuplicate(error)) throw new Error("insert refused");
  } catch (_e) {
    console.error(`${fn}: held alert not saved`);
  }
}
