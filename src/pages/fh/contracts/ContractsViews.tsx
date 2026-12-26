import type { ReactNode } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { FileText, Users } from "lucide-react";
import PageShell from "@/components/admin/PageShell";
import { EmptyState } from "@/components/admin/PageState";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { cn } from "@/lib/utils";
import {
  AGENCY_CONTACTS,
  GATE_0001,
  GATE_FAIL_REASONS,
  OPPORTUNITIES,
  REQUIREMENTS_0001,
  SUPPLIERS,
  SYNTHETIC_LABEL,
  type Compliance,
  type SyntheticOpportunity,
} from "./fixtures";
import { OwnerIncomeCard, SafeDrawCard } from "./OwnerIncomeCards";
import { FH_BASE } from "@/pages/fh/FHLayout";
import { hasNewReply, workspaceFor } from "./workspaceFixtures";
import { WorkspacePanel, CorrespondenceTab, NotesTab, FilesTab } from "./Workspace";
import { READ_ONLY_BANNER, useOpenBids } from "./realBids";
import { currentRows, deadlineBand, deadlineLabel, groupOpportunities } from "./opportunityGroups";
import { awardedFor, contractAsOf, type AwardedContract } from "./contractMgmt";
import { AccountingNotice, ChangesTab, ClausesTab, DeliverablesTab, InvoicesTab, LinesTab, MGMT_TABS, OptionsTab, shortDay } from "./ContractMgmtTabs";

const PURPLE = "#2B0A3D";
const GOLD = "#DFAE62";

/** Computed countdown from a stored timestamp; null deadline is Unknown, never "now". */
export function countdown(deadline: string | null, now: Date = new Date()): string {
  if (!deadline) return "Unknown: deadline";
  const ms = new Date(deadline).getTime() - now.getTime();
  if (Number.isNaN(ms)) return "Unknown: deadline";
  if (ms < 0) return "past due";
  const h = Math.floor(ms / 3_600_000);
  return `${Math.floor(h / 24)} d ${h % 24} h`;
}

function formatDeadline(deadline: string | null): string {
  if (!deadline) return "Unknown: deadline";
  return (
    new Intl.DateTimeFormat("en-US", {
      timeZone: "America/New_York",
      year: "numeric",
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
      timeZoneName: "short",
    }).format(new Date(deadline))
  );
}

export function Unknown({ children }: { children: ReactNode }) {
  return (
    <span className="inline-block rounded bg-slate-200 px-1.5 py-0.5 text-xs text-slate-900" data-testid="unknown">
      {children}
    </span>
  );
}

/** Banner for pages that show real CRM rows (read-only). */
export function ReadOnlyBanner() {
  return (
    <div
      role="note"
      data-testid="read-only-banner"
      className="rounded-md border-2 px-3 py-2 text-sm font-medium"
      style={{ borderColor: PURPLE, backgroundColor: "#F6EEF9", color: PURPLE }}
    >
      <span className="mr-2 rounded px-1.5 py-0.5 text-xs font-bold" style={{ backgroundColor: GOLD, color: PURPLE }}>
        READ-ONLY
      </span>
      {READ_ONLY_BANNER}
    </div>
  );
}

/** Loading / error line for the real-row pages. Never claims a count it did not read. */
export function LoadState({ loading, error }: { loading: boolean; error: string | null }) {
  if (loading) return <p className="text-sm text-muted-foreground">Reading bid rows…</p>;
  if (error) return <p role="alert" className="text-sm text-destructive">Could not read bid rows: {error}</p>;
  return null;
}

export function SyntheticBanner() {
  return (
    <div
      role="note"
      className="rounded-md border-2 px-3 py-2 text-sm font-medium"
      style={{ borderColor: PURPLE, backgroundColor: "#F6EEF9", color: PURPLE }}
    >
      <span className="mr-2 rounded px-1.5 py-0.5 text-xs font-bold" style={{ backgroundColor: GOLD, color: PURPLE }}>
        SYNTHETIC
      </span>
      Private preview. Every record on this page is synthetic ({SYNTHETIC_LABEL}). No database is read or written.
      Nothing here sends, signs, buys or bids.
    </div>
  );
}

/** Disabled action: always disabled, always labeled. Wires no handler. */
export function DisabledAction({ label, note }: { label: string; note?: string }) {
  return (
    <Button type="button" variant="outline" size="sm" disabled aria-disabled="true" className="h-auto min-h-11 flex-col gap-0 whitespace-normal px-2 py-1 text-center sm:min-h-9">
      <span>{label}</span>
      <span className="text-[10px] font-normal text-muted-foreground">
        {note ? `${note} · ` : ""}preview: disabled
      </span>
    </Button>
  );
}

/** FH job number chip. Shown wherever an FH contract appears; null means not accepted for pursuit yet. */
export function FhNumber({ value }: { value: string | null }) {
  return value ? (
    <Badge data-testid="fh-number" className="font-mono" style={{ backgroundColor: GOLD, color: PURPLE }}>
      {value}
    </Badge>
  ) : (
    <Badge variant="outline" data-testid="fh-number-none" className="text-muted-foreground">
      FH number on accept
    </Badge>
  );
}

/** "waiting on you" and "new reply" marks, computed from the workspace fixture. */
export function Marks({ id }: { id: string }) {
  const ws = workspaceFor(id);
  return (
    <>
      {ws?.waitingOnYou && (
        <Badge data-testid="mark-waiting" style={{ backgroundColor: PURPLE, color: "#fff" }}>
          waiting on you
        </Badge>
      )}
      {hasNewReply(id) && (
        <Badge data-testid="mark-new-reply" variant="secondary">
          new reply
        </Badge>
      )}
    </>
  );
}

/** Clicking anywhere on a row or card opens the workspace; buttons and links keep their own behaviour. */
export function useOpenWorkspace() {
  const navigate = useNavigate();
  return (id: string, tab?: string) => (e: { target: EventTarget | null }) => {
    const el = e.target as HTMLElement | null;
    if (el?.closest("button, a, select, input")) return;
    navigate(`${FH_BASE}/${id}${tab ? `?tab=${tab}` : ""}`);
  };
}

const STATUS_TONE: Record<Compliance, string> = {
  compliant: "bg-green-100 text-green-900",
  partial: "bg-amber-100 text-amber-900",
  non_compliant: "bg-red-100 text-red-900",
  not_addressed: "bg-red-100 text-red-900",
  unknown: "bg-muted text-muted-foreground",
  blocked: "bg-red-100 text-red-900",
  clarification: "bg-amber-100 text-amber-900",
};

function ActionRow() {
  return (
    <div className="grid grid-cols-2 gap-2 sm:flex sm:flex-wrap">
      <DisabledAction label="Accept for pursuit" note="internal, not a bid" />
      <DisabledAction label="Decline" note="reason required" />
      <DisabledAction label="Source Vendor" note="internal task or draft only" />
      <DisabledAction label="Hold" note="reason, optional date" />
    </div>
  );
}

// Rank placeholder from screens.md 1.2: deadline ascending, Unknown deadlines last.
export function rankByDeadline(rows: SyntheticOpportunity[]): SyntheticOpportunity[] {
  return [...rows].sort((a, b) => {
    if (!a.response_deadline && !b.response_deadline) return 0;
    if (!a.response_deadline) return 1;
    if (!b.response_deadline) return -1;
    return a.response_deadline.localeCompare(b.response_deadline);
  });
}

/**
 * bd-lifecycle.md 4.1 (K1-K5): ids of rows flagged "possible duplicate". Versions of one K2 group are
 * grouped, not flagged; a flag comes only from K3 (other source, no exact agency match) or K5 (no
 * solicitation number, near-identical title, same agency and deadline date). Flagged rows are never merged.
 */
export function possibleDuplicates(rows: SyntheticOpportunity[]): Set<string> {
  return groupOpportunities(rows).possibleDuplicate;
}

/** Decision values lifecycle.md section 6 knows. Any other text is flagged and enters the inbox. */
const KNOWN_DECISIONS = new Set(["SCREENED-OUT", "NEEDS_REVIEW", "BID", "TEAMING", "HELD", "NO-BID", "SUBMITTED", "CLOSED-NOT-SUBMITTED"]);

/**
 * lifecycle.md section 6: where a row's decision puts it. Only "decide" rows are listed in the CEO
 * inbox; "hold" rows go to an On hold count; "screen" (no decision) means not yet screened.
 */
export function inboxBucket(decision: string | null): "decide" | "hold" | "screen" | "other" {
  if (decision == null) return "screen";
  if (decision === "HELD") return "hold";
  if (decision === "NEEDS_REVIEW" || decision === "BID" || decision === "TEAMING" || !KNOWN_DECISIONS.has(decision)) return "decide";
  return "other";
}

/** The detail page reads only synthetic fixtures today, so only those rows link to it. Real rows do not. */
export function hasWorkspace(id: string): boolean {
  return OPPORTUNITIES.some((o) => o.id === id) || awardedFor(id) != null;
}

/** Title of a bid row: a link only when the detail page can show the row; otherwise plain text with a note. */
export function RowTitle({ id, title, className = "break-words font-semibold" }: { id: string; title: string; className?: string }) {
  if (hasWorkspace(id)) {
    return (
      <Link to={`${FH_BASE}/${id}`} className={cn("hover:underline", className)}>
        {title}
      </Link>
    );
  }
  return (
    <span className={cn("block", className)}>
      {title}{" "}
      <span data-testid="no-workspace" className="text-xs font-normal text-muted-foreground">
        (workspace not built for real rows yet)
      </span>
    </span>
  );
}

export function ContractsInbox() {
  const live = useOpenBids();
  const ready = !live.loading && !live.error;
  const all = live.rows;
  const groups = groupOpportunities(all);
  // One inbox row per K2 group, pointed at the group's current notice.
  const rows = rankByDeadline(currentRows(all, groups).filter((r) => inboxBucket(r.decision) === "decide"));
  const dupes = groups.possibleDuplicate;
  const listedDupes = rows.filter((r) => dupes.has(r.id)).length;
  const unknownDeadlines = rows.filter((r) => !r.response_deadline).length;
  const onHold = all.filter((r) => inboxBucket(r.decision) === "hold").length;
  const waitingOnScreen = all.filter((r) => inboxBucket(r.decision) === "screen").length;
  const open = useOpenWorkspace();
  return (
    <PageShell
      title="Contracts inbox"
      description="CEO inbox: ranked opportunities and the call each one needs."
      icon={FileText}
      width="wide"
    >
      <div className="space-y-4">
        <ReadOnlyBanner />
        <LoadState loading={live.loading} error={live.error} />
        {ready && (
          <div className="flex flex-wrap gap-2 text-sm" aria-label="Counts computed from the open bid rows read" data-testid="inbox-counts">
            <Badge variant="outline" data-testid="open-count">Open bids {all.length}</Badge>
            <Badge variant="outline" data-testid="group-count">Opportunity groups {groups.members.size}</Badge>
            <Badge variant="outline" data-testid="needs-decision-count">Needs decision {rows.length}</Badge>
            <Badge variant="outline" data-testid="on-hold-count">On hold {onHold}</Badge>
            <Badge variant="outline" data-testid="waiting-on-screen-count">Waiting on screen {waitingOnScreen}</Badge>
            <Badge variant="outline">Unknown deadline {unknownDeadlines}</Badge>
            <Badge variant="outline" data-testid="duplicates-count">Possible duplicates {listedDupes}</Badge>
          </div>
        )}
        <ul className="space-y-3">
          {rows.map((r, i) => (
            <li key={r.id}>
              <Card data-testid="inbox-row" className={hasWorkspace(r.id) ? "cursor-pointer" : undefined} onClick={hasWorkspace(r.id) ? open(r.id) : undefined}>
                <CardContent className="space-y-3 p-4">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="mb-1 flex flex-wrap items-center gap-2">
                        <FhNumber value={r.fh_number} />
                        <Marks id={r.id} />
                      </div>
                      <p className="text-xs text-muted-foreground">
                        #{i + 1} · {r.notice_id} · {r.solicitation_number ?? "no solicitation #"} · {r.source}
                      </p>
                      <RowTitle id={r.id} title={r.title} />
                      <p className="text-sm text-muted-foreground">
                        {r.agency}
                        {r.sub_agency ? ` › ${r.sub_agency}` : ""}
                      </p>
                    </div>
                    <div className="text-right text-sm">
                      <p className="font-medium" data-testid="deadline-label">
                        {deadlineBand(r.response_deadline) === "urgent" && <span data-testid="urgent-flag" title="3 business days or fewer">⚑ </span>}
                        {deadlineLabel(r.response_deadline)}
                      </p>
                      <p className="text-xs text-muted-foreground">{countdown(r.response_deadline)}</p>
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm">
                    <span>
                      Screen: {r.screen ?? <Unknown>Unknown: screen</Unknown>} · Decision: {r.decision ?? <Unknown>Unknown: decision</Unknown>}
                    </span>
                    <span>NAICS {r.naics_code ?? "Unknown"}</span>
                    <span>Set-aside: {r.set_aside ?? <Unknown>Unknown: set-aside</Unknown>}</span>
                    {dupes.has(r.id) && <Badge variant="destructive">possible duplicate</Badge>}
                    {(groups.members.get(r.id)?.length ?? 1) > 1 && (
                      <Badge variant="outline" data-testid="versions">{groups.members.get(r.id)!.length} versions</Badge>
                    )}
                  </div>
                  <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm">
                    <span>
                      Notice estimate/ceiling (E):{" "}
                      {r.estimated_value == null ? <Unknown>Unknown: ceiling</Unknown> : `$${r.estimated_value.toLocaleString("en-US")}`}{" "}
                      <span className="text-xs text-muted-foreground">not revenue</span>
                    </span>
                    <span>
                      Cost <Unknown>Unknown: no supplier quote</Unknown>
                    </span>
                    <span>
                      Profit <Unknown>Unknown</Unknown>
                    </span>
                    <span>
                      Peak cash <Unknown>Unknown</Unknown>
                    </span>
                    <span>
                      Time <Unknown>Unknown: hourly rate (Adam)</Unknown>
                    </span>
                  </div>
                  <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm">
                    <span>Owner: —</span>
                    <span>Next: CEO decision</span>
                    <span>
                      Original notice:{" "}
                      {r.ui_link ? <a href={r.ui_link} target="_blank" rel="noopener noreferrer">open</a> : <Unknown>Unknown: original link</Unknown>}
                    </span>
                  </div>
                  <AccountingNotice type={r.contract_type} progressPayments={r.progress_payments} />
                  <ActionRow />
                </CardContent>
              </Card>
            </li>
          ))}
        </ul>
      </div>
    </PageShell>
  );
}

const TABS = [
  ["requirements", "Requirements"],
  ["compliance", "Compliance"],
  ["pricing", "Pricing"],
  ["suppliers", "Suppliers"],
  ["finance", "Finance gate"],
  ["documents", "Documents"],
  ["correspondence", "Correspondence"],
  ["notes", "Notes"],
  ["files", "Files"],
] as const;

function NoRecords({ children }: { children: ReactNode }) {
  return <p className="text-sm text-muted-foreground">{children}</p>;
}

export function ComplianceMatrix({ id }: { id: string }) {
  if (id !== "synthetic-0001") return <NoRecords>No compliance matrix on record for this opportunity: Unknown.</NoRecords>;
  const blockers = REQUIREMENTS_0001.filter((r) => r.mandatory && r.status !== "compliant");
  return (
    <div className="space-y-3">
      <div
        role="alert"
        className="rounded-md border-2 border-red-700 bg-red-50 px-3 py-2 text-sm font-semibold text-red-900"
        data-testid="go-no-go"
      >
        No-go: {blockers.length} mandatory requirement{blockers.length === 1 ? "" : "s"} not verified compliant. Unknown never passes.
      </div>
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="text-left text-xs text-muted-foreground">
              <th className="p-2">Requirement</th>
              <th className="p-2">Section</th>
              <th className="p-2">Status</th>
              <th className="p-2">Priority</th>
              <th className="p-2">Evidence</th>
            </tr>
          </thead>
          <tbody>
            {REQUIREMENTS_0001.map((r) => (
              <tr key={r.requirement} className="border-t align-top">
                <td className="p-2">{r.requirement}</td>
                <td className="p-2">{r.section}</td>
                <td className="p-2">
                  <span className={cn("rounded px-1.5 py-0.5 text-xs", STATUS_TONE[r.status])}>{r.status}</span>
                </td>
                <td className="p-2">{r.mandatory ? "mandatory" : "desired"}</td>
                <td className="p-2">{r.evidence}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export function FinanceGate({ id }: { id: string }) {
  if (id !== "synthetic-0001") return <NoRecords>No finance gate run for this opportunity. State: Not started.</NoRecords>;
  return (
    <div className="space-y-3" data-testid="finance-gate">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-semibold">Finance gate</span>
        <Badge variant="destructive">Fail (Unknown)</Badge>
        <Badge variant="outline">SYNTHETIC</Badge>
      </div>
      <p className="text-xs text-muted-foreground">
        E = estimate, C = committed, A = actual cash. A notice ceiling is shown separately and is never revenue.
      </p>
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="text-left text-xs text-muted-foreground">
              <th className="p-2">Line</th>
              <th className="p-2">E</th>
              <th className="p-2">C</th>
              <th className="p-2">A</th>
              <th className="p-2">Source</th>
            </tr>
          </thead>
          <tbody>
            {GATE_0001.map((l) => (
              <tr key={l.code} className="border-t align-top">
                <td className="p-2">
                  {l.code} {l.label}
                </td>
                <td className="p-2">
                  <Unknown>{l.e}</Unknown>
                </td>
                <td className="p-2">{l.c}</td>
                <td className="p-2">{l.a}</td>
                <td className="p-2">{l.source}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="text-sm">
        <span className="font-medium">Fail reasons:</span> {GATE_FAIL_REASONS.join("; ")} → Hold
      </p>
      <DisabledAction label="Re-run gate" note="finance-officer" />
      <div className="grid gap-3 lg:grid-cols-2">
        <OwnerIncomeCard />
        <SafeDrawCard />
      </div>
    </div>
  );
}

function Documents({ id, fh }: { id: string; fh: string | null }) {
  if (id !== "synthetic-0001") return <NoRecords>No documents on record.</NoRecords>;
  const tag = fh ?? "FH number on accept";
  return (
    <div className="space-y-2 text-sm" data-testid="documents">
      <ul className="space-y-1">
        <li>Capability statement · Faith and Harmony LLC master, Dec 24 2026 · {tag} · status: draft (synthetic row)</li>
        <li>Bid packet · {tag} · no revision yet</li>
        <li data-testid="invoice-draft">Invoice draft · {tag} · none · <Badge variant="outline">DRAFT — renderer not verified</Badge></li>
        <li data-testid="po-draft">Supplier PO draft · {tag} · none · <Badge variant="outline">DRAFT — renderer not verified</Badge></li>
        <li>W-9, bank letter, signature · <Unknown>restricted: Adam</Unknown></li>
      </ul>
      <div className="flex flex-wrap gap-2">
        <DisabledAction label="Generate" />
        <DisabledAction label="Upload" />
        <DisabledAction label="Download" />
        <DisabledAction label="Download PDF" />
        <DisabledAction label="Send" />
      </div>
    </div>
  );
}

/** Section picker: a select on a phone, tabs on a wider screen. */
function SectionTabs({ id, tabs, tab, onPick }: { id: string; tabs: readonly (readonly [string, string])[]; tab: string; onPick: (t: string) => void }) {
  return (
    <>
      <label className="block sm:hidden">
        <span className="sr-only">Section</span>
        <select className="min-h-11 w-full rounded-md border bg-background px-2 text-base" value={tab} onChange={(e) => onPick(e.target.value)}>
          {tabs.map(([k, l]) => (
            <option key={k} value={k}>
              {l}
            </option>
          ))}
        </select>
      </label>
      <div className="hidden flex-wrap gap-1 sm:flex" role="tablist">
        {tabs.map(([k, l]) => (
          <Link
            key={k}
            role="tab"
            aria-selected={tab === k}
            to={`${FH_BASE}/${id}?tab=${k}`}
            className={cn("rounded-md px-3 py-1.5 text-sm", tab === k ? "font-semibold" : "text-muted-foreground")}
            style={tab === k ? { backgroundColor: PURPLE, color: "#fff" } : undefined}
          >
            {l}
          </Link>
        ))}
      </div>
    </>
  );
}

function AwardedDetail({ c }: { c: AwardedContract }) {
  const [sp, setSp] = useSearchParams();
  const wanted = sp.get("tab");
  const tab = MGMT_TABS.find(([k]) => k === wanted)?.[0] ?? "lines";
  const now = contractAsOf(c);
  const count = (s: string) => c.invoices.filter((i) => i.status === s).length;
  const body = {
    lines: <LinesTab c={c} />,
    invoices: <InvoicesTab c={c} />,
    clauses: <ClausesTab c={c} />,
    deliverables: <DeliverablesTab c={c} />,
    changes: <ChangesTab c={c} />,
    options: <OptionsTab c={c} />,
    correspondence: <CorrespondenceTab id={c.opp.id} />,
    notes: <NotesTab id={c.opp.id} />,
    files: <FilesTab id={c.opp.id} />,
  }[tab];
  return (
    <PageShell
      title={c.opp.title}
      description={<>{c.opp.agency} · {c.instrument} · as of {shortDay(c.asOf)}</>}
      icon={FileText}
      width="wide"
      breadcrumbs={[{ label: "Contracts", href: FH_BASE }, { label: c.instrument }]}
    >
      <div className="space-y-4">
        <SyntheticBanner />
        <div className="flex flex-wrap items-center gap-2" data-testid="detail-fh">
          <FhNumber value={c.opp.fh_number} />
          <Marks id={c.opp.id} />
        </div>
        <AccountingNotice type={c.type} progressPayments={c.progressPayments} />
        <WorkspacePanel id={c.opp.id} />
        <div className="flex flex-wrap gap-2 text-xs" aria-label="Status chips, kept separate">
          <Badge variant="outline">Contract version {now.version}</Badge>
          <Badge variant="outline">Funded {now.funded.toLocaleString("en-US", { style: "currency", currency: "USD" })}</Badge>
          <Badge variant="outline">Period ends {shortDay(now.periodEnd)}</Badge>
          {count("rejected") > 0 && <Badge variant="destructive">Invoices rejected: {count("rejected")}</Badge>}
        </div>
        <SectionTabs id={c.opp.id} tabs={MGMT_TABS} tab={tab} onPick={(t) => setSp({ tab: t })} />
        <Card>
          <CardContent className="p-4">{body}</CardContent>
        </Card>
      </div>
    </PageShell>
  );
}

export function ContractsDetail() {
  const { opportunityId = "" } = useParams();
  const awarded = awardedFor(opportunityId);
  return awarded ? <AwardedDetail c={awarded} /> : <PursuitDetail />;
}

function PursuitDetail() {
  const { opportunityId = "" } = useParams();
  const [sp, setSp] = useSearchParams();
  const opp = OPPORTUNITIES.find((o) => o.id === opportunityId);
  const tab = (sp.get("tab") ?? "requirements") as (typeof TABS)[number][0];
  if (!opp) {
    return (
      <PageShell title="Contracts" icon={FileText} width="wide">
        <EmptyState title="Opportunity not found" description={`No opportunity "${opportunityId}" in the preview.`} />
      </PageShell>
    );
  }
  const body = (() => {
    switch (tab) {
      case "compliance":
        return <ComplianceMatrix id={opp.id} />;
      case "finance":
        return <FinanceGate id={opp.id} />;
      case "documents":
        return <Documents id={opp.id} fh={opp.fh_number} />;
      case "correspondence":
        return <CorrespondenceTab id={opp.id} />;
      case "notes":
        return <NotesTab id={opp.id} />;
      case "files":
        return <FilesTab id={opp.id} />;
      case "pricing":
        return (
          <div className="space-y-2">
            <NoRecords>No bid price revision on record: Unknown. Supplier quote revision: none.</NoRecords>
            <Link className="text-sm underline underline-offset-2" to={`${FH_BASE}/search?any=1&q=${encodeURIComponent(opp.title.replace(/^SYNTHETIC: /, "").replace(/\(.*\)/, "").trim())}`}>
              Past work like this
            </Link>
          </div>
        );
      case "suppliers":
        return <NoRecords>No supplier quote revisions linked to this opportunity.</NoRecords>;
      default:
        return (
          <div className="space-y-2 text-sm">
            <p>{opp.description ?? <Unknown>Unknown: description</Unknown>}</p>
            <p className="text-muted-foreground">Amendments: none on record. Attachments: none on record.</p>
          </div>
        );
    }
  })();
  const crumbs = [{ label: "Contracts", href: FH_BASE }, { label: opp.notice_id }];
  return (
    <PageShell
      title={opp.title}
      description={`${opp.agency ?? "Unknown agency"} · ${opp.notice_id} · ${formatDeadline(opp.response_deadline)} (${countdown(opp.response_deadline)})`}
      icon={FileText}
      width="wide"
      breadcrumbs={crumbs}
    >
      <div className="space-y-4">
        <SyntheticBanner />
        <div className="flex flex-wrap items-center gap-2" data-testid="detail-fh">
          <FhNumber value={opp.fh_number} />
          <Marks id={opp.id} />
        </div>
        <WorkspacePanel id={opp.id} />
        <div className="flex flex-wrap gap-2 text-xs" aria-label="Status chips, kept separate">
          <Badge variant="outline">Pursuit: {opp.fh_number ? "accepted" : "not accepted"}</Badge>
          <Badge variant="outline">Bid: none</Badge>
          <Badge variant="outline">Award: none</Badge>
          <Badge variant="outline">Supplier PO: none</Badge>
          <Badge variant="outline">Invoice: none</Badge>
          <Badge variant="outline">Cash: none</Badge>
          <Badge variant="destructive">Gate: Fail (Unknown)</Badge>
          <Badge variant="destructive">Compliance: No-go</Badge>
        </div>
        <AccountingNotice type={opp.contract_type} progressPayments={opp.progress_payments} />
        <ActionRow />
        <SectionTabs id={opp.id} tabs={TABS} tab={tab} onPick={(t) => setSp({ tab: t })} />
        <Card>
          <CardContent className="p-4">{body}</CardContent>
        </Card>
      </div>
    </PageShell>
  );
}

export function ContractsDirectory() {
  return (
    <PageShell
      title="Contracts directory"
      description="Suppliers and agency contacts. Duplicates are flagged, never merged by the preview."
      icon={Users}
      width="wide"
    >
      <div className="space-y-4">
        <SyntheticBanner />
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Suppliers</CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            {SUPPLIERS.map((s) => (
              <div key={s.id} className="rounded-md border p-3 text-sm" data-testid="supplier-row">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium">{s.legal_name}</span>
                  {s.dba && <span className="text-muted-foreground">DBA {s.dba}</span>}
                  {s.duplicate_of && <Badge variant="destructive">possible duplicate of {s.duplicate_of}</Badge>}
                </div>
                <dl className="mt-2 grid gap-x-6 gap-y-1 sm:grid-cols-2">
                  <div>Dedup key: <code>{s.dedup_key}</code></div>
                  <div>Authorization: {s.authorization ?? <Unknown>Unknown: authorization</Unknown>}</div>
                  <div>Lead time: {s.lead_time_days == null ? <Unknown>Unknown: lead time</Unknown> : `${s.lead_time_days} days`}</div>
                  <div>Warranty: {s.warranty ?? <Unknown>Unknown: warranty</Unknown>}</div>
                  <div>Payment terms: {s.payment_terms ?? <Unknown>Unknown: terms</Unknown>}</div>
                  <div>W-9: {s.w9_on_file == null ? <Unknown>Unknown</Unknown> : s.w9_on_file ? "on file" : "not on file"}</div>
                  <div>Contacts: {s.contacts}</div>
                  <div>Quote revisions: none on record</div>
                </dl>
              </div>
            ))}
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Agency contacts</CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            {AGENCY_CONTACTS.map((c) => (
              <div key={c.id} className="rounded-md border p-3 text-sm">
                <div className="font-medium">{c.agency}</div>
                <div>{c.office} · {c.role}</div>
                <div>{c.contact}</div>
                <div className="text-muted-foreground">Source: {c.source}</div>
              </div>
            ))}
          </CardContent>
        </Card>
      </div>
    </PageShell>
  );
}
