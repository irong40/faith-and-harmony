-- ============================================================================
-- process-drip follow-up: post-delivery mail can finally be tracked and sent, and a row that
-- always fails is closed with a visible reason, but only after days, never after one bad day.
-- NOT APPLIED.
-- ============================================================================
-- Why (qcheck finding 1, 2026-12-29): the delivery trigger queues post_delivery rows with no lead
-- (scheduled_emails.lead_id is NULL). process-drip first writes an email_tracking row copying that
-- lead_id, and email_tracking.lead_id is NOT NULL, so the insert fails, no mail goes out, and the
-- row fails again on every run.
--
-- READ THIS FIRST (order and rollback)
--   * Never apply this alone. It goes live only AFTER both parts of fix/process-drip-20261229 at
--     edae0e5 (the function and migration 20261230110000).
--   * Even then the post-delivery mail starts only when the NEW process-drip (this branch) is live.
--     The trigger below refuses an empty-lead tracking row unless its body starts with the marker
--     "[drip-v2]", which only the new function writes. So with the edae0e5 function (or the old
--     v17), applying this file starts no mail; the rows keep failing exactly as today. Whichever
--     part goes first, the mail waits for the other. Reason: the new function carries the opt-out
--     check and unsubscribe link for steps 2 and 4; the edae0e5 function does not.
--   * Apply this migration BEFORE deploying the new function, not after: with the function live and
--     no migration, a dated post-delivery mail is held and then closed as too late on day 4, and the
--     watchdog check that reads closed_at cannot see it yet. Undo the migration only after the function
--     has been rolled back, for the same reason.
--   * Rollback of the function to edae0e5 or v17 is safe for mail while this migration is live (the
--     trigger blocks it), but undo this migration first anyway, with the block at the bottom.
--
-- Changes (metadata only, no row is rewritten):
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
--   2. Trigger email_tracking_empty_lead_guard: an INSERT with an empty lead_id is refused unless
--      body starts with "[drip-v2]". Updates and lead-linked inserts are untouched.
--   3. scheduled_emails gets four nullable-or-default columns used by process-drip:
--        attempt_count (counted failures, default 0), first_failed_at (first counted failure),
--        last_failed_at (puts a failed row behind the others in the batch), closed_at (when a row
--        was closed for repeated failure or lateness; the office watchdog reads it).
--      The function also works before this is applied (it repeats a write without these columns).
--
-- UNDO (run all of it, in this order; safe to run twice). The backup copy of any empty-lead tracking
-- rows is kept in a table that is NOT readable with the public key or by signed-in users:
--   drop trigger if exists email_tracking_empty_lead_guard on public.email_tracking;
--   drop function if exists public.email_tracking_empty_lead_guard();
--   create table if not exists public.email_tracking_nulllead_backup_20261230
--     (like public.email_tracking including defaults);
--   alter table public.email_tracking_nulllead_backup_20261230 alter column lead_id drop not null;
--   alter table public.email_tracking_nulllead_backup_20261230 enable row level security;
--   revoke all on public.email_tracking_nulllead_backup_20261230 from public, anon, authenticated;
--   insert into public.email_tracking_nulllead_backup_20261230
--     select t.* from public.email_tracking t
--      where t.lead_id is null
--        and not exists (select 1 from public.email_tracking_nulllead_backup_20261230 b where b.id = t.id);
--   update public.scheduled_emails set email_tracking_id = null
--     where email_tracking_id in (select id from public.email_tracking where lead_id is null);
--   delete from public.email_tracking where lead_id is null;
--   alter table public.email_tracking alter column lead_id set not null;
--   alter table public.scheduled_emails drop column if exists attempt_count,
--     drop column if exists first_failed_at, drop column if exists last_failed_at,
--     drop column if exists closed_at;
-- (the last statement forgets the retry bookkeeping; nothing else reads it). With no empty-lead rows
-- the backup is empty and nothing else changes. The backup table is meant to be dropped by hand once
-- the rows have been looked at.
-- ============================================================================

alter table public.email_tracking alter column lead_id drop not null;

create or replace function public.email_tracking_empty_lead_guard()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if new.lead_id is null and coalesce(new.body, '') not like '[drip-v2]%' then
    raise exception 'email_tracking.lead_id may be empty only for process-drip v2 rows';
  end if;
  return new;
end;
$$;

drop trigger if exists email_tracking_empty_lead_guard on public.email_tracking;
create trigger email_tracking_empty_lead_guard
  before insert on public.email_tracking
  for each row execute function public.email_tracking_empty_lead_guard();

alter table public.scheduled_emails
  add column if not exists attempt_count integer not null default 0,
  add column if not exists first_failed_at timestamptz,
  add column if not exists last_failed_at timestamptz,
  add column if not exists closed_at timestamptz;

comment on column public.scheduled_emails.attempt_count is
  'Failed send attempts counted against this row by process-drip (not outages). Closed only at 5 and 3 days.';
comment on column public.scheduled_emails.first_failed_at is 'First counted failure.';
comment on column public.scheduled_emails.last_failed_at is 'Last failure of any kind; failed rows go last in the batch.';
comment on column public.scheduled_emails.closed_at is 'When process-drip closed the row for repeated failure or lateness (reason starts "Send failed").';
