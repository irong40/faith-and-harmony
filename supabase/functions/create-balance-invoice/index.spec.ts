// create-balance-invoice: what happens when saving the Square link fails (qcheck B1), with every outside
// service faked. The Square host here is a stub: nothing real is called, and any other host throws.
// Run: DENO_NO_PACKAGE_JSON=1 deno test --no-lock --node-modules-dir=none --allow-env <this file>
// deno-lint-ignore-file no-explicit-any
import { releaseServe, served } from "../_shared/serve_capture.ts"; // first
import "./test_env.ts"; // second: index.ts reads the environment when it loads
import "./index.ts";
import { assert, assertEquals, assertFalse } from "https://deno.land/std@0.224.0/assert/mod.ts";

releaseServe();

const ADMIN = "11111111-1111-4111-8111-111111111111";
const JOB = "44444444-4444-4444-8444-444444444444";
const QUOTE = "33333333-3333-4333-8333-333333333333";
const SERVICE = "service-role-key";

interface World {
  existing?: Record<string, unknown> | null; // the payments row already there
  updateFailures: number; // how many saves of the Square link fail
  squareCreateOk: boolean;
  squarePublishOk?: boolean;
}
async function run(world: World, body: unknown = { job_id: JOB }) {
  const calls = { inserts: [] as any[], updates: [] as any[], deletes: 0, createBodies: [] as any[], publishBodies: [] as any[], mails: [] as any[], hosts: [] as string[] };
  let failures = world.updateFailures;
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: Request | URL | string, init?: RequestInit) => {
    const r = new Request(input, init), u = new URL(r.url);
    calls.hosts.push(u.hostname);
    const path = u.pathname;
    if (u.hostname === "connect.squareupsandbox.com") {
      if (path.endsWith("/v2/invoices")) {
        calls.createBodies.push(await r.json());
        return world.squareCreateOk ? Response.json({ invoice: { id: "inv-1", version: 0 } }) : Response.json({ errors: [{ code: "BAD" }] }, { status: 400 });
      }
      if (path.endsWith("/publish")) {
        calls.publishBodies.push(await r.json());
        if (world.squarePublishOk === false) return Response.json({ errors: [{ code: "BAD" }] }, { status: 400 });
        return Response.json({ invoice: { id: "inv-1", public_url: "https://squareupsandbox.com/pay-invoice/abc" } });
      }
    }
    if (u.hostname !== "db.test") throw new Error(`an outside API was called: ${u.hostname}`);
    if (path.includes("/auth/v1/user")) return Response.json({ id: ADMIN });
    if (path.endsWith("/functions/v1/send-balance-due-email")) {
      calls.mails.push({ auth: r.headers.get("authorization"), body: await r.json() });
      return Response.json({ success: true });
    }
    if (path.endsWith("/rest/v1/user_roles")) return Response.json({ role: "admin" });
    if (path.endsWith("/rest/v1/drone_jobs")) return Response.json({ id: JOB, quote_id: QUOTE, preview_urls: [], status: "complete" });
    if (path.endsWith("/rest/v1/quotes")) return Response.json({ id: QUOTE, total: 1000, deposit_amount: 250, quote_requests: { name: "Pat Smith", email: "customer@example.com", job_type: "Roof" } });
    if (path.endsWith("/rest/v1/payments")) {
      if (r.method === "GET") return world.existing ? Response.json(Object.fromEntries((u.searchParams.get("select") ?? "").split(",").map((c) => c.trim()).filter((c) => c in world.existing!).map((c) => [c, world.existing![c]]))) : Response.json({ code: "PGRST116", details: "The result contains 0 rows", message: "JSON object requested, multiple (or no) rows returned" }, { status: 406 });
      if (r.method === "POST") return (calls.inserts.push(await r.json()), Response.json({ id: "new-pay" }, { status: 201 }));
      if (r.method === "PATCH") {
        calls.updates.push(await r.json());
        if (failures > 0) return (failures--, Response.json({ message: "db down" }, { status: 500 }));
        return new Response(null, { status: 204 });
      }
      if (r.method === "DELETE") return (calls.deletes++, new Response(null, { status: 204 }));
    }
    return Response.json({ message: "stub" }, { status: 400 });
  }) as typeof fetch;
  const realErr = console.error, realLog = console.log;
  console.error = () => {};
  console.log = () => {};
  try {
    const res = await served.get("create-balance-invoice")!(
      new Request("http://x.test/fn", { method: "POST", body: JSON.stringify(body), headers: { Authorization: "Bearer admin-jwt", apikey: "public-anon-key" } }),
    );
    return { res, calls, text: await res.text() };
  } finally {
    globalThis.fetch = realFetch;
    console.error = realErr;
    console.log = realLog;
  }
}
const base = (over: Partial<World> = {}): World => ({ existing: null, updateFailures: 0, squareCreateOk: true, ...over });

Deno.test("create-balance-invoice: the normal run makes the row, the invoice, saves the link and triggers the mail with the service key", async () => {
  const { res, calls, text } = await run(base());
  assertEquals(res.status, 200, text);
  assertEquals(calls.inserts.length, 1);
  assertEquals([calls.createBodies.length, calls.publishBodies.length, calls.updates.length, calls.deletes], [1, 1, 1, 0]);
  assertEquals(calls.updates[0], { square_invoice_id: "inv-1", square_invoice_url: "https://squareupsandbox.com/pay-invoice/abc" });
  assertEquals(calls.mails.length, 1);
  assertEquals(calls.mails[0].auth, `Bearer ${SERVICE}`);
  assertEquals(calls.mails[0].body.payment_id, "new-pay");
});

Deno.test("create-balance-invoice: a failed save of the link is tried again, and one that works lets the mail go", async () => {
  const { res, calls } = await run(base({ updateFailures: 2 }));
  assertEquals(res.status, 200);
  assertEquals(calls.updates.length, 3);
  assertEquals(calls.mails.length, 1);
});

Deno.test("create-balance-invoice: if the link cannot be saved the answer is an error, the row stays, and no mail goes out", async () => {
  const { res, calls, text } = await run(base({ updateFailures: 99 }));
  assertEquals(res.status, 500);
  assertEquals(calls.updates.length, 3);
  assertEquals(calls.deletes, 0);
  assertEquals(calls.mails.length, 0);
  const body = JSON.parse(text);
  assertEquals([body.payment_id, body.square_invoice_id], ["new-pay", "inv-1"]);
  assertFalse("success" in body);
});

Deno.test("create-balance-invoice: running it again finishes a row that never got its link (same row, same Square keys and due date)", async () => {
  const first = await run(base({ updateFailures: 99 }));
  const stuck = { id: "new-pay", square_invoice_id: null, square_invoice_url: null, status: "pending", due_date: "2027-01-20" };
  const { res, calls } = await run(base({ existing: stuck }));
  assertEquals(res.status, 200);
  assertEquals(calls.inserts.length, 0, "no second payments row");
  assertEquals(calls.createBodies[0].idempotency_key, first.calls.createBodies[0].idempotency_key);
  assertEquals(calls.publishBodies[0].idempotency_key, first.calls.publishBodies[0].idempotency_key);
  assertEquals(calls.createBodies[0].invoice.payment_requests[0].due_date, "2027-01-20");
  assertEquals(calls.updates.length, 1);
  assertEquals(calls.mails[0].body.payment_id, "new-pay");
});

Deno.test("create-balance-invoice: a row that already has its link, or is not pending, still answers 409 and calls nothing", async () => {
  for (const existing of [
    { id: "p", square_invoice_id: "inv-1", square_invoice_url: "https://squareupsandbox.com/pay-invoice/abc", status: "pending", due_date: "2027-01-20" },
    { id: "p", square_invoice_id: null, square_invoice_url: null, status: "paid", due_date: "2027-01-20" },
    { id: "p", square_invoice_id: null, square_invoice_url: null, status: "failed", due_date: "2027-01-20" },
  ]) {
    const { res, calls } = await run(base({ existing }));
    assertEquals(res.status, 409, JSON.stringify(existing));
    assertEquals([calls.inserts.length, calls.createBodies.length, calls.mails.length], [0, 0, 0]);
  }
});

Deno.test("create-balance-invoice: when Square refuses, a new row is removed but a row that was already there is kept", async () => {
  const fresh = await run(base({ squareCreateOk: false }));
  assertEquals([fresh.res.status, fresh.calls.deletes], [502, 1]);
  const stuck = { id: "new-pay", square_invoice_id: null, square_invoice_url: null, status: "pending", due_date: "2027-01-20" };
  const resumed = await run(base({ existing: stuck, squareCreateOk: false }));
  assertEquals([resumed.res.status, resumed.calls.deletes], [502, 0]);
  assertEquals(resumed.calls.mails.length, 0);
});

Deno.test("create-balance-invoice: when Square refuses the publish, a new row is removed but a row that was already there is kept", async () => {
  const fresh = await run(base({ squarePublishOk: false }));
  assertEquals([fresh.res.status, fresh.calls.deletes], [502, 1]);
  const stuck = { id: "new-pay", square_invoice_id: null, square_invoice_url: null, status: "pending", due_date: "2027-01-20" };
  const resumed = await run(base({ existing: stuck, squarePublishOk: false }));
  assertEquals([resumed.res.status, resumed.calls.deletes, resumed.calls.mails.length], [502, 0, 0]);
});
Deno.test("create-balance-invoice: no other host is reached", async () => {
  const { calls } = await run(base());
  for (const h of calls.hosts) assert(["db.test", "connect.squareupsandbox.com"].includes(h), h);
});
