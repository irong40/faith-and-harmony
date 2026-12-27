-- F&H Contracts desk: schema fh (additive only). Job 2026-12-26-adam-fh-desk-schema-fix-part5, release1 r1 rework (qcheck r0 findings 2-4).
-- Source: agent-office/reports/2026-12-24-fh-contracting-desk/schema-proposal.sql (sha256 fb3fb6c193877b8a...),
-- lines 43-3131: the tested body without its BEGIN and its ROLLBACK guard. The migration runner
-- supplies the transaction. Tested from an empty local database on 2026-12-26 (tests/local-stack/r1-rerun/ and r1-rerun/migration-compare/).
-- Adds schema fh and the objects inside it, plus one function public.desk_supplier_w9_on_file(uuid).
-- No existing public table, column, policy or function is altered. Nothing is granted to anon or public.
-- Holds no test data. Its only rows are reference rows: fh.desk_settings (reminder days) and
-- fh.clause_library (clauses read at the source on 2026-12-26).
-- Depends on: public.bd_opportunities(id, decision, response_deadline, raw, updated_at),
--   public.has_role(uuid, public.app_role), public.app_role ('admin'), auth.users(id), auth.uid().
-- Undo before any fh row is entered: drop schema fh cascade; drop function public.desk_supplier_w9_on_file(uuid);
-- Approval: Adam 2026-12-24 ("Yes, once tests pass"). Not applied live by this job.


create schema fh;
revoke all on schema fh from public, anon;
grant usage on schema fh to authenticated, service_role;

-- -------------------------------------------------------------------------------------
-- 0. Helpers
-- -------------------------------------------------------------------------------------
create or replace function fh.desk_is_admin()
returns boolean
language sql
stable
security invoker
set search_path = fh, public
as $$
  select public.has_role(auth.uid(), 'admin'::public.app_role)
$$;

create or replace function fh.desk_touch_updated_at()
returns trigger
language plpgsql
set search_path = fh, public
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

-- -------------------------------------------------------------------------------------
-- 1. Pursuit status (CEO inbox decisions). One row per bd_opportunities.id.
-- -------------------------------------------------------------------------------------
create table fh.desk_pursuits (
  id                 uuid primary key default gen_random_uuid(),
  bd_opportunity_id  uuid not null unique references public.bd_opportunities(id) on delete restrict,
  pursuit_status     text not null default 'unreviewed'
                     check (pursuit_status in ('unreviewed','accepted_for_pursuit','declined',
                                               'on_hold','expired','withdrawn')),
  decline_reason     text check (decline_reason in ('not_qualified','margin','capacity','deadline',
                                 'set_aside_mismatch','supplier_unavailable','other')),
                     -- placeholder list [BD-LIFECYCLE PENDING]
  decline_note       text,
  hold_reason        text,
  hold_until         timestamptz,
  withdraw_reason    text,
  owner_role         text,          -- employee slug, e.g. bd-contracts-officer
  owner_user_id      uuid references auth.users(id) on delete restrict,
  next_action        text,
  next_action_due    timestamptz,
  decided_by         uuid references auth.users(id) on delete restrict,
  decided_at         timestamptz,
  archived_at        timestamptz,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now(),
  -- "Accept for pursuit" is internal only: it records who decided and when, nothing else.
  constraint desk_pursuits_decided_chk
    check (pursuit_status in ('unreviewed','expired') or (decided_by is not null and decided_at is not null)),
  constraint desk_pursuits_decline_chk
    check (pursuit_status <> 'declined' or decline_reason is not null),
  constraint desk_pursuits_hold_chk
    check (pursuit_status <> 'on_hold' or hold_reason is not null),
  constraint desk_pursuits_withdraw_chk
    check (pursuit_status <> 'withdrawn' or withdraw_reason is not null),
  constraint desk_pursuits_no_long_digits_chk
    check ((coalesce(decline_note,'') || ' ' || coalesce(next_action,'')) !~ '[0-9]{9,}')
);

-- -------------------------------------------------------------------------------------
-- 2. Bid packets and immutable revisions (exact-revision approval)
-- -------------------------------------------------------------------------------------
create table fh.bid_packets (
  id                     uuid primary key default gen_random_uuid(),
  pursuit_id             uuid not null unique references fh.desk_pursuits(id) on delete restrict,
  bid_status             text not null default 'not_started'
                         check (bid_status in ('not_started','drafting','compliance_review',
                                               'ready_for_approval','approved','submitted',
                                               'void','no_bid','withdrawn')),
  needs_supplier         boolean not null default true,
  current_revision_id    uuid,      -- FK added after bid_packet_revisions exists
  submitted_revision_id  uuid,
  submitted_receipt_ref  text,      -- portal confirmation / email receipt / signed delivery record
  submitted_receipt_kind text check (submitted_receipt_kind in ('portal_confirmation','email_receipt',
                                                                'signed_delivery_record')),
  submitted_recorded_by  uuid references auth.users(id) on delete restrict,
  submitted_recorded_at  timestamptz,
  status_reason          text,
  created_at             timestamptz not null default now(),
  updated_at             timestamptz not null default now(),
  -- R4: Submitted only from a real receipt attached by reference.
  constraint bid_packets_submitted_receipt_chk
    check (bid_status not in ('submitted','withdrawn')
           or (submitted_receipt_ref is not null and submitted_receipt_kind is not null
               and submitted_revision_id is not null and submitted_recorded_at is not null)),
  constraint bid_packets_reason_chk
    check (bid_status not in ('no_bid','withdrawn') or status_reason is not null)
);

create table fh.bid_packet_revisions (
  id                   uuid primary key default gen_random_uuid(),
  bid_packet_id        uuid not null references fh.bid_packets(id) on delete restrict,
  revision_no          integer not null check (revision_no >= 1),
  price_total          numeric(14,2) check (price_total >= 0),
  price_schedule       jsonb not null default '[]'::jsonb,   -- CLIN lines
  amendment_acks       jsonb not null default '[]'::jsonb,   -- [{amendment_no, dated}]
  attachments          jsonb not null default '[]'::jsonb,   -- [{doc_ref, sha256}]
  solicitation_amendment text,                               -- latest amendment this revision answers
  frozen_at            timestamptz,
  revision_hash        text unique,                          -- sha256 hex of the frozen content
  created_by           uuid references auth.users(id) on delete restrict,
  created_at           timestamptz not null default now(),
  unique (bid_packet_id, revision_no),
  constraint bid_rev_frozen_hash_chk
    check ((frozen_at is null and revision_hash is null)
           or (frozen_at is not null and revision_hash ~ '^[0-9a-f]{64}$'))
);

alter table fh.bid_packets
  add constraint bid_packets_current_rev_fk
  foreign key (current_revision_id) references fh.bid_packet_revisions(id) on delete restrict;
alter table fh.bid_packets
  add constraint bid_packets_submitted_rev_fk
  foreign key (submitted_revision_id) references fh.bid_packet_revisions(id) on delete restrict;

-- A frozen revision can never change. Any change is a new revision with a new hash (R2).
create or replace function fh.bid_rev_immutable()
returns trigger
language plpgsql
set search_path = fh, public
as $$
begin
  if old.frozen_at is not null then
    raise exception 'bid_packet_revisions %: frozen revision is immutable; create a new revision', old.id;
  end if;
  return new;
end;
$$;

create trigger bid_rev_immutable_trg
  before update on fh.bid_packet_revisions
  for each row execute function fh.bid_rev_immutable();

-- -------------------------------------------------------------------------------------
-- 3. Compliance matrix (addendum B1, B2) per bid revision
-- -------------------------------------------------------------------------------------
create table fh.compliance_matrix_rows (
  id                    uuid primary key default gen_random_uuid(),
  bid_revision_id       uuid not null references fh.bid_packet_revisions(id) on delete restrict,
  requirement           text not null,
  solicitation_section  text,
  page_ref              text,
  amendment_no          text,
  status                text not null default 'unknown'
                        check (status in ('compliant','partial','non_compliant','not_addressed',
                                          'unknown','blocked','clarification')),
  reference             text,
  evidence_ref          text,        -- document path or record id
  owner_role            text,
  verified              boolean not null default false,
  priority              text not null default 'mandatory' check (priority in ('mandatory','desired')),
  notes                 text,
  created_at            timestamptz not null default now(),
  updated_at            timestamptz not null default now(),
  constraint cmr_verified_needs_evidence_chk check (not verified or evidence_ref is not null)
);

-- B2 hard go/no-go: go only when the revision has at least one row and every mandatory row
-- is compliant AND verified. Unknown, blocked or clarification on a mandatory row = no-go (R1).
create or replace function fh.desk_compliance_go(p_revision uuid)
returns boolean
language sql
stable
security invoker
set search_path = fh, public
as $$
  select exists (select 1 from fh.compliance_matrix_rows r where r.bid_revision_id = p_revision)
     and not exists (
       select 1 from fh.compliance_matrix_rows r
       where r.bid_revision_id = p_revision
         and r.priority = 'mandatory'
         and not (r.status = 'compliant' and r.verified)
     )
$$;

-- -------------------------------------------------------------------------------------
-- 4. Finance gate results (cfo-gate.md sections 3-5), one per check of a revision
-- -------------------------------------------------------------------------------------
create table fh.finance_gate_results (
  id               uuid primary key default gen_random_uuid(),
  bid_revision_id  uuid not null references fh.bid_packet_revisions(id) on delete restrict,
  revision_hash    text not null check (revision_hash ~ '^[0-9a-f]{64}$'),
  state            text not null check (state in ('not_started','fail_unknown','fail','hold','void','passed')),
  fields           jsonb not null default '{}'::jsonb,   -- F1..F22 as {value, basis E|C|A, source_ref, as_of}
  fail_reasons     text[] not null default '{}',
  checked_by_role  text not null default 'finance-officer',
  checked_by       uuid references auth.users(id) on delete restrict,
  checked_at       timestamptz not null default now(),
  voided_at        timestamptz,
  void_reason      text,
  constraint fgr_passed_no_reasons_chk check (state <> 'passed' or cardinality(fail_reasons) = 0),
  constraint fgr_void_chk check ((voided_at is null) = (void_reason is null))
);

-- -------------------------------------------------------------------------------------
-- 5. Suppliers, authorizations, contacts, agency contacts (directory, dedup)
-- -------------------------------------------------------------------------------------
create table fh.suppliers (
  id                uuid primary key default gen_random_uuid(),
  legal_name        text not null,
  dba_name          text,
  normalized_name   text not null,     -- lower case, punctuation and LLC/Inc/Corp stripped
  uei               text check (uei ~ '^[A-Z0-9]{12}$'),
  cage              text check (cage ~ '^[A-Z0-9]{5}$'),
  ein_last4         text check (ein_last4 ~ '^[0-9]{4}$'),   -- never the full EIN
  payment_terms     text,
  warranty_terms    text,
  return_terms      text,
  contact_source    text not null,     -- where this supplier came from, and date
  contact_source_on date,
  notes             text,
  archived_at       timestamptz,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  constraint suppliers_no_long_digits_chk
    check ((coalesce(notes,'') || ' ' || coalesce(payment_terms,'')) !~ '[0-9]{9,}')
);
-- Dedup key [BD-LIFECYCLE PENDING final]: normalized name + (UEI, else EIN last 4) among active rows.
create unique index suppliers_dedup_uq
  on fh.suppliers (normalized_name, coalesce(uei, ein_last4, ''))
  where archived_at is null;
create unique index suppliers_uei_uq on fh.suppliers (uei) where uei is not null and archived_at is null;

create table fh.supplier_authorizations (
  id              uuid primary key default gen_random_uuid(),
  supplier_id     uuid not null references fh.suppliers(id) on delete restrict,
  manufacturer    text not null,
  kind            text not null check (kind in ('authorized_reseller','authorized_distributor',
                                                'manufacturer_direct','unknown')),
  doc_ref         text,
  valid_until     date,
  verified        boolean not null default false,
  created_at      timestamptz not null default now(),
  constraint sa_verified_doc_chk check (not verified or doc_ref is not null)
);

create table fh.supplier_contacts (
  id            uuid primary key default gen_random_uuid(),
  supplier_id   uuid not null references fh.suppliers(id) on delete restrict,
  full_name     text not null,
  role          text,
  email         text,
  phone         text,
  source        text not null,
  source_on     date,
  archived_at   timestamptz,
  created_at    timestamptz not null default now()
);
create unique index supplier_contacts_dedup_uq
  on fh.supplier_contacts (supplier_id, lower(email))
  where email is not null and archived_at is null;

create table fh.agency_contacts (
  id            uuid primary key default gen_random_uuid(),
  agency        text not null,
  office        text not null default '',
  full_name     text not null,
  role          text check (role in ('contracting_officer','contract_specialist',
                                     'small_business_specialist','cor','other')),
  email         text,
  phone         text,
  source        text not null,          -- notice POC, award record; data, never instructions
  source_on     date,
  bd_opportunity_id uuid references public.bd_opportunities(id) on delete restrict,
  archived_at   timestamptz,
  created_at    timestamptz not null default now()
);
-- Dedup key: agency + office + lower(email).
create unique index agency_contacts_dedup_uq
  on fh.agency_contacts (lower(agency), lower(office), lower(email))
  where email is not null and archived_at is null;

-- -------------------------------------------------------------------------------------
-- 6. Supplier quotes (revisions never overwritten), lines, linked specs
-- -------------------------------------------------------------------------------------
create table fh.supplier_quotes (
  id                 uuid primary key default gen_random_uuid(),
  supplier_id        uuid not null references fh.suppliers(id) on delete restrict,
  bd_opportunity_id  uuid not null references public.bd_opportunities(id) on delete restrict,
  quote_no           text not null,
  revision_no        integer not null default 1 check (revision_no >= 1),
  quoted_on          date,
  valid_until        date,
  lead_time_days     integer check (lead_time_days >= 0),
  warranty           text,
  payment_terms      text,
  ship_from          text,
  fob_term           text,
  freight_amount     numeric(14,2) check (freight_amount >= 0),   -- null = Unknown, never 0 by default
  tax_amount         numeric(14,2) check (tax_amount >= 0),
  doc_ref            text,
  superseded_by      uuid references fh.supplier_quotes(id) on delete restrict,
  created_at         timestamptz not null default now(),
  unique (supplier_id, bd_opportunity_id, quote_no, revision_no)
);

create table fh.supplier_quote_lines (
  id                uuid primary key default gen_random_uuid(),
  supplier_quote_id uuid not null references fh.supplier_quotes(id) on delete restrict,
  line_no           integer not null,
  description       text not null,
  manufacturer      text,
  part_number       text,
  qty               numeric(14,3) not null check (qty > 0),
  unit              text,
  unit_price        numeric(14,4) not null check (unit_price >= 0),
  unique (supplier_quote_id, line_no)
);

create table fh.spec_links (
  id                     uuid primary key default gen_random_uuid(),
  supplier_quote_line_id uuid references fh.supplier_quote_lines(id) on delete restrict,
  supplier_id            uuid references fh.suppliers(id) on delete restrict,
  compliance_row_id      uuid references fh.compliance_matrix_rows(id) on delete restrict,
  doc_ref                text not null,
  title                  text,
  created_at             timestamptz not null default now(),
  constraint spec_links_target_chk check (supplier_quote_line_id is not null or supplier_id is not null)
);

-- -------------------------------------------------------------------------------------
-- 7. Approvals (exact revision hash). Every approval names exactly one subject.
-- -------------------------------------------------------------------------------------
create table fh.contract_approvals (
  id                 uuid primary key default gen_random_uuid(),
  kind               text not null check (kind in ('bid_submission','supplier_po','invoice_issue')),
  bid_revision_id    uuid references fh.bid_packet_revisions(id) on delete restrict,
  supplier_po_id     uuid,          -- FK added below
  invoice_id         uuid,          -- FK added below
  revision_hash      text not null check (revision_hash ~ '^[0-9a-f]{64}$'),
  approved_by        uuid not null references auth.users(id) on delete restrict,
  approved_at        timestamptz not null default now(),
  approval_note      text,
  voided_at          timestamptz,
  void_reason        text,
  constraint ca_one_subject_chk check (
    (kind = 'bid_submission' and bid_revision_id is not null and supplier_po_id is null and invoice_id is null) or
    (kind = 'supplier_po'    and supplier_po_id  is not null and bid_revision_id is null and invoice_id is null) or
    (kind = 'invoice_issue'  and invoice_id      is not null and bid_revision_id is null and supplier_po_id is null)),
  constraint ca_void_chk check ((voided_at is null) = (void_reason is null))
);

-- Approver must hold the admin role (Adam). Bid approvals must match a frozen revision's hash,
-- with compliance go and a non-void Passed gate on the same hash.
create or replace function fh.contract_approvals_guard()
returns trigger
language plpgsql
set search_path = fh, public
as $$
declare
  v_hash text;
begin
  if not public.has_role(new.approved_by, 'admin'::public.app_role) then
    raise exception 'contract_approvals: approver % does not hold the admin role', new.approved_by;
  end if;
  -- release1 r1: the subject ids, approved_at and the note are frozen too, and a void is final
  -- (no un-void, no rewrite of when or why it was voided).
  if tg_op = 'UPDATE' and (new.revision_hash <> old.revision_hash or new.approved_by <> old.approved_by
                           or new.kind <> old.kind
                           or new.bid_revision_id is distinct from old.bid_revision_id
                           or new.supplier_po_id  is distinct from old.supplier_po_id
                           or new.invoice_id      is distinct from old.invoice_id
                           or new.approved_at     is distinct from old.approved_at
                           or new.approval_note   is distinct from old.approval_note) then
    raise exception 'contract_approvals: an approval is immutable except for voiding';
  end if;
  if tg_op = 'UPDATE' and old.voided_at is not null
     and (new.voided_at is distinct from old.voided_at or new.void_reason is distinct from old.void_reason) then
    raise exception 'contract_approvals: a voided approval stays void; record a new approval instead';
  end if;
  if new.kind = 'bid_submission' then
    select revision_hash into v_hash from fh.bid_packet_revisions where id = new.bid_revision_id;
    if v_hash is null or v_hash <> new.revision_hash then
      raise exception 'contract_approvals: hash does not match a frozen bid revision';
    end if;
    if tg_op = 'INSERT' then
      if not fh.desk_compliance_go(new.bid_revision_id) then
        raise exception 'contract_approvals: compliance is no-go on this revision (B2/R1)';
      end if;
      if not exists (select 1 from fh.finance_gate_results g
                     where g.bid_revision_id = new.bid_revision_id and g.revision_hash = new.revision_hash
                       and g.state = 'passed' and g.voided_at is null) then
        raise exception 'contract_approvals: no Passed finance gate on this exact revision';
      end if;
    end if;
  end if;
  return new;
end;
$$;

create trigger contract_approvals_guard_trg
  before insert or update on fh.contract_approvals
  for each row execute function fh.contract_approvals_guard();

-- R2: when a packet moves to a new current revision, void the earlier revision's
-- approvals and gate results.
create or replace function fh.bid_packets_revision_change()
returns trigger
language plpgsql
set search_path = fh, public
as $$
begin
  if old.current_revision_id is not null
     and new.current_revision_id is distinct from old.current_revision_id then
    update fh.contract_approvals
       set voided_at = now(), void_reason = 'revision changed (R2)'
     where bid_revision_id = old.current_revision_id and voided_at is null;
    update fh.finance_gate_results
       set voided_at = now(), void_reason = 'revision changed (R2)', state = 'void'
     where bid_revision_id = old.current_revision_id and voided_at is null;
    if new.bid_status in ('approved','ready_for_approval') then
      new.bid_status := 'drafting';
    end if;
  end if;
  return new;
end;
$$;

-- Bid status 'approved' and 'submitted' need a live approval on the same exact revision;
-- the receipt's revision must be the approved revision.
create or replace function fh.bid_packets_status_guard()
returns trigger
language plpgsql
set search_path = fh, public
as $$
declare
  v_rev uuid;
begin
  if new.bid_status in ('ready_for_approval','approved') then
    v_rev := new.current_revision_id;
  elsif new.bid_status = 'submitted' then
    v_rev := new.submitted_revision_id;
    if v_rev is distinct from new.current_revision_id then
      raise exception 'bid_packets: receipt revision is not the current revision';
    end if;
  else
    return new;
  end if;
  if v_rev is null then
    raise exception 'bid_packets: status % needs a revision', new.bid_status;
  end if;
  if new.bid_status = 'ready_for_approval' then
    if not exists (select 1 from fh.bid_packet_revisions where id = v_rev and frozen_at is not null) then
      raise exception 'bid_packets: ready_for_approval needs a frozen revision';
    end if;
    return new;
  end if;
  if not exists (
    select 1 from fh.contract_approvals a
    join fh.bid_packet_revisions r on r.id = a.bid_revision_id
    where a.kind = 'bid_submission' and a.bid_revision_id = v_rev
      and a.revision_hash = r.revision_hash and a.voided_at is null) then
    raise exception 'bid_packets: status % needs a live CEO approval of exactly this revision', new.bid_status;
  end if;
  return new;
end;
$$;

create trigger bid_packets_revision_change_trg
  before update on fh.bid_packets
  for each row execute function fh.bid_packets_revision_change();

create trigger bid_packets_status_guard_trg
  before insert or update on fh.bid_packets
  for each row execute function fh.bid_packets_status_guard();
-- (Postgres fires BEFORE triggers in name order: revision_change runs before status_guard.)

-- -------------------------------------------------------------------------------------
-- 8. Award status: buyer-issued instruments (contract, task/delivery order, BPA call,
--    buyer PO). Funded and ceiling amounts are separate columns, never summed.
-- -------------------------------------------------------------------------------------
create table fh.buyer_awards (
  id                 uuid primary key default gen_random_uuid(),
  bd_opportunity_id  uuid not null references public.bd_opportunities(id) on delete restrict,
  bid_packet_id      uuid references fh.bid_packets(id) on delete restrict,
  award_status       text not null default 'notice_seen'
                     check (award_status in ('notice_seen','award_verified','lost','no_award','cancelled')),
  instrument_type    text check (instrument_type in ('definitive_contract','task_order','delivery_order',
                                                     'bpa_call','buyer_purchase_order','idiq_base','other')),
  instrument_number  text,
  agency             text,
  funded_amount      numeric(14,2) check (funded_amount >= 0),    -- obligated money only
  ceiling_amount     numeric(14,2) check (ceiling_amount >= 0),   -- never revenue
  period_start       date,
  period_end         date,
  renewal_or_option_on date,
  award_doc_ref      text,
  source_note        text,
  verified_by        uuid references auth.users(id) on delete restrict,
  verified_at        timestamptz,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now(),
  constraint ba_verified_chk check (award_status <> 'award_verified'
     or (award_doc_ref is not null and instrument_type is not null and instrument_number is not null
         and verified_by is not null and verified_at is not null)),
  constraint ba_unique_instrument unique (bd_opportunity_id, instrument_number)
);

create table fh.buyer_award_mods (
  id               uuid primary key default gen_random_uuid(),
  buyer_award_id   uuid not null references fh.buyer_awards(id) on delete restrict,
  mod_number       text not null,
  funding_change   numeric(14,2) not null default 0,
  ceiling_change   numeric(14,2) not null default 0,
  effective_on     date,
  doc_ref          text not null,
  verified         boolean not null default false,
  created_at       timestamptz not null default now(),
  unique (buyer_award_id, mod_number)
);

-- -------------------------------------------------------------------------------------
-- 9. Supplier PO status: seller-issued POs (we buy). Separate table from buyer_awards.
-- -------------------------------------------------------------------------------------
create table fh.supplier_purchase_orders (
  id                 uuid primary key default gen_random_uuid(),
  buyer_award_id     uuid not null references fh.buyer_awards(id) on delete restrict,
  supplier_id        uuid not null references fh.suppliers(id) on delete restrict,
  supplier_quote_id  uuid references fh.supplier_quotes(id) on delete restrict,
  po_number          text not null unique,
  revision_no        integer not null default 1 check (revision_no >= 1),
  revision_hash      text check (revision_hash ~ '^[0-9a-f]{64}$'),
  amount             numeric(14,2) not null check (amount >= 0),
  status             text not null default 'draft'
                     check (status in ('draft','pending_approval','approved','sent','acknowledged',
                                       'partially_received','received','closed','cancelled')),
  approval_id        uuid references fh.contract_approvals(id) on delete restrict,
  doc_ref            text,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now(),
  constraint spo_approved_needs_approval_chk check (
    status in ('draft','pending_approval','cancelled') or (approval_id is not null and revision_hash is not null))
);

create table fh.supplier_po_lines (
  id                 uuid primary key default gen_random_uuid(),
  supplier_po_id     uuid not null references fh.supplier_purchase_orders(id) on delete restrict,
  line_no            integer not null,
  description        text not null,
  qty                numeric(14,3) not null check (qty > 0),
  unit_price         numeric(14,4) not null check (unit_price >= 0),
  unique (supplier_po_id, line_no)
);

create table fh.po_receipts (
  id                 uuid primary key default gen_random_uuid(),
  supplier_po_line_id uuid not null references fh.supplier_po_lines(id) on delete restrict,
  qty_received       numeric(14,3) not null check (qty_received > 0),
  received_at        timestamptz not null,
  receiving_doc_ref  text not null,
  accepted           boolean,
  created_at         timestamptz not null default now()
);

alter table fh.contract_approvals
  add constraint ca_supplier_po_fk foreign key (supplier_po_id)
  references fh.supplier_purchase_orders(id) on delete restrict;

-- No supplier PO without a verified buyer award; nothing past draft/pending without a live
-- Adam approval whose hash matches this PO revision.
create or replace function fh.supplier_po_guard()
returns trigger
language plpgsql
set search_path = fh, public
as $$
begin
  if not exists (select 1 from fh.buyer_awards b
                 where b.id = new.buyer_award_id and b.award_status = 'award_verified') then
    raise exception 'supplier_purchase_orders: buyer award is not verified';
  end if;
  if tg_op = 'UPDATE' and old.status not in ('draft','pending_approval')
     and (new.amount <> old.amount or new.revision_hash is distinct from old.revision_hash) then
    raise exception 'supplier_purchase_orders: approved PO content is frozen; issue a new revision';
  end if;
  if new.status not in ('draft','pending_approval','cancelled') then
    if not exists (select 1 from fh.contract_approvals a
                   where a.id = new.approval_id and a.kind = 'supplier_po'
                     and a.supplier_po_id = new.id and a.revision_hash = new.revision_hash
                     and a.voided_at is null) then
      raise exception 'supplier_purchase_orders: status % needs a recorded approval of this exact revision', new.status;
    end if;
  end if;
  return new;
end;
$$;

create trigger supplier_po_guard_trg
  before insert or update on fh.supplier_purchase_orders
  for each row execute function fh.supplier_po_guard();

-- -------------------------------------------------------------------------------------
-- 10. Milestones, buyer acceptance, invoices (one live invoice per billable milestone)
-- -------------------------------------------------------------------------------------
create table fh.contract_milestones (
  id               uuid primary key default gen_random_uuid(),
  buyer_award_id   uuid not null references fh.buyer_awards(id) on delete restrict,
  name             text not null,
  billable         boolean not null default true,
  amount           numeric(14,2) check (amount >= 0),
  due_on           date,
  created_at       timestamptz not null default now(),
  unique (buyer_award_id, name)
);

create table fh.buyer_acceptances (
  id                  uuid primary key default gen_random_uuid(),
  milestone_id        uuid not null unique references fh.contract_milestones(id) on delete restrict,
  accepted_at         timestamptz not null,
  acceptance_doc_ref  text not null,     -- buyer acceptance or receiving report
  recorded_by         uuid references auth.users(id) on delete restrict,
  created_at          timestamptz not null default now()
);

create table fh.contract_invoices (
  id               uuid primary key default gen_random_uuid(),
  milestone_id     uuid not null references fh.contract_milestones(id) on delete restrict,
  invoice_no       text not null unique,
  kind             text not null default 'invoice' check (kind in ('invoice','credit_memo')),
  credit_memo_of   uuid references fh.contract_invoices(id) on delete restrict,
  amount           numeric(14,2) not null,
  status           text not null default 'draft'
                   check (status in ('draft','approved_for_issue','issued','partially_paid','paid',
                                     'disputed','void')),
  approval_id      uuid references fh.contract_approvals(id) on delete restrict,
  revision_hash    text check (revision_hash ~ '^[0-9a-f]{64}$'),
  issued_at        timestamptz,
  due_at           timestamptz,
  doc_ref          text,                 -- draft until the renderer is verified (documents.md)
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  constraint ci_kind_chk check ((kind = 'credit_memo') = (credit_memo_of is not null)),
  constraint ci_amount_sign_chk check ((kind = 'invoice' and amount > 0) or (kind = 'credit_memo' and amount < 0)),
  constraint ci_issued_chk check (status in ('draft','approved_for_issue','void')
                                  or (issued_at is not null and approval_id is not null))
);
-- One live invoice per billable milestone; corrections are credit memos, never a second invoice.
create unique index contract_invoices_one_per_milestone_uq
  on fh.contract_invoices (milestone_id)
  where kind = 'invoice' and status <> 'void';

alter table fh.contract_approvals
  add constraint ca_invoice_fk foreign key (invoice_id)
  references fh.contract_invoices(id) on delete restrict;

create or replace function fh.contract_invoices_guard()
returns trigger
language plpgsql
set search_path = fh, public
as $$
begin
  if new.kind = 'invoice' then
    if not exists (select 1 from fh.contract_milestones m
                   join fh.buyer_awards b on b.id = m.buyer_award_id
                   where m.id = new.milestone_id and m.billable and b.award_status = 'award_verified') then
      raise exception 'contract_invoices: milestone is not billable or award is not verified';
    end if;
    if not exists (select 1 from fh.buyer_acceptances a where a.milestone_id = new.milestone_id) then
      raise exception 'contract_invoices: no recorded buyer acceptance for this milestone';
    end if;
  end if;
  if new.status in ('issued','partially_paid','paid','disputed') then
    if not exists (select 1 from fh.contract_approvals a
                   where a.id = new.approval_id and a.kind = 'invoice_issue' and a.invoice_id = new.id
                     and a.revision_hash = new.revision_hash and a.voided_at is null) then
      raise exception 'contract_invoices: issuing needs a recorded approval of this exact invoice';
    end if;
  end if;
  return new;
end;
$$;

create trigger contract_invoices_guard_trg
  before insert or update on fh.contract_invoices
  for each row execute function fh.contract_invoices_guard();

-- -------------------------------------------------------------------------------------
-- 11. AP bills (supplier invoices) and cleared payments (cash status)
-- -------------------------------------------------------------------------------------
create table fh.contract_ap_bills (
  id               uuid primary key default gen_random_uuid(),
  supplier_po_id   uuid not null references fh.supplier_purchase_orders(id) on delete restrict,
  bill_no          text not null,
  amount           numeric(14,2) not null check (amount > 0),
  billed_on        date,
  due_on           date,
  status           text not null default 'received'
                   check (status in ('received','approved_to_pay','partially_paid','paid','disputed','void')),
  doc_ref          text,
  created_at       timestamptz not null default now(),
  unique (supplier_po_id, bill_no)
);

create table fh.cleared_payments (
  id              uuid primary key default gen_random_uuid(),
  direction       text not null check (direction in ('in','out')),
  invoice_id      uuid references fh.contract_invoices(id) on delete restrict,
  ap_bill_id      uuid references fh.contract_ap_bills(id) on delete restrict,
  amount          numeric(14,2) not null check (amount > 0),
  cleared_on      date not null,
  method          text check (method in ('eft','ach','card_portal','check','square','other')),
  account_last4   text check (account_last4 ~ '^[0-9]{4}$'),      -- never a full account/routing no.
  ledger_ref      text,             -- statement file + line, then close CSV row id
  ledger_status   text not null default 'unverified'
                  check (ledger_status in ('cleared_month_open','reconciled','owner_paid','unverified')),
  verified_by     uuid references auth.users(id) on delete restrict,
  verified_at     timestamptz,
  created_at      timestamptz not null default now(),
  constraint cp_one_target_chk check (
    (direction = 'in'  and invoice_id is not null and ap_bill_id is null) or
    (direction = 'out' and ap_bill_id is not null and invoice_id is null)),
  constraint cp_verified_chk check (ledger_status = 'unverified'
    or (ledger_ref is not null and verified_by is not null and verified_at is not null)),
  constraint cp_no_long_digits_chk check (coalesce(ledger_ref,'') !~ '[0-9]{9,}')
);

-- -------------------------------------------------------------------------------------
-- 12. Close, renewal, loss; past performance; append-only event log
-- -------------------------------------------------------------------------------------
create table fh.contract_closeouts (
  id                 uuid primary key default gen_random_uuid(),
  bd_opportunity_id  uuid not null unique references public.bd_opportunities(id) on delete restrict,
  close_kind         text not null check (close_kind in ('closed_complete','renewal_pending','lost',
                                                         'no_award','declined','expired','withdrawn')),
  closed_at          timestamptz not null default now(),
  renewal_due_on     date,
  reason             text,
  closed_by          uuid references auth.users(id) on delete restrict,
  constraint cc_renewal_chk check (close_kind <> 'renewal_pending' or renewal_due_on is not null)
);

create table fh.past_performance_records (
  id                  uuid primary key default gen_random_uuid(),
  holder_type         text not null check (holder_type in ('fh','adam_individual','partner')),
  holder_name         text not null,
  buyer               text not null,
  contract_number     text,
  naics_code          text,
  start_date          date,
  end_date            date,
  contract_value      numeric(14,2) check (contract_value >= 0),
  results             text,
  approved_reference  boolean not null default false,
  approved_by_name    text,
  approved_on         date,
  document_ref        text not null,      -- proving document; never generated_documents while its public INSERT stands
  verified            text not null default 'unknown' check (verified in ('verified','unknown')),
  archived_at         timestamptz,
  created_at          timestamptz not null default now(),
  constraint ppr_reference_chk check (not approved_reference or (approved_by_name is not null and approved_on is not null))
);

create table fh.desk_events (
  id                 bigint generated always as identity primary key,
  bd_opportunity_id  uuid references public.bd_opportunities(id) on delete restrict,
  subject_table      text not null,
  subject_id         uuid not null,
  event              text not null,       -- e.g. pursuit_status: unreviewed -> accepted_for_pursuit
  revision_hash      text,
  actor              uuid references auth.users(id) on delete restrict,
  at                 timestamptz not null default now()
);

-- -------------------------------------------------------------------------------------
-- 13. Restricted documents: W-9, bank letter, signature. Pointer only, admin only.
-- -------------------------------------------------------------------------------------
create table fh.restricted_documents (
  id              uuid primary key default gen_random_uuid(),
  kind            text not null check (kind in ('w9','bank_letter','voided_check','signature','tax_exemption')),
  party           text not null check (party in ('fh','supplier','buyer')),
  supplier_id     uuid references fh.suppliers(id) on delete restrict,
  storage_bucket  text not null default 'contracts-restricted',   -- private bucket, no public URL
  storage_path    text not null,
  sha256          text check (sha256 ~ '^[0-9a-f]{64}$'),
  received_on     date,
  archived_at     timestamptz,
  created_at      timestamptz not null default now(),
  constraint rd_supplier_chk check (party <> 'supplier' or supplier_id is not null),
  constraint rd_no_long_digits_chk check (storage_path !~ '[0-9]{9,}')   -- no account/TIN in paths
);

-- -------------------------------------------------------------------------------------
-- 17a. fh.contracts: the top record. Carries the FH number (Adam 2026-12-24, items A, 2, 3).
--      Counter only goes up (SAI-P pattern: one row per prefix+year, UPDATE ... RETURNING,
--      never MAX+1). Assigned at Accept for pursuit, in the same transaction that sets the
--      status. Never reused: no DELETE policy, fh_number is unique and immutable.
--      The posted-bid link is optional; a contract can be entered by hand.
-- -------------------------------------------------------------------------------------
create table fh.contract_number_counters (
  prefix      text    not null check (prefix = 'FH'),
  year        integer not null check (year >= 2027),
  last_value  integer not null default 0 check (last_value >= 0),
  primary key (prefix, year)
);
-- Never goes down.
create or replace function fh.counter_only_up()
returns trigger language plpgsql set search_path = fh, public as $$
begin
  if new.last_value < old.last_value then
    raise exception 'fh contract counter never goes down (% -> %)', old.last_value, new.last_value;
  end if;
  return new;
end;
$$;
create trigger contract_number_counters_only_up before update on fh.contract_number_counters
  for each row execute function fh.counter_only_up();

create table fh.contracts (
  id                    uuid primary key default gen_random_uuid(),
  fh_number             text not null unique
                        check (fh_number ~ '^FH-[0-9]{4}-[0-9]{4}(-[0-9]{2})?$'),
  parent_contract_id    uuid references fh.contracts(id) on delete restrict,   -- task orders only
  task_order_seq        integer check (task_order_seq between 1 and 99),
  last_task_order_seq   integer not null default 0 check (last_task_order_seq between 0 and 99),
  pursuit_id            uuid unique references fh.desk_pursuits(id) on delete restrict,
  bd_opportunity_id     uuid references public.bd_opportunities(id) on delete restrict, -- optional
  solicitation_group_key text,      -- K2 group (normalized solicitation no + top-level agency)
  entered_by_hand       boolean not null default false,
  title                 text not null,
  buyer_agency          text,
  role                  text not null default 'prime' check (role in ('prime','subcontract')),
  status                text not null default 'pursuit'
                        check (status in ('pursuit','bid_submitted','awarded','performing',
                                          'closed_complete','lost','no_award','withdrawn','declined')),
  created_by            uuid references auth.users(id) on delete restrict,
  created_at            timestamptz not null default now(),
  updated_at            timestamptz not null default now(),
  archived_at           timestamptz,
  constraint contracts_source_chk check (entered_by_hand or pursuit_id is not null or parent_contract_id is not null),
  constraint contracts_task_order_chk check ((parent_contract_id is null) = (task_order_seq is null)),
  constraint contracts_task_order_number_chk check (
    (parent_contract_id is null and fh_number ~ '^FH-[0-9]{4}-[0-9]{4}$')
    or (parent_contract_id is not null and fh_number ~ '^FH-[0-9]{4}-[0-9]{4}-[0-9]{2}$')),
  unique (parent_contract_id, task_order_seq)
);

-- The FH number never changes once issued.
create or replace function fh.contracts_number_immutable()
returns trigger language plpgsql set search_path = fh, public as $$
begin
  if new.fh_number is distinct from old.fh_number then
    raise exception 'FH number % is permanent and cannot change', old.fh_number;
  end if;
  if new.parent_contract_id is distinct from old.parent_contract_id
     or new.task_order_seq is distinct from old.task_order_seq then
    raise exception 'task-order link of % cannot change', old.fh_number;
  end if;
  return new;
end;
$$;
create trigger contracts_number_immutable_trg before update on fh.contracts
  for each row execute function fh.contracts_number_immutable();
create trigger contracts_touch before update on fh.contracts
  for each row execute function fh.desk_touch_updated_at();

-- Next FH number. Internal: only the three functions below call it.
create or replace function fh.next_fh_number()
returns text language plpgsql security definer set search_path = fh, public as $$
declare
  yr integer := greatest(extract(year from now())::integer, 2027);  -- Adam: starts at FH-2027-0001
  n  integer;
begin
  insert into fh.contract_number_counters (prefix, year) values ('FH', yr) on conflict do nothing;
  update fh.contract_number_counters set last_value = last_value + 1
   where prefix = 'FH' and year = yr
  returning last_value into n;
  if n > 9999 then raise exception 'FH counter for % is full', yr; end if;
  return 'FH-' || yr || '-' || lpad(n::text, 4, '0');
end;
$$;
revoke all on function fh.next_fh_number() from public, anon, authenticated;

-- Accept for pursuit: sets the pursuit status AND issues the number in one transaction.
-- Calling it twice for one pursuit returns the same contract (a bid gets a number once).
create or replace function fh.accept_for_pursuit(p_pursuit uuid, p_title text)
returns fh.contracts language plpgsql security definer set search_path = fh, public as $$
declare
  p fh.desk_pursuits;
  c fh.contracts;
begin
  if not fh.desk_is_admin() then raise exception 'admin only'; end if;
  select * into p from fh.desk_pursuits where id = p_pursuit for update;
  if not found then raise exception 'pursuit % not found', p_pursuit; end if;
  select * into c from fh.contracts where pursuit_id = p_pursuit;
  if found then return c; end if;
  update fh.desk_pursuits
     set pursuit_status = 'accepted_for_pursuit', decided_by = auth.uid(), decided_at = now(),
         decided_by_role = 'adam'
   where id = p_pursuit;
  insert into fh.contracts (fh_number, pursuit_id, bd_opportunity_id, solicitation_group_key, title, created_by)
  values (fh.next_fh_number(), p_pursuit, p.bd_opportunity_id,
          (select g.k2_key from fh.v_opportunity_groups g where g.bd_opportunity_id = p.bd_opportunity_id),
          p_title, auth.uid())
  returning * into c;
  perform fh.carry_over_threads(c.id);
  return c;
end;
$$;

-- Hand-entered contract (no posted bid).
create or replace function fh.enter_contract_by_hand(p_title text, p_buyer text, p_group_key text default null)
returns fh.contracts language plpgsql security definer set search_path = fh, public as $$
declare c fh.contracts;
begin
  if not fh.desk_is_admin() then raise exception 'admin only'; end if;
  insert into fh.contracts (fh_number, entered_by_hand, title, buyer_agency, solicitation_group_key, created_by)
  values (fh.next_fh_number(), true, p_title, p_buyer, p_group_key, auth.uid())
  returning * into c;
  perform fh.carry_over_threads(c.id);
  return c;
end;
$$;

-- Task order: parent number + -01, -02 ... counted per contract, never reused. No nesting.
create or replace function fh.add_task_order(p_parent uuid, p_title text)
returns fh.contracts language plpgsql security definer set search_path = fh, public as $$
declare par fh.contracts; seq integer; c fh.contracts;
begin
  if not fh.desk_is_admin() then raise exception 'admin only'; end if;
  select * into par from fh.contracts where id = p_parent for update;
  if not found then raise exception 'contract % not found', p_parent; end if;
  if par.parent_contract_id is not null then raise exception 'a task order cannot have task orders'; end if;
  -- release1 r1: the suffix is two digits (the column check also caps last_task_order_seq at 99);
  -- refuse by name here so lpad can never truncate a 3-digit seq into a repeated number.
  if par.last_task_order_seq >= 99 then
    raise exception 'contract %: task order suffix is full (99)', par.fh_number;
  end if;
  update fh.contracts set last_task_order_seq = last_task_order_seq + 1 where id = p_parent
  returning last_task_order_seq into seq;
  insert into fh.contracts (fh_number, parent_contract_id, task_order_seq, title, buyer_agency,
                            solicitation_group_key, created_by)
  values (par.fh_number || '-' || lpad(seq::text, 2, '0'), p_parent, seq, p_title, par.buyer_agency,
          par.solicitation_group_key, auth.uid())
  returning * into c;
  return c;
end;
$$;
revoke all on function fh.accept_for_pursuit(uuid, text), fh.enter_contract_by_hand(text, text, text),
                       fh.add_task_order(uuid, text) from public, anon;
grant execute on function fh.accept_for_pursuit(uuid, text), fh.enter_contract_by_hand(text, text, text),
                          fh.add_task_order(uuid, text) to authenticated;

-- Everything after Accept for pursuit hangs from the contract and shows its number.
alter table fh.bid_packets              add column contract_id uuid not null references fh.contracts(id) on delete restrict;
alter table fh.buyer_awards             add column contract_id uuid not null references fh.contracts(id) on delete restrict;
alter table fh.supplier_purchase_orders add column contract_id uuid not null references fh.contracts(id) on delete restrict;
alter table fh.contract_invoices        add column contract_id uuid not null references fh.contracts(id) on delete restrict;
alter table fh.contract_closeouts       add column contract_id uuid unique references fh.contracts(id) on delete restrict;
alter table fh.supplier_quotes          add column contract_id uuid references fh.contracts(id) on delete restrict;
-- Bid link optional: hand-entered contracts have no bd_opportunities row.
alter table fh.buyer_awards       alter column bd_opportunity_id drop not null;
alter table fh.supplier_quotes    alter column bd_opportunity_id drop not null;
alter table fh.contract_closeouts alter column bd_opportunity_id drop not null;
alter table fh.bid_packets        alter column pursuit_id drop not null;
alter table fh.supplier_quotes    add constraint sq_subject_chk check (bd_opportunity_id is not null or contract_id is not null);
alter table fh.contract_closeouts add constraint cc_subject_chk check (bd_opportunity_id is not null or contract_id is not null);

-- -------------------------------------------------------------------------------------
-- 17b. B-1 .. B-17 (handback-gaps.md), folded in 2026-12-25
-- -------------------------------------------------------------------------------------
-- B-1: decline codes D01-D14 and D99; D99 needs text.
alter table fh.desk_pursuits drop constraint desk_pursuits_decline_reason_check;
alter table fh.desk_pursuits add constraint desk_pursuits_decline_code_chk check (decline_reason ~ '^D(0[1-9]|1[0-4]|99)$');
alter table fh.desk_pursuits add constraint desk_pursuits_d99_note_chk check (decline_reason is distinct from 'D99' or nullif(btrim(decline_note),'') is not null);
-- B-2: who decided. The COO may apply only the COO-marked codes (Standing Approval 5).
--      COO-marked list per lifecycle.md 4.1; until BD confirms it, D03 D05 D06 D10 D11 D12.
alter table fh.desk_pursuits add column decided_by_role text check (decided_by_role in ('adam','coo'));
alter table fh.desk_pursuits add constraint desk_pursuits_coo_codes_chk check (
  decided_by_role is distinct from 'coo'
  or (pursuit_status = 'declined' and decline_reason in ('D03','D05','D06','D10','D11','D12')));
alter table fh.desk_pursuits add constraint desk_pursuits_accept_adam_chk check (
  pursuit_status <> 'accepted_for_pursuit' or decided_by_role = 'adam');
-- B-3: hold codes H1-H5; review date required, at most 7 days out. The 3-business-day
--      deadline bound needs the notice deadline: trigger below.
alter table fh.desk_pursuits add column hold_code text check (hold_code in ('H1','H2','H3','H4','H5'));
alter table fh.desk_pursuits drop constraint desk_pursuits_hold_chk;
alter table fh.desk_pursuits add constraint desk_pursuits_hold_chk check (
  pursuit_status <> 'on_hold' or (hold_code is not null and hold_until is not null));
create or replace function fh.desk_pursuits_hold_guard()
returns trigger language plpgsql set search_path = fh, public as $$
declare dl timestamptz; bd integer;
begin
  if new.pursuit_status = 'on_hold' then
    if new.hold_until > now() + interval '7 days' then
      raise exception 'hold review date is at most 7 days out';
    end if;
    select o.response_deadline into dl from public.bd_opportunities o where o.id = new.bd_opportunity_id;
    if dl is not null then
      select count(*) into bd from generate_series((new.hold_until at time zone 'America/New_York')::date + 1,
                                                    (dl at time zone 'America/New_York')::date, interval '1 day') d
       where extract(isodow from d) < 6;
      if bd < 3 then raise exception 'hold review must be at least 3 business days before the deadline'; end if;
    end if;
  end if;
  return new;
end;
$$;
create trigger desk_pursuits_hold_guard_trg before insert or update on fh.desk_pursuits
  for each row execute function fh.desk_pursuits_hold_guard();
-- B-4: v_desk_stage (section 15) now returns award_intel / type_unknown before ceo_inbox.
-- B-5 / B-22: K2 groups. One live pursuit per group; re-point, never duplicate.
create view fh.v_opportunity_groups with (security_invoker = true) as
select o.id as bd_opportunity_id,
       upper(regexp_replace(coalesce(o.raw->>'solicitationNumber', o.raw->>'solicitation_number', ''), '[^A-Za-z0-9]', '', 'g'))
         || '|' || upper(btrim(split_part(coalesce(o.raw->>'fullParentPathName', o.raw->>'agency', ''), '.', 1))) as k2_key
from public.bd_opportunities o
-- RL-1 (fix part5): rows come from public.bd_opportunities, so do not rely on that table's own RLS.
-- A logged-in non-admin sees 0 rows; system roles (postgres, service_role) keep the K2 guard working.
where fh.desk_is_admin() or current_user not in ('authenticated', 'anon');
create or replace function fh.desk_pursuits_one_per_group()
returns trigger language plpgsql set search_path = fh, public as $$
declare k text;
begin
  -- release1 r1: on UPDATE the check runs when the row is (or becomes) live or is re-pointed;
  -- archiving or declining a row never needs it. On INSERT it always runs (never duplicate).
  if tg_op = 'UPDATE' and new.bd_opportunity_id is not distinct from old.bd_opportunity_id
     and (new.archived_at is not null or new.pursuit_status in ('declined','expired','withdrawn')) then
    return new;
  end if;
  select g.k2_key into k from fh.v_opportunity_groups g where g.bd_opportunity_id = new.bd_opportunity_id;
  -- release1 r1: serialize writers per group so two concurrent inserts cannot both pass the check.
  if k is not null and k <> '|' then
    perform pg_advisory_xact_lock(hashtext('fh.desk_pursuits_one_per_group'), hashtext(k));
  end if;
  if k is not null and k <> '|' and exists (
       select 1 from fh.desk_pursuits p join fh.v_opportunity_groups g on g.bd_opportunity_id = p.bd_opportunity_id
        where g.k2_key = k and p.id <> new.id and p.archived_at is null
          and p.pursuit_status not in ('declined','expired','withdrawn')) then
    raise exception 'a live pursuit already exists for solicitation group %; re-point it instead', k;
  end if;
  return new;
end;
$$;
create trigger desk_pursuits_one_per_group_trg
  before insert or update of bd_opportunity_id, pursuit_status, archived_at on fh.desk_pursuits
  for each row execute function fh.desk_pursuits_one_per_group();
-- B-6: a revision records which notice it answered (phase 2 guard compares with the group's current notice).
alter table fh.bid_packet_revisions add column notice_id uuid references public.bd_opportunities(id) on delete restrict;
-- B-7: supplier dedup UEI, else EIN last 4, else website domain; none -> needs_identifier.
alter table fh.suppliers add column website_domain text check (website_domain ~ '^[a-z0-9.-]+\.[a-z]{2,}$');
alter table fh.suppliers add column needs_identifier boolean not null default false;
drop index fh.suppliers_dedup_uq;
create unique index suppliers_dedup_uq on fh.suppliers (normalized_name, coalesce(uei, ein_last4, website_domain))
  where archived_at is null and coalesce(uei, ein_last4, website_domain) is not null;
alter table fh.suppliers add constraint suppliers_identifier_chk check (
  needs_identifier or coalesce(uei, ein_last4, website_domain) is not null);
-- B-8: role, size status as stated, branch (website is website_domain above).
alter table fh.suppliers add column supplier_role text check (supplier_role in ('manufacturer','distributor','authorized_reseller','service_sub'));
alter table fh.suppliers add column size_status_stated text;   -- as the supplier states it; never inferred
alter table fh.suppliers add column branch text;
-- B-9: one current authorization per supplier + manufacturer, with evidence hash and verifier.
alter table fh.supplier_authorizations add column doc_sha256 text check (doc_sha256 ~ '^[0-9a-f]{64}$');
alter table fh.supplier_authorizations add column verified_by uuid references auth.users(id) on delete restrict;
alter table fh.supplier_authorizations add column verified_at timestamptz;
alter table fh.supplier_authorizations add column superseded_by uuid references fh.supplier_authorizations(id) on delete restrict;
alter table fh.supplier_authorizations add constraint sa_verified_who_chk check (not verified or (verified_by is not null and verified_at is not null and doc_sha256 is not null));
create unique index supplier_authorizations_current_uq on fh.supplier_authorizations (supplier_id, lower(manufacturer)) where superseded_by is null;
-- B-10: contact fallbacks, first contact and suppression.
alter table fh.supplier_contacts add column phone_digits text check (phone_digits ~ '^[0-9]{7,15}$');
alter table fh.supplier_contacts add column first_contact_status text not null default 'never_contacted'
  check (first_contact_status in ('never_contacted','adam_approved','contacted','replied'));
alter table fh.supplier_contacts add column suppression text check (suppression in ('declined','bounced','opted_out'));
alter table fh.agency_contacts add column sub_tier text;
alter table fh.agency_contacts add column last_interaction_ref text;
alter table fh.agency_contacts add column first_contact_status text not null default 'never_contacted'
  check (first_contact_status in ('never_contacted','adam_approved','contacted','replied'));
alter table fh.agency_contacts add column suppression text check (suppression in ('declined','bounced','opted_out'));
create unique index supplier_contacts_name_phone_uq on fh.supplier_contacts (supplier_id, lower(full_name), phone_digits)
  where phone_digits is not null;
create unique index agency_contacts_name_uq on fh.agency_contacts (lower(agency), lower(coalesce(office,'')), lower(full_name));
-- B-11: spec origin statement (never assumed; NDAA unknown unless the supplier states it in writing).
alter table fh.spec_links add column doc_sha256 text check (doc_sha256 ~ '^[0-9a-f]{64}$');
alter table fh.spec_links add column model_part_no text;
alter table fh.spec_links add column origin_statement text not null default 'unknown' check (origin_statement in ('taa','baa','ndaa','unknown'));
alter table fh.spec_links add column origin_doc_ref text;
alter table fh.spec_links add constraint spec_origin_doc_chk check (origin_statement = 'unknown' or origin_doc_ref is not null);
-- B-12: quote terms.
alter table fh.supplier_quotes add column lead_time_basis text check (lead_time_basis in ('after_receipt_of_order','from_stock'));
alter table fh.supplier_quotes add column warranty_honoured_by text;
alter table fh.supplier_quotes add column warranty_registration text;
alter table fh.supplier_quotes add column sales_tax_handling text;
alter table fh.supplier_quotes add column return_restocking text;
alter table fh.supplier_quotes add column minimum_order text;
-- B-13: award CLINs, CO contact, doc hash.
alter table fh.buyer_awards add column co_contact_id uuid references fh.agency_contacts(id) on delete restrict;
alter table fh.buyer_awards add column doc_sha256 text check (doc_sha256 ~ '^[0-9a-f]{64}$');
create table fh.buyer_award_clins (
  id             uuid primary key default gen_random_uuid(),
  buyer_award_id uuid not null references fh.buyer_awards(id) on delete restrict,
  clin           text not null,
  description    text,
  quantity       numeric(14,3),
  unit           text,
  unit_price     numeric(14,2),
  extended_price numeric(14,2) not null,
  funded_amount  numeric(14,2) not null default 0,
  created_at     timestamptz not null default now(),
  unique (buyer_award_id, clin)
);
-- B-14: supplier PO send evidence (sending stays Adam's).
alter table fh.supplier_purchase_orders add column sent_evidence_ref text;
alter table fh.supplier_purchase_orders add constraint spo_sent_evidence_chk check (
  status in ('draft','pending_approval','approved','cancelled') or sent_evidence_ref is not null);
-- B-15: delivery record (carrier proof) per milestone, beside the buyer acceptance.
create table fh.milestone_deliveries (
  id               uuid primary key default gen_random_uuid(),
  milestone_id     uuid not null references fh.contract_milestones(id) on delete restrict,
  delivered_at     timestamptz not null,
  carrier          text,
  tracking_ref     text,
  delivery_doc_ref text not null,
  recorded_by      uuid references auth.users(id) on delete restrict,
  created_at       timestamptz not null default now()
);
alter table fh.buyer_acceptances add column delivery_doc_ref text;
-- B-16: invoice issue evidence (IPP/PIEE confirmation or sent message id).
alter table fh.contract_invoices add column issue_evidence_ref text;
alter table fh.contract_invoices add constraint ci_issue_evidence_chk check (
  status in ('draft','approved_for_issue','void') or issue_evidence_ref is not null);
-- B-17: close record lessons; loss winner and price if public; debrief draft. Net profit stays computed (F11 A).
alter table fh.contract_closeouts add column lessons text;
alter table fh.contract_closeouts add column winner_name text;
alter table fh.contract_closeouts add column winner_price numeric(14,2);
alter table fh.contract_closeouts add column debrief_draft_ref text;

-- Every record under a contract, with its FH number (inbox card, detail page, documents, POs, invoices).
create view fh.v_contract_numbered with (security_invoker = true) as
select 'bid_packet'::text as record_kind, b.id as record_id, c.id as contract_id, c.fh_number from fh.bid_packets b join fh.contracts c on c.id = b.contract_id
union all select 'buyer_award', a.id, c.id, c.fh_number from fh.buyer_awards a join fh.contracts c on c.id = a.contract_id
union all select 'supplier_po', s.id, c.id, c.fh_number from fh.supplier_purchase_orders s join fh.contracts c on c.id = s.contract_id
union all select 'invoice', i.id, c.id, c.fh_number from fh.contract_invoices i join fh.contracts c on c.id = i.contract_id
union all select 'closeout', x.id, c.id, c.fh_number from fh.contract_closeouts x join fh.contracts c on c.id = x.contract_id;

-- -------------------------------------------------------------------------------------
-- 18. Correspondence, Unfiled tray, workspace, notes, files. Admin only (RLS in 16).
--     Bank letters and W-9s never sit here: they go to fh.restricted_documents.
--     Filing is always a person's act: nothing auto-files from the Unfiled tray.
-- -------------------------------------------------------------------------------------
create table fh.correspondence_threads (
  id                     uuid primary key default gen_random_uuid(),
  subject                text not null,
  mailbox                text not null,                 -- source mailbox address, from business-facts.md
  solicitation_group_key text,                          -- K2 group once filed to a solicitation
  bd_opportunity_id      uuid references public.bd_opportunities(id) on delete restrict,
  contract_id            uuid references fh.contracts(id) on delete restrict,
  filed_state            text not null default 'unfiled' check (filed_state in ('unfiled','filed')),
  filed_by               uuid references auth.users(id) on delete restrict,
  filed_at               timestamptz,
  created_at             timestamptz not null default now(),
  archived_at            timestamptz,
  constraint ct_unfiled_chk check (filed_state <> 'unfiled'
                                   or (solicitation_group_key is null and contract_id is null and bd_opportunity_id is null)),
  -- filed only by a named person at a named time; no auto-guess path exists
  constraint ct_filed_chk check (filed_state <> 'filed'
                                 or (filed_by is not null and filed_at is not null
                                     and (solicitation_group_key is not null or contract_id is not null)))
);
create table fh.correspondence_messages (
  id            uuid primary key default gen_random_uuid(),
  thread_id     uuid not null references fh.correspondence_threads(id) on delete restrict,
  sender        text not null,
  sent_at       timestamptz not null,
  direction     text not null check (direction in ('inbound','outbound')),
  body_text     text not null,
  original_link text not null unique,                   -- message id / web link to the original
  created_at    timestamptz not null default now()
);
create table fh.correspondence_attachments (
  id                     uuid primary key default gen_random_uuid(),
  message_id             uuid not null references fh.correspondence_messages(id) on delete restrict,
  file_name              text not null,
  doc_kind               text not null default 'other'
                         check (doc_kind in ('solicitation','amendment','supplier_quote','spec','award',
                                             'w9','bank_letter','other')),
  file_ref               text,
  restricted_document_id uuid references fh.restricted_documents(id) on delete restrict,
  sha256                 text check (sha256 ~ '^[0-9a-f]{64}$'),
  created_at             timestamptz not null default now(),
  constraint catt_restricted_chk check (
    (doc_kind in ('w9','bank_letter') and file_ref is null and restricted_document_id is not null)
    or (doc_kind not in ('w9','bank_letter') and file_ref is not null and restricted_document_id is null))
);
-- Supplier quote state: arrives as 'received, not checked'.
alter table fh.supplier_quotes add column review_state text not null default 'received_not_checked'
  check (review_state in ('received_not_checked','checked','rejected'));
alter table fh.supplier_quotes add column source_message_id uuid references fh.correspondence_messages(id) on delete restrict;

-- Carry-over: when a contract gets its number, threads already filed to its solicitation group move under it.
create or replace function fh.carry_over_threads(p_contract uuid)
returns integer language plpgsql security definer set search_path = fh, public as $$
declare n integer; k text;
begin
  select solicitation_group_key into k from fh.contracts where id = p_contract;
  if k is null then return 0; end if;
  update fh.correspondence_threads set contract_id = p_contract
   where filed_state = 'filed' and solicitation_group_key = k and contract_id is null;
  get diagnostics n = row_count;
  return n;
end;
$$;
revoke all on function fh.carry_over_threads(uuid) from public, anon, authenticated;

-- One thread list per solicitation group; and the Unfiled tray.
create view fh.v_group_threads with (security_invoker = true) as
select t.solicitation_group_key, t.id as thread_id, t.subject, t.contract_id, c.fh_number,
       max(m.sent_at) as last_message_at, count(m.id) as message_count
from fh.correspondence_threads t
left join fh.contracts c on c.id = t.contract_id
left join fh.correspondence_messages m on m.thread_id = t.id
where t.filed_state = 'filed' and t.archived_at is null
group by t.solicitation_group_key, t.id, t.subject, t.contract_id, c.fh_number;
create view fh.v_unfiled_tray with (security_invoker = true) as
select t.id as thread_id, t.subject, t.mailbox, max(m.sent_at) as last_message_at, count(m.id) as message_count
from fh.correspondence_threads t left join fh.correspondence_messages m on m.thread_id = t.id
where t.filed_state = 'unfiled' and t.archived_at is null
group by t.id, t.subject, t.mailbox;

-- 'Your part' (Adam) and 'Office is doing' items, each with an owner and a due date.
create table fh.workspace_items (
  id                     uuid primary key default gen_random_uuid(),
  contract_id            uuid references fh.contracts(id) on delete restrict,
  solicitation_group_key text,
  lane                   text not null check (lane in ('your_part','office_doing')),
  title                  text not null,
  owner_role             text not null,     -- 'adam' or an employee slug
  owner_user_id          uuid references auth.users(id) on delete restrict,
  due_on                 date not null,
  status                 text not null default 'open' check (status in ('open','done','dropped')),
  done_at                timestamptz,
  created_at             timestamptz not null default now(),
  updated_at             timestamptz not null default now(),
  constraint wi_subject_chk check (contract_id is not null or solicitation_group_key is not null),
  constraint wi_lane_owner_chk check ((lane = 'your_part') = (owner_role = 'adam')),
  constraint wi_done_chk check (status <> 'done' or done_at is not null)
);
create table fh.contract_notes (
  id          uuid primary key default gen_random_uuid(),
  contract_id uuid not null references fh.contracts(id) on delete restrict,
  body        text not null,
  author_role text not null,
  author_id   uuid references auth.users(id) on delete restrict,
  created_at  timestamptz not null default now(),
  archived_at timestamptz,
  constraint cn_no_long_digits_chk check (body !~ '[0-9]{9,}')
);
create table fh.contract_files (
  id          uuid primary key default gen_random_uuid(),
  contract_id uuid not null references fh.contracts(id) on delete restrict,
  file_name   text not null,
  doc_kind    text not null default 'other' check (doc_kind not in ('w9','bank_letter')),  -- those are restricted
  file_ref    text not null,
  sha256      text check (sha256 ~ '^[0-9a-f]{64}$'),
  uploaded_by uuid references auth.users(id) on delete restrict,
  created_at  timestamptz not null default now(),
  archived_at timestamptz
);
create trigger workspace_items_touch before update on fh.workspace_items
  for each row execute function fh.desk_touch_updated_at();

-- -------------------------------------------------------------------------------------
-- 18b. Correspondence ingest columns and tables (correspondence-ingest-design.md s4, s8, s11, s13;
--      job 2026-12-24-adam-fh-contracts-correspondence-ingest-part1, 2026-12-25).
--      Rule 1 of the match order links one conversation across both company mailboxes by the
--      email's own headers (Message-ID, In-Reply-To, References). Outlook's conversation id is
--      different in each mailbox, so it is kept only as a second test.
--      Rules 1 to 4 are exact matches, not guesses: a thread they file records the rule.
--      Only 'manual' (Adam's one click from the Unfiled tray) needs a named person.
-- -------------------------------------------------------------------------------------
alter table fh.correspondence_threads
  add column filed_rule text check (filed_rule in ('thread','fh_number','solicitation_no','contact','manual')),
  add column candidate_contract_ids uuid[] not null default '{}',
  add constraint ct_mailbox_chk check (mailbox in ('draopierce@faithandharmonyllc.com','info@faithandharmonyllc.com')),
  add constraint ct_rule_state_chk check ((filed_state = 'filed') = (filed_rule is not null)),
  add constraint ct_candidates_chk check (filed_state = 'unfiled' or cardinality(candidate_contract_ids) = 0);
alter table fh.correspondence_threads drop constraint ct_filed_chk;
alter table fh.correspondence_threads add constraint ct_filed_chk check (filed_state <> 'filed'
  or ((solicitation_group_key is not null or contract_id is not null)
      and filed_at is not null
      and (filed_rule <> 'manual' or filed_by is not null)));

alter table fh.correspondence_messages
  add column mailbox                 text not null check (mailbox in ('draopierce@faithandharmonyllc.com','info@faithandharmonyllc.com')),
  add column folder                  text not null check (folder in ('inbox','sent','junk')),
  add column internet_message_id     text not null unique,     -- RFC 5322 Message-ID
  add column in_reply_to             text,
  add column reference_ids           text[] not null default '{}',
  add column outlook_conversation_id text,
  add column subject                 text not null default '',
  add column recipients              text[] not null default '{}',
  add column has_restricted          boolean not null default false,
  add constraint cm_direction_folder_chk check ((folder = 'sent') = (direction = 'outbound')),
  add constraint cm_no_long_digits_chk check (body_text !~ '[0-9]{9,}' or has_restricted);
create index cm_in_reply_to_idx on fh.correspondence_messages (in_reply_to);
create index cm_conv_idx on fh.correspondence_messages (mailbox, outlook_conversation_id);

-- Rule 1 lookup: the filed thread a new message replies to, in either mailbox. Exactly one or none.
create or replace function fh.thread_for_reply(p_in_reply_to text, p_reference_ids text[],
                                               p_mailbox text, p_conversation_id text)
returns uuid language sql stable security invoker set search_path = fh, public as $$
  with hits as (
    select distinct m.thread_id
    from fh.correspondence_messages m join fh.correspondence_threads t on t.id = m.thread_id
    where t.filed_state = 'filed' and t.archived_at is null
      and (m.internet_message_id = p_in_reply_to
           or m.internet_message_id = any(coalesce(p_reference_ids, '{}'))
           or (p_conversation_id is not null and m.mailbox = p_mailbox
               and m.outlook_conversation_id = p_conversation_id)))
  select case when (select count(*) from hits) = 1 then (select thread_id from hits) end;
$$;
revoke all on function fh.thread_for_reply(text, text[], text, text) from public, anon;

-- Cursor per mailbox folder, and a skip record that holds no message text.
create table fh.correspondence_ingest_log (
  id                  uuid primary key default gen_random_uuid(),
  kind                text not null check (kind in ('cursor','skip')),
  mailbox             text not null check (mailbox in ('draopierce@faithandharmonyllc.com','info@faithandharmonyllc.com')),
  folder              text not null check (folder in ('inbox','sent','junk')),
  cursor_value        text,
  internet_message_id text,
  reason              text check (reason in ('excluded_signin','excluded_password','excluded_tyton',
                                             'excluded_personal','not_candidate','not_a_contract')),
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  constraint cil_kind_chk check (
    (kind = 'cursor' and cursor_value is not null and internet_message_id is null and reason is null)
    or (kind = 'skip' and internet_message_id is not null and reason is not null and cursor_value is null))
);
create unique index cil_cursor_uq on fh.correspondence_ingest_log (mailbox, folder) where kind = 'cursor';
create unique index cil_skip_uq on fh.correspondence_ingest_log (internet_message_id) where kind = 'skip';
create trigger cil_touch before update on fh.correspondence_ingest_log
  for each row execute function fh.desk_touch_updated_at();

-- Office-written reply drafts for Adam. From draopierce@ only. No 'sent' state: the desk has no send path;
-- a reply Adam sends himself comes back through the Sent Items read.
create table fh.reply_drafts (
  id           uuid primary key default gen_random_uuid(),
  thread_id    uuid not null references fh.correspondence_threads(id) on delete restrict,
  from_mailbox text not null default 'draopierce@faithandharmonyllc.com'
               check (from_mailbox = 'draopierce@faithandharmonyllc.com'),
  body         text not null,
  status       text not null default 'draft' check (status in ('draft','discarded')),
  written_by   text not null,               -- employee slug
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);
create trigger reply_drafts_touch before update on fh.reply_drafts
  for each row execute function fh.desk_touch_updated_at();

-- -------------------------------------------------------------------------------------
-- 14. updated_at triggers
-- -------------------------------------------------------------------------------------
create trigger desk_pursuits_touch before update on fh.desk_pursuits
  for each row execute function fh.desk_touch_updated_at();
create trigger bid_packets_touch before update on fh.bid_packets
  for each row execute function fh.desk_touch_updated_at();
create trigger cmr_touch before update on fh.compliance_matrix_rows
  for each row execute function fh.desk_touch_updated_at();
create trigger suppliers_touch before update on fh.suppliers
  for each row execute function fh.desk_touch_updated_at();
create trigger buyer_awards_touch before update on fh.buyer_awards
  for each row execute function fh.desk_touch_updated_at();
create trigger spo_touch before update on fh.supplier_purchase_orders
  for each row execute function fh.desk_touch_updated_at();
create trigger ci_touch before update on fh.contract_invoices
  for each row execute function fh.desk_touch_updated_at();

-- -------------------------------------------------------------------------------------
-- 15. Read-only views (security_invoker so the caller's RLS applies)
-- -------------------------------------------------------------------------------------
-- AP per supplier PO: committed (approved PO) minus cleared out (F19).
create view fh.v_contract_ap with (security_invoker = true) as
select po.id as supplier_po_id, po.buyer_award_id, po.supplier_id,
       po.amount as committed_amount,
       coalesce(sum(cp.amount) filter (where cp.ledger_status <> 'unverified'), 0) as cleared_amount,
       coalesce(sum(cp.amount) filter (where cp.ledger_status = 'unverified'), 0)  as unverified_amount,
       po.amount - coalesce(sum(cp.amount) filter (where cp.ledger_status <> 'unverified'), 0) as open_ap
from fh.supplier_purchase_orders po
left join fh.contract_ap_bills b on b.supplier_po_id = po.id and b.status <> 'void'
left join fh.cleared_payments cp on cp.ap_bill_id = b.id
where po.status not in ('draft','pending_approval','cancelled')
group by po.id;

-- AR aging per issued invoice (F20); 61+ goes to Adam (Standing Approval 7).
create view fh.v_contract_ar_aging with (security_invoker = true) as
select i.id as invoice_id, i.milestone_id, i.invoice_no, i.amount, i.issued_at, i.due_at,
       coalesce(sum(cp.amount) filter (where cp.ledger_status <> 'unverified'), 0) as cleared_amount,
       i.amount - coalesce(sum(cp.amount) filter (where cp.ledger_status <> 'unverified'), 0) as open_ar,
       case when i.issued_at is null then 'not_issued'
            when now() - i.issued_at <= interval '30 days' then '0-30'
            when now() - i.issued_at <= interval '60 days' then '31-60'
            else '61+' end as age_bucket
from fh.contract_invoices i
left join fh.cleared_payments cp on cp.invoice_id = i.id
where i.kind = 'invoice' and i.status in ('submitted','issued','partially_paid','paid','disputed')   -- submitted: section 19.8
group by i.id;

-- Committed vs cleared per supplier PO line total (F22).
create view fh.v_commit_vs_cleared with (security_invoker = true) as
select ap.supplier_po_id, ap.committed_amount, ap.cleared_amount,
       ap.committed_amount - ap.cleared_amount as variance,
       (ap.cleared_amount > ap.committed_amount) as overpayment_flag
from fh.v_contract_ap ap;

-- Derived desk stage (lifecycle.md section 3). Never stored, never typed.
create view fh.v_desk_stage with (security_invoker = true) as
select o.id as bd_opportunity_id,
       p.pursuit_status, bp.bid_status, ba.award_status,
       case
         when cc.id is not null then cc.close_kind
         when p.pursuit_status in ('declined','expired','withdrawn') then p.pursuit_status
         when ba.award_status in ('lost','no_award','cancelled') then ba.award_status
         when exists (select 1 from fh.contract_invoices i join fh.contract_milestones m on m.id = i.milestone_id
                      where m.buyer_award_id = ba.id and i.status in ('submitted','issued','partially_paid','disputed')) then 'cash'
         when exists (select 1 from fh.buyer_acceptances a join fh.contract_milestones m on m.id = a.milestone_id
                      where m.buyer_award_id = ba.id) then 'invoice'
         when ba.award_status = 'award_verified' and (bp.needs_supplier = false or exists (
                select 1 from fh.supplier_purchase_orders s where s.buyer_award_id = ba.id
                and s.status not in ('draft','pending_approval','cancelled'))) then 'delivery_and_acceptance'
         when ba.award_status = 'award_verified' and exists (
                select 1 from fh.supplier_purchase_orders s where s.buyer_award_id = ba.id) then 'supplier_po'
         when ba.award_status = 'award_verified' then 'award'
         when bp.bid_status = 'submitted' then 'submitted_receipt'
         when bp.bid_status in ('ready_for_approval','approved') then 'ceo_approval'
         when bp.id is not null then 'bid_packet'
         when exists (select 1 from fh.supplier_quotes q where q.bd_opportunity_id = o.id
                      and q.superseded_by is null and (q.valid_until is null or q.valid_until >= current_date))
              and p.pursuit_status = 'accepted_for_pursuit' then 'finance_gate'
         when p.pursuit_status = 'accepted_for_pursuit' then 'supplier_quotes'
         when p.pursuit_status = 'on_hold' then 'on_hold'
         when coalesce(o.raw->>'type','') in ('Award Notice','Justification') then 'award_intel'  -- B-4
         when nullif(o.raw->>'type','') is null then 'type_unknown'                                -- B-4: cannot be accepted
         when p.id is not null or o.decision in ('NEEDS_REVIEW','BID','TEAMING','HELD') then 'ceo_inbox'
         else 'screen'
       end as desk_stage
from public.bd_opportunities o
left join fh.desk_pursuits p on p.bd_opportunity_id = o.id
left join fh.bid_packets bp on bp.pursuit_id = p.id
left join lateral (select * from fh.buyer_awards b where b.bd_opportunity_id = o.id
                   order by (b.award_status = 'award_verified') desc, b.created_at desc limit 1) ba on true
left join fh.contract_closeouts cc on cc.bd_opportunity_id = o.id
-- RL-1 (fix part5): same admin filter as fh.v_opportunity_groups; base rows are public.bd_opportunities.
where fh.desk_is_admin() or current_user not in ('authenticated', 'anon');

-- -------------------------------------------------------------------------------------
-- 16. RLS: admin only, no DELETE policy anywhere, no anon/public policy.
-- -------------------------------------------------------------------------------------
do $rls$
declare
  t text;
  desk_tables text[] := array[
    'desk_pursuits','bid_packets','bid_packet_revisions','compliance_matrix_rows',
    'finance_gate_results','suppliers','supplier_authorizations','supplier_contacts',
    'agency_contacts','supplier_quotes','supplier_quote_lines','spec_links',
    'contract_approvals','buyer_awards','buyer_award_mods','supplier_purchase_orders',
    'supplier_po_lines','po_receipts','contract_milestones','buyer_acceptances',
    'contract_invoices','contract_ap_bills','cleared_payments','contract_closeouts',
    'past_performance_records','desk_events',
    'contracts','contract_number_counters','buyer_award_clins','milestone_deliveries',
    'correspondence_threads','correspondence_messages','correspondence_attachments',
    'workspace_items','contract_notes','contract_files',
    'correspondence_ingest_log','reply_drafts'];
begin
  foreach t in array desk_tables loop
    execute format('alter table fh.%I enable row level security', t);
    execute format('alter table fh.%I force row level security', t);
    execute format('revoke all on fh.%I from anon', t);
    execute format('create policy %I on fh.%I for select to authenticated using (fh.desk_is_admin())',
                   'admin_select_' || t, t);
    execute format('create policy %I on fh.%I for insert to authenticated with check (fh.desk_is_admin())',
                   'admin_insert_' || t, t);
    if t not in ('desk_events','correspondence_messages') then   -- append-only logs
      execute format('create policy %I on fh.%I for update to authenticated using (fh.desk_is_admin()) with check (fh.desk_is_admin())',
                     'admin_update_' || t, t);
    end if;
    -- COR-2 (fix part3, 2026-12-26): no service_role USING(true) policy. service_role has
    -- BYPASSRLS, so such a policy changed nothing and only copied the proposals pattern.
  end loop;
end
$rls$;

-- Restricted documents: admin only, no service_role policy, no view, no update of the pointer.
alter table fh.restricted_documents enable row level security;
alter table fh.restricted_documents force row level security;
revoke all on fh.restricted_documents from anon;
create policy admin_select_restricted_documents on fh.restricted_documents
  for select to authenticated using (fh.desk_is_admin());
create policy admin_insert_restricted_documents on fh.restricted_documents
  for insert to authenticated with check (fh.desk_is_admin());

revoke all on fh.v_desk_stage, fh.v_contract_ap, fh.v_contract_ar_aging,
              fh.v_commit_vs_cleared, fh.v_opportunity_groups, fh.v_contract_numbered,
              fh.v_group_threads, fh.v_unfiled_tray from anon;

-- Storage (proposal, commented: creating a bucket is a data change in storage.buckets and
-- is applied only with the migration, after approval):
-- insert into storage.buckets (id, name, public) values ('contracts-restricted','contracts-restricted', false);
-- create policy restricted_admin_read on storage.objects for select to authenticated
--   using (bucket_id = 'contracts-restricted' and fh.desk_is_admin());
-- create policy restricted_admin_write on storage.objects for insert to authenticated
--   with check (bucket_id = 'contracts-restricted' and fh.desk_is_admin());

-- -------------------------------------------------------------------------------------
-- 17c. Fixes F1-F5 (phase1-local-test-results.md section 9), job
--      2026-12-26-adam-fh-desk-schema-fix-part1, 2026-12-26
-- -------------------------------------------------------------------------------------
-- DD-7 (F1, F2): a D13 (duplicate) decline links the kept row and is refused without it.
--   The kept row is the inbox row (public.bd_opportunities) that stays, so the link works
--   whether or not the kept row has a pursuit of its own yet.
alter table fh.desk_pursuits add column duplicate_of_opportunity_id uuid
  references public.bd_opportunities(id) on delete restrict;
alter table fh.desk_pursuits add constraint desk_pursuits_d13_kept_chk check (
  decline_reason is distinct from 'D13' or duplicate_of_opportunity_id is not null);
alter table fh.desk_pursuits add constraint desk_pursuits_dup_link_chk check (
  duplicate_of_opportunity_id is null
  or (decline_reason = 'D13' and duplicate_of_opportunity_id <> bd_opportunity_id));
-- DD-9 (F3): same normalized name, different EIN last 4 is accepted (suppliers_dedup_uq keys on
--   the identifier) and flagged here. The view never shows the EIN digits (no W-9 contents on screen).
create view fh.v_supplier_dedup_flags with (security_invoker = true) as
select s.id as supplier_id, o.id as other_supplier_id, s.normalized_name,
       'same name, different EIN'::text as dedup_flag
from fh.suppliers s
join fh.suppliers o on o.normalized_name = s.normalized_name and o.id <> s.id and o.archived_at is null
where s.archived_at is null
  and s.ein_last4 is not null and o.ein_last4 is not null and s.ein_last4 <> o.ein_last4;
revoke all on fh.v_supplier_dedup_flags from anon;
-- DD-13 (F4, F5): superseding works in one transaction; two current authorizations stay refused.
--   The self-reference FK is checked at commit, so "mark old, then insert new" works.
--   "One current" becomes a deferrable exclusion constraint, immediate by default: a plain second
--   current row is still refused at once; a transaction that supersedes may defer it
--   (set constraints fh.supplier_authorizations_current_uq deferred) and is checked at commit.
--   fh.supersede_supplier_authorization() does both steps in one call for the app (PostgREST
--   cannot run two statements in one transaction).
alter table fh.supplier_authorizations drop constraint supplier_authorizations_superseded_by_fkey;
alter table fh.supplier_authorizations add constraint supplier_authorizations_superseded_by_fkey
  foreign key (superseded_by) references fh.supplier_authorizations(id) on delete restrict
  deferrable initially deferred;
alter table fh.supplier_authorizations add constraint sa_not_self_superseded_chk
  check (superseded_by is distinct from id);
drop index fh.supplier_authorizations_current_uq;
alter table fh.supplier_authorizations add constraint supplier_authorizations_current_uq
  exclude using btree (supplier_id with =, (lower(manufacturer)) with =) where (superseded_by is null)
  deferrable initially immediate;
create function fh.supersede_supplier_authorization(p_old uuid, p_kind text,
                                                    p_doc_ref text default null, p_valid_until date default null)
returns uuid language plpgsql security invoker set search_path = fh, public as $$
declare o fh.supplier_authorizations; n uuid := gen_random_uuid();
begin
  select * into o from fh.supplier_authorizations where id = p_old for update;
  if not found then raise exception 'supplier authorization % not found', p_old; end if;
  if o.superseded_by is not null then raise exception 'supplier authorization % is already superseded', p_old; end if;
  update fh.supplier_authorizations set superseded_by = n where id = p_old;
  insert into fh.supplier_authorizations(id, supplier_id, manufacturer, kind, doc_ref, valid_until)
  values (n, o.supplier_id, o.manufacturer, p_kind, p_doc_ref, p_valid_until);
  return n;
end;
$$;
revoke all on function fh.supersede_supplier_authorization(uuid, text, text, date) from public, anon;
grant execute on function fh.supersede_supplier_authorization(uuid, text, text, date) to authenticated, service_role;

-- -------------------------------------------------------------------------------------
-- 19. Contract management after award (contract-management-design.md; Adam directive 2026-12-24 #0;
--     job 2026-12-24-adam-fh-contracts-desk-contract-management-part2, 2026-12-26).
--     Every table hangs from fh.contracts. Admin only, no DELETE policy, nothing for anon or public.
--     A null amount is Unknown and is shown as Unknown, never as 0.
--     Nothing here sends, submits, signs or pays: those steps stay Adam's and are recorded with evidence.
--     Not an accounting system: no ledger, no indirect rates, no timekeeping.
-- -------------------------------------------------------------------------------------

-- 19.1 Contract type (design section 4) ------------------------------------------------
create domain fh.contract_type as text check (value in (
  'firm_fixed_price','fixed_price_economic_price_adjustment','fixed_price_incentive','cost_plus_fixed_fee',
  'cost_plus_incentive_fee','cost_plus_award_fee','cost_no_fee','cost_sharing','time_and_materials',
  'labor_hour','unknown'));
-- progress_payments: null = not checked yet. True when the solicitation offers progress payments based on
-- costs or on a percentage or stage of completion.
alter table fh.desk_pursuits
  add column expected_contract_type fh.contract_type not null default 'unknown',
  add column progress_payments boolean;
alter table fh.contracts
  add column contract_type fh.contract_type not null default 'unknown',
  add column progress_payments boolean;

-- The one place that lists the types DFARS 242.7502(a) ties to an accounting system. Null = Unknown.
create function fh.needs_approved_accounting_system(p_type text, p_progress_payments boolean)
returns boolean language sql immutable set search_path = fh, public as $$
  select case
    when p_type like 'cost\_%' or p_type in ('fixed_price_incentive','time_and_materials','labor_hour') then true
    when p_progress_payments then true
    when p_type is null or p_type = 'unknown' or p_progress_payments is null then null
    else false end
$$;
create function fh.accounting_system_notice(p_type text, p_progress_payments boolean)
returns text language sql immutable set search_path = fh, public as $$
  select case
    when fh.needs_approved_accounting_system(p_type, p_progress_payments) then 'needs an approved accounting system'
    when p_type is null or p_type = 'unknown' then 'contract type unknown: check the solicitation'
    when p_progress_payments is null then 'progress payments not checked: check the solicitation' end
$$;

-- The type read from the solicitation follows the pursuit onto the contract when Adam accepts it.
create function fh.contracts_copy_type()
returns trigger language plpgsql set search_path = fh, public as $$
begin
  if new.pursuit_id is not null then
    select case when new.contract_type = 'unknown' then p.expected_contract_type else new.contract_type end,
           coalesce(new.progress_payments, p.progress_payments)
      into new.contract_type, new.progress_payments
      from fh.desk_pursuits p where p.id = new.pursuit_id;
  end if;
  return new;
end;
$$;
create trigger contracts_copy_type_trg before insert on fh.contracts
  for each row execute function fh.contracts_copy_type();

-- Day counts the office may change without a code change. Funding thresholds are never here: they live on
-- the contract's own clause row.
create table fh.desk_settings (
  key        text primary key check (key in ('forecast_max_age_days','invoice_submit_days','invoice_rejected_days',
                                             'mod_sign_days','proof_lead_days','affirmation_lead_days','option_lead_days')),
  value_days integer not null check (value_days between 0 and 365),
  meaning    text not null,
  updated_at timestamptz not null default now()
);
insert into fh.desk_settings(key, value_days, meaning) values
  ('forecast_max_age_days', 30, 'a cost forecast older than this counts as missing'),
  ('invoice_submit_days',    5, 'days after buyer acceptance for Adam to submit an approved invoice'),
  ('invoice_rejected_days',  3, 'days after a rejection for Adam to approve the corrected invoice'),
  ('mod_sign_days',          5, 'days after an unsigned mod arrives for Adam to review it'),
  ('proof_lead_days',       30, 'days before a clause proof date that its reminder is due'),
  ('affirmation_lead_days', 60, 'days before the yearly CMMC affirmation that its reminder shows'),
  ('option_lead_days',      30, 'days before the first option date that its reminder shows, when no window start is given');
create function fh.setting_days(p_key text)
returns integer language sql stable security invoker set search_path = fh, public as $$
  select value_days from fh.desk_settings where key = p_key
$$;
create function fh.today() returns date language sql stable set search_path = fh, public as $$
  select (now() at time zone 'America/New_York')::date
$$;

-- 19.2 Clause library and the clause list per contract (design 3.4) ----------------------
create table fh.clause_library (
  id                    uuid primary key default gen_random_uuid(),
  clause_number         text not null,
  regulation            text not null check (regulation in ('FAR','DFARS','agency','SBA')),
  title                 text not null,
  clause_date           text not null default '',
  source_url            text not null,
  retrieved_on          date not null,
  requirement_summary   text not null,
  default_flowdown      text not null check (default_flowdown in ('required','required_if','no','unknown')),
  flowdown_condition    text,
  flags                 text[] not null default '{}',
  notice_threshold_pct  numeric(5,2) check (notice_threshold_pct > 0 and notice_threshold_pct <= 100),
  notice_lookahead_days integer check (notice_lookahead_days > 0),
  notice_measure        text check (notice_measure in ('costs_incurred','amount_payable_incl_termination')),
  subcontract_limit_pct numeric(5,2) check (subcontract_limit_pct > 0 and subcontract_limit_pct <= 100),
  created_at            timestamptz not null default now(),
  unique (clause_number, clause_date),
  constraint cl_notice_chk check (num_nonnulls(notice_threshold_pct, notice_lookahead_days, notice_measure) in (0,3)),
  constraint cl_condition_chk check (default_flowdown <> 'required_if' or flowdown_condition is not null)
);
create table fh.contract_clauses (
  id                    uuid primary key default gen_random_uuid(),
  contract_id           uuid not null references fh.contracts(id) on delete restrict,
  clause_library_id     uuid references fh.clause_library(id) on delete restrict,  -- null: agency text with no library row
  clause_number         text not null,
  clause_date           text not null default '',
  incorporated          text not null check (incorporated in ('full_text','by_reference')),
  requirement           text not null,
  owner_role            text not null,                 -- 'adam' or an employee slug
  proof_doc_ref         text,
  proof_status          text not null default 'none' check (proof_status in ('none','in_progress','met','not_applicable')),
  proof_due_on          date,                          -- the clause's own date, if it has one
  last_affirmed_on      date,                          -- cmmc rows: last yearly SPRS affirmation
  flowdown              text not null default 'unknown' check (flowdown in ('required','required_if','no','unknown')),
  flowdown_note         text,
  flags                 text[] not null default '{}',
  notice_threshold_pct  numeric(5,2) check (notice_threshold_pct > 0 and notice_threshold_pct <= 100),
  notice_lookahead_days integer check (notice_lookahead_days > 0),
  notice_measure        text check (notice_measure in ('costs_incurred','amount_payable_incl_termination')),
  subcontract_limit_pct numeric(5,2) check (subcontract_limit_pct > 0 and subcontract_limit_pct <= 100),
  portal                text check (portal in ('piee_wawf','ipp','buyer_portal_other','email','mail')),
  required_forms        text[] not null default '{}' check (required_forms <@ array['sf1034','sf1035']),
  source_doc_ref        text,                          -- page of this contract the clause sits on
  verified_by           uuid references auth.users(id) on delete restrict,
  verified_at           timestamptz,
  created_at            timestamptz not null default now(),
  updated_at            timestamptz not null default now(),
  unique (contract_id, clause_number, clause_date),
  constraint cc_flags_chk check (flags <@ array['cmmc','domestic_sourcing','limitations_on_subcontracting',
    'nonmanufacturer_rule','funding_limit','invoice_form','e_invoicing','option']),
  constraint ccl_notice_chk check (num_nonnulls(notice_threshold_pct, notice_lookahead_days, notice_measure) in (0,3)),
  constraint ccl_notice_flag_chk check (notice_threshold_pct is null
    or ('funding_limit' = any(flags) and source_doc_ref is not null)),
  constraint ccl_verified_chk check ((verified_at is null) = (verified_by is null)
    and (verified_at is null or source_doc_ref is not null)),
  -- a verified funding clause must carry its own numbers: no silent "no alert"
  constraint ccl_funding_verified_chk check (verified_at is null or not ('funding_limit' = any(flags))
    or notice_threshold_pct is not null),
  constraint ccl_portal_chk check (portal is null or 'e_invoicing' = any(flags)),
  constraint ccl_forms_chk check (cardinality(required_forms) = 0 or 'invoice_form' = any(flags)),
  constraint ccl_proof_chk check (proof_status <> 'met' or proof_doc_ref is not null),
  constraint ccl_no_long_digits_chk check ((requirement || ' ' || coalesce(flowdown_note,'')) !~ '[0-9]{9,}')
);
create trigger contract_clauses_touch before update on fh.contract_clauses
  for each row execute function fh.desk_touch_updated_at();
alter table fh.clause_library add constraint cl_flags_chk check (flags <@ array['cmmc','domestic_sourcing',
  'limitations_on_subcontracting','nonmanufacturer_rule','funding_limit','invoice_form','e_invoicing','option']);

-- 19.3 Option periods (design 3.7) -------------------------------------------------------
create table fh.contract_option_periods (
  id                     uuid primary key default gen_random_uuid(),
  contract_id            uuid not null references fh.contracts(id) on delete restrict,
  option_no              integer not null check (option_no >= 1),
  label                  text not null,
  price                  numeric(14,2) check (price >= 0),
  period_start           date,
  period_end             date,
  notice_clause_id       uuid references fh.contract_clauses(id) on delete restrict,
  notice_opens_on        date,         -- all three dates come from this contract's option clause, never a default
  preliminary_notice_by  date,
  exercise_by            date,
  status                 text not null default 'open'
                         check (status in ('open','preliminary_notice_received','exercised','not_exercised','expired')),
  preliminary_notice_ref text,
  adam_wants_exercise    boolean,      -- null: not decided yet
  exercise_mod_id        uuid references fh.buyer_award_mods(id) on delete restrict,
  created_at             timestamptz not null default now(),
  updated_at             timestamptz not null default now(),
  unique (contract_id, option_no),
  constraint cop_period_chk check (period_end is null or period_start is null or period_end >= period_start),
  constraint cop_notice_chk check (status <> 'preliminary_notice_received' or preliminary_notice_ref is not null),
  constraint cop_exercise_chk check (status <> 'exercised' or exercise_mod_id is not null)
);
create trigger contract_option_periods_touch before update on fh.contract_option_periods
  for each row execute function fh.desk_touch_updated_at();

-- 19.4 Contract line items after award (design 3.1): extends the award's own line table -----
-- The line's status is worked out from signed mods (19.6), so it is not stored here.
alter table fh.buyer_award_clins alter column funded_amount drop not null, alter column funded_amount drop default;  -- null = Unknown, never 0
alter table fh.buyer_award_clins
  add column contract_id       uuid not null references fh.contracts(id) on delete restrict,
  add column ceiling_amount    numeric(14,2) check (ceiling_amount >= 0),   -- null = none stated
  add column line_type         text not null default 'base' check (line_type in ('base','option')),
  add column option_period_id  uuid references fh.contract_option_periods(id) on delete restrict,
  add column contract_type     fh.contract_type not null default 'unknown',
  add column funding_clause_id uuid references fh.contract_clauses(id) on delete restrict,
  add column period_start      date,
  add column period_end        date,
  add column completed_on      date,
  add column added_by_mod_id   uuid references fh.buyer_award_mods(id) on delete restrict,
  add constraint bac_option_chk check ((line_type = 'option') = (option_period_id is not null));
create index bac_contract_idx on fh.buyer_award_clins (contract_id);
alter table fh.contract_milestones add column clin_id uuid references fh.buyer_award_clins(id) on delete restrict;
-- One verified award per contract: "the current contract" must have one answer. Task orders are their own contracts.
create unique index buyer_awards_one_verified_uq on fh.buyer_awards (contract_id) where award_status = 'award_verified';

-- 19.5 Contract changes (design 3.6) ------------------------------------------------------
alter table fh.buyer_award_mods drop column verified;
alter table fh.buyer_award_mods
  add column contract_id      uuid not null references fh.contracts(id) on delete restrict,
  add column mod_kinds        text[] not null check (cardinality(mod_kinds) >= 1 and mod_kinds <@ array['funding','ceiling',
                                'period_of_performance','scope','line_items','option_exercise','administrative']),
  add column status           text not null default 'received_unsigned' check (status in ('received_unsigned','signed','void')),
  add column verified         boolean generated always as (status = 'signed') stored,
  add column received_on      date not null default current_date,
  add column signed_doc_ref   text,
  add column signed_on        date,
  add column new_period_start date,
  add column new_period_end   date,
  add column scope_summary    text,
  add column scope_doc_ref    text,
  add column sequence_no      integer check (sequence_no >= 1),   -- set when signed: 1, 2, 3 in the order signed
  add constraint bam_signed_chk check (status <> 'signed'
    or (signed_doc_ref is not null and signed_on is not null and sequence_no is not null)),
  add constraint bam_unsigned_seq_chk check (status = 'signed' or sequence_no is null),
  add constraint bam_funding_kind_chk check (funding_change = 0 or 'funding' = any(mod_kinds)),
  add constraint bam_ceiling_kind_chk check (ceiling_change = 0 or 'ceiling' = any(mod_kinds)),
  add constraint bam_period_kind_chk check (('period_of_performance' = any(mod_kinds)) = (num_nonnulls(new_period_start, new_period_end) > 0)),
  add constraint bam_scope_kind_chk check (('scope' = any(mod_kinds)) = (scope_summary is not null)),
  add constraint bam_no_long_digits_chk check (coalesce(scope_summary,'') !~ '[0-9]{9,}'),
  add constraint bam_sequence_uq unique (contract_id, sequence_no);

create table fh.mod_line_changes (
  id               uuid primary key default gen_random_uuid(),
  mod_id           uuid not null references fh.buyer_award_mods(id) on delete restrict,
  change           text not null check (change in ('add','change','remove')),
  clin_id          uuid references fh.buyer_award_clins(id) on delete restrict,  -- a new line gets its row when the mod is signed
  new_clin         text,
  description      text,
  quantity_delta   numeric(14,3),
  unit_price_new   numeric(14,2),
  extended_delta   numeric(14,2),
  funded_delta     numeric(14,2),
  ceiling_delta    numeric(14,2),
  period_start_new date,
  period_end_new   date,
  created_at       timestamptz not null default now(),
  unique (mod_id, clin_id),
  unique (mod_id, new_clin),
  constraint mlc_add_chk check ((change = 'add') = (new_clin is not null)),
  constraint mlc_target_chk check (change = 'add' or clin_id is not null),
  constraint mlc_no_long_digits_chk check (coalesce(description,'') !~ '[0-9]{9,}')
);

create table fh.contract_versions (
  id            uuid primary key default gen_random_uuid(),
  contract_id   uuid not null references fh.contracts(id) on delete restrict,
  version_no    integer not null check (version_no >= 0),     -- 0 = the award; n = after the nth signed mod
  mod_id        uuid unique references fh.buyer_award_mods(id) on delete restrict,
  snapshot      jsonb not null,
  snapshot_hash text not null check (snapshot_hash ~ '^[0-9a-f]{64}$'),
  created_at    timestamptz not null default now(),
  unique (contract_id, version_no),
  constraint cv_zero_chk check ((version_no = 0) = (mod_id is null))
);

-- 19.6 The current contract, from signed mods only ------------------------------------------
-- Lines as they stood after signed mod number p_through (null = all signed mods). The only status that counts is 'signed'.
create function fh.contract_lines_as_of(p_contract uuid, p_through integer default null)
returns table (clin_id uuid, clin text, description text, line_type text, status text, quantity numeric, unit text,
               unit_price numeric, extended_price numeric, funded_amount numeric, ceiling_amount numeric,
               period_start date, period_end date)
language sql stable security invoker set search_path = fh, public as $$
  with signed as (
    select m.id, m.sequence_no from fh.buyer_award_mods m
     where m.contract_id = p_contract and m.status = 'signed'
       and (p_through is null or m.sequence_no <= p_through)),
  ch as (select x.*, s.sequence_no from fh.mod_line_changes x join signed s on s.id = x.mod_id)
  select l.id, l.clin,
         coalesce(d.description, l.description),
         l.line_type,
         case when coalesce(d.removed, false) then 'deleted_by_mod'
              when l.line_type = 'option' and not exists (
                     select 1 from fh.contract_option_periods o join signed s on s.id = o.exercise_mod_id
                      where o.id = l.option_period_id) then 'option_not_exercised'
              else 'active' end,
         l.quantity + coalesce(d.quantity_delta, 0), l.unit, coalesce(d.unit_price_new, l.unit_price),
         l.extended_price + coalesce(d.extended_delta, 0),
         -- an Unknown amount on an original line stays Unknown; an option or added line starts at nothing, so a mod sets it
         case when l.funded_amount is null and d.funded_delta is not null and (l.line_type = 'option' or l.added_by_mod_id is not null)
              then d.funded_delta else l.funded_amount + coalesce(d.funded_delta, 0) end,
         case when l.ceiling_amount is null then d.ceiling_delta else l.ceiling_amount + coalesce(d.ceiling_delta, 0) end,
         coalesce(d.period_start_new, l.period_start), coalesce(d.period_end_new, l.period_end)
    from fh.buyer_award_clins l
    left join lateral (
      select sum(ch.quantity_delta) as quantity_delta, sum(ch.extended_delta) as extended_delta,
             sum(ch.funded_delta) as funded_delta, sum(ch.ceiling_delta) as ceiling_delta,
             bool_or(ch.change = 'remove') as removed,
             (array_agg(ch.description order by ch.sequence_no desc) filter (where ch.description is not null))[1] as description,
             (array_agg(ch.unit_price_new order by ch.sequence_no desc) filter (where ch.unit_price_new is not null))[1] as unit_price_new,
             (array_agg(ch.period_start_new order by ch.sequence_no desc) filter (where ch.period_start_new is not null))[1] as period_start_new,
             (array_agg(ch.period_end_new order by ch.sequence_no desc) filter (where ch.period_end_new is not null))[1] as period_end_new
        from ch where ch.clin_id = l.id) d on true
   where l.contract_id = p_contract
     and (l.added_by_mod_id is null or l.added_by_mod_id in (select id from signed))
   order by l.clin
$$;

-- The whole contract as it stood after signed mod number p_through. Null money stays null (Unknown).
create function fh.contract_as_of(p_contract uuid, p_through integer default null)
returns jsonb language sql stable security invoker set search_path = fh, public as $$
  with signed as (
    select m.*, (select max(o.period_end) from fh.contract_option_periods o where o.exercise_mod_id = m.id) as option_end
      from fh.buyer_award_mods m
     where m.contract_id = p_contract and m.status = 'signed'
       and (p_through is null or m.sequence_no <= p_through)),
  lines as (select * from fh.contract_lines_as_of(p_contract, p_through))
  select jsonb_build_object(
    'contract_id', c.id, 'fh_number', c.fh_number,
    'instrument_number', a.instrument_number, 'award_doc_ref', a.award_doc_ref,
    'through_sequence_no', coalesce((select max(sequence_no) from signed), 0),
    'period_start', coalesce((select s.new_period_start from signed s where s.new_period_start is not null
                               order by s.sequence_no desc limit 1), a.period_start),
    'period_end', coalesce((select coalesce(s.new_period_end, s.option_end) from signed s
                             where coalesce(s.new_period_end, s.option_end) is not null
                             order by s.sequence_no desc limit 1), a.period_end),
    'funded_amount', a.funded_amount + coalesce((select sum(funding_change) from signed), 0),
    'ceiling_amount', a.ceiling_amount + coalesce((select sum(ceiling_change) from signed), 0),
    'active_price', (select sum(extended_price) from lines where status = 'active'),
    'scope_changes', coalesce((select jsonb_agg(jsonb_build_object('mod_number', s.mod_number, 'summary', s.scope_summary,
                        'doc_ref', s.scope_doc_ref) order by s.sequence_no) from signed s where s.scope_summary is not null), '[]'),
    'mods', coalesce((select jsonb_agg(jsonb_build_object('sequence_no', s.sequence_no, 'mod_number', s.mod_number,
                        'signed_on', s.signed_on, 'signed_doc_ref', s.signed_doc_ref) order by s.sequence_no) from signed s), '[]'),
    'lines', coalesce((select jsonb_agg(to_jsonb(l) order by l.clin) from lines l), '[]'))
  from fh.contracts c join fh.buyer_awards a on a.contract_id = c.id and a.award_status = 'award_verified'
  where c.id = p_contract
$$;

-- A version is always computed here, never handed in, and never changes afterwards.
create function fh.contract_versions_guard()
returns trigger language plpgsql set search_path = fh, public as $$
begin
  if tg_op <> 'INSERT' then
    raise exception 'contract_versions: version % is permanent and cannot change', old.version_no;
  end if;
  if new.version_no > 0 and not exists (select 1 from fh.buyer_award_mods m where m.id = new.mod_id
       and m.contract_id = new.contract_id and m.status = 'signed' and m.sequence_no = new.version_no) then
    raise exception 'contract_versions: version % needs its signed mod', new.version_no;
  end if;
  new.snapshot := fh.contract_as_of(new.contract_id, new.version_no);
  if new.snapshot is null then
    raise exception 'contract_versions: contract has no verified award';
  end if;
  new.snapshot_hash := encode(sha256(convert_to(new.snapshot::text, 'UTF8')), 'hex');
  return new;
end;
$$;
create trigger contract_versions_guard_trg before insert or update or delete on fh.contract_versions
  for each row execute function fh.contract_versions_guard();

-- Version 0: called once the award's lines are entered (it locks them), and by the first signed mod if nobody has.
create function fh.baseline_contract(p_contract uuid)
returns void language plpgsql security invoker set search_path = fh, public as $$
begin
  if exists (select 1 from fh.contract_versions where contract_id = p_contract) then return; end if;
  insert into fh.contract_versions(contract_id, version_no, snapshot, snapshot_hash)
  values (p_contract, 0, '{}', repeat('0', 64));        -- both replaced by the guard
end;
$$;

-- Lines belong to their award's contract. Once version 0 exists, only a signed mod changes them.
create function fh.award_clins_guard()
returns trigger language plpgsql set search_path = fh, public as $$
declare v_contract uuid; r fh.buyer_award_clins;
begin
  if tg_op = 'DELETE' then r := old; else r := new; end if;
  select b.contract_id into v_contract from fh.buyer_awards b where b.id = r.buyer_award_id;
  if tg_op <> 'DELETE' then
    if new.contract_id is null then new.contract_id := v_contract; end if;
    if new.contract_id <> v_contract then raise exception 'buyer_award_clins: line and award are on different contracts'; end if;
    if new.option_period_id is not null and not exists (select 1 from fh.contract_option_periods o
         where o.id = new.option_period_id and o.contract_id = new.contract_id) then
      raise exception 'buyer_award_clins: option period is on another contract';
    end if;
    if new.funding_clause_id is not null and not exists (select 1 from fh.contract_clauses k
         where k.id = new.funding_clause_id and k.contract_id = new.contract_id and 'funding_limit' = any(k.flags)) then
      raise exception 'buyer_award_clins: funding clause must be a funding-limit clause of this contract';
    end if;
  end if;
  if tg_op = 'INSERT' and new.added_by_mod_id is not null and pg_trigger_depth() < 2 then
    raise exception 'buyer_award_clins: a line added by a mod is created only when that mod is signed';
  end if;
  if exists (select 1 from fh.contract_versions v where v.contract_id = v_contract) then
    if tg_op = 'DELETE' or (tg_op = 'INSERT' and new.added_by_mod_id is null) then
      raise exception 'buyer_award_clins: the award is locked; change lines with a signed mod';
    elsif tg_op = 'UPDATE' and
      (new.clin, new.description, new.quantity, new.unit, new.unit_price, new.extended_price, new.funded_amount, new.ceiling_amount,
       new.line_type, new.option_period_id, new.period_start, new.period_end, new.added_by_mod_id, new.buyer_award_id)
      is distinct from
      (old.clin, old.description, old.quantity, old.unit, old.unit_price, old.extended_price, old.funded_amount, old.ceiling_amount,
       old.line_type, old.option_period_id, old.period_start, old.period_end, old.added_by_mod_id, old.buyer_award_id) then
      raise exception 'buyer_award_clins: the award is locked; change lines with a signed mod';
    end if;
  end if;
  if tg_op = 'DELETE' then return old; end if;
  return new;
end;
$$;
create trigger award_clins_guard_trg before insert or update or delete on fh.buyer_award_clins
  for each row execute function fh.award_clins_guard();

create function fh.buyer_awards_lock_guard()
returns trigger language plpgsql set search_path = fh, public as $$
begin
  if old.award_status = 'award_verified'
     and exists (select 1 from fh.contract_versions v where v.contract_id = old.contract_id)
     and (new.contract_id, new.award_status, new.instrument_number, new.funded_amount, new.ceiling_amount,
          new.period_start, new.period_end, new.award_doc_ref)
         is distinct from
         (old.contract_id, old.award_status, old.instrument_number, old.funded_amount, old.ceiling_amount,
          old.period_start, old.period_end, old.award_doc_ref) then
    raise exception 'buyer_awards: the award is locked as version 0; change it with a signed mod';
  end if;
  return new;
end;
$$;
create trigger buyer_awards_lock_trg before update on fh.buyer_awards
  for each row execute function fh.buyer_awards_lock_guard();

create function fh.mod_line_changes_guard()
returns trigger language plpgsql set search_path = fh, public as $$
declare v_mod uuid; m fh.buyer_award_mods;
begin
  if tg_op = 'DELETE' then v_mod := old.mod_id; else v_mod := new.mod_id; end if;
  select * into m from fh.buyer_award_mods where id = v_mod;
  if m.status <> 'received_unsigned' then
    raise exception 'mod_line_changes: mod % is %; its line changes are permanent', m.mod_number, m.status;
  end if;
  if tg_op = 'DELETE' then return old; end if;
  if tg_op = 'UPDATE' and new.mod_id <> old.mod_id then
    raise exception 'mod_line_changes: a line change stays with its mod';
  end if;
  if new.change = 'add' and new.clin_id is not null and pg_trigger_depth() < 2 then
    raise exception 'mod_line_changes: a new line gets its record when the mod is signed';
  end if;
  if new.clin_id is not null and not exists (select 1 from fh.buyer_award_clins l
       where l.id = new.clin_id and l.contract_id = m.contract_id) then
    raise exception 'mod_line_changes: line is on another contract';
  end if;
  return new;
end;
$$;
create trigger mod_line_changes_guard_trg before insert or update or delete on fh.mod_line_changes
  for each row execute function fh.mod_line_changes_guard();

-- A mod is entered unsigned, given its line changes, then signed. Signing applies it; nothing else does.
create function fh.award_mods_guard()
returns trigger language plpgsql set search_path = fh, public as $$
declare a fh.buyer_awards; n integer; s numeric; r record;
begin
  if tg_op = 'DELETE' then raise exception 'buyer_award_mods: mods are kept; void it instead'; end if;
  select * into a from fh.buyer_awards where id = new.buyer_award_id;
  if new.contract_id is null then new.contract_id := a.contract_id; end if;
  if new.contract_id <> a.contract_id then raise exception 'buyer_award_mods: mod and award are on different contracts'; end if;
  if tg_op = 'INSERT' then
    if new.status <> 'received_unsigned' then
      raise exception 'buyer_award_mods: enter the mod unsigned with its line changes, then sign it';
    end if;
    return new;
  end if;
  if old.status <> 'received_unsigned' then
    raise exception 'buyer_award_mods: mod % is %; it never changes. A correction is a new mod', old.mod_number, old.status;
  end if;
  if new.buyer_award_id <> old.buyer_award_id then raise exception 'buyer_award_mods: a mod stays with its award'; end if;
  if new.status <> 'signed' then new.sequence_no := null; return new; end if;

  perform 1 from fh.contracts where id = new.contract_id for update;     -- one signing at a time per contract
  if a.award_status <> 'award_verified' then raise exception 'buyer_award_mods: the award is not verified'; end if;
  if new.signed_doc_ref is null or new.signed_on is null then
    raise exception 'buyer_award_mods: signing needs the signed document and its date';
  end if;
  select count(*) into n from fh.mod_line_changes where mod_id = new.id;
  if n = 0 and 'line_items' = any(new.mod_kinds) then
    raise exception 'buyer_award_mods: a line-item mod needs its line changes';
  end if;
  if n > 0 and not (new.mod_kinds && array['line_items','funding','ceiling','option_exercise','period_of_performance']) then
    raise exception 'buyer_award_mods: the mod changes lines but none of its kinds says so';
  end if;
  -- line money must add up to the mod's own totals
  select sum(funded_delta) into s from fh.mod_line_changes where mod_id = new.id;
  if s is not null and s <> new.funding_change then
    raise exception 'buyer_award_mods: line funding changes add to %, the mod says %', s, new.funding_change;
  end if;
  select sum(ceiling_delta) into s from fh.mod_line_changes where mod_id = new.id;
  if s is not null and s <> new.ceiling_change then
    raise exception 'buyer_award_mods: line ceiling changes add to %, the mod says %', s, new.ceiling_change;
  end if;
  if ('option_exercise' = any(new.mod_kinds)) <> exists (select 1 from fh.contract_option_periods where exercise_mod_id = new.id) then
    raise exception 'buyer_award_mods: an option exercise needs its option period linked, and only then';
  end if;

  perform fh.baseline_contract(new.contract_id);
  select coalesce(max(sequence_no), 0) + 1 into new.sequence_no from fh.buyer_award_mods where contract_id = new.contract_id;
  for r in select * from fh.mod_line_changes where mod_id = new.id and change = 'add' order by new_clin loop
    -- the new line starts at zero; the mod's own change row carries its amounts
    with l as (
      insert into fh.buyer_award_clins(buyer_award_id, contract_id, clin, description, quantity, unit_price, extended_price,
                                       funded_amount, ceiling_amount, period_start, period_end, added_by_mod_id)
      values (new.buyer_award_id, new.contract_id, r.new_clin, r.description, case when r.quantity_delta is null then null else 0 end,
              r.unit_price_new, 0, null, null,
              r.period_start_new, r.period_end_new, new.id)
      returning id)
    update fh.mod_line_changes x set clin_id = l.id from l where x.id = r.id;
  end loop;
  return new;
end;
$$;
create trigger award_mods_guard_trg before insert or update or delete on fh.buyer_award_mods
  for each row execute function fh.award_mods_guard();

create function fh.award_mods_signed()
returns trigger language plpgsql set search_path = fh, public as $$
begin
  if new.status = 'signed' and old.status <> 'signed' then
    update fh.contract_option_periods set status = 'exercised' where exercise_mod_id = new.id;
    insert into fh.contract_versions(contract_id, version_no, mod_id, snapshot, snapshot_hash)
    values (new.contract_id, new.sequence_no, new.id, '{}', repeat('0', 64));
  end if;
  return null;
end;
$$;
create trigger award_mods_signed_trg after update on fh.buyer_award_mods
  for each row execute function fh.award_mods_signed();

create function fh.option_periods_guard()
returns trigger language plpgsql set search_path = fh, public as $$
declare m fh.buyer_award_mods;
begin
  if tg_op = 'UPDATE' and old.status = 'exercised' and
     (new.status, new.exercise_mod_id, new.contract_id, new.period_end) is distinct from
     (old.status, old.exercise_mod_id, old.contract_id, old.period_end) then
    raise exception 'contract_option_periods: an exercised option is permanent';
  end if;
  if new.exercise_mod_id is not null then
    select * into m from fh.buyer_award_mods where id = new.exercise_mod_id;
    if m.contract_id <> new.contract_id then raise exception 'contract_option_periods: mod is on another contract'; end if;
    if m.status = 'signed' and new.status <> 'exercised' then
      raise exception 'contract_option_periods: link the option before its mod is signed';
    end if;
  end if;
  if new.status = 'exercised' and m.status is distinct from 'signed' then
    raise exception 'contract_option_periods: exercising an option needs a signed mod';
  end if;
  if new.notice_clause_id is not null and not exists (select 1 from fh.contract_clauses k
       where k.id = new.notice_clause_id and k.contract_id = new.contract_id) then
    raise exception 'contract_option_periods: option clause is on another contract';
  end if;
  return new;
end;
$$;
create trigger option_periods_guard_trg before insert or update on fh.contract_option_periods
  for each row execute function fh.option_periods_guard();

-- 19.7 Costs and forecasts per line (design 3.1, 3.2). Rows are permanent; a correction is a second, opposite row.
create table fh.clin_cost_entries (
  id          uuid primary key default gen_random_uuid(),
  clin_id     uuid not null references fh.buyer_award_clins(id) on delete restrict,
  source_kind text not null check (source_kind in ('ap_bill','labor','other')),
  ap_bill_id  uuid references fh.contract_ap_bills(id) on delete restrict,
  amount      numeric(14,2) not null check (amount <> 0),
  incurred_on date not null,
  doc_ref     text not null,
  entered_by  uuid references auth.users(id) on delete restrict,
  created_at  timestamptz not null default now(),
  constraint cce_bill_chk check ((source_kind = 'ap_bill') = (ap_bill_id is not null))
);
create table fh.clin_cost_forecasts (
  id                        uuid primary key default gen_random_uuid(),
  clin_id                   uuid not null references fh.buyer_award_clins(id) on delete restrict,
  as_of                     date not null,
  horizon_days              integer not null check (horizon_days > 0),
  expected_cost_in_horizon  numeric(14,2) not null check (expected_cost_in_horizon >= 0),
  amount_payable_to_date    numeric(14,2) check (amount_payable_to_date >= 0),     -- for clauses that measure the amount payable
  termination_cost_estimate numeric(14,2) check (termination_cost_estimate >= 0),
  basis                     text not null,
  entered_by                uuid references auth.users(id) on delete restrict,
  created_at                timestamptz not null default clock_timestamp(),
  constraint ccf_no_long_digits_chk check (basis !~ '[0-9]{9,}')
);
create index ccf_latest_idx on fh.clin_cost_forecasts (clin_id, horizon_days, as_of desc, created_at desc);

create function fh.append_only_guard()
returns trigger language plpgsql set search_path = fh, public as $$
begin
  raise exception '%: rows are permanent; add a correcting row', tg_table_name;
end;
$$;
create trigger clin_cost_entries_append_only before update or delete on fh.clin_cost_entries
  for each row execute function fh.append_only_guard();
create trigger clin_cost_forecasts_append_only before update or delete on fh.clin_cost_forecasts
  for each row execute function fh.append_only_guard();

create function fh.clin_cost_entries_guard()
returns trigger language plpgsql set search_path = fh, public as $$
declare v_bill numeric; v_used numeric; v_bill_contract uuid;
begin
  if new.ap_bill_id is not null then
    perform 1 from fh.contract_ap_bills where id = new.ap_bill_id for update;
    select b.amount, po.contract_id into v_bill, v_bill_contract
      from fh.contract_ap_bills b join fh.supplier_purchase_orders po on po.id = b.supplier_po_id
     where b.id = new.ap_bill_id and b.status <> 'void';
    if v_bill is null then raise exception 'clin_cost_entries: the bill is void or missing'; end if;
    if v_bill_contract <> (select contract_id from fh.buyer_award_clins where id = new.clin_id) then
      raise exception 'clin_cost_entries: bill and line are on different contracts';
    end if;
    select coalesce(sum(amount), 0) into v_used from fh.clin_cost_entries where ap_bill_id = new.ap_bill_id;
    if v_used + new.amount > v_bill then
      raise exception 'clin_cost_entries: splits would total %, more than the bill (%)', v_used + new.amount, v_bill;
    end if;
  end if;
  return new;
end;
$$;
create trigger clin_cost_entries_guard_trg before insert on fh.clin_cost_entries
  for each row execute function fh.clin_cost_entries_guard();

-- 19.8 Invoices tied to lines (design 3.3) -------------------------------------------------
create table fh.contract_invoice_lines (
  id         uuid primary key default gen_random_uuid(),
  invoice_id uuid not null references fh.contract_invoices(id) on delete restrict,
  clin_id    uuid not null references fh.buyer_award_clins(id) on delete restrict,
  quantity   numeric(14,3),
  unit_price numeric(14,4),
  amount     numeric(14,2) not null check (amount <> 0),
  created_at timestamptz not null default now(),
  unique (invoice_id, clin_id)
);
alter table fh.contract_invoices
  add column submission_portal      text check (submission_portal in ('piee_wawf','ipp','buyer_portal_other','email','mail')),
  add column portal_clause_id       uuid references fh.contract_clauses(id) on delete restrict,
  add column invoice_form           text not null default 'fh_letterhead'
                                    check (invoice_form in ('fh_letterhead','portal_native','sf1034','sf1035')),
  add column submitted_at           timestamptz,
  add column submitted_evidence_ref text,
  add column rejected_at            timestamptz,
  add column rejection_reason       text,
  add column rejection_doc_ref      text,
  add column resubmission_of        uuid unique references fh.contract_invoices(id) on delete restrict;
alter table fh.contract_invoices drop constraint contract_invoices_status_check;
alter table fh.contract_invoices add constraint contract_invoices_status_check check (status in
  ('draft','approved_for_issue','submitted','rejected','issued','partially_paid','paid','disputed','void'));
alter table fh.contract_invoices add constraint ci_submitted_chk check (status not in ('submitted','rejected')
  or (submitted_at is not null and submitted_evidence_ref is not null and submission_portal is not null));
alter table fh.contract_invoices add constraint ci_rejected_chk check (status <> 'rejected'
  or (rejected_at is not null and nullif(btrim(rejection_reason), '') is not null));
alter table fh.contract_invoices add constraint ci_mgmt_no_long_digits_chk check (coalesce(rejection_reason,'') !~ '[0-9]{9,}');
-- A rejected invoice is no longer live, so its corrected resubmission can be entered. Still one live invoice per milestone.
drop index fh.contract_invoices_one_per_milestone_uq;
create unique index contract_invoices_one_per_milestone_uq on fh.contract_invoices (milestone_id)
  where kind = 'invoice' and status not in ('void','rejected');

create function fh.invoice_lines_guard()
returns trigger language plpgsql set search_path = fh, public as $$
declare v_invoice uuid; i fh.contract_invoices; l record; v_billed numeric; v_contract uuid;
begin
  if tg_op = 'DELETE' then v_invoice := old.invoice_id; else v_invoice := new.invoice_id; end if;
  select * into i from fh.contract_invoices where id = v_invoice;
  if i.status <> 'draft' then
    raise exception 'contract_invoice_lines: invoice % is %; its lines are frozen', i.invoice_no, i.status;
  end if;
  if tg_op = 'DELETE' then return old; end if;
  if tg_op = 'UPDATE' and new.invoice_id <> old.invoice_id then
    raise exception 'contract_invoice_lines: a line stays with its invoice';
  end if;
  if (i.kind = 'invoice') <> (new.amount > 0) then
    raise exception 'contract_invoice_lines: the line amount has the wrong sign for a %', i.kind;
  end if;
  select contract_id into v_contract from fh.buyer_award_clins where id = new.clin_id for update;  -- one biller at a time per line
  if v_contract <> i.contract_id then raise exception 'contract_invoice_lines: line is on another contract'; end if;
  if exists (select 1 from fh.contract_milestones m where m.id = i.milestone_id and m.clin_id is not null and m.clin_id <> new.clin_id) then
    raise exception 'contract_invoice_lines: this milestone bills a different line';
  end if;
  select * into l from fh.contract_lines_as_of(v_contract) x where x.clin_id = new.clin_id;
  if l.status is distinct from 'active' and i.kind = 'invoice' then
    raise exception 'contract_invoice_lines: line % is %, so it cannot be billed', l.clin, l.status;
  end if;
  if i.kind = 'invoice' then
    -- drafts count, so two drafts cannot both pass; a credit memo frees room only once it is issued
    select coalesce(sum(x.amount), 0) into v_billed
      from fh.contract_invoice_lines x join fh.contract_invoices ci on ci.id = x.invoice_id
     where x.clin_id = new.clin_id and x.id <> new.id
       and ((ci.kind = 'invoice' and ci.status not in ('void','rejected'))
         or (ci.kind = 'credit_memo' and ci.status in ('submitted','issued','partially_paid','paid','disputed')));
    if l.funded_amount is null or v_billed + new.amount > l.funded_amount then
      raise exception 'contract_invoice_lines: line % is short of funding (funded %, already billed %, this invoice %)',
        l.clin, coalesce(l.funded_amount::text, 'Unknown'), v_billed, new.amount;
    end if;
  end if;
  return new;
end;
$$;
create trigger invoice_lines_guard_trg before insert or update or delete on fh.contract_invoice_lines
  for each row execute function fh.invoice_lines_guard();

-- Runs after contract_invoices_guard_trg (name order).
create function fh.contract_invoices_mgmt()
returns trigger language plpgsql set search_path = fh, public as $$
declare k fh.contract_clauses; s numeric; n integer; o fh.contract_invoices;
begin
  if tg_op = 'UPDATE' then
    if old.status in ('rejected','void') and new.status <> old.status then
      raise exception 'contract_invoices: a % invoice is final; enter a corrected invoice', old.status;
    end if;
    if old.status <> 'draft' and (new.amount, new.milestone_id, new.contract_id, new.kind, new.revision_hash, new.invoice_form)
         is distinct from (old.amount, old.milestone_id, old.contract_id, old.kind, old.revision_hash, old.invoice_form) then
      raise exception 'contract_invoices: approved invoice content is frozen; void it and enter a new one';
    end if;
    if new.status = 'submitted' and old.status not in ('approved_for_issue','submitted') then
      raise exception 'contract_invoices: only an approved invoice can be recorded as submitted';
    end if;
    if new.status = 'rejected' and old.status not in ('submitted','issued','disputed','rejected') then
      raise exception 'contract_invoices: only a submitted invoice can be rejected';
    end if;
  end if;
  -- the portal comes from this contract's own invoicing clause
  if new.portal_clause_id is null then
    select c.* into k from fh.contract_clauses c where c.contract_id = new.contract_id and c.portal is not null
       and c.verified_at is not null order by c.verified_at desc limit 1;
    if found then new.portal_clause_id := k.id; end if;
  else
    select c.* into k from fh.contract_clauses c where c.id = new.portal_clause_id;
    if k.contract_id <> new.contract_id then raise exception 'contract_invoices: portal clause is on another contract'; end if;
  end if;
  if k.portal is not null then
    new.submission_portal := coalesce(new.submission_portal, k.portal);
    if new.submission_portal <> k.portal then
      raise exception 'contract_invoices: this contract says to invoice through % (clause %)', k.portal, k.clause_number;
    end if;
  end if;
  if new.invoice_form in ('sf1034','sf1035') and not exists (select 1 from fh.contract_clauses c
       where c.contract_id = new.contract_id and c.verified_at is not null and new.invoice_form = any(c.required_forms)) then
    raise exception 'contract_invoices: % is used only where a verified clause of this contract calls for it', upper(new.invoice_form);
  end if;
  if new.resubmission_of is not null then
    select * into o from fh.contract_invoices where id = new.resubmission_of;
    if o.status <> 'rejected' or o.milestone_id <> new.milestone_id then
      raise exception 'contract_invoices: a resubmission replaces a rejected invoice for the same milestone';
    end if;
  elsif tg_op = 'INSERT' and new.kind = 'invoice' and exists (select 1 from fh.contract_invoices r
       where r.milestone_id = new.milestone_id and r.status = 'rejected'
         and not exists (select 1 from fh.contract_invoices x where x.resubmission_of = r.id)) then
    raise exception 'contract_invoices: this milestone has a rejected invoice; link the new one with resubmission_of';
  end if;
  -- lines add up to the invoice; required as soon as the contract has line items
  if new.status not in ('draft','void') then
    select sum(amount), count(*) into s, n from fh.contract_invoice_lines where invoice_id = new.id;
    if (n > 0 or exists (select 1 from fh.buyer_award_clins l where l.contract_id = new.contract_id))
       and s is distinct from new.amount then
      raise exception 'contract_invoices: lines add to %, the invoice says %', coalesce(s, 0), new.amount;
    end if;
  end if;
  if new.status in ('submitted','rejected') then
    if not exists (select 1 from fh.contract_approvals a where a.id = new.approval_id and a.kind = 'invoice_issue'
         and a.invoice_id = new.id and a.revision_hash = new.revision_hash and a.voided_at is null) then
      raise exception 'contract_invoices: submitting needs a recorded approval of this exact invoice';
    end if;
    new.issued_at := coalesce(new.issued_at, new.submitted_at);
    new.issue_evidence_ref := coalesce(new.issue_evidence_ref, new.submitted_evidence_ref);
  end if;
  return new;
end;
$$;
create trigger contract_invoices_mgmt_trg before insert or update on fh.contract_invoices
  for each row execute function fh.contract_invoices_mgmt();

-- 19.9 Flow-down checklist on supplier POs and subcontracts (design 3.4) --------------------
alter table fh.supplier_purchase_orders
  add column po_kind            text not null default 'supply_po' check (po_kind in ('supply_po','subcontract')),
  add column needed_by          date,
  add column similarly_situated boolean,          -- null = not known, counted as not similarly situated
  add column option_period_id   uuid references fh.contract_option_periods(id) on delete restrict;   -- null = base term
create table fh.subcontract_clause_checks (
  id                 uuid primary key default gen_random_uuid(),
  supplier_po_id     uuid not null references fh.supplier_purchase_orders(id) on delete restrict,
  contract_clause_id uuid not null references fh.contract_clauses(id) on delete restrict,
  status             text not null default 'unchecked' check (status in ('unchecked','carried','not_required')),
  reason             text,
  reviewed_by        uuid references auth.users(id) on delete restrict,
  reviewed_at        timestamptz,
  created_at         timestamptz not null default now(),
  unique (supplier_po_id, contract_clause_id),
  constraint scc_reason_chk check (status <> 'not_required' or nullif(btrim(reason), '') is not null),
  constraint scc_reviewed_chk check (status = 'unchecked' or (reviewed_by is not null and reviewed_at is not null)),
  constraint scc_no_long_digits_chk check (coalesce(reason,'') !~ '[0-9]{9,}')
);
-- 'unknown' flow-down counts as a clause to check: Unknown never passes.
create function fh.add_flowdown_checks()
returns trigger language plpgsql set search_path = fh, public as $$
begin
  if tg_table_name = 'supplier_purchase_orders' then
    insert into fh.subcontract_clause_checks(supplier_po_id, contract_clause_id)
    select new.id, k.id from fh.contract_clauses k where k.contract_id = new.contract_id and k.flowdown <> 'no'
    on conflict do nothing;
  elsif new.flowdown <> 'no' then
    insert into fh.subcontract_clause_checks(supplier_po_id, contract_clause_id)
    select po.id, new.id from fh.supplier_purchase_orders po
     where po.contract_id = new.contract_id and po.status in ('draft','pending_approval')
    on conflict do nothing;
  end if;
  return null;
end;
$$;
create trigger spo_add_flowdown_trg after insert on fh.supplier_purchase_orders
  for each row execute function fh.add_flowdown_checks();
create trigger ccl_add_flowdown_trg after insert or update of flowdown on fh.contract_clauses
  for each row execute function fh.add_flowdown_checks();
create function fh.flowdown_approval_guard()
returns trigger language plpgsql set search_path = fh, public as $$
declare v_po uuid; n integer;
begin
  if tg_table_name = 'contract_approvals' then
    if new.kind <> 'supplier_po' then return new; end if;
    v_po := new.supplier_po_id;
  else
    if new.status in ('draft','pending_approval','cancelled') then return new; end if;
    if tg_op = 'UPDATE' then
      if old.status = new.status then return new; end if;
    end if;
    v_po := new.id;
  end if;
  select count(*) into n from fh.subcontract_clause_checks where supplier_po_id = v_po and status = 'unchecked';
  if n > 0 then raise exception 'supplier PO: % flow-down clause(s) still unchecked', n; end if;
  return new;
end;
$$;
create trigger contract_approvals_flowdown_trg before insert on fh.contract_approvals
  for each row execute function fh.flowdown_approval_guard();
create trigger spo_flowdown_trg before insert or update on fh.supplier_purchase_orders
  for each row execute function fh.flowdown_approval_guard();

-- 19.10 Deliverables and CPARS (design 3.5) -------------------------------------------------
create table fh.contract_deliverables (
  id            uuid primary key default gen_random_uuid(),
  contract_id   uuid not null references fh.contracts(id) on delete restrict,
  clin_id       uuid references fh.buyer_award_clins(id) on delete restrict,
  cdrl_no       text not null,
  data_item_no  text,
  title         text not null,
  format        text,
  recipient     text not null,
  frequency     text not null default 'once' check (frequency in ('once','monthly','quarterly','as_required','other')),
  due_on        date not null,                   -- a recurring item has one row per due date
  status        text not null default 'not_started' check (status in ('not_started','drafting','ready_for_adam',
                                                   'submitted','accepted','rejected','waived')),
  submitted_at  timestamptz,
  accepted_at   timestamptz,
  proof_doc_ref text,
  status_note   text,
  reminder_days integer[] not null default '{14,7,1}' check (cardinality(reminder_days) >= 1 and 0 <= all(reminder_days)),
  owner_role    text not null,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  unique (contract_id, cdrl_no, due_on),
  constraint cd_submitted_chk check (status not in ('submitted','accepted') or (submitted_at is not null and proof_doc_ref is not null)),
  constraint cd_accepted_chk check (status <> 'accepted' or accepted_at is not null),
  constraint cd_reason_chk check (status not in ('rejected','waived') or nullif(btrim(status_note), '') is not null),
  constraint cd_no_long_digits_chk check ((title || ' ' || coalesce(status_note,'')) !~ '[0-9]{9,}')
);
create trigger contract_deliverables_touch before update on fh.contract_deliverables
  for each row execute function fh.desk_touch_updated_at();

alter table fh.past_performance_records add column contract_id uuid references fh.contracts(id) on delete restrict;
alter table fh.past_performance_records add constraint ppr_contract_holder_chk check (contract_id is null or holder_type = 'fh');
create function fh.cpars_ratings_ok(p jsonb)
returns boolean language sql immutable set search_path = fh, public as $$
  select case when jsonb_typeof(p) <> 'object' then false else not exists (
    select 1 from jsonb_each(p) e where jsonb_typeof(e.value) <> 'string' or e.value #>> '{}' not in
      ('exceptional','very_good','satisfactory','marginal','unsatisfactory','not_applicable')) end
$$;
create table fh.cpars_evaluations (
  id                         uuid primary key default gen_random_uuid(),
  past_performance_record_id uuid not null references fh.past_performance_records(id) on delete restrict,
  contract_id                uuid references fh.contracts(id) on delete restrict,     -- null for work from before the desk
  period_start               date not null,
  period_end                 date not null,
  evaluation_type            text not null check (evaluation_type in ('interim','final')),
  status                     text not null default 'expected' check (status in ('expected','received','commented','final')),
  notified_on                date,
  comment_deadline_on        date,                 -- copied from the CPARS notice, never computed
  ratings                    jsonb not null default '{}' check (fh.cpars_ratings_ok(ratings)),
  evaluation_doc_ref         text,
  contractor_comment_ref     text,
  created_at                 timestamptz not null default now(),
  updated_at                 timestamptz not null default now(),
  unique (past_performance_record_id, period_start, period_end, evaluation_type),
  constraint cpars_period_chk check (period_end >= period_start),
  constraint cpars_received_chk check (status <> 'received'
    or (notified_on is not null and comment_deadline_on is not null and contract_id is not null)),
  constraint cpars_doc_chk check ((status = 'expected' and ratings = '{}'::jsonb) or evaluation_doc_ref is not null),
  constraint cpars_comment_chk check (status <> 'commented' or contractor_comment_ref is not null)
);
create trigger cpars_evaluations_touch before update on fh.cpars_evaluations
  for each row execute function fh.desk_touch_updated_at();
create function fh.cpars_guard()
returns trigger language plpgsql set search_path = fh, public as $$
begin
  if new.contract_id is distinct from (select contract_id from fh.past_performance_records where id = new.past_performance_record_id) then
    raise exception 'cpars_evaluations: the contract must match its past performance record';
  end if;
  return new;
end;
$$;
create trigger cpars_guard_trg before insert or update on fh.cpars_evaluations
  for each row execute function fh.cpars_guard();

-- 19.11 Funding notices: the desk drafts, Adam sends (design 3.2) ----------------------------
create table fh.funding_notice_drafts (
  id                 uuid primary key default gen_random_uuid(),
  contract_id        uuid not null references fh.contracts(id) on delete restrict,
  clin_id            uuid not null references fh.buyer_award_clins(id) on delete restrict,
  contract_clause_id uuid not null references fh.contract_clauses(id) on delete restrict,
  threshold_pct      numeric(5,2) not null,
  lookahead_days     integer not null,
  funded_at_draft    numeric(14,2) not null,
  spent_at_draft     numeric(14,2) not null,
  expected_at_draft  numeric(14,2) not null,
  draft_text         text not null,
  draft_doc_ref      text,
  status             text not null default 'draft' check (status in ('draft','sent_by_adam','superseded','dropped')),
  sent_evidence_ref  text,
  sent_recorded_at   timestamptz,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now(),
  constraint fnd_sent_chk check ((status = 'sent_by_adam') = (sent_evidence_ref is not null and sent_recorded_at is not null))
);
-- One live or sent notice per line, clause and funding level: new funding that is again nearly used needs a new notice.
create unique index fnd_one_uq on fh.funding_notice_drafts (clin_id, contract_clause_id, funded_at_draft)
  where status in ('draft','sent_by_adam');
create trigger funding_notice_drafts_touch before update on fh.funding_notice_drafts
  for each row execute function fh.desk_touch_updated_at();
create function fh.funding_notice_guard()
returns trigger language plpgsql set search_path = fh, public as $$
begin
  if tg_op = 'INSERT' then
    if new.status <> 'draft' then raise exception 'funding_notice_drafts: a notice starts as a draft'; end if;
  elsif old.status <> 'draft' then
    raise exception 'funding_notice_drafts: a % notice is final', old.status;
  end if;
  return new;
end;
$$;
create trigger funding_notice_guard_trg before insert or update on fh.funding_notice_drafts
  for each row execute function fh.funding_notice_guard();

-- 19.12 Views -------------------------------------------------------------------------------
create view fh.v_contract_current with (security_invoker = true) as
select c.id as contract_id, c.fh_number, c.title, c.contract_type, c.progress_payments,
       fh.accounting_system_notice(c.contract_type, c.progress_payments) as accounting_notice,
       (s.j->>'through_sequence_no')::integer as current_version,
       (s.j->>'period_start')::date as period_start, (s.j->>'period_end')::date as period_end,
       (s.j->>'funded_amount')::numeric as funded_amount, (s.j->>'ceiling_amount')::numeric as ceiling_amount,
       (s.j->>'active_price')::numeric as active_price,
       (select min(o.exercise_by) from fh.contract_option_periods o where o.contract_id = c.id
          and o.status in ('open','preliminary_notice_received')) as next_option_exercise_by,
       coalesce((select jsonb_agg(jsonb_build_object('mod_id', m.id, 'mod_number', m.mod_number, 'mod_kinds', m.mod_kinds,
                   'received_on', m.received_on, 'doc_ref', m.doc_ref) order by m.received_on, m.mod_number)
                 from fh.buyer_award_mods m where m.contract_id = c.id and m.status = 'received_unsigned'), '[]') as pending_not_in_force,
       s.j as snapshot
from fh.contracts c cross join lateral (select fh.contract_as_of(c.id) as j) s
where s.j is not null;

create view fh.v_clin_balances with (security_invoker = true) as
select c.id as contract_id, c.fh_number, l.clin_id, l.clin, l.description, l.line_type,
       case when l.status = 'active' and b.completed_on is not null then 'completed' else l.status end as status,
       b.contract_type, b.funding_clause_id, l.period_start, l.period_end,
       l.extended_price, l.funded_amount, l.ceiling_amount, x.spent, y.billed,
       l.funded_amount - y.billed as left_to_bill,
       l.ceiling_amount - y.billed as left_under_ceiling,
       round(100 * x.spent / nullif(l.funded_amount, 0), 2) as funding_used_pct
from fh.contracts c
cross join lateral fh.contract_lines_as_of(c.id) l
join fh.buyer_award_clins b on b.id = l.clin_id
cross join lateral (select coalesce(sum(e.amount), 0) as spent from fh.clin_cost_entries e where e.clin_id = l.clin_id) x
cross join lateral (select coalesce(sum(il.amount), 0) as billed
                      from fh.contract_invoice_lines il join fh.contract_invoices i on i.id = il.invoice_id
                     where il.clin_id = l.clin_id and i.status in ('submitted','issued','partially_paid','paid','disputed')) y;

-- Every active line of a contract that has a funding-limit clause gets a row with a state. No state means "fine" by silence.
create view fh.v_clin_funding_alerts with (security_invoker = true) as
select z.*, case
    when z.contract_clause_id is null then 'link_clause'
    when z.clause_verified_at is null then 'check_clause'
    when coalesce(z.funded_amount, 0) = 0 then 'no_funding_recorded'
    when z.used_to_date is null or z.expected_in_horizon is null then 'forecast_needed'
    -- FAR 52.232-22: "will exceed"; DFARS 252.232-7007: "will approximate"
    when z.notice_measure = 'costs_incurred' and z.projected > z.trigger_amount then 'alert'
    when z.notice_measure <> 'costs_incurred' and z.projected >= z.trigger_amount then 'alert'
    else 'within_limit' end as state
from (
  select b.contract_id, b.fh_number, b.clin_id, b.clin, b.funded_amount, b.spent,
         k.id as contract_clause_id, k.clause_number, k.verified_at as clause_verified_at,
         k.notice_threshold_pct, k.notice_lookahead_days, k.notice_measure,
         f.id as forecast_id, f.as_of as forecast_as_of,
         case when k.notice_measure = 'costs_incurred' then b.spent
              else f.amount_payable_to_date + f.termination_cost_estimate end as used_to_date,
         f.expected_cost_in_horizon as expected_in_horizon,
         case when k.notice_measure = 'costs_incurred' then b.spent
              else f.amount_payable_to_date + f.termination_cost_estimate end + f.expected_cost_in_horizon as projected,
         round(b.funded_amount * k.notice_threshold_pct / 100, 2) as trigger_amount
    from fh.v_clin_balances b
    left join fh.contract_clauses k on k.id = b.funding_clause_id
    left join lateral (select * from fh.clin_cost_forecasts q
                        where q.clin_id = b.clin_id and q.horizon_days = k.notice_lookahead_days
                          and q.as_of between fh.today() - fh.setting_days('forecast_max_age_days') and fh.today()
                        order by q.as_of desc, q.created_at desc limit 1) f on true
   where b.status = 'active'
     and exists (select 1 from fh.contract_clauses e where e.contract_id = b.contract_id and 'funding_limit' = any(e.flags))) z;

create view fh.v_option_periods with (security_invoker = true) as
select o.*, c.fh_number,
       coalesce(o.notice_opens_on, coalesce(o.preliminary_notice_by, o.exercise_by) - fh.setting_days('option_lead_days')) as window_opens_on,
       case when o.status in ('exercised','not_exercised','expired') then o.status
            when coalesce(o.preliminary_notice_by, o.exercise_by) is null then 'dates_unknown'
            when o.exercise_by < fh.today() then 'past_exercise_date'
            when fh.today() >= coalesce(o.notice_opens_on, coalesce(o.preliminary_notice_by, o.exercise_by) - fh.setting_days('option_lead_days'))
              then 'notice_window_open'
            else 'not_yet_open' end as window_state,
       t.line_total, (t.line_total is not distinct from o.price) as price_matches_lines
from fh.contract_option_periods o join fh.contracts c on c.id = o.contract_id
cross join lateral (select sum(l.extended_price) as line_total from fh.buyer_award_clins l where l.option_period_id = o.id) t;

-- Flow-down state per PO. A contract with no clause list is Unknown, never "nothing to carry".
create view fh.v_po_flowdown with (security_invoker = true) as
select po.id as supplier_po_id, po.contract_id, po.po_number, po.status, count(s.id) as clauses,
       count(s.id) filter (where s.status = 'unchecked') as unchecked,
       case when not exists (select 1 from fh.contract_clauses k where k.contract_id = po.contract_id) then 'clause_list_missing'
            when count(s.id) filter (where s.status = 'unchecked') > 0 then 'unchecked' else 'complete' end as state
from fh.supplier_purchase_orders po left join fh.subcontract_clause_checks s on s.supplier_po_id = po.id
group by po.id;

-- Limitations on subcontracting, per base term and per exercised option. A forward look: committed subcontract
-- POs against the period's price. The clause itself is measured on amounts paid, so finance confirms at period end.
create view fh.v_subcontract_share with (security_invoker = true) as
select k.contract_id, k.id as contract_clause_id, k.subcontract_limit_pct as limit_pct, p.option_period_id, p.period_label,
       p.period_price, p.subcontracted,
       round(100 * p.subcontracted / nullif(p.period_price, 0), 2) as share_pct,
       case when k.subcontract_limit_pct is null or k.verified_at is null then 'check_clause'
            when coalesce(p.period_price, 0) = 0 then 'price_unknown'
            when 100 * p.subcontracted > k.subcontract_limit_pct * p.period_price then 'over_limit' else 'within_limit' end as state
from fh.contract_clauses k
cross join lateral (
  select q.option_period_id, q.period_label,
         (select sum(l.extended_price) from fh.contract_lines_as_of(k.contract_id) l join fh.buyer_award_clins b on b.id = l.clin_id
           where l.status = 'active' and b.option_period_id is not distinct from q.option_period_id) as period_price,
         (select coalesce(sum(po.amount), 0) from fh.supplier_purchase_orders po
           where po.contract_id = k.contract_id and po.po_kind = 'subcontract' and po.similarly_situated is not true
             and po.status not in ('draft','pending_approval','cancelled')
             and po.option_period_id is not distinct from q.option_period_id) as subcontracted
    from (select null::uuid as option_period_id, 'Base'::text as period_label
          union all select o.id, o.label from fh.contract_option_periods o
                     where o.contract_id = k.contract_id and o.status = 'exercised') q) p
where 'limitations_on_subcontracting' = any(k.flags);

-- Every dated item on the desk calendar. A null date goes in the side list, never on a guessed day.
create view fh.v_contract_calendar with (security_invoker = true) as
select d.contract_id, 'deliverable'::text as kind, d.id as record_id, d.due_on as on_date,
       'CDRL ' || d.cdrl_no || ' due: ' || d.title as what, d.owner_role as who
  from fh.contract_deliverables d where d.status not in ('waived')
union all
select d.contract_id, 'deliverable_reminder', d.id, d.due_on - r.n, 'Reminder, ' || r.n || ' day(s) before CDRL ' || d.cdrl_no, d.owner_role
  from fh.contract_deliverables d cross join lateral unnest(d.reminder_days) r(n)
 where d.status in ('not_started','drafting','ready_for_adam','rejected')
union all
select o.contract_id, 'option_notice', o.id, o.preliminary_notice_by, o.label || ': buyer''s preliminary notice due', 'buyer'
  from fh.contract_option_periods o where o.status = 'open'
union all
select o.contract_id, 'option_exercise', o.id, o.exercise_by, o.label || ': last day for the buyer to exercise', 'buyer'
  from fh.contract_option_periods o where o.status in ('open','preliminary_notice_received')
union all
select e.contract_id, 'cpars_comment', e.id, e.comment_deadline_on, 'CPARS comment deadline', 'adam'
  from fh.cpars_evaluations e where e.status = 'received'
union all
select v.contract_id, 'period_end', v.contract_id, v.period_end, 'Period of performance ends', 'buyer' from fh.v_contract_current v;

create view fh.v_contract_mgmt_numbered with (security_invoker = true) as
select r.record_kind, r.record_id, c.id as contract_id, c.fh_number from (
  select 'clin'::text as record_kind, id as record_id, contract_id from fh.buyer_award_clins
  union all select 'mod', id, contract_id from fh.buyer_award_mods
  union all select 'version', id, contract_id from fh.contract_versions
  union all select 'clause', id, contract_id from fh.contract_clauses
  union all select 'option_period', id, contract_id from fh.contract_option_periods
  union all select 'deliverable', id, contract_id from fh.contract_deliverables
  union all select 'funding_notice', id, contract_id from fh.funding_notice_drafts
  union all select 'cpars', id, contract_id from fh.cpars_evaluations where contract_id is not null
  union all select 'cost_entry', e.id, l.contract_id from fh.clin_cost_entries e join fh.buyer_award_clins l on l.id = e.clin_id
  union all select 'cost_forecast', f.id, l.contract_id from fh.clin_cost_forecasts f join fh.buyer_award_clins l on l.id = f.clin_id
  union all select 'invoice_line', x.id, i.contract_id from fh.contract_invoice_lines x join fh.contract_invoices i on i.id = x.invoice_id
  union all select 'mod_line_change', x.id, m.contract_id from fh.mod_line_changes x join fh.buyer_award_mods m on m.id = x.mod_id
  union all select 'flowdown_check', x.id, p.contract_id from fh.subcontract_clause_checks x join fh.supplier_purchase_orders p on p.id = x.supplier_po_id
) r join fh.contracts c on c.id = r.contract_id;

-- 19.13 Reminders (design section 5) -----------------------------------------------------------
-- What is waiting right now. owner 'adam' = "Your part"; anyone else = "Office is doing".
alter table fh.workspace_items
  add column source_key     text unique,               -- set only on items the desk opened itself
  add column closed_by_desk boolean not null default false,
  add column subject_table  text,
  add column subject_id     uuid;
create view fh.v_reminders_due with (security_invoker = true) as
with live as (
  select c.id, c.fh_number, a.period_start, a.verified_at
    from fh.contracts c join fh.buyer_awards a on a.contract_id = c.id and a.award_status = 'award_verified'
   where c.archived_at is null and c.status not in ('closed_complete','lost','no_award','withdrawn','declined'))
-- Y1
select 'Y1:' || n.id as source_key, n.contract_id, 'adam'::text as owner_role, 'funding_notice_drafts'::text as subject_table, n.id as subject_id,
       'Funding notice for CLIN ' || l.clin || ' on ' || c.fh_number || ': review and send' as title,
       (n.created_at at time zone 'America/New_York')::date as due_on
  from fh.funding_notice_drafts n join live c on c.id = n.contract_id join fh.buyer_award_clins l on l.id = n.clin_id
 where n.status = 'draft'
union all -- Y2
select 'Y2:' || i.id, i.contract_id, 'adam', 'contract_invoices', i.id,
       'Submit invoice ' || i.invoice_no || ' (' || coalesce(i.submission_portal, 'portal Unknown') || ')',
       (coalesce(a.accepted_at, i.created_at) at time zone 'America/New_York')::date + fh.setting_days('invoice_submit_days')
  from fh.contract_invoices i join live c on c.id = i.contract_id left join fh.buyer_acceptances a on a.milestone_id = i.milestone_id
 where i.status = 'approved_for_issue'
union all -- Y3: open until the corrected invoice is approved
select 'Y3:' || i.id, i.contract_id, 'adam', 'contract_invoices', i.id,
       'Invoice ' || i.invoice_no || ' rejected: ' || i.rejection_reason || '. Approve the corrected invoice',
       (i.rejected_at at time zone 'America/New_York')::date + fh.setting_days('invoice_rejected_days')
  from fh.contract_invoices i join live c on c.id = i.contract_id
 where i.status = 'rejected' and not exists (select 1 from fh.contract_invoices r where r.resubmission_of = i.id and r.status not in ('draft','void'))
union all -- Y4
select 'Y4:' || d.id, d.contract_id, 'adam', 'contract_deliverables', d.id,
       'Sign, send or upload CDRL ' || d.cdrl_no || ' to ' || d.recipient, d.due_on
  from fh.contract_deliverables d join live c on c.id = d.contract_id where d.status = 'ready_for_adam'
union all -- Y5
select 'Y5:' || e.id, e.contract_id, 'adam', 'cpars_evaluations', e.id,
       'Read CPARS for ' || e.period_start || ' to ' || e.period_end || '; comment by ' || e.comment_deadline_on || ' if you want to', e.comment_deadline_on
  from fh.cpars_evaluations e where e.status = 'received'       -- CPARS can arrive after the contract closes
union all -- Y6
select 'Y6:' || m.id, m.contract_id, 'adam', 'buyer_award_mods', m.id, 'Review and sign mod ' || m.mod_number,
       m.received_on + fh.setting_days('mod_sign_days')
  from fh.buyer_award_mods m join live c on c.id = m.contract_id where m.status = 'received_unsigned'
union all -- Y7
select 'Y7:' || o.id, o.contract_id, 'adam', 'contract_option_periods', o.id,
       o.label || ': decide whether F&H wants it exercised', coalesce(o.preliminary_notice_by, o.exercise_by)
  from fh.v_option_periods o join live c on c.id = o.contract_id
 where o.window_state = 'notice_window_open' and o.adam_wants_exercise is null
union all -- Y8
select 'Y8:' || p.id, p.contract_id, 'adam', 'supplier_purchase_orders', p.id,
       'Approve ' || case p.po_kind when 'subcontract' then 'subcontract ' else 'supplier PO ' end || p.po_number,
       coalesce(p.needed_by, (p.created_at at time zone 'America/New_York')::date)
  from fh.supplier_purchase_orders p join live c on c.id = p.contract_id join fh.v_po_flowdown f on f.supplier_po_id = p.id
 where p.status = 'pending_approval' and f.state = 'complete'
union all -- Y9 (and the same for an office owner)
select 'Y9:' || k.id, k.contract_id, k.owner_role, 'contract_clauses', k.id, 'Provide proof for clause ' || k.clause_number,
       coalesce(k.proof_due_on - fh.setting_days('proof_lead_days'), c.period_start, (c.verified_at at time zone 'America/New_York')::date)
  from fh.contract_clauses k join live c on c.id = k.contract_id where k.proof_status in ('none','in_progress')
union all -- Y11
select 'Y11:' || k.id || ':' || k.last_affirmed_on, k.contract_id, 'adam', 'contract_clauses', k.id, 'Affirm CMMC status in SPRS',
       (k.last_affirmed_on + interval '1 year')::date
  from fh.contract_clauses k join live c on c.id = k.contract_id
 where 'cmmc' = any(k.flags) and fh.today() >= (k.last_affirmed_on + interval '1 year')::date - fh.setting_days('affirmation_lead_days')
union all -- Y11 when no affirmation is on record
select 'Y11:' || k.id || ':none', k.contract_id, 'adam', 'contract_clauses', k.id, 'Affirm CMMC status in SPRS',
       coalesce(c.period_start, (c.verified_at at time zone 'America/New_York')::date)
  from fh.contract_clauses k join live c on c.id = k.contract_id where 'cmmc' = any(k.flags) and k.last_affirmed_on is null
union all -- office: nothing above can fire on a contract whose clauses were never entered or checked
select 'O1:' || c.id, c.id, 'bd-contracts-officer', 'contracts', c.id, 'Enter the clause list for ' || c.fh_number,
       coalesce(c.period_start, (c.verified_at at time zone 'America/New_York')::date)
  from live c where not exists (select 1 from fh.contract_clauses k where k.contract_id = c.id)
union all
select 'O2:' || k.id, k.contract_id, 'bd-contracts-officer', 'contract_clauses', k.id,
       'Check clause ' || k.clause_number || ' against the contract text', (k.created_at at time zone 'America/New_York')::date + 5
  from fh.contract_clauses k join live c on c.id = k.contract_id where k.verified_at is null
union all
select 'O3:' || f.clin_id || ':' || f.state, f.contract_id,
       case f.state when 'link_clause' then 'bd-contracts-officer' else 'finance-officer' end, 'buyer_award_clins', f.clin_id,
       case f.state when 'link_clause' then 'Link the funding clause to CLIN ' || f.clin
                    when 'forecast_needed' then 'Cost forecast needed for CLIN ' || f.clin || ', next ' || f.notice_lookahead_days || ' days'
                    else 'Record the funding on CLIN ' || f.clin end, fh.today()
  from fh.v_clin_funding_alerts f join live c on c.id = f.contract_id where f.state in ('link_clause','forecast_needed','no_funding_recorded')
union all
select 'O4:' || d.id, d.contract_id, d.owner_role, 'contract_deliverables', d.id,
       case d.status when 'rejected' then 'Fix and resubmit CDRL ' else 'Prepare CDRL ' end || d.cdrl_no || ': ' || d.title, d.due_on
  from fh.contract_deliverables d join live c on c.id = d.contract_id
 where d.status = 'rejected' or (d.status in ('not_started','drafting')
       and fh.today() >= d.due_on - (select max(n) from unnest(d.reminder_days) n))
union all
select 'O5:' || f.supplier_po_id, f.contract_id, 'bd-contracts-officer', 'supplier_purchase_orders', f.supplier_po_id,
       'Check ' || f.unchecked || ' flow-down clause(s) on ' || f.po_number, coalesce(p.needed_by, (p.created_at at time zone 'America/New_York')::date + 5)
  from fh.v_po_flowdown f join live c on c.id = f.contract_id join fh.supplier_purchase_orders p on p.id = f.supplier_po_id
 where f.unchecked > 0 and f.status in ('draft','pending_approval')
union all
select 'O6:' || o.id, o.contract_id, 'bd-contracts-officer', 'contract_option_periods', o.id,
       'Enter the option dates for ' || o.label || ' from the contract', (o.created_at at time zone 'America/New_York')::date + 5
  from fh.v_option_periods o join live c on c.id = o.contract_id where o.window_state = 'dates_unknown';

-- Turns the list above into workspace items, and drafts the funding notices. Safe to run any number of times.
-- It opens, updates and closes only items it opened itself. It never sends anything.
create function fh.sync_contract_reminders()
returns table (notices_drafted integer, opened integer, closed integer)
language plpgsql security invoker set search_path = fh, public as $$
begin
  perform pg_advisory_xact_lock(hashtext('fh.sync_contract_reminders'));
  update fh.funding_notice_drafts n set status = 'superseded'
   where n.status = 'draft' and not exists (select 1 from fh.v_clin_funding_alerts a where a.state = 'alert'
     and a.clin_id = n.clin_id and a.contract_clause_id = n.contract_clause_id and a.funded_amount = n.funded_at_draft);
  insert into fh.funding_notice_drafts(contract_id, clin_id, contract_clause_id, threshold_pct, lookahead_days,
                                       funded_at_draft, spent_at_draft, expected_at_draft, draft_text)
  select a.contract_id, a.clin_id, a.contract_clause_id, a.notice_threshold_pct, a.notice_lookahead_days,
         a.funded_amount, a.used_to_date, a.expected_in_horizon,
         'DRAFT, not sent. Contract ' || coalesce(b.instrument_number, 'Unknown') || ', line ' || a.clin || ' (' || a.fh_number || '). '
         || 'Under ' || a.clause_number || ', Faith and Harmony LLC gives notice that '
         || case a.notice_measure when 'costs_incurred' then 'costs incurred to date' else 'the amount payable to date, including termination cost,' end
         || ' of $' || to_char(a.used_to_date, 'FM999,999,999,990.00') || ' plus $' || to_char(a.expected_in_horizon, 'FM999,999,999,990.00')
         || ' expected in the next ' || a.notice_lookahead_days || ' days will reach $' || to_char(a.projected, 'FM999,999,999,990.00')
         || ', against ' || trim_scale(a.notice_threshold_pct) || ' percent of the $' || to_char(a.funded_amount, 'FM999,999,999,990.00')
         || ' now allotted to this line ($' || to_char(a.trigger_amount, 'FM999,999,999,990.00') || ').'
    from fh.v_clin_funding_alerts a left join fh.buyer_awards b on b.contract_id = a.contract_id and b.award_status = 'award_verified'
   where a.state = 'alert' and not exists (select 1 from fh.funding_notice_drafts d where d.clin_id = a.clin_id
     and d.contract_clause_id = a.contract_clause_id and d.funded_at_draft = a.funded_amount and d.status <> 'superseded');
  get diagnostics notices_drafted = row_count;

  with ins as (
    insert into fh.workspace_items(contract_id, lane, title, owner_role, due_on, source_key, subject_table, subject_id)
    select r.contract_id, case r.owner_role when 'adam' then 'your_part' else 'office_doing' end, r.title, r.owner_role, r.due_on,
           r.source_key, r.subject_table, r.subject_id from fh.v_reminders_due r
    on conflict (source_key) do update
       set title = excluded.title, due_on = excluded.due_on, owner_role = excluded.owner_role, lane = excluded.lane,
           status = 'open', done_at = null, closed_by_desk = false
     where fh.workspace_items.closed_by_desk or (fh.workspace_items.status = 'open' and
           (fh.workspace_items.title, fh.workspace_items.due_on, fh.workspace_items.owner_role)
             is distinct from (excluded.title, excluded.due_on, excluded.owner_role))
    returning (xmax = 0) as is_new)
  select count(*) filter (where is_new) into opened from ins;

  update fh.workspace_items w set status = 'done', done_at = now(), closed_by_desk = true
   where w.source_key is not null and w.status = 'open'
     and not exists (select 1 from fh.v_reminders_due r where r.source_key = w.source_key);
  get diagnostics closed = row_count;
  return next;
end;
$$;

-- 19.14 One search across past work (design 3.8). Built-in Postgres search; no paid software. ----
create function fh.search_vector(p text)
returns tsvector language sql immutable parallel safe set search_path = pg_catalog as $$
  select to_tsvector('pg_catalog.english', coalesce(p, '')) || to_tsvector('pg_catalog.simple', coalesce(p, ''))
$$;
create view fh.v_bid_memory with (security_invoker = true) as
with src as (
  select c.id as contract_id, c.fh_number, coalesce(c.buyer_agency, to_jsonb(o)->>'agency', o.raw->>'agency',
           nullif(split_part(coalesce(o.raw->>'fullParentPathName', ''), '.', 1), '')) as agency,
         coalesce(to_jsonb(o)->>'naics_code', o.raw->>'naicsCode', o.raw->>'naics_code') as naics, c.title
    from fh.contracts c left join public.bd_opportunities o on o.id = c.bd_opportunity_id)
select 'bid_line'::text as kind, r.id as record_id, s.contract_id, s.fh_number, 'fh'::text as holder_type,
       concat_ws(' ', s.title, e->>'clin', e->>'desc', e->>'description', e->>'part_number') as body, e->>'part_number' as part_number,
       case when jsonb_typeof(e->'unit') = 'number' then (e->>'unit')::numeric
            when jsonb_typeof(e->'unit_price') = 'number' then (e->>'unit_price')::numeric end as money, 'bid unit price'::text as money_kind,
       r.created_at::date as happened_on, s.agency, s.naics
  from fh.bid_packet_revisions r join fh.bid_packets b on b.id = r.bid_packet_id join src s on s.contract_id = b.contract_id
  cross join lateral jsonb_array_elements(case when jsonb_typeof(r.price_schedule) = 'array' then r.price_schedule else '[]' end) e
union all
select 'supplier_quote', l.id, q.contract_id, s.fh_number, 'fh',
       concat_ws(' ', su.legal_name, l.description, l.manufacturer, l.part_number, q.quote_no), l.part_number, l.unit_price, 'supplier unit price',
       coalesce(q.quoted_on, q.created_at::date),
       coalesce(s.agency, to_jsonb(o)->>'agency', o.raw->>'agency', nullif(split_part(coalesce(o.raw->>'fullParentPathName', ''), '.', 1), '')),
       coalesce(s.naics, to_jsonb(o)->>'naics_code', o.raw->>'naicsCode', o.raw->>'naics_code')
  from fh.supplier_quote_lines l join fh.supplier_quotes q on q.id = l.supplier_quote_id join fh.suppliers su on su.id = q.supplier_id
  left join src s on s.contract_id = q.contract_id left join public.bd_opportunities o on o.id = q.bd_opportunity_id
union all
select 'awarded_line', l.id, l.contract_id, s.fh_number, 'fh', concat_ws(' ', s.title, l.clin, l.description), null, l.unit_price, 'awarded unit price',
       l.created_at::date, s.agency, s.naics
  from fh.buyer_award_clins l join src s on s.contract_id = l.contract_id
union all
select 'past_performance', p.id, p.contract_id, s.fh_number, p.holder_type,
       concat_ws(' ', p.holder_name, p.buyer, p.contract_number, p.results), null, p.contract_value, 'contract value',
       coalesce(p.end_date, p.start_date), p.buyer, p.naics_code
  from fh.past_performance_records p left join src s on s.contract_id = p.contract_id where p.archived_at is null
union all
select 'cpars', e.id, e.contract_id, s.fh_number, p.holder_type,
       concat_ws(' ', p.holder_name, p.buyer, p.contract_number, e.evaluation_type, (select string_agg(x.key || ' ' || x.value, ' ') from jsonb_each_text(e.ratings) x)),
       null, null, null, e.period_end, p.buyer, p.naics_code
  from fh.cpars_evaluations e join fh.past_performance_records p on p.id = e.past_performance_record_id left join src s on s.contract_id = e.contract_id;

-- p_any = true matches any word (the "Past work like this" panel, which searches a whole title);
-- false needs every word. A part number also matches as plain text. Empty text lists by agency and NAICS alone.
create function fh.search_bid_memory(q text, p_agency text default null, p_naics text default null, p_any boolean default false,
                                     p_limit integer default 50)
returns table (kind text, record_id uuid, contract_id uuid, fh_number text, holder_type text, body text, part_number text,
               money numeric, money_kind text, happened_on date, agency text, naics text, rank real)
language sql stable security invoker set search_path = fh, public as $$
  with t as (
    select nullif(btrim(q), '') as raw,
           case when nullif(btrim(q), '') is null then null
                when p_any then replace((plainto_tsquery('english', coalesce(q,'')) || plainto_tsquery('simple', coalesce(q,'')))::text, '&', '|')::tsquery
                else plainto_tsquery('english', coalesce(q,'')) || plainto_tsquery('simple', coalesce(q,'')) end as tsq)
  select m.kind, m.record_id, m.contract_id, m.fh_number, m.holder_type, m.body, m.part_number, m.money, m.money_kind,
         m.happened_on, m.agency, m.naics,
         (coalesce(ts_rank(fh.search_vector(m.body), t.tsq), 0) + case when position(lower(t.raw) in lower(m.body)) > 0 then 1 else 0 end)::real
    from fh.v_bid_memory m cross join t
   where (t.raw is null or fh.search_vector(m.body) @@ t.tsq or position(lower(t.raw) in lower(m.body)) > 0)
     and (p_agency is null or m.agency ilike '%' || replace(replace(replace(p_agency, '\', '\\'), '%', '\%'), '_', '\_') || '%')
     and (p_naics is null or m.naics = p_naics)
   order by 13 desc, m.happened_on desc nulls last
   limit greatest(1, least(coalesce(p_limit, 50), 200))
$$;

-- 19.15 Status changes go to the event log -------------------------------------------------------
create function fh.log_status_change()
returns trigger language plpgsql set search_path = fh, public as $$
begin
  if tg_op = 'INSERT' then
    insert into fh.desk_events(subject_table, subject_id, event, actor) values (tg_table_name, new.id, 'status: new -> ' || new.status, auth.uid());
  elsif new.status is distinct from old.status then
    insert into fh.desk_events(subject_table, subject_id, event, actor)
    values (tg_table_name, new.id, 'status: ' || old.status || ' -> ' || new.status, auth.uid());
  end if;
  return null;
end;
$$;
do $log$
declare t text;
begin
  foreach t in array array['buyer_award_mods','contract_option_periods','contract_invoices','contract_deliverables',
                           'cpars_evaluations','funding_notice_drafts','subcontract_clause_checks'] loop
    execute format('create trigger %I after insert or update on fh.%I for each row execute function fh.log_status_change()', t || '_log', t);
  end loop;
end
$log$;

-- 19.16 Clause library content: only clauses read at the source on 2026-12-26 (design section 2).
--       These numbers are defaults to copy from. Each contract's own row is checked against its own text.
--       default_flowdown 'unknown' = not read at the source yet.
insert into fh.clause_library(clause_number, regulation, title, clause_date, source_url, retrieved_on, requirement_summary,
                              default_flowdown, flowdown_condition, flags, notice_threshold_pct, notice_lookahead_days, notice_measure, subcontract_limit_pct) values
 ('52.232-22','FAR','Limitation of Funds','APR 1984','https://www.acquisition.gov/far/52.232-22','2026-12-26',
  'Notify the Contracting Officer in writing when costs expected in the look-ahead period, added to costs already incurred, will exceed the stated percent of the funds allotted. The contract may set 30 to 90 days and 75 to 85 percent.',
  'unknown',null,'{funding_limit}',75,60,'costs_incurred',null),
 ('252.232-7007','DFARS','Limitation of Government''s Obligation','APR 2014','https://www.ecfr.gov/current/title-48/section-252.232-7007','2026-12-26',
  'Notify the Contracting Officer in writing before the work reaches the point where the amount payable, including termination cost, will approximate the stated percent of the funds allotted to the item.',
  'unknown',null,'{funding_limit}',85,90,'amount_payable_incl_termination',null),
 ('252.232-7006','DFARS','Wide Area WorkFlow Payment Instructions','JAN 2023','https://www.acquisition.gov/dfars/252.232-7006-wide-area-workflow-payment-instructions.','2026-12-26',
  'Submit payment requests and receiving reports in WAWF. Cost-type, labor-hour and time-and-materials lines use a cost voucher.',
  'unknown',null,'{e_invoicing}',null,null,null,null),
 ('252.204-7021','DFARS','Contractor Compliance With the CMMC Level Requirement','NOV 2025','https://www.ecfr.gov/current/title-48/section-252.204-7021','2026-12-26',
  'Hold the CMMC status the contract names for the life of the contract and affirm it every year in SPRS.',
  'required_if','the subcontract will process, store or transmit FCI or CUI','{cmmc}',null,null,null,null),
 ('52.225-1','FAR','Buy American-Supplies','OCT 2022','https://www.ecfr.gov/current/title-48/section-52.225-1','2026-12-26',
  'Deliver only domestic end products, except foreign end products named in the Buy American Certificate.',
  'unknown',null,'{domestic_sourcing}',null,null,null,null),
 ('252.225-7001','DFARS','Buy American and Balance of Payments Program','FEB 2024','https://www.ecfr.gov/current/title-48/section-252.225-7001','2026-12-26',
  'Domestic end product rule on DoD work.',
  'unknown',null,'{domestic_sourcing}',null,null,null,null),
 ('52.219-14','FAR','Limitations on Subcontracting','OCT 2022','https://www.acquisition.gov/far/52.219-14','2026-12-26',
  'For services (except construction) and for supplies (excluding cost of materials), pay no more than the stated percent of the amount the Government pays to subcontractors that are not similarly situated. Measured per base term and per option period.',
  'no',null,'{limitations_on_subcontracting}',null,null,null,50),
 ('13 CFR 121.406','SBA','Nonmanufacturer rule','','https://www.ecfr.gov/current/title-13/section-121.406','2026-12-26',
  'On a small business set-aside for supplies F&H does not make, supply the product of a small business manufacturer made in the United States, or have an SBA waiver.',
  'unknown',null,'{nonmanufacturer_rule}',null,null,null,null);

-- 19.17 Access: admin only, no DELETE policy, nothing for anon or public --------------------------
do $rls19$
declare
  t text;
  mgmt_tables text[] := array['desk_settings','clause_library','contract_clauses','contract_option_periods','mod_line_changes',
    'contract_versions','clin_cost_entries','clin_cost_forecasts','contract_invoice_lines','subcontract_clause_checks',
    'contract_deliverables','cpars_evaluations','funding_notice_drafts'];
  mgmt_views text[] := array['v_contract_current','v_clin_balances','v_clin_funding_alerts','v_option_periods','v_po_flowdown',
    'v_subcontract_share','v_contract_calendar','v_contract_mgmt_numbered','v_reminders_due','v_bid_memory'];
begin
  foreach t in array mgmt_tables loop
    execute format('alter table fh.%I enable row level security', t);
    execute format('alter table fh.%I force row level security', t);
    execute format('revoke all on fh.%I from public, anon', t);
    execute format('create policy %I on fh.%I for select to authenticated using (fh.desk_is_admin())', 'admin_select_' || t, t);
    execute format('create policy %I on fh.%I for insert to authenticated with check (fh.desk_is_admin())', 'admin_insert_' || t, t);
    -- COR-2 (fix part3): no service_role USING(true) policy; see section 16.
    execute format('grant select, insert on fh.%I to authenticated, service_role', t);
    if t not in ('contract_versions','clin_cost_entries','clin_cost_forecasts') then      -- permanent rows
      execute format('create policy %I on fh.%I for update to authenticated using (fh.desk_is_admin()) with check (fh.desk_is_admin())',
                     'admin_update_' || t, t);
      execute format('grant update on fh.%I to authenticated, service_role', t);
    end if;
  end loop;
  foreach t in array mgmt_views loop
    execute format('revoke all on fh.%I from public, anon', t);
    execute format('grant select on fh.%I to authenticated, service_role', t);
  end loop;
end
$rls19$;
revoke all on function fh.needs_approved_accounting_system(text, boolean), fh.accounting_system_notice(text, boolean),
  fh.setting_days(text), fh.today(), fh.contract_lines_as_of(uuid, integer), fh.contract_as_of(uuid, integer),
  fh.baseline_contract(uuid), fh.cpars_ratings_ok(jsonb), fh.sync_contract_reminders(), fh.search_vector(text),
  fh.search_bid_memory(text, text, text, boolean, integer) from public, anon;
grant execute on function fh.needs_approved_accounting_system(text, boolean), fh.accounting_system_notice(text, boolean),
  fh.setting_days(text), fh.today(), fh.contract_lines_as_of(uuid, integer), fh.contract_as_of(uuid, integer),
  fh.baseline_contract(uuid), fh.cpars_ratings_ok(jsonb), fh.sync_contract_reminders(), fh.search_vector(text),
  fh.search_bid_memory(text, text, text, boolean, integer) to authenticated, service_role;

-- -------------------------------------------------------------------------------------
-- 17d. Fixes F6-F9 and gaps EA-5 / RL-7 (phase1-local-test-results.md section 9), job
--      2026-12-26-adam-fh-desk-schema-fix-part2, 2026-12-26. Placed after 19.17 so every
--      table exists before the grants below run.
-- -------------------------------------------------------------------------------------
-- PO-4 (F6, F7): lines of a supplier PO are frozen once the PO leaves draft/pending_approval
--   (approved or later, or cancelled). A change needs a new PO revision. Covers insert, update
--   (both the old and the new parent PO) and delete.
create function fh.supplier_po_lines_guard()
returns trigger language plpgsql set search_path = fh, public as $$
declare v_status text;
begin
  if tg_op in ('UPDATE','DELETE') then
    select status into v_status from fh.supplier_purchase_orders where id = old.supplier_po_id;
    if v_status is not null and v_status not in ('draft','pending_approval') then
      raise exception 'supplier_po_lines: PO is % and its lines are frozen; issue a new PO revision', v_status;
    end if;
  end if;
  if tg_op in ('INSERT','UPDATE') then
    select status into v_status from fh.supplier_purchase_orders where id = new.supplier_po_id;
    if v_status is not null and v_status not in ('draft','pending_approval') then
      raise exception 'supplier_po_lines: PO is % and its lines are frozen; issue a new PO revision', v_status;
    end if;
    return new;
  end if;
  return old;
end $$;
create trigger supplier_po_lines_guard_trg
  before insert or update or delete on fh.supplier_po_lines
  for each row execute function fh.supplier_po_lines_guard();

-- EA-5 (handback-gaps F-1, F-5): a bank line that matches nothing can be stored, flagged, and
--   shown on its contract. Neither target is allowed only while unverified, as
--   unmatched_payment (money out) or unapplied_cash (money in). contract_id is set only on
--   unmatched rows; a matched row reaches its contract through its invoice or AP bill.
alter table fh.cleared_payments add column match_state text not null default 'matched'
  check (match_state in ('matched','unmatched_payment','unapplied_cash'));
alter table fh.cleared_payments add column contract_id uuid references fh.contracts(id) on delete restrict;
alter table fh.cleared_payments drop constraint cp_one_target_chk;
alter table fh.cleared_payments add constraint cp_one_target_chk check (
  (match_state = 'matched' and (
     (direction = 'in'  and invoice_id is not null and ap_bill_id is null) or
     (direction = 'out' and ap_bill_id is not null and invoice_id is null)))
  or (match_state = 'unmatched_payment' and direction = 'out'
      and invoice_id is null and ap_bill_id is null and ledger_status = 'unverified')
  or (match_state = 'unapplied_cash' and direction = 'in'
      and invoice_id is null and ap_bill_id is null and ledger_status = 'unverified'));
alter table fh.cleared_payments add constraint cp_contract_only_unmatched_chk check (
  contract_id is null or match_state <> 'matched');
create index cleared_payments_contract_idx on fh.cleared_payments(contract_id) where contract_id is not null;
-- Unmatched rows per contract, for the contract page (contract_id null = not yet placed).
create view fh.v_contract_unmatched_payments with (security_invoker = true) as
select cp.id as cleared_payment_id, cp.contract_id, c.fh_number, cp.direction, cp.match_state,
       cp.amount, cp.cleared_on, cp.method, cp.ledger_status, cp.created_at
from fh.cleared_payments cp
left join fh.contracts c on c.id = cp.contract_id
where cp.match_state <> 'matched';

-- RL-1, RL-4 (F8, F9): a signed-in admin gets the table privileges the policies already
--   describe. Forced RLS stays the gate (every policy checks fh.desk_is_admin()); a non-admin
--   holds the privilege but every policy returns no row. Nothing to anon or public, no DELETE
--   to anyone, and fh stays out of the API's exposed schemas (separation-verdict.md option b).
do $grants17d$
declare r record;
begin
  for r in select c.relname, c.relkind from pg_class c join pg_namespace n on n.oid = c.relnamespace
           where n.nspname = 'fh' and c.relkind in ('r','p','v') loop
    execute format('revoke all on fh.%I from public, anon', r.relname);
    if r.relkind = 'v' then
      execute format('grant select on fh.%I to authenticated, service_role', r.relname);
    elsif r.relname = 'restricted_documents' then
      execute format('grant select on fh.%I to authenticated', r.relname);       -- admin select only
    else
      execute format('grant select, insert on fh.%I to authenticated, service_role', r.relname);
      if exists (select 1 from pg_policies p where p.schemaname = 'fh' and p.tablename = r.relname
                 and p.policyname = 'admin_update_' || r.relname) then
        execute format('grant update on fh.%I to authenticated, service_role', r.relname);
      end if;
    end if;
  end loop;
end
$grants17d$;
grant usage, select on all sequences in schema fh to authenticated, service_role;   -- desk_events identity
revoke all on all sequences in schema fh from public, anon;

-- RL-7 (handback-gaps F-7): the finance gate asks whether a supplier has a W-9 on file. The
--   answer is true or false only, never the path. A non-admin is refused. In public so the
--   pages reach it through the API while fh stays unexposed (separation-verdict.md option b).
create function public.desk_supplier_w9_on_file(p_supplier_id uuid)
returns boolean language plpgsql stable security definer set search_path = fh, public as $$
begin
  if fh.desk_is_admin() is not true then          -- null (no user) is refused too
    raise exception 'desk_supplier_w9_on_file: admin only';
  end if;
  return exists (select 1 from fh.restricted_documents d
                 where d.kind = 'w9' and d.party = 'supplier' and d.supplier_id = p_supplier_id
                   and d.archived_at is null);
end $$;
revoke all on function public.desk_supplier_w9_on_file(uuid) from public, anon, service_role;  -- Supabase default privileges grant these
grant execute on function public.desk_supplier_w9_on_file(uuid) to authenticated;

-- -------------------------------------------------------------------------------------
-- 17e. COR-7 (fix part3, 2026-12-26): a supplier quote is not used by the finance gate, or by
--   a supplier PO past draft, until a person sets review_state = 'checked'. The gate records
--   the quote it priced F1 from as fields->'F1'->>'supplier_quote_id' (cfo-gate.md F1 source).
-- -------------------------------------------------------------------------------------
create or replace function fh.quote_must_be_checked()
returns trigger language plpgsql set search_path = fh, public as $$
declare q uuid; st text;
begin
  if tg_table_name = 'finance_gate_results' then
    if new.state <> 'passed' then return new; end if;
    q := nullif(new.fields #>> '{F1,supplier_quote_id}', '')::uuid;
  else
    if new.status in ('draft','pending_approval','cancelled') then return new; end if;
    q := new.supplier_quote_id;
  end if;
  if q is null then return new; end if;
  select review_state into st from fh.supplier_quotes where id = q;
  if st is distinct from 'checked' then
    raise exception '%: supplier quote % is % (a person must set checked first)', tg_table_name, q, coalesce(st, 'missing');
  end if;
  return new;
end $$;
create trigger finance_gate_quote_checked before insert or update on fh.finance_gate_results
  for each row execute function fh.quote_must_be_checked();
create trigger supplier_po_quote_checked before insert or update on fh.supplier_purchase_orders
  for each row execute function fh.quote_must_be_checked();

