-- Applied live via MCP 2026-12-01 02:06 UTC as version 20261201020656; this file is the
-- repo mirror (version matches live history so db push never re-applies it).
--
-- job_deliverables (2026-11-30, Adam via COO: "Track each deliverable separately,
-- with its selected workflow, status, artifact, and QA result. One mission can have
-- multiple deliverables. A draft or QA pass must not mark the mission delivered or
-- photogrammetry complete.")
--
-- Internal production tracking, one row per deliverable of a CRM drone job, written
-- by SAI Ops (agent-office/cron-agents/lib/sai_postflight.py) through the service
-- role. It is NOT drone_deliverables: that table holds client download bundles and
-- is read by the customer portal and the delivery email, so a draft row there could
-- reach a client. Nothing here touches drone_jobs: no trigger, no FK action other
-- than cascade on delete. Mission status, photogrammetry_status and delivery stay
-- with their existing owners (Adam's release, the existing delivery path).
--
-- Deliberately absent: a 'delivered'/'released' status and a 'public' audience.
-- Release is Adam's act on the job; public use needs drone_jobs.publish_permission.
-- Internal portfolio work has no CRM job and gets no row here (office ledger only).
--
-- Undo: drop table public.job_deliverables; drop function public.job_deliverables_touch();

create table if not exists public.job_deliverables (
  id               uuid primary key default gen_random_uuid(),
  job_id           uuid not null references public.drone_jobs(id) on delete cascade,
  deliverable_type text not null check (deliverable_type in
                     ('visual_roof_report', 'visual_pavement_report',
                      'measured_report', 'measured_map', 'model_3d_viewing')),
  workflow         text not null check (workflow in ('visual_evidence', 'mapping', 'model_3d')),
  label            text not null default '',
  status           text not null default 'requested' check (status in
                     ('requested', 'in_production', 'draft', 'qa_failed', 'qa_passed',
                      'accepted_internal', 'held', 'cancelled')),
  artifact_path    text,
  artifact_sha256  text check (artifact_sha256 is null or artifact_sha256 ~ '^[0-9a-f]{64}$'),
  qa_result        text not null default 'not_run' check (qa_result in ('not_run', 'pending', 'fail', 'pass')),
  qa_record_path   text,
  audience         text not null default 'internal' check (audience in ('internal', 'client')),
  scope_source     text,
  request_text     text,
  owner            text not null default 'sai-ops',
  notes            text,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  constraint job_deliverables_unique unique (job_id, deliverable_type, label),
  -- a QA pass is bound to an exact artifact version
  constraint job_deliverables_pass_needs_hash check (qa_result <> 'pass' or artifact_sha256 is not null),
  -- status cannot claim more than the QA result supports
  constraint job_deliverables_status_matches_qa check (
    status not in ('qa_passed', 'accepted_internal') or qa_result = 'pass'),
  -- the 3D viewing workflow only ever serves the 3D viewing deliverable, and vice versa
  constraint job_deliverables_workflow_fits check (
    (deliverable_type in ('visual_roof_report', 'visual_pavement_report') and workflow = 'visual_evidence')
    or (deliverable_type in ('measured_report', 'measured_map') and workflow = 'mapping')
    or (deliverable_type = 'model_3d_viewing' and workflow = 'model_3d'))
);

comment on table public.job_deliverables is
  'Internal per-deliverable production tracking for a drone job (SAI Ops). Never read by the customer portal; never changes drone_jobs status, photogrammetry_status or delivery. Release is Adam''s act on the job.';
comment on column public.job_deliverables.audience is
  'Who the approved scope says this deliverable is for. internal = office/Adam only. client = may go to the client after Adam releases it. Public use is never implied; it needs drone_jobs.publish_permission.';
comment on column public.job_deliverables.scope_source is
  'The directive or approval that put this deliverable in scope (e.g. a decision-ledger line or work-queue job id).';

create or replace function public.job_deliverables_touch()
returns trigger language plpgsql set search_path = public as $$
begin
  new.updated_at := now();
  return new;
end $$;

drop trigger if exists job_deliverables_touch on public.job_deliverables;
create trigger job_deliverables_touch before update on public.job_deliverables
  for each row execute function public.job_deliverables_touch();

create index if not exists job_deliverables_job_id on public.job_deliverables (job_id);

alter table public.job_deliverables enable row level security;
revoke all on public.job_deliverables from public, anon, authenticated;
grant select on public.job_deliverables to authenticated;
drop policy if exists "Admins can read job deliverables" on public.job_deliverables;
create policy "Admins can read job deliverables" on public.job_deliverables
  for select to authenticated using (public.has_role(auth.uid(), 'admin'::app_role));
revoke all on function public.job_deliverables_touch() from public, anon, authenticated;
