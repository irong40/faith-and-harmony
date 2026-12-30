// Process Drip Edge Function
//
// Called on a cron schedule by n8n (WF7).
// Queries scheduled_emails for pending emails due now,
// resolves the template, sends via Resend with tracking pixel,
// and updates the row status.
//
// Auto-skips emails if the lead status has changed to 'client'
// (for outreach sequences only) or if the lead email is missing.
//
// Auth: a service-level key in the Authorization header (n8n WF7 sends it). Checked
// before any database read or mail; see guards.ts. Anything else gets 401.
// Method: POST only
//
// The pure helpers and handleDrip live here so tests can import them without starting a
// server. index.ts is the thin entry point that wires the real database, Resend and key.

import type { Authorize } from '../_shared/caller_auth.ts';
import { BAD_RECIPIENT_REASON, isSingleAddress } from './guards.ts';
import { getTemplate, subjectLine } from './templates.ts';
import type { BrandConfig, TemplateContext } from './templates.ts';

// deno-lint-ignore no-explicit-any
export type Db = any;

/** What Resend's SDK returns for one send: an error object, or a result with an id. */
export interface SendResult {
  data?: { id?: string } | null;
  error?: { message: string } | null;
}
export interface OutgoingMail {
  from: string;
  to: string[];
  reply_to: string;
  subject: string;
  html: string;
}
export interface DripDeps {
  db: Db;
  authorize: Authorize;
  /** null when RESEND_API_KEY is not configured. */
  send: ((mail: OutgoingMail, idempotencyKey: string) => Promise<SendResult>) | null;
  now: () => Date;
  supabaseUrl: string;
}

const corsHeaders: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

export const BATCH_LIMIT = 20;

/**
 * Retry rules. A bad day must never close real mail for good.
 *
 * - A failure that would hit every row (Resend down, the sending domain refused, a key,
 *   a rate limit, a database error, the opt-out list unreadable) is never counted
 *   against a row. The row is put back to pending and waits, however long that takes.
 * - A refused send is counted against its row only when something else was mailed
 *   successfully in the same run (proof the service works, so this row is the problem)
 *   and the error is not of a kind that hits everyone. A template that throws for one
 *   row is counted at once.
 * - A row is closed (skipped, with a reason that starts "Send failed" so the office
 *   watchdog sees it) only after MAX_ATTEMPTS counted failures AND at least
 *   MIN_GIVE_UP_MS since the first counted one.
 * - Rows that failed go to the back of the queue (last_failed_at), so 20 bad rows
 *   cannot keep the good ones out of the batch.
 */
export const MAX_ATTEMPTS = 5;
export const MAY_HAVE_BEEN_SENT_LATE =
  'Send failed, may have been sent: no answer from Resend on the first try and its 24 hour retry window has passed. Check Resend before queueing it again';
const MAY_HAVE_BEEN_SENT_CONFLICT =
  'Send failed, may have been sent: Resend says this send was already made with different content. Check Resend before queueing it again';
export const MIN_GIVE_UP_MS = 3 * 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Every mail is sent with an Idempotency-Key. Resend's documentation: "Idempotency keys are
 * kept in the system for 24 hours" (https://resend.com/docs/dashboard/emails/idempotency-keys),
 * up to 256 characters; the same key with a different body answers 409. A retry of a send whose
 * answer was lost is therefore safe only inside that window and only with an identical mail.
 * The key is the row id plus the tracking id, and a retry reuses the same tracking row, so the
 * body (which holds the tracking pixel) is identical. A retry later than RETRY_WINDOW_MS after
 * the first uncertain attempt is not made: the row is closed "may have been sent".
 */
export const RETRY_WINDOW_MS = 23 * 60 * 60 * 1000;

export function idempotencyKey(rowId: string, trackingId: string): string {
  return `drip-${rowId}-${trackingId}`.slice(0, 256);
}

/** The connection was never made (refused, no route, DNS): the request cannot have reached Resend. */
export function isConnectFailure(err: unknown): boolean {
  const text = `${err instanceof Error ? err.name + ' ' + err.message : String(err ?? '')} ${String((err as { cause?: unknown })?.cause ?? '')}`;
  return /(tcp connect error|connection refused|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|dns error|failed to lookup|no route to host|network is unreachable|ENETUNREACH|error trying to connect)/i.test(text);
}

/** Marker the tracking row body starts with; the database only allows an empty lead for it. */
export const TRACKING_BODY_MARKER = '[drip-v2]';

/**
 * A mail whose wording is tied to the date ("about a week since", "about a month since")
 * is not sent once it is this many days past its due time: it is closed with a visible
 * reason instead. Keyed by sequence type, then step.
 */
export const MAX_LATE_DAYS: Record<string, Record<number, number>> = {
  post_delivery: { 2: 3, 4: 10 },
};

/** Cold outreach and the promotional post-delivery steps get the opt-out gate and link. */
export const MARKETING_SEQUENCES = new Set(['outreach_drip', 'outreach_construction']);
/**
 * Post-delivery step 2 asks how the job went and step 4 offers another flight. Both are
 * sent only to addresses that have not opted out, and carry an unsubscribe link.
 */
export const MARKETING_STEPS: Record<string, number[]> = { post_delivery: [2, 4] };

export function isMarketingSend(sequenceType: string, step: number): boolean {
  return MARKETING_SEQUENCES.has(sequenceType) || (MARKETING_STEPS[sequenceType] ?? []).includes(step);
}

/** One key per address: the suppression table is keyed by the plain text address. */
export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/** One line, at most 150 characters, safe to store as a reason. */
function reasonText(value: unknown): string {
  const raw = value instanceof Error ? value.message : String(value ?? '');
  return subjectLine(raw).slice(0, 150);
}

/** The database says a column this function writes is not there yet (migration not applied). */
function isMissingColumn(err: { message?: string } | null | undefined): boolean {
  const m = String(err?.message ?? '');
  return /(attempt_count|first_failed_at|last_failed_at|closed_at)/.test(m) &&
    /(does not exist|schema cache|could not find)/i.test(m);
}

/** Resend errors that say nothing about one row: they would hit every mail. */
export function isSystemicSendError(err: { message?: string; name?: string; statusCode?: number } | null | undefined): boolean {
  if (!err) return true;
  const code = Number(err.statusCode);
  if (code === 401 || code === 403 || code === 429 || code >= 500) return true;
  const text = `${err.name ?? ''} ${err.message ?? ''}`;
  return /(rate.?limit|quota|api.?key|domain|not verified|unauthori[sz]ed|forbidden|application_error|internal_server|security_error|timeout|network|fetch failed|service unavailable)/i.test(text);
}

interface DueRow { id: string; attempt_count?: unknown; first_failed_at?: unknown; scheduled_for?: unknown }

/**
 * Update a due row. If the database does not have the new columns yet, repeat the write
 * without them (the old behaviour); any other error is returned to the caller, never hidden.
 */
async function writeRow(
  db: Db,
  id: string,
  from: 'pending' | 'sent',
  core: Record<string, unknown>,
  extra: Record<string, unknown>,
): Promise<string | null> {
  const write = (payload: Record<string, unknown>) =>
    db.from('scheduled_emails').update(payload).eq('id', id).eq('status', from);
  let { error } = await write({ ...core, ...extra });
  if (error && isMissingColumn(error)) ({ error } = await write(core));
  return error ? String(error.message ?? error) : null;
}

/**
 * Put a row back to pending without counting anything against it. `from` is the status it
 * has now ('sent' after the claim, 'pending' before it). Returns an error text if the row
 * could not be updated.
 */
async function holdRow(db: Db, row: DueRow, from: 'pending' | 'sent', reason: string, now: Date): Promise<string | null> {
  const core: Record<string, unknown> = { status: 'pending', skip_reason: `Send failed (will retry): ${reasonText(reason)}` };
  if (from === 'sent') Object.assign(core, { sent_at: null, email_tracking_id: null });
  return await writeRow(db, row.id, from, core, { last_failed_at: now.toISOString() });
}

/**
 * Count one failure against a row that is pending now. Closes it only after MAX_ATTEMPTS
 * counted failures spread over at least MIN_GIVE_UP_MS. Returns whether it closed, and an
 * error text if the update failed.
 */
async function countFailure(db: Db, row: DueRow, error: unknown, now: Date): Promise<{ closed: boolean; error: string | null }> {
  const attempts = (Number(row.attempt_count) || 0) + 1;
  const firstIso = typeof row.first_failed_at === 'string' && row.first_failed_at ? row.first_failed_at : now.toISOString();
  const age = now.getTime() - Date.parse(firstIso);
  const closed = attempts >= MAX_ATTEMPTS && age >= MIN_GIVE_UP_MS;
  const reason = reasonText(error);
  const counters = { attempt_count: attempts, first_failed_at: firstIso, last_failed_at: now.toISOString() };
  if (closed) {
    const days = Math.max(1, Math.floor(age / DAY_MS));
    const core = { status: 'skipped', skip_reason: `Send failed, gave up after ${attempts} attempts over ${days} days. Last error: ${reason}` };
    // Without the new columns the age cannot be known, so the row is not closed.
    const err = await writeRow(db, row.id, 'pending', core, { ...counters, closed_at: now.toISOString() });
    return { closed: true, error: err };
  }
  const core = { skip_reason: `Send failed (will retry, attempt ${attempts} of ${MAX_ATTEMPTS}): ${reason}` };
  const err = await writeRow(db, row.id, 'pending', core, counters);
  return { closed: false, error: err };
}

/** A post_delivery row too late for its wording, or null. */
export function lateReason(sequenceType: string, step: number, scheduledFor: unknown, now: Date): string | null {
  const limit = MAX_LATE_DAYS[sequenceType]?.[step];
  if (limit === undefined) return null;
  const due = Date.parse(String(scheduledFor ?? ''));
  if (!Number.isFinite(due)) return null;
  const late = now.getTime() - due;
  const lateDays = Math.floor(late / DAY_MS);
  return late > limit * DAY_MS
    ? `Send failed, too late to send: due ${lateDays} days ago, wording no longer fits (limit ${limit} days)`
    : null;
}

/** Cold outreach sequences: stop when the lead converts or says not interested. */
export const OUTREACH_SEQUENCES = new Set(['outreach_drip', 'outreach_construction']);

/** Determine if a scheduled email should be skipped. Returns skip reason or null. */
export function shouldSkipEmail(
  sequenceType: string,
  leadStatus: string | null,
  hasNotInterestedLog: boolean,
): string | null {
  if (OUTREACH_SEQUENCES.has(sequenceType) && leadStatus === 'client') {
    return 'Lead already converted to client';
  }
  if (OUTREACH_SEQUENCES.has(sequenceType) && hasNotInterestedLog) {
    return 'Lead marked not interested';
  }
  return null;
}

/** Inject a 1x1 tracking pixel before </body>. */
export function injectTrackingPixel(html: string, trackingId: string, supabaseUrl: string): string {
  const pixelUrl = `${supabaseUrl}/functions/v1/track-email?t=${trackingId}&a=open`;
  return html.replace(
    '</body>',
    `<img src="${pixelUrl}" width="1" height="1" style="display:none;" alt="" /></body>`,
  );
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

export async function handleDrip(req: Request, deps: DripDeps): Promise<Response> {
  if (req.method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    // Caller check first: nothing below reads the database or sends mail for a
    // request that does not carry a service-level key.
    let caller;
    try {
      caller = await deps.authorize(req);
    } catch (_e) {
      return json({ error: 'caller check failed' }, 401);
    }
    if (!caller.ok) {
      console.error(`process-drip: refused ${caller.status ?? 401}: ${caller.reason ?? 'not allowed'}`);
      return json({ error: caller.reason ?? 'not allowed' }, caller.status ?? 401);
    }

    if (req.method !== 'POST') {
      return json({ error: 'POST only' }, 405);
    }

    const supabaseUrl = deps.supabaseUrl;
    if (!deps.send) {
      return json({ error: 'RESEND_API_KEY not configured' }, 500);
    }
    const supabase = deps.db;
    const send = deps.send;

    // Fetch due emails. Rows that failed most recently go last (last_failed_at), so a few bad
    // rows cannot keep the others out of the batch. Before the migration the column is not
    // there; the fetch then falls back to the plain due-date order.
    const fetchDue = (withFailOrder: boolean) => {
      let q = supabase
        .from('scheduled_emails')
        .select('*')
        .eq('status', 'pending')
        .lte('scheduled_for', deps.now().toISOString());
      if (withFailOrder) q = q.order('last_failed_at', { ascending: true, nullsFirst: true });
      return q.order('scheduled_for', { ascending: true }).limit(BATCH_LIMIT);
    };
    let { data: dueEmails, error: fetchError } = await fetchDue(true);
    if (fetchError && isMissingColumn(fetchError)) ({ data: dueEmails, error: fetchError } = await fetchDue(false));

    if (fetchError) {
      console.error('Failed to fetch due emails:', fetchError);
      return json({ error: fetchError.message }, 500);
    }

    if (!dueEmails || dueEmails.length === 0) {
      return json({ processed: 0, message: 'No emails due' });
    }

    console.log(`Processing ${dueEmails.length} due emails`);

    // Resolve brand config (use SAI brand for all drip emails)
    const { data: brandRow } = await supabase
      .from('brands')
      .select('company_name, tagline, color_primary, color_accent, color_cta, color_light, from_email, reply_to')
      .eq('slug', 'sai')
      .maybeSingle();

    const brand: BrandConfig = {
      navy: brandRow?.color_primary ?? '#1C1C1C',
      sky: brandRow?.color_cta ?? '#FF6B35',
      accent: brandRow?.color_accent ?? '#FF6B35',
      light: brandRow?.color_light ?? '#F5F5F0',
      companyName: brandRow?.company_name ?? 'Sentinel Aerial Inspections',
      tagline: brandRow?.tagline ?? 'Professional Drone Services',
      fromEmail: brandRow?.from_email ?? 'info@faithandharmonyllc.com',
      replyTo: brandRow?.reply_to ?? 'info@faithandharmonyllc.com',
      phone: '757.843.8772',
      website: 'sentinelaerialinspections.com',
      // Source of truth: cowork-context/business-facts.md. Required in every
      // commercial email by CAN-SPAM 15 U.S.C. 7704(a)(5)(A)(iii).
      postalAddress: '4221 Quailshire Ct, Chesapeake, VA 23321-3196',
    };

    // Sequences that are commercial marketing mail. These MUST carry a working
    // opt-out link and must honor the suppression list. Transactional sequences
    // (post-delivery service mail to a paying client) are not marketing.

    const results = { sent: 0, skipped: 0, failed: 0, errors: [] as string[] };
    // Refused sends that may be this row's own fault; counted after the loop if the run mailed anything.
    const deferred: Array<{ row: DueRow; error: { message?: string; name?: string; statusCode?: number } }> = [];
    const now = deps.now();

    for (const email of dueEmails) {
      try {
        // The recipient comes from a saved row, which a stranger may have shaped
        // (the enroll trigger copies it from a job). Mail goes to exactly one valid
        // address or not at all. A bad row is closed for good (skipped, with a
        // reason that does not repeat the address) so it is not retried every run,
        // and the rest of the batch carries on.
        if (!isSingleAddress(email.recipient_email)) {
          const { error: skipError } = await supabase
            .from('scheduled_emails')
            .update({ status: 'skipped', skip_reason: BAD_RECIPIENT_REASON })
            .eq('id', email.id)
            .eq('status', 'pending');
          if (skipError) {
            console.error(`Could not close bad-recipient row ${email.id}:`, skipError.message);
            results.failed++;
            results.errors.push(`Bad recipient on ${email.id}; could not mark it skipped`);
          } else {
            console.error(`Skipped ${email.id}: ${BAD_RECIPIENT_REASON}`);
            results.skipped++;
          }
          continue;
        }

        // Wording tied to a date ("about a week since") must not go out weeks late, for
        // example after a long outage. Close it with a reason the office watchdog shows.
        const tooLate = lateReason(email.sequence_type, email.sequence_step, email.scheduled_for, now);
        if (tooLate) {
          const err = await writeRow(supabase, email.id, 'pending',
            { status: 'skipped', skip_reason: tooLate }, { closed_at: now.toISOString() });
          if (err) {
            results.failed++;
            results.errors.push(`Too-late row ${email.id} could not be closed: ${err}`);
          } else {
            console.error(`Closed ${email.id}: ${tooLate}`);
            results.skipped++;
          }
          continue;
        }

        // Check if lead still qualifies for this sequence
        if (email.lead_id) {
          const { data: lead } = await supabase
            .from('drone_leads')
            .select('status, email')
            .eq('id', email.lead_id)
            .single();

          // Check outreach_log for not_interested outcome
          const { data: notInterested } = await supabase
            .from('outreach_log')
            .select('id')
            .eq('lead_id', email.lead_id)
            .eq('outcome', 'not_interested')
            .limit(1)
            .maybeSingle();

          const skipReason = shouldSkipEmail(
            email.sequence_type,
            lead?.status ?? null,
            !!notInterested,
          );

          if (skipReason) {
            await supabase
              .from('scheduled_emails')
              .update({ status: 'skipped', skip_reason: skipReason })
              .eq('id', email.id);
            results.skipped++;
            continue;
          }
        }

        // Opt-out gate. A suppressed address must never receive another
        // commercial email, and a marketing send must carry an opt-out link, so
        // both are resolved from the same row before anything is built.
        let unsubscribeUrl: string | undefined;
        const isMarketing = isMarketingSend(email.sequence_type, email.sequence_step);
        const optOutKey = normalizeEmail(String(email.recipient_email));

        if (isMarketing) {
          // Upsert gives this address a stable token on first contact and
          // returns the existing one afterwards.
          const { error: upsertError } = await supabase
            .from('email_suppressions')
            .upsert(
              { email: optOutKey, source: `drip:${email.sequence_type}` },
              { onConflict: 'email', ignoreDuplicates: true },
            );

          if (upsertError) {
            console.error(`Suppression upsert failed for ${email.id}:`, upsertError);
          }

          const { data: suppression, error: suppressionError } = await supabase
            .from('email_suppressions')
            .select('token, suppressed_at')
            .eq('email', optOutKey)
            .maybeSingle();

          // Fail CLOSED. If the opt-out state cannot be read, or no token
          // exists, do not send: an unverifiable opt-out state and a marketing
          // email with no working unsubscribe link are both worse than a delay.
          if (suppressionError || !suppression?.token) {
            console.error(
              `Opt-out state unreadable for ${email.id} (${email.recipient_email}) — holding, not sending:`,
              suppressionError,
            );
            // A database fault hits every row: hold, never count against this row.
            await holdRow(supabase, email, 'pending', 'Opt-out state unreadable', now);
            results.failed++;
            results.errors.push('Opt-out state unreadable; held as pending');
            continue;
          }

          if (suppression.suppressed_at) {
            await supabase
              .from('scheduled_emails')
              .update({ status: 'skipped', skip_reason: 'Recipient unsubscribed' })
              .eq('id', email.id);
            console.log(`Suppressed ${email.recipient_email}: unsubscribed`);
            results.skipped++;
            continue;
          }

          unsubscribeUrl =
            `${supabaseUrl}/functions/v1/email-unsubscribe?t=${suppression.token}`;
        }

        const brandForSend: BrandConfig = {
          ...brand,
          unsubscribeUrl,
          // A paying client's mail says why they got it; cold outreach keeps its own line.
          ...(unsubscribeUrl && !MARKETING_SEQUENCES.has(email.sequence_type)
            ? { unsubscribeNote: 'You received this because we recently delivered work for you.' }
            : {}),
        };

        // Resolve template
        const templateCtx: TemplateContext = {
          recipient_name: email.recipient_name || '',
          recipient_email: email.recipient_email,
          lead_id: email.lead_id,
          context: email.context || {},
        };

        let template;
        try {
          template = getTemplate(email.sequence_type, email.sequence_step, templateCtx, brandForSend);
        } catch (templateErr) {
          // Deterministic and specific to this row: counted at once.
          console.error(`Template failed for ${email.id}:`, templateErr instanceof Error ? templateErr.message : 'error');
          const c = await countFailure(supabase, email, 'Template could not be built', now);
          results.failed++;
          results.errors.push(c.error ? `Template row ${email.id}: ${c.error}` : 'Template could not be built');
          continue;
        }
        if (!template) {
          await supabase
            .from('scheduled_emails')
            .update({ status: 'skipped', skip_reason: `No template for ${email.sequence_type} step ${email.sequence_step}` })
            .eq('id', email.id);
          results.skipped++;
          continue;
        }

        // Tracking record. A row that is pending but already points at a tracking row had a send
        // that may have gone out (the call threw after the mail could have been accepted). It is
        // retried with that same tracking row, so the mail and its Idempotency-Key are identical
        // and Resend will not mail twice, but only inside Resend's 24 hour memory of the key.
        let trackingRecord: { id: string; tracking_id: string };
        const resumed = Boolean(email.email_tracking_id);
        if (email.email_tracking_id) {
          const { data: earlier, error: earlierError } = await supabase
            .from('email_tracking')
            .select('id, tracking_id, created_at')
            .eq('id', email.email_tracking_id)
            .maybeSingle();
          if (earlierError) {
            await holdRow(supabase, email, 'pending', 'Earlier tracking row could not be read', now).catch(() => undefined);
            results.failed++;
            results.errors.push('Earlier tracking row could not be read; held');
            continue;
          }
          const age = earlier ? now.getTime() - Date.parse(String(earlier.created_at)) : Infinity;
          if (!earlier || !(age < RETRY_WINDOW_MS)) {
            const err = await writeRow(supabase, email.id, 'pending',
              { status: 'skipped', skip_reason: MAY_HAVE_BEEN_SENT_LATE }, { closed_at: now.toISOString() });
            if (err) { results.failed++; results.errors.push(`Row ${email.id} could not be closed: ${err}`); }
            else { console.error(`Closed ${email.id}: ${MAY_HAVE_BEEN_SENT_LATE}`); results.skipped++; }
            continue;
          }
          trackingRecord = { id: earlier.id, tracking_id: earlier.tracking_id };
          await supabase.from('email_tracking').update({ status: 'sending' }).eq('id', earlier.id);
        } else {
          const { data: created, error: trackingError } = await supabase
            .from('email_tracking')
            .insert({
              lead_id: email.lead_id,
              recipient_email: email.recipient_email,
              subject: template.subject,
              body: `${TRACKING_BODY_MARKER} ${email.sequence_type} step ${email.sequence_step}`,
              status: 'sending',
            })
            .select('id, tracking_id')
            .single();

          if (trackingError) {
            console.error(`Tracking record failed for ${email.id}:`, trackingError);
            await holdRow(supabase, email, 'pending', 'Tracking record could not be saved', now);
            results.failed++;
            results.errors.push(`Tracking: ${trackingError.message}`);
            continue;
          }
          trackingRecord = created;
        }

        // Inject tracking pixel into HTML
        const htmlWithPixel = injectTrackingPixel(template.html, trackingRecord.tracking_id, supabaseUrl);

        // Idempotency guard: atomically claim the row (pending -> sent)
        // BEFORE sending. Only one run can win the conditional update, so an
        // overlapping cron invocation (or a retry racing a slow run) can never
        // double-send the same email. If the send fails below, the row is
        // reverted to 'pending' for retry.
        const { data: claimed, error: claimError } = await supabase
          .from('scheduled_emails')
          .update({
            status: 'sent',
            sent_at: deps.now().toISOString(),
            email_tracking_id: trackingRecord.id,
          })
          .eq('id', email.id)
          .eq('status', 'pending')
          .select('id');

        if (claimError) {
          console.error(`Claim failed for ${email.id} (will retry next run):`, claimError);
          await supabase
            .from('email_tracking')
            .update({ status: 'failed', error_message: `Claim failed: ${claimError.message}` })
            .eq('id', trackingRecord.id);
          await holdRow(supabase, email, 'pending', 'Claim could not be saved', now);
          results.failed++;
          results.errors.push(`Claim: ${claimError.message}`);
          continue;
        }

        if (!claimed || claimed.length === 0) {
          // Another run already claimed this row between fetch and now
          console.log(`Skipping ${email.id}: already claimed by a concurrent run`);
          await supabase
            .from('email_tracking')
            .update({ status: 'failed', error_message: 'Duplicate claim — row already processed by another run' })
            .eq('id', trackingRecord.id);
          results.skipped++;
          continue;
        }

        // Send via Resend. The call can throw (no connection, a timeout, an error page that is not
        // JSON). Then the mail may or may not have left; the row must not stay 'sent'.
        let emailError: { message?: string; name?: string; statusCode?: number } | null | undefined;
        try {
          const result = await send({
            from: `${subjectLine(brand.companyName)} <${brand.fromEmail}>`,
            to: [email.recipient_email],
            reply_to: brand.replyTo,
            subject: template.subject,
            html: htmlWithPixel,
          }, idempotencyKey(email.id, trackingRecord.tracking_id));
          emailError = result.error;
        } catch (thrown) {
          const why = reasonText(thrown);
          console.error(`Send threw for ${email.id}:`, thrown instanceof Error ? thrown.name : 'error');
          if (isConnectFailure(thrown) && !resumed) {
            // The request never reached Resend: an ordinary hold, retried for as long as it takes.
            await supabase.from('email_tracking').update({ status: 'failed', error_message: why }).eq('id', trackingRecord.id);
            const errText = await holdRow(supabase, email, 'sent', `No connection: ${why}`, now);
            if (errText) results.errors.push(`Revert: ${errText}`);
          } else {
            // May have been accepted. Keep the tracking row on the scheduled row and retry with the
            // same Idempotency-Key, inside Resend's 24 hours; after that the row is closed.
            await supabase.from('email_tracking').update({ status: 'unconfirmed', error_message: why }).eq('id', trackingRecord.id);
            const errText = await writeRow(supabase, email.id, 'sent',
              { status: 'pending', sent_at: null, skip_reason: `Send failed (will retry, may have been sent): ${why}` },
              { last_failed_at: now.toISOString() });
            if (errText) results.errors.push(`Revert: ${errText}`);
          }
          results.failed++;
          results.errors.push(`Send did not complete: ${why}`);
          continue;
        }

        if (emailError && (emailError.statusCode === 409 || emailError.name === 'invalid_idempotent_request')) {
          // Same key, different content: an earlier try was accepted. Do not send again.
          await supabase.from('email_tracking').update({ status: 'unconfirmed', error_message: 'Idempotency conflict' }).eq('id', trackingRecord.id);
          const err = await writeRow(supabase, email.id, 'sent', { status: 'skipped', skip_reason: MAY_HAVE_BEEN_SENT_CONFLICT }, { closed_at: now.toISOString() });
          results.failed++;
          results.errors.push(err ? `Row ${email.id} could not be closed: ${err}` : 'Send already made with different content; closed');
          continue;
        }

        if (emailError && resumed) {
          // An earlier try of this same mail may have been accepted. Keep its tracking row on the
          // scheduled row so the next try is identical (same key); the 23 hour window still applies.
          const why = reasonText(emailError.message ?? 'Send refused');
          await supabase.from('email_tracking').update({ status: 'unconfirmed', error_message: why }).eq('id', trackingRecord.id);
          const errText = await writeRow(supabase, email.id, 'sent',
            { status: 'pending', sent_at: null, skip_reason: `Send failed (will retry, may have been sent): ${why}` },
            { last_failed_at: now.toISOString() });
          if (errText) results.errors.push(`Revert: ${errText}`);
          results.failed++;
          results.errors.push(emailError.message ?? 'Send refused');
          continue;
        }

        if (emailError) {
          console.error(`Send failed for ${email.id}:`, emailError);

          await supabase
            .from('email_tracking')
            .update({ status: 'failed', error_message: emailError.message })
            .eq('id', trackingRecord.id);

          // Revert the claim to PENDING so a transient/config failure (e.g. an
          // unverified sending domain) retries on the next run instead of being
          // permanently lost. Only genuine skips (lead converted, no template)
          // are marked terminal 'skipped' above. The error is recorded for visibility.
          // Not counted yet: whether it is this row's fault is decided after the run.
          const revertErrorText = await holdRow(supabase, email, 'sent', emailError.message ?? 'Send refused', now);
          const revertError = revertErrorText ? { message: revertErrorText } : null;
          if (!revertError && !isSystemicSendError(emailError)) deferred.push({ row: email, error: emailError });

          if (revertError) {
            // Row is stuck 'sent' without a delivered email — fail loud so it
            // surfaces in logs; it will NOT be retried automatically.
            console.error(`CRITICAL: failed to revert ${email.id} to pending after send failure — email will not retry:`, revertError.message);
            results.errors.push(`Revert: ${revertError.message}`);
          }

          results.failed++;
          results.errors.push(emailError.message ?? 'Send refused');
          continue;
        }

        // Update tracking as sent. The scheduled_emails row was already marked
        // 'sent' by the claim above, so a failure here loses only tracking
        // fidelity — it can never cause a duplicate send.
        const { error: trackingSentError } = await supabase
          .from('email_tracking')
          .update({ status: 'sent' })
          .eq('id', trackingRecord.id);

        if (trackingSentError) {
          console.error(`Post-send tracking update failed for ${email.id} (email WAS sent):`, trackingSentError);
        }

        // Log outreach
        if (email.lead_id) {
          // The email WAS sent, so a failed log insert must not fail the run,
          // but it must be visible: outreach_log feeds the not_interested check
          // and the outreach reports.
          const { error: logError } = await supabase
            .from('outreach_log')
            .insert({
              lead_id: email.lead_id,
              contact_method: 'email',
              outcome: 'email_sent',
              notes: `[drip] ${email.sequence_type} step ${email.sequence_step}: "${template.subject}"`,
            });

          if (logError) {
            console.error(`outreach_log insert failed for ${email.id} (lead ${email.lead_id}, email WAS sent):`, logError);
            results.errors.push(`outreach_log: ${logError.message}`);
          }

          // Update lead status to 'contacted' if still 'new'
          if (OUTREACH_SEQUENCES.has(email.sequence_type) && email.sequence_step === 1) {
            await supabase
              .from('drone_leads')
              .update({ status: 'contacted' })
              .eq('id', email.lead_id)
              .eq('status', 'new');
          }
        }

        console.log(`Sent ${email.sequence_type}[${email.sequence_step}] to ${email.recipient_email}`);
        results.sent++;

      } catch (emailErr) {
        console.error(`Error processing email ${email.id}:`, emailErr);
        // An unexpected error says nothing certain about this row: hold it, do not count it.
        // (A row already claimed is 'sent' and the update, filtered on pending, leaves it alone.)
        await holdRow(supabase, email, 'pending', 'Unexpected error', now).catch(() => undefined);
        results.failed++;
        results.errors.push(emailErr instanceof Error ? emailErr.message : 'Unknown error');
      }
    }

    // Count refused sends against their rows only when this run mailed something: then the
    // service works and the refused row is the problem. In an all-failed run nothing is counted.
    if (results.sent > 0) {
      for (const { row, error } of deferred) {
        const c = await countFailure(supabase, row, error.message ?? 'Send refused', now);
        if (c.error) results.errors.push(`Attempt count for ${row.id} not saved: ${c.error}`);
        if (c.closed && !c.error) console.error(`Closed ${row.id} after repeated send failures`);
      }
    }

    console.log(`Drip processing complete: ${results.sent} sent, ${results.skipped} skipped, ${results.failed} failed`);

    return json({
      processed: dueEmails.length,
      ...results,
    });

  } catch (error) {
    console.error('process-drip error:', error);
    return json(
      { error: error instanceof Error ? error.message : 'Internal server error' },
      500,
    );
  }
}
