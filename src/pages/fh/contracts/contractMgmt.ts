// PREVIEW ONLY. Contract management after award: rules and one SYNTHETIC awarded contract.
// No real buyer, contract, supplier or amount. Nothing here is read from, or written to, any database.
// The rules match section 19 of the desk schema (v_clin_balances, v_clin_funding_alerts, contract_as_of,
// v_reminders_due). A null amount is Unknown and never 0.
import type { SyntheticOpportunity } from "./fixtures";
import type { OfficeTask, YourPart } from "./workspaceFixtures";

export type ContractType =
  | "firm_fixed_price" | "fixed_price_economic_price_adjustment" | "fixed_price_incentive" | "cost_plus_fixed_fee"
  | "cost_plus_incentive_fee" | "cost_plus_award_fee" | "cost_no_fee" | "cost_sharing" | "time_and_materials"
  | "labor_hour" | "unknown";

/** DFARS 242.7502(a): cost, incentive, T&M and labor-hour contracts, and progress payments, need an accounting system. */
export function accountingNotice(type: ContractType | null | undefined, progressPayments: boolean | null | undefined): string | null {
  const t = type ?? "unknown";
  if (t.startsWith("cost_") || t === "fixed_price_incentive" || t === "time_and_materials" || t === "labor_hour" || progressPayments)
    return "needs an approved accounting system";
  if (t === "unknown") return "contract type unknown: check the solicitation";
  if (progressPayments == null) return "progress payments not checked: check the solicitation";
  return null;
}

export type ClauseFlag =
  | "cmmc" | "domestic_sourcing" | "limitations_on_subcontracting" | "nonmanufacturer_rule" | "funding_limit"
  | "invoice_form" | "e_invoicing" | "option";

export interface Clause {
  id: string;
  number: string;
  title: string;
  requirement: string;
  owner: string;
  proof: "none" | "in_progress" | "met" | "not_applicable";
  proofDoc: string | null;
  proofDue?: string;
  flowdown: "required" | "required_if" | "no" | "unknown";
  flags: ClauseFlag[];
  /** Copied from this contract's own clause. Never a built-in default. */
  notice?: { pct: number; days: number; measure: "costs_incurred" | "amount_payable_incl_termination" };
  subcontractLimitPct?: number;
  source: string | null;
  verified: boolean;
  lastAffirmed?: string;
}

export interface Line {
  id: string;
  clin: string;
  description: string;
  optionNo?: number;
  addedByMod?: string;
  extended: number;
  funded: number | null;
  ceiling: number | null;
  clauseId: string | null;
  spent: number;
}

export interface LineChange {
  lineId: string;
  funded?: number;
  ceiling?: number;
  extended?: number;
}

export interface Mod {
  number: string;
  kinds: string[];
  status: "received_unsigned" | "signed";
  received: string;
  signedOn: string | null;
  /** 1, 2, 3 in the order signed. Null until signed. */
  sequence: number | null;
  funding: number;
  ceiling: number;
  newPeriodEnd?: string;
  scope?: string;
  doc: string;
  lines: LineChange[];
}

export interface Forecast {
  lineId: string;
  asOf: string;
  days: number;
  expected: number;
  payable?: number;
  termination?: number;
}

export interface Invoice {
  no: string;
  status: "draft" | "approved_for_issue" | "submitted" | "rejected" | "paid";
  lines: { lineId: string; amount: number }[];
  portal: string;
  acceptedOn: string;
  submittedOn: string | null;
  evidence: string | null;
  rejectedOn?: string;
  reason?: string;
  resubmissionOf?: string;
}

export interface OptionPeriod {
  no: number;
  label: string;
  start: string;
  end: string;
  noticeBy: string | null;
  exerciseBy: string | null;
  exerciseMod: string | null;
  adamDecided: boolean;
}

export interface Deliverable {
  cdrl: string;
  title: string;
  recipient: string;
  due: string;
  status: "not_started" | "drafting" | "ready_for_adam" | "submitted" | "accepted";
  proof: string | null;
  reminderDays: number[];
  owner: string;
}

export interface SupplierPo {
  no: string;
  kind: "supply_po" | "subcontract";
  supplier: string;
  amount: number;
  status: "draft" | "pending_approval" | "approved";
  neededBy: string;
  checks: { clauseId: string; status: "unchecked" | "carried" | "not_required"; reason?: string }[];
}

export interface AwardedContract {
  opp: SyntheticOpportunity;
  asOf: string;
  type: ContractType;
  progressPayments: boolean;
  instrument: string;
  awardSignedOn: string | null;
  periodStart: string;
  periodEnd: string;
  funded: number;
  ceiling: number;
  clauses: Clause[];
  lines: Line[];
  mods: Mod[];
  forecasts: Forecast[];
  invoices: Invoice[];
  options: OptionPeriod[];
  deliverables: Deliverable[];
  pos: SupplierPo[];
  cpars: { period: string; received: string; commentBy: string; doc: string }[];
}

export const FORECAST_MAX_AGE_DAYS = 30;
const OPTION_LEAD_DAYS = 30;
/** fh.settings proof_lead_days and affirmation_lead_days (schema 19). */
const PROOF_LEAD_DAYS = 30;
const AFFIRMATION_LEAD_DAYS = 60;
const BILLED = new Set<Invoice["status"]>(["submitted", "paid"]);

export function addDays(iso: string, n: number): string {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

export const usd = (n: number) => n.toLocaleString("en-US", { style: "currency", currency: "USD" });

export type LineStatus = "active" | "option_not_exercised";
export type LineNow = Line & { status: LineStatus };

/** Mods in force after signed mod number `through`. An unsigned mod never counts. */
export function signedMods(c: AwardedContract, through = Infinity): Mod[] {
  return c.mods
    .filter((m) => m.status === "signed" && m.sequence != null && m.sequence <= through)
    .sort((a, b) => a.sequence! - b.sequence!);
}

export function linesAsOf(c: AwardedContract, through = Infinity): LineNow[] {
  const mods = signedMods(c, through);
  const inForce = new Set(mods.map((m) => m.number));
  return c.lines
    .filter((l) => !l.addedByMod || inForce.has(l.addedByMod))
    .map((l) => {
      const out: LineNow = { ...l, status: "active" };
      if (l.optionNo != null) {
        const opt = c.options.find((o) => o.no === l.optionNo);
        if (!opt?.exerciseMod || !inForce.has(opt.exerciseMod)) out.status = "option_not_exercised";
      }
      for (const ch of mods.flatMap((m) => m.lines).filter((x) => x.lineId === l.id)) {
        out.extended += ch.extended ?? 0;
        // An Unknown amount on an original line stays Unknown; an option or added line starts at nothing.
        if (ch.funded != null && (out.funded != null || l.optionNo != null || l.addedByMod)) out.funded = (out.funded ?? 0) + ch.funded;
        if (ch.ceiling != null) out.ceiling = (out.ceiling ?? 0) + ch.ceiling;
      }
      return out;
    });
}

export function contractAsOf(c: AwardedContract, through = Infinity) {
  const mods = signedMods(c, through);
  const lines = linesAsOf(c, through);
  return {
    version: mods.length,
    funded: mods.reduce((s, m) => s + m.funding, c.funded),
    ceiling: mods.reduce((s, m) => s + m.ceiling, c.ceiling),
    periodStart: c.periodStart,
    periodEnd: mods.reduce((end, m) => m.newPeriodEnd ?? c.options.find((o) => o.exerciseMod === m.number)?.end ?? end, c.periodEnd),
    price: lines.filter((l) => l.status === "active").reduce((s, l) => s + l.extended, 0),
    scope: mods.filter((m) => m.scope).map((m) => ({ mod: m.number, text: m.scope! })),
    lines,
  };
}

export function balance(c: AwardedContract, line: LineNow) {
  const billed = c.invoices
    .filter((i) => BILLED.has(i.status))
    .flatMap((i) => i.lines)
    .filter((l) => l.lineId === line.id)
    .reduce((s, l) => s + l.amount, 0);
  return {
    billed,
    leftToBill: line.funded == null ? null : line.funded - billed,
    leftUnderCeiling: line.ceiling == null ? null : line.ceiling - billed,
    usedPct: line.funded ? (100 * line.spent) / line.funded : null,
  };
}

export type FundingState = "alert" | "within_limit" | "forecast_needed" | "check_clause" | "link_clause" | "no_funding_recorded" | "not_applicable";

export function fundingState(c: AwardedContract, line: LineNow) {
  const none = { clause: undefined, trigger: null, used: null, expected: null, projected: null };
  if (line.status !== "active" || !c.clauses.some((k) => k.flags.includes("funding_limit"))) return { state: "not_applicable" as FundingState, ...none };
  const clause = c.clauses.find((k) => k.id === line.clauseId);
  if (!clause) return { state: "link_clause" as FundingState, ...none };
  if (!clause.verified || !clause.notice) return { state: "check_clause" as FundingState, ...none, clause };
  if (!line.funded) return { state: "no_funding_recorded" as FundingState, ...none, clause };
  const { pct, days, measure } = clause.notice;
  const trigger = (line.funded * pct) / 100;
  const f = c.forecasts
    .filter((x) => x.lineId === line.id && x.days === days && x.asOf <= c.asOf && x.asOf >= addDays(c.asOf, -FORECAST_MAX_AGE_DAYS))
    .sort((a, b) => b.asOf.localeCompare(a.asOf))[0];
  const used = measure === "costs_incurred" ? line.spent : f?.payable != null && f.termination != null ? f.payable + f.termination : null;
  if (!f || used == null) return { state: "forecast_needed" as FundingState, ...none, clause, trigger };
  const projected = used + f.expected;
  // FAR 52.232-22 says "will exceed"; DFARS 252.232-7007 says "will approximate".
  const over = measure === "costs_incurred" ? projected > trigger : projected >= trigger;
  return { state: (over ? "alert" : "within_limit") as FundingState, clause, trigger, used, expected: f.expected, projected };
}

/** The notice the desk drafts. Only Adam sends it. */
export function fundingNoticeText(c: AwardedContract, line: LineNow): string | null {
  const s = fundingState(c, line);
  if (s.state !== "alert" || !s.clause?.notice || s.used == null || s.expected == null || s.projected == null || s.trigger == null) return null;
  const what = s.clause.notice.measure === "costs_incurred" ? "costs incurred to date" : "the amount payable to date, including termination cost,";
  return (
    `Contract ${c.instrument}, line ${line.clin} (${c.opp.fh_number}). Under ${s.clause.number}, Faith and Harmony LLC gives notice that ${what} ` +
    `of ${usd(s.used)} plus ${usd(s.expected)} expected in the next ${s.clause.notice.days} days will reach ${usd(s.projected)}, against ` +
    `${s.clause.notice.pct} percent of the ${usd(line.funded!)} now allotted to this line (${usd(s.trigger)}).`
  );
}

export function optionState(c: AwardedContract, o: OptionPeriod): "exercised" | "dates_unknown" | "past_exercise_date" | "notice_window_open" | "not_yet_open" {
  if (o.exerciseMod && signedMods(c).some((m) => m.number === o.exerciseMod)) return "exercised";
  const first = o.noticeBy ?? o.exerciseBy;
  if (!first) return "dates_unknown";
  if (o.exerciseBy && o.exerciseBy < c.asOf) return "past_exercise_date";
  return c.asOf >= addDays(first, -OPTION_LEAD_DAYS) ? "notice_window_open" : "not_yet_open";
}

/** Subcontract share of the base price: committed subcontracts against active base lines. */
export function subcontractShare(c: AwardedContract) {
  const price = linesAsOf(c).filter((l) => l.status === "active" && l.optionNo == null).reduce((s, l) => s + l.extended, 0);
  const committed = c.pos.filter((p) => p.kind === "subcontract" && p.status === "approved").reduce((s, p) => s + p.amount, 0);
  return { price, committed, pct: price ? (100 * committed) / price : null };
}

export const unchecked = (p: SupplierPo) => p.checks.filter((k) => k.status === "unchecked").length;
/** v_po_flowdown.state: with no clause list on the contract, nothing has been checked, so the order is never complete. */
export type FlowdownState = "clause_list_missing" | "unchecked" | "complete";
export const poFlowdown = (c: AwardedContract, p: SupplierPo): FlowdownState =>
  c.clauses.length === 0 ? "clause_list_missing" : unchecked(p) > 0 ? "unchecked" : "complete";
const proofDue = (c: AwardedContract, k: Clause) => (k.proofDue ? addDays(k.proofDue, -PROOF_LEAD_DAYS) : c.periodStart);
/** O4: a deliverable to prepare, inside its earliest reminder. Routed by its owner (adam goes to Your part). */
const toPrepare = (c: AwardedContract, d: Deliverable) =>
  (d.status === "not_started" || d.status === "drafting") && c.asOf >= addDays(d.due, -Math.max(...d.reminderDays));
export const invoiceTotal = (i: Invoice) => i.lines.reduce((s, l) => s + l.amount, 0);

const byDue = (a: { due: string | null }, b: { due: string | null }) => (a.due ?? "9999").localeCompare(b.due ?? "9999");

/** Everything that waits on Adam, worked out from the contract record, next due first. */
export function contractYourPart(c: AwardedContract): YourPart[] {
  const out: YourPart[] = [];
  const now = contractAsOf(c);
  for (const l of now.lines)
    if (fundingNoticeText(c, l))
      out.push({ next: `Funding notice for CLIN ${l.clin}: review and send`, due: c.asOf, document: "Draft funding notice", button: "Review and send", tab: "lines" });
  for (const i of c.invoices) {
    if (i.status === "approved_for_issue")
      out.push({ next: `Submit invoice ${i.no} in ${i.portal}`, due: addDays(i.acceptedOn, 5), document: `Invoice ${i.no}`, button: "Record as submitted", tab: "invoices" });
    if (i.status === "rejected") {
      const fix = c.invoices.find((x) => x.resubmissionOf === i.no);
      if (!fix || fix.status === "draft")
        out.push({ next: `Invoice ${i.no} was rejected (${i.reason}). Approve the corrected invoice`, due: addDays(i.rejectedOn!, 3), document: fix ? `Invoice ${fix.no} draft` : null, button: "Approve invoice", tab: "invoices" });
    }
  }
  for (const d of c.deliverables) {
    if (d.status === "ready_for_adam")
      out.push({ next: `Send CDRL ${d.cdrl}, ${d.title}, to ${d.recipient}`, due: d.due, document: `CDRL ${d.cdrl} final draft`, button: "Review and send", tab: "deliverables" });
    if (d.owner === "adam" && toPrepare(c, d))
      out.push({ next: `Prepare CDRL ${d.cdrl}: ${d.title}`, due: d.due, document: null, button: "Open deliverable", tab: "deliverables" });
  }
  for (const p of c.cpars)
    out.push({ next: `Read the CPARS evaluation for ${p.period}. A comment is optional`, due: p.commentBy, document: p.doc, button: "Open evaluation", tab: "deliverables" });
  for (const m of c.mods)
    if (m.status === "received_unsigned")
      out.push({ next: `Review and sign mod ${m.number}`, due: addDays(m.received, 5), document: m.doc, button: "Review and sign", tab: "changes" });
  for (const o of c.options)
    if (optionState(c, o) === "notice_window_open" && !o.adamDecided)
      out.push({ next: `${o.label}: decide whether F&H wants it exercised`, due: o.noticeBy ?? o.exerciseBy, document: null, button: "Record decision", tab: "options" });
  for (const p of c.pos)
    if (p.status === "pending_approval" && poFlowdown(c, p) === "complete")
      out.push({ next: `Approve ${p.kind === "subcontract" ? "subcontract" : "supplier PO"} ${p.no}`, due: p.neededBy, document: `${p.no} draft`, button: "Approve", tab: "clauses" });
  for (const k of c.clauses) {
    if (k.owner === "adam" && (k.proof === "none" || k.proof === "in_progress"))
      out.push({ next: `Provide proof for clause ${k.number}`, due: proofDue(c, k), document: null, button: "Add proof", tab: "clauses" });
    if (k.flags.includes("cmmc") && k.lastAffirmed) {
      const due = `${Number(k.lastAffirmed.slice(0, 4)) + 1}${k.lastAffirmed.slice(4)}`;
      if (c.asOf >= addDays(due, -AFFIRMATION_LEAD_DAYS)) out.push({ next: "Affirm CMMC status in SPRS", due, document: null, button: "Record affirmation", tab: "clauses" });
    }
    // Y11 ':none': a CMMC clause with no affirmation on record is due from the start of the contract.
    if (k.flags.includes("cmmc") && !k.lastAffirmed)
      out.push({ next: "Affirm CMMC status in SPRS", due: c.periodStart, document: null, button: "Record affirmation", tab: "clauses" });
  }
  return out.sort(byDue);
}

/** Work the office does on the same contract (v_reminders_due rows whose owner is not adam). Never Adam's. */
export function contractOfficeDoing(c: AwardedContract): OfficeTask[] {
  const out: OfficeTask[] = [];
  // O1: nothing else can fire on a contract whose clauses were never entered.
  if (c.clauses.length === 0) out.push({ task: `Enter the clause list for ${c.opp.fh_number}`, owner: "bd-contracts-officer", due: c.periodStart });
  // O3: link_clause, forecast_needed and no_funding_recorded.
  for (const l of linesAsOf(c)) {
    const s = fundingState(c, l);
    if (s.state === "forecast_needed") out.push({ task: `Cost forecast needed for CLIN ${l.clin}, next ${s.clause!.notice!.days} days`, owner: "finance-officer", due: c.asOf });
    if (s.state === "link_clause") out.push({ task: `Link the funding clause to CLIN ${l.clin}`, owner: "bd-contracts-officer", due: c.asOf });
    if (s.state === "no_funding_recorded") out.push({ task: `Record the funding on CLIN ${l.clin}`, owner: "finance-officer", due: c.asOf });
  }
  for (const k of c.clauses) {
    // O2
    if (!k.verified) out.push({ task: `Check clause ${k.number} against the contract text`, owner: "bd-contracts-officer", due: addDays(c.asOf, 5) });
    // Y9 for an office owner
    if (k.owner !== "adam" && (k.proof === "none" || k.proof === "in_progress"))
      out.push({ task: `Provide proof for clause ${k.number}`, owner: k.owner, due: proofDue(c, k) });
  }
  // O4 for an office owner (an Adam-owned deliverable is in Your part)
  for (const d of c.deliverables) if (d.owner !== "adam" && toPrepare(c, d)) out.push({ task: `Prepare CDRL ${d.cdrl}: ${d.title}`, owner: d.owner, due: d.due });
  // O5
  for (const p of c.pos)
    if (p.status !== "approved" && unchecked(p) > 0) out.push({ task: `Check ${unchecked(p)} flow-down clauses on ${p.no}`, owner: "bd-contracts-officer", due: p.neededBy });
  // O6
  for (const o of c.options)
    if (optionState(c, o) === "dates_unknown") out.push({ task: `Enter the option dates for ${o.label} from the contract`, owner: "bd-contracts-officer", due: addDays(c.asOf, 5) });
  return out.sort(byDue);
}

/** Contract dates for the desk calendar (v_contract_calendar). Your part and office items, the CPARS comment
 *  date among them, come from the workspace. Every deliverable's due date stays on the calendar (the view drops
 *  only waived ones, and this model has no waived status); reminders are only for deliverables not yet delivered. */
export function contractCalendar(c: AwardedContract): { date: string | null; what: string; who: string }[] {
  const out: { date: string | null; what: string; who: string }[] = [];
  for (const d of c.deliverables) {
    out.push({ date: d.due, what: `CDRL ${d.cdrl} due: ${d.title}`, who: d.owner });
    if (d.status === "submitted" || d.status === "accepted") continue; // delivered: no reminders
    for (const n of d.reminderDays) out.push({ date: addDays(d.due, -n), what: `Reminder, ${n} ${n === 1 ? "day" : "days"} before CDRL ${d.cdrl}`, who: d.owner });
  }
  for (const o of c.options)
    if (optionState(c, o) !== "exercised") {
      out.push({ date: o.noticeBy, what: `${o.label}: buyer's preliminary notice due`, who: "buyer" });
      out.push({ date: o.exerciseBy, what: `${o.label}: last day for the buyer to exercise`, who: "buyer" });
    }
  out.push({ date: contractAsOf(c).periodEnd, what: "Period of performance ends", who: "buyer" });
  return out;
}

export const AWARDED: AwardedContract[] = [
  {
    opp: {
      id: "synthetic-0008", notice_id: "SYNTH-NOTICE-0008", source: "other", solicitation_number: "SYNTH-SOL-0008",
      title: "SYNTHETIC: Tower and bridge inspection support (awarded example)", agency: "SYNTHETIC Agency D (not a real buyer)", sub_agency: "SYNTHETIC Field Office",
      description: "Synthetic awarded contract. It shows contract management after award.", naics_code: "541990", psc_code: null, set_aside: "SYNTHETIC set-aside text",
      estimated_value: null, response_deadline: "2026-08-14T20:00:00Z", posted_date: "2026-07-20", place_city: null, place_state: "VA", ui_link: null, screen: "relevant",
      decision: "BID", rationale: "Synthetic rationale.", outcome: "won", submitted_at: "2026-08-13T18:00:00Z", fh_number: "FH-2027-0003",
    },
    asOf: "2026-12-26",
    type: "time_and_materials",
    progressPayments: false,
    instrument: "SYNTH-AWARD-0008",
    awardSignedOn: "2026-09-24",
    periodStart: "2026-10-01",
    periodEnd: "2027-09-30",
    funded: 60000,
    ceiling: 250000,
    clauses: [
      { id: "k22", number: "FAR 52.232-22", title: "Limitation of Funds", requirement: "Tell the contracting officer in writing before costs pass the notice point.", owner: "finance-officer", proof: "not_applicable", proofDoc: null, flowdown: "no", flags: ["funding_limit"], notice: { pct: 75, days: 60, measure: "costs_incurred" }, source: "SYNTHETIC contract, page 12", verified: true },
      { id: "k7007", number: "DFARS 252.232-7007", title: "Limitation of Government's Obligation", requirement: "Tell the contracting officer in writing before the amount payable, with termination cost, reaches the notice point.", owner: "finance-officer", proof: "not_applicable", proofDoc: null, flowdown: "no", flags: ["funding_limit"], notice: { pct: 85, days: 90, measure: "amount_payable_incl_termination" }, source: "SYNTHETIC contract, page 13", verified: true },
      { id: "kwawf", number: "DFARS 252.232-7006", title: "Wide Area WorkFlow Payment Instructions", requirement: "Submit invoices in PIEE (WAWF).", owner: "finance-officer", proof: "met", proofDoc: "SYNTHETIC WAWF receipt.pdf", flowdown: "no", flags: ["e_invoicing"], source: "SYNTHETIC contract, page 14", verified: true },
      { id: "kcmmc", number: "DFARS 252.204-7021", title: "CMMC level requirement", requirement: "Hold the CMMC status the contract names and affirm it every year in SPRS.", owner: "adam", proof: "none", proofDoc: null, proofDue: "2027-02-20", flowdown: "required_if", flags: ["cmmc"], source: "SYNTHETIC contract, page 15", verified: true, lastAffirmed: "2026-02-10" },
      { id: "klos", number: "FAR 52.219-14", title: "Limitations on Subcontracting", requirement: "Keep the share paid to subcontractors that are not similarly situated at or under the limit.", owner: "bd-contracts-officer", proof: "in_progress", proofDoc: null, flowdown: "no", flags: ["limitations_on_subcontracting"], subcontractLimitPct: 50, source: "SYNTHETIC contract, page 16", verified: true },
      { id: "kba", number: "DFARS 252.225-7001", title: "Buy American and Balance of Payments Program", requirement: "Deliver domestic end products unless the contract lists an exception.", owner: "bd-contracts-officer", proof: "in_progress", proofDoc: null, flowdown: "unknown", flags: ["domestic_sourcing"], source: "SYNTHETIC contract, page 17", verified: true },
      { id: "knmr", number: "13 CFR 121.406", title: "Nonmanufacturer rule", requirement: "Supply the product of a small business manufacturer made in the United States, or have a waiver.", owner: "bd-contracts-officer", proof: "none", proofDoc: null, flowdown: "unknown", flags: ["nonmanufacturer_rule"], source: null, verified: false },
    ],
    lines: [
      { id: "l1", clin: "0001", description: "Inspection labor", extended: 90000, funded: 40000, ceiling: 90000, clauseId: "k22", spent: 31000 },
      { id: "l2", clin: "0002", description: "Materials and travel", extended: 20000, funded: 20000, ceiling: null, clauseId: "k7007", spent: 7400 },
      { id: "l3", clin: "0003", description: "Two more sites", addedByMod: "P00002", extended: 0, funded: null, ceiling: null, clauseId: null, spent: 0 },
      { id: "l9", clin: "1001", description: "Inspection labor, option year 1", optionNo: 1, extended: 92000, funded: null, ceiling: null, clauseId: "k22", spent: 0 },
    ],
    mods: [
      { number: "P00001", kinds: ["funding"], status: "signed", received: "2026-10-20", signedOn: "2026-10-22", sequence: 1, funding: 10000, ceiling: 0, doc: "SYNTHETIC P00001 signed.pdf", lines: [{ lineId: "l1", funded: 10000 }] },
      { number: "P00002", kinds: ["line items", "funding", "ceiling", "period of performance", "scope"], status: "signed", received: "2026-11-12", signedOn: "2026-11-16", sequence: 2, funding: 5000, ceiling: 5000, newPeriodEnd: "2027-11-30", scope: "Adds two inspection sites.", doc: "SYNTHETIC P00002 signed.pdf", lines: [{ lineId: "l3", funded: 5000, ceiling: 5000, extended: 5000 }] },
      { number: "P00003", kinds: ["funding"], status: "received_unsigned", received: "2026-12-23", signedOn: null, sequence: null, funding: 25000, ceiling: 0, doc: "SYNTHETIC P00003 unsigned.pdf", lines: [{ lineId: "l1", funded: 25000 }] },
    ],
    forecasts: [
      { lineId: "l1", asOf: "2026-12-20", days: 60, expected: 9500 },
      { lineId: "l2", asOf: "2026-12-20", days: 90, expected: 2500, payable: 7400, termination: 1000 },
    ],
    invoices: [
      { no: "SYN-INV-0001", status: "paid", lines: [{ lineId: "l1", amount: 18000 }], portal: "PIEE (WAWF)", acceptedOn: "2026-11-02", submittedOn: "2026-11-04", evidence: "SYNTHETIC WAWF receipt 1.pdf" },
      { no: "SYN-INV-0002", status: "rejected", lines: [{ lineId: "l1", amount: 6000 }], portal: "PIEE (WAWF)", acceptedOn: "2026-12-15", submittedOn: "2026-12-18", evidence: "SYNTHETIC WAWF receipt 2.pdf", rejectedOn: "2026-12-24", reason: "missing receiving report number" },
      { no: "SYN-INV-0003", status: "draft", lines: [{ lineId: "l1", amount: 6000 }], portal: "PIEE (WAWF)", acceptedOn: "2026-12-15", submittedOn: null, evidence: null, resubmissionOf: "SYN-INV-0002" },
      { no: "SYN-INV-0004", status: "approved_for_issue", lines: [{ lineId: "l2", amount: 4200 }], portal: "PIEE (WAWF)", acceptedOn: "2026-12-23", submittedOn: null, evidence: null },
    ],
    options: [
      { no: 1, label: "Option Year 1", start: "2027-12-01", end: "2028-11-30", noticeBy: "2027-01-20", exerciseBy: "2027-03-20", exerciseMod: null, adamDecided: false },
      { no: 2, label: "Option Year 2", start: "2028-12-01", end: "2029-11-30", noticeBy: null, exerciseBy: null, exerciseMod: null, adamDecided: false },
    ],
    deliverables: [
      { cdrl: "A001", title: "Monthly status report, December", recipient: "SYNTHETIC contracting officer's representative", due: "2027-01-05", status: "ready_for_adam", proof: null, reminderDays: [14, 7, 1], owner: "technical-writer" },
      { cdrl: "A002", title: "Site inspection report, sites 1 to 4", recipient: "SYNTHETIC contracting officer's representative", due: "2027-01-08", status: "drafting", proof: null, reminderDays: [14, 7, 1], owner: "technical-writer" },
      { cdrl: "A003", title: "Safety plan", recipient: "SYNTHETIC contracting officer's representative", due: "2026-10-15", status: "accepted", proof: "SYNTHETIC acceptance email.pdf", reminderDays: [14, 7, 1], owner: "technical-writer" },
    ],
    pos: [
      { no: "SYN-SUB-0001", kind: "subcontract", supplier: "SYNTHETIC Supplier One LLC", amount: 40000, status: "approved", neededBy: "2026-10-05", checks: [{ clauseId: "kcmmc", status: "not_required", reason: "No FCI or CUI goes to this subcontractor" }, { clauseId: "kba", status: "carried" }] },
      { no: "SYN-PO-0002", kind: "supply_po", supplier: "SYNTHETIC Supplier One LLC", amount: 3100, status: "pending_approval", neededBy: "2027-01-08", checks: [{ clauseId: "kcmmc", status: "not_required", reason: "Off-the-shelf parts" }, { clauseId: "kba", status: "carried" }, { clauseId: "knmr", status: "carried" }] },
      { no: "SYN-SUB-0003", kind: "subcontract", supplier: "SYNTHETIC Supplier Two LLC", amount: 12000, status: "draft", neededBy: "2027-01-22", checks: [{ clauseId: "kcmmc", status: "unchecked" }, { clauseId: "kba", status: "unchecked" }, { clauseId: "knmr", status: "carried" }] },
    ],
    cpars: [{ period: "Oct 1 to Dec 15, 2026", received: "2026-12-22", commentBy: "2027-01-05", doc: "SYNTHETIC interim evaluation.pdf" }],
  },
];

export const awardedFor = (id: string) => AWARDED.find((c) => c.opp.id === id);

// ---------- one search across past work ----------
export type HolderType = "fh" | "adam_individual" | "partner";
export interface PastWork {
  kind: "Bid line" | "Supplier quote" | "Awarded line" | "Past performance" | "CPARS";
  holder: HolderType;
  holderName: string;
  text: string;
  partNumber: string | null;
  money: number | null;
  moneyKind: string;
  date: string;
  agency: string;
  naics: string | null;
  contractId: string | null;
  fh: string | null;
}

const FH = "Faith and Harmony LLC";
export const PAST_WORK: PastWork[] = [
  { kind: "Awarded line", holder: "fh", holderName: FH, text: "CLIN 0001 inspection labor, tower and bridge", partNumber: null, money: 90000, moneyKind: "awarded price", date: "2026-10-01", agency: "SYNTHETIC Agency D", naics: "541990", contractId: "synthetic-0008", fh: "FH-2027-0003" },
  { kind: "Bid line", holder: "fh", holderName: FH, text: "CLIN 0001 inspection labor, tower and bridge", partNumber: null, money: 90000, moneyKind: "bid price", date: "2026-08-13", agency: "SYNTHETIC Agency D", naics: "541990", contractId: "synthetic-0008", fh: "FH-2027-0003" },
  { kind: "Supplier quote", holder: "fh", holderName: FH, text: "SYNTHETIC Supplier One LLC, handheld radio kit with charger", partNumber: "SYN-RK-1234", money: 412.5, moneyKind: "supplier unit price", date: "2026-12-11", agency: "SYNTHETIC Agency A", naics: "334220", contractId: "synthetic-0001", fh: "FH-2027-0001" },
  { kind: "Supplier quote", holder: "fh", holderName: FH, text: "SYNTHETIC Supplier Two LLC, aluminum facility sign, 24 by 36 inches", partNumber: "SYN-SGN-2436", money: null, moneyKind: "supplier unit price", date: "2026-12-14", agency: "SYNTHETIC Agency B", naics: "339950", contractId: "synthetic-0003", fh: "FH-2027-0002" },
  { kind: "CPARS", holder: "fh", holderName: FH, text: "Interim evaluation, tower and bridge inspection", partNumber: null, money: null, moneyKind: "", date: "2026-12-15", agency: "SYNTHETIC Agency D", naics: "541990", contractId: "synthetic-0008", fh: "FH-2027-0003" },
  { kind: "Past performance", holder: "partner", holderName: "SYNTHETIC Partner Inc", text: "Bridge inspection, 12 spans", partNumber: null, money: 640000, moneyKind: "contract value", date: "2024-05-30", agency: "SYNTHETIC Agency E", naics: "541330", contractId: null, fh: null },
  { kind: "Past performance", holder: "adam_individual", holderName: "Adam Pierce, individual work", text: "SYNTHETIC security assessment support", partNumber: null, money: null, moneyKind: "contract value", date: "2023-03-01", agency: "SYNTHETIC Agency F", naics: "541519", contractId: null, fh: null },
];

/** Every word must match (or any word, for a whole title). Agency and NAICS narrow the list. */
export function searchPastWork(q: string, agency = "", naics = "", any = false): PastWork[] {
  const words = q.toLowerCase().split(/\s+/).filter((w) => w.length > (any ? 3 : 0) && !(any && w.startsWith("synthetic")));
  if (q.trim() && !words.length) return [];
  return PAST_WORK.filter((r) => {
    const hay = `${r.kind} ${r.holderName} ${r.text} ${r.partNumber ?? ""} ${r.fh ?? ""}`.toLowerCase();
    const hit = (w: string) => hay.includes(w);
    return (
      (!words.length || (any ? words.some(hit) : words.every(hit))) &&
      r.agency.toLowerCase().includes(agency.trim().toLowerCase()) &&
      (r.naics ?? "").startsWith(naics.trim())
    );
  }).sort((a, b) => b.date.localeCompare(a.date));
}
