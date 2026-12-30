// The money rules for a Square invoice, shared by create-deposit-invoice and create-balance-invoice.
//
//  1. One payments row per quote and payment type. The row is made BEFORE Square is called, and a unique index
//     (migration 20261230120000) lets only one of two simultaneous runs make it.
//  2. The row is never deleted. It holds the Square invoice id from the moment the draft exists, so an invoice
//     Square has published always has a record, and a later run finds the invoice instead of making another.
//  3. The amount on the invoice is the amount on the row, which is the amount the quote says. A row that disagrees
//     is refused, never invoiced.
//  4. A run that finds a row with no link takes it over only when it is safe: it is ours (same job, or a row the
//     delivery trigger made with the same amount), nobody touched it in the last LEASE_MS, and the takeover itself
//     is a compare-and-swap on updated_at, so two takers cannot both win.
// deno-lint-ignore-file no-explicit-any
import { makeSquare, SquareError, SquareMismatch, type SquareConfig } from "./square_invoice.ts";

export const LEASE_MS = 120_000;

export type PaymentType = "deposit" | "balance";
export interface PaymentRow {
  id: string;
  status: string;
  amount: number | string;
  square_invoice_id: string | null;
  square_invoice_url: string | null;
  job_id: string | null;
  updated_at: string;
  invoice_mail_claimed_at?: string | null;
  invoice_mailed_at?: string | null;
}
const COLS = "id, status, amount, square_invoice_id, square_invoice_url, job_id, updated_at, invoice_mail_claimed_at, invoice_mailed_at";
/** A mail send that was claimed and not finished within this long is taken to have died. */
export const MAIL_LEASE_MS = 5 * 60_000;

export type Claim =
  | { kind: "claimed" | "resume"; row: PaymentRow }
  | { kind: "done"; row: PaymentRow }
  | { kind: "busy"; row: PaymentRow }
  | { kind: "conflict"; row: PaymentRow; reason: string };

const sameMoney = (a: unknown, b: unknown) => Math.round(Number(a) * 100) === Math.round(Number(b) * 100);

export async function claimPayment(
  db: any,
  p: { quoteId: string; type: PaymentType; jobId?: string; amount: number; email: string; dueDate?: string },
): Promise<Claim> {
  const find = async (): Promise<PaymentRow | null> => {
    const { data, error } = await db.from("payments").select(COLS).eq("quote_id", p.quoteId).eq("payment_type", p.type).maybeSingle();
    if (error) throw new Error("could not read payments: " + (error.code ?? error.message));
    return data ?? null;
  };
  let row = await find();
  if (!row) {
    const { data, error } = await db.from("payments").insert({
      quote_id: p.quoteId,
      payment_type: p.type,
      status: "pending",
      amount: p.amount,
      customer_email: p.email,
      ...(p.jobId ? { job_id: p.jobId } : {}),
      ...(p.dueDate ? { due_date: p.dueDate } : {}),
    }).select(COLS).single();
    if (!error && data) return { kind: "claimed", row: data };
    if (error?.code !== "23505") throw new Error("could not save the payment record: " + (error?.code ?? error?.message));
    row = await find(); // lost the race: somebody else made it a moment ago
    if (!row) throw new Error("payment record vanished after a duplicate");
    return { kind: "busy", row };
  }
  if (row.square_invoice_url) return { kind: "done", row };
  if (row.status !== "pending") return { kind: "conflict", row, reason: `the payment is ${row.status} and has no Square invoice` };
  if (!sameMoney(row.amount, p.amount)) return { kind: "conflict", row, reason: "the saved payment amount differs from the quote" };
  if (p.type === "balance" && row.job_id && row.job_id !== p.jobId) return { kind: "conflict", row, reason: "the balance payment belongs to another job on this quote" };
  const age = Date.now() - Date.parse(row.updated_at);
  if (!(age >= LEASE_MS)) return { kind: "busy", row }; // also true when updated_at cannot be read: refuse rather than guess
  const { data, error } = await db.from("payments")
    .update({ customer_email: p.email, ...(p.type === "balance" && p.jobId ? { job_id: p.jobId } : {}) })
    .eq("id", row.id).eq("updated_at", row.updated_at).is("square_invoice_url", null)
    .select(COLS);
  if (error) throw new Error("could not take over the payment record: " + (error.code ?? error.message));
  if (!data || data.length !== 1) return { kind: "busy", row };
  return { kind: "resume", row: data[0] };
}

export interface FlowInput {
  db: any;
  square: SquareConfig;
  type: PaymentType;
  quoteId: string;
  jobId?: string;
  amountDollars: number;
  amountCents: number;
  email: string;
  name?: string | null;
  deliveryMethod: "EMAIL" | "SHARE_MANUALLY";
  invoiceNumber: string;
  title: string;
  description: string;
  lineName: string;
  dueDate: string;
  idemKey: string;
}
export type FlowResult =
  | { ok: true; paymentId: string; invoiceId: string; invoiceUrl: string | null; publishedNow: boolean; squareTouched: boolean }
  | {
    ok: false;
    code: "already_exists" | "in_progress" | "conflict" | "mismatch" | "square_failed" | "record_failed" | "no_link";
    message: string;
    paymentId?: string;
    invoiceId?: string;
    invoiceUrl?: string | null;
    /** true once a request that could make or change something in Square was started: the invoice may exist */
    squareTouched: boolean;
    /** for already_exists: has the customer mail for this payment been sent (balance only) */
    mailedAt?: string | null;
    mailClaimedAt?: string | null;
  };

/** Saves a change to one payments row and checks that exactly one row changed. */
async function saveOnRow(db: any, id: string, patch: Record<string, unknown>, attempts = 3): Promise<boolean> {
  for (let i = 0; i < attempts; i++) {
    const { data, error } = await db.from("payments").update(patch).eq("id", id).select("id");
    if (!error && Array.isArray(data) && data.length === 1) return true;
  }
  return false;
}

/**
 * The balance mail is sent once. The send is claimed first (a compare-and-swap on the row), so two runs cannot
 * both send, and a claim that was never finished (the run died) can be taken again after MAIL_LEASE_MS.
 * Returns "claimed", "sent_already", or "busy".
 */
export async function claimMail(db: any, row: { id: string }, now = Date.now()): Promise<"claimed" | "sent_already" | "busy"> {
  const { data: cur, error } = await db.from("payments").select("id, invoice_mailed_at, invoice_mail_claimed_at").eq("id", row.id).maybeSingle();
  if (error || !cur) throw new Error("could not read the mail state");
  if (cur.invoice_mailed_at) return "sent_already";
  const held = cur.invoice_mail_claimed_at ? now - Date.parse(cur.invoice_mail_claimed_at) : Infinity;
  if (held < MAIL_LEASE_MS) return "busy";
  let q = db.from("payments").update({ invoice_mail_claimed_at: new Date(now).toISOString() }).eq("id", row.id).is("invoice_mailed_at", null);
  q = cur.invoice_mail_claimed_at ? q.eq("invoice_mail_claimed_at", cur.invoice_mail_claimed_at) : q.is("invoice_mail_claimed_at", null);
  const { data, error: e2 } = await q.select("id");
  if (e2) throw new Error("could not claim the mail");
  return Array.isArray(data) && data.length === 1 ? "claimed" : "busy";
}
export async function finishMail(db: any, id: string): Promise<boolean> {
  return await saveOnRow(db, id, { invoice_mailed_at: new Date(Date.now()).toISOString() });
}
export async function releaseMail(db: any, id: string): Promise<void> {
  await saveOnRow(db, id, { invoice_mail_claimed_at: null }, 1);
}

export async function runInvoiceFlow(f: FlowInput): Promise<FlowResult> {
  let paymentId: string | undefined;
  let invoiceId: string | undefined;
  let touched = () => false;
  try {
    const claim = await claimPayment(f.db, { quoteId: f.quoteId, type: f.type, jobId: f.jobId, amount: f.amountDollars, email: f.email, dueDate: f.dueDate });
    const row = claim.row;
    paymentId = row.id;
    if (claim.kind === "done") return { ok: false, code: "already_exists", message: "invoice already exists", paymentId: row.id, invoiceId: row.square_invoice_id ?? undefined, invoiceUrl: row.square_invoice_url, squareTouched: false, mailedAt: row.invoice_mailed_at ?? null, mailClaimedAt: row.invoice_mail_claimed_at ?? null };
    if (claim.kind === "busy") return { ok: false, code: "in_progress", message: "another run is working on this payment; try again in two minutes", paymentId: row.id, squareTouched: false };
    if (claim.kind === "conflict") return { ok: false, code: "conflict", message: claim.reason, paymentId: row.id, squareTouched: false };

    const square = makeSquare(f.square);
    touched = () => square.mutations() > 0;
    invoiceId = row.square_invoice_id ?? undefined;
    let result;
    try {
      result = await square.ensureInvoice({
        key: f.idemKey,
        invoiceNumber: f.invoiceNumber,
        title: f.title,
        description: f.description,
        lineName: f.lineName,
        amountCents: f.amountCents,
        dueDate: f.dueDate,
        deliveryMethod: f.deliveryMethod,
        customer: { email: f.email, name: f.name },
        knownInvoiceId: row.square_invoice_id,
        saveInvoiceId: async (id) => {
          if (!(await saveOnRow(f.db, row.id, { square_invoice_id: id }))) throw new Error("could not save the Square invoice id on the payment record");
          invoiceId = id;
        },
        clearInvoiceId: async () => {
          if (!(await saveOnRow(f.db, row.id, { square_invoice_id: null }))) throw new Error("could not clear the Square invoice id on the payment record");
          invoiceId = undefined;
        },
      });
    } catch (e) {
      const message = e instanceof Error ? e.message : "unknown error";
      const code = e instanceof SquareMismatch ? "mismatch" : e instanceof SquareError ? "square_failed" : "record_failed";
      return { ok: false, code, message, paymentId: row.id, invoiceId: (e instanceof SquareMismatch ? e.invoiceId : undefined) ?? invoiceId, squareTouched: touched() };
    }
    const saved = await saveOnRow(f.db, row.id, { square_invoice_id: result.id, square_invoice_url: result.publicUrl });
    if (!saved) return { ok: false, code: "record_failed", message: "the invoice exists but its link could not be saved on the payment record", paymentId: row.id, invoiceId: result.id, invoiceUrl: result.publicUrl, squareTouched: true };
    if (!result.publicUrl) return { ok: false, code: "no_link", message: "Square gave no payment link", paymentId: row.id, invoiceId: result.id, squareTouched: true };
    return { ok: true, paymentId: row.id, invoiceId: result.id, invoiceUrl: result.publicUrl, publishedNow: result.publishedNow, squareTouched: true };
  } catch (e) {
    // The record could not be read or written before Square was reached (or while resuming). Never an uncaught 500.
    return { ok: false, code: "record_failed", message: e instanceof Error ? e.message : "unknown error", paymentId, invoiceId, squareTouched: touched() };
  }
}
