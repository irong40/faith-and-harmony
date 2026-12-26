// One search across past bids, supplier quotes, awarded lines, past performance and CPARS (PREVIEW, synthetic).
import { Link, useSearchParams } from "react-router-dom";
import { Search } from "lucide-react";
import PageShell from "@/components/admin/PageShell";
import { Badge } from "@/components/ui/badge";
import { FH_BASE } from "@/pages/fh/FHLayout";
import { FhNumber, SyntheticBanner, Unknown } from "./ContractsViews";
import { shortDay } from "./ContractMgmtTabs";
import { searchPastWork, usd, type PastWork as Row } from "./contractMgmt";

const FIELDS = [
  ["q", "Words or part number"],
  ["agency", "Agency"],
  ["naics", "NAICS"],
] as const;

function Results({ title, note, rows, testId }: { title: string; note?: string; rows: Row[]; testId: string }) {
  if (!rows.length) return null;
  return (
    <section aria-label={title} data-testid={testId}>
      <h2 className="font-semibold">{title}</h2>
      {note && <p className="text-sm text-muted-foreground">{note}</p>}
      <ul className="mt-2 space-y-2">
        {rows.map((r, i) => (
          <li key={i} className="rounded-md border bg-card p-3 text-sm" data-testid="past-work-row">
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant="outline">{r.kind}</Badge>
              {r.fh && <FhNumber value={r.fh} />}
              {r.contractId ? (
                <Link to={`${FH_BASE}/${r.contractId}`} className="font-medium hover:underline">{r.text}</Link>
              ) : (
                <span className="font-medium">{r.text}</span>
              )}
              {r.moneyKind && (
                <span className="ml-auto">
                  {r.money == null ? <Unknown>Unknown: {r.moneyKind}</Unknown> : <>{usd(r.money)} <span className="text-xs text-muted-foreground">{r.moneyKind}</span></>}
                </span>
              )}
            </div>
            <p className="text-xs text-muted-foreground">
              {r.holderName} · {r.agency} · NAICS {r.naics ?? "Unknown"} · {shortDay(r.date)}
              {r.partNumber ? ` · Part ${r.partNumber}` : ""}
            </p>
          </li>
        ))}
      </ul>
    </section>
  );
}

export function PastWork() {
  const [sp, setSp] = useSearchParams();
  const get = (k: string) => sp.get(k) ?? "";
  const rows = searchPastWork(get("q"), get("agency"), get("naics"), sp.get("any") === "1");
  const set = (k: string, v: string) => {
    const next = new URLSearchParams(sp);
    if (v) next.set(k, v);
    else next.delete(k);
    if (k === "q") next.delete("any"); // typing goes back to "every word must match"
    setSp(next, { replace: true });
  };
  return (
    <PageShell title="Past work" description="Search past bids, supplier quotes, awarded lines, past performance and CPARS." icon={Search} width="wide">
      <div className="space-y-4">
        <SyntheticBanner />
        <div className="grid gap-3 sm:grid-cols-3" role="search">
          {FIELDS.map(([k, label]) => (
            <label key={k} className="text-sm">
              {label}
              <input
                type="search"
                className="mt-1 min-h-11 w-full rounded-md border bg-card px-3 text-base sm:text-sm"
                value={get(k)}
                onChange={(e) => set(k, e.target.value)}
              />
            </label>
          ))}
        </div>
        <p className="text-sm text-muted-foreground" aria-live="polite" data-testid="past-work-count">
          {rows.length} {rows.length === 1 ? "record" : "records"}
          {sp.get("any") === "1" ? ", matching any word" : ""}
        </p>
        <Results title="Faith and Harmony LLC" rows={rows.filter((r) => r.holder === "fh")} testId="past-work-fh" />
        <Results
          title="Partners and Adam's own work"
          note="Not Faith and Harmony LLC contracts. Name the holder if a bid cites one."
          rows={rows.filter((r) => r.holder !== "fh")}
          testId="past-work-others"
        />
        {!rows.length && <p className="text-sm">No past work matches. Try fewer words.</p>}
      </div>
    </PageShell>
  );
}
