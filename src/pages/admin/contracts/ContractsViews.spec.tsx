import { describe, expect, it } from "vitest";
import { render, screen, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { ContractsDetail, ContractsDirectory, ContractsInbox } from "./index";
import { countdown, rankByDeadline } from "./ContractsViews";
import { OPPORTUNITIES } from "./fixtures";

function at(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/admin/contracts" element={<ContractsInbox />} />
        <Route path="/admin/contracts/directory" element={<ContractsDirectory />} />
        <Route path="/admin/contracts/:opportunityId" element={<ContractsDetail />} />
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

describe("Contracts desk preview", () => {
  it("inbox: labels fixtures SYNTHETIC and disables all four actions on every row", () => {
    at("/admin/contracts");
    expect(screen.getAllByText(/SYNTHETIC/).length).toBeGreaterThan(0);
    const rows = screen.getAllByTestId("inbox-row");
    expect(rows).toHaveLength(OPPORTUNITIES.length);
    for (const row of rows) {
      for (const name of ["Accept for pursuit", "Decline", "Source Vendor", "Hold"]) {
        const btn = within(row).getByRole("button", { name: new RegExp(name) });
        expect((btn as HTMLButtonElement).disabled).toBe(true);
        expect(btn.textContent).toContain("preview: disabled");
      }
    }
  });

  it("ranks by deadline with Unknown deadlines last, never 'now'", () => {
    const ranked = rankByDeadline(OPPORTUNITIES);
    expect(ranked[ranked.length - 1].response_deadline).toBeNull();
    expect(countdown(null)).toBe("Unknown: deadline");
  });

  it("flags the re-posted notice as a possible duplicate", () => {
    at("/admin/contracts");
    expect(screen.getAllByText("possible duplicate").length).toBe(2);
  });

  it("detail: conflicting synthetic case is No-go, never green", () => {
    at("/admin/contracts/synthetic-0001?tab=compliance");
    expect(screen.getByTestId("go-no-go").textContent).toMatch(/No-go/);
    expect(screen.queryByText(/^go$/i)).toBeNull();
    expectEveryActionDisabled();
  });

  it("finance gate: Fail (Unknown), every line Unknown, action disabled", () => {
    at("/admin/contracts/synthetic-0001?tab=finance");
    const gate = screen.getByTestId("finance-gate");
    expect(within(gate).getByText("Fail (Unknown)")).toBeTruthy();
    expect(within(gate).queryByText(/passed/i)).toBeNull();
    expect(within(gate).getAllByTestId("unknown").length).toBeGreaterThanOrEqual(8);
    expectEveryActionDisabled();
  });

  it("finance gate: owner income and safe-draw cards on SYNTHETIC data, $0 safe draw, solvency shown, actions disabled", () => {
    at("/admin/contracts/synthetic-0001?tab=finance");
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
    at("/admin/contracts/synthetic-0001?tab=documents");
    expectEveryActionDisabled();
    expect(screen.getAllByText(/renderer not verified/).length).toBe(2);
  });

  it("unknown opportunity id shows not-found, not demo data", () => {
    at("/admin/contracts/nope");
    expect(screen.getByText("Opportunity not found")).toBeTruthy();
  });

  it("directory: duplicate supplier flagged, W-9 shown only as on-file state", () => {
    at("/admin/contracts/directory");
    expect(screen.getByText(/possible duplicate of/)).toBeTruthy();
    expect(screen.getAllByTestId("supplier-row")).toHaveLength(2);
  });
});
