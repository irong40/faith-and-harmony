import { describe, it, expect, vi, beforeEach } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import PaymentsPanel from "./PaymentsPanel";

// Mock Supabase client
const mockSelect = vi.fn();
const mockEq = vi.fn();
const mockOr = vi.fn();
const mockOrder = vi.fn();
const mockFrom = vi.fn();
const mockInvoke = vi.fn();
const mockToast = vi.fn();

let mockPayments: Array<Record<string, unknown>> = [];
let mockQuote: Record<string, unknown> | null = null;
let mockAdmin = true;

vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => ({ isAdmin: mockAdmin }) }));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: mockToast }) }));

vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    functions: { invoke: (...a: unknown[]) => mockInvoke(...a) },
    from: (...args: unknown[]) => {
      mockFrom(...args);
      const table = args[0];
      return {
        select: (...sArgs: unknown[]) => {
          mockSelect(...sArgs);
          const ordered = {
            order: (...oArgs: unknown[]) => {
              mockOrder(...oArgs);
              return Promise.resolve({ data: mockPayments, error: null });
            },
          };
          return {
            eq: (...eArgs: unknown[]) => {
              mockEq(...eArgs);
              if (table === "quotes") return { maybeSingle: () => Promise.resolve({ data: mockQuote, error: null }) };
              return ordered;
            },
            or: (...oArgs: unknown[]) => {
              mockOr(...oArgs);
              return ordered;
            },
          };
        },
      };
    },
  },
}));

function createWrapper() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
}

describe("PaymentsPanel", () => {
  beforeEach(() => {
    mockPayments = [];
    mockQuote = null;
    mockAdmin = true;
    vi.clearAllMocks();
  });

  it("renders 'No payments found' when payments array is empty", async () => {
    render(<PaymentsPanel jobId="job-1" />, { wrapper: createWrapper() });
    expect(await screen.findByText("No payments found")).toBeTruthy();
  });

  it("renders deposit and balance rows with correct amounts when both exist", async () => {
    mockPayments = [
      {
        id: "p1",
        payment_type: "deposit",
        status: "paid",
        amount: 225,
        square_invoice_url: null,
        customer_email: "test@example.com",
        due_date: null,
        paid_at: "2026-03-01T12:00:00Z",
        created_at: "2026-02-28T12:00:00Z",
      },
      {
        id: "p2",
        payment_type: "balance",
        status: "pending",
        amount: 225,
        square_invoice_url: null,
        customer_email: "test@example.com",
        due_date: "2026-03-15",
        paid_at: null,
        created_at: "2026-03-05T12:00:00Z",
      },
    ];

    render(<PaymentsPanel jobId="job-1" />, { wrapper: createWrapper() });

    expect(await screen.findByText("Deposit")).toBeTruthy();
    expect(screen.getByText("Balance")).toBeTruthy();
    expect(screen.getAllByText("$225.00").length).toBe(2);
  });

  it("shows the saved dollar amount as it is: $500.00 reads $500.00, not $5.00", async () => {
    mockPayments = [
      {
        id: "p1",
        payment_type: "balance",
        status: "pending",
        amount: 500,
        square_invoice_url: null,
        customer_email: "test@example.com",
        due_date: null,
        paid_at: null,
        created_at: "2026-03-05T12:00:00Z",
      },
    ];
    render(<PaymentsPanel jobId="job-1" />, { wrapper: createWrapper() });
    expect(await screen.findByText("$500.00")).toBeTruthy();
    expect(screen.queryByText("$5.00")).toBeNull();
  });

  it("shows 'Paid' badge for status === 'paid'", async () => {
    mockPayments = [
      {
        id: "p1",
        payment_type: "deposit",
        status: "paid",
        amount: 100,
        square_invoice_url: null,
        customer_email: null,
        due_date: null,
        paid_at: "2026-03-01T12:00:00Z",
        created_at: "2026-02-28T12:00:00Z",
      },
    ];

    render(<PaymentsPanel jobId="job-1" />, { wrapper: createWrapper() });
    const badge = await screen.findByText("Paid");
    expect(badge).toBeTruthy();
  });

  it("shows 'Pending' badge for status === 'pending'", async () => {
    mockPayments = [
      {
        id: "p1",
        payment_type: "deposit",
        status: "pending",
        amount: 100,
        square_invoice_url: null,
        customer_email: null,
        due_date: null,
        paid_at: null,
        created_at: "2026-02-28T12:00:00Z",
      },
    ];

    render(<PaymentsPanel jobId="job-1" />, { wrapper: createWrapper() });
    const badge = await screen.findByText("Pending");
    expect(badge).toBeTruthy();
  });

  it("shows 'Overdue' badge for status === 'overdue'", async () => {
    mockPayments = [
      {
        id: "p1",
        payment_type: "balance",
        status: "overdue",
        amount: 300,
        square_invoice_url: null,
        customer_email: null,
        due_date: "2026-02-20",
        paid_at: null,
        created_at: "2026-02-10T12:00:00Z",
      },
    ];

    render(<PaymentsPanel jobId="job-1" />, { wrapper: createWrapper() });
    const badge = await screen.findByText("Overdue");
    expect(badge).toBeTruthy();
  });

  it("shows Square invoice link when square_invoice_url is present", async () => {
    mockPayments = [
      {
        id: "p1",
        payment_type: "deposit",
        status: "paid",
        amount: 100,
        square_invoice_url: "https://squareup.com/invoice/123",
        customer_email: null,
        due_date: null,
        paid_at: "2026-03-01T12:00:00Z",
        created_at: "2026-02-28T12:00:00Z",
      },
    ];

    render(<PaymentsPanel jobId="job-1" />, { wrapper: createWrapper() });
    await screen.findByText("Deposit");
    const link = screen.getByRole("link", { name: /square/i });
    expect(link).toBeTruthy();
    expect(link.getAttribute("href")).toBe("https://squareup.com/invoice/123");
  });

  it("renders paid_at date when payment is paid", async () => {
    mockPayments = [
      {
        id: "p1",
        payment_type: "deposit",
        status: "paid",
        amount: 100,
        square_invoice_url: null,
        customer_email: null,
        due_date: null,
        paid_at: "2026-03-01T12:00:00Z",
        created_at: "2026-02-28T12:00:00Z",
      },
    ];

    render(<PaymentsPanel jobId="job-1" />, { wrapper: createWrapper() });
    await screen.findByText("Deposit");
    expect(screen.getByText(/Mar 1/)).toBeTruthy();
  });

  const acceptedQuote = { id: "q1", status: "accepted", deposit_amount: 156.25 };

  it("shows the deposit row of the job's quote (deposit rows carry the quote, not the job)", async () => {
    mockQuote = acceptedQuote;
    mockPayments = [{ id: "d1", payment_type: "deposit", status: "pending", amount: 156.25, square_invoice_url: "https://sq.test/i", customer_email: "c@example.com", due_date: null, paid_at: null, created_at: "2026-12-30T12:00:00Z" }];
    render(<PaymentsPanel jobId="job-1" quoteId="q1" />, { wrapper: createWrapper() });
    expect(await screen.findByText("Deposit")).toBeTruthy();
    expect(screen.getByText("$156.25")).toBeTruthy();
    expect(mockOr).toHaveBeenCalledWith("job_id.eq.job-1,quote_id.eq.q1");
    expect(screen.queryByText("Deposit invoice not confirmed")).toBeNull();
  });

  it("an accepted quote with no deposit row at all shows the problem and an admin Retry button", async () => {
    mockQuote = acceptedQuote;
    mockPayments = [];
    render(<PaymentsPanel jobId="job-1" quoteId="q1" />, { wrapper: createWrapper() });
    expect(await screen.findByText("Deposit invoice not confirmed")).toBeTruthy();
    expect(screen.getByRole("button", { name: /retry deposit invoice/i })).toBeTruthy();
  });

  it("a deposit row with no invoice link yet shows the problem too", async () => {
    mockQuote = acceptedQuote;
    mockPayments = [{ id: "d1", payment_type: "deposit", status: "pending", amount: 156.25, square_invoice_url: null, customer_email: "c@example.com", due_date: null, paid_at: null, created_at: "2026-12-30T12:00:00Z" }];
    render(<PaymentsPanel jobId="job-1" quoteId="q1" />, { wrapper: createWrapper() });
    expect(await screen.findByText("Deposit invoice not confirmed")).toBeTruthy();
  });

  it("Retry calls create-deposit-invoice with the quote id, once per click", async () => {
    mockQuote = acceptedQuote;
    mockInvoke.mockResolvedValue({ data: { success: true }, error: null });
    render(<PaymentsPanel jobId="job-1" quoteId="q1" />, { wrapper: createWrapper() });
    fireEvent.click(await screen.findByRole("button", { name: /retry deposit invoice/i }));
    await waitFor(() => expect(mockInvoke).toHaveBeenCalledTimes(1));
    expect(mockInvoke).toHaveBeenCalledWith("create-deposit-invoice", { body: { quote_id: "q1" } });
  });

  it("a signed-in user who is not an admin sees the problem but no Retry button", async () => {
    mockQuote = acceptedQuote;
    mockAdmin = false;
    render(<PaymentsPanel jobId="job-1" quoteId="q1" />, { wrapper: createWrapper() });
    expect(await screen.findByText("Deposit invoice not confirmed")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /retry deposit invoice/i })).toBeNull();
  });

  it("a paid deposit, a quote with no deposit, and a quote not yet accepted show no problem", async () => {
    mockQuote = acceptedQuote;
    mockPayments = [{ id: "d1", payment_type: "deposit", status: "paid", amount: 156.25, square_invoice_url: null, customer_email: null, due_date: null, paid_at: "2026-12-31T12:00:00Z", created_at: "2026-12-30T12:00:00Z" }];
    const r1 = render(<PaymentsPanel jobId="job-1" quoteId="q1" />, { wrapper: createWrapper() });
    expect(await screen.findByText("Paid")).toBeTruthy();
    expect(screen.queryByText("Deposit invoice not confirmed")).toBeNull();
    r1.unmount();
    mockPayments = [];
    mockQuote = { id: "q1", status: "accepted", deposit_amount: 0 };
    const r2 = render(<PaymentsPanel jobId="job-1" quoteId="q1" />, { wrapper: createWrapper() });
    expect(await screen.findByText("No payments found")).toBeTruthy();
    r2.unmount();
    mockQuote = { id: "q1", status: "sent", deposit_amount: 156.25 };
    render(<PaymentsPanel jobId="job-1" quoteId="q1" />, { wrapper: createWrapper() });
    expect(await screen.findByText("No payments found")).toBeTruthy();
  });
});
