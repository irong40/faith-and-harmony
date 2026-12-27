import { describe, it, expect, vi, beforeEach } from "vitest";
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
const SEED: Row[] = [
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

// The "database". Tests edit it to stand for a saved change; beforeEach resets it.
let LIVE_CLIENTS: Row[] = [];
beforeEach(() => {
  LIVE_CLIENTS = SEED.map((r) => ({ ...r }));
});

/** A PostgREST-like builder that applies .eq() filters when awaited. */
function clientsQuery() {
  const filters: Array<[string, unknown]> = [];
  const b: Record<string, unknown> = {};
  const self = () => b;
  Object.assign(b, {
    select: self,
    order: self,
    range: self,
    // Search: name ilike, as far as these tests need it.
    or: (expr: string) => {
      const m = /name\.ilike\.%([^%]*)%/.exec(expr);
      if (m) filters.push(["__search", m[1].toLowerCase()]);
      return b;
    },
    eq: (col: string, val: unknown) => {
      filters.push([col, val]);
      return b;
    },
    then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => {
      // Rows go out as copies, as from a real fetch, so a later edit to the
      // "database" cannot reach rows already sitting in the query cache.
      const data = LIVE_CLIENTS.filter((c) =>
        filters.every(([k, v]) =>
          k === "__search"
            ? c.name.toLowerCase().includes(String(v))
            : (c as Record<string, unknown>)[k] === v
        )
      ).map((c) => ({ ...c }));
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
// The dialog stands in as a "save" button that reports success, as the real
// dialog does after its update.
vi.mock("@/components/admin/ClientFormDialog", () => ({
  default: (p: { onSuccess: () => void }) => (
    <button onClick={() => p.onSuccess()}>test-save</button>
  ),
}));
vi.mock("@/components/admin/PageShell", () => ({
  default: ({
    children,
    actions,
    description,
  }: {
    children: ReactNode;
    actions?: ReactNode;
    description?: ReactNode;
  }) => (
    <div>
      <p data-testid="page-description">{description}</p>
      {actions}
      {children}
    </div>
  ),
}));

import Clients, { clientCountLabel, emptyClientsText } from "@/pages/admin/Clients";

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

/** Stand for a saved edit: change the row in the "database", then press save. */
function saveEdit(id: string, name: string) {
  const row = LIVE_CLIENTS.find((c) => c.id === id)!;
  row.name = name;
  fireEvent.click(screen.getByText("test-save"));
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

// qcheck rework r1, finding 1: a save refetched only the current query key, so
// the other side of the toggle (and, on main already, an earlier search) kept
// pre-edit rows for staleTime (5 min). The dialog pre-fills from that row and
// saves every field, so editing the stale row wrote the old values back.
describe("Clients page after a save", () => {
  it("shows the edit in the active-only view when it was made with inactive shown", async () => {
    renderPage();
    await waitFor(() => expect(screen.getAllByText("COO Test").length).toBeGreaterThan(0));
    fireEvent.click(screen.getByRole("button", { name: "Show inactive clients" }));
    await waitFor(() => expect(screen.getAllByText("Test Caller").length).toBeGreaterThan(0));
    saveEdit("3168d7da", "COO Test EDITED");
    await waitFor(() => expect(screen.getAllByText("COO Test EDITED").length).toBeGreaterThan(0));
    fireEvent.click(screen.getByRole("button", { name: "Hide inactive clients" }));
    await waitFor(() => expect(screen.queryByText("Test Caller")).toBeNull());
    await waitFor(() => expect(screen.getAllByText("COO Test EDITED").length).toBeGreaterThan(0));
    expect(screen.queryByText("COO Test")).toBeNull();
  });

  it("shows the edit in the full list when it was made while searching", async () => {
    renderPage();
    await waitFor(() => expect(screen.getAllByText("Rev. Kesha Wilson").length).toBeGreaterThan(0));
    fireEvent.change(screen.getByLabelText("Search clients"), { target: { value: "kesha" } });
    await waitFor(() => expect(screen.queryByText("COO Test")).toBeNull());
    saveEdit("4cda1ffa", "Kesha EDITED");
    await waitFor(() => expect(screen.getAllByText("Kesha EDITED").length).toBeGreaterThan(0));
    fireEvent.change(screen.getByLabelText("Search clients"), { target: { value: "" } });
    await waitFor(() => expect(screen.getAllByText("COO Test").length).toBeGreaterThan(0));
    await waitFor(() => expect(screen.getAllByText("Kesha EDITED").length).toBeGreaterThan(0));
    expect(screen.queryByText("Rev. Kesha Wilson")).toBeNull();
  });
});

// qcheck rework r1, finding 2: the header said "N clients total" while it
// counted only active clients.
describe("clientCountLabel", () => {
  it("names what it counts", () => {
    expect(clientCountLabel(5, false, false)).toBe("5 active clients");
    expect(clientCountLabel(15, true, false)).toBe("15 clients");
    expect(clientCountLabel(1, false, false)).toBe("1 active client");
    expect(clientCountLabel(2, false, true)).toBe("2 active clients match your search");
    expect(clientCountLabel(1, true, true)).toBe("1 client matches your search");
  });

  it("is what the page header shows, before and after the toggle", async () => {
    renderPage();
    const desc = () => screen.getByTestId("page-description").textContent;
    await waitFor(() => expect(desc()).toBe("2 active clients"));
    fireEvent.click(screen.getByRole("button", { name: "Show inactive clients" }));
    await waitFor(() => expect(desc()).toBe("5 clients"));
  });
});

describe("emptyClientsText", () => {
  it("does not say there are no clients when inactive ones are only hidden", () => {
    expect(emptyClientsText(false, false)).toBe("No active clients. Inactive clients are hidden.");
    expect(emptyClientsText(true, false)).toBe("No clients yet.");
    expect(emptyClientsText(false, true)).toBe("No active clients match your search.");
    expect(emptyClientsText(true, true)).toBe("No clients match your search.");
  });

  it("is what the page shows when every client is inactive", async () => {
    for (const c of LIVE_CLIENTS) c.is_active = false;
    renderPage();
    await waitFor(() =>
      expect(
        screen.getAllByText("No active clients. Inactive clients are hidden.").length
      ).toBeGreaterThan(0)
    );
    expect(screen.queryByText(/No clients yet/)).toBeNull();
  });
});
