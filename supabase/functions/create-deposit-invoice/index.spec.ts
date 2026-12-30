// create-deposit-invoice: a signed-in admin or the service key (respond-to-quote sends it) may call it.
// The public key, no key and a signed-in non-admin may not. The tests stop at the "deposit already
// exists" answer, so no Square call is ever made; any call to another host throws.
// Run: DENO_NO_PACKAGE_JSON=1 deno test --no-lock --node-modules-dir=none --allow-env <this file>
// deno-lint-ignore-file no-explicit-any
import { releaseServe, served } from "../_shared/serve_capture.ts"; // first
import "./test_env.ts"; // second: index.ts reads the environment when it loads
import "./index.ts";
import { assert, assertEquals, assertFalse } from "https://deno.land/std@0.224.0/assert/mod.ts";

releaseServe();

const ADMIN = "11111111-1111-4111-8111-111111111111";
const PILOT = "22222222-2222-4222-8222-222222222222";
const QUOTE = "33333333-3333-4333-8333-333333333333";
const ANON = "public-anon-key";
const SERVICE = "service-role-key";

async function withNetwork<T>(fn: (seen: string[]) => Promise<T>): Promise<T> {
  const realFetch = globalThis.fetch, seen: string[] = [];
  globalThis.fetch = (async (input: Request | URL | string, init?: RequestInit) => {
    const r = new Request(input, init), u = new URL(r.url);
    seen.push(`${r.method} ${u.hostname}${u.pathname}`);
    if (u.hostname !== "db.test") throw new Error(`an outside API was called: ${u.hostname}`);
    const jwt = r.headers.get("authorization")?.replace("Bearer ", "");
    if (u.pathname.includes("/auth/v1/user")) {
      return jwt === "admin-jwt" || jwt === "pilot-jwt" ? Response.json({ id: jwt === "admin-jwt" ? ADMIN : PILOT }) : Response.json({ msg: "invalid claim: missing sub claim" }, { status: 403 });
    }
    if (u.pathname.endsWith("/rpc/has_role")) { const a = await r.json(); return Response.json(a._role === "admin" && a._user_id === ADMIN); }
    if (u.pathname.endsWith("/rest/v1/payments")) return Response.json({ id: "pay-1", square_invoice_id: "inv-1", status: "pending" }); // a deposit already exists
    return Response.json({ message: "stub" }, { status: 400 });
  }) as typeof fetch;
  try {
    return await fn(seen);
  } finally {
    globalThis.fetch = realFetch;
  }
}
const call = (token?: string, body: unknown = { quote_id: QUOTE }, extra: Record<string, string> = {}) =>
  served.get("create-deposit-invoice")!(
    new Request("http://x.test/fn", { method: "POST", body: JSON.stringify(body), headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), apikey: ANON, ...extra } }),
  );

Deno.test("create-deposit-invoice: the public key, no key and a signed-in non-admin are refused before anything is read", async () => {
  await withNetwork(async (seen) => {
    for (const [token, statuses] of [[undefined, [401]], [ANON, [401, 403]], ["pilot-jwt", [403]], ["service-role-keyx", [401, 403]]] as const) {
      const res = await call(token);
      assert((statuses as readonly number[]).includes(res.status), `${token}: ${res.status}`);
    }
    assertFalse(seen.some((s) => s.includes("/rest/v1/payments") || s.includes("/rest/v1/quotes")), "a refused caller reads nothing");
  });
});
Deno.test("create-deposit-invoice: respond-to-quote's call (service key) and a signed-in admin get past the gate", async () => {
  await withNetwork(async (seen) => {
    // respond-to-quote sends exactly this: service key as bearer, JSON body with the quote id.
    const service = await call(SERVICE);
    assertEquals(service.status, 409); // the stub says a deposit already exists, so it stops before Square
    const admin = await call("admin-jwt");
    assertEquals(admin.status, 409);
    assertEquals(seen.filter((s) => s.includes("api.squareup") || s.includes("squareupsandbox")).length, 0);
  });
});
Deno.test("create-deposit-invoice: the gate answers before the body is looked at", async () => {
  await withNetwork(async () => {
    assertEquals((await call(ANON, "not json")).status >= 401, true);
    assertEquals((await call(SERVICE, {})).status, 400); // past the gate: the body is checked next
  });
});
