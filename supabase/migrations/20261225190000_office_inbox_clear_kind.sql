-- A sixth message kind: "clear" removes FlyGuys missions from the office list.
-- The desktop sync (office_dashboard_sync.pull_inbox -> marketplace.record_clear)
-- writes a local marker only. Nothing is sent to FlyGuys.
-- Undo: re-run with the check list without 'clear' (no 'clear' rows may exist then).
alter table public.office_inbox drop constraint if exists office_inbox_kind_check;
alter table public.office_inbox add constraint office_inbox_kind_check
  check (kind in ('answer', 'directive', 'release', 'interest', 'decline', 'clear'));
