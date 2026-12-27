import { describe, it, expect, vi } from "vitest";
import { render, screen, waitFor, fireEvent } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import type { ReactNode } from "react";

// ---------------------------------------------------------------------------
// CRM non-Sentinel cleanup, part 4 (Adam decision 2026-12-24 #0): the test
// clients were hidden with clients.is_active = false in part 2, but the
// Clients page still listed every client with an "Inactive" badge. The page
// now lists active clients unless "Show inactive clients" is pressed. No row
// is deleted.
// ---------------------------------------------------------------------------

type Row = { id: string; name: string; is_active: boolean };

// Names as read from Supabase qjpujskwqaehxnqypxzu on 2026-12-26 (a sample).
const LIVE_CLIENTS: Row[] = [
  { id: "3168d7da", name: "COO Test", is_active: true },
  { id: "e107ae9d", name: "Deploy Verify A", is_active: false },
  { id: "4cda1ffa", name: "Rev. Kesha Wilson", is_active: true },
  { id: "75a9c830", name: "SAI Live Check", is_active: false },
  { id: "eeb35fe6", name: "Test Caller", is_active: false },
].map((r) => ({
  ...r,
  company: null,
  email: null,
  phone: null,
  address: null,
  city: null,
  state: null,
  zip: null,
  notes: null,
  created_at: "2026-12-01T00:00:00Z",
}));

/** A PostgREST-like builder that applies .eq() filters when awaited. */
function clientsQuery() {
  const filters: Array<[string, unknown]> = [];
  const b: Record<string, unknown> = {};
  const self = () => b;
  Object.assign(b, {
    select: self,
    order: self,
    range: self,
    or: self,
    eq: (col: string, val: unknown) => {
      filters.push([col, val]);
      return b;
    },
    then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => {
      const data = LIVE_CLIENTS.filter((c) =>
        filters.every(([k, v]) => (c as Record<string, unknown>)[k] === v)
      );
      return Promise.resolve({ data, count: data.length, error: null }).then(res, rej);
    },
  });
  return b;
}

vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    from: vi.fn((table: string) =>
      table === "clients"
        ? clientsQuery()
        : { select: () => Promise.resolve({ data: [], error: null }) }
    ),
  },
}));

vi.mock("@/pages/admin/Messages", () => ({ MessagesPanel: () => null }));
vi.mock("@/components/admin/ClientFormDialog", () => ({ default: () => null }));
vi.mock("@/components/admin/PageShell", () => ({
  default: ({ children, actions }: { children: ReactNode; actions?: ReactNode }) => (
    <div>
      {actions}
      {children}
    </div>
  ),
}));

import Clients from "@/pages/admin/Clients";

function renderPage() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={["/admin/clients"]}>
        <Clients />
      </MemoryRouter>
    </QueryClientProvider>
  );
}

const HIDDEN = ["Deploy Verify A", "SAI Live Check", "Test Caller"];

describe("Clients page", () => {
  it("lists only active clients by default, so the hidden test clients do not show", async () => {
    renderPage();
    await waitFor(() => expect(screen.getAllByText("Rev. Kesha Wilson").length).toBeGreaterThan(0));
    expect(screen.getAllByText("COO Test").length).toBeGreaterThan(0);
    for (const name of HIDDEN) expect(screen.queryByText(name)).toBeNull();
    expect(screen.queryByText("Inactive")).toBeNull();
  });

  it("shows the inactive clients again when asked, so nothing is lost", async () => {
    renderPage();
    await waitFor(() => expect(screen.getAllByText("Rev. Kesha Wilson").length).toBeGreaterThan(0));
    fireEvent.click(screen.getByRole("button", { name: "Show inactive clients" }));
    await waitFor(() => expect(screen.getAllByText("Test Caller").length).toBeGreaterThan(0));
    for (const name of HIDDEN) expect(screen.getAllByText(name).length).toBeGreaterThan(0);
    expect(screen.getAllByText("Inactive").length).toBeGreaterThan(0);
  });
});
