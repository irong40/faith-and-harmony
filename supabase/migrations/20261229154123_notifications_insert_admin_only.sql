-- Close the second way to send company mail (RISK-2026-12-29-004).
--
-- "Anyone can create notifications" let the public anon key insert any row, and
-- the on_notification_send_email trigger mails each new row to its user_email.
-- Every real inserter uses the service role (intake-lead, message-api,
-- quote-request, enrich-drone-leads) or a postgres-owned SECURITY DEFINER
-- function (fn_marketplace_lead_notify_review). Both bypass row-level security.
-- Admins keep "Admins can manage notifications".
--
-- Undo (reopens the hole):
--   create policy "Anyone can create notifications" on public.notifications
--     for insert to public with check (true);
--   grant insert, update, delete, truncate on public.notifications to anon;

drop policy if exists "Anyone can create notifications" on public.notifications;
revoke insert, update, delete, truncate on public.notifications from anon;
