// What to write in the log when Resend refuses a mail: its status, name and message, so the reason can
// be read later (an unverified sender, a bad key, a quota). Every email address is removed first, so the
// customer's address never reaches the log. Never log the request or the key.
const ADDRESS = /[^\s<>"',;()]+@[^\s<>"',;()]+/g;

export function refusalReason(e: unknown): string {
  const message = e instanceof Error ? e.message : "unknown";
  return message
    .replace(ADDRESS, "[address]")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .slice(0, 300);
}

/** The error a sender throws when Resend answers with a refusal. Includes only fields Resend documents. */
export function resendRefusal(status: number, data: unknown): Error {
  const d = (data ?? {}) as { name?: unknown; message?: unknown };
  const reason = [d.name, d.message].filter((x) => typeof x === "string" && x).join(": ").slice(0, 300);
  return new Error(`Resend refused the mail (${status}${reason ? " " + reason : ""})`);
}
