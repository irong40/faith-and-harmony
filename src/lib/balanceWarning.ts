// The balance invoice bills the quote total minus the deposit, whether or not the deposit was ever invoiced or paid.
// So before it is sent, the admin is told when no deposit is recorded as paid.
export interface DepositRow {
  payment_type: string;
  status: string;
}

export function noPaidDepositWarning(rows: DepositRow[] | null | undefined): string | null {
  const paid = (rows ?? []).some((r) => r.payment_type === "deposit" && r.status === "paid");
  if (paid) return null;
  return (
    "No paid deposit is recorded for this job's quote. The balance invoice bills the quote total minus the deposit " +
    "anyway, so the customer would be asked for less than the full price. Check the Payments panel and Square first. " +
    "Send the balance invoice anyway?"
  );
}
