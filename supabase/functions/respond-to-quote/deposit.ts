// Asks create-deposit-invoice for the deposit invoice after a customer accepts a quote.
// The caller does not wait for it, so the only trace of a refusal is this log line: it carries
// the status, never the reply body, and never a key.
export function triggerDepositInvoice(
  fetcher: typeof fetch,
  supabaseUrl: string,
  serviceKey: string,
  quoteId: string,
): Promise<void> {
  return fetcher(`${supabaseUrl}/functions/v1/create-deposit-invoice`, {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${serviceKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ quote_id: quoteId }),
  }).then((res) => {
    if (!res.ok) {
      console.error(`Deposit invoice not created for quote ${quoteId}: create-deposit-invoice answered ${res.status}`);
    }
  }).catch((err) => {
    console.error("Failed to trigger deposit invoice creation:", err instanceof Error ? err.name : "unknown");
  });
}
