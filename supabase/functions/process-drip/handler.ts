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
  send: ((mail: OutgoingMail) => Promise<SendResult>) | null;
  now: () => Date;
  supabaseUrl: string;
}

const corsHeaders: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

export const BATCH_LIMIT = 20;

/**
 * A row that fails to send is tried again on the next run, up to this many failed
 * attempts in all (runs are two hours apart in business hours). After that it is closed
 * as skipped with a reason, so a row that always fails cannot sit in the batch forever
 * (BATCH_LIMIT rows that always fail would block all other mail).
 */
export const MAX_ATTEMPTS = 5;

/** One line, at most 150 characters, safe to store as a reason. */
function reasonText(value: unknown): string {
  const raw = value instanceof Error ? value.message : String(value ?? '');
  return subjectLine(raw).slice(0, 150);
}

/**
 * Count one failed attempt on a due row. Below MAX_ATTEMPTS the row goes back to pending
 * (live behaviour), with the count and the last error. At MAX_ATTEMPTS it is closed as
 * skipped with a reason. `from` is the status the row has now: 'sent' after the claim,
 * 'pending' before it. If the table has no attempt_count column yet (this function
 * deployed before the migration), the update is repeated without it, which is exactly
 * what the previous version did. Returns the error text when the row could not be updated.
 */
async function recordFailure(
  db: Db,
  row: { id: string; attempt_count?: unknown },
  from: 'pending' | 'sent',
  error: unknown,
): Promise<{ gaveUp: boolean; updateError: string | null }> {
  const attempts = (Number(row.attempt_count) || 0) + 1;
  const gaveUp = attempts >= MAX_ATTEMPTS;
  const reason = reasonText(error);
  const base: Record<string, unknown> = gaveUp
    ? { status: 'skipped', skip_reason: `Gave up after ${attempts} failed attempts. Last error: ${reason}` }
    : { status: 'pending', skip_reason: `Send failed (will retry, attempt ${attempts} of ${MAX_ATTEMPTS}): ${reason}` };
  if (from === 'sent') Object.assign(base, { sent_at: null, email_tracking_id: null });
  const write = (payload: Record<string, unknown>) =>
    db.from('scheduled_emails').update(payload).eq('id', row.id).eq('status', from);
  let { error: updateError } = await write({ ...base, attempt_count: attempts });
  if (updateError) ({ error: updateError } = await write(base));
  return { gaveUp, updateError: updateError ? String(updateError.message ?? updateError) : null };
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

    // Fetch due emails
    const { data: dueEmails, error: fetchError } = await supabase
      .from('scheduled_emails')
      .select('*')
      .eq('status', 'pending')
      .lte('scheduled_for', deps.now().toISOString())
      .order('scheduled_for', { ascending: true })
      .limit(BATCH_LIMIT);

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
    const MARKETING_SEQUENCES = new Set(['outreach_drip', 'outreach_construction']);

    const results = { sent: 0, skipped: 0, failed: 0, errors: [] as string[] };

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
        const isMarketing = MARKETING_SEQUENCES.has(email.sequence_type);

        if (isMarketing) {
          // Upsert gives this address a stable token on first contact and
          // returns the existing one afterwards.
          const { error: upsertError } = await supabase
            .from('email_suppressions')
            .upsert(
              { email: email.recipient_email, source: `drip:${email.sequence_type}` },
              { onConflict: 'email', ignoreDuplicates: true },
            );

          if (upsertError) {
            console.error(`Suppression upsert failed for ${email.id}:`, upsertError);
          }

          const { data: suppression, error: suppressionError } = await supabase
            .from('email_suppressions')
            .select('token, suppressed_at')
            .eq('email', email.recipient_email)
            .maybeSingle();

          // Fail CLOSED. If the opt-out state cannot be read, or no token
          // exists, do not send: an unverifiable opt-out state and a marketing
          // email with no working unsubscribe link are both worse than a delay.
          if (suppressionError || !suppression?.token) {
            console.error(
              `Opt-out state unreadable for ${email.id} (${email.recipient_email}) — holding, not sending:`,
              suppressionError,
            );
            const held = await recordFailure(supabase, email, 'pending', 'Opt-out state unreadable');
            results.failed++;
            results.errors.push(
              `Opt-out state unreadable for ${email.recipient_email}; ${held.gaveUp ? 'closed after repeated failures' : 'held as pending'}`,
            );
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

        const brandForSend: BrandConfig = { ...brand, unsubscribeUrl };

        // Resolve template
        const templateCtx: TemplateContext = {
          recipient_name: email.recipient_name || '',
          recipient_email: email.recipient_email,
          lead_id: email.lead_id,
          context: email.context || {},
        };

        const template = getTemplate(email.sequence_type, email.sequence_step, templateCtx, brandForSend);
        if (!template) {
          await supabase
            .from('scheduled_emails')
            .update({ status: 'skipped', skip_reason: `No template for ${email.sequence_type} step ${email.sequence_step}` })
            .eq('id', email.id);
          results.skipped++;
          continue;
        }

        // Create tracking record
        const { data: trackingRecord, error: trackingError } = await supabase
          .from('email_tracking')
          .insert({
            lead_id: email.lead_id,
            recipient_email: email.recipient_email,
            subject: template.subject,
            body: `[drip] ${email.sequence_type} step ${email.sequence_step}`,
            status: 'sending',
          })
          .select('id, tracking_id')
          .single();

        if (trackingError) {
          console.error(`Tracking record failed for ${email.id}:`, trackingError);
          await recordFailure(supabase, email, 'pending', `Tracking: ${trackingError.message}`);
          results.failed++;
          results.errors.push(`Tracking: ${trackingError.message}`);
          continue;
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
          await recordFailure(supabase, email, 'pending', `Claim: ${claimError.message}`);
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

        // Send via Resend
        const { error: emailError } = await send({
          from: `${subjectLine(brand.companyName)} <${brand.fromEmail}>`,
          to: [email.recipient_email],
          reply_to: brand.replyTo,
          subject: template.subject,
          html: htmlWithPixel,
        });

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
          const reverted = await recordFailure(supabase, email, 'sent', emailError.message);
          const revertError = reverted.updateError ? { message: reverted.updateError } : null;

          if (revertError) {
            // Row is stuck 'sent' without a delivered email — fail loud so it
            // surfaces in logs; it will NOT be retried automatically.
            console.error(`CRITICAL: failed to revert ${email.id} to pending after send failure — email will not retry:`, revertError.message);
            results.errors.push(`Revert: ${revertError.message}`);
          }

          results.failed++;
          results.errors.push(emailError.message);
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
        // Still pending (an error before the claim): count it. A row already claimed is 'sent' and is left alone.
        await recordFailure(supabase, email, 'pending', emailErr).catch(() => undefined);
        results.failed++;
        results.errors.push(emailErr instanceof Error ? emailErr.message : 'Unknown error');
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
