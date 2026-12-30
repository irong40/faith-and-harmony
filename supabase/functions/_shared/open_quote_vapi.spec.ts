// Branch 2: the quote mail relay, the Vapi tool handler and the marketplace offer parser.
// Each test acts as a stranger or as the real caller against the real handler.
// Run: DENO_NO_PACKAGE_JSON=1 deno test --no-lock --node-modules-dir=none --allow-env <this file>
// deno-lint-ignore-file no-explicit-any
import { releaseServe, served } from "./serve_capture.ts"; // first: it must see Deno.serve before any index.ts loads
import "../quote-confirmation-email/index.ts";
import "../quote-request/index.ts";
import "../vapi-tool-handler/index.ts";
import "../parse-marketplace-offer/index.ts";
import { assert, assertEquals, assertFalse, assertStringIncludes } from "https://deno.land/std@0.224.0/assert/mod.ts";
import type { Mail } from "./mail.ts";
import { handleQuoteConfirmation, LIMITS as CONF, confirmationHtml } from "../quote-confirmation-email/handler.ts";
import { handleQuoteRequest, LIMITS as QR } from "../quote-request/handler.ts";
import { handleVapiRequest, readToolCall } from "../vapi-tool-handler/handler.ts";
import { callerIsVapi, MAX_LOOKUPS_PER_REQUEST, MAX_TOOL_CALLS_PER_REQUEST } from "../vapi-tool-handler/guard.ts";
import { handleParseOffer } from "../parse-marketplace-offer/handler.ts";

releaseServe();

const NOW = new Date("2026-12-29T15:00:00Z");
const ID = "11111111-1111-4111-8111-111111111111";
const ID2 = "22222222-2222-4222-8222-222222222222";
const ANON = "public-anon-key";
const XSS = `<img src=x onerror="a()">`;
const VICTIM = "victim@example.com";
type Row = Record<string, any>;

const req = (url: string, init: { body?: unknown; headers?: Record<string, string>; method?: string } = {}) =>
  new Request(url, { method: init.method ?? "POST", body: init.body === undefined ? undefined : JSON.stringify(init.body), headers: init.headers });

/**
 * A database with a shared limiter (like the real one: take adds one, release gives one back, never
 * below zero) and simple tables. A select returns only the columns it asked for, so code that forgets
 * a column it needs fails here as it would on the real database.
 */
const seenIdsFor = new WeakMap<Map<string, number>, Set<string>>();
const HOUR1 = "2026-12-29T15:00:00+00:00";
const HOUR2 = "2026-12-29T16:00:00+00:00";
function fakeDb(
  tables: Record<string, Row[]> = {},
  opts: {
    counters?: Map<string, number>;
    limiterBroken?: boolean;
    limiterThrows?: boolean;
    releaseBroken?: boolean;
    insertFails?: boolean;
    brokenBucket?: string;
    /** A counter that cannot be read, named exactly (brokenBucket matches part of a name). */
    brokenExact?: string;
    /** Every insert into notifications is refused by the database. */
    notifFails?: boolean;
    /** The hour the fake database says it is, as a window start. The first hour uses plain keys. */
    clock?: { w: string };
  } = {},
) {
  const counters = opts.counters ?? new Map<string, number>();
  // notifications.id is a primary key: databases that share counters (one real database) share the ids seen.
  if (!seenIdsFor.has(counters)) seenIdsFor.set(counters, new Set());
  const seenIds = seenIdsFor.get(counters)!;
  const clock = opts.clock ?? { w: HOUR1 };
  const wkey = (b: unknown, k: unknown, w: string) => (w === HOUR1 ? `${b}|${k}` : `${b}|${k}|${w}`);
  const writes: Row[] = [];
  const rpcLog: string[] = [];
  return {
    counters,
    writes,
    rpcLog,
    clock,
    db: {
      rpc: (name: string, a: Row) => {
        rpcLog.push(name);
        if (opts.limiterThrows) return Promise.reject(new Error("network down"));
        const key = `${a.p_bucket}|${a.p_key}`;
        if (opts.brokenExact && a.p_bucket === opts.brokenExact) return Promise.resolve({ data: null, error: { message: "boom" } });
        if (name === "release_rate_limit_at") {
          if (opts.releaseBroken) return Promise.resolve({ data: null, error: { message: "no function" } });
          const k = wkey(a.p_bucket, a.p_key, a.p_window_start);
          counters.set(k, Math.max((counters.get(k) ?? 0) - 1, 0));
          return Promise.resolve({ data: null, error: null });
        }
        if (name === "take_rate_limit_w") {
          if (opts.limiterBroken) return Promise.resolve({ data: null, error: { message: "no function" } });
          if (opts.brokenBucket && String(a.p_bucket).includes(opts.brokenBucket)) return Promise.resolve({ data: null, error: { message: "boom" } });
          const k = wkey(a.p_bucket, a.p_key, clock.w);
          const n = (counters.get(k) ?? 0) + 1;
          counters.set(k, n);
          return Promise.resolve({ data: { allowed: n <= a.p_max, window_start: clock.w }, error: null });
        }
        if (name === "release_rate_limit") {
          if (opts.releaseBroken) return Promise.resolve({ data: null, error: { message: "no function" } });
          counters.set(key, Math.max((counters.get(key) ?? 0) - 1, 0));
          return Promise.resolve({ data: null, error: null });
        }
        if (name !== "take_rate_limit" || opts.limiterBroken) return Promise.resolve({ data: null, error: { message: "no function" } });
        if (opts.brokenBucket && String(a.p_bucket).includes(opts.brokenBucket)) return Promise.resolve({ data: null, error: { message: "boom" } });
        const n = (counters.get(key) ?? 0) + 1;
        counters.set(key, n);
        return Promise.resolve({ data: n <= a.p_max, error: null });
      },
      from(table: string) {
        const filters: [string, unknown][] = [];
        let inserted = false, cols: string[] | null = null, written: Row | null = null;
        const project = (r: Row | undefined) => (r && cols ? Object.fromEntries(cols.map((c) => [c, r[c]])) : r);
        const hits = () => (tables[table] ?? []).filter((r) => filters.every(([k, v]) => r[k] === v));
        const q: any = {
          select: (c?: string) => ((cols = c && c.trim() !== "*" ? c.split(",").map((x) => x.trim()) : null), q),
          eq: (k: string, v: unknown) => (filters.push([k, v]), q),
          gte: () => q,
          insert: (row: Row) => ((inserted = true), writes.push((written = { table, ...row })), q),
          single: () =>
            Promise.resolve(
              inserted
                ? opts.insertFails && table === "quote_requests"
                  ? { data: null, error: { code: "23505" } }
                  : { data: { id: ID, ...(table === "zeitview_jobs" ? { source: "zeitview" } : {}) }, error: null }
                : { data: project(hits()[0]) ?? null, error: null },
            ),
          maybeSingle: () => Promise.resolve({ data: project(hits()[0]) ?? null, error: null }),
          then: (ok: (v: unknown) => unknown) => {
            if (inserted && table === "notifications" && written && typeof written.id === "string") {
              if (seenIds.has(written.id)) {
                written.failed = true; // the primary key refused it: the first row stands
                return Promise.resolve({ data: null, error: { code: "23505", message: "duplicate key value" } }).then(ok);
              }
              if (!opts.notifFails) seenIds.add(written.id);
            }
            if (inserted && opts.notifFails && table === "notifications") {
              if (written) written.failed = true; // recorded, but the database refused it
              return Promise.resolve({ data: null, error: { code: "23514", message: "refused" } }).then(ok);
            }
            return Promise.resolve({ data: null, error: null, count: hits().length }).then(ok);
          },
        };
        return q;
      },
    },
  };
}

// ============================================================== quote-confirmation-email
const recent = (s = 60) => new Date(NOW.getTime() - s * 1000).toISOString();
const row = (over: Row = {}) => ({ id: ID, email: "customer@example.com", created_at: recent(), ...over });
function confDeps(tables: Record<string, Row[]>, opts: Parameters<typeof fakeDb>[1] = {}, failMail = false) {
  const f = fakeDb(tables, opts);
  const mails: Mail[] = [];
  return {
    f,
    mails,
    deps: {
      db: f.db,
      now: () => NOW,
      sendMail: (m: Mail) => (failMail ? Promise.reject(new Error("Resend refused the mail (422 validation_error: secret detail)")) : (mails.push(m), Promise.resolve("mail-id"))),
    },
  };
}
// The two real callers' request bodies.
const sentinelBody = { request_id: ID, name: "Pat", email: "customer@example.com", job_type: "roof", description: "Roof leak", brand_slug: "sai" };
const sentinelHeaders = { Authorization: `Bearer ${ANON}`, "Content-Type": "application/json" }; // submit-quote.ts:130
const quoteRequestHeaders = { Authorization: "Bearer service-key", "Content-Type": "application/json" };
const conf = (body: unknown, headers: Record<string, string> = sentinelHeaders) => req("https://x.test/fn", { body, headers });

Deno.test("quote-confirmation-email: the Sentinel site's call (public key, row it just saved) still sends the confirmation", async () => {
  const t = confDeps({ quote_requests: [row()] });
  const res = await handleQuoteConfirmation(conf(sentinelBody), t.deps);
  assertEquals(res.status, 200);
  assertEquals(t.mails.map((m) => m.to), ["customer@example.com"]);
  assertEquals(t.mails[0].from, "Sentinel Aerial Inspections <quotes@sentinelaerialinspections.com>");
  assertEquals(t.mails[0].replyTo, "inquiries@sentinelaerialinspections.com");
  // A row Sentinel flagged as spam but did not honeypot-skip still gets its confirmation: status is not checked.
  const flagged = confDeps({ quote_requests: [row({ status: "suspected_spam" })] });
  assertEquals((await handleQuoteConfirmation(conf(sentinelBody), flagged.deps)).status, 200);
  assertEquals(flagged.mails.length, 1);
});
Deno.test("quote-confirmation-email: quote-request's call (service key) works the same", async () => {
  const t = confDeps({ quote_requests: [row()] });
  assertEquals((await handleQuoteConfirmation(conf({ request_id: ID }, quoteRequestHeaders), t.deps)).status, 200);
  assertEquals(t.mails.length, 1);
});
Deno.test("quote-confirmation-email: the old relay is closed: the address and the text come from the saved row, not the request", async () => {
  const t = confDeps({ quote_requests: [row()] });
  await handleQuoteConfirmation(conf({ request_id: ID, name: XSS, email: VICTIM, job_type: XSS, description: `${XSS} PAY NOW at evil.example` }), t.deps);
  assertEquals(t.mails.map((m) => m.to), ["customer@example.com"]); // never the victim
  const sent = t.mails[0].html + t.mails[0].subject;
  assertFalse(/PAY NOW|evil\.example|<img src=x|victim@/.test(sent));
  // The mail has no variable text except the reference (8 characters of the row id).
  assertEquals(t.mails[0].html, confirmationHtml(ID));
  assertEquals(confirmationHtml(ID).replace(/Reference: [0-9A-F]{8}/, ""), confirmationHtml(ID2).replace(/Reference: [0-9A-F]{8}/, ""));
});
Deno.test("quote-confirmation-email: no row, an old row, a row without an address or a bad id sends nothing", async () => {
  for (const [tables, body, status] of [
    [{ quote_requests: [] }, { request_id: ID }, 404],
    [{ quote_requests: [row({ created_at: recent(16 * 60) })] }, { request_id: ID }, 404],
    [{ quote_requests: [row({ email: null })] }, { request_id: ID }, 404],
    [{ quote_requests: [row({ email: "not an address" })] }, { request_id: ID }, 404],
    [{ quote_requests: [row()] }, { request_id: "x" }, 400],
    [{ quote_requests: [row()] }, {}, 400],
    [{ quote_requests: [row()] }, { request_id: ID2 }, 404],
  ] as const) {
    const t = confDeps(tables as any);
    assertEquals((await handleQuoteConfirmation(conf(body), t.deps)).status, status, JSON.stringify(body));
    assertEquals(t.mails.length, 0);
  }
});
Deno.test("quote-confirmation-email: one confirmation per row", async () => {
  const t = confDeps({ quote_requests: [row()] });
  const first = await handleQuoteConfirmation(conf(sentinelBody), t.deps);
  const second = await handleQuoteConfirmation(conf(sentinelBody), t.deps);
  assertEquals([first.status, (await first.json()).sent, second.status, (await second.json()).sent], [200, true, 200, false]);
  assertEquals(t.mails.length, 1);
});
Deno.test("quote-confirmation-email: one address gets at most 2 a day, even from different rows an attacker saved", async () => {
  const rows = [1, 2, 3, 4].map((i) => row({ id: `0000000${i}-0000-4000-8000-000000000000`, email: i % 2 ? "Victim@Example.com" : "victim@example.com" }));
  const counters = new Map<string, number>();
  const got: number[] = [];
  const mails: Mail[] = [];
  for (const r of rows) {
    const t = confDeps({ quote_requests: [r] }, { counters }); // a new instance each time
    got.push((await handleQuoteConfirmation(conf({ request_id: r.id }), t.deps)).status);
    mails.push(...t.mails);
  }
  assertEquals(got, [200, 200, 429, 429]);
  assertEquals(mails.length, CONF.perRecipient);
});
Deno.test("quote-confirmation-email: everyone together is limited, and the count holds across instances", async () => {
  const counters = new Map<string, number>();
  let sent = 0, refused = 0;
  for (let i = 0; i < CONF.overall + 4; i++) {
    const id = `${String(i).padStart(8, "0")}-0000-4000-8000-000000000000`;
    const t = confDeps({ quote_requests: [row({ id, email: `u${i}@example.com` })] }, { counters });
    (await handleQuoteConfirmation(conf({ request_id: id }), t.deps)).status === 200 ? sent++ : refused++;
  }
  assertEquals([sent, refused], [CONF.overall, 4]);
});
Deno.test("quote-confirmation-email: a broken counter refuses, and a refused mail does not leak Resend's detail", async () => {
  const broken = confDeps({ quote_requests: [row()] }, { limiterBroken: true });
  assertEquals((await handleQuoteConfirmation(conf(sentinelBody), broken.deps)).status, 503);
  assertEquals(broken.mails.length, 0);
  const refused = confDeps({ quote_requests: [row()] }, {}, true);
  const res = await handleQuoteConfirmation(conf(sentinelBody), refused.deps);
  assertEquals(res.status, 502);
  assertFalse((await res.text()).includes("validation_error"));
});

const heldBells = (f: ReturnType<typeof fakeDb>) => f.writes.filter((w) => w.table === "notifications" && String(w.title).startsWith("Held ") && !w.failed);
const bucketCount = (f: ReturnType<typeof fakeDb>, bucket: string) => [...f.counters.entries()].filter(([k]) => k.startsWith(`${bucket}|`)).map(([, n]) => n);
Deno.test("quote-confirmation-email: the mail carries the one-per-row idempotency key, the saved row's address, and logs no address", async () => {
  const logs: string[] = [], orig = { log: console.log, error: console.error, warn: console.warn };
  console.log = console.error = console.warn = (...a: unknown[]) => void logs.push(a.map((x) => String(x)).join(" "));
  let t!: ReturnType<typeof confDeps>;
  try {
    t = confDeps({ quote_requests: [row({ email: "pat.o'brien@example.com" })] });
    assertEquals((await handleQuoteConfirmation(conf(sentinelBody), t.deps)).status, 200);
    // A refused send logs too, and Resend's text can quote the address.
    await handleQuoteConfirmation(conf(sentinelBody), { ...confDeps({ quote_requests: [row()] }).deps, sendMail: () => Promise.reject(new Error("Resend refused the mail (422 validation_error: Invalid `to` field: customer@example.com)")) });
  } finally {
    Object.assign(console, orig);
  }
  assertEquals(t.mails[0].idempotencyKey, `quote-confirmation/${ID}`);
  assertEquals(t.mails[0].to, "pat.o'brien@example.com"); // an apostrophe is a valid address
  assert(logs.length > 0);
  assertFalse(logs.join("\n").includes("@example.com"), "a log line holds an address");
  assert(logs.some((l) => l.includes("Confirmation email refused: status 422")));
});
Deno.test("quote-confirmation-email: a failed send can be retried, a successful one is never sent twice", async () => {
  const counters = new Map<string, number>();
  const mails: Mail[] = [];
  let fail = true;
  const mk = () => ({
    db: fakeDb({ quote_requests: [row()] }, { counters }).db,
    now: () => NOW,
    sendMail: (m: Mail) => (fail ? Promise.reject(new Error("Resend refused the mail (502)")) : (mails.push(m), Promise.resolve("mail-id"))),
  });
  const call = async () => { const r = await handleQuoteConfirmation(conf(sentinelBody), mk()); return [r.status, (await r.json()).sent]; };
  assertEquals(await call(), [502, undefined]); // Resend fails
  assertEquals(await call(), [502, undefined]); // and again: still a retry, not a silent "sent: false"
  // Every count the failed sends took was given back, except the attempt count.
  assertEquals(bucketCount({ counters } as any, "quote-confirmation:row"), [0]);
  assertEquals(bucketCount({ counters } as any, "quote-confirmation:recipient"), [0]);
  assertEquals(bucketCount({ counters } as any, "quote-confirmation:overall"), [0]);
  fail = false;
  assertEquals(await call(), [200, true]); // retried: sent
  assertEquals(await call(), [200, false]); // a repeat: nothing more goes out
  assertEquals(await call(), [200, false]);
  assertEquals(mails.length, 1);
});
Deno.test("quote-confirmation-email: two calls at once for one row send one mail; a loop of failing retries ends", async () => {
  const counters = new Map<string, number>();
  const mails: Mail[] = [];
  const slow = (m: Mail) => new Promise<string>((ok) => setTimeout(() => (mails.push(m), ok("id")), 10));
  const dep = () => ({ db: fakeDb({ quote_requests: [row()] }, { counters }).db, now: () => NOW, sendMail: slow });
  const both = await Promise.all([handleQuoteConfirmation(conf(sentinelBody), dep()), handleQuoteConfirmation(conf(sentinelBody), dep())]);
  assertEquals(mails.length, 1);
  assertEquals((await Promise.all(both.map((r) => r.json()))).map((b) => b.sent).sort(), [false, true]);
  // Failing retries: the attempt count is never given back, so it stops after attemptsPerRow.
  const c2 = new Map<string, number>();
  const statuses: number[] = [];
  for (let i = 0; i < CONF.attemptsPerRow + 2; i++) {
    statuses.push((await handleQuoteConfirmation(conf(sentinelBody), { db: fakeDb({ quote_requests: [row()] }, { counters: c2 }).db, now: () => NOW, sendMail: () => Promise.reject(new Error("x")) })).status);
  }
  assertEquals(statuses, [502, 502, 502, 502, 502, 429, 429]);
});
Deno.test("quote-confirmation-email: plus-tagged spellings are one inbox for the 2-a-day limit; the mail goes to the address as typed", async () => {
  const counters = new Map<string, number>();
  const sent: string[] = [], got: number[] = [];
  for (let i = 0; i < 4; i++) {
    const id = `0000000${i}-0000-4000-8000-000000000000`;
    const t = confDeps({ quote_requests: [row({ id, email: `victim+${i}@gmail.com` })] }, { counters });
    got.push((await handleQuoteConfirmation(conf({ request_id: id }), t.deps)).status);
    sent.push(...t.mails.map((m) => m.to));
  }
  assertEquals(got, [200, 200, 429, 429]);
  assertEquals(sent, ["victim+0@gmail.com", "victim+1@gmail.com"]);
});
Deno.test("quote-confirmation-email: a held mail (inbox or overall cap) gives its row back for a later try, and tells the team once an hour", async () => {
  const counters = new Map<string, number>();
  // Overall cap: 60 go out, the next ones are held (429) and nothing is consumed by them.
  const fs: ReturnType<typeof confDeps>[] = [];
  for (let i = 0; i < CONF.overall + 3; i++) {
    const id = `${String(i).padStart(8, "0")}-0000-4000-8000-000000000000`;
    const t = confDeps({ quote_requests: [row({ id, email: `u${i}@example.com` })] }, { counters });
    fs.push(t);
    await handleQuoteConfirmation(conf({ request_id: id }), t.deps);
  }
  assertEquals(fs.filter((t) => t.mails.length).length, CONF.overall);
  assertEquals(fs.flatMap((t) => heldBells(t.f)).length, 1); // one alert, not one per held request
  const heldId = `${String(CONF.overall).padStart(8, "0")}-0000-4000-8000-000000000000`;
  assertEquals(counters.get(`quote-confirmation:row|${await sha(heldId)}`), 0); // the held row can still be confirmed later
  assertEquals(counters.get(`quote-confirmation:recipient|${await sha(`u${CONF.overall}@example.com`)}`), 0);
  assertEquals([...counters.entries()].find(([k]) => k.startsWith("quote-confirmation:overall|"))?.[1], CONF.overall); // refused calls were given back
  // Inbox cap: the third spelling of one inbox is held, its row is free again.
  const c2 = new Map<string, number>();
  for (let i = 0; i < 3; i++) {
    const id = `0000000${i}-1111-4000-8000-000000000000`;
    const t = confDeps({ quote_requests: [row({ id, email: `same+${i}@example.com` })] }, { counters: c2 });
    const res = await handleQuoteConfirmation(conf({ request_id: id }), t.deps);
    assertEquals(res.status, i < 2 ? 200 : 429);
    if (i === 2) assertEquals(heldBells(t.f).length, 1);
  }
});
Deno.test("quote-confirmation-email: when a counter cannot be read part way through, the counts already taken are given back and nothing is sent", async () => {
  for (const [bucket, taken] of [[":recipient", [":row"]], [":overall", [":row", ":recipient"]]] as const) {
    const counters = new Map<string, number>();
    const t = confDeps({ quote_requests: [row()] }, { counters, brokenBucket: bucket });
    assertEquals((await handleQuoteConfirmation(conf(sentinelBody), t.deps)).status, 503, bucket);
    assertEquals(t.mails.length, 0);
    for (const b of taken) assertEquals(bucketCount({ counters } as any, `quote-confirmation${b}`), [0], `${bucket}: ${b} given back`);
  }
  // A count that cannot be given back is logged, so the team can see a row that is stuck.
  const logs: string[] = [], orig = console.error;
  console.error = (...a: unknown[]) => void logs.push(a.map(String).join(" "));
  try {
    await handleQuoteConfirmation(conf(sentinelBody), { ...confDeps({ quote_requests: [row()] }, { releaseBroken: true }).deps, sendMail: () => Promise.reject(new Error("x")) });
  } finally {
    console.error = orig;
  }
  assert(logs.some((l) => l.includes("could not be given back")));
});
Deno.test("the caps are the stated ones, and a held alert points the team at the quote list", async () => {
  assertEquals([QR.perSender, QR.perAddress, QR.overall, QR.windowSeconds, QR.repliesPerRecipient, QR.replyWindowSeconds], [5, 20, 120, 3600, 2, 86400]);
  assertEquals([CONF.attemptsPerRow, CONF.perRow, CONF.rowWindow, CONF.perRecipient, CONF.recipientWindow, CONF.overall, CONF.overallWindow, CONF.maxAgeMs], [5, 1, 30 * 86400, 2, 86400, 60, 3600, 15 * 60_000]);
  const counters = new Map<string, number>();
  for (let i = 0; i < QR.perSender + 1; i++) await handleQuoteRequest(qr(formBody, `192.0.2.${i}`), qrDeps({ counters }).deps);
  const t = qrDeps({ counters });
  await handleQuoteRequest(qr({ ...formBody, email: "pat+9@example.com" }, "192.0.2.99"), t.deps);
  const c = confDeps({ quote_requests: [row({ id: ID2, email: "x+1@example.com" })] }, { counters: new Map([[`quote-confirmation:overall|${await sha("all")}`, CONF.overall]]) });
  await handleQuoteConfirmation(conf({ request_id: ID2 }), c.deps);
  assertEquals(heldBells(c.f).map((w) => w.link), ["/admin/quote-requests"]);
});
async function sha(v: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(v));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
// ---- qcheck r1: attempts cap (4), alert (1, 2, 5), give-back to the same hour (6), Gmail dots (9)
const idN = (i: number) => `${String(i).padStart(8, "0")}-0000-4000-8000-000000000000`;
Deno.test("quote-confirmation-email: refused sends are capped overall per hour, the cap is never given back, and it is apart from the mails-sent count", async () => {
  assertEquals([CONF.attemptsOverall, CONF.attemptsOverallWindow], [120, 3600]);
  const counters = new Map<string, number>();
  const statuses: number[] = [];
  const mails: Mail[] = [];
  let attemptsSeen = 0;
  for (let i = 0; i < CONF.attemptsOverall + 5; i++) {
    const id = idN(i);
    const dep = { db: fakeDb({ quote_requests: [row({ id, email: `u${i}@example.com` })] }, { counters }).db, now: () => NOW, sendMail: (m: Mail) => (attemptsSeen++, Promise.reject(new Error("Resend refused the mail (500)"))) };
    statuses.push((await handleQuoteConfirmation(conf({ request_id: id }), dep)).status);
  }
  assertEquals(statuses.slice(0, CONF.attemptsOverall).every((s) => s === 502), true); // refused sends: counted as attempts
  assertEquals(statuses.slice(CONF.attemptsOverall), [429, 429, 429, 429, 429]); // then the attempt cap stops them
  assertEquals(attemptsSeen, CONF.attemptsOverall); // and the capped ones never reached Resend
  assertEquals(counters.get(`quote-confirmation:attempts-overall|${await sha("all")}`), CONF.attemptsOverall + 5); // never given back
  assertEquals(counters.get(`quote-confirmation:overall|${await sha("all")}`), 0); // the mails-sent count: every refused one was given back
  assertEquals(mails.length, 0);
  // A refusal by the attempts cap takes nothing from the mail counts.
  assertEquals(bucketCount({ counters } as any, "quote-confirmation:row").every((n) => n === 0), true);
  // The next hour: allowed again.
  const clock = { w: HOUR2 };
  const next = confDeps({ quote_requests: [row({ id: idN(999) })] }, { counters, clock });
  assertEquals((await handleQuoteConfirmation(conf({ request_id: idN(999) }), next.deps)).status, 200);
});
Deno.test("quote-confirmation-email: the overall attempts count fails closed, and so does the per-row one (503, nothing sent, nothing kept)", async () => {
  for (const exact of ["quote-confirmation:attempts-overall", "quote-confirmation:attempts"]) {
    const counters = new Map<string, number>();
    const t = confDeps({ quote_requests: [row()] }, { counters, brokenExact: exact });
    assertEquals((await handleQuoteConfirmation(conf(sentinelBody), t.deps)).status, 503, exact);
    assertEquals(t.mails.length, 0, exact);
    for (const b of [":row", ":recipient", ":overall"]) assertEquals(bucketCount({ counters } as any, `quote-confirmation${b}`).every((n) => n === 0), true, `${exact}: ${b}`);
  }
  // A throwing or unusable counter refuses too (the take answers "error" for an answer that is not {allowed, window_start}).
  const odd = confDeps({ quote_requests: [row()] });
  const realRpc = odd.f.db.rpc;
  (odd.f.db as any).rpc = (name: string, a: Row) => (name === "take_rate_limit_w" ? Promise.resolve({ data: { allowed: true }, error: null }) : realRpc(name, a));
  assertEquals((await handleQuoteConfirmation(conf(sentinelBody), odd.deps)).status, 503);
  assertEquals(odd.mails.length, 0);
});
Deno.test("quote-confirmation-email: a count given back goes to the hour it was taken in; if the hour has turned, the new hour is not touched", async () => {
  const counters = new Map<string, number>();
  const clock = { w: HOUR1 };
  const f = fakeDb({ quote_requests: [row()] }, { counters, clock });
  // The send is refused, and the clock moves to the next hour while Resend is answering.
  const dep = { db: f.db, now: () => NOW, sendMail: () => ((clock.w = HOUR2), Promise.reject(new Error("Resend refused the mail (500)"))) };
  assertEquals((await handleQuoteConfirmation(conf(sentinelBody), dep)).status, 502);
  const sh = await sha("all");
  assertEquals(counters.get(`quote-confirmation:overall|${sh}`), 0); // the first hour's count went back to zero
  assertEquals(counters.get(`quote-confirmation:overall|${sh}|${HOUR2}`), undefined); // the second hour was never touched
  assertEquals(counters.get(`quote-confirmation:row|${await sha(ID)}`), 0);
  // The rpc asked for the give-back with the window it was taken in.
  assertEquals(f.rpcLog.filter((n) => n === "release_rate_limit_at").length, 3);
  assertEquals(f.rpcLog.includes("release_rate_limit"), false); // the current-window function is not used
  // Taken in the first hour, given back "nowhere" when the answer carried no window: a count is never moved to the wrong hour.
  const f2 = fakeDb({ quote_requests: [row()] }, { counters: new Map() });
  const calls: Row[] = [];
  const realRpc = f2.db.rpc;
  (f2.db as any).rpc = (name: string, a: Row) => (calls.push({ name, ...a }), realRpc(name, a));
  await handleQuoteConfirmation(conf(sentinelBody), { db: f2.db, now: () => NOW, sendMail: () => Promise.reject(new Error("x (500)")) });
  assertEquals(calls.filter((c) => c.name === "release_rate_limit_at").every((c) => c.p_window_start === HOUR1), true);
});
Deno.test("quote-confirmation-email: dotted Gmail spellings are one inbox for the 2-a-day limit, googlemail.com too", async () => {
  const counters = new Map<string, number>();
  const got: number[] = [], sent: string[] = [];
  for (const [i, email] of ["vic.tim@gmail.com", "v.i.c.tim@gmail.com", "victim@googlemail.com", "Victim+x@GMAIL.com"].entries()) {
    const t = confDeps({ quote_requests: [row({ id: idN(i), email })] }, { counters });
    got.push((await handleQuoteConfirmation(conf({ request_id: idN(i) }), t.deps)).status);
    sent.push(...t.mails.map((m) => m.to));
  }
  assertEquals(got, [200, 200, 429, 429]);
  assertEquals(sent, ["vic.tim@gmail.com", "v.i.c.tim@gmail.com"]); // mail goes to what was typed
});
Deno.test("quote-confirmation-email: ACCEPTED, a stranger who types a customer's address can use up that customer's two confirmations; the request is still saved and the team is told", async () => {
  const counters = new Map<string, number>();
  // The stranger's two requests (typed with the customer's address, in dotted spellings) take the customer's day.
  for (let i = 0; i < 2; i++) assertEquals((await handleQuoteConfirmation(conf({ request_id: idN(i) }), confDeps({ quote_requests: [row({ id: idN(i), email: "p.at@gmail.com" })] }, { counters }).deps)).status, 200);
  // The real customer's request: no automatic confirmation today (held, 429) ...
  const real = confDeps({ quote_requests: [row({ id: idN(5), email: "pat@gmail.com" })] }, { counters });
  assertEquals((await handleQuoteConfirmation(conf({ request_id: idN(5) }), real.deps)).status, 429);
  assertEquals(real.mails.length, 0);
  // ... the team is told (a bell that mails), and the row itself was saved by quote-request before this call.
  const alert = heldBells(real.f);
  assertEquals(alert.length, 1);
  assertEquals(alert[0].send_email, true);
  assertStringIncludes(alert[0].body, "may be real customers");
  // Nothing was lost: the row is free for a later try (its counts were given back), e.g. the next day.
  assertEquals(counters.get(`quote-confirmation:row|${await sha(idN(5))}`), 0);
  const tomorrow = new Map([...counters].filter(([k]) => !k.startsWith("quote-confirmation:recipient")));
  assertEquals((await handleQuoteConfirmation(conf({ request_id: idN(5) }), confDeps({ quote_requests: [row({ id: idN(5), email: "pat@gmail.com" })] }, { counters: tomorrow }).deps)).status, 200);
});
Deno.test("quote-confirmation-email: one saved row and 130 calls do not stop the next customer's confirmation (qcheck r2 finding 1)", async () => {
  const counters = new Map<string, number>();
  const quiet = { warn: console.warn, error: console.error };
  console.warn = console.error = () => {};
  try {
    const statuses: number[] = [];
    let sent = 0;
    for (let i = 0; i < 130; i++) {
      const t = confDeps({ quote_requests: [row({ id: idN(1), email: "stranger@example.com" })] }, { counters });
      statuses.push((await handleQuoteConfirmation(conf({ request_id: idN(1) }), t.deps)).status);
      sent += t.mails.length;
    }
    assertEquals(sent, 1); // the row is confirmed once
    assertEquals(statuses.slice(0, 5), [200, 200, 200, 200, 200]); // replays: success, nothing sent
    assertEquals(statuses.slice(5).every((s) => s === 429), true); // then the per-row attempts cap
    // Replays used none of the hour's attempts: only the one real send did.
    assertEquals(counters.get(`quote-confirmation:attempts-overall|${await sha("all")}`), 1);
    // The next real customer is confirmed.
    const real = confDeps({ quote_requests: [row({ id: idN(2), email: "real@example.com" })] }, { counters });
    assertEquals((await handleQuoteConfirmation(conf({ request_id: idN(2) }), real.deps)).status, 200);
    assertEquals(real.mails.map((m) => m.to), ["real@example.com"]);
  } finally {
    Object.assign(console, quiet);
  }
});
Deno.test("quote-confirmation-email: the same attack spread over many rows: sends that succeed are stopped by the mail cap with an alert, sends that fail by the attempts cap with an alert, and the team is told either way", async () => {
  const quiet = { warn: console.warn, error: console.error };
  console.warn = console.error = () => {};
  try {
    // (a) 130 rows, each called 5 times, Resend accepts: 60 mails, then the mail cap holds the rest, and the team is mailed once.
    const a = new Map<string, number>();
    const bellsA: Row[] = [];
    let sentA = 0;
    for (let i = 0; i < 130; i++) {
      for (let k = 0; k < 5; k++) {
        const t = confDeps({ quote_requests: [row({ id: idN(i), email: `s${i}@example.com` })] }, { counters: a });
        await handleQuoteConfirmation(conf({ request_id: idN(i) }), t.deps);
        sentA += t.mails.length;
        bellsA.push(...heldBells(t.f));
      }
    }
    assertEquals(sentA, CONF.overall);
    assertEquals(bellsA.length, 1);
    assertEquals(bellsA[0].send_email, true);
    // (b) Resend refuses every send: 24 rows x 5 calls use the 120 attempts, then a real customer is held AND the team is mailed.
    const b = new Map<string, number>();
    const bellsB: Row[] = [];
    let reached = 0;
    for (let i = 0; i < 24; i++) {
      for (let k = 0; k < 5; k++) {
        const t = confDeps({ quote_requests: [row({ id: idN(i), email: `r${i}@example.com` })] }, { counters: b });
        (t.deps as any).sendMail = () => (reached++, Promise.reject(new Error("Resend refused the mail (500)")));
        await handleQuoteConfirmation(conf({ request_id: idN(i) }), t.deps);
      }
    }
    assertEquals(reached, CONF.attemptsOverall);
    const real = confDeps({ quote_requests: [row({ id: idN(500), email: "real@example.com" })] }, { counters: b });
    assertEquals((await handleQuoteConfirmation(conf({ request_id: idN(500) }), real.deps)).status, 429);
    assertEquals(real.mails.length, 0);
    bellsB.push(...heldBells(real.f));
    assertEquals(bellsB.length, 1); // the team is told
    assertEquals(bellsB[0].send_email, true);
    assertStringIncludes(bellsB[0].body, "may be real customers");
    // The held customer's counts were given back: the row is free to retry in the next hour.
    assertEquals(counters_value(b, `quote-confirmation:row|${await sha(idN(500))}`), 0);
    assertEquals(counters_value(b, `quote-confirmation:recipient|${await sha("real@example.com")}`), 0);
  } finally {
    Object.assign(console, quiet);
  }
});
const counters_value = (c: Map<string, number>, k: string) => c.get(k);
Deno.test("quote-confirmation-email: the held alert mails the team, once an hour for each kind, and a held mail names no one", async () => {
  const counters = new Map<string, number>();
  const bells: Row[] = [];
  // Inbox cap
  for (let i = 0; i < 4; i++) {
    const t = confDeps({ quote_requests: [row({ id: idN(i), email: `same+${i}@example.com` })] }, { counters });
    await handleQuoteConfirmation(conf({ request_id: idN(i) }), t.deps);
    bells.push(...heldBells(t.f));
  }
  // Overall cap, same hour
  counters.set(`quote-confirmation:overall|${await sha("all")}`, CONF.overall);
  for (let i = 10; i < 13; i++) {
    const t = confDeps({ quote_requests: [row({ id: idN(i), email: `o${i}@example.com` })] }, { counters });
    await handleQuoteConfirmation(conf({ request_id: idN(i) }), t.deps);
    bells.push(...heldBells(t.f));
  }
  assertEquals(bells.length, 2); // one per kind: neither hides the other
  assertEquals(bells.map((b) => b.send_email), [true, true]);
  assertEquals(bells.map((b) => b.user_email), ["info@faithandharmonyllc.com", "info@faithandharmonyllc.com"]);
  assertEquals(bells.map((b) => b.type), ["system", "system"]);
  assertEquals(bells.map((b) => b.link), ["/admin/quote-requests", "/admin/quote-requests"]);
  assertStringIncludes(bells[0].body, "One inbox went over its limit");
  assertStringIncludes(bells[1].body, "hourly mail cap");
  for (const b of bells) {
    assertStringIncludes(b.body, "https://faithandharmonyllc.com/admin/quote-requests");
    assertFalse(`${b.title} ${b.body}`.includes("example.com"));
  }
  // A failed alert insert does not use up the hour: the next held mail raises it.
  const c2 = new Map<string, number>([[`quote-confirmation:overall|${await sha("all")}`, CONF.overall]]);
  const quiet = console.error;
  console.error = () => {};
  try {
    const a = confDeps({ quote_requests: [row({ id: idN(20) })] }, { counters: c2, notifFails: true });
    assertEquals((await handleQuoteConfirmation(conf({ request_id: idN(20) }), a.deps)).status, 429); // still answers: the alert cannot break the call
    assertEquals(heldBells(a.f).length, 0);
    const b = confDeps({ quote_requests: [row({ id: idN(21), email: "other@example.com" })] }, { counters: c2 });
    await handleQuoteConfirmation(conf({ request_id: idN(21) }), b.deps);
    assertEquals(heldBells(b.f).length, 1);
  } finally {
    console.error = quiet;
  }
});
Deno.test("quote-confirmation-email: a counter call that throws refuses (503) and sends nothing; an address with an apostrophe is not refused", async () => {
  const t = confDeps({ quote_requests: [row()] }, { limiterThrows: true });
  assertEquals((await handleQuoteConfirmation(conf(sentinelBody), t.deps)).status, 503);
  assertEquals(t.mails.length, 0);
  for (const bad of ["a@example.com\r\nBcc: x@evil.test", "a@example.com,b@example.org", "<a@example.com>", "a b@example.com"]) {
    const u = confDeps({ quote_requests: [row({ email: bad })] });
    assertEquals((await handleQuoteConfirmation(conf(sentinelBody), u.deps)).status, 404, JSON.stringify(bad));
    assertEquals(u.mails.length, 0);
  }
});

// ============================================================== quote-request
function qrDeps(opts: Parameters<typeof fakeDb>[1] = {}, noMail: boolean | "refuse" | "throw" | "refuseReply" | "throwReply" = false) {
  const f = fakeDb({}, opts);
  const texts: Row[] = [], calls: Row[] = [];
  return {
    f,
    texts,
    calls,
    deps: {
      db: f.db,
      sendText: noMail === true
        ? null
        : ((m: Row) => {
          texts.push(m);
          const toTeam = (m.to as string[]).includes("info@faithandharmonyllc.com");
          if (noMail === "throw" || (noMail === "throwReply" && !toTeam)) return Promise.reject(new Error("boom"));
          const refuse = noMail === "refuse" || (noMail === "refuseReply" && !toTeam);
          return Promise.resolve({ error: refuse ? { message: "Resend refused the mail (422 invalid to pat@example.com)" } : null });
        }) as any,
      fetcher: ((url: string, init: RequestInit) => (calls.push({ url, auth: (init.headers as Row).Authorization, body: JSON.parse(String(init.body)) }), Promise.resolve(new Response("{}")))) as unknown as typeof fetch,
      supabaseUrl: "https://db.test",
      serviceKey: "service-key",
    },
  };
}
// What QuoteForm.tsx / RequestQuoteForm.tsx send: no Authorization header at all.
const formBody = { raw_intake: "Roof inspection please", source: "web_form", full_name: "Pat Smith", email: "pat@example.com", phone: "757", company: "Co", job_type: "roof", location: "Norfolk" };
const qr = (body: unknown, ip = "203.0.113.7") => req("https://x.test/functions/v1/quote-request", { body, headers: { "Content-Type": "application/json", "cf-connecting-ip": ip } });

Deno.test("quote-request: the public form (no Authorization header) still saves, tells the team, and asks for the confirmation by row id only", async () => {
  const t = qrDeps();
  const res = await handleQuoteRequest(qr(formBody), t.deps);
  assertEquals(res.status, 200);
  assert(t.f.writes.some((w) => w.table === "quote_requests" && w.email === "pat@example.com" && w.brand_slug === "sai"));
  assert(t.f.writes.some((w) => w.table === "notifications"));
  assertEquals(t.texts.map((m) => m.to), [["info@faithandharmonyllc.com"]]);
  assertEquals(t.calls.length, 1);
  assertEquals(t.calls[0].url, "https://db.test/functions/v1/quote-confirmation-email");
  assertEquals(t.calls[0].auth, "Bearer service-key");
  assertEquals(t.calls[0].body, { request_id: ID }); // nothing the visitor typed
});
Deno.test("quote-request: the team mail keeps its cc, reply-to and sender name; the row keeps its brand and tracking tags; the bell keeps its type and link", async () => {
  const sai = qrDeps();
  await handleQuoteRequest(qr({ ...formBody, utm_source: "google", utm_medium: "cpc", utm_campaign: "roof", utm_content: "ad1", utm_term: "drone" }), sai.deps);
  assertEquals(sai.texts[0].cc, ["draopierce@faithandharmonyllc.com"]);
  assertEquals(sai.texts[0].reply_to, "pat@example.com");
  assertEquals(sai.texts[0].from, "Sentinel Aerial Inquiries <info@faithandharmonyllc.com>");
  assertEquals(sai.texts[0].subject, "New Quote Request: roof from Pat Smith");
  const rowSai = sai.f.writes.find((w) => w.table === "quote_requests")!;
  assertEquals([rowSai.brand_slug, rowSai.utm_source, rowSai.utm_medium, rowSai.utm_campaign, rowSai.utm_content, rowSai.utm_term], ["sai", "google", "cpc", "roof", "ad1", "drone"]);
  const bell = sai.f.writes.find((w) => w.table === "notifications")!;
  assertEquals([bell.type, bell.link, bell.user_email, bell.send_email], ["system", "/admin/quote-requests", "info@faithandharmonyllc.com", false]);
  const fh = qrDeps();
  await handleQuoteRequest(qr({ ...formBody, service_line: "web" }), fh.deps);
  assertEquals(fh.f.writes.find((w) => w.table === "quote_requests")!.brand_slug, "fh");
  assertStringIncludes(fh.texts[0].from, "Faith and Harmony LLC Inquiries");
  assertEquals(fh.texts[1].to, ["pat@example.com"]); // the general reply to the visitor
  assertEquals(fh.texts[1].reply_to, "info@faithandharmonyllc.com");
});
Deno.test("quote-request: tracking tags are cut to 200 characters, not refused; an apostrophe address is saved; a header-injection address is not", async () => {
  const t = qrDeps();
  const res = await handleQuoteRequest(qr({ ...formBody, email: "pat.o'brien@example.com", utm_source: "s".repeat(5000), utm_term: "t".repeat(QR.text + 1) }), t.deps);
  assertEquals(res.status, 200);
  const saved = t.f.writes.find((w) => w.table === "quote_requests")!;
  assertEquals([saved.email, saved.utm_source.length, saved.utm_term.length], ["pat.o'brien@example.com", QR.text, QR.text]);
  assertEquals(t.texts[0].reply_to, "pat.o'brien@example.com");
  for (const bad of ["a@example.com\r\nBcc: x@evil.test", "a@example.com,b@example.org", "<a@example.com>", "a b@example.com"]) {
    const u = qrDeps();
    assertEquals((await handleQuoteRequest(qr({ ...formBody, email: bad }), u.deps)).status, 400, JSON.stringify(bad));
    assertEquals([u.f.writes.length, u.texts.length, u.f.counters.size], [0, 0, 0]);
  }
});
Deno.test("quote-request: a hostile body cannot carry text or an address into the confirmation mail", async () => {
  const t = qrDeps();
  await handleQuoteRequest(qr({ ...formBody, raw_intake: `${XSS} pay at evil.example`, message: XSS, full_name: XSS, email: VICTIM }), t.deps);
  assertEquals(JSON.stringify(t.calls[0].body), JSON.stringify({ request_id: ID }));
});
Deno.test("quote-request: the general (Faith and Harmony) reply is limited to 2 a day per address", async () => {
  const counters = new Map<string, number>();
  const replies: number[] = [];
  for (let i = 0; i < 4; i++) {
    const t = qrDeps({ counters });
    await handleQuoteRequest(qr({ ...formBody, service_line: "web", email: "Victim@example.com" }, `198.51.100.${i}`), t.deps);
    replies.push(t.texts.filter((m) => (m.to as string[]).includes("Victim@example.com") || (m.to as string[]).includes("victim@example.com")).length);
    assertEquals(t.calls.length, 0); // general path never calls the Sentinel function
  }
  assertEquals(replies.length, 4);
  assertEquals(replies.reduce((a, b) => a + b, 0), QR.repliesPerRecipient);
});
const qrHeld = (t: ReturnType<typeof qrDeps>) => t.f.writes.filter((w) => w.table === "notifications" && String(w.title).startsWith("Held ") && !w.failed);
Deno.test("quote-request: only the caller's own network address is refused; a flood from elsewhere never stops a real customer's request being saved", async () => {
  // One machine with a whole /64 sends 3x the address cap, each with a made-up address.
  let counters = new Map<string, number>();
  let saved = 0, refused = 0;
  for (let i = 0; i < QR.perAddress * 3; i++) {
    const t = qrDeps({ counters });
    const res = await handleQuoteRequest(qr({ ...formBody, email: `x${i}@example.com` }, `2001:db8:5:6:${i.toString(16)}::${i + 1}`), t.deps);
    res.status === 200 ? saved++ : refused++;
  }
  assertEquals([saved, refused], [QR.perAddress, QR.perAddress * 2]);
  // A real customer on another network is not affected, and saved.
  const real = qrDeps({ counters });
  assertEquals((await handleQuoteRequest(qr({ ...formBody, email: "real@example.com" }, "198.51.100.20"), real.deps)).status, 200);
  assert(real.f.writes.some((w) => w.table === "quote_requests" && w.email === "real@example.com"));
  assertEquals(real.texts.length >= 1, true);
  // A refused call leaves no row, no mail, and no per-inbox counter.
  const before = counters.size;
  const refusedCall = qrDeps({ counters });
  const r = await handleQuoteRequest(qr({ ...formBody, email: "new-one@example.com" }, "2001:db8:5:6:ffff::1"), refusedCall.deps);
  assertEquals([r.status, r.headers.get("Retry-After"), refusedCall.f.writes.length, refusedCall.texts.length, counters.size], [429, String(QR.windowSeconds), 0, 0, before]);
  // 1000 refused calls from one address leave a handful of counter rows.
  counters = new Map();
  for (let i = 0; i < 1000; i++) await handleQuoteRequest(qr({ ...formBody, email: `made-up-${i}@example.com` }, "192.0.2.9"), qrDeps({ counters }).deps);
  assert(counters.size <= QR.perAddress + 3, `${counters.size} counter rows`);
});
Deno.test("quote-request: five requests typed with a customer's address do not stop that customer's own request being saved", async () => {
  const counters = new Map<string, number>();
  for (let i = 0; i < QR.perSender; i++) await handleQuoteRequest(qr(formBody, `192.0.2.${i}`), qrDeps({ counters }).deps);
  const t = qrDeps({ counters });
  const res = await handleQuoteRequest(qr(formBody, "198.51.100.44"), t.deps); // the real Pat, from home
  assertEquals(res.status, 200);
  assert(t.f.writes.some((w) => w.table === "quote_requests" && w.email === "pat@example.com")); // saved
  assertEquals(t.texts.length, 0); // no mail for it
  assertEquals(t.calls.length, 0); // and no confirmation call
  assertEquals(qrHeld(t).length, 1); // the team is told
  assert(t.f.writes.some((w) => w.table === "notifications" && w.type === "system" && w.link === "/admin/quote-requests" && String(w.title).startsWith("New web quote request"))); // its own bell still rings
  // Plus-tagged spellings are one inbox.
  const c2 = new Map<string, number>();
  for (let i = 0; i < QR.perSender; i++) await handleQuoteRequest(qr({ ...formBody, email: `pat+${i}@example.com` }, `192.0.2.${i}`), qrDeps({ counters: c2 }).deps);
  const plus = qrDeps({ counters: c2 });
  await handleQuoteRequest(qr({ ...formBody, email: "pat+zz@example.com" }, "198.51.100.45"), plus.deps);
  assertEquals(plus.texts.length, 0);
});
Deno.test("quote-request: past the overall cap every request is still saved and logged, the mail is held, and the team gets one alert an hour", async () => {
  const counters = new Map<string, number>();
  const logs: string[] = [], orig = console.warn;
  console.warn = (...a: unknown[]) => void logs.push(a.map(String).join(" "));
  const all: ReturnType<typeof qrDeps>[] = [];
  try {
    for (let i = 0; i < QR.overall + 30; i++) {
      const t = qrDeps({ counters });
      all.push(t);
      assertEquals((await handleQuoteRequest(qr({ ...formBody, email: `o${i}@example.com` }, `10.${i >> 8}.${i & 255}.1`), t.deps)).status, 200);
    }
  } finally {
    console.warn = orig;
  }
  const rows = all.flatMap((t) => t.f.writes.filter((w) => w.table === "quote_requests"));
  assertEquals(rows.length, QR.overall + 30); // none lost
  assertEquals(all.filter((t) => t.texts.length).length, QR.overall); // mail stops at the cap
  assertEquals(all.filter((t) => t.calls.length).length, QR.overall);
  assertEquals(all.flatMap(qrHeld).length, 1);
  assertEquals(all.flatMap((t) => t.f.writes.filter((w) => w.table === "notifications" && String(w.title).startsWith("New web quote"))).length, QR.overall); // no bell per held request
  assert(logs.filter((l) => l.includes("held (overall cap)")).length === 30);
  assertFalse(logs.join("\n").includes("example.com"));
  // Held calls add no per-inbox counter rows.
  assertEquals([...counters.keys()].filter((k) => k.startsWith("quote-request:sender")).length, QR.overall);
});
Deno.test("quote-request: a down or throwing counter lets the lead through and mails the team; the limiter's keys hold no address", async () => {
  for (const o of [{ limiterBroken: true }, { limiterThrows: true }]) {
    const down = qrDeps(o);
    assertEquals((await handleQuoteRequest(qr(formBody), down.deps)).status, 200);
    assert(down.f.writes.some((w) => w.table === "quote_requests"));
    assertEquals(down.texts.length, 1);
  }
  const t = qrDeps();
  await handleQuoteRequest(qr(formBody, "203.0.113.7"), t.deps);
  const keys = [...t.f.counters.keys()].join("\n");
  assert(keys.length > 0);
  for (const personal of ["pat@example.com", "203.0.113.7"]) assertFalse(keys.includes(personal));
});
Deno.test("quote-request: the general reply shares the 2-a-day count with the Sentinel confirmation, one inbox across both", async () => {
  const counters = new Map<string, number>();
  for (let i = 0; i < CONF.perRecipient; i++) { // two Sentinel confirmations to the same inbox use the day's allowance
    const id = `0000000${i}-0000-4000-8000-000000000000`;
    assertEquals((await handleQuoteConfirmation(conf({ request_id: id }), confDeps({ quote_requests: [row({ id, email: "pat@example.com" })] }, { counters }).deps)).status, 200);
  }
  const t = qrDeps({ counters });
  await handleQuoteRequest(qr({ ...formBody, service_line: "web" }, "198.51.100.60"), t.deps);
  assertEquals(t.texts.filter((m) => (m.to as string[]).includes("pat@example.com")).length, 0); // the general reply is refused by the shared count
  assertEquals(t.texts.filter((m) => (m.to as string[]).includes("info@faithandharmonyllc.com")).length, 1); // the team still hears
});
Deno.test("quote-request: a reply Resend clearly refused gives its count back; a send that threw (answer lost, it may have gone out) keeps it", async () => {
  const quiet = { warn: console.warn, error: console.error };
  console.warn = console.error = () => {};
  try {
    const visitor = (t: ReturnType<typeof qrDeps>) => t.texts.filter((m) => (m.to as string[]).includes("victim@example.com"));
    const send = (counters: Map<string, number>, mode: any, ip: string) => {
      const t = qrDeps({ counters }, mode);
      return handleQuoteRequest(qr({ ...formBody, service_line: "web", email: "victim@example.com" }, ip), t.deps).then((r) => ({ r, t }));
    };
    const key = `quote-confirmation:recipient|${await sha("victim@example.com")}`;
    // Refused by Resend: every count goes back, so three refused replies do not use up the day.
    const refused = new Map<string, number>();
    for (let i = 0; i < 3; i++) {
      const { r, t } = await send(refused, "refuseReply", `198.51.100.${i}`);
      assertEquals(r.status, 200);
      assertEquals(visitor(t).length, 1, `refused ${i}: the reply was tried`);
    }
    assertEquals(refused.get(key), 0);
    const ok = await send(refused, false, "198.51.100.9");
    assertEquals(visitor(ok.t).length, 1);
    assertEquals(refused.get(key), 1);
    // Threw: the mail may have gone out and has no idempotency key, so the count stays. Two of them use the day's two.
    const thrown = new Map<string, number>();
    const tried: number[] = [];
    for (let i = 0; i < 3; i++) tried.push(visitor((await send(thrown, "throwReply", `198.51.100.${i}`)).t).length);
    assertEquals(tried, [1, 1, 0]); // the third is not sent: no more than 2 tries a day, however they end
    assertEquals(thrown.get(key), 3); // the third call was counted and refused, as any refused call is
  } finally {
    Object.assign(console, quiet);
  }
});
Deno.test("quote-request: the general reply goes back to the day it was taken in, and is not sent when its counter cannot be read", async () => {
  const quiet = { warn: console.warn, error: console.error };
  console.warn = console.error = () => {};
  try {
    const clock = { w: HOUR1 };
    const counters = new Map<string, number>();
    const t = qrDeps({ counters, clock }, "refuseReply");
    const realSend = t.deps.sendText as any;
    t.deps.sendText = ((m: Row) => ((clock.w = (m.to as string[]).includes("victim@example.com") ? HOUR2 : clock.w), realSend(m))) as any; // the day turns while Resend answers
    await handleQuoteRequest(qr({ ...formBody, service_line: "web", email: "victim@example.com" }, "198.51.100.1"), t.deps);
    const key = `quote-confirmation:recipient|${await sha("victim@example.com")}`;
    assertEquals(counters.get(key), 0);
    assertEquals(counters.get(`${key}|${HOUR2}`), undefined); // the new day was not touched
    assertEquals(t.f.rpcLog.includes("release_rate_limit"), false);
    // A counter that cannot be read: no reply (the lead is still saved and the team is mailed), and nothing to give back.
    for (const o of [{ brokenExact: "quote-confirmation:recipient" }, { limiterThrows: true }, { limiterBroken: true }]) {
      const u = qrDeps(o as any);
      assertEquals((await handleQuoteRequest(qr({ ...formBody, service_line: "web", email: "victim@example.com" }, "198.51.100.2"), u.deps)).status, 200);
      assert(u.f.writes.some((w) => w.table === "quote_requests"));
      assertEquals(u.texts.filter((m) => (m.to as string[]).includes("victim@example.com")).length, 0, JSON.stringify(o)); // no reply on an unreadable counter
      assertEquals(u.texts.filter((m) => (m.to as string[]).includes("info@faithandharmonyllc.com")).length, 1); // the team still hears
    }
  } finally {
    Object.assign(console, quiet);
  }
});
Deno.test("quote-request: a bell the database refuses does not fail the request, and the held alert mails the team", async () => {
  const quiet = { warn: console.warn, error: console.error };
  console.warn = console.error = () => {};
  try {
    const t = qrDeps({ notifFails: true });
    const res = await handleQuoteRequest(qr(formBody), t.deps);
    assertEquals(res.status, 200); // saved, mailed, confirmed: the bell is a convenience
    assertEquals((await res.json()).success, true);
    assert(t.f.writes.some((w) => w.table === "quote_requests"));
    assertEquals(t.texts.length, 1);
    assertEquals(t.calls.length, 1);
    // The alert: mails the team, to the company inbox, once an hour per kind.
    const counters = new Map<string, number>();
    for (let i = 0; i < QR.perSender + 1; i++) await handleQuoteRequest(qr(formBody, `192.0.2.${i}`), qrDeps({ counters }).deps);
    const h = qrDeps({ counters });
    await handleQuoteRequest(qr({ ...formBody, email: "pat+9@example.com" }, "192.0.2.99"), h.deps);
    await handleQuoteRequest(qr({ ...formBody, email: "pat+8@example.com" }, "192.0.2.98"), qrDeps({ counters }).deps);
    const alertRows = h.f.writes.filter((w) => w.table === "notifications" && String(w.title).startsWith("Held ") && !w.failed);
    assertEquals(alertRows.length, 0); // the alert for this kind already went in the first held request above, not again
    const first = qrDeps({ counters: new Map() });
    const c3 = first.f.counters;
    for (let i = 0; i < QR.perSender + 1; i++) await handleQuoteRequest(qr(formBody, `192.0.2.${i}`), { ...first.deps });
    const a = qrHeld(first)[0];
    assertEquals([a.send_email, a.user_email, a.type, a.link], [true, "info@faithandharmonyllc.com", "system", "/admin/quote-requests"]);
    assertStringIncludes(a.body, "may be real customers");
    assertStringIncludes(a.body, "https://faithandharmonyllc.com/admin/quote-requests");
    assert(c3.size > 0);
    // A held request's own bell is silent (the form's bell already is), so nothing but the alert mails.
    const mailing = first.f.writes.filter((w) => w.table === "notifications" && w.send_email !== false && !w.failed);
    assertEquals(mailing.length, 1);
  } finally {
    Object.assign(console, quiet);
  }
});
Deno.test("quote-request: a refused team mail is not logged as sent; if the row was not saved either, the visitor is told it failed", async () => {
  const logs: string[] = [], orig = { log: console.log, warn: console.warn, error: console.error };
  console.log = console.warn = console.error = (...a: unknown[]) => void logs.push(a.map(String).join(" "));
  let a!: ReturnType<typeof qrDeps>, b!: ReturnType<typeof qrDeps>, c!: ReturnType<typeof qrDeps>, d!: ReturnType<typeof qrDeps>;
  let ra!: Response, rb!: Response, rc!: Response, rd!: Response;
  try {
    a = qrDeps({}, "refuse"); // saved, mail refused
    ra = await handleQuoteRequest(qr(formBody), a.deps);
    b = qrDeps({ insertFails: true }, "refuse"); // not saved, mail refused: nothing exists
    rb = await handleQuoteRequest(qr(formBody), b.deps);
    c = qrDeps({ insertFails: true }); // not saved, mail goes: the mail is the record
    rc = await handleQuoteRequest(qr(formBody), c.deps);
    d = qrDeps({ insertFails: true }, true); // not saved, no mail key
    rd = await handleQuoteRequest(qr(formBody), d.deps);
  } finally {
    Object.assign(console, orig);
  }
  assertEquals(ra.status, 200);
  assertEquals(logs.filter((l) => l.includes("Quote request email sent")).length, 1); // only the one that really went
  assertEquals(rb.status, 503);
  assertStringIncludes((await rb.json()).error, "757.843.8772");
  assertEquals(rc.status, 200);
  assertEquals(rd.status, 503);
  assertFalse(logs.join("\n").includes("pat@example.com")); // Resend's text, which can quote the address, is not logged
});
Deno.test("quote-request: caps, a bad address and the honeypot", async () => {
  for (const bad of [{ email: "no at sign" }, { email: 'a"b@example.com' }, { raw_intake: "x".repeat(QR.description + 1) }, { full_name: "n".repeat(QR.text + 1) }, { phone: "9".repeat(QR.text + 1) }]) {
    const t = qrDeps();
    assertEquals((await handleQuoteRequest(qr({ ...formBody, ...bad }), t.deps)).status, 400, JSON.stringify(bad).slice(0, 40));
    assertEquals([t.f.writes.length, t.texts.length, t.calls.length, t.f.counters.size], [0, 0, 0, 0]);
  }
  const hp = qrDeps();
  assertEquals((await handleQuoteRequest(qr({ ...formBody, website_hp: "bot" }), hp.deps)).status, 200);
  assertEquals([hp.f.writes.length, hp.texts.length], [0, 0]);
  assertEquals((await handleQuoteRequest(qr({ email: "a@example.com" }), qrDeps().deps)).status, 400);
});

// ============================================================== vapi-tool-handler
const SECRET = "vapi-test-secret";
function vapiDeps(o: { secret?: string | undefined } = { secret: SECRET }) {
  const secret = o.secret;
  const tables: Record<string, Row[]> = {};
  const f = fakeDb(tables);
  const looked: string[] = [];
  const db: any = {
    from: (table: string) => {
      if (table === "clients") looked.push("clients");
      const q: any = { select: () => q, or: () => q, eq: () => q, not: () => q, order: () => q, limit: () => Promise.resolve({ data: table === "clients" ? [{ id: "c1", name: "Pat", email: "p@example.com", phone: "+17575550100", company: null }] : [], error: null }) };
      return q;
    },
  };
  return { deps: { secret, db: () => db }, looked, f };
}
const toolBody = (calls: Row[]) => ({ message: { type: "tool-calls", toolCallList: calls } });
const lookup = (id: string, phone = "757-555-0100") => ({ id, name: "lookup_customer", arguments: { phone_number: phone } });
const vapi = (body: unknown, headers: Record<string, string> = {}) => req("https://x.test/functions/v1/vapi-tool-handler", { body, headers: { "Content-Type": "application/json", ...headers } });

Deno.test("vapi-tool-handler: until the secret is set on the function, every request is refused, even with a header", async () => {
  for (const configured of [undefined, ""]) {
    for (const headers of [{}, { "x-vapi-secret": "" }, { "x-vapi-secret": SECRET }, { Authorization: `Bearer ${ANON}` }, { Authorization: "Bearer " }] as Record<string, string>[]) {
      const t = vapiDeps({ secret: configured });
      assertEquals((await handleVapiRequest(vapi(toolBody([lookup("1")]), headers), t.deps)).status, 503, JSON.stringify(headers));
      assertEquals(t.looked.length, 0);
    }
  }
});
Deno.test("vapi-tool-handler: Vapi with the secret (either header) is served; the public key and a wrong secret are not", async () => {
  for (const headers of [{ "x-vapi-secret": SECRET }, { Authorization: `Bearer ${SECRET}` }] as Record<string, string>[]) {
    const t = vapiDeps();
    const res = await handleVapiRequest(vapi(toolBody([lookup("1")]), headers), t.deps);
    assertEquals(res.status, 200);
    assertStringIncludes((await res.json()).results[0].result, "Pat");
  }
  for (const headers of [{}, { Authorization: `Bearer ${ANON}`, apikey: ANON }, { "x-vapi-secret": "nope" }, { "x-vapi-secret": SECRET + "x" }, { Authorization: `Bearer ${SECRET.slice(1)}` }] as Record<string, string>[]) {
    const t = vapiDeps();
    assertEquals((await handleVapiRequest(vapi(toolBody([lookup("1")]), headers), t.deps)).status, 401, JSON.stringify(headers));
    assertEquals(t.looked.length, 0);
  }
  assertEquals(callerIsVapi(vapi({}), SECRET).ok, false);
});
Deno.test("vapi-tool-handler: one customer lookup per request; past the cap the first calls are answered and the rest are told to ask again", async () => {
  const t = vapiDeps();
  const res = await handleVapiRequest(vapi(toolBody([lookup("1", "757-555-0100"), lookup("2", "757-555-0101"), lookup("3", "757-555-0102")]), { "x-vapi-secret": SECRET }), t.deps);
  const out = (await res.json()).results;
  assertEquals(t.looked.length, MAX_LOOKUPS_PER_REQUEST);
  assertStringIncludes(out[0].result, "Pat");
  assertEquals(out.slice(1).map((r: Row) => r.result), ["Only one customer lookup can be made at a time.", "Only one customer lookup can be made at a time."]);
  assertEquals(MAX_TOOL_CALLS_PER_REQUEST, 5);
  // Seven calls: the first five are answered (live answered every call), the other two get an answer too, so Vapi gets one result per call.
  const logs: string[] = [], orig = console.warn;
  console.warn = (...a: unknown[]) => void logs.push(a.map(String).join(" "));
  let many: Row[];
  try {
    const calls = Array.from({ length: 7 }, (_, i) => ({ id: `c${i}`, name: "get_package_pricing", arguments: {} }));
    const t2 = vapiDeps();
    const r2 = await handleVapiRequest(vapi(toolBody(calls), { "x-vapi-secret": SECRET }), t2.deps);
    assertEquals(r2.status, 200);
    many = (await r2.json()).results;
  } finally {
    console.warn = orig;
  }
  assertEquals(many.map((r) => r.toolCallId), ["c0", "c1", "c2", "c3", "c4", "c5", "c6"]);
  for (const r of many.slice(0, 5)) assertStringIncludes(r.result, "which service"); // really answered
  for (const r of many.slice(5)) assertEquals(r.result, "Too many tool calls at once. Please ask again.");
  assert(logs.some((l) => l.includes("7 tool calls in one request")));
  // A body that is not a tool call, or has a list that is not a list.
  assertEquals((await handleVapiRequest(vapi({ message: { type: "other" } }, { "x-vapi-secret": SECRET }), vapiDeps().deps)).status, 400);
  const odd = await handleVapiRequest(vapi({ message: { type: "tool-calls", toolCallList: "x" } }, { "x-vapi-secret": SECRET }), vapiDeps().deps);
  assertEquals((await odd.json()).results, []);
});
Deno.test("vapi-tool-handler: a tool call is read in both shapes Vapi has used (function.name as in its docs, and the flat name)", async () => {
  const H = { "x-vapi-secret": SECRET };
  const docShape = { id: "toolu_1", type: "function", function: { name: "lookup_customer", arguments: { phone_number: "757-555-0100" } } };
  const flat = { id: "flat_1", name: "lookup_customer", arguments: { phone_number: "757-555-0100" } };
  const asString = { id: "str_1", type: "function", function: { name: "lookup_customer", arguments: '{"phone_number":"757-555-0100"}' } };
  const badString = { id: "bad_1", type: "function", function: { name: "lookup_customer", arguments: "{not json" } };
  const unnamed = { id: "none_1", type: "function", function: {} };
  for (const call of [docShape, flat, asString]) {
    const t = vapiDeps();
    const out = (await (await handleVapiRequest(vapi(toolBody([call]), H), t.deps)).json()).results;
    assertEquals(out[0].toolCallId, call.id);
    assertStringIncludes(out[0].result, "Customer: Pat");
  }
  const t = vapiDeps();
  const out = (await (await handleVapiRequest(vapi(toolBody([badString, unnamed]), H), t.deps)).json()).results;
  assertEquals(out[0].result, "No phone number provided."); // unreadable arguments: asked for the number, nothing looked up
  assertEquals(out[1].result, "Unknown function: undefined");
  assertEquals(t.looked.length, 0);
  assertEquals(readToolCall({ id: "x", function: { name: "a", arguments: { k: 1 } }, name: "b" }).name, "a"); // function wins when both exist
  assertEquals(readToolCall(null), { id: undefined, name: undefined, args: {} });
});
Deno.test("vapi-tool-handler: a refusal leaves one log line with no secret, header value, address or body", async () => {
  const logs: string[] = [], orig = { warn: console.warn, error: console.error, log: console.log };
  console.warn = console.error = console.log = (...a: unknown[]) => void logs.push(a.map(String).join(" "));
  const calls: Array<[string | undefined, Record<string, string>]> = [
    [SECRET, {}], [SECRET, { "x-vapi-secret": "wrong-secret-value" }], [SECRET, { Authorization: `Bearer ${ANON}` }], [undefined, { "x-vapi-secret": SECRET }],
  ];
  const statuses: number[] = [];
  try {
    for (const [secret, headers] of calls) {
      statuses.push((await handleVapiRequest(vapi(toolBody([lookup("1", "757-555-0199")]), { ...headers, "cf-connecting-ip": "203.0.113.77" }), vapiDeps({ secret }).deps)).status);
    }
  } finally {
    Object.assign(console, orig);
  }
  assertEquals(statuses, [401, 401, 401, 503]);
  assertEquals(logs.length, 4);
  assertStringIncludes(logs[0], "refused 401 (unauthorized); credential sent: none");
  assertStringIncludes(logs[1], "credential sent: x-vapi-secret");
  assertStringIncludes(logs[2], "credential sent: authorization");
  assertStringIncludes(logs[3], "refused 503 (not configured)");
  const all = logs.join("\n");
  for (const secret of [SECRET, "wrong-secret-value", ANON, "757-555-0199", "203.0.113.77"]) assertFalse(all.includes(secret), `the log holds ${secret}`);
});
Deno.test("vapi-tool-handler: pricing and availability still work for Vapi", async () => {
  const realFetch = globalThis.fetch;
  const seen: string[] = [];
  const env = [["SUPABASE_URL", "http://db.test"], ["SUPABASE_SERVICE_ROLE_KEY", "service-key"]] as const;
  const before = env.map(([k]) => [k, Deno.env.get(k)] as const);
  for (const [k, v] of env) Deno.env.set(k, v);
  const auth: Array<string | null> = [];
  globalThis.fetch = ((u: string, init?: RequestInit) => (seen.push(String(u)), auth.push(new Headers(init?.headers).get("authorization")), Promise.resolve(Response.json({ count: 2, readable_dates: "Jan 5 and Jan 6" })))) as typeof fetch;
  try {
    const t = vapiDeps();
    const res = await handleVapiRequest(vapi(toolBody([{ id: "a", name: "check_availability", arguments: { start_date: "2027-01-04", end_date: "2027-01-10" } }]), { "x-vapi-secret": SECRET }), t.deps);
    assertStringIncludes((await res.json()).results[0].result, "2 dates available");
    assert(seen[0].startsWith("http://db.test/functions/v1/availability-check?"));
    assertEquals(auth[0], "Bearer service-key"); // availability-check needs the service key; without it the call is refused and Paula cannot read dates
    // The same call in the shape Vapi's docs show.
    const res2 = await handleVapiRequest(vapi(toolBody([{ id: "b", type: "function", function: { name: "check_availability", arguments: { start_date: "2027-01-04" } } }]), { "x-vapi-secret": SECRET }), vapiDeps().deps);
    assertStringIncludes((await res2.json()).results[0].result, "2 dates available");
  } finally {
    globalThis.fetch = realFetch;
    for (const [k, v] of before) v === undefined ? Deno.env.delete(k) : Deno.env.set(k, v);
  }
});

// ============================================================== parse-marketplace-offer
const parseSecret = "parse-test-secret";
function parseDeps(o: { secret?: string | undefined } = { secret: parseSecret }) {
  const secret = o.secret;
  const f = fakeDb({});
  return { f, deps: { secret, db: () => f.db } };
}
const offerBody = {
  gmail_id: "g1",
  from: "Zeitview <noreply@zeitview.com>",
  subject: "Zeitview Mission Request - Norfolk",
  body: "PAYOUT\n$120\nLOCATION\n1 Main St, Norfolk, VA 23510\nFLIGHT DATE\n2027-01-05\nSHOT LIST\nExterior\nINSTRUCTIONS\nCall first\nSee Mission Details",
};
const offer = (body: unknown, headers: Record<string, string> = {}) => req("https://x.test/fn", { body, headers: { "Content-Type": "application/json", ...headers } });
Deno.test("parse-marketplace-offer: with no secret configured nothing is accepted, whatever it sends", async () => {
  for (const configured of [undefined, ""]) {
    for (const headers of [{}, { "x-parse-secret": "" }, { "x-parse-secret": parseSecret }] as Record<string, string>[]) {
      const t = parseDeps({ secret: configured });
      assertEquals((await handleParseOffer(offer(offerBody, headers), t.deps)).status, 503);
      assertEquals(t.f.writes.length, 0);
    }
  }
});
Deno.test("parse-marketplace-offer: the secret is required; Paula's routine, which sends none, is refused", async () => {
  // The routine's curl (see the Paula routine copy) sends only Content-Type. It is also blocked by the proxy today.
  const routine = parseDeps();
  assertEquals((await handleParseOffer(offer(offerBody), routine.deps)).status, 401);
  assertEquals(routine.f.writes.length, 0);
  for (const sent of ["wrong", parseSecret + "x", ANON]) {
    const t = parseDeps();
    assertEquals((await handleParseOffer(offer(offerBody, { "x-parse-secret": sent }), t.deps)).status, 401);
    assertEquals(t.f.writes.length, 0);
  }
  const ok = parseDeps();
  const res = await handleParseOffer(offer(offerBody, { "x-parse-secret": parseSecret }), ok.deps);
  assertEquals(res.status, 200);
  assert(ok.f.writes.some((w) => w.table === "zeitview_jobs" && w.status === "offered" && w.source === "zeitview" && w.payout === 120));
});
Deno.test("parse-marketplace-offer: other senders are skipped, long fields are refused", async () => {
  const t = parseDeps();
  const skipped = await handleParseOffer(offer({ ...offerBody, from: "x@evil.example" }, { "x-parse-secret": parseSecret }), t.deps);
  assertEquals((await skipped.json()).skipped, "not a marketplace sender");
  for (const bad of [{ body: "x".repeat(50_001) }, { subject: "s".repeat(501) }, { gmail_id: "g".repeat(101) }, { from: 5 }]) {
    assertEquals((await handleParseOffer(offer({ ...offerBody, ...bad }, { "x-parse-secret": parseSecret }), parseDeps().deps)).status, 400);
  }
});

Deno.test("mail: a reply address reaches Resend as reply_to, and only when given", async () => {
  const sent: Row[] = [];
  const fake = ((_u: string, init: RequestInit) => (sent.push(JSON.parse(String(init.body))), Promise.resolve(Response.json({ id: "x" })))) as unknown as typeof fetch;
  const { resendSender } = await import("./mail.ts");
  const send = resendSender("k", fake);
  await send({ from: "a@x.test", to: "b@x.test", subject: "s", html: "h", replyTo: "r@x.test" });
  await send({ from: "a@x.test", to: "b@x.test", subject: "s", html: "h" });
  assertEquals([sent[0].reply_to, "reply_to" in sent[1]], ["r@x.test", false]);
});

// ============================================================== real wiring: the deployed index.ts files
async function withNetwork<T>(extraEnv: Record<string, string>, fn: (seen: string[], resend: Row[]) => Promise<T>, row: Row | null = null): Promise<T> {
  const env = { SUPABASE_URL: "http://db.test", SUPABASE_SERVICE_ROLE_KEY: "service-key", SUPABASE_ANON_KEY: ANON, RESEND_API_KEY: "resend-key", ...extraEnv };
  const before = Object.keys(env).map((k) => [k, Deno.env.get(k)] as const), realFetch = globalThis.fetch, seen: string[] = [], resend: Row[] = [];
  const counters = new Map<string, number>();
  for (const [k, v] of Object.entries(env)) Deno.env.set(k, v);
  globalThis.fetch = (async (input: Request | URL | string, init?: RequestInit) => {
    const r = new Request(input, init), u = new URL(r.url);
    seen.push(`${u.hostname}${u.pathname}`);
    if (u.hostname === "api.resend.com") return (resend.push(await r.json()), Response.json({ id: "resend-id" }));
    if (u.hostname !== "db.test") throw new Error(`an outside API was called: ${u.hostname}`);
    if (u.pathname.endsWith("/rpc/take_rate_limit")) {
      const a = await r.json();
      const k = `${a.p_bucket}|${a.p_key}`, n = (counters.get(k) ?? 0) + 1;
      counters.set(k, n);
      return Response.json(n <= a.p_max);
    }
    if (u.pathname.endsWith("/rpc/take_rate_limit_w")) {
      const a = await r.json();
      const k = `${a.p_bucket}|${a.p_key}`, n = (counters.get(k) ?? 0) + 1;
      counters.set(k, n);
      return Response.json({ allowed: n <= a.p_max, window_start: HOUR1 });
    }
    if (u.pathname.endsWith("/rpc/release_rate_limit_at")) {
      const a = await r.json();
      const k = `${a.p_bucket}|${a.p_key}`;
      counters.set(k, Math.max((counters.get(k) ?? 0) - 1, 0));
      return new Response(null, { status: 204 });
    }
    if (u.pathname.endsWith("/rest/v1/quote_requests") && r.method === "GET") return row ? Response.json(row) : new Response(null, { status: 406 });
    if (u.pathname.endsWith("/rest/v1/quote_requests") && r.method === "POST") return Response.json({ id: ID }, { status: 201 });
    if (u.pathname.endsWith("/rest/v1/zeitview_jobs")) return r.method === "POST" ? Response.json({ id: ID, source: "zeitview" }, { status: 201 }) : new Response(null, { status: 406 });
    if (u.pathname.endsWith("/rest/v1/notifications")) return new Response(null, { status: 201 });
    if (u.pathname.includes("/functions/v1/")) return Response.json({ ok: true });
    return Response.json([], { status: 200 });
  }) as typeof fetch;
  try {
    return await fn(seen, resend);
  } finally {
    globalThis.fetch = realFetch;
    for (const [k, v] of before) v === undefined ? Deno.env.delete(k) : Deno.env.set(k, v);
  }
}
const handlerOf = (slug: string) => served.get(slug)!;

Deno.test("real wiring quote-confirmation-email: the Sentinel site's request (public key) mails the saved row's address with fixed text; a hostile body cannot redirect it", async () => {
  const h = handlerOf("quote-confirmation-email");
  await withNetwork({}, async (_seen, resend) => {
    const own = await h(conf(sentinelBody));
    assertEquals(own.status, 200);
    const evil = await h(conf({ request_id: ID2, email: VICTIM, name: XSS, description: XSS }, quoteRequestHeaders));
    assertEquals((await evil.json()).sent, false); // the stub answers with the same saved row: already confirmed, so nothing more goes out
    assertEquals(resend.map((m) => m.to), [["customer@example.com"]]); // and never the address in the body
    assertFalse(/<img src=x|victim@/.test(JSON.stringify(resend)));
  }, { id: ID, email: "customer@example.com", created_at: new Date().toISOString() });
  await withNetwork({}, async (_seen, resend) => {
    assertEquals((await h(conf(sentinelBody))).status, 404); // no such row
    assertEquals(resend.length, 0);
  }, null);
});
Deno.test("real wiring quote-request: a form post saves, mails the team, and the confirmation call carries only the row id", async () => {
  const h = handlerOf("quote-request");
  await withNetwork({}, async (seen, resend) => {
    const res = await h(qr(formBody));
    assertEquals(res.status, 200);
    assert(seen.includes("db.test/functions/v1/quote-confirmation-email"));
    assertEquals(resend.map((m) => m.to), [["info@faithandharmonyllc.com"]]);
  });
});
Deno.test("real wiring vapi-tool-handler: refused until VAPI_TOOL_SECRET is set, then only Vapi's secret", async () => {
  const h = handlerOf("vapi-tool-handler");
  const call = (headers: Record<string, string>) => h(vapi(toolBody([{ id: "p", name: "get_package_pricing", arguments: {} }]), headers));
  await withNetwork({}, async () => {
    assertEquals((await call({ "x-vapi-secret": SECRET })).status, 503);
    assertEquals((await call({ Authorization: `Bearer ${ANON}` })).status, 503);
  });
  await withNetwork({ VAPI_TOOL_SECRET: SECRET }, async () => {
    assertEquals((await call({ Authorization: `Bearer ${ANON}`, apikey: ANON })).status, 401);
    assertEquals((await call({})).status, 401);
    assertEquals((await call({ "x-vapi-secret": SECRET })).status, 200);
  });
});
Deno.test("real wiring parse-marketplace-offer: refused until MARKETPLACE_PARSE_SECRET is set, then only that secret", async () => {
  const h = handlerOf("parse-marketplace-offer");
  await withNetwork({}, async (seen) => {
    assertEquals((await h(offer(offerBody, { "x-parse-secret": "anything" }))).status, 503);
    assertFalse(seen.some((s) => s.includes("zeitview_jobs")));
  });
  await withNetwork({ MARKETPLACE_PARSE_SECRET: parseSecret }, async () => {
    assertEquals((await h(offer(offerBody))).status, 401);
    assertEquals((await h(offer(offerBody, { "x-parse-secret": parseSecret }))).status, 200);
  });
});
