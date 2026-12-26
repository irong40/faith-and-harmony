// F&H area pages: All open bids, Board, Calendar, Correspondence (PREVIEW, synthetic).
import { useSearchParams } from "react-router-dom";
import { CalendarDays, FileText, KanbanSquare, Mail } from "lucide-react";
import PageShell from "@/components/admin/PageShell";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import { FhNumber, LoadState, Marks, ReadOnlyBanner, RowTitle, SyntheticBanner, Unknown, countdown, hasWorkspace, rankByDeadline, useOpenWorkspace } from "./ContractsViews";
import { OPPORTUNITIES, isVeteranSetAside, type SyntheticOpportunity } from "./fixtures";
import { WORKSPACES, hasNewReply } from "./workspaceFixtures";
import { useOpenBids } from "./realBids";
import { deadlineBand, deadlineLabel } from "./opportunityGroups";
import { AWARDED, awardedFor, contractCalendar } from "./contractMgmt";

/** A contract by id, in pursuit or awarded. */
const contractRow = (id: string) => OPPORTUNITIES.find((o) => o.id === id) ?? awardedFor(id)?.opp;
const BOARD_ROWS = [...OPPORTUNITIES, ...AWARDED.map((c) => c.opp)];

/** Filter the open bids: veteran set-aside only, not yet screened (no decision) only, or both. */
export function filterOpenBids(rows: SyntheticOpportunity[], veteran: boolean, undecided: boolean): SyntheticOpportunity[] {
  return rows.filter((r) => (!veteran || isVeteranSetAside(r.set_aside)) && (!undecided || r.decision == null));
}

export function AllOpenBids() {
  const [sp, setSp] = useSearchParams();
  const veteran = sp.get("veteran") === "1";
  const undecided = sp.get("undecided") === "1";
  const live = useOpenBids();
  const all = live.rows.filter((r) => r.outcome === "pending");
  const rows = rankByDeadline(filterOpenBids(all, veteran, undecided));
  const ready = !live.loading && !live.error;
  const toggle = (key: string, on: boolean) => {
    const next = new URLSearchParams(sp);
    if (on) next.set(key, "1");
    else next.delete(key);
    setSp(next);
  };
  const open = useOpenWorkspace();
  return (
    <PageShell title="All open bids" description="Every open bid, decided or not, from the bid feed." icon={FileText} width="wide">
      <div className="space-y-4">
        <ReadOnlyBanner />
        <LoadState loading={live.loading} error={live.error} />
        <div className="flex flex-wrap items-center gap-4 text-sm" role="group" aria-label="Filters">
          <label className="flex min-h-11 items-center gap-2">
            <input type="checkbox" checked={veteran} onChange={(e) => toggle("veteran", e.target.checked)} />
            Veteran set-asides
          </label>
          <label className="flex min-h-11 items-center gap-2">
            <input type="checkbox" checked={undecided} onChange={(e) => toggle("undecided", e.target.checked)} />
            Not yet screened
          </label>
          {ready && (
            <Badge variant="outline" data-testid="open-count">
              Showing {rows.length} of {all.length}
            </Badge>
          )}
        </div>
        <ul className="space-y-2">
          {rows.map((r) => (
            <li key={r.id}>
              <Card data-testid="open-bid-row" className={hasWorkspace(r.id) ? "cursor-pointer" : undefined} onClick={hasWorkspace(r.id) ? open(r.id) : undefined}>
                <CardContent className="flex flex-wrap items-start justify-between gap-2 p-3 text-sm">
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <FhNumber value={r.fh_number} />
                      {isVeteranSetAside(r.set_aside) && <Badge data-testid="veteran-chip">veteran set-aside</Badge>}
                      {r.decision == null && <Badge variant="outline" data-testid="undecided-chip">not yet screened</Badge>}
                      <Marks id={r.id} />
                    </div>
                    <RowTitle id={r.id} title={r.title} className="block break-words font-semibold" />
                    <p className="text-muted-foreground">
                      {r.agency} · Set-aside: {r.set_aside ?? <Unknown>Unknown: set-aside</Unknown>} · Decision:{" "}
                      {r.decision ?? <Unknown>not yet screened</Unknown>}
                    </p>
                  </div>
                  <div className="text-right text-xs">
                    <p data-testid="deadline-label">
                      {deadlineBand(r.response_deadline) === "urgent" && <span data-testid="urgent-flag">⚑ </span>}
                      {deadlineLabel(r.response_deadline)}
                    </p>
                    <p className="text-muted-foreground">{countdown(r.response_deadline)}</p>
                  </div>
                </CardContent>
              </Card>
            </li>
          ))}
        </ul>
      </div>
    </PageShell>
  );
}

const STAGES: { key: string; label: string; test: (r: SyntheticOpportunity) => boolean }[] = [
  { key: "decide", label: "Needs decision", test: (r) => r.fh_number == null },
  { key: "pursuit", label: "In pursuit", test: (r) => r.fh_number != null && r.submitted_at == null },
  { key: "submitted", label: "Submitted", test: (r) => r.submitted_at != null && r.outcome !== "won" },
  { key: "awarded", label: "Awarded", test: (r) => r.outcome === "won" },
];

export function ContractsBoard() {
  const open = useOpenWorkspace();
  return (
    <PageShell title="Board" description="Inbox contracts by stage. Click a card to open its workspace." icon={KanbanSquare} width="wide">
      <div className="space-y-4">
        <SyntheticBanner />
        <div className="grid gap-3 md:grid-cols-2 lg:grid-cols-4">
          {STAGES.map((st) => (
            <section key={st.key} className="rounded-md border p-2" aria-label={st.label}>
              <h2 className="mb-2 text-sm font-semibold">{st.label}</h2>
              <ul className="space-y-2">
                {BOARD_ROWS.filter(st.test).map((r) => (
                  <li key={r.id}>
                    <Card data-testid="board-card" className="cursor-pointer" onClick={open(r.id)}>
                      <CardContent className="space-y-1 p-3 text-sm">
                        <div className="flex flex-wrap gap-1">
                          <FhNumber value={r.fh_number} />
                          <Marks id={r.id} />
                        </div>
                        <p className="break-words">{r.title}</p>
                      </CardContent>
                    </Card>
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
      </div>
    </PageShell>
  );
}

export function ContractsCalendar() {
  const open = useOpenWorkspace();
  const entries = WORKSPACES.flatMap((w) => {
    const opp = contractRow(w.opportunityId);
    const awarded = awardedFor(w.opportunityId);
    const items = [] as { id: string; date: string | null; what: string; who: string; fh: string | null }[];
    for (const p of w.yourPart ? [w.yourPart, ...(w.yourPartMore ?? [])] : []) items.push({ id: w.opportunityId, date: p.due, what: p.next, who: "Adam", fh: opp?.fh_number ?? null });
    for (const t of w.officeDoing) items.push({ id: w.opportunityId, date: t.due, what: t.task, who: t.owner, fh: opp?.fh_number ?? null });
    if (awarded) for (const e of contractCalendar(awarded)) items.push({ id: awarded.opp.id, ...e, fh: awarded.opp.fh_number });
    else if (opp?.response_deadline) items.push({ id: opp.id, date: opp.response_deadline.slice(0, 10), what: "Response deadline", who: "buyer", fh: opp.fh_number });
    return items;
  }).sort((a, b) => (a.date ?? "9999").localeCompare(b.date ?? "9999"));
  return (
    <PageShell title="Calendar" description="Due dates across F&H contracts. Click an entry to open its workspace." icon={CalendarDays} width="wide">
      <div className="space-y-4">
        <SyntheticBanner />
        <ul className="space-y-2">
          {entries.map((e, i) => (
            <li key={`${e.id}-${i}`}>
              <Card data-testid="calendar-entry" className="cursor-pointer" onClick={open(e.id)}>
                <CardContent className="flex flex-wrap items-center gap-3 p-3 text-sm">
                  <span className="w-28 font-mono">{e.date ?? "Unknown"}</span>
                  <FhNumber value={e.fh} />
                  <span className="min-w-0 flex-1 break-words">{e.what}</span>
                  <span className="text-xs text-muted-foreground">{e.who}</span>
                </CardContent>
              </Card>
            </li>
          ))}
        </ul>
      </div>
    </PageShell>
  );
}

export function CorrespondenceIndex() {
  const open = useOpenWorkspace();
  return (
    <PageShell title="Correspondence" description="Threads by contract. Drafts are prepared by the office; only Adam sends." icon={Mail} width="wide">
      <div className="space-y-4">
        <SyntheticBanner />
        <ul className="space-y-2">
          {WORKSPACES.filter((w) => w.correspondence.length > 0).map((w) => {
            const opp = contractRow(w.opportunityId);
            const last = w.correspondence[w.correspondence.length - 1];
            return (
              <li key={w.opportunityId}>
                <Card data-testid="thread-row" className="cursor-pointer" onClick={open(w.opportunityId, "correspondence")}>
                  <CardContent className="space-y-1 p-3 text-sm">
                    <div className="flex flex-wrap items-center gap-2">
                      <FhNumber value={opp?.fh_number ?? null} />
                      <Marks id={w.opportunityId} />
                      {w.drafts.length > 0 && <Badge variant="outline">{w.drafts.length} draft for Adam</Badge>}
                    </div>
                    <p className="font-medium">{last.subject}</p>
                    <p className="text-xs text-muted-foreground">
                      {w.correspondence.length} messages · last from {last.from}
                      {hasNewReply(w.opportunityId) ? " · new reply" : ""}
                    </p>
                  </CardContent>
                </Card>
              </li>
            );
          })}
        </ul>
      </div>
    </PageShell>
  );
}
