// One way to get a Square invoice made, used by create-deposit-invoice and create-balance-invoice.
//
// What Square documents (developer.squareup.com, read 2026-12-29; the pages are listed in the build record):
//  - CreateInvoice needs `order_id` (an OPEN order made with the Orders API), at least one payment request that
//    adds up to the order total, `delivery_method` and `accepted_payment_methods` with at least one method true.
//  - `primary_recipient.customer_id` is optional to create but required to publish, and the customer profile
//    needs an email address when the invoice is delivered by email.
//  - PublishInvoice needs the invoice to be DRAFT and the current `version`.
//  - `invoice_number` is unique within a location. Square publishes no lifetime for idempotency keys, so a key is
//    only a first line of defence: before making anything this module looks for the invoice it already made.
//  - SearchInvoices needs `location_ids` and `customer_ids`. There is no lookup by idempotency key.

export interface SquareConfig {
  base: string; // https://connect.squareup.com or the sandbox host
  token: string;
  locationId: string;
  version: string; // Square-Version header
  fetcher?: typeof fetch;
}

/** An error that is safe to log and to show to a team member: never carries the token or a request body. */
export class SquareError extends Error {
  constructor(message: string, readonly status?: number, readonly codes: string[] = []) {
    super(message);
    this.name = "SquareError";
  }
}

export interface InvoiceRequest {
  /** Stable per payment, e.g. `dep-<quote id>`. Makes the order, invoice and publish keys. */
  key: string;
  invoiceNumber: string;
  title: string;
  description: string;
  lineName: string;
  amountCents: number;
  /** YYYY-MM-DD */
  dueDate: string;
  deliveryMethod: "EMAIL" | "SHARE_MANUALLY";
  customer: { email: string; name?: string | null };
  /** The Square invoice id our own record already holds, if any. */
  knownInvoiceId?: string | null;
  /** Save the draft invoice id on our record. Must throw if it could not be saved. Called before publishing. */
  saveInvoiceId: (id: string) => Promise<void>;
}

export interface SquareInvoiceResult {
  id: string;
  status: string;
  publicUrl: string | null;
  /** false when the invoice was already published (by an earlier run) and nothing was sent now */
  publishedNow: boolean;
}

const WAITING_OR_LIVE = new Set(["UNPAID", "SCHEDULED", "PARTIALLY_PAID", "PAYMENT_PENDING", "PAID", "PARTIALLY_REFUNDED", "REFUNDED"]);
const DEAD = new Set(["CANCELED", "FAILED"]);

// deno-lint-ignore no-explicit-any
type Json = any;

export function makeSquare(cfg: SquareConfig) {
  const fetcher = cfg.fetcher ?? fetch;
  async function call(method: string, path: string, body?: unknown): Promise<Json> {
    const res = await fetcher(cfg.base + path, {
      method,
      headers: {
        "Authorization": "Bearer " + cfg.token,
        "Content-Type": "application/json",
        "Square-Version": cfg.version,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    let data: Json = null;
    try {
      data = await res.json();
    } catch (_e) {
      data = null;
    }
    if (!res.ok) {
      // Square's error list holds a category, a code and a detail. The detail can repeat request fields, so only
      // the codes are kept.
      const codes = Array.isArray(data?.errors) ? data.errors.map((e: Json) => String(e?.code ?? "UNKNOWN")) : [];
      throw new SquareError(`Square refused ${method} ${path.replace(/\/inv:[^/]+/, "/{invoice}")} (${res.status}${codes.length ? " " + codes.join(",") : ""})`, res.status, codes);
    }
    return data;
  }

  async function customerIdFor(req: InvoiceRequest): Promise<string> {
    const found = await call("POST", "/v2/customers/search", {
      query: { filter: { email_address: { exact: req.customer.email } } },
      limit: 1,
    });
    const existing = found?.customers?.[0]?.id;
    if (existing) return existing;
    const created = await call("POST", "/v2/customers", {
      idempotency_key: `cust-${req.key}`,
      email_address: req.customer.email,
      ...(req.customer.name ? { given_name: req.customer.name.slice(0, 100) } : {}),
    });
    if (!created?.customer?.id) throw new SquareError("Square made no customer id");
    return created.customer.id;
  }

  async function findInvoiceByNumber(customerId: string, invoiceNumber: string): Promise<Json | null> {
    let cursor: string | undefined;
    for (let page = 0; page < 5; page++) {
      const r = await call("POST", "/v2/invoices/search", {
        query: { filter: { location_ids: [cfg.locationId], customer_ids: [customerId] }, sort: { field: "INVOICE_SORT_DATE", order: "DESC" } },
        limit: 100,
        ...(cursor ? { cursor } : {}),
      });
      const hit = (r?.invoices ?? []).find((i: Json) => i?.invoice_number === invoiceNumber);
      if (hit) return hit;
      cursor = r?.cursor;
      if (!cursor) return null;
    }
    return null;
  }

  async function publish(req: InvoiceRequest, invoice: Json): Promise<SquareInvoiceResult> {
    const out = await call("POST", `/v2/invoices/${invoice.id}/publish`, {
      idempotency_key: `pub-${req.key}`,
      version: invoice.version,
    });
    const pub = out?.invoice;
    if (!pub?.id) throw new SquareError("Square returned no invoice after publishing");
    return { id: pub.id, status: String(pub.status ?? "UNPAID"), publicUrl: pub.public_url ?? null, publishedNow: true };
  }

  /** Act on an invoice that already exists: publish a draft, or report a published one. */
  async function adopt(req: InvoiceRequest, invoice: Json): Promise<SquareInvoiceResult> {
    const status = String(invoice.status ?? "");
    if (status === "DRAFT") return await publish(req, invoice);
    if (DEAD.has(status)) throw new SquareError(`Square invoice ${invoice.id} is ${status}; a person has to decide what to do`);
    if (WAITING_OR_LIVE.has(status)) return { id: invoice.id, status, publicUrl: invoice.public_url ?? null, publishedNow: false };
    throw new SquareError(`Square invoice ${invoice.id} has an unknown status`);
  }

  return {
    /**
     * Gets the one invoice for this payment into the published state, making as little as possible:
     * the invoice our record names, else an invoice with our number, else a new order and invoice.
     */
    async ensureInvoice(req: InvoiceRequest): Promise<SquareInvoiceResult> {
      if (!Number.isInteger(req.amountCents) || req.amountCents <= 0) throw new SquareError("invoice amount must be a positive number of cents");
      if (req.knownInvoiceId) {
        const got = await call("GET", `/v2/invoices/${req.knownInvoiceId}`);
        if (!got?.invoice?.id) throw new SquareError("Square returned no invoice for the saved id");
        return await adopt(req, got.invoice);
      }
      const customerId = await customerIdFor(req);
      const already = await findInvoiceByNumber(customerId, req.invoiceNumber);
      if (already) {
        await req.saveInvoiceId(already.id);
        return await adopt(req, already);
      }
      const order = await call("POST", "/v2/orders", {
        idempotency_key: `ord-${req.key}`,
        order: {
          location_id: cfg.locationId,
          customer_id: customerId,
          line_items: [{ name: req.lineName, quantity: "1", base_price_money: { amount: req.amountCents, currency: "USD" } }],
        },
      });
      const orderId = order?.order?.id;
      if (!orderId) throw new SquareError("Square made no order id");
      const created = await call("POST", "/v2/invoices", {
        idempotency_key: `inv-${req.key}`,
        invoice: {
          location_id: cfg.locationId,
          order_id: orderId,
          primary_recipient: { customer_id: customerId },
          payment_requests: [{ request_type: "BALANCE", due_date: req.dueDate, automatic_payment_source: "NONE", reminders: [] }],
          delivery_method: req.deliveryMethod,
          invoice_number: req.invoiceNumber,
          title: req.title,
          description: req.description,
          accepted_payment_methods: { card: true, square_gift_card: false, bank_account: false, buy_now_pay_later: false, cash_app_pay: false },
        },
      });
      const draft = created?.invoice;
      if (!draft?.id) throw new SquareError("Square made no invoice id");
      // Our record names the invoice before it is published, so nothing published is ever unrecorded.
      await req.saveInvoiceId(draft.id);
      return await publish(req, draft);
    },
  };
}

/** Whole cents from a dollar amount read from a numeric(10,2) column. */
export function dollarsToCents(dollars: unknown): number {
  const n = Number(dollars);
  return Number.isFinite(n) ? Math.round(n * 100) : NaN;
}

/** "25%" or "33.33%". Null when the total is not positive. */
export function percentLabel(deposit: unknown, total: unknown): string | null {
  const d = Number(deposit), t = Number(total);
  if (!Number.isFinite(d) || !Number.isFinite(t) || t <= 0) return null;
  return `${Number(((d / t) * 100).toFixed(2))}%`;
}

/** Customer-visible text from a free-text field: one line, no control characters, bounded. */
export function plainText(value: unknown, fallback: string, max = 80): string {
  // deno-lint-ignore no-control-regex
  const s = String(value ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
  return s || fallback;
}

/** YYYY-MM-DD, `days` from now in UTC. Uses Date.now so a test can pin the clock. */
export function dateInDays(days: number): string {
  return new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
}
