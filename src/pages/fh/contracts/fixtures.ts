// PREVIEW ONLY. Every record in this file is SYNTHETIC: no real agency,
// solicitation, supplier, person or company. Opportunity rows are shaped like the
// real public.bd_opportunities columns (supabase/migrations/20260708120000).
// Nothing here is read from, or written to, any database.

import type { ContractType } from "./contractMgmt";

export interface SyntheticOpportunity {
  id: string;
  notice_id: string;
  source: "sam.gov" | "eva" | "bonfire" | "grants.gov" | "other";
  solicitation_number: string | null;
  title: string;
  agency: string | null;
  sub_agency: string | null;
  description: string | null;
  naics_code: string | null;
  psc_code: string | null;
  set_aside: string | null;
  estimated_value: number | null;
  response_deadline: string | null; // timestamptz, ISO
  posted_date: string | null;
  place_city: string | null;
  place_state: string | null;
  ui_link: string | null;
  screen: string | null;
  decision: string | null;
  rationale: string | null;
  outcome: "pending" | "won" | "lost" | "no-award";
  submitted_at: string | null;
  /** FH job number, given only when Adam accepts the contract for pursuit. Unique, never reused. */
  fh_number: string | null;
  /** Read from the solicitation. Missing means nobody has checked it yet. */
  contract_type?: ContractType | null;
  progress_payments?: boolean | null;
}

export const SYNTHETIC_LABEL = "SYNTHETIC, historical-style";

export const OPPORTUNITIES: SyntheticOpportunity[] = [
  {
    id: "synthetic-0001",
    notice_id: "SYNTH-NOTICE-0001",
    source: "other",
    solicitation_number: "SYNTH-SOL-0001",
    title: "SYNTHETIC: Handheld radio kits (portal says paper-only; attachment requires electronic price total)",
    agency: "SYNTHETIC Agency A (not a real buyer)",
    sub_agency: "SYNTHETIC Office of Supply",
    description:
      "Synthetic text. The portal page says paper submissions only. Attachment 3 says the offeror must enter an electronic price total. Insurance proof, a credential and one required form are not on file.",
    naics_code: "334220",
    psc_code: "5820",
    set_aside: "SYNTHETIC set-aside text",
    estimated_value: 48000,
    response_deadline: "2027-01-06T19:00:00Z",
    posted_date: "2026-12-10",
    place_city: "Synthetic City",
    place_state: "VA",
    ui_link: null,
    screen: "relevant",
    decision: "BID",
    rationale: "Synthetic rationale: fits product lane; submission method conflicts.",
    outcome: "pending",
    submitted_at: null,
    fh_number: "FH-2027-0001",
  },
  {
    id: "synthetic-0002",
    notice_id: "SYNTH-NOTICE-0002",
    source: "other",
    solicitation_number: null,
    title: "SYNTHETIC: Radio kits, same buyer, re-posted notice (possible duplicate of 0001)",
    agency: "SYNTHETIC Agency A (not a real buyer)",
    sub_agency: "SYNTHETIC Office of Supply",
    description: "Synthetic re-post with no solicitation number and no deadline stated.",
    naics_code: "334220",
    psc_code: "5820",
    set_aside: null,
    estimated_value: null,
    response_deadline: null,
    posted_date: "2026-12-18",
    place_city: null,
    place_state: "VA",
    ui_link: null,
    screen: "relevant",
    decision: null,
    rationale: null,
    outcome: "pending",
    submitted_at: null,
    fh_number: null,
  },
  {
    id: "synthetic-0003",
    notice_id: "SYNTH-NOTICE-0003",
    source: "other",
    solicitation_number: "SYNTH-SOL-0003",
    title: "SYNTHETIC: Facility signage supply (on hold for a buyer clarification)",
    agency: "SYNTHETIC Agency B (not a real buyer)",
    sub_agency: null,
    description: "Synthetic text. Buyer clarification pending on delivery location.",
    naics_code: "339950",
    psc_code: "9905",
    set_aside: "SYNTHETIC set-aside text",
    estimated_value: 12500,
    response_deadline: "2027-01-20T21:00:00Z",
    posted_date: "2026-12-12",
    place_city: "Synthetic Town",
    place_state: "NC",
    ui_link: null,
    screen: "relevant",
    decision: "TEAMING",
    rationale: "Synthetic rationale.",
    outcome: "pending",
    submitted_at: null,
    fh_number: "FH-2027-0002",
    contract_type: "firm_fixed_price",
    progress_payments: false,
  },
];

// Open bids from the synthetic bid feed that have not reached the CEO inbox yet.
// Several have no decision; two carry a veteran set-aside. All SYNTHETIC.
function feedRow(n: string, title: string, setAside: string | null, decision: string | null, deadline: string | null, naics: string, value: number | null): SyntheticOpportunity {
  return {
    id: `synthetic-${n}`, notice_id: `SYNTH-NOTICE-${n}`, source: "other", solicitation_number: `SYNTH-SOL-${n}`,
    title: `SYNTHETIC: ${title}`, agency: "SYNTHETIC Agency C (not a real buyer)", sub_agency: null,
    description: "Synthetic bid feed row. No real buyer or solicitation.", naics_code: naics, psc_code: null,
    set_aside: setAside, estimated_value: value, response_deadline: deadline, posted_date: "2026-12-20",
    place_city: null, place_state: "VA", ui_link: null, screen: decision ? "relevant" : null, decision,
    rationale: null, outcome: "pending", submitted_at: null, fh_number: null,
  };
}

export const FEED_OPEN_BIDS: SyntheticOpportunity[] = [
  feedRow("0004", "Janitorial supplies, quarterly delivery", "SYNTHETIC Service-Disabled Veteran-Owned Small Business (SDVOSB) set-aside", null, "2027-01-12T20:00:00Z", "424130", 18000),
  feedRow("0005", "Office furniture replacement", "SYNTHETIC Total Small Business set-aside", null, "2027-01-15T20:00:00Z", "337214", 30000),
  feedRow("0006", "Safety vests and hard hats", "SYNTHETIC Veteran-Owned Small Business (VOSB) set-aside", "NO-BID", "2027-01-09T20:00:00Z", "339113", 9500),
  feedRow("0007", "Printer toner, blanket order", null, null, null, "424120", null),
];

/** Every open bid: the CEO inbox rows plus feed rows with no decision yet. */
export const ALL_OPEN_BIDS: SyntheticOpportunity[] = [...OPPORTUNITIES, ...FEED_OPEN_BIDS];

/** Veteran set-aside test on the notice's set-aside text (SDVOSB, VOSB, SAM codes SDVOSBC/VSA/VSS). */
export function isVeteranSetAside(setAside: string | null): boolean {
  return setAside != null && /\b(sdvosbc?|vosb|vsa|vss)\b|veteran/i.test(setAside);
}

export type Compliance = "compliant" | "partial" | "non_compliant" | "not_addressed" | "unknown" | "blocked" | "clarification";

export interface SyntheticRequirement {
  requirement: string;
  section: string;
  status: Compliance;
  mandatory: boolean;
  evidence: string;
}

// Only opportunity 0001 has a fixture compliance matrix (addendum C-2).
export const REQUIREMENTS_0001: SyntheticRequirement[] = [
  { requirement: "Submission method", section: "Portal page vs Attachment 3", status: "clarification", mandatory: true, evidence: "Portal: paper only. Attachment 3: electronic price total. Ask the buyer." },
  { requirement: "Electronic price total entered", section: "Attachment 3", status: "blocked", mandatory: true, evidence: "Blocked by the submission-method conflict" },
  { requirement: "Certificate of insurance", section: "Section 7", status: "unknown", mandatory: true, evidence: "Unknown: no insurance proof on file" },
  { requirement: "Required credential", section: "Section 8", status: "unknown", mandatory: true, evidence: "Unknown: no credential proof on file" },
  { requirement: "Required buyer form", section: "Attachment 1", status: "not_addressed", mandatory: true, evidence: "Form not completed" },
  { requirement: "Delivery within stated window", section: "Section 4", status: "unknown", mandatory: false, evidence: "Unknown: supplier lead time not quoted" },
];

export interface SyntheticSupplier {
  id: string;
  legal_name: string;
  dba: string | null;
  dedup_key: string;
  authorization: string | null;
  lead_time_days: number | null;
  warranty: string | null;
  payment_terms: string | null;
  w9_on_file: boolean | null;
  duplicate_of: string | null;
  contacts: string;
}

export const SUPPLIERS: SyntheticSupplier[] = [
  { id: "synthetic-sup-1", legal_name: "SYNTHETIC Supplier One LLC", dba: null, dedup_key: "synthetic supplier one", authorization: null, lead_time_days: null, warranty: null, payment_terms: null, w9_on_file: null, duplicate_of: null, contacts: "SYNTHETIC contact, no real person" },
  { id: "synthetic-sup-2", legal_name: "Synthetic Supplier One, L.L.C.", dba: "SynthOne", dedup_key: "synthetic supplier one", authorization: "SYNTHETIC reseller note (not a real document)", lead_time_days: 21, warranty: "12 months (synthetic)", payment_terms: "Net 30 (synthetic)", w9_on_file: false, duplicate_of: "synthetic-sup-1", contacts: "SYNTHETIC contact, no real person" },
];

export interface SyntheticAgencyContact {
  id: string;
  agency: string;
  office: string;
  role: string;
  contact: string;
  source: string;
}

export const AGENCY_CONTACTS: SyntheticAgencyContact[] = [
  { id: "synthetic-ac-1", agency: "SYNTHETIC Agency A (not a real buyer)", office: "SYNTHETIC Office of Supply", role: "contracting officer", contact: "SYNTHETIC, no real person or address", source: "Synthetic notice point of contact" },
];

// Finance gate lines for 0001 (cfo-gate.md section 3). Every value is Unknown or
// a labeled synthetic estimate; the gate cannot pass.
export interface GateLine {
  code: string;
  label: string;
  e: string;
  c: string;
  a: string;
  source: string;
}

export const GATE_0001: GateLine[] = [
  { code: "F1", label: "Item cost", e: "Unknown: no supplier quote", c: "—", a: "—", source: "Supplier quote (none yet)" },
  { code: "F2", label: "Freight", e: "Unknown: FOB term not stated (supplier)", c: "—", a: "—", source: "Supplier" },
  { code: "F3", label: "Sales/use tax", e: "Unknown: buyer exemption document (bd-contracts-officer)", c: "—", a: "—", source: "Buyer" },
  { code: "F5", label: "Landed cost", e: "Unknown (depends on F1, F2, F3)", c: "—", a: "—", source: "Computed once inputs exist" },
  { code: "F7/F8", label: "Owner time", e: "Unknown: internal hourly rate (Adam)", c: "—", a: "—", source: "Adam sets the rate" },
  { code: "F9", label: "Contract revenue", e: "Unknown: no bid price revision", c: "—", a: "—", source: "Bid revision (none)" },
  { code: "F11", label: "Net profit", e: "Unknown", c: "—", a: "—", source: "Computed once inputs exist" },
  { code: "F16", label: "Peak working capital", e: "Unknown", c: "—", a: "—", source: "Computed once inputs exist" },
];

export const GATE_FAIL_REASONS = [
  "freight Unknown",
  "tax Unknown",
  "internal hourly rate not set (Adam)",
  "margin floor not set (Adam)",
];
