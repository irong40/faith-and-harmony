// PREVIEW ONLY. Every record in this file is SYNTHETIC: no real contract, buyer,
// supplier, bank balance, tax rate or owner time log. The amounts restate the
// finance-officer test vectors (owner-income-test-vectors.json, tv2 and tv5) so
// the cards show the spec's own worked cases. Nothing here is read from a
// ledger, a bank or Supabase, and no tax rate is set: tau stays absent.
import type { ContractInputs, EnterpriseInputs, TimelineEvent } from "./ownerIncome";

export const OWNER_INCOME_SYNTHETIC_LABEL = "SYNTHETIC (spec test vectors tv2, tv5)";

/** Per-contract inputs for synthetic-0001. tau and owner hours are absent on purpose: they show as Unknown. */
export const CONTRACT_0001_INPUTS: ContractInputs = {
  direct_actual: {
    F1: 4000, // SYN-PO-A supplier (A)
    F2: 2000, // SYN-PO-B labor/subs (A)
    F3: 0,
    F4: 0,
    F31: 0, // freight billed later, counted in F46 as committed
    F32: 0,
    F33: 0,
    F34: 0,
    F35: 0,
    F36: 0,
  },
  overhead_actual: 300,
  cleared_receipts: 10000,
  any_receipt_unverified: false,
  tau: null,
  owner_hours_actual: null,
  f46_obligations: [{ obligation_id: "SYN-FRT-1", amount: 500, kind: "committed" }],
  unreleased_f6: 0,
  classification_block: true,
};

/** Contract cash timeline (tv5): supplier paid day 0, buyer receipt net 30, freight day 45. */
export const CONTRACT_0001_TIMELINE: TimelineEvent[] = [
  { day: 0, amount: -6000, what: "supplier payment SYN-PO-A/B", basis: "A" },
  { day: 30, amount: 10000, what: "buyer receipt SYN-INV-1 (net 30)", basis: "C", cleared: false },
  { day: 45, amount: -500, what: "freight bill SYN-FRT-1", basis: "C" },
];

/**
 * Enterprise inputs (tv2): $10,000 settled, $6,000 committed, $1,200 illustrative
 * reserve AMOUNT (not a rate), $1,000 floor, and a new $2,000 obligation due
 * before the next receipt. Expected safe draw: $0. params_approved is true only
 * inside this synthetic case; the live desk holds until Adam sets tau and L.
 */
export const ENTERPRISE_INPUTS: EnterpriseInputs = {
  params_approved: true,
  U: 10000,
  commitments: [
    { obligation_id: "SYN-PO-A", amount: 4000, due_week: 3 },
    { obligation_id: "SYN-PO-B", amount: 2000, due_week: 3 },
  ],
  new_lines: [{ obligation_id: "SYN-PO-C", amount: 2000, due_week: 2 }],
  earmarks: [],
  tax_reserve_T: 1200,
  floor_L: 1000,
  receipts: [{ invoice_id: "SYN-INV-1", amount: 3000, terms_week: 4, basis: "C" }],
  recurring_outflows_per_week: 0,
  beyond_13_weeks: [],
  other_assets: 0,
  other_liabilities: 0,
  requested_draw: 1800,
};
