import { describe, expect, it, vi } from "vitest";

vi.mock("@/integrations/supabase/client", () => ({ supabase: { from: () => { throw new Error("no live client in tests"); } } }));
import { READ_ONLY_BANNER, REAL_COLUMNS, fetchOpenBids, openFilter } from "./realBids";

/** Fake client: records every builder call; any write method throws. */
function fakeClient(pages: unknown[][]) {
  const calls: string[] = [];
  let page = 0;
  const builder: Record<string, unknown> = {};
  for (const m of ["select", "eq", "or", "order"]) {
    builder[m] = (...a: unknown[]) => {
      calls.push(`${m}:${JSON.stringify(a)}`);
      return builder;
    };
  }
  for (const m of ["insert", "update", "upsert", "delete", "rpc"]) {
    builder[m] = () => {
      throw new Error(`write method ${m} called`);
    };
  }
  builder.range = (from: number, to: number) => {
    calls.push(`range:${from}-${to}`);
    return Promise.resolve({ data: pages[page++] ?? [], error: null });
  };
  return { client: { from: (t: string) => (calls.push(`from:${t}`), builder) } as never, calls };
}

const row = (i: number) => ({ id: `r${i}`, outcome: "pending", decision: null, set_aside: null, response_deadline: null });

describe("real bid rows (read-only)", () => {
  it("banner text is exact", () => {
    expect(READ_ONLY_BANNER).toBe("Read-only preview of real CRM rows. No action is enabled.");
  });

  it("issues SELECT only on bd_opportunities, pending and open, without the raw payload", async () => {
    const { client, calls } = fakeClient([[row(1), row(2)]]);
    const now = new Date("2026-12-26T00:00:00Z");
    const rows = await fetchOpenBids(client, now);
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.fh_number === null)).toBe(true);
    expect(calls[0]).toBe("from:bd_opportunities");
    expect(calls).toContain(`eq:["outcome","pending"]`);
    expect(calls).toContain(`or:[${JSON.stringify(openFilter(now))}]`);
    expect(REAL_COLUMNS.split(",")).not.toContain("raw");
    expect(calls.some((c) => /insert|update|upsert|delete|rpc/.test(c))).toBe(false);
  });

  it("pages past the 1000-row cap so every open bid is shown", async () => {
    const full = Array.from({ length: 1000 }, (_, i) => row(i));
    const { client, calls } = fakeClient([full, [row(1000), row(1001)]]);
    const rows = await fetchOpenBids(client);
    expect(rows).toHaveLength(1002);
    expect(calls.filter((c) => c.startsWith("range:"))).toEqual(["range:0-999", "range:1000-1999"]);
  });

  it("surfaces a read error instead of showing zero rows as real", async () => {
    const client = {
      from: () => ({
        select: function () { return this; },
        eq: function () { return this; },
        or: function () { return this; },
        order: function () { return this; },
        range: () => Promise.resolve({ data: null, error: { message: "permission denied" } }),
      }),
    } as never;
    await expect(fetchOpenBids(client)).rejects.toThrow("permission denied");
  });
});
