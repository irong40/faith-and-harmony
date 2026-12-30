// Asks create-deposit-invoice for the deposit invoice after a customer accepts a quote, and waits for the answer.
// The answer is sorted into four outcomes so the caller can decide who has to be told:
//   ok       the invoice exists (made now, or made earlier, or no deposit is due)
//   failed   create-deposit-invoice answered and did not make it. `touched` is false only when it says in so many
//            words that nothing was sent to Square; any other answer (a 5xx, an unreadable body) may hide an invoice
//            that Square did publish
//   unknown  no answer (timeout, network): the invoice may or may not exist
// Only a status and a code are kept, never the reply body, a key or an address.
export type DepositOutcome =
  | { outcome: "ok" }
  | { outcome: "failed"; status: number; code: string; touched: boolean }
  | { outcome: "unknown"; reason: string };

export async function requestDepositInvoice(
  fetcher: typeof fetch,
  supabaseUrl: string,
  serviceKey: string,
  quoteId: string,
  timeoutMs = 50_000,
): Promise<DepositOutcome> {
  try {
    const res = await fetcher(`${supabaseUrl}/functions/v1/create-deposit-invoice`, {
      method: "POST",
      headers: { "Authorization": `Bearer ${serviceKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ quote_id: quoteId }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    let code = "";
    let touched = true;
    try {
      const body = await res.json();
      code = typeof body?.code === "string" ? body.code.slice(0, 40) : "";
      if (body?.square_touched === false) touched = false;
    } catch (_e) { /* no body */ }
    if (res.ok || (res.status === 409 && code === "already_exists")) return { outcome: "ok" };
    return { outcome: "failed", status: res.status, code, touched };
  } catch (err) {
    return { outcome: "unknown", reason: err instanceof Error ? err.name : "unknown" };
  }
}
