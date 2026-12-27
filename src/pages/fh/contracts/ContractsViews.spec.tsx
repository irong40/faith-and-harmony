import { afterEach, describe, expect, it, vi } from "vitest";

// The inbox and All open bids read real rows through useOpenBids (SELECT only).
// Here the hook returns the synthetic fixtures so the view tests stay offline.
vi.mock("@/integrations/supabase/client", () => ({ supabase: { from: () => { throw new Error("no live client in tests"); } } }));
// `liveState` lets a test show the loading and error states, or feed real-shaped rows.
const liveState = vi.hoisted(() => ({ current: null as null | { rows: unknown[]; loading: boolean; error: string | null } }));
vi.mock("./realBids", async () => {
  const fx = await vi.importActual<typeof import("./fixtures")>("./fixtures");
  const real = await vi.importActual<typeof import("./realBids")>("./realBids");
  return { ...real, useOpenBids: () => liveState.current ?? { rows: fx.ALL_OPEN_BIDS, loading: false, error: null } };
});
import { fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { AllOpenBids, ContractsBoard, ContractsCalendar, ContractsDetail, ContractsDirectory, ContractsInbox, CorrespondenceIndex } from "./index";
import FHLayout from "../FHLayout";
import { FH_MENU } from "../fhMenu";
import { filterOpenBids } from "./FhPages";
import { countdown, inboxBucket, possibleDuplicates, rankByDeadline } from "./ContractsViews";
import { ALL_OPEN_BIDS, OPPORTUNITIES, isVeteranSetAside, type SyntheticOpportunity } from "./fixtures";

function at(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/fh" element={<FHLayout />}>
          <Route path="contracts" element={<ContractsInbox />} />
          <Route path="contracts/bids" element={<AllOpenBids />} />
          <Route path="contracts/board" element={<ContractsBoard />} />
          <Route path="contracts/calendar" element={<ContractsCalendar />} />
          <Route path="contracts/correspondence" element={<CorrespondenceIndex />} />
          <Route path="contracts/directory" element={<ContractsDirectory />} />
          <Route path="contracts/:opportunityId" element={<ContractsDetail />} />
        </Route>
      </Routes>
    </MemoryRouter>
  );
}

const ACTION = /accept for pursuit|decline|source vendor|hold|approve|upload|download|send|generate|re-run/i;

function expectEveryActionDisabled() {
  const buttons = screen.getAllByRole("button").filter((b) => ACTION.test(b.textContent ?? ""));
  expect(buttons.length).toBeGreaterThan(0);
  for (const b of buttons) {
    expect((b as HTMLButtonElement).disabled).toBe(true);
    expect(b.textContent).toContain("preview: disabled");
  }
}

/** A real-shaped row: uuid id, not in the synthetic fixtures. */
const realRow = (n: number, over: Partial<SyntheticOpportunity> = {}): SyntheticOpportunity => ({
  ...ALL_OPEN_BIDS[0],
  id: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
  notice_id: `real-notice-${n}`,
  solicitation_number: `REAL-SOL-${n}`,
  title: `Real-shaped bid ${n}`,
  fh_number: null,
  ...over,
});

describe("Contracts desk preview", () => {
  afterEach(() => {
    liveState.current = null;
  });

  it("inbox: lists only rows that need the CEO (NEEDS_REVIEW, BID, TEAMING) with the read-only banner; all four actions disabled", () => {
    at("/fh/contracts");
    expect(screen.getByTestId("read-only-banner").textContent).toContain("Read-only preview of real CRM rows. No action is enabled.");
    const rows = screen.getAllByTestId("inbox-row");
    const decide = ALL_OPEN_BIDS.filter((r) => ["NEEDS_REVIEW", "BID", "TEAMING"].includes(r.decision ?? ""));
    expect(decide.length).toBeGreaterThan(0);
    expect(decide.length).toBeLessThan(ALL_OPEN_BIDS.length);
    expect(rows).toHaveLength(decide.length);
    for (const row of rows) {
      for (const name of ["Accept for pursuit", "Decline", "Source Vendor", "Hold"]) {
        const btn = within(row).getByRole("button", { name: new RegExp(name) });
        expect((btn as HTMLButtonElement).disabled).toBe(true);
        expect(btn.textContent).toContain("preview: disabled");
      }
    }
  });

  it("inbox counts follow lifecycle.md section 6: no decision is 'Waiting on screen', not 'Needs decision'", () => {
    liveState.current = {
      loading: false,
      error: null,
      rows: [
        realRow(1, { decision: "NEEDS_REVIEW" }),
        realRow(2, { decision: "BID" }),
        realRow(3, { decision: "TEAMING" }),
        realRow(4, { decision: "SOMETHING-NEW" }), // unknown value: flagged into the inbox
        realRow(5, { decision: "HELD" }),
        realRow(6, { decision: null }),
        realRow(7, { decision: null }),
        realRow(8, { decision: "SCREENED-OUT" }),
        realRow(9, { decision: "NO-BID" }),
      ],
    };
    at("/fh/contracts");
    expect(screen.getByTestId("open-count").textContent).toBe("Open bids 9");
    expect(screen.getByTestId("needs-decision-count").textContent).toBe("Needs decision 4");
    expect(screen.getByTestId("on-hold-count").textContent).toBe("On hold 1");
    expect(screen.getByTestId("waiting-on-screen-count").textContent).toBe("Waiting on screen 2");
    expect(screen.getAllByTestId("inbox-row")).toHaveLength(4);
    expect(inboxBucket(null)).toBe("screen");
    expect(inboxBucket("SCREENED-OUT")).toBe("other");
  });

  it("inbox and All open bids show no counts while loading or after a read error", () => {
    for (const state of [
      { rows: [], loading: true, error: null },
      { rows: [], loading: false, error: "permission denied" },
    ]) {
      liveState.current = state;
      for (const path of ["/fh/contracts", "/fh/contracts/bids"]) {
        const { unmount, container } = at(path);
        expect(screen.queryByTestId("open-count")).toBeNull();
        expect(screen.queryByTestId("needs-decision-count")).toBeNull();
        expect(screen.queryByTestId("inbox-counts")).toBeNull();
        expect(container.textContent).not.toMatch(/Open bids 0|Needs decision 0|Showing 0 of 0/);
        if (state.error) expect(screen.getByRole("alert").textContent).toContain("permission denied");
        else expect(container.textContent).toContain("Reading bid rows");
        unmount();
      }
    }
  });

  it("real rows (not in the fixtures) do not link to the synthetic detail page", () => {
    liveState.current = { rows: [realRow(1, { decision: "BID" }), realRow(2, { decision: null })], loading: false, error: null };
    for (const [path, testId] of [
      ["/fh/contracts", "inbox-row"],
      ["/fh/contracts/bids", "open-bid-row"],
    ] as const) {
      const { unmount } = at(path);
      const row = screen.getAllByTestId(testId)[0];
      expect(within(row).queryAllByRole("link").filter((a) => (a.getAttribute("href") ?? "").includes("/fh/contracts/0000"))).toHaveLength(0);
      expect(within(row).getByTestId("no-workspace")).toBeTruthy();
      fireEvent.click(row);
      expect(screen.queryByText(/not found/i)).toBeNull();
      expect(screen.getAllByTestId(testId).length).toBeGreaterThan(0);
      unmount();
    }
  });

  it("ranks by deadline with Unknown deadlines last, never 'now'", () => {
    const ranked = rankByDeadline(OPPORTUNITIES);
    expect(ranked[ranked.length - 1].response_deadline).toBeNull();
    expect(countdown(null)).toBe("Unknown: deadline");
  });

  it("inbox follows K1-K5: versions of one K2 group show as one row marked 'N versions'; only K3/K5 raise 'possible duplicate'", () => {
    const rows = [
      realRow(1, { solicitation_number: "W912-26-Q-0001", agency: "DEPT OF DEFENSE", posted_date: "2026-12-01" }),
      realRow(2, { solicitation_number: " w912 26 q 0001 ", agency: "DEPT OF DEFENSE", posted_date: "2026-12-09" }), // newer version: current
      realRow(3, { solicitation_number: null }),
      realRow(4, { solicitation_number: null }), // both null, unrelated titles: never flagged
      realRow(5, { solicitation_number: "RFQ-9", source: "eva", agency: "CITY A", sub_agency: "Purchasing" }),
      realRow(6, { solicitation_number: "RFQ 9", source: "opengov" as SyntheticOpportunity["source"], agency: "CITY A", sub_agency: "Works" }), // K3: no exact agency
      realRow(7, { solicitation_number: "SOLO-1", agency: ALL_OPEN_BIDS[0].agency }),
    ];
    expect([...possibleDuplicates(rows)].sort()).toEqual([rows[4].id, rows[5].id].sort());
    liveState.current = { rows: rows.map((r) => ({ ...r, decision: "BID" })), loading: false, error: null };
    at("/fh/contracts");
    expect(screen.getAllByTestId("inbox-row").length).toBe(6); // 7 rows, 6 groups
    expect(screen.getAllByTestId("versions").map((b) => b.textContent)).toEqual(["2 versions"]);
    expect(screen.queryByText(rows[0].title)).toBeNull(); // the older version is not listed on its own
    expect(screen.getAllByText("possible duplicate").length).toBe(2);
    expect(screen.getByTestId("duplicates-count").textContent).toBe("Possible duplicates 2");
    expect(screen.getByTestId("group-count").textContent).toBe("Opportunity groups 6");
  });

  it("EA-2 (read-only half): a notice estimate is labeled 'not revenue' and profit stays Unknown", () => {
    liveState.current = { rows: [realRow(1, { decision: "BID", estimated_value: 250000 })], loading: false, error: null };
    at("/fh/contracts");
    const card = screen.getByTestId("inbox-row");
    expect(card.textContent).toMatch(/Notice estimate\/ceiling \(E\):\s*\$250,000\s*not revenue/);
    expect(card.textContent).toMatch(/Profit Unknown/);
    expect(card.textContent).not.toMatch(/revenue\s*\$|\$250,000\s*revenue/i);
  });

  it("detail: conflicting synthetic case is No-go, never green", () => {
    at("/fh/contracts/synthetic-0001?tab=compliance");
    expect(screen.getByTestId("go-no-go").textContent).toMatch(/No-go/);
    expect(screen.queryByText(/^go$/i)).toBeNull();
    expectEveryActionDisabled();
  });

  it("finance gate: Fail (Unknown), every line Unknown, action disabled", () => {
    at("/fh/contracts/synthetic-0001?tab=finance");
    const gate = screen.getByTestId("finance-gate");
    expect(within(gate).getByText("Fail (Unknown)")).toBeTruthy();
    expect(within(gate).queryByText(/passed/i)).toBeNull();
    expect(within(gate).getAllByTestId("unknown").length).toBeGreaterThanOrEqual(8);
    expectEveryActionDisabled();
  });

  it("finance gate: owner income and safe-draw cards on SYNTHETIC data, $0 safe draw, solvency shown, actions disabled", () => {
    at("/fh/contracts/synthetic-0001?tab=finance");
    const gate = screen.getByTestId("finance-gate");
    expect(within(gate).getByText("Fail (Unknown)")).toBeTruthy();
    const oi = within(gate).getByTestId("owner-income-card");
    expect(within(oi).getAllByText(/SYNTHETIC/).length).toBeGreaterThan(0);
    expect(within(oi).getByText("Blocked")).toBeTruthy();
    expect(within(oi).getByTestId("owner-income-unknowns").textContent).toMatch(/tau not approved/);
    const sd = within(gate).getByTestId("safe-draw-card");
    expect(within(sd).getAllByText(/SYNTHETIC/).length).toBeGreaterThan(0);
    expect(within(sd).getByTestId("safe-draw-status").textContent).toBe("DO NOT DRAW");
    expect(within(sd).getByTestId("safe-draw-amount").textContent).toBe("$0.00");
    expect(within(sd).getByTestId("solvency").textContent).toMatch(/13\.1-1035/);
    expect(within(sd).getByTestId("solvency").textContent).toMatch(/F-2.*FAIL/);
    expect(within(sd).getByText(/SYN-PO-B \(K\)/)).toBeTruthy();
    for (const card of [oi, sd]) {
      const buttons = within(card).getAllByRole("button");
      expect(buttons.length).toBeGreaterThan(0);
      for (const b of buttons) {
        expect((b as HTMLButtonElement).disabled).toBe(true);
        expect(b.textContent).toContain("preview: disabled");
      }
    }
    expectEveryActionDisabled();
  });

  it("documents: upload/download/send controls are disabled and invoice/PO are drafts", () => {
    at("/fh/contracts/synthetic-0001?tab=documents");
    expectEveryActionDisabled();
    expect(screen.getAllByText(/renderer not verified/).length).toBe(2);
  });

  it("unknown opportunity id shows not-found, not demo data", () => {
    at("/fh/contracts/nope");
    expect(screen.getByText("Opportunity not found")).toBeTruthy();
  });

  it("directory: duplicate supplier flagged, W-9 shown only as on-file state", () => {
    at("/fh/contracts/directory");
    expect(screen.getByText(/possible duplicate of/)).toBeTruthy();
    expect(screen.getAllByTestId("supplier-row")).toHaveLength(2);
  });

  it("F&H area: own shell and menu with F&H branding, no Sentinel menu items", () => {
    at("/fh/contracts");
    const area = screen.getByTestId("fh-area");
    expect(within(area).getByText("Faith and Harmony LLC")).toBeTruthy();
    expect(within(area).getByText(/UEI JBPVN2EFN6S7/)).toBeTruthy();
    const nav = screen.getByRole("navigation", { name: "Faith and Harmony contracts" });
    expect(within(nav).getAllByRole("link").map((a) => a.textContent)).toEqual(FH_MENU.map((m) => m.label));
    expect(within(nav).queryByText(/Missions|Clients|Quotes/)).toBeNull();
  });

  it("FH numbers: shown on inbox cards for accepted contracts, unique, FH-YYYY-NNNN", () => {
    const { unmount } = at("/fh/contracts");
    const nums = screen.getAllByTestId("fh-number").map((n) => n.textContent);
    expect(nums).toEqual(expect.arrayContaining(["FH-2027-0001", "FH-2027-0002"]));
    unmount();
    // The inbox lists only rows that need the CEO; every open row, with or without an FH number, is on All open bids.
    at("/fh/contracts/bids");
    expect(screen.getAllByTestId("fh-number-none").length).toBe(ALL_OPEN_BIDS.filter((o) => !o.fh_number).length);
    const all = ALL_OPEN_BIDS.map((o) => o.fh_number).filter(Boolean);
    expect(new Set(all).size).toBe(all.length);
    for (const n of all) expect(n).toMatch(/^FH-\d{4}-\d{4}$/);
  });

  it("FH number on the detail page, documents, supplier PO draft and invoice draft", () => {
    at("/fh/contracts/synthetic-0001?tab=documents");
    expect(within(screen.getByTestId("detail-fh")).getByText("FH-2027-0001")).toBeTruthy();
    expect(screen.getByTestId("invoice-draft").textContent).toContain("FH-2027-0001");
    expect(screen.getByTestId("po-draft").textContent).toContain("FH-2027-0001");
    expect(screen.getByTestId("documents").textContent?.match(/FH-2027-0001/g)?.length).toBe(4);
  });

  it("all open bids: includes undecided feed rows; veteran and undecided filters work", () => {
    at("/fh/contracts/bids");
    expect(screen.getAllByTestId("open-bid-row")).toHaveLength(ALL_OPEN_BIDS.length);
    expect(ALL_OPEN_BIDS.length).toBeGreaterThan(OPPORTUNITIES.length);
    fireEvent.click(screen.getByLabelText("Veteran set-asides"));
    const vet = screen.getAllByTestId("open-bid-row");
    expect(vet).toHaveLength(ALL_OPEN_BIDS.filter((o) => isVeteranSetAside(o.set_aside)).length);
    for (const r of vet) expect(within(r).getByTestId("veteran-chip")).toBeTruthy();
    fireEvent.click(screen.getByLabelText("Not yet screened"));
    const both = screen.getAllByTestId("open-bid-row");
    expect(both).toHaveLength(1);
    expect(within(both[0]).getByTestId("undecided-chip")).toBeTruthy();
  });

  it("filterOpenBids: undecided keeps only rows with no decision", () => {
    const rows = filterOpenBids(ALL_OPEN_BIDS, false, true);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => r.decision == null)).toBe(true);
    expect(isVeteranSetAside("SDVOSBC")).toBe(true);
    expect(isVeteranSetAside("Total Small Business")).toBe(false);
    expect(isVeteranSetAside(null)).toBe(false);
  });

  it("workspace: Your part first with next item, due date, document and a disabled button; Office is doing beside it", () => {
    at("/fh/contracts/synthetic-0001");
    const ws = screen.getByTestId("workspace");
    const yours = within(ws).getByTestId("your-part");
    expect(ws.firstElementChild).toBe(yours);
    expect(within(yours).getByTestId("your-part-next").textContent).toMatch(/clarification/);
    expect(yours.textContent).toMatch(/Due: Dec 30, 2026/);
    expect(yours.textContent).toMatch(/Document:/);
    const btn = within(yours).getByRole("button");
    expect((btn as HTMLButtonElement).disabled).toBe(true);
    const office = within(ws).getByTestId("office-doing");
    expect(within(office).getAllByTestId("office-task")[0].textContent).toMatch(/Owner: bd-contracts-officer · Due:/);
    expect(screen.getByTestId("mark-waiting")).toBeTruthy();
    expect(screen.getByTestId("mark-new-reply")).toBeTruthy();
  });

  it("correspondence tab: messages with a new-reply mark, drafts only Adam sends (send disabled)", () => {
    at("/fh/contracts/synthetic-0001?tab=correspondence");
    const c = screen.getByTestId("correspondence");
    expect(within(c).getAllByTestId("message")).toHaveLength(2);
    expect(within(c).getByText("new reply")).toBeTruthy();
    const draft = within(c).getByTestId("draft-reply");
    const send = within(draft).getByRole("button", { name: /Send/ });
    expect((send as HTMLButtonElement).disabled).toBe(true);
    expect(c.textContent).toMatch(/only Adam sends/);
    expectEveryActionDisabled();
  });

  it("clicking an inbox row, a board card, a calendar entry or a thread opens the workspace", () => {
    for (const [path, testId] of [
      ["/fh/contracts", "inbox-row"],
      ["/fh/contracts/board", "board-card"],
      ["/fh/contracts/calendar", "calendar-entry"],
      ["/fh/contracts/correspondence", "thread-row"],
    ] as const) {
      const { unmount } = at(path);
      fireEvent.click(screen.getAllByTestId(testId)[0]);
      expect(screen.getByTestId("workspace")).toBeTruthy();
      unmount();
    }
  });
});
