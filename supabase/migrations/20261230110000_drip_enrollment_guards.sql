-- ============================================================================
-- process-drip second layer: the database refuses a bad recipient and a job that is
-- not a company job (RISK: stranger-queued follow-up mail and payment rows)
-- ============================================================================
-- Why: enroll_post_delivery_drip() copies the recipient from drone_jobs.delivery_email_to
-- (or the client row) into scheduled_emails with no check, and on_drone_job_delivered()
-- creates a deposit and a balance payment for any delivered job that names a quote,
-- test job or not. A stranger who could create or edit a job could therefore queue mail
-- to any address, and queue payment rows for any quote. The migration that stops a
-- stranger creating the job (signed_in_is_not_admin, waiting for approval) is the first
-- layer; this file is the second. The function process-drip is the third (it checks the
-- caller, the address and escapes the text), and does not depend on this file.
--
-- What changes (two CREATE OR REPLACE FUNCTION, nothing else):
--   enroll_post_delivery_drip():  (1) a job whose pilot_id has neither the pilot nor the
--     admin role does not enrol; (2) a recipient that is not exactly one address does not
--     enrol (log line carries the job id, not the address). Everything else is the live body.
--   on_drone_job_delivered():  a test job, or a job whose pilot_id has neither role, creates
--     no payment rows; and both payment inserts end ON CONFLICT DO NOTHING (no conflict target).
--     Everything else is the live body. The SAME function text is used by
--     20261230120000_payments_one_row_per_type.sql on fix/deposit-invoice-20261229 (one body, so
--     whichever migration runs second leaves the same function, not an older one). The text is
--     saved as evidence/2026-12-29-process-drip-fix/on_drone_job_delivered-combined.sql.
--   A job with no pilot_id is left alone in both (an admin may deliver it).
-- Checked against live 2026-12-29 (read only): all 7 jobs with delivery_status sent or
-- delivery_confirmed belong to a pilot-role account and none is a test, so no real
-- follow-up is lost; 0 jobs have a quote_id, so no real payment flow is touched. The one
-- behaviour change to know: a delivered TEST job with a quote no longer creates payments.
-- The triggers keep their current state (not re-created, not enabled or disabled here).
-- No table, column, row or trigger is touched; rows already queued are untouched.
--
-- NOT APPLIED. Add-only except that it replaces two function bodies.
--
-- UNDO (taken from the live definitions read 2026-12-29; the whitespace-stripped body of
-- each matches the live pg_proc.prosrc by md5). Run both blocks:
--
-- CREATE OR REPLACE FUNCTION public.enroll_post_delivery_drip()
-- RETURNS trigger
-- LANGUAGE plpgsql
-- SECURITY DEFINER
-- SET search_path TO 'public'
-- AS $$
-- DECLARE
--   v_client   RECORD;
--   v_email    TEXT;
--   v_name     TEXT;
--   v_preset   TEXT;
--   v_date_iso TEXT;
--   v_site     TEXT;
--   v_base     TIMESTAMPTZ;
-- BEGIN
--   IF NOT (NEW.delivery_status IS DISTINCT FROM OLD.delivery_status
--           AND NEW.delivery_status IN ('sent', 'delivery_confirmed')) THEN
--     RETURN NEW;
--   END IF;
--   IF COALESCE(NEW.is_test, false) THEN
--     RAISE LOG '[retention-drip] job % is_test — not enrolling', NEW.id;
--     RETURN NEW;
--   END IF;
--   IF NEW.job_price = 0 THEN
--     RAISE LOG '[retention-drip] job % is free (job_price = 0) — not enrolling', NEW.id;
--     RETURN NEW;
--   END IF;
--   IF EXISTS (
--     SELECT 1 FROM scheduled_emails
--     WHERE sequence_type = 'post_delivery'
--       AND context->>'job_id' = NEW.id::text
--   ) THEN
--     RAISE LOG '[retention-drip] job % already enrolled — skipping', NEW.id;
--     RETURN NEW;
--   END IF;
--   SELECT c.name, c.company, c.email
--     INTO v_client
--     FROM clients c
--    WHERE c.id = NEW.client_id;
--   v_email := NULLIF(BTRIM(COALESCE(NEW.delivery_email_to, v_client.email, '')), '');
--   IF v_email IS NULL THEN
--     RAISE LOG '[retention-drip] job % delivered with no client email — not enrolling', NEW.id;
--     RETURN NEW;
--   END IF;
--   v_name := COALESCE(v_client.name, v_client.company);
--   SELECT pt.preset_name INTO v_preset
--     FROM processing_templates pt
--    WHERE pt.id = NEW.processing_template_id;
--   v_site     := NULLIF(BTRIM(COALESCE(NEW.property_address, NEW.site_address, '')), '');
--   v_date_iso := to_char((timezone('America/New_York',
--                           COALESCE(NEW.delivery_sent_at, now())))::date, 'YYYY-MM-DD');
--   v_base := (date_trunc('day', now() AT TIME ZONE 'utc') + INTERVAL '13 hours') AT TIME ZONE 'utc';
--   INSERT INTO scheduled_emails
--     (lead_id, recipient_email, recipient_name, sequence_type, sequence_step,
--      scheduled_for, status, context)
--   SELECT
--     NULL,
--     v_email,
--     v_name,
--     'post_delivery'::drip_sequence_type,
--     s.step,
--     v_base + s.offset_days,
--     'pending'::scheduled_email_status,
--     jsonb_build_object(
--       'job_id',           NEW.id::text,
--       'job_number',       NEW.job_number,
--       'property_address', v_site,
--       'client_id',        NEW.client_id::text,
--       'job_preset',       v_preset,
--       'delivery_date',    v_date_iso,
--       'enrolled_by',      'trg_post_delivery_drip_enroll',
--       'copy_version',     'v1_approved_2026-07-28'
--     )
--   FROM (VALUES
--          (2, INTERVAL '6 days'),
--          (4, INTERVAL '29 days')
--        ) AS s(step, offset_days)
--   ON CONFLICT ((context->>'job_id'), sequence_step)
--     WHERE sequence_type = 'post_delivery'
--     DO NOTHING;
--   RAISE LOG '[retention-drip] job % (% -> %) enrolled: steps 2 & 4 for %',
--     NEW.id, OLD.delivery_status, NEW.delivery_status, v_email;
--   RETURN NEW;
-- EXCEPTION
--   WHEN OTHERS THEN
--     RAISE LOG '[retention-drip] enrollment FAILED for job %: % (SQLSTATE %)',
--       NEW.id, SQLERRM, SQLSTATE;
--     RETURN NEW;
-- END;
-- $$;
--
-- CREATE OR REPLACE FUNCTION public.on_drone_job_delivered()
--  RETURNS trigger
--  LANGUAGE plpgsql
--  SECURITY DEFINER
--  SET search_path TO 'public'
-- AS $function$
-- DECLARE
--   v_quote RECORD;
--   v_customer_email TEXT;
--   v_existing UUID;
-- BEGIN
--   -- Only fire on transition TO delivered
--   IF NEW.status = 'delivered' AND OLD.status != 'delivered' THEN
--
--     -- Skip if no quote linked (manual job without quote flow)
--     IF NEW.quote_id IS NULL THEN
--       RAISE LOG '[auto-trigger] Job % delivered but no quote_id — skipping auto-invoice', NEW.id;
--       RETURN NEW;
--     END IF;
--
--     -- Skip if payment already exists for this quote
--     SELECT id INTO v_existing
--     FROM payments
--     WHERE quote_id = NEW.quote_id
--       AND payment_type = 'deposit';
--
--     IF v_existing IS NOT NULL THEN
--       RAISE LOG '[auto-trigger] Job % already has deposit payment %, skipping', NEW.id, v_existing;
--       RETURN NEW;
--     END IF;
--
--     -- Get quote details
--     SELECT q.id, q.total, q.deposit_amount, q.request_id
--     INTO v_quote
--     FROM quotes q
--     WHERE q.id = NEW.quote_id;
--
--     IF v_quote IS NULL THEN
--       RAISE WARNING '[auto-trigger] Job % quote % not found', NEW.id, NEW.quote_id;
--       RETURN NEW;
--     END IF;
--
--     -- Get customer email from quote_request
--     SELECT qr.email INTO v_customer_email
--     FROM quote_requests qr
--     WHERE qr.id = v_quote.request_id;
--
--     -- Create deposit payment record
--     -- The create-deposit-invoice edge function picks this up
--     -- to actually create the Square invoice
--     INSERT INTO payments (
--       quote_id,
--       payment_type,
--       status,
--       amount,
--       customer_email,
--       delivery_date
--     ) VALUES (
--       NEW.quote_id,
--       'deposit',
--       'pending',
--       COALESCE(v_quote.deposit_amount, v_quote.total * 0.25),
--       COALESCE(v_customer_email, 'unknown@pending.com'),
--       now()
--     );
--
--     -- Also create the balance payment (Net 15)
--     INSERT INTO payments (
--       quote_id,
--       payment_type,
--       status,
--       amount,
--       customer_email,
--       due_date,
--       delivery_date
--     ) VALUES (
--       NEW.quote_id,
--       'balance',
--       'pending',
--       v_quote.total - COALESCE(v_quote.deposit_amount, v_quote.total * 0.25),
--       COALESCE(v_customer_email, 'unknown@pending.com'),
--       now() + interval '15 days',
--       now()
--     );
--
--     RAISE LOG '[auto-trigger] Job % delivered → deposit + balance payments created for quote %', NEW.id, NEW.quote_id;
--   END IF;
--
--   RETURN NEW;
-- END;
-- $function$;
-- ============================================================================

CREATE OR REPLACE FUNCTION public.enroll_post_delivery_drip()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  v_client   RECORD;
  v_email    TEXT;
  v_name     TEXT;
  v_preset   TEXT;
  v_date_iso TEXT;
  v_site     TEXT;
  v_base     TIMESTAMPTZ;
BEGIN
  IF NOT (NEW.delivery_status IS DISTINCT FROM OLD.delivery_status
          AND NEW.delivery_status IN ('sent', 'delivery_confirmed')) THEN
    RETURN NEW;
  END IF;

  IF COALESCE(NEW.is_test, false) THEN
    RAISE LOG '[retention-drip] job % is_test — not enrolling', NEW.id;
    RETURN NEW;
  END IF;

  IF NEW.job_price = 0 THEN
    RAISE LOG '[retention-drip] job % is free (job_price = 0) — not enrolling', NEW.id;
    RETURN NEW;
  END IF;

  -- NEW: a job whose pilot holds neither the pilot nor the admin role is not a
  -- company job (an account made through public sign-up could own one). A job with
  -- no pilot is left alone: an admin may deliver it.
  IF NEW.pilot_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.user_roles r
     WHERE r.user_id = NEW.pilot_id
       AND r.role IN ('pilot'::public.app_role, 'admin'::public.app_role)
  ) THEN
    RAISE LOG '[retention-drip] job % belongs to an account with no pilot or admin role — not enrolling', NEW.id;
    RETURN NEW;
  END IF;

  IF EXISTS (
    SELECT 1 FROM scheduled_emails
    WHERE sequence_type = 'post_delivery'
      AND context->>'job_id' = NEW.id::text
  ) THEN
    RAISE LOG '[retention-drip] job % already enrolled — skipping', NEW.id;
    RETURN NEW;
  END IF;

  SELECT c.name, c.company, c.email
    INTO v_client
    FROM clients c
   WHERE c.id = NEW.client_id;

  v_email := NULLIF(BTRIM(COALESCE(NEW.delivery_email_to, v_client.email, '')), '');

  IF v_email IS NULL THEN
    RAISE LOG '[retention-drip] job % delivered with no client email — not enrolling', NEW.id;
    RETURN NEW;
  END IF;

  -- NEW: exactly one address. No whitespace or control character, no comma,
  -- semicolon, colon, angle bracket, parenthesis, bracket, quote or backslash,
  -- exactly one @, a dot in the domain, at most 254 characters. The address is
  -- not written to the log (it is the thing that may be hostile).
  IF length(v_email) > 254
     OR v_email !~ '^[^[:space:][:cntrl:]@,;:<>()\[\]"\\]+@[^[:space:][:cntrl:]@,;:<>()\[\]"\\]+\.[^[:space:][:cntrl:]@,;:<>()\[\]"\\]+$'
  THEN
    RAISE LOG '[retention-drip] job % recipient is not exactly one valid address — not enrolling', NEW.id;
    RETURN NEW;
  END IF;

  v_name := COALESCE(v_client.name, v_client.company);

  SELECT pt.preset_name INTO v_preset
    FROM processing_templates pt
   WHERE pt.id = NEW.processing_template_id;

  v_site     := NULLIF(BTRIM(COALESCE(NEW.property_address, NEW.site_address, '')), '');
  v_date_iso := to_char((timezone('America/New_York',
                          COALESCE(NEW.delivery_sent_at, now())))::date, 'YYYY-MM-DD');

  v_base := (date_trunc('day', now() AT TIME ZONE 'utc') + INTERVAL '13 hours') AT TIME ZONE 'utc';

  INSERT INTO scheduled_emails
    (lead_id, recipient_email, recipient_name, sequence_type, sequence_step,
     scheduled_for, status, context)
  SELECT
    NULL,
    v_email,
    v_name,
    'post_delivery'::drip_sequence_type,
    s.step,
    v_base + s.offset_days,
    'pending'::scheduled_email_status,
    jsonb_build_object(
      'job_id',           NEW.id::text,
      'job_number',       NEW.job_number,
      'property_address', v_site,
      'client_id',        NEW.client_id::text,
      'job_preset',       v_preset,
      'delivery_date',    v_date_iso,
      'enrolled_by',      'trg_post_delivery_drip_enroll',
      'copy_version',     'v1_approved_2026-07-28'
    )
  FROM (VALUES
         (2, INTERVAL '6 days'),
         (4, INTERVAL '29 days')
       ) AS s(step, offset_days)
  ON CONFLICT ((context->>'job_id'), sequence_step)
    WHERE sequence_type = 'post_delivery'
    DO NOTHING;

  RAISE LOG '[retention-drip] job % (% -> %) enrolled: steps 2 & 4 for %',
    NEW.id, OLD.delivery_status, NEW.delivery_status, v_email;

  RETURN NEW;

EXCEPTION
  WHEN OTHERS THEN
    RAISE LOG '[retention-drip] enrollment FAILED for job %: % (SQLSTATE %)',
      NEW.id, SQLERRM, SQLSTATE;
    RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.on_drone_job_delivered()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_quote RECORD;
  v_customer_email TEXT;
  v_existing UUID;
BEGIN
  -- Only fire on transition TO delivered.
  -- Changed from live (2026-12-30): (1) test-job and no-pilot-role guards below; (2) both payment inserts
  -- end ON CONFLICT DO NOTHING with no conflict target, so a row that already exists (made by
  -- create-balance-invoice) never fails the insert and never rolls back the job's move to delivered,
  -- whether or not the unique index payments_one_row_per_quote_and_type exists yet.
  -- This exact function text is shared with the deposit-invoice branch's migration.
  IF NEW.status = 'delivered' AND OLD.status != 'delivered' THEN

    -- NEW: no payment rows for a test job, or for a job owned by an account that
    -- holds neither the pilot nor the admin role. Both could be set up by anyone
    -- who signs up. A job with no pilot is left alone (an admin may deliver it).
    IF COALESCE(NEW.is_test, false) THEN
      RAISE LOG '[auto-trigger] Job % is a test job — no payments created', NEW.id;
      RETURN NEW;
    END IF;

    IF NEW.pilot_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM public.user_roles r
       WHERE r.user_id = NEW.pilot_id
         AND r.role IN ('pilot'::public.app_role, 'admin'::public.app_role)
    ) THEN
      RAISE LOG '[auto-trigger] Job % belongs to an account with no pilot or admin role — no payments created', NEW.id;
      RETURN NEW;
    END IF;

    -- Skip if no quote linked (manual job without quote flow)
    IF NEW.quote_id IS NULL THEN
      RAISE LOG '[auto-trigger] Job % delivered but no quote_id — skipping auto-invoice', NEW.id;
      RETURN NEW;
    END IF;

    -- Skip if payment already exists for this quote
    SELECT id INTO v_existing
    FROM payments
    WHERE quote_id = NEW.quote_id
      AND payment_type = 'deposit';

    IF v_existing IS NOT NULL THEN
      RAISE LOG '[auto-trigger] Job % already has deposit payment %, skipping', NEW.id, v_existing;
      RETURN NEW;
    END IF;

    -- Get quote details
    SELECT q.id, q.total, q.deposit_amount, q.request_id
    INTO v_quote
    FROM quotes q
    WHERE q.id = NEW.quote_id;

    IF v_quote IS NULL THEN
      RAISE WARNING '[auto-trigger] Job % quote % not found', NEW.id, NEW.quote_id;
      RETURN NEW;
    END IF;

    -- Get customer email from quote_request
    SELECT qr.email INTO v_customer_email
    FROM quote_requests qr
    WHERE qr.id = v_quote.request_id;

    -- Create deposit payment record
    -- The create-deposit-invoice edge function picks this up
    -- to actually create the Square invoice
    INSERT INTO payments (
      quote_id,
      payment_type,
      status,
      amount,
      customer_email,
      delivery_date
    ) VALUES (
      NEW.quote_id,
      'deposit',
      'pending',
      COALESCE(v_quote.deposit_amount, v_quote.total * 0.25),
      COALESCE(v_customer_email, 'unknown@pending.com'),
      now()
    )
    ON CONFLICT DO NOTHING;

    -- Also create the balance payment (Net 15)
    INSERT INTO payments (
      quote_id,
      payment_type,
      status,
      amount,
      customer_email,
      due_date,
      delivery_date
    ) VALUES (
      NEW.quote_id,
      'balance',
      'pending',
      v_quote.total - COALESCE(v_quote.deposit_amount, v_quote.total * 0.25),
      COALESCE(v_customer_email, 'unknown@pending.com'),
      now() + interval '15 days',
      now()
    )
    ON CONFLICT DO NOTHING;

    RAISE LOG '[auto-trigger] Job % delivered → deposit + balance payments created for quote %', NEW.id, NEW.quote_id;
  END IF;

  RETURN NEW;
END;
$function$;
