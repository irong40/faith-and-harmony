import { describe, expect, it, vi } from "vitest";

vi.mock("@/integrations/supabase/client", () => ({ supabase: { from: () => { throw new Error("no live client in tests"); } } }));
vi.mock("./realBids", async () => {
  const fx = await vi.importActual<typeof import("./fixtures")>("./fixtures");
  const real = await vi.importActual<typeof import("./realBids")>("./realBids");
  return { ...real, useOpenBids: () => ({ rows: fx.ALL_OPEN_BIDS, loading: false, error: null }) };
});
import { fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { ContractsBoard, ContractsCalendar, ContractsDetail, ContractsInbox, PastWork } from "./index";
import { MGMT_TABS } from "./ContractMgmtTabs";
import {
  AWARDED, accountingNotice, balance, contractAsOf, contractCalendar, contractOfficeDoing, contractYourPart, fundingNoticeText, fundingState,
  linesAsOf, optionState, searchPastWork, subcontractShare, type AwardedContract,
} from "./contractMgmt";

const ID = "synthetic-0008";
const contract = (change: (c: AwardedContract) => void = () => {}) => {
  const c = structuredClone(AWARDED[0]);
  change(c);
  return c;
};
const line = (c: AwardedContract, id: string) => linesAsOf(c).find((l) => l.id === id)!;
const state = (c: AwardedContract, id: string) => fundingState(c, line(c, id)).state;

function at(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/fh/contracts" element={<ContractsInbox />} />
        <Route path="/fh/contracts/board" element={<ContractsBoard />} />
        <Route path="/fh/contracts/calendar" element={<ContractsCalendar />} />
        <Route path="/fh/contracts/search" element={<PastWork />} />
        <Route path="/fh/contracts/:opportunityId" element={<ContractsDetail />} />
      </Routes>
    </MemoryRouter>
  );
}

describe("contract management rules", () => {
  it("only signed mods change the contract; an unsigned mod changes nothing until it is signed", () => {
    const now = contractAsOf(contract());
    expect(now).toMatchObject({ version: 2, funded: 75000, ceiling: 255000, periodEnd: "2027-11-30", price: 115000 });
    expect(contractAsOf(contract(), 0)).toMatchObject({ version: 0, funded: 60000, ceiling: 250000, periodEnd: "2027-09-30", price: 110000 });
    const signed = contract((c) => Object.assign(c.mods[2], { status: "signed", signedOn: "2026-12-27", sequence: 3 }));
    expect(contractAsOf(signed)).toMatchObject({ version: 3, funded: 100000 });
    expect(line(signed, "l1").funded).toBe(75000);
  });

  it("the funding threshold and look-ahead come from the clause in this contract", () => {
    expect(fundingState(contract(), line(contract(), "l1"))).toMatchObject({ state: "alert", trigger: 37500, used: 31000, projected: 40500 });
    // Same numbers, a clause that says 85 percent: no alert.
    expect(state(contract((c) => { c.clauses[0].notice!.pct = 85; }), "l1")).toBe("within_limit");
    // A clause that looks 90 days ahead cannot use a 60-day forecast.
    expect(state(contract((c) => { c.clauses[0].notice!.days = 90; }), "l1")).toBe("forecast_needed");
    expect(state(contract((c) => { c.clauses[0].verified = false; }), "l1")).toBe("check_clause");
    expect(state(contract(), "l3")).toBe("link_clause");
  });

  it("a stale or missing forecast is never shown as within the limit", () => {
    expect(state(contract(), "l2")).toBe("within_limit");
    expect(state(contract((c) => { c.forecasts[1].asOf = "2026-11-01"; }), "l2")).toBe("forecast_needed");
    expect(state(contract((c) => { delete c.forecasts[1].termination; }), "l2")).toBe("forecast_needed");
  });

  it("FAR 52.232-22 alerts above the notice point; DFARS 252.232-7007 alerts at it", () => {
    expect(state(contract((c) => { c.forecasts[0].expected = 6500; }), "l1")).toBe("within_limit"); // exactly 37,500
    expect(state(contract((c) => { c.forecasts[1].expected = 8600; }), "l2")).toBe("alert"); // exactly 17,000
  });

  it("unknown funding stays Unknown, never zero", () => {
    const c = contract((x) => { x.lines[0].funded = null; });
    expect(line(c, "l1").funded).toBeNull();
    expect(balance(c, line(c, "l1")).leftToBill).toBeNull();
    expect(state(c, "l1")).toBe("no_funding_recorded");
  });

  it("only submitted and paid invoices count as billed", () => {
    expect(balance(contract(), line(contract(), "l1"))).toMatchObject({ billed: 18000, leftToBill: 32000 });
    expect(balance(contract(), line(contract(), "l2")).billed).toBe(0);
  });

  it("an option starts only with a signed mod that exercises it", () => {
    const c = contract();
    expect(optionState(c, c.options[0])).toBe("notice_window_open");
    expect(optionState(c, c.options[1])).toBe("dates_unknown");
    const unsigned = contract((x) => { x.options[0].exerciseMod = "P00003"; });
    expect(optionState(unsigned, unsigned.options[0])).not.toBe("exercised");
    expect(line(unsigned, "l9").status).toBe("option_not_exercised");
    Object.assign(unsigned.mods[2], { status: "signed", sequence: 3 });
    expect(optionState(unsigned, unsigned.options[0])).toBe("exercised");
    expect(line(unsigned, "l9").status).toBe("active");
    expect(contractAsOf(unsigned).periodEnd).toBe("2028-11-30");
  });

  it("accounting system notice: cost, incentive, T&M, labor hour and progress payments; unknown is said out loud", () => {
    const needs = "needs an approved accounting system";
    for (const t of ["cost_plus_fixed_fee", "cost_no_fee", "fixed_price_incentive", "time_and_materials", "labor_hour"] as const) expect(accountingNotice(t, false)).toBe(needs);
    expect(accountingNotice("firm_fixed_price", true)).toBe(needs);
    expect(accountingNotice("firm_fixed_price", false)).toBeNull();
    expect(accountingNotice("firm_fixed_price", null)).toMatch(/progress payments not checked/);
    expect(accountingNotice(undefined, undefined)).toMatch(/contract type unknown/);
  });

  it("subcontract share counts approved subcontracts, not supplies or drafts", () => {
    expect(subcontractShare(contract())).toMatchObject({ price: 115000, committed: 40000 });
  });

  it("every item for Adam is listed, next due first, and office work never appears there", () => {
    const yours = contractYourPart(contract());
    expect(yours.map((p) => p.next)).toEqual([
      "Funding notice for CLIN 0001: review and send",
      "Invoice SYN-INV-0002 was rejected (missing receiving report number). Approve the corrected invoice",
      "Submit invoice SYN-INV-0004 in PIEE (WAWF)",
      "Review and sign mod P00003",
      "Send CDRL A001, Monthly status report, December, to SYNTHETIC contracting officer's representative",
      "Read the CPARS evaluation for Oct 1 to Dec 15, 2026. A comment is optional",
      "Approve supplier PO SYN-PO-0002",
      "Option Year 1: decide whether F&H wants it exercised",
      "Provide proof for clause DFARS 252.204-7021",
      "Affirm CMMC status in SPRS",
    ]);
    const dues = yours.map((p) => p.due!);
    expect([...dues].sort()).toEqual(dues);
    const office = contractOfficeDoing(contract());
    expect(office.every((t) => t.owner !== "adam")).toBe(true);
    expect(office.map((t) => t.task)).toEqual(expect.arrayContaining(["Link the funding clause to CLIN 0003", "Check 2 flow-down clauses on SYN-SUB-0003"]));
    // An order with an unchecked clause never reaches Adam for approval.
    expect(contractYourPart(contract((c) => { c.pos[1].checks[0].status = "unchecked"; })).some((p) => /SYN-PO-0002/.test(p.next))).toBe(false);
  });

  it("past work: every word must match, filters narrow, and nothing matches nothing", () => {
    expect(searchPastWork("inspection labor")).toHaveLength(2);
    expect(searchPastWork("SYN-RK-1234").map((r) => r.agency)).toEqual(["SYNTHETIC Agency A"]);
    expect(searchPastWork("bridge", "", "541330").map((r) => r.holder)).toEqual(["partner"]);
    expect(searchPastWork("zzz nothing")).toEqual([]);
  });
});

describe("contract management screens", () => {
  it("every tab renders and every button on it is disabled", () => {
    for (const [tab] of MGMT_TABS) {
      const { unmount } = at(`/fh/contracts/${ID}?tab=${tab}`);
      expect(screen.getByText("FH-2027-0003")).toBeTruthy();
      expect(screen.getByRole("tab", { selected: true })).toBeTruthy();
      const buttons = screen.getAllByRole("button");
      expect(buttons.length).toBeGreaterThan(0);
      for (const b of buttons) expect((b as HTMLButtonElement).disabled).toBe(true);
      unmount();
    }
  });

  it("accounting system banner is on the contract", () => {
    at(`/fh/contracts/${ID}`);
    expect(screen.getByTestId("accounting-notice").textContent).toMatch(/needs an approved accounting system/);
  });

  it("an unchecked bid says the contract type is unknown; a checked fixed-price bid says nothing", () => {
    const { unmount } = at("/fh/contracts/synthetic-0001");
    expect(screen.getByText("contract type unknown: check the solicitation")).toBeTruthy();
    unmount();
    at("/fh/contracts/synthetic-0003");
    expect(screen.queryByText(/contract type unknown|progress payments not checked/)).toBeNull();
    expect(screen.queryByTestId("accounting-notice")).toBeNull();
  });

  it("line items: funding state per line, and the funding notice is a draft only Adam sends", () => {
    at(`/fh/contracts/${ID}?tab=lines`);
    expect(screen.getAllByTestId("funding-state").map((s) => s.textContent)).toEqual([
      "funding notice due", "under the notice point", "no funding clause linked", "option not exercised",
    ]);
    const draft = screen.getByTestId("funding-notice-draft");
    expect(draft.textContent).toContain("draft, not sent. Only Adam sends it.");
    expect(draft.textContent).toContain(fundingNoticeText(contract(), line(contract(), "l1")));
    expect((within(draft).getByRole("button", { name: /^Send/ }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("changes: current contract from signed mods, the unsigned mod kept apart, every version listed", () => {
    at(`/fh/contracts/${ID}?tab=changes`);
    expect(screen.getByTestId("current-contract").textContent).toMatch(/version 2.*\$75,000\.00/);
    expect(screen.getByTestId("pending-mod").textContent).toMatch(/P00003.*not signed, not in force/);
    expect(screen.getAllByTestId("version-row")).toHaveLength(3);
  });

  it("Your part shows the next item, then the rest", () => {
    at(`/fh/contracts/${ID}`);
    const yours = screen.getByTestId("your-part");
    expect(within(yours).getByTestId("your-part-next").textContent).toBe("Funding notice for CLIN 0001: review and send");
    expect(within(yours).getAllByTestId("your-part-item")).toHaveLength(contractYourPart(contract()).length);
  });

  it("calendar: deliverables with reminders 14, 7 and 1 days before; an accepted deliverable is off the calendar", () => {
    const dates = contractCalendar(contract());
    expect(dates.filter((d) => /before CDRL A002/.test(d.what)).map((d) => d.date)).toEqual(["2026-12-25", "2027-01-01", "2027-01-07"]);
    expect(dates.some((d) => /CDRL A003/.test(d.what))).toBe(false);
    at("/fh/contracts/calendar");
    const text = screen.getAllByTestId("calendar-entry").map((e) => e.textContent).join("\n");
    expect(text).toMatch(/2027-01-08FH-2027-0003CDRL A002 due/);
  });

  it("board: the awarded contract sits under Awarded, not Submitted", () => {
    at("/fh/contracts/board");
    expect(within(screen.getByRole("region", { name: "Awarded" })).getByText("FH-2027-0003")).toBeTruthy();
    expect(within(screen.getByRole("region", { name: "Submitted" })).queryAllByTestId("board-card")).toHaveLength(0);
  });

  it("past work page: F&H records kept apart from partner and individual records", () => {
    at("/fh/contracts/search");
    expect(within(screen.getByTestId("past-work-others")).getAllByTestId("past-work-row")).toHaveLength(2);
    expect(within(screen.getByTestId("past-work-fh")).queryByText(/Partner|individual/)).toBeNull();
    fireEvent.change(screen.getByLabelText("Words or part number"), { target: { value: "syn-rk-1234" } });
    expect(screen.getByTestId("past-work-count").textContent).toBe("1 record");
    fireEvent.change(screen.getByLabelText("Words or part number"), { target: { value: "no such thing" } });
    expect(screen.getByText(/No past work matches/)).toBeTruthy();
  });

  it("a bid's Pricing tab links to past work like it", () => {
    at("/fh/contracts/synthetic-0001?tab=pricing");
    fireEvent.click(screen.getByText("Past work like this"));
    expect(screen.getByTestId("past-work-count").textContent).toMatch(/matching any word/);
    expect(screen.getByText(/handheld radio kit with charger/)).toBeTruthy();
  });
});
