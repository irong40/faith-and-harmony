-- ============================================================================
-- lead_stats: revenue is whole dollars, stop dividing it by 100.   NOT APPLIED.
-- ============================================================================
-- Why: public.lead_stats(text) sums drone_jobs.job_price and divides by 100 ("stored in cents").
-- job_price is an integer in WHOLE DOLLARS everywhere else (live values run 0 to 150; the intake
-- form, the delivery gates and the drip enrollment treat it as dollars), so the CRM's "Lead
-- Revenue" card shows one hundredth of the real figure (qcheck, 2026-12-29).
--
-- Changed: one expression, `round(sum(dj.job_price) / 100.0, 2)` becomes `round(sum(dj.job_price), 2)`,
-- and its comment. Everything else is the live text, byte for byte: same signature
-- lead_stats(time_window text DEFAULT 'month'), SECURITY DEFINER, search_path = public, same admin
-- check. CREATE OR REPLACE keeps the owner and the grants (postgres, authenticated, service_role;
-- no anon, no public); this file grants nothing, and checks at the end that they are unchanged.
--
-- Screens: the only reader is src/hooks/useLeadStats.ts and src/components/admin/LeadStatsHeader.tsx,
-- which print total_revenue as dollars with two decimals and do no scaling. Nothing to change there.
--
-- ORDER: independent of 20261230140000 (create_drone_job_from_quote), but see the record
-- agent-office/reports/2026-12-29-lead-stats-dollars.md: until 20261230140000 is live a job made
-- from an accepted quote carries job_price = total * 100, and after THIS file lead_stats would show
-- those jobs 100 times too high (before this file it shows them right and everything else
-- 100 times too low). Apply 20261230140000 first; live has 0 such jobs today.
--
-- GUARD: the live function text, with line endings made LF first (so CRLF or LF both work), must be
-- exactly the text this file was written against (md5 f3bd48bf70909aa267b5b2caf4ba9a2f), or already
-- the fixed text (md5 735ca3ae92cf4155025b3cccc3258ea7, then this file only repeats it). Anything
-- else stops the migration with no change.
--
-- UNDO (take the lines below, remove the leading "--   " from each, and run them; a line that is only "--"
-- is an empty line. It puts back the live text; CREATE OR REPLACE keeps the grants):
--   CREATE OR REPLACE FUNCTION public.lead_stats(time_window text DEFAULT 'month'::text)
--    RETURNS jsonb
--    LANGUAGE plpgsql
--    SECURITY DEFINER
--    SET search_path TO 'public'
--   AS $function$
--   DECLARE
--     boundary timestamptz;
--     result jsonb;
--     conv_total int;
--     conv_converted int;
--     conv_rate numeric;
--     source_breakdown jsonb;
--     avg_resp_hours numeric;
--     total_revenue numeric;
--   BEGIN
--     IF coalesce(auth.role(), '') <> 'service_role' AND NOT public.has_role(auth.uid(), 'admin') THEN
--       RAISE EXCEPTION 'Only admins can read lead stats' USING ERRCODE = '42501';
--     END IF;
--
--     -- Compute time boundary from the window parameter
--     boundary := CASE time_window
--       WHEN 'week' THEN now() - interval '7 days'
--       WHEN 'month' THEN now() - interval '30 days'
--       WHEN 'all' THEN '1970-01-01'::timestamptz
--       ELSE now() - interval '30 days'
--     END;
--
--     -- Metric 1: Conversion rate (ANLY-01)
--     -- Total leads in the window
--     SELECT count(*) INTO conv_total
--     FROM leads WHERE created_at >= boundary;
--
--     -- Converted means qualified and linked to a client record
--     SELECT count(*) INTO conv_converted
--     FROM leads WHERE qualification_status = 'qualified' AND client_id IS NOT NULL AND created_at >= boundary;
--
--     conv_rate := CASE WHEN conv_total > 0
--       THEN round((conv_converted::numeric / conv_total) * 100, 1)
--       ELSE 0 END;
--
--     -- Metric 2: Leads by source channel (ANLY-02)
--     SELECT coalesce(jsonb_agg(row_to_json(t)), '[]'::jsonb)
--     INTO source_breakdown
--     FROM (
--       SELECT source_channel AS source, count(*)::int AS count
--       FROM leads
--       WHERE created_at >= boundary
--       GROUP BY source_channel
--       ORDER BY count DESC
--     ) t;
--
--     -- Metric 3: Average response time in hours (ANLY-03)
--     -- Uses the lead_activity view to find the first recorded event per lead.
--     -- Only leads that have at least one activity event are included in the average.
--     SELECT coalesce(
--       round(avg(extract(epoch FROM (first_event - l.created_at)) / 3600.0), 1),
--       0
--     )
--     INTO avg_resp_hours
--     FROM leads l
--     INNER JOIN LATERAL (
--       SELECT min(event_at) AS first_event
--       FROM lead_activity la
--       WHERE la.lead_id = l.id
--     ) fa ON fa.first_event IS NOT NULL
--     WHERE l.created_at >= boundary;
--
--     -- Metric 4: Revenue from converted leads (ANLY-04)
--     -- Path: leads.client_id to clients.id to drone_jobs.client_id
--     -- job_price is stored in cents so divide by 100 to get dollars
--     SELECT coalesce(round(sum(dj.job_price) / 100.0, 2), 0)
--     INTO total_revenue
--     FROM leads l
--     JOIN clients c ON l.client_id = c.id
--     JOIN drone_jobs dj ON dj.client_id = c.id
--     WHERE l.client_id IS NOT NULL
--       AND l.created_at >= boundary;
--
--     -- Assemble and return the full result object
--     result := jsonb_build_object(
--       'time_window', time_window,
--       'conversion', jsonb_build_object(
--         'total', conv_total,
--         'converted', conv_converted,
--         'rate', conv_rate
--       ),
--       'by_source', source_breakdown,
--       'response_time', jsonb_build_object('avg_hours', avg_resp_hours),
--       'revenue', jsonb_build_object('total_revenue', total_revenue)
--     );
--
--     RETURN result;
--   END;
--   $function$;
--   -- then confirm: select md5(replace(pg_get_functiondef('public.lead_stats(text)'::regprocedure), E'\r', ''))
--   --   = 'f3bd48bf70909aa267b5b2caf4ba9a2f'
-- ============================================================================

DO $guard$
DECLARE
  v_def text;
  v_md5 text;
BEGIN
  SELECT replace(replace(pg_get_functiondef(p.oid), E'\r\n', E'\n'), E'\r', E'\n')
    INTO v_def
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'public' AND p.proname = 'lead_stats'
     AND pg_get_function_identity_arguments(p.oid) = 'time_window text';
  IF v_def IS NULL THEN
    RAISE EXCEPTION 'lead_stats guard: public.lead_stats(text) not found';
  END IF;
  v_md5 := md5(v_def);
  IF v_md5 NOT IN ('f3bd48bf70909aa267b5b2caf4ba9a2f', '735ca3ae92cf4155025b3cccc3258ea7') THEN
    RAISE EXCEPTION 'lead_stats guard: live text is not the one this migration was written against (md5 %). No change made.', v_md5;
  END IF;
END
$guard$;

CREATE OR REPLACE FUNCTION public.lead_stats(time_window text DEFAULT 'month'::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  boundary timestamptz;
  result jsonb;
  conv_total int;
  conv_converted int;
  conv_rate numeric;
  source_breakdown jsonb;
  avg_resp_hours numeric;
  total_revenue numeric;
BEGIN
  IF coalesce(auth.role(), '') <> 'service_role' AND NOT public.has_role(auth.uid(), 'admin') THEN
    RAISE EXCEPTION 'Only admins can read lead stats' USING ERRCODE = '42501';
  END IF;

  -- Compute time boundary from the window parameter
  boundary := CASE time_window
    WHEN 'week' THEN now() - interval '7 days'
    WHEN 'month' THEN now() - interval '30 days'
    WHEN 'all' THEN '1970-01-01'::timestamptz
    ELSE now() - interval '30 days'
  END;

  -- Metric 1: Conversion rate (ANLY-01)
  -- Total leads in the window
  SELECT count(*) INTO conv_total
  FROM leads WHERE created_at >= boundary;

  -- Converted means qualified and linked to a client record
  SELECT count(*) INTO conv_converted
  FROM leads WHERE qualification_status = 'qualified' AND client_id IS NOT NULL AND created_at >= boundary;

  conv_rate := CASE WHEN conv_total > 0
    THEN round((conv_converted::numeric / conv_total) * 100, 1)
    ELSE 0 END;

  -- Metric 2: Leads by source channel (ANLY-02)
  SELECT coalesce(jsonb_agg(row_to_json(t)), '[]'::jsonb)
  INTO source_breakdown
  FROM (
    SELECT source_channel AS source, count(*)::int AS count
    FROM leads
    WHERE created_at >= boundary
    GROUP BY source_channel
    ORDER BY count DESC
  ) t;

  -- Metric 3: Average response time in hours (ANLY-03)
  -- Uses the lead_activity view to find the first recorded event per lead.
  -- Only leads that have at least one activity event are included in the average.
  SELECT coalesce(
    round(avg(extract(epoch FROM (first_event - l.created_at)) / 3600.0), 1),
    0
  )
  INTO avg_resp_hours
  FROM leads l
  INNER JOIN LATERAL (
    SELECT min(event_at) AS first_event
    FROM lead_activity la
    WHERE la.lead_id = l.id
  ) fa ON fa.first_event IS NOT NULL
  WHERE l.created_at >= boundary;

  -- Metric 4: Revenue from converted leads (ANLY-04)
  -- Path: leads.client_id to clients.id to drone_jobs.client_id
  -- job_price is whole dollars (live values run 0 to 150): sum it as is, no division
  SELECT coalesce(round(sum(dj.job_price), 2), 0)
  INTO total_revenue
  FROM leads l
  JOIN clients c ON l.client_id = c.id
  JOIN drone_jobs dj ON dj.client_id = c.id
  WHERE l.client_id IS NOT NULL
    AND l.created_at >= boundary;

  -- Assemble and return the full result object
  result := jsonb_build_object(
    'time_window', time_window,
    'conversion', jsonb_build_object(
      'total', conv_total,
      'converted', conv_converted,
      'rate', conv_rate
    ),
    'by_source', source_breakdown,
    'response_time', jsonb_build_object('avg_hours', avg_resp_hours),
    'revenue', jsonb_build_object('total_revenue', total_revenue)
  );

  RETURN result;
END;
$function$;

DO $check$
DECLARE
  v_def text;
  v_acl text;
BEGIN
  SELECT replace(replace(pg_get_functiondef(p.oid), E'\r\n', E'\n'), E'\r', E'\n'), p.proacl::text
    INTO v_def, v_acl
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'public' AND p.proname = 'lead_stats'
     AND pg_get_function_identity_arguments(p.oid) = 'time_window text';
  IF md5(v_def) <> '735ca3ae92cf4155025b3cccc3258ea7' THEN
    RAISE EXCEPTION 'lead_stats check: the saved text is not the expected one';
  END IF;
  IF v_acl <> '{postgres=X/postgres,authenticated=X/postgres,service_role=X/postgres}' THEN
    RAISE EXCEPTION 'lead_stats check: grants changed (%)', v_acl;
  END IF;
END
$check$;
