// Test support only (never imported by a deployed function): a stateful fake of the database REST API and of
// Square, so a test can run the real index.ts files end to end. Nothing here makes a network call; any host other
// than the fake database and the Square sandbox throws.
//
// The fake Square follows the rules on developer.squareup.com that matter here (see square_invoice.ts):
// an invoice needs an OPEN order, a payment method, a payment request, a unique invoice number; publishing needs a
// DRAFT invoice at its current version and a customer id; a repeated idempotency key returns the first answer
// (or an error if the request changed), and `rememberKeys = false` makes Square forget keys.
// The fake database returns only the columns a query asked for, enforces unique (quote_id, payment_type) when
// `uniqueIndex` is true, and stamps updated_at from Date.now on every write like the real trigger.
// deno-lint-ignore-file no-explicit-any
export const DB_HOST = "db.test";
export const SQUARE_HOST = "connect.squareupsandbox.com";

export interface Fault {
  /** true for the request to fail */
  match: (r: { method: string; host: string; path: string; body: any }) => boolean;
  times: number; // Infinity for always
  status?: number; // answer with this status (default 500)
  throws?: boolean; // the connection fails instead
  reply?: unknown; // answer with this JSON body (and `status`) instead of an error, e.g. [] for an update that matched no row
}

let seq = 0;
const uid = (p: string) => `${p}-${++seq}`;
const uuid = () => `00000000-0000-4000-8000-${String(++seq).padStart(12, "0")}`;
const tick = () => new Promise<void>((r) => setTimeout(r, 0));

export class World {
  payments: any[] = [];
  quotes: any[] = [];
  jobs: any[] = [];
  notifications: any[] = [];
  customers: any[] = [];
  orders: any[] = [];
  invoices: any[] = [];
  deletedInvoices: any[] = [];
  squareCalls: Array<{ method: string; path: string; body: any }> = [];
  invoiceEmailsSent = 0;
  balanceMails: any[] = [];
  uniqueIndex = true;
  rememberKeys = true;
  omitPublicUrl = false; // Square publishes but gives no link
  yieldEachRequest = false;
  faults: Fault[] = [];
  served = new Map<string, (req: Request) => Promise<Response> | Response>();
  private idem = new Map<string, { body: string; res: any }>();
  hosts = new Set<string>();

  addQuote(q: Partial<any> & { id: string }) {
    const row = { status: "accepted", total: 625, deposit_amount: 156.25, request_id: "req-" + q.id, acceptance_token: "tok-" + q.id + "-0123456789", quote_requests: { name: "Pat Smith", email: "customer@example.com", job_type: "Roof Inspection" }, ...q };
    this.quotes.push(row);
    return row;
  }

  fault(f: Fault) { this.faults.push(f); }
  private tripped(method: string, host: string, path: string, body: any): Fault | null {
    for (const f of this.faults) {
      if (f.times > 0 && f.match({ method, host, path, body })) { f.times--; return f; }
    }
    return null;
  }

  /** Install as globalThis.fetch; returns a restore function. */
  install(): () => void {
    const real = globalThis.fetch;
    globalThis.fetch = ((input: Request | URL | string, init?: RequestInit) => this.handle(new Request(input, init))) as typeof fetch;
    return () => { globalThis.fetch = real; };
  }

  async handle(r: Request): Promise<Response> {
    const u = new URL(r.url);
    this.hosts.add(u.hostname);
    if (u.hostname !== DB_HOST && u.hostname !== SQUARE_HOST) throw new Error(`an outside API was called: ${u.hostname}`);
    if (this.yieldEachRequest) await tick();
    const text = r.method === "GET" ? "" : await r.text();
    let body: any = null;
    try { body = text ? JSON.parse(text) : null; } catch { body = text; }
    const f = this.tripped(r.method, u.hostname, u.pathname, body);
    if (f?.throws) throw new TypeError("connection reset");
    if (f && f.reply !== undefined) return Response.json(f.reply as object, { status: f.status ?? 200 });
    if (f) return Response.json({ message: "injected fault", errors: [{ category: "API_ERROR", code: "INTERNAL_SERVER_ERROR", detail: "customer@example.com" }] }, { status: f.status ?? 500 });
    return u.hostname === SQUARE_HOST ? this.square(r, u, body) : await this.db(r, u, body);
  }

  // ---------------- Square ----------------
  private err(status: number, code: string, field?: string) {
    return Response.json({ errors: [{ category: "INVALID_REQUEST_ERROR", code, detail: "secret detail with customer@example.com", ...(field ? { field } : {}) }] }, { status });
  }
  private withIdem(key: string | undefined, body: any, make: () => Response | { res: any }): Response {
    if (key && this.rememberKeys) {
      const prior = this.idem.get(key);
      const sig = JSON.stringify(body);
      if (prior) return prior.body === sig ? Response.json(prior.res) : this.err(400, "IDEMPOTENCY_KEY_REUSED");
      const out = make();
      if (out instanceof Response) return out;
      this.idem.set(key, { body: sig, res: out.res });
      return Response.json(out.res);
    }
    const out = make();
    return out instanceof Response ? out : Response.json(out.res);
  }
  private square(r: Request, u: URL, body: any): Response {
    const path = u.pathname;
    this.squareCalls.push({ method: r.method, path, body });
    if (!(r.headers.get("authorization") ?? "").startsWith("Bearer ")) return this.err(401, "UNAUTHORIZED");
    if (path === "/v2/customers/search") {
      const e = body?.query?.filter?.email_address?.exact;
      return Response.json({ customers: this.customers.filter((c) => c.email_address === e).slice(0, body?.limit ?? 100) });
    }
    if (path === "/v2/customers" && r.method === "POST") {
      if (!body?.email_address) return this.err(400, "MISSING_REQUIRED_PARAMETER", "email_address");
      return this.withIdem(body.idempotency_key, body, () => { const c = { id: uid("CUST"), email_address: body.email_address, given_name: body.given_name }; this.customers.push(c); return { res: { customer: c } }; });
    }
    if (path === "/v2/orders" && r.method === "POST") {
      const o = body?.order;
      if (!o?.location_id || !o?.line_items?.length) return this.err(400, "MISSING_REQUIRED_PARAMETER", "order");
      return this.withIdem(body.idempotency_key, body, () => {
        const total = o.line_items.reduce((s: number, li: any) => s + li.base_price_money.amount * Number(li.quantity), 0);
        const order = { id: uid("ORD"), state: "OPEN", location_id: o.location_id, customer_id: o.customer_id, line_items: o.line_items, total_money: { amount: total, currency: "USD" }, invoiced: false };
        this.orders.push(order);
        return { res: { order } };
      });
    }
    if (path === "/v2/invoices" && r.method === "POST") {
      const inv = body?.invoice;
      if (!inv) return this.err(400, "MISSING_REQUIRED_PARAMETER", "invoice");
      return this.withIdem(body.idempotency_key, body, () => {
        if (!inv.order_id) return this.err(400, "MISSING_REQUIRED_PARAMETER", "invoice.order_id");
        const order = this.orders.find((o) => o.id === inv.order_id);
        if (!order || order.state !== "OPEN") return this.err(400, "NOT_FOUND", "invoice.order_id");
        if (order.invoiced) return this.err(400, "INVALID_VALUE", "invoice.order_id");
        if (inv.location_id !== order.location_id) return this.err(400, "INVALID_VALUE", "invoice.location_id");
        const methods = inv.accepted_payment_methods;
        if (!methods || !Object.values(methods).some((v) => v === true)) return this.err(400, "MISSING_REQUIRED_PARAMETER", "invoice.accepted_payment_methods");
        if (!inv.payment_requests?.length) return this.err(400, "MISSING_REQUIRED_PARAMETER", "invoice.payment_requests");
        if (!inv.delivery_method) return this.err(400, "MISSING_REQUIRED_PARAMETER", "invoice.delivery_method");
        if (inv.invoice_number && this.invoices.some((i) => i.invoice_number === inv.invoice_number && i.location_id === inv.location_id)) return this.err(400, "INVALID_VALUE", "invoice.invoice_number");
        order.invoiced = true;
        const made = { id: uid("inv:0"), version: 0, status: "DRAFT", location_id: inv.location_id, order_id: inv.order_id, primary_recipient: inv.primary_recipient, payment_requests: inv.payment_requests.map((p: any) => ({ ...p, computed_amount_money: order.total_money })), delivery_method: inv.delivery_method, invoice_number: inv.invoice_number, title: inv.title, description: inv.description, accepted_payment_methods: methods };
        this.invoices.push(made);
        return { res: { invoice: made } };
      });
    }
    if (path === "/v2/invoices/search") {
      const f = body?.query?.filter;
      if (!f?.location_ids?.length) return this.err(400, "MISSING_REQUIRED_PARAMETER", "query.filter.location_ids");
      if (f.location_ids.length > 1 || (f.customer_ids?.length ?? 0) > 1) return this.err(400, "INVALID_VALUE", "query.filter");
      const all = this.invoices.filter((i) => f.location_ids.includes(i.location_id) && (!f.customer_ids?.length || f.customer_ids.includes(i.primary_recipient?.customer_id)));
      const limit = body?.limit ?? 100, from = Number(body?.cursor ?? 0);
      const page = all.slice(from, from + limit);
      return Response.json({ invoices: page, ...(from + limit < all.length ? { cursor: String(from + limit) } : {}) });
    }
    const cm = /^\/v2\/customers\/([^/]+)$/.exec(path);
    if (cm && r.method === "GET") {
      const c = this.customers.find((x) => x.id === decodeURIComponent(cm[1]));
      return c ? Response.json({ customer: c }) : this.err(404, "NOT_FOUND");
    }
    const m = /^\/v2\/invoices\/([^/]+)(\/publish)?$/.exec(path);
    if (m) {
      const inv = this.invoices.find((i) => i.id === decodeURIComponent(m[1]));
      if (!inv) return this.err(404, "NOT_FOUND");
      if (r.method === "DELETE") {
        if (inv.status !== "DRAFT") return this.err(400, "INVALID_VALUE", "invoice.status");
        if (u.searchParams.get("version") !== String(inv.version)) return this.err(400, "VERSION_MISMATCH", "version");
        this.invoices.splice(this.invoices.indexOf(inv), 1);
        this.deletedInvoices.push(inv);
        const o = this.orders.find((x) => x.id === inv.order_id);
        if (o) o.state = "CANCELED";
        return Response.json({});
      }
      if (!m[2]) return Response.json({ invoice: inv });
      return this.withIdem(body?.idempotency_key, body, () => {
        if (inv.status !== "DRAFT") return this.err(400, "INVALID_VALUE", "invoice.status");
        if (body.version !== inv.version) return this.err(400, "VERSION_MISMATCH", "version");
        if (!inv.primary_recipient?.customer_id) return this.err(400, "MISSING_REQUIRED_PARAMETER", "invoice.primary_recipient.customer_id");
        const cust = this.customers.find((c) => c.id === inv.primary_recipient.customer_id);
        if (inv.delivery_method === "EMAIL" && !cust?.email_address) return this.err(400, "INVALID_VALUE", "email");
        inv.status = "UNPAID";
        inv.version += 1;
        if (!this.omitPublicUrl) inv.public_url = `https://squareupsandbox.com/pay-invoice/${inv.id.replace(/\W/g, "")}`;
        if (inv.delivery_method === "EMAIL") this.invoiceEmailsSent++;
        return { res: { invoice: inv } };
      });
    }
    return this.err(404, "NOT_FOUND");
  }

  // ---------------- database ----------------
  private tables(): Record<string, any[]> {
    return { payments: this.payments, quotes: this.quotes, drone_jobs: this.jobs, notifications: this.notifications };
  }
  private matches(row: any, u: URL): boolean {
    for (const [k, v] of u.searchParams) {
      if (["select", "order", "limit", "on_conflict", "columns"].includes(k)) continue;
      const [op, ...rest] = v.split(".");
      const arg = rest.join(".");
      const cur = row[k];
      if (op === "eq" && String(cur) !== arg) return false;
      if (op === "neq" && String(cur) === arg) return false;
      if (op === "is" && arg === "null" && cur !== null && cur !== undefined) return false;
      if (op === "in" && !arg.replace(/^\(|\)$/g, "").split(",").map((x) => x.replace(/^"|"$/g, "")).includes(String(cur))) return false;
    }
    return true;
  }
  private project(row: any, u: URL): any {
    const sel = u.searchParams.get("select");
    if (!sel || sel === "*") return { ...row };
    const out: any = {};
    const embedded = /(\w+)\s*\(([^)]*)\)/.exec(sel);
    const plain = sel.replace(/(\w+)\s*\([^)]*\)/g, "").split(",").map((c) => c.trim()).filter(Boolean);
    for (const c of plain) if (c in row) out[c] = row[c];
    if (embedded && row[embedded[1]]) {
      const cols = embedded[2].split(",").map((c) => c.trim());
      out[embedded[1]] = Object.fromEntries(cols.filter((c) => c in row[embedded[1]]).map((c) => [c, row[embedded[1]][c]]));
    }
    return out;
  }
  private stamp(row: any) { row.updated_at = new Date(Date.now()).toISOString(); }
  private wantObject(r: Request) { return (r.headers.get("accept") ?? "").includes("vnd.pgrst.object"); }
  private reply(rows: any[], r: Request, status = 200): Response {
    if (this.wantObject(r)) {
      if (rows.length !== 1) return Response.json({ code: "PGRST116", details: `The result contains ${rows.length} rows`, message: "JSON object requested, multiple (or no) rows returned" }, { status: 406 });
      return Response.json(rows[0], { status });
    }
    return Response.json(rows, { status });
  }
  private async db(r: Request, u: URL, body: any): Promise<Response> {
    const p = u.pathname;
    if (p.includes("/auth/v1/user")) {
      const jwt = r.headers.get("authorization")?.replace("Bearer ", "");
      return jwt === "admin-jwt" ? Response.json({ id: ADMIN }) : jwt === "pilot-jwt" ? Response.json({ id: PILOT }) : Response.json({ msg: "invalid claim" }, { status: 403 });
    }
    if (p.endsWith("/rpc/has_role")) return Response.json(body?._role === "admin" && body?._user_id === ADMIN);
    if (p.endsWith("/rpc/create_drone_job_from_quote")) {
      const ex = this.jobs.find((j) => j.quote_id === body.p_quote_id);
      if (ex) return Response.json(ex.id);
      const j = { id: uuid(), quote_id: body.p_quote_id, status: "intake" };
      this.jobs.push(j);
      return Response.json(j.id);
    }
    if (p.endsWith("/rest/v1/user_roles")) {
      return u.searchParams.get("user_id") === `eq.${ADMIN}`
        ? Response.json({ role: "admin" })
        : Response.json({ code: "PGRST116", details: "The result contains 0 rows", message: "JSON object requested, multiple (or no) rows returned" }, { status: 406 });
    }
    if (p.includes("/functions/v1/")) {
      const slug = p.split("/functions/v1/")[1];
      const h = this.served.get(slug);
      if (slug === "send-balance-due-email" && !h) { this.balanceMails.push({ auth: r.headers.get("authorization"), body }); return Response.json({ success: true }); }
      if (!h) return Response.json({ error: "no such function in the test" }, { status: 404 });
      return await h(new Request(r.url, { method: r.method, headers: r.headers, body: JSON.stringify(body), signal: r.signal }));
    }
    const table = /\/rest\/v1\/(\w+)/.exec(p)?.[1] ?? "";
    const rows = this.tables()[table];
    if (!rows) return Response.json({ message: "unknown table " + table }, { status: 404 });
    if (r.method === "GET") return this.reply(rows.filter((x) => this.matches(x, u)).map((x) => this.project(x, u)), r);
    if (r.method === "POST") {
      const items = Array.isArray(body) ? body : [body];
      const made: any[] = [];
      for (const it of items) {
        const row = { id: uuid(), status: "pending", created_at: new Date(Date.now()).toISOString(), square_invoice_id: null, square_invoice_url: null, job_id: null, delivery_date: null, invoice_mail_claimed_at: null, invoice_mailed_at: null, ...it };
        if (table === "payments") {
          if (!(Number(row.amount) > 0)) return Response.json({ code: "23514", message: "payments_amount_check" }, { status: 400 });
          if (this.uniqueIndex && this.payments.some((x) => x.quote_id === row.quote_id && x.payment_type === row.payment_type)) return Response.json({ code: "23505", message: "duplicate key value violates unique constraint" }, { status: 409 });
        }
        this.stamp(row);
        rows.push(row);
        made.push(row);
      }
      return (r.headers.get("prefer") ?? "").includes("return=representation") ? this.reply(made.map((x) => this.project(x, u)), r, 201) : new Response(null, { status: 201 });
    }
    if (r.method === "PATCH") {
      const hit = rows.filter((x) => this.matches(x, u));
      for (const row of hit) { Object.assign(row, body); this.stamp(row); }
      return (r.headers.get("prefer") ?? "").includes("return=representation") ? Response.json(hit.map((x) => this.project(x, u))) : new Response(null, { status: 204 });
    }
    if (r.method === "DELETE") { const hit = rows.filter((x) => this.matches(x, u)); for (const h of hit) rows.splice(rows.indexOf(h), 1); return new Response(null, { status: 204 }); }
    return Response.json({ message: "stub" }, { status: 400 });
  }
}

export const ADMIN = "11111111-1111-4111-8111-111111111111";
export const PILOT = "22222222-2222-4222-8222-222222222222";

/** Lets a test move the clock: Date.now and new Date() both follow `offsetMs`. */
export function pinClock(startMs = Date.parse("2026-12-30T15:00:00Z")) {
  const RealDate = Date, realNow = Date.now;
  let now = startMs;
  Date.now = () => now;
  // deno-lint-ignore no-global-assign
  (globalThis as any).Date = class extends RealDate { constructor(...a: any[]) { if (a.length === 0) super(now); else super(...(a as [any])); } static override now() { return now; } };
  return { advance: (ms: number) => { now += ms; }, restore: () => { (globalThis as any).Date = RealDate; Date.now = realNow; } };
}
