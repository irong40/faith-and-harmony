// These functions were public (verify_jwt false) and could spend on paid APIs, write data or
// mail customers. Each test acts as a stranger, as a signed-in non-admin, or as the real caller,
// against the real handler. Run: DENO_NO_PACKAGE_JSON=1 deno test --no-lock --node-modules-dir=none --allow-env <this file>
// deno-lint-ignore-file no-explicit-any
import { releaseServe, served } from "./serve_capture.ts"; // first: it must see Deno.serve before any index.ts loads
import "../generate-leads/index.ts";
import "../generate-proposal/index.ts";
import "../document-generator/index.ts";
import "../send-project-status-email/index.ts";
import "../send-service-invoice-email/index.ts";
import "../governance-upload/index.ts";
import "../message-api/index.ts";
import { assert, assertEquals, assertFalse, assertMatch, assertStringIncludes } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { makeAuthorizer } from "./caller_auth.ts";
import type { Mail } from "./mail.ts";
import type { ServiceDeps } from "./service.ts";
import { handleGenerateLeads, LIMITS as LEAD_LIMITS } from "../generate-leads/handler.ts";
import { handleGenerateProposal } from "../generate-proposal/handler.ts";
import { handleDocumentGenerator, safeFilename } from "../document-generator/handler.ts";
import { handleProjectStatusEmail } from "../send-project-status-email/handler.ts";
import { handleServiceInvoiceEmail } from "../send-service-invoice-email/handler.ts";
import { handleGovernanceUpload, validPath } from "../governance-upload/handler.ts";
import { checkSubmit, handleMessageApi, LIMITS as MSG } from "../message-api/handler.ts";

const NOW = new Date("2026-12-29T15:00:00Z");
const ID = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const XSS = `<img src=x onerror="a()">`;
const ANON = "public-anon-key";

// One authorizer for every test: the same code as production, with a fake token backend.
// "admin" and "pilot" are real signed-in users; the anon key is a JWT but not a user.
const authorize = () =>
  makeAuthorizer({
    trustedKeys: ["service-key"],
    getUser: (jwt) => Promise.resolve({ data: { user: ["admin", "pilot"].includes(jwt) ? { id: jwt === "admin" ? ID : OTHER } : null } }),
    isAdmin: (id) => Promise.resolve({ data: id === ID }),
  });

const req = (url: string, init: { method?: string; body?: unknown; token?: string; headers?: Record<string, string> } = {}) =>
  new Request(url, {
    method: init.method ?? "POST",
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
    headers: { ...(init.token ? { Authorization: `Bearer ${init.token}` } : {}), ...init.headers },
  });
const post = (body: unknown, token?: string) => req("https://x.test/fn", { body, token });

/** Refused callers, with the status each must get. */
const REFUSED = [[undefined, 401], [ANON, 401], [" ", 401], ["pilot", 403]] as const;

type Row = Record<string, any>;
function fakeDb(tables: Record<string, Row[]> = {}, writes: Row[] = []) {
  const storage = { uploads: [] as Row[], signed: [] as string[] };
  return {
    writes,
    storage,
    db: {
      from(table: string) {
        const filters: [string, unknown][] = [];
        let lim = Infinity, inserted = false;
        const match = (r: Row, k: string, v: any) => (v && typeof v === "object" && "in" in v ? v.in.includes(r[k]) : r[k] === v);
        const hits = () => (tables[table] ?? []).filter((r) => filters.every(([k, v]) => match(r, k, v))).slice(0, lim);
        const q: any = {
          select: () => q,
          eq: (k: string, v: unknown) => (filters.push([k, v]), q),
          order: () => q,
          in: (k: string, vs: unknown[]) => (filters.push([k, { in: vs }]), q),
          not: () => q,
          is: () => q,
          or: () => q,
          limit: (n: number) => ((lim = n), q),
          insert: (row: Row) => ((inserted = true), writes.push({ table, op: "insert", ...(Array.isArray(row) ? { rows: row } : row) }), q),
          update: (row: Row) => (writes.push({ table, op: "update", ...row }), q),
          single: () => Promise.resolve(inserted ? { data: { id: "new-id" }, error: null } : { data: hits()[0] ?? null, error: hits()[0] ? null : { code: "PGRST116" } }),
          maybeSingle: () => Promise.resolve({ data: hits()[0] ?? null, error: null }),
          then: (ok: (v: unknown) => unknown) => Promise.resolve({ data: inserted ? [] : hits(), error: null }).then(ok),
        };
        return q;
      },
      storage: {
        from: (bucket: string) => ({
          upload: (path: string, _c: unknown, opts: Row) => (storage.uploads.push({ bucket, path, ...opts }), Promise.resolve({ error: null })),
          createSignedUrl: (path: string) => (storage.signed.push(path), Promise.resolve({ data: { signedUrl: `https://signed.test/${path}` }, error: null })),
        }),
      },
    },
  };
}

function mailDeps(tables: Record<string, Row[]> = {}, failMail = false) {
  const f = fakeDb(tables);
  const mails: Mail[] = [];
  const deps: ServiceDeps = {
    db: f.db,
    authorize: authorize(),
    sendMail: (m) => (failMail ? Promise.reject(new Error("refused")) : (mails.push(m), Promise.resolve("mail-id"))),
    now: () => NOW,
  };
  return { deps, mails, writes: f.writes };
}

// ---------------------------------------------------------------- generate-leads
function leadsDeps() {
  const f = fakeDb();
  const calls: string[] = [];
  const deps = {
    db: f.db,
    authorize: authorize(),
    fetcher: ((url: string) => {
      calls.push(new URL(url).hostname);
      return Promise.resolve(
        new Response(JSON.stringify(url.includes("serper") ? { places: [{ title: `Co ${calls.length}`, website: "https://co.example" }] } : { data: { emails: [] } })),
      );
    }) as unknown as typeof fetch,
    now: () => NOW,
    serperApiKey: "k1",
    hunterApiKey: "k2",
    anthropicApiKey: "k3",
  };
  return { deps, calls, writes: f.writes };
}
Deno.test("generate-leads: a stranger, the public key and a non-admin start no search and write nothing", async () => {
  for (const [token, status] of REFUSED) {
    const t = leadsDeps();
    assertEquals((await handleGenerateLeads(post({ config: { cities: ["A"], niches: ["b"] } }, token), t.deps)).status, status);
    assertEquals([t.calls.length, t.writes.length], [0, 0]);
  }
});
Deno.test("generate-leads: an admin and the service key still run the default search", async () => {
  for (const token of ["admin", "service-key"]) {
    const t = leadsDeps();
    const res = await handleGenerateLeads(post({ config: {}, jobType: "manual" }, token), t.deps);
    assertEquals(res.status, 200);
    assertEquals(t.calls.filter((h) => h.includes("serper")).length, 20); // 5 cities x 4 niches
    assert(t.writes.some((w) => w.table === "lead_gen_jobs" && w.op === "insert"));
  }
});
Deno.test("generate-leads: size caps stop an unbounded run before any paid call", async () => {
  const many = (n: number) => Array.from({ length: n }, (_, i) => `c${i}`);
  const bad = [
    { cities: many(LEAD_LIMITS.cities + 1), niches: ["a"] }, // 11 pairs: only the city cap stops it
    { cities: many(10), niches: many(4) }, // 40 pairs
    { resultsPerSearch: LEAD_LIMITS.results + 1 },
    { resultsPerSearch: 0 },
    { resultsPerSearch: "10" },
    { cities: "Norfolk" },
    { niches: [] },
    { cities: ["x".repeat(LEAD_LIMITS.text + 1)] },
    { cities: [1] },
  ];
  for (const config of bad) {
    const t = leadsDeps();
    assertEquals((await handleGenerateLeads(post({ config }, "admin"), t.deps)).status, 400, JSON.stringify(config).slice(0, 60));
    assertEquals([t.calls.length, t.writes.length], [0, 0]);
  }
  const t = leadsDeps();
  assertEquals((await handleGenerateLeads(post({ jobType: "x".repeat(50) }, "admin"), t.deps)).status, 400);
  assertEquals((await handleGenerateLeads(post({ config: { cities: ["Norfolk VA"], niches: ["roofer"], resultsPerSearch: 20 } }, "admin"), leadsDeps().deps)).status, 200);
});

// ---------------------------------------------------------------- generate-proposal
function proposalDeps() {
  const calls: Row[] = [];
  const deps = {
    authorize: authorize(),
    apiKey: "anthropic-key",
    fetcher: ((url: string, init: RequestInit) => {
      calls.push({ url, body: JSON.parse(String(init.body)) });
      return Promise.resolve(new Response(JSON.stringify({ content: [{ text: '{"title":"T"}' }] })));
    }) as unknown as typeof fetch,
  };
  return { deps, calls };
}
const proposalBody = { serviceRequest: { client_name: "A", project_description: "d", metadata: {} }, serviceName: "Web" };
Deno.test("generate-proposal: nobody but an admin or the service key reaches the Anthropic key", async () => {
  for (const [token, status] of REFUSED) {
    const t = proposalDeps();
    assertEquals((await handleGenerateProposal(post(proposalBody, token), t.deps)).status, status);
    assertEquals(t.calls.length, 0);
  }
  for (const token of ["admin", "service-key"]) {
    const t = proposalDeps();
    const res = await handleGenerateProposal(post(proposalBody, token), t.deps);
    assertEquals([res.status, (await res.json()).title], [200, "T"]);
    assertEquals(t.calls.length, 1);
  }
});
Deno.test("generate-proposal: caller text is cut to a fixed length and a missing request costs nothing", async () => {
  const t = proposalDeps();
  await handleGenerateProposal(
    post({ serviceRequest: { client_name: "n".repeat(9000), project_description: "d".repeat(90000), metadata: { k: "m".repeat(90000) } }, serviceName: "s".repeat(9000) }, "admin"),
    t.deps,
  );
  const prompt: string = t.calls[0].body.messages[0].content;
  assert(prompt.length < 9000, `prompt is ${prompt.length}`);
  for (const bad of [{}, { serviceRequest: "x" }, { serviceRequest: [] }]) {
    const u = proposalDeps();
    assertEquals((await handleGenerateProposal(post(bad, "admin"), u.deps)).status, 400);
    assertEquals(u.calls.length, 0);
  }
});

// ---------------------------------------------------------------- document-generator
const TEMPLATE = { id: "t1", code: "invoice", name: "Invoice", output_format: "csv", updated_at: "x", active: true };
function docDeps(extra: Record<string, Row[]> = {}) {
  const f = fakeDb({ document_templates: [TEMPLATE], ...extra });
  const deps: ServiceDeps = { db: f.db, authorize: authorize(), sendMail: () => Promise.reject(new Error("no mail here")), now: () => NOW };
  return { deps, ...f };
}
const doc = (q: string, init: Parameters<typeof req>[1] = {}) => req(`https://x.test/functions/v1/document-generator${q}`, init);
Deno.test("document-generator: every action refuses a stranger, the public key and a non-admin, and touches nothing", async () => {
  const calls: [string, Parameters<typeof req>[1]][] = [
    ["?action=templates", { method: "GET" }],
    ["?action=schema&template=invoice", { method: "GET" }],
    ["?action=generate", { body: { template_code: "invoice", data: { a: 1 } } }],
    ["?action=history", { method: "GET" }],
    ["", { body: { action: "generate-report", report_id: ID } }],
  ];
  for (const [token, status] of REFUSED) {
    for (const [q, init] of calls) {
      const t = docDeps({ generated_documents: [{ user_id: ID, file_name: "secret.pdf" }], job_reports: [{ id: ID, title: "t" }] });
      const res = await handleDocumentGenerator(doc(q, { ...init, token }), t.deps);
      assertEquals(res.status, status, q);
      assertFalse((await res.text()).includes("secret.pdf"));
      assertEquals([t.storage.uploads.length, t.writes.length], [0, 0], q);
    }
  }
});
Deno.test("document-generator: the admin pages' real requests still work", async () => {
  // useDocumentGenerator: query-string actions with the session JWT and the public key as `apikey`.
  const headers = { apikey: ANON };
  let t = docDeps();
  assertEquals((await handleDocumentGenerator(doc("?action=templates", { method: "GET", token: "admin", headers }), t.deps)).status, 200);
  assertEquals((await handleDocumentGenerator(doc("?action=schema&template=invoice", { method: "GET", token: "admin", headers }), t.deps)).status, 200);
  t = docDeps();
  const res = await handleDocumentGenerator(doc("?action=generate", { body: { template_code: "invoice", data: { a: "1" } }, token: "admin", headers }), t.deps);
  assertEquals(res.status, 200);
  assert((await res.json()).download_url.startsWith("https://signed.test/"));
  // useReportBuilder: supabase.functions.invoke sends the action in the body.
  t = docDeps({ job_reports: [{ id: ID, title: "Roof", status: "final", report_templates: { code: "roof" } }] });
  assertEquals((await handleDocumentGenerator(doc("", { body: { action: "generate-report", report_id: ID }, token: "admin" }), t.deps)).status, 200);
  assert(t.writes.some((w) => w.table === "generated_documents" && w.user_id === ID));
  t = docDeps({ job_reports: [{ id: ID, title: "Roof", status: "final" }] });
  assertEquals((await handleDocumentGenerator(doc("", { body: { action: "generate-report", report_id: ID }, token: "service-key" }), t.deps)).status, 200);
});
Deno.test("document-generator: a file name from the caller cannot choose where the file goes", async () => {
  for (const name of ["../../etc/passwd", "..\\..\\x", "a/b/c.csv", "x/../../y", "<script>.csv", "", "....", "/abs", "é\u0000z", "a".repeat(500)]) {
    const t = docDeps();
    const res = await handleDocumentGenerator(doc("?action=generate", { body: { template_code: "invoice", data: { a: 1 }, filename: name }, token: "admin" }), t.deps);
    assertEquals(res.status, 200, name);
    const up = t.storage.uploads[0];
    assertMatch(up.path, new RegExp(`^${ID}/[0-9TZ-]+/[A-Za-z0-9._-]{1,104}$`), `${name} -> ${up.path}`);
    assertFalse(up.path.includes(".."), up.path);
    assertEquals(up.upsert, false); // never overwrites another file
  }
  assertEquals(safeFilename("../a b/c.pdf", "x"), "a-b-c.pdf");
  assertEquals(safeFilename(null, "fallback"), "fallback");
  const t = docDeps();
  await handleDocumentGenerator(doc("?action=generate", { body: { template_code: "invoice", data: {} }, token: "service-key" }), t.deps);
  assertMatch(t.storage.uploads[0].path, /^service\/[0-9TZ-]+\/invoice-[0-9TZ-]+\.csv$/);
});
Deno.test("document-generator: history is the signed-in admin's own, never everyone's", async () => {
  const rows = [
    { id: "d1", user_id: ID, file_name: "mine.pdf" },
    { id: "d2", user_id: OTHER, file_name: "theirs.pdf" },
    { id: "d3", user_id: null, file_name: "anon.pdf" },
  ];
  const t = docDeps({ generated_documents: rows });
  const res = await handleDocumentGenerator(doc("?action=history&limit=20", { method: "GET", token: "admin" }), t.deps);
  assertEquals((await res.json()).documents.map((d: Row) => d.id), ["d1"]);
  // The service key has no "own": it gets an error, not the table.
  const s = await handleDocumentGenerator(doc("?action=history", { method: "GET", token: "service-key" }), docDeps({ generated_documents: rows }).deps);
  assertEquals(s.status, 400);
  assertFalse((await s.text()).includes("theirs"));
  // A huge or junk limit is clamped, not an error.
  for (const limit of ["99999", "abc", "-5", "0"]) {
    assertEquals((await handleDocumentGenerator(doc(`?action=history&limit=${limit}`, { method: "GET", token: "admin" }), docDeps({ generated_documents: rows }).deps)).status, 200);
  }
});

// ---------------------------------------------------------------- send-project-status-email
const project = { id: ID, title: XSS, project_number: `P-1${XSS}`, status: "in_progress", customer: { name: `Ann ${XSS}`, email: "client@example.com" }, service: { name: `Web ${XSS}` } };
const statusBody = { projectId: ID, newStatus: "review", customMessage: `Hello\n${XSS}` };
Deno.test("send-project-status-email: no key, the public key and a non-admin mail nobody and change no project", async () => {
  for (const [token, status] of REFUSED) {
    const t = mailDeps({ projects: [project] });
    assertEquals((await handleProjectStatusEmail(post(statusBody, token), t.deps)).status, status);
    assertEquals([t.mails.length, t.writes.length], [0, 0]);
  }
});
Deno.test("send-project-status-email: an admin and the service key still work; caller text is escaped", async () => {
  for (const token of ["admin", "service-key"]) {
    const t = mailDeps({ projects: [project] });
    assertEquals((await handleProjectStatusEmail(post(statusBody, token), t.deps)).status, 200);
    assertEquals(t.mails.map((m) => m.to), ["client@example.com"]);
    assertFalse(t.mails[0].html.includes("<img src=x"));
    assertStringIncludes(t.mails[0].html, "&lt;img src=x");
    assertStringIncludes(t.mails[0].html, "<br>");
    assert(t.writes.some((w) => w.table === "projects" && w.status === "review"));
  }
});
Deno.test("send-project-status-email: a refused mail leaves the status alone; bad input is turned away", async () => {
  let t = mailDeps({ projects: [project] }, true);
  assertEquals((await handleProjectStatusEmail(post(statusBody, "admin"), t.deps)).status, 500);
  assertEquals(t.writes.length, 0);
  for (const body of [
    { ...statusBody, projectId: "x" }, { ...statusBody, newStatus: "constructor" }, { ...statusBody, newStatus: "__proto__" },
    { ...statusBody, customMessage: "x".repeat(2001) }, { ...statusBody, customMessage: { a: 1 } }, {},
  ]) {
    t = mailDeps({ projects: [project] });
    assertEquals((await handleProjectStatusEmail(post(body, "admin"), t.deps)).status, 400, JSON.stringify(body).slice(0, 50));
    assertEquals([t.mails.length, t.writes.length], [0, 0]);
  }
});

// ---------------------------------------------------------------- send-service-invoice-email
const invoice = {
  id: ID, invoice_number: `INV-1${XSS}`, due_date: "2027-01-15", subtotal: 100, discount: 0, total: 100, view_token: "tok/../x?y",
  payment_terms: XSS, line_items: [{ description: XSS, amount: 100 }], customers: { name: XSS, email: "client@example.com" },
};
Deno.test("send-service-invoice-email: no key, the public key and a non-admin re-send nothing", async () => {
  for (const [token, status] of REFUSED) {
    const t = mailDeps({ invoices: [invoice] });
    assertEquals((await handleServiceInvoiceEmail(post({ invoiceId: ID }, token), t.deps)).status, status);
    assertEquals(t.mails.length, 0);
  }
});
Deno.test("send-service-invoice-email: an admin and the service key still work; text is escaped and the link is encoded", async () => {
  for (const token of ["admin", "service-key"]) {
    const t = mailDeps({ invoices: [invoice] });
    assertEquals((await handleServiceInvoiceEmail(post({ invoiceId: ID }, token), t.deps)).status, 200);
    assertFalse(t.mails[0].html.includes("<img src=x"));
    assertStringIncludes(t.mails[0].html, "/invoice/tok%2F..%2Fx%3Fy");
    assertEquals(t.mails[0].to, "client@example.com");
  }
  // No such invoice (the live database has no invoices table today): an error, not a crash.
  assertEquals((await handleServiceInvoiceEmail(post({ invoiceId: ID }, "admin"), mailDeps().deps)).status, 404);
  assertEquals((await handleServiceInvoiceEmail(post({ invoiceId: "nope" }, "admin"), mailDeps().deps)).status, 400);
});
Deno.test("send-service-invoice-email: the customer proposal page sent only the public key; that is now refused", async () => {
  // src/pages/CustomerProposal.tsx called this with the anon key. The branch removes that call.
  const t = mailDeps({ invoices: [invoice] });
  assertEquals((await handleServiceInvoiceEmail(post({ invoiceId: ID }, ANON), t.deps)).status, 401);
  assertEquals(t.mails.length, 0);
});

// ---------------------------------------------------------------- governance-upload
const SECRET = "test-secret-value";
function govDeps(opts: { secret?: string } = { secret: SECRET }) {
  const calls: { url: string; init: RequestInit }[] = [];
  return {
    calls,
    deps: {
      secret: opts.secret,
      supabaseUrl: "https://db.test",
      serviceKey: "service-key",
      fetcher: ((url: string, init: RequestInit) => (calls.push({ url, init }), Promise.resolve(new Response("{}", { status: 200 })))) as unknown as typeof fetch,
    },
  };
}
// What scripts/publish-finance-docs.mjs sends.
const govBody = { path: "financial_analyst/2026-01/01_January_2026_PL.pdf", contentBase64: btoa("%PDF-1.4 test"), title: "P&L", month: "2026-01", fiscal_year: 2026, quarter: "Q1" };
const govReq = (secret: string | undefined, body: unknown = govBody) =>
  req("https://x.test/fn", { body, headers: { ...(secret !== undefined ? { "x-gov-secret": secret } : {}), apikey: ANON, Authorization: `Bearer ${ANON}` } });
Deno.test("governance-upload: with no secret configured every request is refused, whatever it sends", async () => {
  for (const configured of [undefined, ""]) {
    for (const sent of [undefined, "", "undefined", SECRET]) {
      const g = govDeps({ secret: configured });
      assertEquals((await handleGovernanceUpload(govReq(sent), g.deps)).status, 503, `configured=${configured} sent=${sent}`);
      assertEquals(g.calls.length, 0);
    }
  }
});
Deno.test("governance-upload: the right secret uploads, a wrong or missing one does not, and the public key is not a secret", async () => {
  let g = govDeps();
  const ok = await handleGovernanceUpload(govReq(SECRET), g.deps);
  assertEquals(ok.status, 200);
  assertEquals(g.calls.map((c) => c.url), ["https://db.test/storage/v1/object/governance/financial_analyst/2026-01/01_January_2026_PL.pdf", "https://db.test/rest/v1/governance_log"]);
  assertEquals((g.calls[0].init.headers as Row)["Content-Type"], "application/pdf");
  for (const sent of [undefined, "wrong", SECRET + "x", SECRET.slice(1), ANON, "service-key"]) {
    g = govDeps();
    assertEquals((await handleGovernanceUpload(govReq(sent), g.deps)).status, 403, String(sent));
    assertEquals(g.calls.length, 0);
  }
});
Deno.test("governance-upload: a path cannot leave the governance folder, and only PDFs", async () => {
  for (const path of ["../x.pdf", "/abs.pdf", "a//b.pdf", "a/../../b.pdf", "a/./b.pdf", "a b.pdf", "a/b.txt", "a\\b.pdf", "x".repeat(201) + ".pdf", "", 5]) {
    const g = govDeps();
    const res = await handleGovernanceUpload(govReq(SECRET, { ...govBody, path }), g.deps);
    assertEquals(res.status, 400, String(path));
    assertEquals(g.calls.length, 0);
  }
  for (const path of ["financial_analyst/2026-06/06_Month_PL_AMENDED_2026-06.pdf", "financial_analyst/2025-12/ANNUAL_PL_STATEMENT_2025.pdf"]) assert(validPath(path), path);
  const g = govDeps();
  assertEquals((await handleGovernanceUpload(govReq(SECRET, { ...govBody, contentBase64: "!!not base64!!" }), g.deps)).status, 400);
  assertEquals((await handleGovernanceUpload(govReq(SECRET, { ...govBody, contentBase64: "A".repeat(25_000_000) }), g.deps)).status, 400);
  assertEquals(g.calls.length, 0);
});
// ---------------------------------------------------------------- message-api
/** A database whose rate-limit counter is shared, like the real one, and a recorder for everything else. */
function msgDb(tables: Record<string, Row[]> = {}, opts: { limiterBroken?: boolean; limiterOdd?: boolean; counters?: Map<string, number> } = {}) {
  const counters = opts.counters ?? new Map<string, number>();
  const f = fakeDb(tables);
  const db: any = {
    ...f.db,
    rpc: (name: string, a: Row) => {
      if (name !== "take_rate_limit") return Promise.resolve({ data: null, error: { message: "no such function" } });
      if (opts.limiterOdd) return Promise.resolve({ data: null, error: null });
      if (opts.limiterBroken) return Promise.resolve({ data: null, error: { message: "function does not exist" } });
      const key = `${a.p_bucket}|${a.p_key}`;
      const n = (counters.get(key) ?? 0) + 1;
      counters.set(key, n);
      return Promise.resolve({ data: n <= a.p_max, error: null });
    },
  };
  return { db, counters, writes: f.writes };
}
function msgDeps(m: ReturnType<typeof msgDb>, notified: Row[] = []) {
  return {
    db: m.db,
    getUser: (t: string) => Promise.resolve(t === "admin" || t === "cust" ? { id: "u1", email: "cust@example.com" } : null),
    fetcher: ((url: string, init: RequestInit) => (notified.push({ url, auth: (init.headers as Row).Authorization, body: JSON.parse(String(init.body)) }), Promise.resolve(new Response("{}")))) as unknown as typeof fetch,
    supabaseUrl: "https://db.test",
    serviceKey: "service-key",
  };
}
const submit = (body: unknown, ip = "203.0.113.5") => req("https://x.test/functions/v1/message-api/submit-message", { body, headers: { "cf-connecting-ip": ip } });
const goodMsg = { customer_email: "Cust@Example.com", customer_name: "Cust", subject: "Hi", content: "Hello there", app_code: "fh" };
const overall = (m: ReturnType<typeof msgDb>) => [...m.counters.entries()].find(([k]) => k.startsWith("submit-message:overall"))?.[1];

Deno.test("message-api submit-message: a normal message is stored, the company is told, and nothing personal is logged", async () => {
  const logs: string[] = [];
  let limited!: ReturnType<typeof msgDb>;
  const orig = { log: console.log, error: console.error, warn: console.warn };
  console.log = console.error = console.warn = (...a: unknown[]) => void logs.push(a.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" "));
  try {
    const m = msgDb({ apps: [{ id: "a1", code: "fh" }] }), notified: Row[] = [];
    limited = m;
    const res = await handleMessageApi(submit({ ...goodMsg, content: "my secret body 555-0100" }), msgDeps(m, notified));
    assertEquals(res.status, 200);
    assert(m.writes.some((w) => w.table === "conversations"));
    assert(m.writes.some((w) => w.table === "messages"));
    assertEquals(notified[0].auth, "Bearer service-key");
    assertEquals(notified[0].body.type, "new_user_message");
    // Failure paths log too: force a database failure whose message quotes the row, and read the log.
    const bad = msgDb();
    bad.db.from = () => {
      throw Object.assign(new Error("duplicate key value (cust@example.com)"), { code: "23505" });
    };
    assertEquals((await handleMessageApi(submit(goodMsg, "203.0.113.9"), msgDeps(bad))).status, 500);
  } finally {
    Object.assign(console, orig);
  }
  const all = logs.join("\n");
  assert(all.length > 0);
  // The limiter's keys are hashed: no email address and no IP address reaches the table.
  const keys = [...limited.counters.keys()].join("\n");
  assert(keys.length > 0);
  for (const personal of ["cust@example.com", "Cust@Example.com", "203.0.113.5", "203.0.113.9"]) assertFalse(keys.includes(personal), `the counter holds ${personal}`);
  for (const secret of ["cust@example.com", "Cust@Example.com", "my secret body", "555-0100", "Hello there"]) {
    assertFalse(all.includes(secret), `the log holds ${secret}`);
  }
});
Deno.test("message-api submit-message: one sender is limited, and another sender is not", async () => {
  const m = msgDb();
  for (let i = 0; i < MSG.perSender; i++) assertEquals((await handleMessageApi(submit(goodMsg, `198.51.100.${i}`), msgDeps(m))).status, 200);
  const over = await handleMessageApi(submit({ ...goodMsg, customer_email: "CUST@example.com" }, "198.51.100.77"), msgDeps(m));
  assertEquals(over.status, 429);
  assertEquals(over.headers.get("Retry-After"), String(MSG.windowSeconds));
  assertEquals((await handleMessageApi(submit({ ...goodMsg, customer_email: "other@example.com" }, "198.51.100.78"), msgDeps(m))).status, 200);
});
Deno.test("message-api submit-message: one network address is limited whatever email it claims", async () => {
  const m = msgDb();
  for (let i = 0; i < MSG.perAddress; i++) assertEquals((await handleMessageApi(submit({ ...goodMsg, customer_email: `u${i}@example.com` }, "192.0.2.1"), msgDeps(m))).status, 200);
  assertEquals((await handleMessageApi(submit({ ...goodMsg, customer_email: "u99@example.com" }, "192.0.2.1"), msgDeps(m))).status, 429);
  assertEquals((await handleMessageApi(submit({ ...goodMsg, customer_email: "u98@example.com" }, "192.0.2.2"), msgDeps(m))).status, 200);
});
Deno.test("message-api submit-message: everyone together is limited, and the count is shared across instances", async () => {
  const counters = new Map<string, number>();
  let allowed = 0, refused = 0;
  for (let i = 0; i < MSG.overall + 5; i++) {
    // A new database client and new deps every call, like a new function instance each time.
    const res = await handleMessageApi(submit({ ...goodMsg, customer_email: `n${i}@example.com` }, `10.${i >> 8}.${i & 255}.1`), msgDeps(msgDb({}, { counters })));
    res.status === 200 ? allowed++ : refused++;
  }
  assertEquals([allowed, refused], [MSG.overall, 5]);
});
Deno.test("message-api submit-message: a call refused early does not use up the overall count, and a broken counter refuses", async () => {
  const m = msgDb();
  for (let i = 0; i < MSG.perSender + 3; i++) await handleMessageApi(submit(goodMsg, "192.0.2.50"), msgDeps(m));
  assertEquals(overall(m), MSG.perSender); // only the calls that got past the sender check
  const broken = msgDb({}, { limiterBroken: true });
  assertEquals((await handleMessageApi(submit(goodMsg), msgDeps(broken))).status, 503);
  assertEquals(broken.writes.length, 0);
  const odd = msgDb({}, { limiterOdd: true }); // an answer that is not true or false is not a yes
  assertEquals((await handleMessageApi(submit(goodMsg), msgDeps(odd))).status, 503);
  assertEquals(odd.writes.length, 0);
});
Deno.test("message-api submit-message: a follow-up must come from the customer the conversation belongs to", async () => {
  const conv = [{ id: ID, customer_email: "Cust@example.com" }];
  let m = msgDb({ conversations: conv });
  assertEquals((await handleMessageApi(submit({ ...goodMsg, conversation_id: ID, customer_email: "attacker@example.com" }), msgDeps(m))).status, 404);
  assertEquals(m.writes.length, 0);
  m = msgDb({ conversations: conv });
  assertEquals((await handleMessageApi(submit({ ...goodMsg, conversation_id: OTHER }), msgDeps(m))).status, 404); // no such conversation: same answer
  m = msgDb({ conversations: conv });
  const notified: Row[] = [];
  assertEquals((await handleMessageApi(submit({ ...goodMsg, conversation_id: ID }), msgDeps(m, notified))).status, 200);
  assertFalse(m.writes.some((w) => w.table === "conversations")); // no new conversation
  assert(m.writes.some((w) => w.table === "messages" && w.conversation_id === ID));
  assertEquals(notified.length, 1);
  for (const bad of [{ conversation_id: "not-a-uuid" }, { conversation_id: ID, customer_email: undefined }]) {
    assertEquals((await handleMessageApi(submit({ ...goodMsg, ...bad }), msgDeps(msgDb({ conversations: conv })))).status, 400);
  }
});
Deno.test("message-api submit-message: input length caps and types", async () => {
  const cases: Row[] = [
    { content: "x".repeat(MSG.content + 1) }, { content: "" }, { content: 5 }, { customer_name: "n".repeat(MSG.name + 1) }, { customer_name: " " },
    { subject: "s".repeat(MSG.subject + 1) }, { subject: {} }, { customer_email: "a".repeat(MSG.email) + "@example.com" }, { customer_email: "no at sign" },
    { customer_email: 'a"b@example.com' }, { app_code: "x y" }, { app_code: "a".repeat(MSG.appCode + 1) },
  ];
  for (const c of cases) {
    const m = msgDb();
    assertEquals((await handleMessageApi(submit({ ...goodMsg, ...c }), msgDeps(m))).status, 400, JSON.stringify(c).slice(0, 60));
    assertEquals(m.writes.length, 0);
    assertEquals(m.counters.size, 0); // refused before any counter is touched
  }
  for (const body of [null, [], "x", 7]) assertFalse(checkSubmit(body).ok);
  assert(checkSubmit({ ...goodMsg, content: "x".repeat(MSG.content) }).ok);
  const bad = await handleMessageApi(new Request("https://x.test/functions/v1/message-api/submit-message", { method: "POST", body: "{not json" }), msgDeps(msgDb()));
  assertEquals(bad.status, 400);
});
Deno.test("message-api: get-messages and mark-read still need a real signed-in user and read only their own", async () => {
  const m = msgDb({ conversations: [{ id: ID, customer_email: "cust@example.com", messages: [] }, { id: OTHER, customer_email: "other@example.com", messages: [] }] });
  for (const action of ["get-messages", "mark-read"]) {
    for (const token of [undefined, ANON]) {
      const res = await handleMessageApi(req(`https://x.test/functions/v1/message-api/${action}`, { body: { message_ids: ["m1"] }, token }), msgDeps(m));
      assertEquals(res.status, 401, action);
    }
  }
  const ok = await handleMessageApi(req("https://x.test/functions/v1/message-api/get-messages", { body: {}, token: "cust" }), msgDeps(m));
  assertEquals((await ok.json()).conversations.map((c: Row) => c.id), [ID]);
  const mismatch = await handleMessageApi(req("https://x.test/functions/v1/message-api/get-messages", { body: { user_email: "other@example.com" }, token: "cust" }), msgDeps(m));
  assertEquals(mismatch.status, 403);
  assertEquals((await handleMessageApi(req("https://x.test/functions/v1/message-api/mark-read", { body: { message_ids: ["m1"] }, token: "cust" }), msgDeps(m))).status, 200);
  assertEquals((await handleMessageApi(req("https://x.test/functions/v1/message-api/mark-read", { body: { message_ids: [] }, token: "cust" }), msgDeps(m))).status, 400);
});

// ---------------------------------------------------------------- real wiring: the deployed index.ts files
// Each index.ts is loaded as the platform loads it, with Deno.serve captured and only the network
// faked (Supabase auth and rest, answering like the real thing). Nothing inside the code under test is replaced.
releaseServe();
const loadServed = (slug: string) => {
  const h = served.get(slug);
  if (!h) throw new Error(`${slug} did not register a handler`);
  return Promise.resolve(h);
};
async function withNetwork<T>(extraEnv: Record<string, string>, fn: (seen: string[]) => Promise<T>): Promise<T> {
  const env = { SUPABASE_URL: "http://db.test", SUPABASE_SERVICE_ROLE_KEY: "service-key", SUPABASE_ANON_KEY: ANON, ...extraEnv };
  const before = Object.keys(env).map((k) => [k, Deno.env.get(k)] as const), realFetch = globalThis.fetch, seen: string[] = [];
  for (const [k, v] of Object.entries(env)) Deno.env.set(k, v);
  globalThis.fetch = (async (input: Request | URL | string, init?: RequestInit) => {
    const r = new Request(input, init), u = new URL(r.url);
    seen.push(`${u.hostname}${u.pathname}`);
    if (u.hostname !== "db.test") throw new Error(`a paid or outside API was called: ${u.hostname}`);
    const jwt = r.headers.get("authorization")?.replace("Bearer ", "");
    if (u.pathname.includes("/auth/v1/user")) {
      return ["admin", "pilot"].includes(jwt!) ? Response.json({ id: jwt === "admin" ? ID : OTHER }) : Response.json({ msg: "invalid claim: missing sub claim" }, { status: 401 });
    }
    if (u.pathname.endsWith("/rpc/has_role")) {
      const a = await r.json();
      return Response.json(a._role === "admin" && a._user_id === ID);
    }
    if (u.pathname.endsWith("/rpc/take_rate_limit")) return Response.json(true);
    if (u.pathname.includes("/storage/")) return Response.json({ ok: true });
    return Response.json({ message: "stub" }, { status: 400 });
  }) as typeof fetch;
  try {
    return await fn(seen);
  } finally {
    globalThis.fetch = realFetch;
    for (const [k, v] of before) v === undefined ? Deno.env.delete(k) : Deno.env.set(k, v);
  }
}
const withAuth = (r: Request, token?: string) => {
  const headers = new Headers(r.headers);
  if (token) headers.set("Authorization", `Bearer ${token}`);
  headers.set("apikey", ANON);
  return new Request(r, { headers });
};
const WIRED: Array<[string, () => Request]> = [
  ["generate-leads", () => post({ config: { cities: ["Norfolk VA"], niches: ["roofer"] } })],
  ["generate-proposal", () => post(proposalBody)],
  ["document-generator", () => doc("?action=templates", { method: "GET" })],
  ["send-project-status-email", () => post(statusBody)],
  ["send-service-invoice-email", () => post({ invoiceId: ID })],
];
for (const [slug, make] of WIRED) {
  Deno.test(`real wiring ${slug}: the public key, no key and a non-admin are refused; an admin and the service key get past the gate`, async () => {
    const serve = await loadServed(slug);
    await withNetwork({}, async () => {
      for (const [token, status] of REFUSED) assertEquals((await serve(withAuth(make(), token))).status, status, String(token));
      for (const token of ["admin", "service-key"]) {
        const res = await serve(withAuth(make(), token));
        assert(res.status !== 401 && res.status !== 403, `${token} -> ${res.status}`); // past the gate; later failures come from the stubbed database
      }
    });
  });
}
Deno.test("real wiring governance-upload: refuses everything until GOVERNANCE_UPLOAD_SECRET is set, then takes only that value", async () => {
  const serve = await loadServed("governance-upload");
  await withNetwork({}, async (seen) => {
    assertEquals((await serve(govReq("anything"))).status, 503);
    assertEquals((await serve(govReq(undefined))).status, 503);
    assertEquals(seen.filter((s) => s.includes("storage")).length, 0);
  });
  await withNetwork({ GOVERNANCE_UPLOAD_SECRET: SECRET }, async (seen) => {
    assertEquals((await serve(govReq("anything"))).status, 403);
    assertEquals((await serve(govReq(SECRET))).status, 200);
    assert(seen.some((s) => s.includes("/storage/v1/object/governance/")));
  });
});
Deno.test("real wiring message-api: submit-message stays open to the public key, with the caps in force; get-messages still needs a user", async () => {
  const serve = await loadServed("message-api");
  await withNetwork({}, async () => {
    const mk = (action: string, body: unknown) =>
      new Request(`http://db.test/functions/v1/message-api/${action}`, { method: "POST", headers: { Authorization: `Bearer ${ANON}`, apikey: ANON }, body: JSON.stringify(body) });
    assertEquals((await serve(mk("submit-message", { ...goodMsg, content: "x".repeat(MSG.content + 1) }))).status, 400); // reached the handler's own checks: no gate in front of the public form
    assertEquals((await serve(mk("get-messages", {}))).status, 401);
  });
});
