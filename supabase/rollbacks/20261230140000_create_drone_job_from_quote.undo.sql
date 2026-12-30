-- UNDO for supabase/migrations/20261230140000_create_drone_job_from_quote.sql. One statement, restores the live body
-- of 2026-12-30 exactly (md5(prosrc) 143c1366f0d0c7482d7629b9395cbd67, including its CR LF line ends, whether this
-- file arrived with LF or CRLF: carriage returns are taken out and put back before the text is built) with the same
-- search_path. CREATE OR REPLACE keeps the grants. Jobs already made keep the values they were given.
do $undo$
declare
  v_cur text;
  v_lf text := $body$
DECLARE
  v_quote RECORD;
  v_qr RECORD;
  v_customer_id UUID;
  v_package_id UUID;
  v_job_id UUID;
  v_existing_job UUID;
BEGIN
  -- Get quote + quote_request data
  SELECT q.id, q.request_id, q.total, q.line_items, q.notes
  INTO v_quote
  FROM quotes q
  WHERE q.id = p_quote_id;

  IF v_quote IS NULL THEN
    RAISE EXCEPTION 'Quote % not found', p_quote_id;
  END IF;

  -- Check if drone_job already exists for this quote
  SELECT id INTO v_existing_job
  FROM drone_jobs
  WHERE quote_id = p_quote_id;

  IF v_existing_job IS NOT NULL THEN
    RETURN v_existing_job;
  END IF;

  -- Get quote_request details
  SELECT qr.id, qr.name, qr.email, qr.phone, qr.address, qr.job_type, qr.preferred_date
  INTO v_qr
  FROM quote_requests qr
  WHERE qr.id = v_quote.request_id;

  -- Upsert customer
  v_customer_id := upsert_customer_from_quote_request(v_quote.request_id);

  -- Best-effort package match by job_type
  SELECT id INTO v_package_id
  FROM drone_packages
  WHERE active = true
    AND (
      category = v_qr.job_type
      OR code = v_qr.job_type
    )
  ORDER BY ABS(price - v_quote.total)
  LIMIT 1;

  -- Fallback: cheapest active package
  IF v_package_id IS NULL THEN
    SELECT id INTO v_package_id
    FROM drone_packages
    WHERE active = true
    ORDER BY price
    LIMIT 1;
  END IF;

  -- Create the drone_job
  INSERT INTO drone_jobs (
    customer_id,
    quote_id,
    package_id,
    status,
    property_address,
    scheduled_date,
    job_price,
    admin_notes
  ) VALUES (
    v_customer_id,
    p_quote_id,
    v_package_id,
    'intake',
    COALESCE(v_qr.address, 'Address pending - ' || v_qr.name),
    v_qr.preferred_date,
    (v_quote.total * 100)::INTEGER,  -- quotes store dollars, drone_jobs store cents
    'Auto-created from accepted quote'
  )
  RETURNING id INTO v_job_id;

  RETURN v_job_id;
END;
$body$;
begin
  select p.prosrc into v_cur from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname = 'create_drone_job_from_quote';
  -- only undo this migration's own body (or one already undone); never overwrite a later change nobody has seen
  if v_cur is null or md5(replace(v_cur, E'\r', '')) not in ('b6232e5846dd81acf8c7ad9c1079ddad', '8751c2cd5535f41fc17c2203daba2c3b') then
    raise exception 'create_drone_job_from_quote: the live body is neither this migration''s nor the original; nothing was changed';
  end if;
  execute 'create or replace function public.create_drone_job_from_quote(p_quote_id uuid) returns uuid language plpgsql security definer set search_path to ''public'' as $f$'
    || replace(replace(v_lf, E'\r', ''), E'\n', E'\r\n') || '$f$';
end
$undo$;
