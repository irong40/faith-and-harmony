// Shared helpers for the functions that send company mail.
// Rule for every sender: the caller is checked, or the recipient and the text
// come from a database row. Never from an unauthenticated request body.

export const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

export function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

/** Escape a value for HTML text or a quoted attribute. null/undefined become "". */
export function esc(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Subject lines are plain text: one line, bounded length, no HTML escaping. */
export function subjectLine(value: string): string {
  // deno-lint-ignore no-control-regex
  return value.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, 200);
}

// One check for "is this a mailbox address", shared by every function that mails or stores one.
// It accepts what real mailboxes use: the letters, digits and symbols RFC 5322 allows in an
// unquoted local part (apostrophe, plus, ampersand, slash and so on, so pat.o'brien@example.com
// and a+b@x.org pass) and accented or non-Latin letters. It refuses everything that could end a
// header or start a second address: space, tab, CR, LF, NEL, line and paragraph separators,
// angle brackets, comma, semicolon, colon, quotes, parentheses, brackets, backslash, a second @.
const LOCAL_CHAR = String.raw`[\p{L}\p{N}\p{M}!#$%&'*+/=?^_\x60{|}~-]`;
const LOCAL = new RegExp(`^${LOCAL_CHAR}+(?:\\.${LOCAL_CHAR}+)*$`, "u");
const LABEL = /^[\p{L}\p{N}\p{M}](?:[\p{L}\p{N}\p{M}-]*[\p{L}\p{N}\p{M}])?$/u;

export function isMailableAddress(value: unknown): value is string {
  if (typeof value !== "string" || value.length < 6 || value.length > 254) return false;
  const at = value.indexOf("@");
  if (at < 1 || at !== value.lastIndexOf("@")) return false;
  const local = value.slice(0, at), domain = value.slice(at + 1);
  if (local.length > 64 || domain.length > 253 || !LOCAL.test(local)) return false;
  const labels = domain.split(".");
  return labels.length >= 2 && labels.every((l) => l.length <= 63 && LABEL.test(l));
}

/**
 * The inbox an address delivers to, for COUNTING only: lower case, and anything after a "+" in the
 * local part dropped (victim+1@x.com and victim+2@x.com are one inbox). Gmail ignores dots in the
 * local part and treats googlemail.com as gmail.com, so v.ictim@gmail.com, victim@gmail.com and
 * victim@googlemail.com are one inbox too. Mail still goes to the address as typed.
 */
export function inboxKey(email: string): string {
  const v = email.trim().toLowerCase();
  const at = v.lastIndexOf("@");
  if (at < 1) return v;
  let local = v.slice(0, at), domain = v.slice(at + 1);
  const plus = local.indexOf("+");
  if (plus > 0) local = local.slice(0, plus);
  if (domain === "gmail.com" || domain === "googlemail.com") {
    domain = "gmail.com";
    local = local.replaceAll(".", "");
  }
  return `${local}@${domain}`;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (v: unknown): v is string => typeof v === "string" && UUID.test(v);

/** True when the timestamp is within maxAgeMs before now (1 minute of clock skew allowed). */
export function isRecent(timestamp: string | null | undefined, now: Date, maxAgeMs: number): boolean {
  const t = Date.parse(timestamp ?? "");
  if (Number.isNaN(t)) return false;
  const age = now.getTime() - t;
  return age >= -60_000 && age <= maxAgeMs;
}

export interface Mail {
  from: string;
  to: string;
  subject: string;
  html: string;
  /** Resend sends one mail per key in 24 hours, so a replayed request sends nothing new. */
  idempotencyKey?: string;
  /** Where a reply goes. Omitted = the sender. */
  replyTo?: string;
}
/** Resolves to the Resend id. Throws if Resend refuses the mail. */
export type SendMail = (mail: Mail) => Promise<string>;

/** Try every mail, so one refused address never blocks the others. Throws if any was refused. */
export async function sendAll(sendMail: SendMail, mails: Mail[]): Promise<void> {
  const failures: string[] = [];
  for (const mail of mails) {
    try {
      await sendMail(mail);
    } catch (error) {
      failures.push(error instanceof Error ? error.message : String(error));
    }
  }
  if (failures.length) throw new Error(`${failures.length} of ${mails.length} mails refused: ${failures.join("; ")}`);
}

export function resendSender(apiKey: string | undefined, fetcher: typeof fetch = fetch): SendMail {
  return async (mail) => {
    if (!apiKey) throw new Error("RESEND_API_KEY not configured");
    const headers: Record<string, string> = {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    };
    if (mail.idempotencyKey) headers["Idempotency-Key"] = mail.idempotencyKey;
    const res = await fetcher("https://api.resend.com/emails", {
      method: "POST",
      headers,
      body: JSON.stringify({ from: mail.from, to: [mail.to], subject: mail.subject, html: mail.html, ...(mail.replyTo ? { reply_to: mail.replyTo } : {}) }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data?.id) {
      const reason = [data?.name, data?.message].filter(Boolean).join(": ").slice(0, 300);
      throw new Error(`Resend refused the mail (${res.status} ${reason})`);
    }
    return data.id;
  };
}

export interface TextMail {
  from: string;
  to: string[];
  cc?: string[];
  reply_to: string;
  subject: string;
  text: string;
}
/** Plain-text mail through the Resend REST API. Resolves to { error } when Resend refuses, like its client. */
export function resendTextSender(apiKey: string | undefined, fetcher: typeof fetch = fetch) {
  if (!apiKey) return null;
  return async (mail: TextMail): Promise<{ error: { message: string } | null }> => {
    const res = await fetcher("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify(mail),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data?.id) return { error: { message: `Resend refused the mail (${res.status} ${[data?.name, data?.message].filter(Boolean).join(": ").slice(0, 200)})` } };
    return { error: null };
  };
}
