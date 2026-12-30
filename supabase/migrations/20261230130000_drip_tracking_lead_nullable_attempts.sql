-- ============================================================================
-- process-drip follow-up: post-delivery mail can finally be tracked and sent, and a row that
-- always fails stops retrying.  NOT APPLIED.
-- ============================================================================
-- Why (qcheck finding 1, 2026-12-29): the delivery trigger queues post_delivery rows with no lead
-- (scheduled_emails.lead_id is NULL). process-drip first writes an email_tracking row copying that
-- lead_id, and email_tracking.lead_id is NOT NULL, so the insert fails, no mail goes out, and the
-- row fails again on every run. 20 such rows would fill the batch and block all other mail.
--
-- Changes (two, both metadata only, no row is rewritten):
--   1. email_tracking.lead_id drops NOT NULL. The foreign key to drone_leads stays (a NULL is not
--      checked), so every lead-linked row is exactly as before. Checked readers and writers:
--        - process-drip insert: passes the scheduled row's lead_id (NULL for post_delivery) - the fix.
--        - send-tracked-email insert: always passes a lead id. Unchanged.
--        - track-email: selects the row by tracking_id and updates counts by row id; never reads lead_id.
--        - src/pages/admin/Leads.tsx: embeds email_tracking through drone_leads; a NULL-lead row simply
--          has no lead to appear under. Unchanged.
--        - database: no function, view, trigger or policy mentions email_tracking (checked live
--          2026-12-29); the only policy is admin ALL; the only table pointing at it is
--          scheduled_emails.email_tracking_id. idx_email_tracking_lead_id stays.
--   2. scheduled_emails.attempt_count integer NOT NULL DEFAULT 0. process-drip adds one per failed
--      send and closes the row as 'skipped' (with a reason) at 5. The function works without the
--      column (it repeats the update without it), so deploy order is not fragile, but apply this
--      migration first.
--
-- ORDER (see the build record): go live only AFTER both parts of fix/process-drip-20261229 at
-- edae0e5 (the function and migration 20261230110000). Today's fault is what stops a stranger's
-- queued mail from leaving; this file removes that fault. Real customers' post-delivery mail starts
-- the first time a delivered paid job's day-7 row falls due after this is applied: get Adam's
-- approval of the wording first.
--
-- UNDO (run in this order; the first statements keep a copy of any NULL-lead rows):
--   create table public.email_tracking_nulllead_backup_20261230 as
--     select * from public.email_tracking where lead_id is null;
--   update public.scheduled_emails set email_tracking_id = null
--     where email_tracking_id in (select id from public.email_tracking where lead_id is null);
--   delete from public.email_tracking where lead_id is null;
--   alter table public.email_tracking alter column lead_id set not null;
--   alter table public.scheduled_emails drop column if exists attempt_count;
-- (the last line forgets the retry counts; nothing else reads them). With no NULL-lead rows the
-- first three statements change nothing.
-- ============================================================================

alter table public.email_tracking alter column lead_id drop not null;

alter table public.scheduled_emails add column if not exists attempt_count integer not null default 0;

comment on column public.scheduled_emails.attempt_count is
  'Failed send attempts by process-drip. At 5 the row is closed as skipped with a reason.';
