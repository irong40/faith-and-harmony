// PREVIEW ONLY. Two read-only cards on the finance gate screen. They compute
// from SYNTHETIC fixtures with the pure ownerIncome module and wire no handler:
// no draw, no transfer, no bank, no ledger, no tax filing.
import type { ReactNode } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  computeContract,
  computeEnterpriseSafeDraw,
  computeLateReceiptStress,
  SPEC_RECEIPT_DELAY_WEEKS,
  UNKNOWN,
  type Amount,
} from "./ownerIncome";
import {
  CONTRACT_0001_INPUTS,
  CONTRACT_0001_TIMELINE,
  ENTERPRISE_INPUTS,
  OWNER_INCOME_SYNTHETIC_LABEL,
} from "./ownerIncomeFixtures";

const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });

function Money({ v }: { v: Amount | "Blocked" | number }) {
  if (v === UNKNOWN || v === "Blocked") {
    return (
      <span data-testid="unknown" className="font-medium text-amber-700">
        {v}
      </span>
    );
  }
  return <span className="tabular-nums">{usd.format(v)}</span>;
}

function Pct({ v }: { v: number | typeof UNKNOWN }) {
  if (v === UNKNOWN) return <Money v={UNKNOWN} />;
  return <span className="tabular-nums">{(v * 100).toFixed(1)}%</span>;
}

function Row({ label, children, hint }: { label: string; children: ReactNode; hint?: string }) {
  return (
    <div className="flex flex-wrap items-baseline justify-between gap-x-3 border-t py-1.5 text-sm first:border-t-0">
      <span>
        {label}
        {hint ? <span className="block text-xs text-muted-foreground">{hint}</span> : null}
      </span>
      <span className="text-right">{children}</span>
    </div>
  );
}

/** Disabled, labeled, no handler. Same contract as DisabledAction in ContractsViews. */
function Disabled({ label }: { label: string }) {
  return (
    <Button type="button" variant="outline" size="sm" disabled aria-disabled="true" className="h-auto min-h-11 flex-col gap-0 whitespace-normal px-2 py-1 text-center sm:min-h-9">
      <span>{label}</span>
      <span className="text-[10px] font-normal text-muted-foreground">preview: disabled</span>
    </Button>
  );
}

export function OwnerIncomeCard() {
  const r = computeContract(CONTRACT_0001_INPUTS);
  const s = computeLateReceiptStress(CONTRACT_0001_TIMELINE, 30);
  return (
    <Card data-testid="owner-income-card">
      <CardHeader className="space-y-1 p-4 pb-2">
        <CardTitle className="flex flex-wrap items-center gap-2 text-base">
          Owner income, this contract
          <Badge variant="outline">{OWNER_INCOME_SYNTHETIC_LABEL}</Badge>
        </CardTitle>
        <p className="text-xs text-muted-foreground">
          Actual view (A). A contract profit is a proposal only. It never authorizes a draw; the enterprise safe draw below governs.
        </p>
      </CardHeader>
      <CardContent className="p-4 pt-0">
        <Row label="F40 Cleared receipts">
          <Money v={r.F40_actual} />
        </Row>
        <Row label="F38 Direct cost (supplier, labor/subs, freight, fees...)">
          <Money v={r.F38_actual} />
        </Row>
        <Row label="F39 Direct cost + allocated overhead">
          <Money v={r.F39_actual} />
        </Row>
        <Row label="F41 Gross contribution">
          <Money v={r.F41_actual} /> (<Pct v={r.F41_pct} />)
        </Row>
        <Row label="F42 Pretax net margin">
          <Money v={r.F42_actual} /> (<Pct v={r.F42_pct} />)
        </Row>
        <Row label="F45 Approved tax reserve" hint="rate set only by Adam; no default">
          <Money v={r.F45} />
        </Row>
        <Row label="F43 Owner hours" hint="pricing labor, not a deductible expense">
          {r.F43_actual === UNKNOWN ? <Money v={UNKNOWN} /> : <span>{r.F43_actual} h</span>}
        </Row>
        <Row label="F44 Effective owner rate (pretax)">
          <Money v={r.F44_pretax} />
        </Row>
        <Row label="F46 Retained working capital">
          <Money v={r.F46} />
        </Row>
        <Row label="F47 Proposed cash available to owner">
          <Money v={r.F47} />
        </Row>
        <Row label={`F48 Peak outlay: base / receipt +30 days`}>
          <Money v={s.F48_base} /> / <Money v={s.F48_plus} />
        </Row>
        <Row label="F51 Days cash-negative: base / +30 days">
          {String(s.base.F51_days)} / {String(s.plus.F51_days)}
        </Row>
        {r.F47_block_causes.length > 0 ? (
          <div className="mt-2 rounded border border-amber-300 bg-amber-50 p-2 text-xs" data-testid="owner-income-blocks">
            <div className="font-medium">F47 Blocked because:</div>
            <ul className="list-disc pl-4">
              {r.F47_block_causes.map((c) => (
                <li key={c}>{c}</li>
              ))}
            </ul>
          </div>
        ) : null}
        {r.unknown_causes.length > 0 ? (
          <p className="mt-2 text-xs" data-testid="owner-income-unknowns">
            <span className="font-medium">Unknown:</span> {r.unknown_causes.join("; ")}
          </p>
        ) : null}
        <div className="mt-3 flex flex-wrap gap-2">
          <Disabled label="Re-run calculation" />
        </div>
      </CardContent>
    </Card>
  );
}

export function SafeDrawCard() {
  const r = computeEnterpriseSafeDraw(ENTERPRISE_INPUTS);
  return (
    <Card data-testid="safe-draw-card">
      <CardHeader className="space-y-1 p-4 pb-2">
        <CardTitle className="flex flex-wrap items-center gap-2 text-base">
          Enterprise safe draw
          <Badge variant="outline">{OWNER_INCOME_SYNTHETIC_LABEL}</Badge>
          <Badge variant={r.status === "PASS" ? "secondary" : "destructive"} data-testid="safe-draw-status">
            {r.status}
          </Badge>
        </CardTitle>
        <p className="text-xs text-muted-foreground">
          Whole company, reconciled unrestricted cash. 13-week forecast with every unpaid receipt moved {SPEC_RECEIPT_DELAY_WEEKS} weeks later. Each obligation counted once.
        </p>
      </CardHeader>
      <CardContent className="p-4 pt-0">
        <Row label="U Unrestricted cash (reconciled)">
          <Money v={ENTERPRISE_INPUTS.U ?? UNKNOWN} />
        </Row>
        <Row label="K Unique unpaid commitments, 13 weeks">
          <Money v={r.K} />
        </Row>
        <Row label="H Earmarks">
          <Money v={r.H} />
        </Row>
        <Row label="T Approved tax reserve (amount)">
          <Money v={r.T} />
        </Row>
        <Row label="L Minimum cash floor">
          <Money v={r.L} />
        </Row>
        <Row label="B = U - K - H - T - L">
          <Money v={r.B} />
        </Row>
        <Row label="Lowest stressed balance" hint={r.low_week === UNKNOWN ? undefined : `week ${r.low_week}`}>
          <Money v={r.low_balance} />
        </Row>
        <Row label="M Material commitments beyond 13 weeks">
          <Money v={r.M} />
        </Row>
        <Row label="Requested draw">
          <Money v={ENTERPRISE_INPUTS.requested_draw ?? UNKNOWN} />
        </Row>
        <Row label="Safe draw">
          <strong data-testid="safe-draw-amount">
            <Money v={r.safe_draw} />
          </strong>
        </Row>
        <div className="mt-2 rounded border p-2 text-xs" data-testid="solvency">
          <div className="font-medium">Solvency, Va. Code 13.1-1035 (separate check)</div>
          <div>
            F-1 assets after draw <Money v={r.solvency.assets_after} /> vs liabilities <Money v={r.solvency.liabilities} />: <strong>{r.solvency.F1}</strong>
          </div>
          <div>
            F-2 lowest balance after draw <Money v={r.solvency.low_after_draw} />: <strong>{r.solvency.F2}</strong>
          </div>
        </div>
        <p className="mt-2 text-xs" data-testid="safe-draw-unknowns">
          <span className="font-medium">Unknown:</span>{" "}
          {r.unknown_causes.length + r.unknown_timing.length > 0 ? [...r.unknown_causes, ...r.unknown_timing].join("; ") : "none in this synthetic case"}
          {r.hold_reasons.length > 0 ? ` · Hold: ${r.hold_reasons.join("; ")}` : ""}
        </p>
        <p className="mt-1 text-xs text-muted-foreground">
          Obligations counted once: {r.obligations.map((o) => `${o.obligation_id} (${o.in})`).join(", ")}
        </p>
        <div className="mt-3 flex flex-wrap gap-2">
          <Disabled label="Approve draw" />
        </div>
      </CardContent>
    </Card>
  );
}
