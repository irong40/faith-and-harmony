// requestDepositInvoice: waits for create-deposit-invoice and sorts the answer into ok, failed or unknown.
// It keeps a status and a code only, never the reply body or the key.
// Run: DENO_NO_PACKAGE_JSON=1 deno test --no-lock --node-modules-dir=none --allow-env <this file>
import { assertEquals, assertFalse } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { requestDepositInvoice } from "./deposit.ts";

const QUOTE = "33333333-3333-4333-8333-333333333333";
const go = (f: typeof fetch, timeout?: number) => requestDepositInvoice(f, "http://db.test", "service-role-key", QUOTE, timeout);
const answer = (status: number, body: unknown) => (() => Promise.resolve(Response.json(body as object, { status }))) as unknown as typeof fetch;

Deno.test("deposit request: sends the service key and the quote id to create-deposit-invoice", async () => {
  const sent: Array<{ url: string; auth: string | null; body: string }> = [];
  const r = await go(((url: string, init: RequestInit) => {
    sent.push({ url, auth: new Headers(init.headers).get("authorization"), body: String(init.body) });
    return Promise.resolve(Response.json({ success: true }));
  }) as unknown as typeof fetch);
  assertEquals(r, { outcome: "ok" });
  assertEquals(sent, [{ url: "http://db.test/functions/v1/create-deposit-invoice", auth: "Bearer service-role-key", body: JSON.stringify({ quote_id: QUOTE }) }]);
});
Deno.test("deposit request: an existing invoice counts as done; every other 409 and every error status is a failure", async () => {
  assertEquals(await go(answer(409, { code: "already_exists" })), { outcome: "ok" });
  assertEquals(await go(answer(409, { code: "in_progress" })), { outcome: "failed", status: 409, code: "in_progress" });
  assertEquals(await go(answer(409, { code: "conflict" })), { outcome: "failed", status: 409, code: "conflict" });
  assertEquals(await go(answer(502, { code: "square_failed" })), { outcome: "failed", status: 502, code: "square_failed" });
  assertEquals(await go(answer(401, { error: "x" })), { outcome: "failed", status: 401, code: "" });
});
Deno.test("deposit request: no answer is 'unknown', not 'failed', and carries only the error name", async () => {
  const r = await go((() => Promise.reject(new TypeError("connect ECONNRESET secret-host.example"))) as unknown as typeof fetch);
  assertEquals(r, { outcome: "unknown", reason: "TypeError" });
  assertFalse(JSON.stringify(r).includes("secret-host"));
});
Deno.test("deposit request: a call that does not answer in time is 'unknown'", async () => {
  const hang = ((_u: string, init: RequestInit) => new Promise((_res, rej) => init.signal!.addEventListener("abort", () => rej(init.signal!.reason)))) as unknown as typeof fetch;
  const r = await go(hang, 20);
  assertEquals(r.outcome, "unknown");
});
