// @vitest-environment jsdom
// WS-2 (test-plan.md): FH pages show the company name, phone and reply address
// from cowork-context/business-facts.md (mirrored in src/lib/companyFacts.ts).
// The literal values are written here on purpose, so a wrong value in either
// file fails this test.
import { describe, it, expect, afterEach } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";
import { MemoryRouter, Routes, Route } from "react-router-dom";
import FHLayout from "./FHLayout";

afterEach(() => cleanup());

const shell = () =>
  render(
    <MemoryRouter initialEntries={["/fh/contracts"]}>
      <Routes>
        <Route path="/fh/contracts" element={<FHLayout />} />
      </Routes>
    </MemoryRouter>,
  );

describe("FH shell company facts (WS-2)", () => {
  it("shows the legal name, phone and reply address from business-facts.md", () => {
    shell();
    const area = screen.getByTestId("fh-area");
    expect(area.textContent).toContain("Faith and Harmony LLC");
    const phone = screen.getByRole("link", { name: "757.843.8772" });
    expect(phone.getAttribute("href")).toBe("tel:7578438772");
    const mail = screen.getByRole("link", { name: "info@faithandharmonyllc.com" });
    expect(mail.getAttribute("href")).toBe("mailto:info@faithandharmonyllc.com");
  });
  it("never shows contact@ or the Sentinel address", () => {
    shell();
    const text = screen.getByTestId("fh-area").innerHTML;
    expect(text).not.toContain("contact@");
    expect(text).not.toContain("sentinelaerial.com");
  });
});

// Release 1 (phase2-readonly-desk-results.md, step 5): production shows only the
// two screens that read real bd_opportunities rows.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { within } from "@testing-library/react";
import { FH_MENU, FH_UNRELEASED_PATHS } from "./FHLayout";

describe("FH release 1 menu (read-only desk)", () => {
  it("the menu holds only Inbox and All open bids", () => {
    expect(FH_MENU.map((m) => m.label)).toEqual(["Inbox", "All open bids"]);
    expect(FH_MENU.map((m) => m.to)).toEqual(["/fh/contracts", "/fh/contracts/bids"]);
  });
  it("the rendered nav shows only those two links", () => {
    shell();
    const nav = screen.getByRole("navigation", { name: "Faith and Harmony contracts" });
    expect(within(nav).getAllByRole("link").map((a) => a.textContent)).toEqual(["Inbox", "All open bids"]);
  });
  it("App.tsx renders no synthetic screen and redirects each unreleased path to the Inbox", () => {
    const app = readFileSync(resolve(__dirname, "../../App.tsx"), "utf8");
    for (const c of ["ContractsBoard", "ContractsCalendar", "CorrespondenceIndex", "ContractsDirectory", "PastWork"]) {
      expect(app).not.toContain(`<${c} />`);
    }
    expect([...FH_UNRELEASED_PATHS]).toEqual(["board", "calendar", "correspondence", "directory", "search"]);
    expect(app).toMatch(/FH_UNRELEASED_PATHS\.map\(\(p\) => \(\s*<Route key=\{p\} path=\{`contracts\/\$\{p\}`\} element=\{<Navigate to="\/fh\/contracts" replace \/>\} \/>/);
  });
});
