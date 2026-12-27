import { readFileSync } from "node:fs";
import { join } from "node:path";

const HERE = join(process.cwd(), "src/pages/fh/contracts");
import { describe, expect, it } from "vitest";
import {
  UNKNOWN,
  computeContract,
  computeEnterpriseSafeDraw,
  computeLateReceiptStress,
  revenueLadderBreaks,
  type EnterpriseInputs,
  type TimelineEvent,
} from "./ownerIncome";

// SYNTHETIC vectors written by finance-officer (copy of
// obsidian-dev/agent-office/reports/2026-12-24-fh-contracting-desk/owner-income-test-vectors.json).
const vectors = JSON.parse(
  readFileSync(join(HERE, "owner-income-test-vectors.json"), "utf8"),
) as {
  synthetic: boolean;
  conventions: { receipt_delay_weeks: number };
  cases: Array<{
    id: string;
    kind: string;
    title: string;
    inputs: Record<string, unknown>;
    expected: Record<string, unknown>;
  }>;
};

const enterpriseCases = vectors.cases.filter((c) => c.kind === "enterprise");
const timelineCases = vectors.cases.filter((c) => c.kind === "contract_timeline");

describe("owner-income vectors file", () => {
  it("is marked synthetic and holds every case", () => {
    expect(vectors.synthetic).toBe(true);
    expect(vectors.cases.map((c) => c.id).sort()).toEqual(["tv1", "tv2", "tv3", "tv4", "tv4b", "tv5", "tv6"]);
  });
});

describe("enterprise safe draw: every expected output in the vectors", () => {
  for (const c of enterpriseCases) {
    it(`${c.id}: ${c.title}`, () => {
      const r = computeEnterpriseSafeDraw(c.inputs as unknown as EnterpriseInputs, {
        receipt_delay_weeks: vectors.conventions.receipt_delay_weeks,
      });
      const exp = c.expected;
      const map: Record<string, unknown> = {
        K: r.K, H: r.H, B: r.B, low_balance: r.low_balance, S: r.S, M: r.M,
        safe_draw: r.safe_draw, status: r.status, unknown_causes: r.unknown_causes, solvency: r.solvency,
      };
      for (const key of Object.keys(exp)) {
        expect(map, `unmapped expected key ${key}`).toHaveProperty(key);
        expect(map[key], `${c.id}.${key}`).toEqual(exp[key]);
      }
    });
  }
});

describe("Adam's three named cases, asserted by name", () => {
  const byId = (id: string) => {
    const c = vectors.cases.find((x) => x.id === id)!;
    return computeEnterpriseSafeDraw(c.inputs as unknown as EnterpriseInputs);
  };
  it("the $1,800 ceiling", () => {
    const r = byId("tv1");
    expect(r.B).toBe(1800);
    expect(r.safe_draw).toBe(1800);
  });
  it("a new $2,000 obligation before the receipt gives a $0 safe draw", () => {
    const r = byId("tv2");
    expect(r.safe_draw).toBe(0);
    expect(r.status).toBe("DO NOT DRAW");
  });
  it("an already-counted $2,000 obligation is not deducted twice", () => {
    const r = byId("tv3");
    expect(r.K).toBe(6000);
    expect(r.safe_draw).toBe(1800);
    expect(r.obligations.filter((o) => o.obligation_id === "SYN-PO-B")).toHaveLength(1);
  });
});

describe("contract timeline and +30-day stress (F48, F51, F52)", () => {
  for (const c of timelineCases) {
    it(`${c.id}: ${c.title}`, () => {
      const inp = c.inputs as { events: TimelineEvent[]; stress_days: number };
      const s = computeLateReceiptStress(inp.events, inp.stress_days);
      const map: Record<string, unknown> = {
        F48_base: s.F48_base,
        F48_plus30: s.F48_plus,
        delta_F48: s.delta_F48,
        F51_base_days: s.base.F51_days,
        F51_plus30_days: s.plus.F51_days,
        most_negative_day_plus30: s.plus.most_negative_day,
      };
      for (const key of Object.keys(c.expected)) {
        expect(map, `unmapped expected key ${key}`).toHaveProperty(key);
        expect(map[key], `${c.id}.${key}`).toEqual(c.expected[key]);
      }
    });
  }
  it("a receipt with no date makes the timeline Unknown, not zero", () => {
    const s = computeLateReceiptStress([{ day: 0, amount: -100 }, { day: null, amount: 200, cleared: false }], 30);
    expect(s.F48_plus).toBe(UNKNOWN);
  });
});

describe("Unknown is never zero", () => {
  const base = (): EnterpriseInputs =>
    JSON.parse(JSON.stringify(vectors.cases.find((x) => x.id === "tv1")!.inputs)) as EnterpriseInputs;

  it("an obligation with no obligation_id makes K Unknown and the status Hold", () => {
    const i = base();
    i.new_lines = [{ amount: 50, due_week: 2 }];
    const r = computeEnterpriseSafeDraw(i);
    expect(r.K).toBe(UNKNOWN);
    expect(r.safe_draw).toBe(UNKNOWN);
    expect(r.status).toBe("HOLD");
  });
  it("params not approved holds even when every amount is present", () => {
    const i = base();
    i.params_approved = false;
    const r = computeEnterpriseSafeDraw(i);
    expect(r.safe_draw).toBe(1800);
    expect(r.status).toBe("HOLD");
  });
  it("an obligation due after week 13 goes to M, never also to K", () => {
    const i = base();
    i.beyond_13_weeks = [{ obligation_id: "SYN-LEASE-1", amount: 300, due_week: 20 }];
    const r = computeEnterpriseSafeDraw(i);
    expect(r.K).toBe(6000);
    expect(r.M).toBe(300);
    expect(r.safe_draw).toBe(1500);
  });
  it("an earmark that became an obligation is not counted in H", () => {
    const i = base();
    i.earmarks = [
      { earmark_id: "SYN-EM-1", amount: 2000, obligation_id: "SYN-PO-B" },
      { earmark_id: "SYN-EM-2", amount: 100 },
    ];
    const r = computeEnterpriseSafeDraw(i);
    expect(r.H).toBe(100);
  });
  it("no draw requested", () => {
    const i = base();
    i.requested_draw = 0;
    expect(computeEnterpriseSafeDraw(i).status).toBe("NO DRAW REQUESTED");
  });
});

describe("per-contract fields F38 to F47 (SYNTHETIC)", () => {
  const lines = { F1: 3000, F2: 200, F3: 0, F4: 50, F31: 1000, F32: 500, F33: 0, F34: 0, F35: 0, F36: 0 };
  const good = {
    direct_actual: lines,
    overhead_actual: 250,
    cleared_receipts: 10000,
    tau: { rate: 0.1, decision_id: "SYN-DECISION", date: "2026-12-24" },
    owner_hours_actual: 20,
    f46_obligations: [
      { obligation_id: "SYN-PO-X", amount: 400, kind: "ap" as const },
      { obligation_id: "SYN-PO-X", amount: 400, kind: "committed" as const },
      { obligation_id: "SYN-PO-Y", amount: 100, kind: "outlay" as const },
    ],
    unreleased_f6: 0,
  };
  it("computes F38 to F47 and counts an F46 obligation once", () => {
    const r = computeContract(good);
    expect(r.F38_actual).toBe(4750);
    expect(r.F39_actual).toBe(5000);
    expect(r.F41_actual).toBe(5250);
    expect(r.F42_actual).toBe(5000);
    expect(r.F45).toBe(500);
    expect(r.F46).toBe(500);
    expect(r.F44_pretax).toBe(250);
    expect(r.F47).toBe(10000 - 4750 - 250 - 500 - 500);
  });
  it("one Unknown cost line blocks F47 and makes F38 Unknown, never a partial sum", () => {
    const r = computeContract({ ...good, direct_actual: { ...lines, F33: null } });
    expect(r.F38_actual).toBe(UNKNOWN);
    expect(r.F47).toBe("Blocked");
  });
  it("tau not approved makes F45 Unknown and blocks F47 (no default rate)", () => {
    const r = computeContract({ ...good, tau: null });
    expect(r.F45).toBe(UNKNOWN);
    expect(r.F47).toBe("Blocked");
    expect(r.F47_block_causes.join(" ")).toMatch(/tax reserve rate not approved/);
  });
  it("Not assessed is never zero", () => {
    const r = computeContract({ ...good, direct_actual: { ...lines, F34: "not_assessed" } });
    expect(r.F38_actual).toBe(UNKNOWN);
  });
  it("revenue ladder breaks are reported, not corrected", () => {
    expect(revenueLadderBreaks({ F29: 5, F28: 4, F27: 10 })).toEqual(["F29 > F28"]);
  });
});

describe("no tax rate constant in the module", () => {
  it("source holds no numeric rate assigned to a tax/tau/reserve name", () => {
    const src = readFileSync(join(HERE, "ownerIncome.ts"), "utf8");
    expect(src).not.toMatch(/(tax|tau|reserve|rate)\w*\s*[:=]\s*0?\.\d+/i);
    expect(src).not.toMatch(/\b0\.(15|153|2|21|22|24|25|3)\b/);
  });
});
