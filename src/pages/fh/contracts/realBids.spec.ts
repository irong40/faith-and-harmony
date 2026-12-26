import { describe, expect, it, vi } from "vitest";

vi.mock("@/integrations/supabase/client", () => ({ supabase: { from: () => { throw new Error("no live client in tests"); } } }));
import { PAGE, READ_ONLY_BANNER, REAL_COLUMNS, fetchOpenBids, noticeTypeFilter, openFilter } from "./realBids";

type Row = { id: string; outcome: string; decision: string | null; set_aside: string | null; response_deadline: string | null; type: string | null };

/**
 * Fake client over a row table. It applies what the module asks for: eq outcome, the two `or`
 * filters (parsed from their literal strings), gt id, order by id and limit, and it records every
 * builder call. Any write method throws. `between(n)` runs before page request n (0-based), so a
 * test can change the table between page requests like a live feed would.
 */
function fakeTable(table: Row[], between: (n: number, t: Row[]) => void = () => {}, gtInclusive = false) {
  const calls: string[] = [];
  let request = 0;
  const from = (t: string) => {
    calls.push(`from:${t}`);
    const preds: ((r: Row) => boolean)[] = [];
    let ordered = false;
    const b: Record<string, unknown> = {};
    b.select = (...a: unknown[]) => (calls.push(`select:${JSON.stringify(a)}`), b);
    b.eq = (c: string, v: string) => (calls.push(`eq:${JSON.stringify([c, v])}`), preds.push((r) => (r as never)[c] === v), b);
    b.gt = (c: string, v: string) => (calls.push(`gt:${JSON.stringify([c, v])}`), preds.push((r) => (gtInclusive ? String((r as never)[c]) >= v : String((r as never)[c]) > v)), b);
    b.or = (f: string) => {
      calls.push(`or:${JSON.stringify([f])}`);
      const m = f.match(/^response_deadline\.is\.null,response_deadline\.gt\.(.+)$/);
      const n = f.match(/^raw->>type\.is\.null,raw->>type\.not\.in\.\((.+)\)$/);
      if (m) preds.push((r) => r.response_deadline == null || r.response_deadline > m[1]);
      else if (n) {
        const excluded = n[1].split(",").map((x) => x.replace(/^"|"$/g, ""));
        preds.push((r) => r.type == null || !excluded.includes(r.type));
      } else throw new Error(`fake cannot parse filter ${f}`);
      return b;
    };
    b.order = (c: string, o: { ascending: boolean }) => (calls.push(`order:${JSON.stringify([c, o])}`), (ordered = c === "id" && o.ascending), b);
    b.limit = (lim: number) => {
      calls.push(`limit:${lim}`);
      between(request++, table);
      let out = table.filter((r) => preds.every((p) => p(r)));
      if (ordered) out = [...out].sort((x, y) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0));
      // answer on a timer, like a network read, so a paging loop that never ends fails on the test timeout
      return new Promise((res) => setTimeout(() => res({ data: out.slice(0, lim), error: null }), 0));
    };
    for (const m of ["insert", "update", "upsert", "delete", "rpc", "range"]) {
      b[m] = () => {
        throw new Error(`method ${m} called`);
      };
    }
    return b;
  };
  return { client: { from } as never, calls };
}

const NOW = new Date("2026-12-26T00:00:00Z");
const pad = (i: number) => String(i).padStart(5, "0");
const row = (i: number, over: Partial<Row> = {}): Row => ({ id: `r${pad(i)}`, outcome: "pending", decision: null, set_aside: null, response_deadline: null, type: "Solicitation", ...over });

describe("real bid rows (read-only)", () => {
  it("banner text is exact", () => {
    expect(READ_ONLY_BANNER).toBe("Read-only preview of real CRM rows. No action is enabled.");
  });

  it("filters are the exact strings the office definition needs (bd-lifecycle.md 3.1 and 3.5)", () => {
    expect(openFilter(NOW)).toBe("response_deadline.is.null,response_deadline.gt.2026-12-26T00:00:00.000Z");
    expect(noticeTypeFilter()).toBe('raw->>type.is.null,raw->>type.not.in.("Award Notice","Justification")');
  });

  it("issues SELECT only on bd_opportunities, pending and open, without the raw payload", async () => {
    const { client, calls } = fakeTable([row(1), row(2)]);
    const rows = await fetchOpenBids(client, NOW);
    expect(rows.map((r) => r.id)).toEqual(["r00001", "r00002"]);
    expect(rows.every((r) => r.fh_number === null)).toBe(true);
    expect(calls[0]).toBe("from:bd_opportunities");
    expect(calls).toContain(`eq:["outcome","pending"]`);
    expect(calls).toContain(`or:["response_deadline.is.null,response_deadline.gt.2026-12-26T00:00:00.000Z"]`);
    expect(calls).toContain(`or:["raw->>type.is.null,raw->>type.not.in.(\\"Award Notice\\",\\"Justification\\")"]`);
    expect(REAL_COLUMNS.split(",")).not.toContain("raw");
    expect(calls.some((c) => /insert|update|upsert|delete|rpc/.test(c))).toBe(false);
  });

  it("keeps open rows and drops expired, decided-outcome, Award Notice and Justification rows; keeps rows with no type", async () => {
    const table = [
      row(1, { response_deadline: "2027-01-10T00:00:00Z" }), // future deadline: open
      row(2), // null deadline, open-solicitation type: open
      row(3, { type: null }), // no type: stays, shown as type Unknown
      row(4, { response_deadline: "2026-12-01T00:00:00Z" }), // expired
      row(5, { type: "Award Notice", decision: "NEEDS_REVIEW" }), // award notice, null deadline (3.5 test)
      row(6, { type: "Justification" }),
      row(7, { outcome: "won" }),
    ];
    const { client } = fakeTable(table);
    const ids = (await fetchOpenBids(client, NOW)).map((r) => r.id);
    expect(ids).toEqual(["r00001", "r00002", "r00003"]);
  });

  it("pages past the 1000-row cap with keyset paging (id after the last row read)", async () => {
    const table = Array.from({ length: PAGE + 2 }, (_, i) => row(i));
    const { client, calls } = fakeTable(table);
    const rows = await fetchOpenBids(client, NOW);
    expect(rows).toHaveLength(PAGE + 2);
    expect(calls.filter((c) => c.startsWith("gt:"))).toEqual([`gt:["id","r${pad(PAGE - 1)}"]`]);
    expect(calls.filter((c) => c.startsWith("limit:"))).toEqual([`limit:${PAGE}`, `limit:${PAGE}`]);
  });

  it("a row leaving the filter or a new row arriving between page requests skips and repeats nothing", async () => {
    const shifts: ((t: Row[]) => void)[] = [
      (t) => void t.splice(5, 1), // r00005 (already read on page 1) leaves the filter: offset paging would skip r01000
      (t) => void t.push(row(0, { id: "r00000a" })), // a feed insert that sorts inside page 1: offset paging would repeat r00999
    ];
    for (const shift of shifts) {
      const table = Array.from({ length: PAGE + 3 }, (_, i) => row(i));
      const { client } = fakeTable(table, (n, t) => n === 1 && shift(t));
      const ids = (await fetchOpenBids(client, NOW)).map((r) => r.id);
      expect(new Set(ids).size).toBe(ids.length);
      for (let i = 0; i < PAGE + 3; i++) expect(ids).toContain(`r${pad(i)}`);
      expect(ids).toHaveLength(PAGE + 3);
    }
  });

  it("a row returned on two pages (page boundary sent again) is listed once: rows are kept by id", async () => {
    const table = Array.from({ length: PAGE + 2 }, (_, i) => row(i));
    const { client } = fakeTable(table, () => {}, true); // server sends the last row of page 1 again on page 2
    const ids = (await fetchOpenBids(client, NOW)).map((r) => r.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toHaveLength(PAGE + 2);
  });

  it("surfaces a read error instead of showing zero rows as real", async () => {
    const b: Record<string, unknown> = {};
    for (const m of ["select", "eq", "or", "gt", "order"]) b[m] = () => b;
    b.limit = () => Promise.resolve({ data: null, error: { message: "permission denied" } });
    await expect(fetchOpenBids({ from: () => b } as never, NOW)).rejects.toThrow("permission denied");
  });
});
