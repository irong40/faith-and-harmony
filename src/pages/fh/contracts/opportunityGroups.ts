// Opportunity keys K1-K5 (bd-lifecycle.md section 4.1) and deadline bands (DL-1 to DL-6) for the
// read-only desk. Pure functions over rows already read; nothing here reads or writes a database.
import type { SyntheticOpportunity } from "./fixtures";

type Row = Pick<
  SyntheticOpportunity,
  "id" | "notice_id" | "source" | "solicitation_number" | "title" | "agency" | "sub_agency" | "ui_link" | "posted_date" | "response_deadline"
>;

/** K2 solicitation number: upper case, every non-alphanumeric removed (same rule as fh.v_opportunity_groups). */
export function normSolicitation(s: string | null | undefined): string {
  return (s ?? "").replace(/[^A-Za-z0-9]/g, "").toUpperCase();
}

/** K2 top-level agency: the first dotted segment, trimmed, upper case (same rule as fh.v_opportunity_groups). */
export function topAgency(a: string | null | undefined): string {
  return (a ?? "").split(".")[0].trim().toUpperCase();
}

/** K3 exact agency match: the full agency path and office, compared as stored (only spaces at the ends trimmed). */
function exactAgency(r: Row): string {
  return `${(r.agency ?? "").trim()}|${(r.sub_agency ?? "").trim()}`;
}

/**
 * K4 original link. SAM `/opp/<id>/view` and `/workspace/contract/opp/<id>/view` reduce to the notice id;
 * eVA `rfp_id_lot` (+ `rfp_id_round`) reduces to the lot, so rounds of one lot form one group.
 * Any other link: scheme, case, query order-insensitive host+path. No link: null (no K4 key).
 */
export function linkKey(link: string | null | undefined): string | null {
  const raw = (link ?? "").trim();
  if (!raw) return null;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return `other:${raw.toLowerCase()}`;
  }
  const host = u.hostname.toLowerCase().replace(/^www\./, "");
  if (host.endsWith("sam.gov")) {
    const m = u.pathname.match(/\/opp\/([^/]+)\/view\/?$/i);
    if (m) return `sam:${m[1].toLowerCase()}`;
  }
  const lot = u.searchParams.get("rfp_id_lot");
  if (lot) return `eva:${lot.trim().toUpperCase()}`;
  return `other:${host}${u.pathname.replace(/\/+$/, "").toLowerCase()}`;
}

/** The ET calendar date (YYYY-MM-DD) of a timestamp. */
export function etDate(ts: string | Date): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(
    new Date(ts),
  );
}

function titleTokens(t: string): Set<string> {
  return new Set(
    t
      .toLowerCase()
      .replace(/[^a-z0-9 ]/g, " ")
      .split(/\s+/)
      .filter((w) => w.length > 0),
  );
}

/** Jaccard similarity of title words; K5 "near-identical" is 0.8 or more. */
export function titleSimilarity(a: string, b: string): number {
  const A = titleTokens(a);
  const B = titleTokens(b);
  if (A.size === 0 && B.size === 0) return 1;
  let inter = 0;
  for (const w of A) if (B.has(w)) inter++;
  return inter / (A.size + B.size - inter);
}
export const K5_TITLE_SIMILARITY = 0.8;

export interface OpportunityGroups {
  /** Row id -> group id (the id of the group's current row). */
  groupOf: Map<string, string>;
  /** Group id -> rows in the group, newest first. */
  members: Map<string, Row[]>;
  /** Ids of rows flagged "possible duplicate" (K3 cross-source without exact agency, K5 near match). Never merged. */
  possibleDuplicate: Set<string>;
}

function newer(a: Row, b: Row): number {
  // Newest notice first: posted date, then deadline, then notice id (stable).
  const pa = a.posted_date ?? "";
  const pb = b.posted_date ?? "";
  if (pa !== pb) return pa < pb ? 1 : -1;
  const da = a.response_deadline ?? "";
  const db = b.response_deadline ?? "";
  if (da !== db) return da < db ? 1 : -1;
  return a.notice_id < b.notice_id ? 1 : a.notice_id > b.notice_id ? -1 : 0;
}

/**
 * K1: each row (notice_id) is its own row. K2: same normalized solicitation number and top-level agency
 * form one group. K3: inside a K2 group, rows from different sources join only on an exact agency match;
 * otherwise both are flagged "possible duplicate" and stay apart. K4: rows with the same normalized link
 * are the same notice. K5: a row with no solicitation number keys on K1 only; a near-identical title, the
 * same top-level agency and the same ET deadline date raise "possible duplicate", never a merge.
 */
export function groupOpportunities(rows: readonly Row[]): OpportunityGroups {
  const parent = new Map<string, string>();
  for (const r of rows) parent.set(r.id, r.id);
  const find = (x: string): string => {
    let p = parent.get(x)!;
    while (p !== parent.get(p)) p = parent.get(p)!;
    parent.set(x, p);
    return p;
  };
  const union = (a: string, b: string) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(ra, rb);
  };
  const possibleDuplicate = new Set<string>();

  // K2 buckets, split by source (K3).
  const k2 = new Map<string, Row[]>();
  for (const r of rows) {
    const sol = normSolicitation(r.solicitation_number);
    if (!sol) continue;
    const key = `${sol}|${topAgency(r.agency)}`;
    k2.set(key, [...(k2.get(key) ?? []), r]);
  }
  for (const bucket of k2.values()) {
    const bySource = new Map<string, Row[]>();
    for (const r of bucket) bySource.set(r.source, [...(bySource.get(r.source) ?? []), r]);
    for (const same of bySource.values()) for (const r of same.slice(1)) union(same[0].id, r.id);
    const sources = [...bySource.values()];
    for (let i = 0; i < sources.length; i++) {
      for (let j = i + 1; j < sources.length; j++) {
        const match = sources[i].some((a) => sources[j].some((b) => exactAgency(a) === exactAgency(b)));
        if (match) union(sources[i][0].id, sources[j][0].id);
        else [...sources[i], ...sources[j]].forEach((r) => possibleDuplicate.add(r.id));
      }
    }
  }

  // K4: the same normalized link is the same notice.
  const byLink = new Map<string, string>();
  for (const r of rows) {
    const k = linkKey(r.ui_link);
    if (!k) continue;
    const first = byLink.get(k);
    if (first) union(first, r.id);
    else byLink.set(k, r.id);
  }

  // K5: rows without a solicitation number: flag near matches, never merge.
  const noSol = rows.filter((r) => !normSolicitation(r.solicitation_number));
  for (const a of noSol) {
    for (const b of rows) {
      if (a.id === b.id || find(a.id) === find(b.id)) continue;
      if (!a.response_deadline || !b.response_deadline) continue;
      if (topAgency(a.agency) !== topAgency(b.agency)) continue;
      if (etDate(a.response_deadline) !== etDate(b.response_deadline)) continue;
      if (titleSimilarity(a.title, b.title) < K5_TITLE_SIMILARITY) continue;
      possibleDuplicate.add(a.id);
      possibleDuplicate.add(b.id);
    }
  }

  const byRoot = new Map<string, Row[]>();
  for (const r of rows) {
    const root = find(r.id);
    byRoot.set(root, [...(byRoot.get(root) ?? []), r]);
  }
  const groupOf = new Map<string, string>();
  const members = new Map<string, Row[]>();
  for (const list of byRoot.values()) {
    const sorted = [...list].sort(newer);
    const gid = sorted[0].id;
    members.set(gid, sorted);
    for (const r of sorted) groupOf.set(r.id, gid);
  }
  return { groupOf, members, possibleDuplicate };
}

/** The current row of each group (one inbox row per group). */
export function currentRows<T extends Row>(rows: readonly T[], g: OpportunityGroups): T[] {
  return rows.filter((r) => g.groupOf.get(r.id) === r.id);
}

// ---------------------------------------------------------------- deadlines (DL-1 to DL-6)

function nthWeekday(year: number, month: number, weekday: number, n: number): string {
  // month 0-based; n >= 1, or -1 for the last.
  if (n > 0) {
    const first = new Date(Date.UTC(year, month, 1)).getUTCDay();
    const day = 1 + ((weekday - first + 7) % 7) + (n - 1) * 7;
    return iso(year, month, day);
  }
  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  const lastWd = new Date(Date.UTC(year, month, lastDay)).getUTCDay();
  return iso(year, month, lastDay - ((lastWd - weekday + 7) % 7));
}
function iso(y: number, m: number, d: number): string {
  return new Date(Date.UTC(y, m, d)).toISOString().slice(0, 10);
}
function observed(y: number, m: number, d: number): string {
  const wd = new Date(Date.UTC(y, m, d)).getUTCDay();
  return iso(y, m, d + (wd === 6 ? -1 : wd === 0 ? 1 : 0));
}

/** US federal holidays (5 U.S.C. 6103) observed in a year, as YYYY-MM-DD. */
export function federalHolidays(year: number): Set<string> {
  return new Set([
    observed(year, 0, 1),
    nthWeekday(year, 0, 1, 3), // Birthday of Martin Luther King, Jr.
    nthWeekday(year, 1, 1, 3), // Washington's Birthday
    nthWeekday(year, 4, 1, -1), // Memorial Day
    observed(year, 5, 19), // Juneteenth
    observed(year, 6, 4),
    nthWeekday(year, 8, 1, 1), // Labor Day
    nthWeekday(year, 9, 1, 2), // Columbus Day
    observed(year, 10, 11), // Veterans Day
    nthWeekday(year, 10, 4, 4), // Thanksgiving
    observed(year, 11, 25),
    observed(year + 1, 0, 1), // New Year's Day on a Saturday is observed on Dec 31
  ]);
}

/**
 * Business days from now to the deadline, counted on America/New_York dates: every weekday after
 * today up to and including the deadline date, minus federal holidays. Null deadline: null.
 */
export function businessDaysUntil(deadline: string | null, now: Date = new Date()): number | null {
  if (!deadline || Number.isNaN(new Date(deadline).getTime())) return null;
  const start = etDate(now);
  const end = etDate(deadline);
  if (end <= start) return 0;
  let n = 0;
  const d = new Date(`${start}T00:00:00Z`);
  for (;;) {
    d.setUTCDate(d.getUTCDate() + 1);
    const s = d.toISOString().slice(0, 10);
    if (s > end) break;
    const wd = d.getUTCDay();
    if (wd === 0 || wd === 6) continue;
    if (federalHolidays(d.getUTCFullYear()).has(s)) continue;
    n++;
  }
  return n;
}

/** The urgent band covers 3 business days or fewer (bd-lifecycle test 3). */
export const URGENT_BUSINESS_DAYS = 3;
export function deadlineBand(deadline: string | null, now: Date = new Date()): "unknown" | "urgent" | "normal" {
  const bd = businessDaysUntil(deadline, now);
  if (bd == null) return "unknown";
  return bd <= URGENT_BUSINESS_DAYS ? "urgent" : "normal";
}

/** The deadline in ET with its own offset name (EST or EDT on that date). */
export function etDeadline(deadline: string): string {
  const d = new Date(deadline);
  const date = etDate(d);
  const time = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    timeZoneName: "short",
  }).format(d);
  return `${date} ${time}`;
}

/**
 * DL-3 / DL-4. The bid loader stores response_deadline as UTC and drops the notice's own time zone
 * (handback-gaps B-21), so the notice-zone time display is out of this release: every deadline shows
 * its ET time and "notice zone: Unknown". DL-3 stays open until the loader keeps the zone.
 */
export function deadlineLabel(deadline: string | null): string {
  if (!deadline) return "Deadline Unknown ⚑";
  return `${etDeadline(deadline)} · notice zone: Unknown · verify on the notice`;
}
