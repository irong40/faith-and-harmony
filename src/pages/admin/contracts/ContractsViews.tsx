import type { ReactNode } from "react";
import { Link, useParams, useSearchParams } from "react-router-dom";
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

const STATUS_TONE: Record<Compliance, string> = {
  compliant: "bg-green-100 text-green-900",
  partial: "bg-amber-100 text-amber-900",
  non_compliant: "bg-red-100 text-red-900",
  not_addressed: "bg-red-100 text-red-900",
  unknown: "bg-muted text-muted-foreground",
  blocked: "bg-red-100 text-red-900",
  clarification: "bg-amber-100 text-amber-900",
};

function ContractsTabs({ current }: { current: "inbox" | "directory" }) {
  const item = (to: string, label: string, on: boolean) => (
    <Link
      to={to}
      className={cn("rounded-md px-3 py-2 text-sm", on ? "font-semibold" : "text-muted-foreground")}
      style={on ? { backgroundColor: PURPLE, color: "#fff" } : undefined}
    >
      {label}
    </Link>
  );
  return (
    <nav aria-label="Contracts desk" className="flex flex-wrap gap-1">
      {item("/admin/contracts", "CEO inbox", current === "inbox")}
      {item("/admin/contracts/directory", "Directory", current === "directory")}
    </nav>
  );
}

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

function duplicateNoticeIds(rows: SyntheticOpportunity[]): Set<string> {
  const byKey = new Map<string, string[]>();
  for (const r of rows) {
    const key = `${r.agency ?? ""}|${r.sub_agency ?? ""}|${r.naics_code ?? ""}|${r.psc_code ?? ""}`.toLowerCase();
    byKey.set(key, [...(byKey.get(key) ?? []), r.id]);
  }
  const out = new Set<string>();
  for (const ids of byKey.values()) if (ids.length > 1) ids.forEach((i) => out.add(i));
  return out;
}

export function ContractsInbox() {
  const rows = rankByDeadline(OPPORTUNITIES);
  const dupes = duplicateNoticeIds(rows);
  const unknownDeadlines = rows.filter((r) => !r.response_deadline).length;
  return (
    <PageShell
      title="Contracts"
      description="CEO inbox: ranked opportunities and the call each one needs."
      icon={FileText}
      width="wide"
      toolbar={<ContractsTabs current="inbox" />}
    >
      <div className="space-y-4">
        <SyntheticBanner />
        <div className="flex flex-wrap gap-2 text-sm" aria-label="Counts computed from the rows below">
          <Badge variant="outline">Needs decision {rows.length}</Badge>
          <Badge variant="outline">Unknown deadline {unknownDeadlines}</Badge>
          <Badge variant="outline">Possible duplicates {dupes.size}</Badge>
        </div>
        <ul className="space-y-3">
          {rows.map((r, i) => (
            <li key={r.id}>
              <Card data-testid="inbox-row">
                <CardContent className="space-y-3 p-4">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0">
                      <p className="text-xs text-muted-foreground">
                        #{i + 1} · {r.notice_id} · {r.solicitation_number ?? "no solicitation #"} · {r.source}
                      </p>
                      <Link to={`/admin/contracts/${r.id}`} className="break-words font-semibold hover:underline">
                        {r.title}
                      </Link>
                      <p className="text-sm text-muted-foreground">
                        {r.agency}
                        {r.sub_agency ? ` › ${r.sub_agency}` : ""}
                      </p>
                    </div>
                    <div className="text-right text-sm">
                      <p className="font-medium">{formatDeadline(r.response_deadline)}</p>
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

function Documents({ id }: { id: string }) {
  if (id !== "synthetic-0001") return <NoRecords>No documents on record.</NoRecords>;
  return (
    <div className="space-y-2 text-sm">
      <ul className="space-y-1">
        <li>Capability statement · Faith and Harmony LLC master, Dec 24 2026 · status: draft (synthetic row)</li>
        <li>Bid packet · no revision yet</li>
        <li>Invoice draft · none · <Badge variant="outline">DRAFT — renderer not verified</Badge></li>
        <li>Supplier PO draft · none · <Badge variant="outline">DRAFT — renderer not verified</Badge></li>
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

export function ContractsDetail() {
  const { opportunityId = "" } = useParams();
  const [sp, setSp] = useSearchParams();
  const opp = OPPORTUNITIES.find((o) => o.id === opportunityId);
  const tab = (sp.get("tab") ?? "requirements") as (typeof TABS)[number][0];
  if (!opp) {
    return (
      <PageShell title="Contracts" icon={FileText} width="wide" toolbar={<ContractsTabs current="inbox" />}>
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
        return <Documents id={opp.id} />;
      case "pricing":
        return <NoRecords>No bid price revision on record: Unknown. Supplier quote revision: none.</NoRecords>;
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
  const crumbs = [{ label: "Contracts", href: "/admin/contracts" }, { label: opp.notice_id }];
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
        <div className="flex flex-wrap gap-2 text-xs" aria-label="Status chips, kept separate">
          <Badge variant="outline">Pursuit: not accepted</Badge>
          <Badge variant="outline">Bid: none</Badge>
          <Badge variant="outline">Award: none</Badge>
          <Badge variant="outline">Supplier PO: none</Badge>
          <Badge variant="outline">Invoice: none</Badge>
          <Badge variant="outline">Cash: none</Badge>
          <Badge variant="destructive">Gate: Fail (Unknown)</Badge>
          <Badge variant="destructive">Compliance: No-go</Badge>
        </div>
        <ActionRow />
        <label className="block sm:hidden">
          <span className="sr-only">Section</span>
          <select
            className="min-h-11 w-full rounded-md border bg-background px-2 text-base"
            value={tab}
            onChange={(e) => setSp({ tab: e.target.value })}
          >
            {TABS.map(([k, l]) => (
              <option key={k} value={k}>
                {l}
              </option>
            ))}
          </select>
        </label>
        <div className="hidden flex-wrap gap-1 sm:flex" role="tablist">
          {TABS.map(([k, l]) => (
            <Link
              key={k}
              role="tab"
              aria-selected={tab === k}
              to={`/admin/contracts/${opp.id}?tab=${k}`}
              className={cn("rounded-md px-3 py-1.5 text-sm", tab === k ? "font-semibold" : "text-muted-foreground")}
              style={tab === k ? { backgroundColor: PURPLE, color: "#fff" } : undefined}
            >
              {l}
            </Link>
          ))}
        </div>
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
      toolbar={<ContractsTabs current="directory" />}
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
