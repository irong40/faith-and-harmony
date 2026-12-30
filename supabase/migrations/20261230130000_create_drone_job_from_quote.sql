-- create_drone_job_from_quote: the job made when a customer accepts a quote (round 2 of the square invoice fix).
--
-- Why: the live function (md5 143c1366f0d0c7482d7629b9395cbd67, read 2026-12-30) writes only drone_jobs.customer_id,
-- never client_id, so drone-delivery-email (which needs clients.email) answers 400 for every job made from an
-- accepted quote, and a paid balance could never deliver. It also writes total * 100 into job_price (job_price is
-- DOLLARS: live rows run 0 to 150, the intake form and the drip/delivery gates treat it as dollars), never sets
-- site_address, property_type or processing_template_id, and tests `IF v_quote IS NULL` on a RECORD.
-- Started from the held-back July migration 20260728091000 (branch redesign/revenue-chain, 9d1fa75; not applied, not
-- reused). That branch was "not ship-ready" for nine other reasons; the one that touched this function (preset
-- 'adiat_roof') was already fixed there by using 'adiat'. Re-checked live and against PortfolioMaker main
-- (crm_sync.PRESET_TO_JOB_TYPE) on 2026-12-30: every preset this function can name is a key on main
-- (luxury, re_pro, re_basic, vegetation, construction, thermal_inspection, adiat, mapping, commercial) and an active
-- processing_templates row EXCEPT thermal_inspection, which is inactive live, so it matches nothing: the template
-- stays empty and the job note says "NONE MATCHED ... pick one before processing". An unmatched job type is never guessed.
--
-- Differences from July: the client is looked up through the converted lead first, customer_id is still written (the
-- customer portal and invoice-payment-claim read it), the note names the client link, and this file refuses to run
-- unless the live body is the one with the md5 above (or already this one).
-- Several clients with one email: the earliest created is used, always the same one (log line written). An existing
-- client is never changed. Grants and search_path are kept (CREATE OR REPLACE); live ACL read 2026-12-30:
-- {postgres=X/postgres, service_role=X/postgres}, no anon, no authenticated.
-- UNDO: supabase/rollbacks/20261230130000_create_drone_job_from_quote.undo.sql (restores the exact live body).

do $guard$
declare
  v_src text;
begin
  select p.prosrc into v_src
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public' and p.proname = 'create_drone_job_from_quote';
  if v_src is null
     or (md5(v_src) <> '143c1366f0d0c7482d7629b9395cbd67' and v_src not like '%Auto-created from accepted quote (client linked)%') then
    raise exception 'create_drone_job_from_quote: the live body is not the one this migration was written against (md5 143c1366f0d0c7482d7629b9395cbd67); nothing was changed';
  end if;
end
$guard$;

create or replace function public.create_drone_job_from_quote(p_quote_id uuid)
returns uuid
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  v_quote         record;
  v_qr            record;
  v_client_id     uuid;
  v_customer_id   uuid;
  v_package_id    uuid;
  v_template_id   uuid;
  v_preset        text;
  v_job_type      text;
  v_property_type text;
  v_email         text;
  v_address       text;
  v_job_id        uuid;
  v_existing_job  uuid;
begin
  select q.id, q.request_id, q.total, q.line_items, q.notes
    into v_quote
    from quotes q
   where q.id = p_quote_id;

  -- (d) RECORD IS NULL only when every field is null; NOT FOUND is the real test
  if not found then
    raise exception 'Quote % not found', p_quote_id;
  end if;

  -- Idempotency: this function is invoked twice per acceptance (see header)
  select id
    into v_existing_job
    from drone_jobs
   where quote_id = p_quote_id
   limit 1;

  if v_existing_job is not null then
    return v_existing_job;
  end if;

  select qr.id, qr.name, qr.email, qr.phone, qr.address, qr.job_type, qr.preferred_date
    into v_qr
    from quote_requests qr
   where qr.id = v_quote.request_id;

  if not found then
    raise exception 'Quote % has no quote_request %', p_quote_id, v_quote.request_id;
  end if;

  v_job_type := lower(btrim(coalesce(v_qr.job_type, '')));
  v_email    := nullif(btrim(coalesce(v_qr.email, '')), '');
  v_address  := nullif(btrim(coalesce(v_qr.address, '')), '');

  -- (b) resolve or create the CLIENT (the party delivery mail needs: clients.email). Never changes an existing client.
  --     1. the client already linked to this request: a converted lead (leads.quote_request_id -> leads.client_id);
  --        the most recently linked lead wins when several point at the request;
  --     2. else the client with the same email, ignoring case and spaces; when SEVERAL clients share it, the one
  --        created first is used, always the same one, and a notice is logged;
  --     3. else a new client made from the request.
  select l.client_id
    into v_client_id
    from leads l
    join clients c on c.id = l.client_id
   where l.quote_request_id = v_qr.id
   order by l.created_at desc
   limit 1;

  if v_client_id is null and v_email is not null then
    select c.id
      into v_client_id
      from clients c
     where lower(btrim(coalesce(c.email, ''))) = lower(v_email)
     order by c.created_at, c.id
     limit 1;
    if (select count(*) from clients c where lower(btrim(coalesce(c.email, ''))) = lower(v_email)) > 1 then
      raise log '[quote-job] several clients share this email; the earliest (%) was used for quote %', v_client_id, p_quote_id;
    end if;
  end if;

  if v_client_id is null then
    insert into clients (name, email, phone, address)
    values (
      coalesce(nullif(btrim(coalesce(v_qr.name, '')), ''), 'Unknown'),
      v_email,
      nullif(btrim(coalesce(v_qr.phone, '')), ''),
      v_address
    )
    returning id into v_client_id;
  end if;

  -- The deprecated customers row is kept as before: the customer portal and invoice-payment-claim still read it.
  v_customer_id := upsert_customer_from_quote_request(v_quote.request_id);

  -- (c) property_type. Residential wins if stated outright, otherwise any
  --     commercial-ish token promotes it. Free-text job_type from the web form
  --     is messy ('Commercial Roof Inspection', 'Listing Pro ($450)', ...).
  v_property_type := case
    when v_job_type ~ 'residential' then 'residential'
    when v_job_type ~ '(commercial|industrial|construction|inspection|survey|land|mapping|utilit|mining|solar|thermal|infrastructure|corridor|agricult|forestry|crane|warehouse|roof)'
      then 'commercial'
    else 'residential'
  end;

  -- (c) processing_template_id. Exact preset_name / path_code first.
  select pt.id
    into v_template_id
    from processing_templates pt
   where pt.active = true
     and (
       lower(btrim(coalesce(pt.preset_name, ''))) = v_job_type
       or lower(btrim(coalesce(pt.path_code, ''))) = v_job_type
     )
   limit 1;

  -- Keyword fallback. Deliberately conservative: an UNMATCHED job_type must
  -- leave processing_template_id NULL. A wrong preset is worse than none —
  -- crm_sync.suggested_job_type() is a plain dict .get(), so a bad preset_name
  -- silently processes the mission under the wrong ODM profile with no warning,
  -- while a NULL template just leaves the sortie radio alone.
  if v_template_id is null and v_job_type <> '' then
    v_preset := case
      when v_job_type ~ 'luxury'                     then 'luxury'
      when v_job_type ~ '(listing[ _-]?pro|re[_ -]?pro)'     then 're_pro'
      when v_job_type ~ '(listing[ _-]?lite|re[_ -]?basic)'  then 're_basic'
      when v_job_type ~ 'vegetation'                 then 'vegetation'
      when v_job_type ~ 'construction'               then 'construction'
      when v_job_type ~ '(thermal|solar)'            then 'thermal_inspection'
      -- 'adiat', NOT 'adiat_roof'. See the PRESET ALLOWLIST note in the header:
      -- adiat_roof is a key only on PortfolioMaker dev, never on main.
      when v_job_type ~ '(roof|inspection)'          then 'adiat'
      when v_job_type ~ '(survey|topo|mapping|\mland\M)' then 'mapping'
      when v_job_type ~ 'commercial'                 then 'commercial'
      else null
    end;

    if v_preset is not null then
      select pt.id
        into v_template_id
        from processing_templates pt
       where pt.active = true
         and pt.preset_name = v_preset
       limit 1;
    end if;
  end if;

  -- Normalise v_preset to the preset_name actually resolved, whichever branch
  -- above won (the exact-match path never sets v_preset). SELECT INTO with no
  -- matching row assigns NULL, so an unresolved template clears any stale value.
  select pt.preset_name
    into v_preset
    from processing_templates pt
   where pt.id = v_template_id;

  -- Best-effort package match by job_type (unchanged behaviour)
  select id
    into v_package_id
    from drone_packages
   where active = true
     and (category = v_qr.job_type or code = v_qr.job_type)
   order by abs(price - v_quote.total)
   limit 1;

  if v_package_id is null then
    select id
      into v_package_id
      from drone_packages
     where active = true
     order by price
     limit 1;
  end if;

  insert into drone_jobs (
    client_id,
    customer_id,
    quote_id,
    package_id,
    processing_template_id,
    status,
    property_address,
    site_address,
    property_type,
    scheduled_date,
    job_price,
    admin_notes
  ) values (
    v_client_id,
    v_customer_id,
    p_quote_id,
    v_package_id,
    v_template_id,
    'intake',
    coalesce(v_address, 'Address pending - ' || coalesce(v_qr.name, 'unknown')),
    v_address,
    v_property_type,
    v_qr.preferred_date,
    -- (a) DOLLARS. Live rows are 70 / 80 / 150 and
    --     fn_marketplace_lead_to_mission writes round(bid_amount)::integer.
    round(v_quote.total)::integer,
    -- Make the template choice visible to the sortie operator instead of silent.
    'Auto-created from accepted quote (client linked). Processing template: '
      || coalesce(
           v_preset,
           'NONE MATCHED (job_type: '
             || coalesce(nullif(v_job_type, ''), '(empty)')
             || ') - pick one before processing'
         )
  )
  returning id into v_job_id;

  return v_job_id;
end;
$function$;
