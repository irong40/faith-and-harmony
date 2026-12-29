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
