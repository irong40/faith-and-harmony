// Contract management tabs for an awarded contract (PREVIEW, synthetic data, every action disabled).
import type { ReactNode } from "react";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import { DisabledAction, Unknown } from "./ContractsViews";
import {
  accountingNotice, balance, contractAsOf, fundingNoticeText, fundingState, invoiceTotal, linesAsOf, optionState, signedMods, subcontractShare,
  poFlowdown, unchecked, usd, type AwardedContract, type ClauseFlag, type ContractType, type FundingState, type LineNow,
} from "./contractMgmt";

export const MGMT_TABS = [
  ["lines", "Line items"],
  ["invoices", "Invoices"],
  ["clauses", "Clauses"],
  ["deliverables", "Deliverables"],
  ["changes", "Changes"],
  ["options", "Options"],
  ["correspondence", "Correspondence"],
  ["notes", "Notes"],
  ["files", "Files"],
] as const;

const TONE = {
  red: "bg-red-100 text-red-900",
  amber: "bg-amber-100 text-amber-900",
  green: "bg-green-100 text-green-900",
  grey: "bg-slate-200 text-slate-900",
};
type Tone = keyof typeof TONE;

function Chip({ tone, children, testId }: { tone: Tone; children: ReactNode; testId?: string }) {
  return (
    <span data-testid={testId} className={cn("inline-block rounded px-1.5 py-0.5 text-xs", TONE[tone])}>
      {children}
    </span>
  );
}

export function shortDay(iso: string | null): ReactNode {
  if (!iso) return <Unknown>Unknown: date</Unknown>;
  return new Date(`${iso}T12:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
}

const Money = ({ v, unknown }: { v: number | null; unknown: string }) => (v == null ? <Unknown>Unknown: {unknown}</Unknown> : <>{usd(v)}</>);

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div>
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="font-medium">{children}</dd>
    </div>
  );
}
const Facts = ({ children }: { children: ReactNode }) => <dl className="mt-2 grid grid-cols-2 gap-x-6 gap-y-2 sm:grid-cols-3 lg:grid-cols-4">{children}</dl>;

/** Shown before Accept for pursuit and on the contract. It informs; it blocks nothing. */
export function AccountingNotice({ type, progressPayments }: { type?: ContractType | null; progressPayments?: boolean | null }) {
  const text = accountingNotice(type, progressPayments);
  if (!text) return null;
  if (text !== "needs an approved accounting system") return <Unknown>{text}</Unknown>;
  return (
    <div role="note" data-testid="accounting-notice" className="rounded-md border border-amber-600 bg-amber-50 px-3 py-2 text-sm text-amber-950">
      <span className="font-semibold">This contract needs an approved accounting system.</span> Contract type: {(type ?? "unknown").replace(/_/g, " ")}
      {progressPayments ? ", with progress payments" : ""}. Rule: DFARS 242.7502(a).
    </div>
  );
}

const FUNDING: Record<FundingState, [Tone, string]> = {
  alert: ["red", "funding notice due"],
  within_limit: ["green", "under the notice point"],
  forecast_needed: ["amber", "cost forecast needed"],
  check_clause: ["amber", "clause not checked yet"],
  link_clause: ["amber", "no funding clause linked"],
  no_funding_recorded: ["amber", "no funding recorded"],
  not_applicable: ["grey", "no funding notice rule"],
};

function LineCard({ c, l }: { c: AwardedContract; l: LineNow }) {
  const b = balance(c, l);
  const f = fundingState(c, l);
  const [tone, label] = l.status === "active" ? FUNDING[f.state] : (["grey", "option not exercised"] as const);
  const n = f.clause?.notice;
  // The bar measures what the clause measures. 52.232-22: costs incurred (spent). 252.232-7007: amount payable
  // including termination cost, from the forecast. With no current forecast that measure is unknown, so the
  // bar shows spent and the notice point is not drawn against it.
  const payable = n?.measure === "amount_payable_incl_termination";
  const meterPct = payable && f.used != null && l.funded ? (100 * f.used) / l.funded : b.usedPct;
  const marker = n && (!payable || f.used != null) ? n : undefined;
  const measureText = payable && f.used != null ? "amount payable including termination cost" : "spent";
  return (
    <li className="rounded-md border p-3" data-testid="line-item">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-mono font-semibold">CLIN {l.clin}</span>
        <span>{l.description}</span>
        <Chip tone={tone} testId="funding-state">{label}</Chip>
        {l.addedByMod && <Badge variant="outline">added by {l.addedByMod}</Badge>}
      </div>
      <Facts>
        <Fact label="Price">{usd(l.extended)}</Fact>
        <Fact label="Funded">{l.funded == null && l.status !== "active" ? "none until exercised" : <Money v={l.funded} unknown="funding" />}</Fact>
        <Fact label="Ceiling (not revenue)">{l.ceiling == null ? "none stated" : usd(l.ceiling)}</Fact>
        <Fact label="Spent">{usd(l.spent)}</Fact>
        <Fact label="Billed">{usd(b.billed)}</Fact>
        <Fact label="Left to bill">{b.leftToBill == null && l.status !== "active" ? "none until exercised" : <Money v={b.leftToBill} unknown="funding" />}</Fact>
      </Facts>
      {l.status === "active" && meterPct != null && (
        <div className="mt-3">
          <div
            role="meter"
            aria-label={`Funding used on CLIN ${l.clin}, ${measureText}`}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(meterPct)}
            className="relative h-2 rounded bg-slate-200"
          >
            <div className="h-2 rounded" style={{ width: `${Math.min(100, meterPct)}%`, backgroundColor: "#2B0A3D" }} />
            {marker && <div data-testid="notice-marker" className="absolute -top-1 h-4 w-0.5 bg-red-700" style={{ left: `${marker.pct}%` }} />}
          </div>
          <p className="mt-1 text-xs text-muted-foreground" data-testid="funding-meter-text">
            {meterPct.toFixed(0)}% of funding {payable && f.used != null ? "is the amount payable including termination cost, the measure the clause uses" : "spent"}.{" "}
            {n && f.clause && (
              <>
                Notice point {n.pct}% ({usd(f.trigger!)}), looking {n.days} days ahead, from {f.clause.number} in this contract.
                {payable && f.used == null && " The clause measures the amount payable including termination cost, which is unknown without a current forecast, so the notice point is not drawn on this bar."}
              </>
            )}
          </p>
          {f.state === "alert" && (
            <p className="mt-1 text-sm">
              {usd(f.used!)} so far plus {usd(f.expected!)} expected makes {usd(f.projected!)}.
            </p>
          )}
          {f.state === "forecast_needed" && (
            <p className="mt-1 text-sm">The clause looks {n!.days} days ahead. No current {n!.days}-day forecast is on record, so the state is unknown.</p>
          )}
        </div>
      )}
    </li>
  );
}

export function LinesTab({ c }: { c: AwardedContract }) {
  const lines = linesAsOf(c);
  const notices = lines.map((l) => ({ l, text: fundingNoticeText(c, l) })).filter((n) => n.text);
  return (
    <div className="space-y-4 text-sm" data-testid="lines-tab">
      <ul className="space-y-3">{lines.map((l) => <LineCard key={l.id} c={c} l={l} />)}</ul>
      {notices.map(({ l, text }) => (
        <div key={l.id} className="rounded-md border border-dashed p-3" data-testid="funding-notice-draft">
          <p className="font-medium">Funding notice for CLIN {l.clin}: draft, not sent. Only Adam sends it.</p>
          <p className="mt-1">{text}</p>
          <div className="mt-2 flex flex-wrap gap-2">
            <DisabledAction label="Send" note="Adam only" />
            <DisabledAction label="Record as sent" note="needs proof of sending" />
          </div>
        </div>
      ))}
    </div>
  );
}

const INVOICE: Record<AwardedContract["invoices"][number]["status"], [Tone, string]> = {
  draft: ["grey", "draft"],
  approved_for_issue: ["amber", "approved, not submitted"],
  submitted: ["green", "submitted"],
  rejected: ["red", "rejected"],
  paid: ["green", "paid"],
};

export function InvoicesTab({ c }: { c: AwardedContract }) {
  const clin = new Map(c.lines.map((l) => [l.id, l.clin]));
  return (
    <ul className="space-y-3 text-sm" data-testid="invoices-tab">
      {c.invoices.map((i) => (
        <li key={i.no} className="rounded-md border p-3" data-testid="invoice-row">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-mono font-semibold">{i.no}</span>
            <Chip tone={INVOICE[i.status][0]}>{INVOICE[i.status][1]}</Chip>
            {i.resubmissionOf && <Badge variant="outline">corrects {i.resubmissionOf}</Badge>}
            <span className="ml-auto font-medium">{usd(invoiceTotal(i))}</span>
          </div>
          <p className="mt-1">{i.lines.map((l) => `CLIN ${clin.get(l.lineId)}: ${usd(l.amount)}`).join(", ")}</p>
          <p className="text-xs text-muted-foreground">
            Submit in {i.portal} · Buyer accepted {shortDay(i.acceptedOn)} ·{" "}
            {i.submittedOn ? <>Submitted {shortDay(i.submittedOn)}, proof: {i.evidence}</> : "Not submitted"}
          </p>
          {i.status === "rejected" && <p className="mt-1 text-red-900">Rejected {shortDay(i.rejectedOn!)}: {i.reason}</p>}
          <div className="mt-2 flex flex-wrap gap-2">
            {i.status === "draft" && <DisabledAction label="Approve invoice" note="Adam only" />}
            {i.status === "approved_for_issue" && <DisabledAction label="Record as submitted" note="needs the portal receipt" />}
          </div>
        </li>
      ))}
    </ul>
  );
}

const FLAG: Record<ClauseFlag, string> = {
  cmmc: "CMMC",
  domestic_sourcing: "domestic sourcing",
  limitations_on_subcontracting: "subcontracting limit",
  nonmanufacturer_rule: "nonmanufacturer rule",
  funding_limit: "funding limit",
  invoice_form: "invoice form",
  e_invoicing: "electronic invoicing",
  option: "option",
};
const FLOW = { required: "goes to subcontractors", required_if: "goes to subcontractors in some cases", no: "stays with F&H", unknown: "Unknown" };

export function ClausesTab({ c }: { c: AwardedContract }) {
  const share = subcontractShare(c);
  const clause = new Map(c.clauses.map((k) => [k.id, k]));
  return (
    <div className="space-y-6 text-sm" data-testid="clauses-tab">
      <ul className="space-y-3">
        {c.clauses.map((k) => (
          <li key={k.id} className="rounded-md border p-3" data-testid="clause-row">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-semibold">{k.number}</span>
              <span>{k.title}</span>
              {k.flags.map((f) => <Badge key={f} variant="secondary">{FLAG[f]}</Badge>)}
              {!k.verified && <Chip tone="amber">not checked against the contract</Chip>}
            </div>
            <p className="mt-1">{k.requirement}</p>
            {k.notice && <p>This contract: {k.notice.pct}% of funding, {k.notice.days} days ahead.</p>}
            {k.subcontractLimitPct != null && share.pct != null && (
              <p data-testid="subcontract-share">
                Subcontracts so far: {usd(share.committed)} of {usd(share.price)}, {share.pct.toFixed(1)}%. Limit: {k.subcontractLimitPct}%.
              </p>
            )}
            <p className="mt-1 text-xs text-muted-foreground">
              Owner: {k.owner === "adam" ? "Adam" : k.owner} · Proof: {k.proof.replace(/_/g, " ")}
              {k.proofDoc ? ` (${k.proofDoc})` : ""} · Flow-down: {FLOW[k.flowdown]} · Source: {k.source ?? "Unknown"}
            </p>
          </li>
        ))}
      </ul>
      <section aria-label="Flow-down check by supplier order">
        <h3 className="mb-2 font-semibold">Clauses each supplier order must carry</h3>
        <ul className="space-y-3">
          {c.pos.map((p) => {
            const open = unchecked(p);
            const fd = poFlowdown(c, p);
            return (
              <li key={p.no} className="rounded-md border p-3" data-testid="po-flowdown">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-mono font-semibold">{p.no}</span>
                  <span>{p.supplier}</span>
                  <Badge variant="outline">{p.kind === "subcontract" ? "subcontract" : "supplier PO"}, {p.status.replace(/_/g, " ")}</Badge>
                  <Chip tone={fd === "complete" ? "green" : "amber"} testId="po-flowdown-state">
                    {fd === "clause_list_missing" ? "clause list not entered: nothing checked yet" : fd === "unchecked" ? `${open} to check before approval` : "all checked"}
                  </Chip>
                  <span className="ml-auto font-medium">{usd(p.amount)}</span>
                </div>
                <ul className="mt-1 text-xs text-muted-foreground">
                  {p.checks.map((k) => (
                    <li key={k.clauseId}>
                      {clause.get(k.clauseId)?.number}: {k.status.replace(/_/g, " ")}
                      {k.reason ? `. ${k.reason}` : ""}
                    </li>
                  ))}
                </ul>
                {p.status === "pending_approval" && <div className="mt-2"><DisabledAction label="Approve" note="Adam only" /></div>}
              </li>
            );
          })}
        </ul>
      </section>
    </div>
  );
}

export function DeliverablesTab({ c }: { c: AwardedContract }) {
  return (
    <div className="space-y-6 text-sm" data-testid="deliverables-tab">
      <ul className="space-y-3">
        {[...c.deliverables].sort((a, b) => a.due.localeCompare(b.due)).map((d) => (
          <li key={d.cdrl} className="rounded-md border p-3" data-testid="deliverable-row">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-mono font-semibold">CDRL {d.cdrl}</span>
              <span>{d.title}</span>
              <Chip tone={d.status === "accepted" || d.status === "submitted" ? "green" : d.status === "ready_for_adam" ? "amber" : "grey"}>
                {d.status === "ready_for_adam" ? "ready for Adam" : d.status.replace(/_/g, " ")}
              </Chip>
              <span className="ml-auto font-medium">Due {shortDay(d.due)}</span>
            </div>
            <p className="text-xs text-muted-foreground">
              To: {d.recipient} · Owner: {d.owner} · Reminders {d.reminderDays.join(", ")} days before · Proof: {d.proof ?? "none yet"}
            </p>
            {d.status === "ready_for_adam" && <div className="mt-2"><DisabledAction label="Record as sent" note="needs proof of delivery" /></div>}
          </li>
        ))}
      </ul>
      <section aria-label="CPARS evaluations">
        <h3 className="mb-2 font-semibold">CPARS evaluations</h3>
        {c.cpars.map((p) => (
          <div key={p.period} className="rounded-md border p-3" data-testid="cpars-row">
            <p>{p.period}: received {shortDay(p.received)}. Comment by {shortDay(p.commentBy)}, from the CPARS notice.</p>
            <p className="text-xs text-muted-foreground">Ratings: <Unknown>Unknown: not entered yet</Unknown> · Document: {p.doc}</p>
          </div>
        ))}
      </section>
    </div>
  );
}

export function ChangesTab({ c }: { c: AwardedContract }) {
  const now = contractAsOf(c);
  const pending = c.mods.filter((m) => m.status !== "signed");
  return (
    <div className="space-y-6 text-sm" data-testid="changes-tab">
      <section className="rounded-md border-2 p-3" style={{ borderColor: "#2B0A3D" }} data-testid="current-contract">
        <h3 className="font-semibold">Current contract, version {now.version}</h3>
        <p className="text-xs text-muted-foreground">{c.instrument}. Built from the award and signed mods only.</p>
        <Facts>
          <Fact label="Period">{shortDay(now.periodStart)} to {shortDay(now.periodEnd)}</Fact>
          <Fact label="Funded">{usd(now.funded)}</Fact>
          <Fact label="Ceiling (not revenue)">{usd(now.ceiling)}</Fact>
          <Fact label="Price of active lines">{usd(now.price)}</Fact>
        </Facts>
        {now.scope.map((s) => <p key={s.mod} className="mt-2">Scope change, {s.mod}: {s.text}</p>)}
      </section>
      {pending.map((m) => (
        <section key={m.number} className="rounded-md border border-dashed p-3" data-testid="pending-mod">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-mono font-semibold">{m.number}</span>
            <Chip tone="amber">not signed, not in force</Chip>
            <span>Changes {m.kinds.join(", ")}. Adds {usd(m.funding)} in funding.</span>
          </div>
          <p className="text-xs text-muted-foreground">Received {shortDay(m.received)} · {m.doc}</p>
          <div className="mt-2"><DisabledAction label="Review and sign" note="Adam only" /></div>
        </section>
      ))}
      <section aria-label="Every version">
        <h3 className="mb-2 font-semibold">Every version</h3>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-xs text-muted-foreground">
                <th className="p-2">Version</th><th className="p-2">Change</th><th className="p-2">Signed</th><th className="p-2">Funded</th><th className="p-2">Ceiling</th><th className="p-2">Period ends</th>
              </tr>
            </thead>
            <tbody>
              {[null, ...signedMods(c)].map((m, v) => {
                const at = contractAsOf(c, v);
                return (
                  <tr key={v} className="border-t align-top" data-testid="version-row">
                    <td className="p-2">{v}</td>
                    <td className="p-2">{m ? `${m.number}: ${m.kinds.join(", ")}` : "Award"}</td>
                    <td className="whitespace-nowrap p-2">{m ? shortDay(m.signedOn) : shortDay(c.awardSignedOn)}</td>
                    <td className="p-2">{usd(at.funded)}</td>
                    <td className="p-2">{usd(at.ceiling)}</td>
                    <td className="whitespace-nowrap p-2">{shortDay(at.periodEnd)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}

const OPTION: Record<ReturnType<typeof optionState>, [Tone, string]> = {
  exercised: ["green", "exercised"],
  dates_unknown: ["amber", "dates not entered"],
  past_exercise_date: ["red", "exercise date passed"],
  notice_window_open: ["amber", "notice window open"],
  not_yet_open: ["grey", "not open yet"],
};

export function OptionsTab({ c }: { c: AwardedContract }) {
  return (
    <ul className="space-y-3 text-sm" data-testid="options-tab">
      {c.options.map((o) => {
        const [tone, label] = OPTION[optionState(c, o)];
        const lines = c.lines.filter((l) => l.optionNo === o.no);
        return (
          <li key={o.no} className="rounded-md border p-3" data-testid="option-row">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-semibold">{o.label}</span>
              <Chip tone={tone}>{label}</Chip>
            </div>
            <Facts>
              <Fact label="Period">{shortDay(o.start)} to {shortDay(o.end)}</Fact>
              <Fact label="Price">{lines.length ? usd(lines.reduce((s, l) => s + l.extended, 0)) : <Unknown>Unknown: price</Unknown>}</Fact>
              <Fact label="Buyer's notice due">{shortDay(o.noticeBy)}</Fact>
              <Fact label="Last day to exercise">{shortDay(o.exerciseBy)}</Fact>
            </Facts>
            <p className="mt-2 text-xs text-muted-foreground">The option starts only when a signed mod exercises it.</p>
          </li>
        );
      })}
    </ul>
  );
}
