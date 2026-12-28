// @vitest-environment jsdom
// "F&H Contracts" link in the signed-in Sentinel admin menu (Adam, 2026-12-27).
// Admin session is stubbed: AdminNav is rendered directly (it only mounts inside
// the /admin shell, which is behind ProtectedRoute requireAdmin) and the Supabase
// client is mocked. No real login.
import { describe, it, expect, afterEach, vi } from "vitest";
import { render, screen, cleanup, fireEvent, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    from: vi.fn(() => ({
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      order: vi.fn().mockReturnThis(),
      limit: vi.fn().mockResolvedValue({ data: [], error: null }),
      then: (r: (v: unknown) => unknown) => r({ data: [], error: null }),
    })),
    channel: vi.fn(() => ({ on: vi.fn().mockReturnThis(), subscribe: vi.fn(), unsubscribe: vi.fn() })),
    removeChannel: vi.fn(),
    auth: {
      getSession: vi.fn().mockResolvedValue({ data: { session: { user: { id: "admin-stub" } } }, error: null }),
      onAuthStateChange: vi.fn(() => ({ data: { subscription: { unsubscribe: vi.fn() } } })),
    },
  },
}));
vi.mock("@/components/NotificationBell", () => ({ default: () => <div data-testid="bell-stub" /> }));

import AdminNav from "./AdminNav";

afterEach(() => cleanup());

const setWidth = (w: number) => {
  Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: w });
  window.dispatchEvent(new Event("resize"));
};

const renderNav = (path = "/admin") =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter initialEntries={[path]}>
        <AdminNav />
      </MemoryRouter>
    </QueryClientProvider>,
  );

const EXISTING = ["Dashboard", "Office", "Pipeline", "Missions", "Clients", "Reports"];

describe("AdminNav F&H Contracts link", () => {
  for (const [name, width] of [["desktop", 1280], ["phone", 390]] as const) {
    it(`desktop menu has a same-origin router link to /fh (${name} width)`, () => {
      setWidth(width);
      renderNav();
      const nav = screen.getAllByRole("navigation", { name: "Primary" })[0];
      const link = within(nav).getByRole("link", { name: /F&H Contracts/ });
      expect(link.getAttribute("href")).toBe("/fh");
      expect(link.getAttribute("target")).toBeNull();
      // Fit: the desktop row scrolls instead of overflowing, and the link does not shrink.
      expect(nav.className).toContain("overflow-x-auto");
      expect(nav.className).toContain("hidden");
      expect(nav.className).toContain("md:flex");
      expect(link.className).toContain("shrink-0");
      // Every existing desktop entry is still there, beside Office.
      for (const label of EXISTING) expect(within(nav).getByText(label)).toBeTruthy();
    });
  }

  it("mobile drawer has the link, same-origin, beside Office, with the rest intact", () => {
    setWidth(390);
    renderNav();
    const trigger = screen.getByRole("button", { name: "Open navigation menu" });
    expect(trigger.className).toContain("md:hidden");
    fireEvent.click(trigger);
    const dialog = screen.getByRole("dialog");
    const link = within(dialog).getByRole("link", { name: /F&H Contracts/ });
    expect(link.getAttribute("href")).toBe("/fh");
    expect(link.getAttribute("target")).toBeNull();
    expect(link.className).toContain("flex");
    const office = within(dialog).getByRole("link", { name: "Office" });
    expect(office.nextElementSibling).toBe(link);
    for (const label of [...EXISTING, "Integrations", "Fleet Inventory", "Pilot Portal"]) {
      expect(within(dialog).getAllByText(label).length).toBeGreaterThan(0);
    }
    // The public site link is untouched: external, new tab.
    const pub = within(dialog).getByRole("link", { name: /Faith and Harmony LLC/ });
    expect(pub.getAttribute("href")).toBe("https://www.faithandharmonyllc.com");
    expect(pub.getAttribute("target")).toBe("_blank");
  });

  it("keeps the public F&H external site link in the desktop header", () => {
    setWidth(1280);
    renderNav();
    const pub = screen.getByRole("link", { name: /Faith and Harmony LLC website/ });
    expect(pub.getAttribute("href")).toBe("https://www.faithandharmonyllc.com");
    expect(pub.getAttribute("target")).toBe("_blank");
  });
});

describe("route protection for /fh is unchanged", () => {
  it("/fh is still wrapped in ProtectedRoute requireAdmin in App.tsx", () => {
    const app = readFileSync(resolve(process.cwd(), "src/App.tsx"), "utf8");
    const m = app.match(/<Route\s+path="\/fh"\s+element=\{\s*<ProtectedRoute requireAdmin>\s*<FHLayout\s*\/>\s*<\/ProtectedRoute>\s*\}/);
    expect(m).not.toBeNull();
  });
});
