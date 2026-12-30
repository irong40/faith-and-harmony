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
  assertEquals(await go(answer(409, { code: "in_progress", square_touched: true })), { outcome: "failed", status: 409, code: "in_progress", touched: true });
  assertEquals(await go(answer(409, { code: "conflict", square_touched: true })), { outcome: "failed", status: 409, code: "conflict", touched: true });
  assertEquals(await go(answer(502, { code: "square_failed", square_touched: false })), { outcome: "failed", status: 502, code: "square_failed", touched: false });
  assertEquals(await go(answer(401, { error: "x" })), { outcome: "failed", status: 401, code: "", touched: true });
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
Deno.test("deposit request: only an answer that says Square was not touched counts as a sure failure; no body or a 5xx with no word on it is 'maybe'", async () => {
  assertEquals((await go(answer(500, { code: "record_failed", square_touched: true }))).outcome, "failed");
  const r = await go(answer(500, { code: "record_failed", square_touched: true }));
  assertEquals(r.outcome === "failed" && r.touched, true);
  const bare = await go((() => Promise.resolve(new Response("boom", { status: 500 }))) as unknown as typeof fetch);
  assertEquals(bare.outcome === "failed" && bare.touched, true, "an unreadable 500 is treated as possibly published");
});
