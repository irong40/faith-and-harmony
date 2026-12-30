import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { supabase } from "@/integrations/supabase/client";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { useAuth } from "@/contexts/AuthContext";
import { useToast } from "@/hooks/use-toast";
import { AlertTriangle, DollarSign, ExternalLink } from "lucide-react";
import { format } from "date-fns";

type PaymentStatus = "pending" | "paid" | "overdue" | "waived";
type PaymentType = "deposit" | "balance";

interface Payment {
  id: string;
  payment_type: PaymentType;
  status: PaymentStatus;
  amount: number;
  square_invoice_url: string | null;
  customer_email: string | null;
  due_date: string | null;
  paid_at: string | null;
  created_at: string;
}

interface PaymentsPanelProps {
  jobId: string;
  /** The job's quote. Deposit rows belong to the quote (they have no job), so without it they never show. */
  quoteId?: string | null;
}

interface QuoteInfo {
  id: string;
  status: string;
  deposit_amount: number | null;
}

const STATUS_BADGE: Record<PaymentStatus, { label: string; variant: "default" | "secondary" | "destructive" | "outline"; className: string }> = {
  paid: { label: "Paid", variant: "default", className: "bg-green-500 hover:bg-green-600" },
  pending: { label: "Pending", variant: "secondary", className: "bg-yellow-500 hover:bg-yellow-600 text-white" },
  overdue: { label: "Overdue", variant: "destructive", className: "" },
  waived: { label: "Waived", variant: "outline", className: "" },
};

// payments.amount is dollars (numeric(10,2)), not cents. It used to be divided by 100, so $500.00 showed as $5.00.
function formatCurrency(dollars: number | string): string {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
  }).format(Number(dollars));
}

export default function PaymentsPanel({ jobId, quoteId }: PaymentsPanelProps) {
  const { isAdmin } = useAuth();
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [retrying, setRetrying] = useState(false);

  const { data: payments, isLoading } = useQuery({
    queryKey: ["payments", jobId, quoteId ?? null],
    queryFn: async () => {
      const base = supabase
        .from("payments")
        .select("id, payment_type, status, amount, square_invoice_url, customer_email, due_date, paid_at, created_at");
      // Balance rows carry the job; deposit rows only carry the quote.
      const filtered = quoteId ? base.or(`job_id.eq.${jobId},quote_id.eq.${quoteId}`) : base.eq("job_id", jobId);
      const { data, error } = await filtered.order("payment_type", { ascending: true });

      if (error) throw error;
      return (data ?? []) as Payment[];
    },
  });

  const { data: quote } = useQuery({
    queryKey: ["payments-quote", quoteId ?? null],
    enabled: !!quoteId,
    queryFn: async () => {
      const { data, error } = await supabase
        .from("quotes")
        .select("id, status, deposit_amount")
        .eq("id", quoteId as string)
        .maybeSingle();
      if (error) throw error;
      return (data ?? null) as QuoteInfo | null;
    },
  });

  // An accepted quote with a deposit due whose deposit invoice is not confirmed (no row, or a row with no link yet).
  const deposit = (payments ?? []).find((p) => p.payment_type === "deposit");
  const depositDue = !!quote && quote.status === "accepted" && Number(quote.deposit_amount ?? 0) > 0;
  const depositUnconfirmed = depositDue && (!deposit || (!deposit.square_invoice_url && deposit.status === "pending"));

  const retryDeposit = async () => {
    if (!quoteId) return;
    setRetrying(true);
    // The same once-only path as the customer's acceptance: it finds the invoice if one exists, makes none twice.
    const { data, error } = await supabase.functions.invoke("create-deposit-invoice", { body: { quote_id: quoteId } });
    if (error || data?.error) {
      toast({
        title: "Deposit invoice not confirmed",
        description: "Square may already have an invoice for this quote. Check Square before trying again. " + (data?.code ? `(${data.code})` : ""),
        variant: "destructive",
      });
    } else {
      toast({ title: "Deposit invoice confirmed" });
    }
    await queryClient.invalidateQueries({ queryKey: ["payments"] });
    setRetrying(false);
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <DollarSign className="h-5 w-5" />
          Payments
        </CardTitle>
      </CardHeader>
      <CardContent>
        {isLoading ? (
          <p className="text-sm text-muted-foreground">Loading payments...</p>
        ) : (!payments || payments.length === 0) && !depositUnconfirmed ? (
          <p className="text-sm text-muted-foreground">No payments found</p>
        ) : (
          <div className="space-y-3">
            {depositUnconfirmed && (
              <div role="alert" className="flex items-center justify-between rounded-lg border border-destructive p-3">
                <div className="space-y-1">
                  <div className="flex items-center gap-2 font-medium">
                    <AlertTriangle className="h-4 w-4 text-destructive" />
                    Deposit invoice not confirmed
                  </div>
                  <p className="text-xs text-muted-foreground">
                    The customer accepted this quote but no deposit invoice is confirmed. Square may already have one:
                    check Square, then retry. Retrying never makes a second invoice.
                  </p>
                </div>
                {isAdmin && (
                  <Button size="sm" variant="outline" onClick={retryDeposit} disabled={retrying}>
                    {retrying ? "Retrying..." : "Retry deposit invoice"}
                  </Button>
                )}
              </div>
            )}
            {(payments ?? []).map((payment) => {
              const badge = STATUS_BADGE[payment.status] ?? STATUS_BADGE.pending;
              return (
                <div
                  key={payment.id}
                  className="flex items-center justify-between rounded-lg border p-3"
                >
                  <div className="space-y-1">
                    <div className="flex items-center gap-2">
                      <span className="font-medium capitalize">
                        {payment.payment_type === "deposit" ? "Deposit" : "Balance"}
                      </span>
                      <Badge variant={badge.variant} className={badge.className}>
                        {badge.label}
                      </Badge>
                    </div>
                    <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
                      {payment.due_date && (
                        <span>Due {format(new Date(payment.due_date), "MMM d, yyyy")}</span>
                      )}
                      {payment.paid_at && (
                        <span>Paid {format(new Date(payment.paid_at), "MMM d, yyyy")}</span>
                      )}
                    </div>
                  </div>
                  <div className="flex items-center gap-3">
                    <span className="font-mono text-sm font-medium">
                      {formatCurrency(payment.amount)}
                    </span>
                    {payment.square_invoice_url && (
                      <a
                        href={payment.square_invoice_url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="text-muted-foreground hover:text-foreground"
                        aria-label="View on Square"
                      >
                        <ExternalLink className="h-4 w-4" />
                      </a>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
