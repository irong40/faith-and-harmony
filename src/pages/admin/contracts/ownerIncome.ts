/**
 * Per-contract owner income and enterprise safe draw (PREVIEW, SYNTHETIC DATA ONLY).
 *
 * Pure calculation module: no network, no database, no clock, no I/O.
 * Spec: obsidian-dev/agent-office/reports/2026-12-24-fh-contracting-desk/cfo-owner-income.md
 *   - sections B, C, D: per-contract fields F38 to F52
 *   - section E: enterprise safe draw  B = U - K - H - T - L ; safe = max(0, B - S - M)
 *   - section F: Virginia Code 13.1-1035 records check (F-1 equity, F-2 liquidity)
 *
 * Rules carried from the spec and enforced here:
 *   - A missing input is the word "Unknown", never 0 and never a partial sum (D.1, D.2).
 *   - No tax rate is a constant in this file. The tax reserve rate (tau) and the
 *     enterprise reserve amount T are always caller inputs; absent means Unknown (F45, E.1).
 *   - Obligations are one set keyed by obligation_id; a repeated id updates, never adds (E.4).
 *   - A contract's profit (F47) never authorizes a draw; only the enterprise figure can (E).
 *   - This module moves no money and decides nothing: it returns figures and a status.
 *
 * Money is carried internally as integer cents so sums are exact; results are dollars.
 */

export const UNKNOWN = "Unknown" as const;
export type Unknown = typeof UNKNOWN;
export type Amount = number | Unknown;

const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const toCents = (dollars: number): number => Math.round(dollars * 100);
const toDollars = (cents: number): number => cents / 100;

/** Sum that refuses to guess: any Unknown (or null/undefined) input makes the whole sum Unknown (D.2). */
export function sumKnown(values: Array<number | null | undefined | Unknown>): Amount {
  let cents = 0;
  for (const v of values) {
    if (!isNum(v)) return UNKNOWN;
    cents += toCents(v);
  }
  return toDollars(cents);
}

const sub = (a: Amount, b: Amount): Amount => (isNum(a) && isNum(b) ? toDollars(toCents(a) - toCents(b)) : UNKNOWN);

// ---------------------------------------------------------------------------
// Section E: enterprise safe draw
// ---------------------------------------------------------------------------

export interface ObligationLine {
  obligation_id?: string | null;
  amount: number | null;
  due_week: number | null;
  source?: string;
  missing?: string;
}

export interface EarmarkLine {
  earmark_id: string;
  amount: number | null;
  /** Set when the earmark has become an obligation; it then leaves H (E.4 item 4). */
  obligation_id?: string | null;
}

export interface ReceiptLine {
  invoice_id: string;
  amount: number | null;
  /** Week the invoice's stated terms produce. null = no stated terms: left out, listed as Unknown timing. */
  terms_week: number | null;
  basis?: string;
}

export interface EnterpriseInputs {
  /** Adam has approved the tax reserve method and the floor (decision id on file). */
  params_approved: boolean;
  U: number | null;
  commitments: ObligationLine[];
  new_lines: ObligationLine[];
  earmarks: EarmarkLine[];
  /** Approved tax reserve still to hold, as an AMOUNT the caller computed under Adam's approved method. */
  tax_reserve_T: number | null;
  floor_L: number | null;
  receipts: ReceiptLine[];
  recurring_outflows_per_week: number | null;
  beyond_13_weeks: ObligationLine[];
  other_assets: number | null;
  other_liabilities: number | null;
  requested_draw: number | null;
}

export interface EnterpriseOptions {
  /** Late-receipt stress in weeks (spec: +30 days, rounded up to whole weeks = 5). */
  receipt_delay_weeks?: number;
  /** Forecast horizon in weeks (spec: 13). */
  horizon_weeks?: number;
}

export type DrawStatus = "PASS" | "DO NOT DRAW" | "HOLD" | "NO DRAW REQUESTED";
export type CheckResult = "PASS" | "FAIL" | Unknown;

export interface EnterpriseResult {
  K: Amount;
  H: Amount;
  T: Amount;
  L: Amount;
  M: Amount;
  B: Amount;
  low_balance: Amount;
  /** Lowest stressed balance week (1-based), or Unknown. */
  low_week: number | Unknown;
  S: Amount;
  safe_draw: Amount;
  /** Stressed balances, week 1..horizon; empty when any input is Unknown. */
  weekly_balances: number[];
  /** Base (unshifted) balances shown beside the stressed ones; the stressed ones govern. */
  weekly_balances_base: number[];
  solvency: {
    assets_after: Amount;
    liabilities: Amount;
    F1: CheckResult;
    low_after_draw: Amount;
    F2: CheckResult;
  };
  status: DrawStatus;
  unknown_causes: string[];
  hold_reasons: string[];
  /** Receipts left out of the forecast because no terms were stated. */
  unknown_timing: string[];
  /** The deduplicated obligation set, one entry per obligation_id. */
  obligations: Array<{ obligation_id: string; amount: number | null; due_week: number | null; in: "K" | "M" }>;
}

export const SPEC_RECEIPT_DELAY_WEEKS = Math.ceil(30 / 7); // +30 days stress, whole weeks (= 5)
export const SPEC_HORIZON_WEEKS = 13;

interface SetMember {
  obligation_id: string;
  amount: number | null;
  due_week: number | null;
}

/**
 * E.4: build ONE set keyed by obligation_id from every source line.
 * A line whose id is already in the set updates that member (amount and due week) and adds nothing.
 */
export function buildObligationSet(
  lines: ObligationLine[],
  unknownCauses: string[],
): Map<string, SetMember> {
  const set = new Map<string, SetMember>();
  for (const line of lines) {
    const id = line.obligation_id;
    if (!id) {
      unknownCauses.push("obligation with no obligation_id");
      continue;
    }
    // Repeated id: update in place, never add a second member.
    set.set(id, { obligation_id: id, amount: line.amount, due_week: line.due_week });
  }
  return set;
}

export function computeEnterpriseSafeDraw(
  inp: EnterpriseInputs,
  opts: EnterpriseOptions = {},
): EnterpriseResult {
  const delay = opts.receipt_delay_weeks ?? SPEC_RECEIPT_DELAY_WEEKS;
  const horizon = opts.horizon_weeks ?? SPEC_HORIZON_WEEKS;
  const causes: string[] = [];
  const hold: string[] = [];
  const unknownTiming: string[] = [];

  if (!isNum(inp.U)) causes.push("U");

  // E.4: one set across commitments, new lines and beyond-13-week lines.
  const set = buildObligationSet(
    [...(inp.commitments ?? []), ...(inp.new_lines ?? []), ...(inp.beyond_13_weeks ?? [])],
    causes,
  );

  const obligations: EnterpriseResult["obligations"] = [];
  let kCents = 0;
  let mCents = 0;
  let kUnknown = false;
  let mUnknown = false;
  for (const m of set.values()) {
    if (!isNum(m.due_week)) {
      causes.push(`${m.obligation_id} due_week`);
      kUnknown = true;
      obligations.push({ ...m, in: "K" });
      continue;
    }
    const inK = m.due_week <= horizon; // past due (<= 0) is included in K
    obligations.push({ ...m, in: inK ? "K" : "M" });
    if (!isNum(m.amount)) {
      causes.push(`${m.obligation_id} amount`);
      if (inK) kUnknown = true;
      else mUnknown = true;
      continue;
    }
    if (inK) kCents += toCents(m.amount);
    else mCents += toCents(m.amount);
  }
  if (causes.includes("obligation with no obligation_id")) kUnknown = true;

  // H: earmarks, excluding any that has become an obligation in the set (E.4 item 4).
  let hCents = 0;
  let hUnknown = false;
  for (const e of inp.earmarks ?? []) {
    if (e.obligation_id && set.has(e.obligation_id)) continue;
    if (!isNum(e.amount)) {
      causes.push(`${e.earmark_id} amount`);
      hUnknown = true;
      continue;
    }
    hCents += toCents(e.amount);
  }

  if (!isNum(inp.tax_reserve_T)) causes.push("tax_reserve_T");
  if (!isNum(inp.floor_L)) causes.push("floor_L");
  if (!isNum(inp.recurring_outflows_per_week)) causes.push("recurring_outflows_per_week");

  let receiptsUnknown = false;
  for (const r of inp.receipts ?? []) {
    if (!isNum(r.amount)) {
      causes.push(`${r.invoice_id} amount`);
      receiptsUnknown = true;
    } else if (!isNum(r.terms_week)) {
      unknownTiming.push(r.invoice_id);
    }
  }

  if (!isNum(inp.other_assets)) causes.push("other_assets");
  if (!isNum(inp.other_liabilities)) causes.push("other_liabilities");
  if (!isNum(inp.requested_draw)) causes.push("requested_draw");
  if (!inp.params_approved) hold.push("tax reserve method and floor not approved by Adam");

  const K: Amount = kUnknown ? UNKNOWN : toDollars(kCents);
  const M: Amount = mUnknown ? UNKNOWN : toDollars(mCents);
  const H: Amount = hUnknown ? UNKNOWN : toDollars(hCents);
  const T: Amount = isNum(inp.tax_reserve_T) ? inp.tax_reserve_T : UNKNOWN;
  const L: Amount = isNum(inp.floor_L) ? inp.floor_L : UNKNOWN;
  const U: Amount = isNum(inp.U) ? inp.U : UNKNOWN;

  const B = sub(sub(sub(sub(U, K), H), T), L);

  // E.3: 13-week stressed forecast, only when every input it reads is known.
  const forecastKnown =
    isNum(U) && isNum(H) && isNum(T) && !kUnknown && !receiptsUnknown && isNum(inp.recurring_outflows_per_week);

  let weekly: number[] = [];
  let weeklyBase: number[] = [];
  let low: Amount = UNKNOWN;
  let lowWeek: number | Unknown = UNKNOWN;
  if (forecastKnown) {
    const run = (shift: number): number[] => {
      const outByWeek = new Array<number>(horizon + 1).fill(0);
      const inByWeek = new Array<number>(horizon + 1).fill(0);
      for (const m of set.values()) {
        if (!isNum(m.due_week) || !isNum(m.amount) || m.due_week > horizon) continue;
        outByWeek[Math.max(1, m.due_week)] += toCents(m.amount);
      }
      for (const r of inp.receipts ?? []) {
        if (!isNum(r.amount) || !isNum(r.terms_week)) continue;
        const w = Math.max(1, r.terms_week + shift);
        if (w <= horizon) inByWeek[w] += toCents(r.amount);
      }
      const recurring = toCents(inp.recurring_outflows_per_week as number);
      let bal = toCents(U as number) - toCents(H as number) - toCents(T as number);
      const out: number[] = [];
      for (let w = 1; w <= horizon; w++) {
        bal = bal - outByWeek[w] - recurring + inByWeek[w];
        out.push(bal);
      }
      return out;
    };
    const stressedCents = run(delay);
    weekly = stressedCents.map(toDollars);
    weeklyBase = run(0).map(toDollars);
    let minC = stressedCents[0];
    let minW = 1;
    stressedCents.forEach((c, i) => {
      if (c < minC) {
        minC = c;
        minW = i + 1;
      }
    });
    low = toDollars(minC);
    lowWeek = minW;
  }

  // S = max(0, B - (low - L)) ; safe = max(0, B - S - M), floored to the cent.
  let S: Amount = UNKNOWN;
  let safe: Amount = UNKNOWN;
  if (isNum(B) && isNum(low) && isNum(L) && isNum(M)) {
    const sC = Math.max(0, toCents(B) - (toCents(low) - toCents(L)));
    S = toDollars(sC);
    safe = toDollars(Math.max(0, Math.floor(toCents(B) - sC - toCents(M))));
  }

  // Section F: records check against Va. Code 13.1-1035 A.1 and A.2.
  const D = inp.requested_draw;
  let assetsAfter: Amount = UNKNOWN;
  let liabilities: Amount = UNKNOWN;
  let F1: CheckResult = UNKNOWN;
  let lowAfter: Amount = UNKNOWN;
  let F2: CheckResult = UNKNOWN;
  if (isNum(U) && isNum(D) && isNum(inp.other_assets)) {
    assetsAfter = toDollars(toCents(U) - toCents(D) + toCents(inp.other_assets));
  }
  if (isNum(K) && isNum(M) && isNum(inp.other_liabilities)) {
    liabilities = toDollars(toCents(K) + toCents(M) + toCents(inp.other_liabilities));
  }
  if (isNum(assetsAfter) && isNum(liabilities)) F1 = assetsAfter >= liabilities ? "PASS" : "FAIL";
  if (isNum(low) && isNum(D) && isNum(M) && weekly.length > 0) {
    lowAfter = toDollars(toCents(low) - toCents(D));
    const week13After = toCents(weekly[weekly.length - 1]) - toCents(D);
    // F-2 tests against 0 (the floor L is a business choice, not a statutory test),
    // and M must be met from the week-13 balance (contracted receipts after week 13 are not
    // credited here: more cautious).
    F2 = toCents(lowAfter) >= 0 && week13After >= toCents(M) ? "PASS" : "FAIL";
  }

  let status: DrawStatus;
  if (causes.length > 0 || hold.length > 0 || !isNum(safe) || F1 === UNKNOWN || F2 === UNKNOWN) {
    status = "HOLD";
  } else if ((D as number) === 0) {
    status = "NO DRAW REQUESTED";
  } else if (toCents(D as number) <= toCents(safe) && F1 === "PASS" && F2 === "PASS") {
    status = "PASS";
  } else {
    status = "DO NOT DRAW";
  }

  return {
    K, H, T, L, M, B,
    low_balance: low,
    low_week: lowWeek,
    S,
    safe_draw: safe,
    weekly_balances: weekly,
    weekly_balances_base: weeklyBase,
    solvency: { assets_after: assetsAfter, liabilities, F1, low_after_draw: lowAfter, F2 },
    status,
    unknown_causes: causes,
    hold_reasons: hold,
    unknown_timing: unknownTiming,
    obligations,
  };
}

// ---------------------------------------------------------------------------
// Section C: contract cash timeline (F48, F49, F51, F52)
// ---------------------------------------------------------------------------

export interface TimelineEvent {
  day: number | null;
  /** Negative = cash out, positive = cash in. */
  amount: number | null;
  what?: string;
  basis?: string;
  /** For a receipt: has it cleared? Only uncleared receipts move under the stress. */
  cleared?: boolean;
}

export interface TimelinePoint {
  day: number;
  cum_in: number;
  cum_out: number;
  net: number;
}

export interface TimelineResult {
  F49: TimelinePoint[] | Unknown;
  F48: Amount;
  F51_days: number | Unknown;
  most_negative_day: number | Unknown;
}

/** F48, F49, F51 for one set of dated events. Any event with a missing day or amount makes all Unknown. */
export function computeTimeline(events: TimelineEvent[]): TimelineResult {
  if (events.some((e) => !isNum(e.day) || !isNum(e.amount))) {
    return { F49: UNKNOWN, F48: UNKNOWN, F51_days: UNKNOWN, most_negative_day: UNKNOWN };
  }
  const byDay = new Map<number, { inC: number; outC: number }>();
  for (const e of events) {
    const d = e.day as number;
    const cur = byDay.get(d) ?? { inC: 0, outC: 0 };
    const c = toCents(e.amount as number);
    if (c >= 0) cur.inC += c;
    else cur.outC += -c;
    byDay.set(d, cur);
  }
  const days = [...byDay.keys()].sort((a, b) => a - b);
  let cumIn = 0;
  let cumOut = 0;
  let peak = 0;
  let mostNegDay: number | Unknown = UNKNOWN;
  let mostNeg = 0;
  let firstOut: number | null = null;
  let recovered: number | null = null;
  const series: TimelinePoint[] = [];
  for (const d of days) {
    const v = byDay.get(d)!;
    cumIn += v.inC;
    cumOut += v.outC;
    const net = cumIn - cumOut;
    if (v.outC > 0 && firstOut === null) firstOut = d;
    if (cumOut - cumIn > peak) peak = cumOut - cumIn;
    if (net < mostNeg) {
      mostNeg = net;
      mostNegDay = d;
    }
    if (firstOut !== null && recovered === null && net >= 0 && d > firstOut) recovered = d;
    series.push({ day: d, cum_in: toDollars(cumIn), cum_out: toDollars(cumOut), net: toDollars(net) });
  }
  return {
    F49: series,
    F48: toDollars(peak),
    F51_days: firstOut !== null && recovered !== null ? recovered - firstOut : UNKNOWN,
    most_negative_day: mostNegDay,
  };
}

export interface StressResult {
  base: TimelineResult;
  plus: TimelineResult;
  F48_base: Amount;
  F48_plus: Amount;
  delta_F48: Amount;
}

/** F52: move every receipt that has not cleared stressDays later; cleared items and cash-out dates stay. */
export function computeLateReceiptStress(events: TimelineEvent[], stressDays: number): StressResult {
  const shifted = events.map((e) =>
    isNum(e.amount) && e.amount > 0 && e.cleared === false && isNum(e.day) ? { ...e, day: e.day + stressDays } : e,
  );
  const base = computeTimeline(events);
  const plus = computeTimeline(shifted);
  return { base, plus, F48_base: base.F48, F48_plus: plus.F48, delta_F48: sub(plus.F48, base.F48) };
}

// ---------------------------------------------------------------------------
// Sections B, C, D: per-contract fields F38 to F47
// ---------------------------------------------------------------------------

/** One cost line in one column (E, C or A). null = Unknown, "not_assessed" = Not assessed. */
export type LineValue = number | null | "not_assessed";

export const DIRECT_COST_LINES = ["F1", "F2", "F3", "F4", "F31", "F32", "F33", "F34", "F35", "F36"] as const;
export type DirectCostLine = (typeof DIRECT_COST_LINES)[number];

export interface F46Obligation {
  obligation_id: string | null;
  amount: number | null;
  /** ap = open AP (F19); committed = committed not yet billed; outlay = future cash-out in open-milestone F48. */
  kind: "ap" | "committed" | "outlay";
}

export interface ContractInputs {
  /** Actual-view direct cost lines (A column). */
  direct_actual: Partial<Record<DirectCostLine, LineValue>>;
  /** F37 (A): allocated overhead from closed months; null = Unknown (pool month not closed). */
  overhead_actual: number | null;
  /** F29: cleared receipts. null = Unknown (an unverified receipt or no ledger_ref). */
  cleared_receipts: number | null;
  /** True when any receipt counted in F29 is unverified or lacks a ledger_ref (D.3 item 1). */
  any_receipt_unverified?: boolean;
  /** Tax reserve rate tau as Adam approved it, with decision id. Absent = Unknown. Never defaulted. */
  tau?: { rate: number; decision_id: string; date: string } | null;
  /** F43 (A): logged owner hours. null = Unknown until a time log exists. */
  owner_hours_actual: number | null;
  /** F46 obligations, deduplicated by obligation_id with priority ap > committed > outlay. */
  f46_obligations: F46Obligation[];
  /** Unreleased F6 risk and rework reserve. null = Unknown. */
  unreleased_f6: number | null;
  /** D.3 item 6: classification changed or (real contract) accountant confirmation missing. */
  classification_block?: boolean;
}

export interface ContractResult {
  F38_actual: Amount;
  F39_actual: Amount;
  F40_actual: Amount;
  F41_actual: Amount;
  F41_pct: number | Unknown;
  F42_actual: Amount;
  F42_pct: number | Unknown;
  F43_actual: Amount;
  F44_pretax: Amount;
  F44_after_reserve: Amount;
  F45: Amount;
  F46: Amount;
  /** Proposed cash to the owner, this contract. A PROPOSAL ONLY; never authorizes a draw. */
  F47: Amount | "Blocked";
  F47_block_causes: string[];
  unknown_causes: string[];
}

const KIND_RANK: Record<F46Obligation["kind"], number> = { ap: 0, committed: 1, outlay: 2 };

/** F46: each obligation once by obligation_id; an id in AP is not added again via the later terms. */
export function computeF46(obligations: F46Obligation[], unreleasedF6: number | null, causes: string[]): Amount {
  const byId = new Map<string, F46Obligation>();
  let unknown = false;
  for (const o of obligations) {
    if (!o.obligation_id) {
      causes.push("F46 obligation with no obligation_id");
      unknown = true;
      continue;
    }
    const prev = byId.get(o.obligation_id);
    if (!prev || KIND_RANK[o.kind] < KIND_RANK[prev.kind]) byId.set(o.obligation_id, o);
  }
  const vals: Array<number | null> = [...byId.values()].map((o) => {
    if (!isNum(o.amount)) causes.push(`F46 ${o.obligation_id} amount`);
    return o.amount;
  });
  if (!isNum(unreleasedF6)) causes.push("F46 unreleased F6");
  if (unknown) return UNKNOWN;
  return sumKnown([...vals, unreleasedF6]);
}

export function computeContract(inp: ContractInputs): ContractResult {
  const causes: string[] = [];
  const block: string[] = [];

  // F38 (A): Unknown or Not assessed on any line makes the whole total Unknown (D.2).
  const lineVals = DIRECT_COST_LINES.map((k) => {
    const v = inp.direct_actual[k];
    if (v === "not_assessed") {
      causes.push(`${k} not assessed`);
      return null;
    }
    if (!isNum(v)) {
      causes.push(`${k} actual`);
      return null;
    }
    return v;
  });
  const F38 = sumKnown(lineVals);
  if (!isNum(F38)) block.push("D.3-2 a direct cost line is Unknown or Not assessed");

  const F37: Amount = isNum(inp.overhead_actual) ? inp.overhead_actual : UNKNOWN;
  if (!isNum(F37)) {
    causes.push("F37 actual");
    block.push("D.3-3 F37 (A) Unknown");
  }
  const F39 = sumKnown([F38, F37]);

  const F40: Amount = isNum(inp.cleared_receipts) ? inp.cleared_receipts : UNKNOWN;
  if (!isNum(F40)) causes.push("F29 cleared receipts");
  if (inp.any_receipt_unverified || !isNum(F40)) block.push("D.3-1 a receipt is unverified or has no ledger_ref");

  const F41 = sub(F40, F38);
  const F41_pct: number | Unknown = isNum(F41) && isNum(F40) && F40 !== 0 ? F41 / F40 : UNKNOWN;
  const F42 = sub(F40, F39);
  const F42_pct: number | Unknown = isNum(F42) && isNum(F40) && F40 !== 0 ? F42 / F40 : UNKNOWN;

  // F45 = max(F42, 0) x tau ; tau only from Adam's approval, never defaulted.
  let F45: Amount = UNKNOWN;
  const tau = inp.tau;
  if (!tau || !isNum(tau.rate) || !tau.decision_id) {
    causes.push("tau not approved");
    block.push("D.3-4 tax reserve rate not approved");
  } else if (isNum(F42)) {
    F45 = toDollars(Math.round(Math.max(toCents(F42), 0) * tau.rate));
  }

  const F43: Amount = isNum(inp.owner_hours_actual) ? inp.owner_hours_actual : UNKNOWN;
  if (!isNum(F43)) causes.push("F43 owner hours (no time log)");
  const F44_pretax: Amount = isNum(F42) && isNum(F43) && F43 > 0 ? F42 / F43 : UNKNOWN;
  const F44_after: Amount = isNum(F42) && isNum(F45) && isNum(F43) && F43 > 0 ? (F42 - F45) / F43 : UNKNOWN;

  const f46Causes: string[] = [];
  const F46 = computeF46(inp.f46_obligations, inp.unreleased_f6, f46Causes);
  causes.push(...f46Causes);
  if (!isNum(F46)) block.push("D.3-5 an F46 input is Unknown");
  if (inp.classification_block) block.push("D.3-6 tax classification not confirmed for this spec");

  let F47: Amount | "Blocked" = "Blocked";
  if (block.length === 0 && isNum(F40) && isNum(F38) && isNum(F37) && isNum(F45) && isNum(F46)) {
    F47 = toDollars(Math.max(0, toCents(F40) - toCents(F38) - toCents(F37) - toCents(F45) - toCents(F46)));
  }

  return {
    F38_actual: F38,
    F39_actual: F39,
    F40_actual: F40,
    F41_actual: F41,
    F41_pct,
    F42_actual: F42,
    F42_pct,
    F43_actual: F43,
    F44_pretax,
    F44_after_reserve: F44_after,
    F45,
    F46,
    F47,
    F47_block_causes: block,
    unknown_causes: causes,
  };
}

/** Section A ordering checks: F29 <= F28 <= F27 <= F26 <= F25 <= F24 <= F23. Returns the breaks, never corrects them. */
export function revenueLadderBreaks(r: Partial<Record<"F23" | "F24" | "F25" | "F26" | "F27" | "F28" | "F29", number | null>>): string[] {
  const order = ["F29", "F28", "F27", "F26", "F25", "F24", "F23"] as const;
  const out: string[] = [];
  for (let i = 0; i < order.length - 1; i++) {
    const lo = r[order[i]];
    const hi = r[order[i + 1]];
    if (isNum(lo) && isNum(hi) && toCents(lo) > toCents(hi)) out.push(`${order[i]} > ${order[i + 1]}`);
  }
  return out;
}
