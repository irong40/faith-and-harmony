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
import { inboxKey, isMailableAddress } from "./mail.ts";
import type { Mail } from "./mail.ts";
import { alertHeld, networkKey, releaseRateLimit, requestAddress } from "./rate_limit.ts";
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
function fakeDb(tables: Record<string, Row[]> = {}, writes: Row[] = [], failInsert?: { table: string; times: number; lost?: boolean }) {
  let failsLeft = failInsert?.times ?? 0;
  const seenIds = new Set<string>(); // notifications.id is a primary key: a second row with the same id is refused
  const storage = { uploads: [] as Row[], signed: [] as string[] };
  const selects: string[] = [];
  return {
    writes,
    storage,
    selects,
    db: {
      from(table: string) {
        const filters: [string, unknown][] = [];
        let lim = Infinity, inserted = false, updating: Row | null = null, written: Row | null = null;
        const match = (r: Row, k: string, v: any) => (v && typeof v === "object" && "in" in v ? v.in.includes(r[k]) : r[k] === v);
        const hits = () => (tables[table] ?? []).filter((r) => filters.every(([k, v]) => match(r, k, v))).slice(0, lim);
        const q: any = {
          select: (c?: string) => (selects.push(`${table}:${c ?? ""}`), q),
          eq: (k: string, v: unknown) => (filters.push([k, v]), q),
          gte: () => q,
          order: () => q,
          in: (k: string, vs: unknown[]) => (filters.push([k, { in: vs }]), q),
          not: () => q,
          is: () => q,
          or: () => q,
          limit: (n: number) => ((lim = n), q),
          insert: (row: Row) => ((inserted = true), writes.push((written = { table, op: "insert", ...(Array.isArray(row) ? { rows: row } : row) })), q),
          // The write keeps the filters chained after it, and applies them to the stored rows when awaited.
          update: (row: Row) => ((updating = row), writes.push({ table, op: "update", ...row, filters }), q),
          single: () => Promise.resolve(inserted ? { data: { id: "new-id" }, error: null } : { data: hits()[0] ?? null, error: hits()[0] ? null : { code: "PGRST116" } }),
          maybeSingle: () => Promise.resolve({ data: hits()[0] ?? null, error: null }),
          then: (ok: (v: unknown) => unknown) => {
            if (updating) for (const r of hits()) Object.assign(r, updating);
            if (inserted && written && table === "notifications" && typeof written.id === "string") {
              if (seenIds.has(written.id)) {
                written.failed = true; // the primary key refused it: the first row stands
                return Promise.resolve({ data: null, error: { code: "23505", message: "duplicate key value violates unique constraint" } }).then(ok);
              }
            }
            if (inserted && failInsert && failInsert.table === table && failsLeft > 0) {
              failsLeft--;
              if (failInsert.lost) {
                // The database saved the row, but the answer never came back.
                if (written && typeof written.id === "string") seenIds.add(written.id);
                return Promise.resolve({ data: null, error: { message: "fetch failed" } }).then(ok);
              }
              if (written) written.failed = true; // recorded, but the database refused it
              return Promise.resolve({ data: null, error: { code: "23514", message: "refused" } }).then(ok);
            }
            if (inserted && written && table === "notifications" && typeof written.id === "string") seenIds.add(written.id);
            return Promise.resolve({ data: inserted ? [] : hits(), error: null, count: hits().length }).then(ok);
          },
        };
        return q;
      },
      storage: {
        from: (bucket: string) => ({
          upload: (path: string, content: unknown, opts: Row) => (storage.uploads.push({ bucket, path, content, ...opts }), Promise.resolve({ error: null })),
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
  return { deps, mails, writes: f.writes, selects: f.selects };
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
Deno.test("governance-upload: the go-live probe gives three different answers, so a curl with an empty body shows which secret the function holds", async () => {
  // Adam's check in the record: POST {} with a secret. 403 = the secret is wrong, 400 = the secret is right (body refused, nothing written), 503 = no secret set.
  const probe = (secret: string | undefined, configured: string | undefined) => {
    const g = govDeps({ secret: configured });
    return handleGovernanceUpload(req("https://x.test/fn", { body: {}, headers: secret === undefined ? {} : { "x-gov-secret": secret } }), g.deps).then((r) => ({ status: r.status, calls: g.calls.length }));
  };
  assertEquals(await probe("old-value", SECRET), { status: 403, calls: 0 });
  assertEquals(await probe(SECRET, SECRET), { status: 400, calls: 0 });
  assertEquals(await probe(SECRET, undefined), { status: 503, calls: 0 });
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
function msgDb(
  tables: Record<string, Row[]> = {},
  opts: {
    limiterBroken?: boolean;
    limiterOdd?: boolean;
    limiterThrows?: boolean;
    brokenBucket?: string;
    counters?: Map<string, number>;
    failInsert?: { table: string; times: number; lost?: boolean };
    /** The hour the fake database says it is. Tests move it to cross an hour. */
    window?: { w: string };
    /** Only the old take_rate_limit exists: the new migration is not applied. */
    noWindowFunctions?: boolean;
  } = {},
) {
  const counters = opts.counters ?? new Map<string, number>();
  const rpcCalls: Row[] = [];
  const clock = opts.window ?? { w: "2026-12-29T15:00:00+00:00" };
  const f = fakeDb(tables, [], opts.failInsert);
  const db: any = {
    ...f.db,
    rpc: (name: string, a: Row) => {
      rpcCalls.push({ name, ...a });
      if (opts.limiterThrows) return Promise.reject(new Error("network down"));
      if (opts.brokenBucket && String(a.p_bucket).includes(opts.brokenBucket)) return Promise.resolve({ data: null, error: { message: "boom" } });
      if (name === "take_rate_limit_w" || name === "release_rate_limit_at") {
        if (opts.noWindowFunctions) return Promise.resolve({ data: null, error: { message: "function does not exist" } });
        if (name === "release_rate_limit_at") {
          const k = `${a.p_bucket}|${a.p_key}|${a.p_window_start}`;
          counters.set(k, Math.max((counters.get(k) ?? 0) - 1, 0));
          return Promise.resolve({ data: null, error: null });
        }
        const k = `${a.p_bucket}|${a.p_key}|${clock.w}`;
        const n = (counters.get(k) ?? 0) + 1;
        counters.set(k, n);
        return Promise.resolve({ data: { allowed: n <= a.p_max, window_start: clock.w }, error: null });
      }
      if (name === "release_rate_limit") {
        const k = `${a.p_bucket}|${a.p_key}`;
        counters.set(k, Math.max((counters.get(k) ?? 0) - 1, 0));
        return Promise.resolve({ data: null, error: null });
      }
      if (name !== "take_rate_limit") return Promise.resolve({ data: null, error: { message: "no such function" } });
      if (opts.limiterOdd) return Promise.resolve({ data: null, error: null });
      if (opts.limiterBroken) return Promise.resolve({ data: null, error: { message: "function does not exist" } });
      const key = `${a.p_bucket}|${a.p_key}`;
      const n = (counters.get(key) ?? 0) + 1;
      counters.set(key, n);
      return Promise.resolve({ data: n <= a.p_max, error: null });
    },
  };
  return { db, counters, writes: f.writes, rpcCalls, clock };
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
const heldAlerts = (m: ReturnType<typeof msgDb>) => m.writes.filter((w) => w.table === "notifications" && String(w.title).startsWith("Held ") && !w.failed);
const msgBells = (m: ReturnType<typeof msgDb>) => m.writes.filter((w) => w.table === "notifications" && w.type === "message");
Deno.test("message-api submit-message: a sixth message from one inbox is saved, its mail is held, and the team is told once", async () => {
  const m = msgDb(), notified: Row[] = [];
  for (let i = 0; i < MSG.perSender; i++) assertEquals((await handleMessageApi(submit(goodMsg, `198.51.100.${i}`), msgDeps(m, notified))).status, 200);
  assertEquals(notified.length, MSG.perSender);
  const over = await handleMessageApi(submit({ ...goodMsg, customer_email: "CUST@example.com" }, "198.51.100.77"), msgDeps(m, notified));
  assertEquals(over.status, 200); // saved: a stranger who types a customer's address cannot stop that customer's message
  assert(m.writes.filter((w) => w.table === "messages").length === MSG.perSender + 1);
  assertEquals(notified.length, MSG.perSender); // but no mail for it
  assertEquals(heldAlerts(m).length, 1);
  assertEquals(msgBells(m).length, MSG.perSender + 1); // held by the inbox cap: the per-message bell still rings
  // ... but silently: the live trigger mails every notification unless send_email is false, so a held message's bell must not mail.
  assertEquals(msgBells(m).filter((w) => w.send_email === false).length, 1);
  assertEquals(msgBells(m).filter((w) => w.send_email === undefined).length, MSG.perSender); // the ordinary bells are untouched
  // A second held message in the same hour does not raise a second alert.
  await handleMessageApi(submit({ ...goodMsg, customer_email: "cust@example.com" }, "198.51.100.78"), msgDeps(m, notified));
  assertEquals(heldAlerts(m).length, 1);
  assertEquals((await handleMessageApi(submit({ ...goodMsg, customer_email: "other@example.com" }, "198.51.100.79"), msgDeps(m, notified))).status, 200);
  assertEquals(notified.length, MSG.perSender + 1); // another inbox is not held
});
Deno.test("message-api submit-message: plus-tagged spellings are one inbox for the limit, and mail still goes to what was typed", async () => {
  const m = msgDb(), notified: Row[] = [];
  for (let i = 0; i < MSG.perSender + 2; i++) await handleMessageApi(submit({ ...goodMsg, customer_email: `victim+${i}@example.com` }, `198.51.100.${i}`), msgDeps(m, notified));
  assertEquals(notified.length, MSG.perSender); // the sixth and seventh spelling were held
  assertEquals(notified[0].body.sender_email, "victim+0@example.com"); // as typed
  assertEquals(m.writes.filter((w) => w.table === "conversations").map((w) => w.customer_email)[1], "victim+1@example.com");
  assertEquals(inboxKey("Victim+x@Example.COM"), "victim@example.com");
  assertEquals(inboxKey("+only@example.com"), "+only@example.com"); // nothing before the plus: keep it
  assertEquals(inboxKey("a@b.com"), "a@b.com");
});
Deno.test("message-api submit-message: one network address is refused over its cap, whatever email it claims; others are not", async () => {
  const m = msgDb();
  for (let i = 0; i < MSG.perAddress; i++) assertEquals((await handleMessageApi(submit({ ...goodMsg, customer_email: `u${i}@example.com` }, "192.0.2.1"), msgDeps(m))).status, 200);
  const before = m.writes.length;
  const over = await handleMessageApi(submit({ ...goodMsg, customer_email: "u99@example.com" }, "192.0.2.1"), msgDeps(m));
  assertEquals(over.status, 429);
  assertEquals(over.headers.get("Retry-After"), String(MSG.windowSeconds));
  assertEquals(m.writes.length, before); // nothing saved for the refused call
  assertEquals((await handleMessageApi(submit({ ...goodMsg, customer_email: "u98@example.com" }, "192.0.2.2"), msgDeps(m))).status, 200);
});
Deno.test("message-api submit-message: an IPv6 caller counts by its /64, so rotating the last 64 bits does not help", async () => {
  const m = msgDb();
  for (let i = 0; i < MSG.perAddress; i++) {
    assertEquals((await handleMessageApi(submit({ ...goodMsg, customer_email: `v${i}@example.com` }, `2001:db8:1:2:${i}::${i + 1}`), msgDeps(m))).status, 200);
  }
  assertEquals((await handleMessageApi(submit({ ...goodMsg, customer_email: "v99@example.com" }, "2001:db8:1:2:ffff:ffff:ffff:ffff"), msgDeps(m))).status, 429);
  assertEquals((await handleMessageApi(submit({ ...goodMsg, customer_email: "v98@example.com" }, "2001:db8:1:3::1"), msgDeps(m))).status, 200); // the next /64 is another network
});
Deno.test("networkKey and requestAddress: IPv6 by /64, IPv4-mapped as IPv4, the first forwarded address, the platform header first", () => {
  assertEquals(networkKey("2001:db8:1:2:3:4:5:6"), "2001:0db8:0001:0002/64");
  assertEquals(networkKey("2001:DB8:1:2::9"), "2001:0db8:0001:0002/64");
  assertEquals(networkKey("2001:db8::1"), "2001:0db8:0000:0000/64");
  assertEquals(networkKey("::1"), "0000:0000:0000:0000/64");
  assertEquals(networkKey("[2001:db8:1:2::7]:443"), "2001:0db8:0001:0002/64");
  assertEquals(networkKey("fe80::1%eth0"), "fe80:0000:0000:0000/64");
  assertEquals(networkKey("::ffff:203.0.113.5"), "203.0.113.5");
  assertEquals(networkKey("203.0.113.5:8080"), "203.0.113.5");
  assertEquals(networkKey("203.0.113.5"), "203.0.113.5");
  assertEquals(networkKey("1:2:3:4:5:6:7:8:9"), "1:2:3:4:5:6:7:8:9"); // not an address: kept as text, not crashed on
  assertEquals(networkKey("a".repeat(100)).length, 64);
  const hdr = (h: Record<string, string>) => requestAddress(new Request("https://x.test/", { headers: h }));
  assertEquals(hdr({ "x-forwarded-for": "198.51.100.1, 10.0.0.1, 10.0.0.2" }), "198.51.100.1");
  assertEquals(hdr({ "cf-connecting-ip": "203.0.113.9", "x-forwarded-for": "198.51.100.1" }), "203.0.113.9");
  assertEquals(hdr({}), null);
});
Deno.test("message-api submit-message: when everyone together hits the cap, messages are still saved and held, and the table does not grow", async () => {
  const counters = new Map<string, number>();
  const logs: string[] = [], orig = console.warn;
  console.warn = (...a: unknown[]) => void logs.push(a.join(" "));
  let m!: ReturnType<typeof msgDb>, notified: Row[] = [], saved = 0, refused = 0;
  try {
    m = msgDb({}, { counters });
    for (let i = 0; i < MSG.overall + 40; i++) {
      // Every call from a fresh network block and a fresh inbox, like a flood from many machines.
      const res = await handleMessageApi(submit({ ...goodMsg, customer_email: `n${i}@example.com` }, `10.${i >> 8}.${i & 255}.1`), msgDeps(m, notified));
      res.status === 200 ? saved++ : refused++;
    }
    // A real customer arrives in the middle of the flood.
    const real = await handleMessageApi(submit({ ...goodMsg, customer_email: "real@example.com" }, "198.18.0.1"), msgDeps(m, notified));
    assertEquals(real.status, 200);
  } finally {
    console.warn = orig;
  }
  assertEquals([saved, refused], [MSG.overall + 40, 0]);
  assertEquals(m.writes.filter((w) => w.table === "messages").length, MSG.overall + 41);
  assertEquals(notified.length, MSG.overall); // the mail stops at the cap
  assertEquals(heldAlerts(m).length, 1);
  assertStringIncludes(heldAlerts(m)[0].body, "The hourly mail cap was reached");
  assertStringIncludes(heldAlerts(m)[0].body, "may be real customers"); // the overall alert says it too
  assertStringIncludes(heldAlerts(m)[0].body, "https://faithandharmonyllc.com/admin/messages");
  assertEquals(msgBells(m).length, MSG.overall); // no per-message bell once held by the overall cap
  assert(logs.some((l) => l.includes("held (overall cap)")));
  assertFalse(logs.join("\n").includes("example.com")); // the log line names no person
  // Held calls added no per-inbox counter: address rows + the sender rows of the calls that were not held + a few fixed ones.
  const senderRows = [...counters.keys()].filter((k) => k.startsWith("submit-message:sender")).length;
  assertEquals(senderRows, MSG.overall);
});
Deno.test("message-api submit-message: 1000 calls from one blocked address leave a few counter rows, not 1000", async () => {
  const m = msgDb();
  let ok = 0;
  for (let i = 0; i < 1000; i++) ok += (await handleMessageApi(submit({ ...goodMsg, customer_email: `made-up-${i}@example.com` }, "192.0.2.77"), msgDeps(m))).status === 200 ? 1 : 0;
  assertEquals(ok, MSG.perAddress);
  assert(m.counters.size <= MSG.perAddress + 3, `${m.counters.size} counter rows`); // address + overall + one per accepted inbox
});
Deno.test("message-api submit-message: a refused call at the address does not use the overall or inbox counters", async () => {
  const m = msgDb();
  for (let i = 0; i < MSG.perAddress + 5; i++) await handleMessageApi(submit(goodMsg, "192.0.2.50"), msgDeps(m));
  assertEquals(overall(m), MSG.perAddress); // the five refused at the address did not count
  const broken = msgDb({}, { limiterBroken: true });
  assertEquals((await handleMessageApi(submit(goodMsg), msgDeps(broken))).status, 503);
  assertEquals(broken.writes.length, 0);
  const odd = msgDb({}, { limiterOdd: true }); // an answer that is not true or false is not a yes
  assertEquals((await handleMessageApi(submit(goodMsg), msgDeps(odd))).status, 503);
  assertEquals(odd.writes.length, 0);
  const thrown = msgDb({}, { limiterThrows: true }); // a counter call that throws is not a yes either
  assertEquals((await handleMessageApi(submit(goodMsg), msgDeps(thrown))).status, 503);
  assertEquals(thrown.writes.length, 0);
  // Each counter on its own: one that cannot be read refuses, whichever it is.
  for (const bucket of [":address", ":overall", ":sender"]) {
    const one = msgDb({}, { brokenBucket: bucket });
    assertEquals((await handleMessageApi(submit(goodMsg), msgDeps(one))).status, 503, bucket);
    assertEquals(one.writes.length, 0, bucket);
  }
});
Deno.test("message-api: the caps are the stated ones, and the held-alert points the team at the messages", async () => {
  assertEquals([MSG.perSender, MSG.perAddress, MSG.overall, MSG.windowSeconds], [5, 10, 60, 3600]);
  const m = msgDb();
  for (let i = 0; i < MSG.perSender + 1; i++) await handleMessageApi(submit(goodMsg, `198.51.100.${i}`), msgDeps(m));
  assertEquals(heldAlerts(m).map((w) => w.link), ["/admin/messages"]);
  // Giving a count back: a counter that cannot be changed is reported, not assumed done.
  const W = "2026-12-29T15:00:00+00:00";
  assertEquals(await releaseRateLimit({ rpc: () => Promise.resolve({ error: { message: "x" } }) }, "b", "k", W), false);
  assertEquals(await releaseRateLimit({ rpc: () => Promise.reject(new Error("down")) }, "b", "k", W), false);
  assertEquals(await releaseRateLimit({ rpc: () => Promise.resolve({ error: null }) }, "b", "k", W), true);
  // Without the window the count was taken in there is nothing to give back to: nowhere, not "the current hour".
  let called = false;
  assertEquals(await releaseRateLimit({ rpc: () => ((called = true), Promise.resolve({ error: null })) }, "b", "k", null), false);
  assertFalse(called);
});

// ---------------------------------------------------------------- the hourly held-requests alert (qcheck r1 findings 1, 2, 3, 5)
const FIXED_WORDS = "may be real customers";
Deno.test("held alert: it mails the team (send_email true), to the company inbox, as a system notice, with fixed text, a count and the list link", async () => {
  // The count is read from the saved messages (customer messages only, not the team's replies).
  const m = msgDb({ messages: [...Array(MSG.perSender + 3).fill({ sender_type: "user" }), { sender_type: "admin" }, { sender_type: "admin" }] }, {});
  for (let i = 0; i < MSG.perSender + 3; i++) {
    await handleMessageApi(submit({ ...goodMsg, customer_name: "Zed Zoe", content: "secret words 555-0100" }, `198.51.100.${i}`), msgDeps(m));
  }
  const [a, ...rest] = heldAlerts(m);
  assertEquals(rest.length, 0);
  assertEquals(a.send_email, true); // the bell alone is read days later; the alert must also mail
  assertEquals(a.user_email, "info@faithandharmonyllc.com");
  assertEquals(a.type, "system"); // notifications_type_check allows message|ticket-update|system|voice_order
  assertEquals(a.link, "/admin/messages");
  assertStringIncludes(a.body, FIXED_WORDS);
  assertStringIncludes(a.body, "https://faithandharmonyllc.com/admin/messages");
  assertStringIncludes(a.body, `${MSG.perSender + 3} messages were saved in the last hour`); // a count and nothing else that varies
  const one = msgDb({ messages: [{ sender_type: "user" }] });
  await alertHeld(one.db, "submit-message", "sender", "/admin/messages", { table: "messages", one: "message", many: "messages", where: ["sender_type", "user"] });
  assertStringIncludes(heldAlerts(one)[0].body, "1 message was saved in the last hour");
  for (const personal of ["cust@example.com", "Zed Zoe", "secret words", "555-0100", "198.51.100"]) {
    assertFalse(`${a.title} ${a.body}`.includes(personal), `the alert holds ${personal}`);
  }
});
Deno.test("held alert: one slot for each kind of hold, so the overall alert and the inbox alert do not hide each other", async () => {
  const m = msgDb();
  // Inbox cap first: one alert.
  for (let i = 0; i < MSG.perSender + 1; i++) await handleMessageApi(submit(goodMsg, `198.51.100.${i}`), msgDeps(m));
  assertEquals(heldAlerts(m).length, 1);
  assertStringIncludes(heldAlerts(m)[0].body, "One inbox went over its limit");
  // Then the overall cap in the same hour: its own alert is not suppressed by the first.
  for (let i = 0; i < MSG.overall + 2; i++) await handleMessageApi(submit({ ...goodMsg, customer_email: `n${i}@example.com` }, `10.${i >> 8}.${i & 255}.1`), msgDeps(m));
  const kinds = heldAlerts(m).map((w) => (String(w.body).includes("hourly mail cap") ? "overall" : "inbox"));
  assertEquals(kinds, ["inbox", "overall"]);
  // And the other way round: each kind once an hour, however many held requests follow.
  for (let i = 0; i < 5; i++) await handleMessageApi(submit({ ...goodMsg, customer_email: `late${i}@example.com` }, `10.9.${i}.1`), msgDeps(m));
  await handleMessageApi(submit(goodMsg, "198.51.100.200"), msgDeps(m));
  assertEquals(heldAlerts(m).length, 2);
});
const MSGS = { table: "messages", one: "message", many: "messages" } as const;
const HOUR_MS = 3_600_000;
const T0 = Date.UTC(2026, 11, 29, 15, 10);
Deno.test("held alert: the id is fixed by function, kind and hour, so the database allows one alert for each; a new hour allows a new one", async () => {
  const m = msgDb();
  await alertHeld(m.db, "submit-message", "sender", "/admin/messages", MSGS, T0);
  await alertHeld(m.db, "submit-message", "sender", "/admin/messages", MSGS, T0 + 20 * 60_000); // same hour: refused as a duplicate
  assertEquals(heldAlerts(m).length, 1);
  // Another function, and another kind, in the same hour each get their own.
  await alertHeld(m.db, "quote-request", "sender", "/admin/quote-requests", { table: "quote_requests", one: "quote request", many: "quote requests" }, T0);
  await alertHeld(m.db, "submit-message", "overall", "/admin/messages", MSGS, T0);
  assertEquals(heldAlerts(m).map((w) => w.link), ["/admin/messages", "/admin/quote-requests", "/admin/messages"]);
  // The next hour: a new alert.
  await alertHeld(m.db, "submit-message", "sender", "/admin/messages", MSGS, T0 + HOUR_MS);
  assertEquals(heldAlerts(m).length, 4);
  const ids = heldAlerts(m).map((w) => w.id);
  assertEquals(new Set(ids).size, 4);
  for (const id of ids) assertMatch(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/); // a uuid, as the column needs
  // The same inputs always give the same id (that is what makes a repeat a duplicate).
  const again = msgDb();
  await alertHeld(again.db, "submit-message", "sender", "/admin/messages", MSGS, T0 + 5 * 60_000);
  assertEquals(heldAlerts(again)[0].id, ids[0]);
  // No counter is used: the alert needs no migration.
  assertEquals(m.rpcCalls.length, 0);
});
Deno.test("held alert: while the first alert is failing to save, later held requests keep trying, and the hour still gets its alert (qcheck r2 finding 2)", async () => {
  const m = msgDb({}, { failInsert: { table: "notifications", times: 1 } });
  const quiet = console.error;
  console.error = () => {};
  try {
    await alertHeld(m.db, "submit-message", "overall", "/admin/messages", MSGS, T0); // fails
    assertEquals(heldAlerts(m).length, 0);
    // Five more held requests arrive in the same hour: the first of them saves the alert, the rest are duplicates.
    const logs: string[] = [];
    console.error = (...a: unknown[]) => void logs.push(a.join(" "));
    for (let i = 1; i <= 5; i++) await alertHeld(m.db, "submit-message", "overall", "/admin/messages", MSGS, T0 + i * 1000);
    assertEquals(heldAlerts(m).length, 1);
    assertEquals(logs.length, 0); // a duplicate is "already sent", not an error to log
    // Failing while others are concurrent: all six asked at once, the first insert fails.
    const c = msgDb({}, { failInsert: { table: "notifications", times: 1 } });
    await Promise.all([0, 1, 2, 3, 4, 5].map(() => alertHeld(c.db, "submit-message", "sender", "/admin/messages", MSGS, T0)));
    assertEquals(heldAlerts(c).length, 1);
  } finally {
    console.error = quiet;
  }
});
Deno.test("held alert: an alert that was saved but whose answer was lost is not sent again (qcheck r2 finding 3)", async () => {
  const m = msgDb({}, { failInsert: { table: "notifications", times: 1, lost: true } });
  const logs: string[] = [], quiet = console.error;
  console.error = (...a: unknown[]) => void logs.push(a.join(" "));
  try {
    await alertHeld(m.db, "submit-message", "overall", "/admin/messages", MSGS, T0); // saved, answer lost
    for (let i = 1; i <= 10; i++) await alertHeld(m.db, "submit-message", "overall", "/admin/messages", MSGS, T0 + i * 1000);
  } finally {
    console.error = quiet;
  }
  assertEquals(heldAlerts(m).length, 1); // 11 held requests, one alert
  assert(logs.some((l) => l.includes("held alert not saved"))); // the lost answer was logged
  // The same through the handler: 5 held requests while the answer to the first alert is lost.
  const h = msgDb({}, { failInsert: { table: "notifications", times: 99, lost: false } });
  void h;
  const j = msgDb({}, { failInsert: { table: "notifications", times: 1, lost: true } });
  console.error = () => {};
  try {
    for (let i = 0; i < MSG.perSender + 6; i++) await handleMessageApi(submit(goodMsg, `198.51.100.${i}`), msgDeps(j));
  } finally {
    console.error = quiet;
  }
  assertEquals(heldAlerts(j).length, 1);
});
Deno.test("held alert: it never throws and never blocks the save, whatever fails (count, insert)", async () => {
  const args = ["submit-message", "overall", "/admin/messages", MSGS, T0] as const;
  const quiet = console.error;
  console.error = () => {};
  try {
    // A broken counter does not matter: the alert uses none.
    for (const o of [{ limiterThrows: true }, { noWindowFunctions: true }]) {
      const broken = msgDb({}, o);
      await alertHeld(broken.db, ...args);
      assertEquals(heldAlerts(broken).length, 1, JSON.stringify(o));
    }
    const noFrom = msgDb();
    noFrom.db.from = () => {
      throw new Error("db down");
    };
    await alertHeld(noFrom.db, ...args); // the insert throws
    const noCount = msgDb();
    const from = noCount.db.from;
    noCount.db.from = (t: string) => {
      if (t === "messages") throw new Error("count failed");
      return from(t);
    };
    await alertHeld(noCount.db, ...args); // the count throws: the alert still goes, without a number
    assertEquals(heldAlerts(noCount).length, 1);
    assertStringIncludes(heldAlerts(noCount)[0].body, "Several messages were saved");
    // And through the handler: a held message is still saved and answered when the alert cannot be written.
    const m = msgDb({}, { failInsert: { table: "notifications", times: 99 } });
    for (let i = 0; i < MSG.perSender + 1; i++) assertEquals((await handleMessageApi(submit(goodMsg, `198.51.100.${i}`), msgDeps(m))).status, 200);
    assertEquals(m.writes.filter((w) => w.table === "messages").length, MSG.perSender + 1);
  } finally {
    console.error = quiet;
  }
});
Deno.test("message-api submit-message: while mail is held nothing mails for that message, and the team still sees the hourly alert and the message", async () => {
  const m = msgDb(), notified: Row[] = [];
  for (let i = 0; i < MSG.overall + 3; i++) await handleMessageApi(submit({ ...goodMsg, customer_email: `n${i}@example.com` }, `10.${i >> 8}.${i & 255}.1`), msgDeps(m, notified));
  const held = m.writes.filter((w) => w.table === "messages").slice(MSG.overall);
  assertEquals(held.length, 3); // saved: that is what the team still sees in the list
  assertEquals(notified.length, MSG.overall); // no send-message-notification mail for them
  assertEquals(msgBells(m).length, MSG.overall); // and no bell per held message (overall cap)
  assertEquals(heldAlerts(m).filter((a) => a.send_email === true).length, 1); // the one mailed alert
  // Every notification written for a held message is silent; the only one that mails is the alert.
  const mailing = m.writes.filter((w) => w.table === "notifications" && w.send_email !== false && !w.failed);
  assertEquals(mailing.length, MSG.overall + 1); // the ordinary bells before the cap, plus the alert
});
Deno.test("message-api submit-message: dotted Gmail spellings are one inbox, so they cannot dodge the inbox cap", async () => {
  const m = msgDb(), notified: Row[] = [];
  const spellings = ["vic.tim@gmail.com", "v.i.c.t.i.m@gmail.com", "victim@gmail.com", "Vict.im+x@GMAIL.com", "victim@googlemail.com", "vi.ctim@googlemail.com", "v.ictim@gmail.com"];
  for (const [i, s] of spellings.entries()) await handleMessageApi(submit({ ...goodMsg, customer_email: s }, `198.51.100.${i}`), msgDeps(m, notified));
  assertEquals(notified.length, MSG.perSender); // the sixth and seventh spelling were held
  assertEquals(heldAlerts(m).length, 1);
  assertEquals(msgBells(m).filter((w) => w.send_email === false).length, spellings.length - MSG.perSender);
});
Deno.test("inboxKey: Gmail dots and googlemail.com are folded; other providers keep their dots", () => {
  assertEquals(inboxKey("V.ic.tim+news@GMail.com"), "victim@gmail.com");
  assertEquals(inboxKey("victim@googlemail.com"), "victim@gmail.com");
  assertEquals(inboxKey("v.ictim@googlemail.com"), "victim@gmail.com");
  assertEquals(inboxKey("pat.obrien@example.com"), "pat.obrien@example.com"); // dots mean something at other providers
  assertEquals(inboxKey("pat.obrien@gmail.com.example.org"), "pat.obrien@gmail.com.example.org");
  assertEquals(inboxKey("pat.o@notgmail.com"), "pat.o@notgmail.com");
});
Deno.test("networkKey: an IPv4-mapped address written in hex counts as its IPv4, and different ones stay different", () => {
  assertEquals(networkKey("::ffff:cb00:7105"), "203.0.113.5");
  assertEquals(networkKey("::FFFF:CB00:7105"), "203.0.113.5");
  assertEquals(networkKey("0:0:0:0:0:ffff:cb00:7105"), "203.0.113.5");
  assertEquals(networkKey("::ffff:cb00:7105"), networkKey("203.0.113.5")); // the same machine, spelled two ways
  assertEquals(networkKey("::ffff:c633:6401"), "198.51.100.1");
  assertEquals(networkKey("[::ffff:7f00:1]:443"), "127.0.0.1");
  assertEquals(networkKey("::ffff:1:2"), "1.0.2.0".replace("1.0.2.0", "0.1.0.2")); // groups 0001 0002 -> 0.1.0.2
  // Not mapped: stays a /64 and does not collapse onto an IPv4.
  assertEquals(networkKey("::fffe:cb00:7105"), "0000:0000:0000:0000/64");
  assertEquals(networkKey("::1:ffff:cb00:7105"), "0000:0000:0000:0000/64"); // the fifth group is not zero: not a mapped address
  assertEquals(networkKey("0:0:0:1::ffff:cb00:7105"), "0000:0000:0000:0001/64");
  assertEquals(networkKey("2001:db8::ffff:cb00:7105"), "2001:0db8:0000:0000/64");
  assertEquals(networkKey("64:ff9b::cb00:7105"), "0064:ff9b:0000:0000/64");
  assertEquals(networkKey("::ffff:cb00:7105:1"), "0000:0000:0000:0000/64"); // 8 groups, ffff is the 5th: not a mapped address
  assertEquals(networkKey("::ffff:999.1.1.1"), "::ffff:999.1.1.1"); // an impossible dotted tail is kept as text
  assertEquals(networkKey("::ffff:203.0.113.5"), "203.0.113.5");
});
Deno.test("message-api submit-message: hex IPv4-mapped callers are limited as their IPv4, not all as one key", async () => {
  const m = msgDb();
  // Ten different machines, written in hex: they are ten addresses, not one.
  for (let i = 0; i < MSG.perAddress + 3; i++) {
    const res = await handleMessageApi(submit({ ...goodMsg, customer_email: `x${i}@example.com` }, `::ffff:cb00:71${(i + 16).toString(16)}`), msgDeps(m));
    assertEquals(res.status, 200, String(i));
  }
  // The same machine, spelled in hex and dotted, shares one allowance.
  const m2 = msgDb();
  for (let i = 0; i < MSG.perAddress; i++) await handleMessageApi(submit({ ...goodMsg, customer_email: `y${i}@example.com` }, i % 2 ? "::ffff:cb00:7105" : "203.0.113.5"), msgDeps(m2));
  assertEquals((await handleMessageApi(submit({ ...goodMsg, customer_email: "y99@example.com" }, "::ffff:cb00:7105"), msgDeps(m2))).status, 429);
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
export const GOOD_ADDRESSES = [
  "pat.o'brien@example.com", "a+b@example.org", "first.last@sub.example.co.uk", "o'neil+tag@example.com", "a&b@example.com", "x_y-z@ex-ample.com",
  "user/dept=ops@example.com", "{curly}@example.com", "~tilde!@example.com", "#hash$@example.com", "UPPER@EXAMPLE.COM", "josé@example.com", "用户@例子.广告", "a%b@example.com",
];
export const BAD_ADDRESSES = [
  "", "no at sign", "a@b", "a@@b.com", "a@b@c.com", "@example.com", "a@.com", "a@com.", "a@exa mple.com", " a@example.com", "a@example.com ", "a b@example.com",
  "a@example.com\r\nBcc: x@evil.test", "a@example.com\nBcc: x@evil.test", "a\r@example.com", "a@example.com\u2028", "a\u0085@example.com", "a\u2029@example.com", "a\0@example.com", "a\t@example.com",
  "<a@example.com>", "a@example.com,b@example.org", "a@example.com;b@example.org", "x <a@example.com>", '"a"@example.com', "a(b)@example.com", "a:b@example.com", "a\\b@example.com", "a[b]@example.com",
  "user@localhost", "a,b@example.com", "a;b@example.com", "a<b@example.com", "a>b@example.com", 'a"b@example.com', "a@b@c.com", "a@@example.com",
  "a@[127.0.0.1]", "..a@example.com", "a..b@example.com", "a.@example.com", "a@-example.com", "a@example-.com", "a@exa_mple.com", `${"a".repeat(65)}@example.com`, `a@${"b".repeat(64)}.com`, `${"a".repeat(250)}@example.com`,
  // a comma, semicolon or bracket inside a domain label would add a second recipient to a header
  "a@exa,mple.com", "a@example.co,m", "a@exam,ple.org", "a@example.com,org", "a@exa;mple.com", "a@exa<mple.com", "a@exa:mple.com",
];
Deno.test("one shared address check: apostrophes and every other mailbox character pass, anything that could end a header or add a recipient does not", () => {
  for (const a of GOOD_ADDRESSES) assert(isMailableAddress(a), a);
  for (const a of BAD_ADDRESSES) assertFalse(isMailableAddress(a), JSON.stringify(a));
  for (const v of [null, undefined, 5, {}, ["a@example.com"]]) assertFalse(isMailableAddress(v));
});
Deno.test("message-api submit-message: an address with an apostrophe is accepted; a header-injection address is not, and nothing is saved", async () => {
  const m = msgDb(), notified: Row[] = [];
  assertEquals((await handleMessageApi(submit({ ...goodMsg, customer_email: "pat.o'brien@example.com" }), msgDeps(m, notified))).status, 200);
  assertEquals(notified[0].body.sender_email, "pat.o'brien@example.com");
  for (const bad of ["a@example.com\r\nBcc: x@evil.test", "a@example.com,b@example.org", "<a@example.com>"]) {
    const n = msgDb();
    assertEquals((await handleMessageApi(submit({ ...goodMsg, customer_email: bad }), msgDeps(n))).status, 400);
    assertEquals([n.writes.length, n.counters.size], [0, 0]);
  }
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

Deno.test("message-api mark-read: only messages in the caller's own conversations change, another user's message ids are ignored", async () => {
  const messages = [
    { id: "m-mine", conversation_id: ID, read_at: null },
    { id: "m-theirs", conversation_id: OTHER, read_at: null },
  ];
  const m = msgDb({ conversations: [{ id: ID, customer_email: "cust@example.com" }, { id: OTHER, customer_email: "other@example.com" }], messages });
  const res = await handleMessageApi(req("https://x.test/functions/v1/message-api/mark-read", { body: { message_ids: ["m-mine", "m-theirs"] }, token: "cust" }), msgDeps(m));
  assertEquals(res.status, 200);
  assertEquals(messages.map((r) => [r.id, r.read_at !== null]), [["m-mine", true], ["m-theirs", false]]);
});
Deno.test("the caller gate fails closed: a login check that throws refuses the call and starts nothing", async () => {
  const throwing = () => Promise.reject(new Error("auth backend down"));
  const t = leadsDeps();
  assertEquals((await handleGenerateLeads(post({ config: {} }, "admin"), { ...t.deps, authorize: throwing })).status, 401);
  assertEquals([t.calls.length, t.writes.length], [0, 0]);
  const p = proposalDeps();
  assertEquals((await handleGenerateProposal(post(proposalBody, "admin"), { ...p.deps, authorize: throwing })).status, 401);
  assertEquals(p.calls.length, 0);
  const s = mailDeps({ projects: [project] });
  assertEquals((await handleProjectStatusEmail(post(statusBody, "admin"), { ...s.deps, authorize: throwing })).status, 401);
  assertEquals([s.mails.length, s.writes.length], [0, 0]);
});
Deno.test("the legal name is also right in the default PDF header and in the cold-email prompt, never with an ampersand", async () => {
  // document-generator: a PDF template with no header of its own gets the company name.
  const t = docDeps({ document_templates: [{ ...TEMPLATE, output_format: "pdf", template_config: {} }] });
  t.deps.db = t.db as any;
  assertEquals((await handleDocumentGenerator(doc("?action=generate", { body: { template_code: "invoice", data: { a: 1 } }, token: "admin" }), t.deps)).status, 200);
  const pdf = new TextDecoder().decode(t.storage.uploads[0].content);
  assertStringIncludes(pdf, "(Faith and Harmony LLC)");
  assertFalse(/Faith\s*(&|&amp;)\s*Harmony/.test(pdf));
  // generate-leads: the prompt that goes to the model for a lead with an email.
  const prompts: string[] = [];
  const l = leadsDeps();
  l.deps.fetcher = ((url: string, init?: RequestInit) => {
    if (url.includes("serper")) return Promise.resolve(new Response(JSON.stringify({ places: [{ title: "Co", website: "https://co.example" }] })));
    if (url.includes("hunter")) return Promise.resolve(new Response(JSON.stringify({ data: { emails: [{ value: "owner@co.example", confidence: 90 }] } })));
    if (url.includes("anthropic")) {
      prompts.push(JSON.parse(String(init?.body)).messages[0].content);
      return Promise.resolve(new Response(JSON.stringify({ content: [{ text: '{"subject":"s","body":"b"}' }] })));
    }
    return Promise.resolve(new Response("{}"));
  }) as unknown as typeof fetch;
  assertEquals((await handleGenerateLeads(post({ config: { cities: ["Norfolk VA"], niches: ["roofer"] } }, "admin"), l.deps)).status, 200);
  assertEquals(prompts.length, 1);
  assertStringIncludes(prompts[0], "Introduce Faith and Harmony's professional drone photography services");
  assertFalse(/Faith\s*(&|&amp;)\s*Harmony/.test(prompts[0]));
});
Deno.test("the legal name is written 'Faith and Harmony LLC' in every mail and prompt these functions build (Adam 2026-11-27), never with an ampersand", async () => {
  const s = mailDeps({ projects: [{ ...project, status: "in_progress" }] });
  await handleProjectStatusEmail(post({ projectId: ID, newStatus: "complete" }, "admin"), s.deps);
  const i = mailDeps({ invoices: [invoice] });
  await handleServiceInvoiceEmail(post({ invoiceId: ID }, "admin"), i.deps);
  const p = proposalDeps();
  await handleGenerateProposal(post(proposalBody, "admin"), p.deps);
  const text = [s.mails[0].html, s.mails[0].from, i.mails[0].html, i.mails[0].from, p.calls[0].body.messages[0].content].join("\n");
  assertFalse(/Faith\s*(&|&amp;)\s*Harmony/.test(text));
  assertStringIncludes(s.mails[0].from, "Faith and Harmony <projects@");
  assertStringIncludes(s.mails[0].html, "Thank you for choosing Faith and Harmony!");
  assertStringIncludes(s.mails[0].html, "Faith and Harmony LLC<br>");
  assertStringIncludes(i.mails[0].from, "Faith and Harmony <invoices@");
  assertStringIncludes(i.mails[0].html, "Faith and Harmony LLC");
  assertStringIncludes(p.calls[0].body.messages[0].content, "for Faith and Harmony LLC,");
  // The status mail loads the customer join that main had lost (live behaviour kept).
  assertEquals(s.mails[0].to, "client@example.com");
  assert(s.selects.some((q) => q.startsWith("projects:") && q.includes("customer:customers(name, email, company_name)")), s.selects.join(" | "));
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
