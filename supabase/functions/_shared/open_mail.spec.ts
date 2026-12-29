// Every function here used to mail anyone, for anyone. Each test acts as an
// attacker or as the real caller, against the real handler and a fake database.
import { assert, assertEquals, assertFalse, assertStringIncludes } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { makeAuthorizer } from "./caller_auth.ts";
import { esc, type Mail, resendSender, subjectLine } from "./mail.ts";
import { type ServiceDeps, serviceDeps } from "./service.ts";
import { handleNotificationEmail } from "../notification-email/handler.ts";
import { handleMessageNotification } from "../send-message-notification/handler.ts";
import { handleTrackedEmail } from "../send-tracked-email/handler.ts";
import { handleProposalEmail } from "../send-proposal-email/handler.ts";
import { handleProposalResponseEmail } from "../send-proposal-response-email/handler.ts";
import { handleServiceRequestEmails } from "../send-service-request-emails/handler.ts";

const NOW = new Date("2026-12-29T15:00:00Z");
const RECENT = "2026-12-29T14:55:00.123456+00:00";
const OLD = "2026-12-29T13:55:00+00:00"; // 65 minutes: just past the one hour limit
const ID = "11111111-1111-4111-8111-111111111111";
const TOKEN = "customer-token-0123456789";
const EVIL = "victim@example.com";
const XSS = `<img src=x onerror="a()">`;

// deno-lint-ignore no-explicit-any
type Row = Record<string, any>;
function fakeDb(tables: Record<string, Row[]>, writes: Row[] = []) {
  return {
    from(table: string) {
      const filters: [string, unknown][] = [];
      let columns = "";
      const hit = () => (tables[table] ?? []).find((r) => filters.every(([k, v]) => r[k] === v)) ?? null;
      // Like the real one: a column that was not selected is not returned.
      const pick = (r: Row | null, list = columns): Row | null =>
        r && Object.fromEntries(
          [...list.matchAll(/(\w+)(?:!inner)?(?:\(([^)]*)\))?/g)].map(([, c, nested]) => [c, nested ? pick(r[c], nested) : r[c]]),
        );
      const q = {
        select: (list = "") => (columns = list, q),
        eq: (k: string, v: unknown) => (filters.push([k, v]), q),
        insert: (row: Row) => (writes.push({ table, ...row }), q),
        update: (row: Row) => (writes.push({ table, ...row }), q),
        maybeSingle: () => Promise.resolve({ data: pick(hit()), error: null }),
        single: () => Promise.resolve({ data: { id: ID, tracking_id: "trk" }, error: null }),
        then: (ok: (v: unknown) => unknown) => Promise.resolve({ data: null, error: null }).then(ok),
      };
      return q;
    },
  };
}

function setup(tables: Record<string, Row[]> = {}, fail: boolean | string = false) {
  const mails: Mail[] = [], writes: Row[] = [];
  const deps: ServiceDeps = {
    db: fakeDb(tables, writes),
    authorize: makeAuthorizer({
      trustedKeys: ["service-key"],
      getUser: (jwt) =>
        Promise.resolve({ data: { user: ["admin", "pilot"].includes(jwt) ? { id: jwt } : null } }),
      isAdmin: (id) => Promise.resolve({ data: id === "admin" }),
    }),
    sendMail: (m) => fail === true || fail === m.to ? Promise.reject(new Error("refused")) : (mails.push(m), Promise.resolve("mail-id")),
    now: () => NOW,
  };
  return { deps, mails, writes };
}
const post = (body: unknown, token?: string, headers: Record<string, string> = {}) =>
  new Request("https://x.test/fn", {
    method: "POST",
    body: JSON.stringify(body),
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
  });

const proposalBody = {
  proposal: { proposal_number: "SAI-P-1", title: XSS, total: 1200, valid_until: "2027-01-15", approval_token: TOKEN },
  client: { name: "Client", email: "client@example.com" },
  deliverables: [{ name: "Report", description: XSS }],
};
const requestBody = {
  clientName: XSS, clientEmail: "client@example.com", clientPhone: "1", preferredContactMethod: "email",
  serviceName: "Roof", projectDescription: XSS, metadata: { roofType: XSS, [XSS]: "v" },
};
const messageBody = {
  type: "admin_reply", conversation_id: ID, sender_name: XSS, sender_email: EVIL, recipient_email: EVIL,
  content: XSS, subject: "Hi",
};
const trackedBody = { leadId: ID, recipientEmail: "lead@example.com", subject: "Hi", body: `one\n${XSS}` };
const conversations = [{ id: ID, customer_email: "customer@example.com" }];

const OURS = "info@faithandharmonyllc.com", SAI = "info@sentinelaerialinspections.com";
const gated = {
  "send-proposal-email": [handleProposalEmail, proposalBody, ["client@example.com", SAI]],
  "send-service-request-emails": [handleServiceRequestEmails, requestBody, ["client@example.com", OURS]],
  "send-message-notification": [handleMessageNotification, messageBody, ["customer@example.com"]],
  "send-tracked-email": [handleTrackedEmail, trackedBody, ["lead@example.com"]],
} as const;

for (const [name, [handler, body, recipients]] of Object.entries(gated)) {
  Deno.test(`${name}: no key, the public key, an empty key and a non-admin all send nothing`, async () => {
    for (const [token, status] of [[undefined, 401], ["public-anon-key", 401], [" ", 401], ["pilot", 403]] as const) {
      const t = setup({ conversations });
      assertEquals((await handler(post(body, token), t.deps)).status, status);
      assertEquals([t.mails.length, t.writes.length], [0, 0]);
    }
  });
  Deno.test(`${name}: an admin and the service key still work, and text is escaped`, async () => {
    for (const token of ["admin", "service-key"]) {
      const t = setup({ conversations });
      assertEquals((await handler(post(body, token), t.deps)).status, 200);
      assertEquals(t.mails.map((m) => m.to), [...recipients]);
      for (const m of t.mails) assertFalse(m.html.includes("<img src=x"));
    }
  });
  Deno.test(`${name}: a refused mail is reported as an error, not success`, async () => {
    assertEquals((await handler(post(body, "admin"), setup({ conversations }, true).deps)).status, 500);
  });
}

Deno.test("send-message-notification: a reply goes to the conversation's customer, not the address in the request", async () => {
  const t = setup({ conversations });
  await handleMessageNotification(post(messageBody, "admin"), t.deps);
  assertEquals(t.mails.map((m) => m.to), ["customer@example.com"]);
  assertEquals((await handleMessageNotification(post(messageBody, "admin"), setup().deps)).status, 404);
});
Deno.test("send-message-notification: message-api's new message alert goes to the company inbox", async () => {
  const t = setup();
  const res = await handleMessageNotification(post({ ...messageBody, type: "new_user_message" }, "service-key"), t.deps);
  assertEquals([res.status, t.mails[0].to], [200, "info@faithandharmonyllc.com"]);
});
Deno.test("send-proposal-email: the button never points at a foreign Origin", async () => {
  for (const [origin, want] of [
    ["https://evil.example", "https://www.faithandharmonyllc.com"],
    ["https://trestle.sentinelaerialinspections.com", "https://trestle.sentinelaerialinspections.com"],
  ]) {
    const t = setup();
    await handleProposalEmail(post(proposalBody, "admin", { origin }), t.deps);
    assertEquals(t.mails[0].to, "client@example.com");
    assertStringIncludes(t.mails[0].html, `href="${want}/proposal/${TOKEN}"`);
    assertFalse(t.mails[0].html.includes("evil.example"));
  }
});
Deno.test("send-tracked-email: a refused mail marks the tracking row failed and logs no outreach", async () => {
  const t = setup({}, true);
  await handleTrackedEmail(post(trackedBody, "admin"), t.deps);
  assert(t.writes.some((w) => w.status === "failed"));
  assertFalse(t.writes.some((w) => w.table === "outreach_log" || w.status === "sent"));
});

const alertRow = { id: ID, user_email: "info@faithandharmonyllc.com", type: "voice_order", title: `Order ${XSS}`, body: XSS, link: "/admin/missions", created_at: RECENT, send_email: true };
// Exactly what the live trigger sends: an EMPTY bearer key and the row's fields.
const fromTrigger = () => post({ ...alertRow, notification_id: ID }, undefined, { Authorization: "Bearer " });

Deno.test("notification-email: the trigger's call, which carries an empty key, still delivers", async () => {
  const t = setup({ notifications: [alertRow] });
  assertEquals((await handleNotificationEmail(fromTrigger(), t.deps)).status, 200);
  const [m] = t.mails;
  assertEquals([m.to, m.idempotencyKey], ["info@faithandharmonyllc.com", `notification/${ID}`]);
  assertStringIncludes(m.subject, "Voice Order Received");
  assertStringIncludes(m.html, 'href="https://faithandharmonyllc.com/admin/missions"');
  assertFalse(m.html.includes("<img src=x"));
});
Deno.test("notification-email: recipient and text in the request are ignored", async () => {
  const t = setup({ notifications: [alertRow] });
  await handleNotificationEmail(post({ notification_id: ID, user_email: EVIL, title: "PAY NOW", body: "PAY NOW" }), t.deps);
  assertEquals(t.mails[0].to, "info@faithandharmonyllc.com");
  assertFalse((t.mails[0].html + t.mails[0].subject).includes("PAY NOW"));
});
Deno.test("notification-email: no row, a bad id or an old row sends nothing", async () => {
  for (const [body, rows, status] of [
    [{ user_email: EVIL, title: "x" }, [alertRow], 400],
    [{ notification_id: "1 or 1=1" }, [alertRow], 400],
    [{ notification_id: ID }, [], 404],
    [{ notification_id: ID }, [{ ...alertRow, created_at: OLD }], 404],
  ] as const) {
    const t = setup({ notifications: [...rows] });
    assertEquals((await handleNotificationEmail(post(body), t.deps)).status, status);
    assertEquals(t.mails.length, 0);
  }
});
Deno.test("notification-email: a staff alert goes to the address on the row, and admin@ to the real inbox", async () => {
  for (const [user_email, want] of [["staff@example.com", "staff@example.com"], ["admin@faithandharmonyllc.com", OURS], [null, OURS]]) {
    const t = setup({ notifications: [{ ...alertRow, user_email }] });
    await handleNotificationEmail(fromTrigger(), t.deps);
    assertEquals(t.mails.map((m) => m.to), [want]);
  }
});
Deno.test("notification-email: a row marked send_email=false is not mailed, and a null body is a 400", async () => {
  const t = setup({ notifications: [{ ...alertRow, send_email: false }] });
  assertEquals((await handleNotificationEmail(fromTrigger(), t.deps)).status, 200);
  assertEquals((await handleNotificationEmail(post(null), t.deps)).status, 400);
  assertEquals(t.mails.length, 0);
});
Deno.test("notification-email: a link cannot break out of its attribute", async () => {
  const t = setup({ notifications: [{ ...alertRow, link: `/x"${XSS}` }] });
  await handleNotificationEmail(fromTrigger(), t.deps);
  assertFalse(/\/x"|<img src=x/.test(t.mails[0].html));
});
Deno.test("send-tracked-email: a sent mail is marked sent and logged as outreach", async () => {
  const t = setup();
  await handleTrackedEmail(post(trackedBody, "admin"), t.deps);
  assert(t.writes.some((w) => w.table === "email_tracking" && w.status === "sent"));
  assert(t.writes.some((w) => w.table === "outreach_log"));
});
Deno.test("notification-email: a link that leaves our site is dropped", async () => {
  for (const link of ["//evil.example", ".evil.example", "/\\evil.example", "@evil.example", null]) {
    const t = setup({ notifications: [{ ...alertRow, link }] });
    await handleNotificationEmail(fromTrigger(), t.deps);
    assertFalse(t.mails[0].html.includes("View Details"), String(link));
  }
});

const saved = { id: ID, approval_token: TOKEN, proposal_number: "SAI-P-1", title: XSS, total: 1200, status: "approved", customer_notes: XSS, updated_at: RECENT, service_requests: { client_name: XSS, client_email: "client@example.com" } };
Deno.test("send-proposal-response-email: everything comes from the saved proposal", async () => {
  // Both the old page's request shape and a bare token.
  for (const body of [{ token: TOKEN }, { action: "declined", proposal: { approval_token: TOKEN, title: "PAY NOW" }, client: { name: "x", email: EVIL }, customerNotes: "PAY NOW" }]) {
    const t = setup({ proposals: [saved] });
    assertEquals((await handleProposalResponseEmail(post(body), t.deps)).status, 200);
    assertEquals(t.mails.map((m) => m.to), ["info@sentinelaerialinspections.com", "client@example.com"]);
    assertStringIncludes(t.mails[1].subject, "Has Been Approved");
    const key = `proposal-response/${ID}/approved/${RECENT}`;
    assertEquals(t.mails.map((m) => m.idempotencyKey), [`${key}/admin`, `${key}/client`]);
    for (const m of t.mails) {
      assertFalse(/PAY NOW|<img src=x/.test(m.html + m.subject));
    }
  }
});
Deno.test("send-proposal-response-email: a wrong token, no response yet or an old response sends nothing", async () => {
  for (const [body, row, status] of [
    [{ client: { email: EVIL } }, saved, 400],
    [{ token: "wrong-token-0123456789" }, saved, 404],
    [{ token: TOKEN }, { ...saved, status: "sent" }, 404],
    [{ token: TOKEN }, { ...saved, updated_at: OLD }, 404],
  ] as const) {
    const t = setup({ proposals: [row] });
    assertEquals((await handleProposalResponseEmail(post(body), t.deps)).status, status);
    assertEquals(t.mails.length, 0);
  }
});

Deno.test("send-proposal-response-email: a decline carries the notes, an approval does not carry old ones", async () => {
  for (const [status, shown] of [["declined", true], ["revision_requested", true], ["approved", false]] as const) {
    const t = setup({ proposals: [{ ...saved, status, customer_notes: `price too high ${XSS}` }] });
    await handleProposalResponseEmail(post({ token: TOKEN }), t.deps);
    assertEquals(t.mails[0].html.includes("price too high"), shown, status);
    for (const m of t.mails) assertFalse(m.html.includes("<img src=x"), status);
  }
});

Deno.test("one refused mail never blocks the other", async () => {
  // Client address refused: our new-request alert still arrives, and the caller is told.
  let t = setup({}, "client@example.com");
  assertEquals((await handleServiceRequestEmails(post(requestBody, "admin"), t.deps)).status, 500);
  assertEquals(t.mails.map((m) => m.to), [OURS]);
  // Our copy refused: the client still gets the confirmation.
  t = setup({ proposals: [saved] }, SAI);
  assertEquals((await handleProposalResponseEmail(post({ token: TOKEN }), t.deps)).status, 500);
  assertEquals(t.mails.map((m) => m.to), ["client@example.com"]);
  // Proposal delivered, our copy refused: success, so nobody sends the client a second one.
  t = setup({}, SAI);
  assertEquals((await handleProposalEmail(post(proposalBody, "admin"), t.deps)).status, 200);
  assertEquals(t.mails.map((m) => m.to), ["client@example.com"]);
  // Client refused: an error, and no "Proposal Sent" copy to us.
  t = setup({}, "client@example.com");
  assertEquals((await handleProposalEmail(post(proposalBody, "admin"), t.deps)).status, 500);
  assertEquals(t.mails.length, 0);
});

Deno.test("real wiring: only the service key and an admin pass, never the public key", async () => {
  const env = { SUPABASE_URL: "http://db.test", SUPABASE_SERVICE_ROLE_KEY: "service-key", SUPABASE_ANON_KEY: "public-anon-key" };
  const before = Object.keys(env).map((k) => [k, Deno.env.get(k)] as const), realFetch = globalThis.fetch;
  const roles: unknown[] = [];
  for (const [k, v] of Object.entries(env)) Deno.env.set(k, v);
  globalThis.fetch = (async (input: Request | URL | string, init?: RequestInit) => {
    const r = new Request(input, init), jwt = r.headers.get("authorization")?.replace("Bearer ", "");
    if (r.url.includes("/auth/v1/user")) {
      return ["admin", "pilot"].includes(jwt!) ? Response.json({ id: jwt }) : Response.json({ msg: "bad" }, { status: 401 });
    }
    const args = await r.json();
    roles.push(args._role);
    // A pilot really does hold the pilot role, so asking for the wrong role lets them in.
    return Response.json(args._role === args._user_id);
  }) as typeof fetch;
  try {
    const { authorize } = serviceDeps();
    const got = [];
    for (const token of ["service-key", "admin", "pilot", "public-anon-key", undefined]) {
      const r = await authorize(post({}, token));
      got.push(r.ok ? 200 : r.status);
    }
    assertEquals(got, [200, 200, 403, 401, 401]);
    assertEquals(roles, ["admin", "admin"]);
  } finally {
    globalThis.fetch = realFetch;
    for (const [k, v] of before) v === undefined ? Deno.env.delete(k) : Deno.env.set(k, v);
  }
});

Deno.test("resendSender: sends the idempotency key and throws when Resend refuses", async () => {
  let seen: Request | undefined;
  const reply = (status: number, body: unknown) =>
    ((url: string, init: RequestInit) => {
      seen = new Request(url, init);
      return Promise.resolve(new Response(JSON.stringify(body), { status }));
    }) as unknown as typeof fetch;
  const mail = { from: "a", to: "b", subject: "s", html: "h", idempotencyKey: "k/1" };
  assertEquals(await resendSender("key", reply(200, { id: "abc" }))(mail), "abc");
  assertEquals(seen!.headers.get("Idempotency-Key"), "k/1");
  assertEquals((await seen!.json()).to, ["b"]);
  const empty = reply(200, {});
  for (const bad of [reply(422, { name: "validation_error", message: "Invalid `to` field" }), empty]) {
    let error = "";
    await resendSender("key", bad)(mail).catch((e) => (error = e.message));
    assertStringIncludes(error, "Resend refused the mail");
    if (bad !== empty) assertStringIncludes(error, "validation_error: Invalid `to` field");
  }
});
Deno.test("text helpers", () => {
  assertEquals(esc(`<a href="x">'&`), "&lt;a href=&quot;x&quot;&gt;&#39;&amp;");
  assertEquals(esc(null), "");
  assertEquals(subjectLine("a\r\nBcc: x"), "a Bcc: x");
});
