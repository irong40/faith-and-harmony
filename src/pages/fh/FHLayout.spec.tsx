// @vitest-environment jsdom
// WS-2 (test-plan.md): FH pages show the company name, phone and reply address
// from cowork-context/business-facts.md (mirrored in src/lib/companyFacts.ts).
// The literal values are written here on purpose, so a wrong value in either
// file fails this test.
import { describe, it, expect, afterEach, vi } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";
import { MemoryRouter, Routes, Route } from "react-router-dom";
import FHLayout from "./FHLayout";

// The routing tests below render the Inbox, which reads real rows through
// useOpenBids. Offline here: no live client, and the hook returns no rows.
vi.mock("@/integrations/supabase/client", () => ({ supabase: { from: () => { throw new Error("no live client in tests"); } } }));
vi.mock("./contracts/realBids", async () => {
  const real = await vi.importActual<typeof import("./contracts/realBids")>("./contracts/realBids");
  return { ...real, useOpenBids: () => ({ rows: [], loading: false, error: null }) };
});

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
// two screens that read real bd_opportunities rows. Six screens stay out, by
// menu and by URL: Board, Calendar, Correspondence, Directory, Past work and the
// opportunity detail page.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Suspense } from "react";
import { useLocation } from "react-router-dom";
import { within } from "@testing-library/react";
import { FH_MENU, FH_UNRELEASED_PATHS } from "./fhMenu";
import { fhContractsRoutes } from "./fhRoutes";
import { ContractsDetail } from "./contracts";

function Where() {
  const loc = useLocation();
  return <output data-testid="where">{loc.pathname}</output>;
}

// The same child routes App.tsx renders under /fh (fhContractsRoutes), inside
// the FH shell. The admin guard is left out: it is tested in opportunityGroups.spec.tsx (RL-8).
const fhTree = (url: string) =>
  render(
    <MemoryRouter initialEntries={[url]}>
      <Suspense fallback={<p>loading</p>}>
        <Routes>
          <Route path="/fh" element={<FHLayout />}>
            {fhContractsRoutes()}
          </Route>
        </Routes>
      </Suspense>
      <Where />
    </MemoryRouter>,
  );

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
  it("App.tsx renders the /fh children from fhContractsRoutes and imports no synthetic screen", () => {
    const app = readFileSync(resolve(__dirname, "../../App.tsx"), "utf8");
    expect(app).toMatch(/<FHLayout \/>\s*<\/ProtectedRoute>\s*}\s*>[\s\S]*?\{fhContractsRoutes\(\)\}\s*<\/Route>/);
    for (const c of ["ContractsDetail", "ContractsBoard", "ContractsCalendar", "CorrespondenceIndex", "ContractsDirectory", "PastWork"]) {
      expect(app).not.toContain(c);
    }
    expect([...FH_UNRELEASED_PATHS]).toEqual(["board", "calendar", "correspondence", "directory", "search"]);
  });
  it("control: the detail page itself shows SYNTHETIC records, so the URL checks below can see it", async () => {
    render(
      <MemoryRouter initialEntries={["/fh/contracts/synthetic-0001"]}>
        <Routes>
          <Route path="/fh/contracts/:opportunityId" element={<ContractsDetail />} />
        </Routes>
      </MemoryRouter>,
    );
    expect(document.body.textContent).toContain("SYNTHETIC");
  });
  it.each([
    "/fh/contracts/synthetic-0001",
    "/fh/contracts/synthetic-0002?tab=finance",
    "/fh/contracts/synthetic-0008",
    "/fh/contracts/00000000-0000-4000-8000-000000000000",
    "/fh/contracts/board",
    "/fh/contracts/calendar",
    "/fh/contracts/correspondence",
    "/fh/contracts/directory",
    "/fh/contracts/search?any=1&q=x",
    "/fh",
  ])("by URL, %s lands on the Inbox with no SYNTHETIC text", async (url) => {
    fhTree(url);
    expect(await screen.findByRole("heading", { name: "Contracts inbox" })).toBeTruthy();
    expect(screen.getByTestId("where").textContent).toBe("/fh/contracts");
    expect(document.body.textContent).not.toContain("SYNTHETIC");
  });
  it("All open bids stays reachable at /fh/contracts/bids", async () => {
    fhTree("/fh/contracts/bids");
    await screen.findByTestId("fh-area");
    expect(await screen.findByRole("heading", { name: "All open bids" })).toBeTruthy();
    expect(screen.getByTestId("where").textContent).toBe("/fh/contracts/bids");
    expect(document.body.textContent).not.toContain("SYNTHETIC");
  });
});
