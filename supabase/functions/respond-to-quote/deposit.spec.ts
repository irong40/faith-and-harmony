// respond-to-quote asks create-deposit-invoice for the deposit invoice and does not wait. A refusal
// used to vanish. These tests make sure it is logged (status only) and that the call itself is unchanged.
// Run: DENO_NO_PACKAGE_JSON=1 deno test --no-lock --node-modules-dir=none --allow-env <this file>
import { assertEquals, assertFalse, assertStringIncludes } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { triggerDepositInvoice } from "./deposit.ts";

const QUOTE = "33333333-3333-4333-8333-333333333333";

async function capture(fetcher: typeof fetch) {
  const logs: string[] = [];
  const real = console.error;
  console.error = (...a: unknown[]) => void logs.push(a.map(String).join(" "));
  try {
    await triggerDepositInvoice(fetcher, "http://db.test", "service-role-key", QUOTE);
  } finally {
    console.error = real;
  }
  return logs;
}

Deno.test("deposit trigger: sends the service key and the quote id to create-deposit-invoice, and logs nothing when it works", async () => {
  const sent: Array<{ url: string; auth: string | null; body: string }> = [];
  const logs = await capture(((url: string, init: RequestInit) => {
    sent.push({ url, auth: new Headers(init.headers).get("authorization"), body: String(init.body) });
    return Promise.resolve(new Response("{}", { status: 200 }));
  }) as unknown as typeof fetch);
  assertEquals(sent, [{ url: "http://db.test/functions/v1/create-deposit-invoice", auth: "Bearer service-role-key", body: JSON.stringify({ quote_id: QUOTE }) }]);
  assertEquals(logs, []);
});
Deno.test("deposit trigger: a refused or failed reply is logged with its status, never the body or the key", async () => {
  for (const status of [401, 403, 409, 500]) {
    const logs = await capture((() => Promise.resolve(new Response('{"error":"secret detail"}', { status }))) as unknown as typeof fetch);
    assertEquals(logs.length, 1, String(status));
    assertStringIncludes(logs[0], String(status));
    assertStringIncludes(logs[0], QUOTE);
    assertFalse(/secret detail|service-role-key/.test(logs[0]));
  }
});
Deno.test("deposit trigger: a network failure is logged and does not throw", async () => {
  const logs = await capture((() => Promise.reject(new TypeError("connection refused to http://x?key=service-role-key"))) as unknown as typeof fetch);
  assertEquals(logs.length, 1);
  assertFalse(logs[0].includes("service-role-key"));
});
