-- UNDO for supabase/migrations/20261230120000_payments_one_row_per_type.sql. Run as one transaction.
-- Drops the unique index and the five marker columns and puts back the shared process-drip text of
-- on_drone_job_delivered (the text in force after migration 20261230110000, which must stay in place), all or nothing.
-- The only difference from the function this migration installed: the zero-amount skips are gone, so a $0 deposit or
-- a 100% deposit makes an empty row again and the delivery of such a job fails. Do not undo while such a quote is open.
BEGIN;
drop index if exists public.payments_one_row_per_quote_and_type;
alter table public.payments drop column if exists invoice_mail_claimed_at;
alter table public.payments drop column if exists invoice_mailed_at;
alter table public.payments drop column if exists receipt_sent_at;
alter table public.payments drop column if exists receipt_claimed_at;
alter table public.payments drop column if exists delivery_claimed_at;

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

COMMIT;
