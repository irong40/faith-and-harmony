-- Payments: one row per quote and type, mail/receipt markers, and the delivered trigger (square invoice fix,
-- 2026-12-29/30, round 1).
--
-- 1. Unique index payments_one_row_per_quote_and_type: create-deposit-invoice and create-balance-invoice make the
--    payments row before they call Square and let this index decide which of two simultaneous runs makes it.
-- 2. Five marker columns: invoice_mail_claimed_at / invoice_mailed_at (the balance mail is sent once),
--    receipt_claimed_at / receipt_sent_at (square-webhook sends the receipt once, even if Square resends the notice)
--    and delivery_claimed_at (it starts the delivery mail once).
-- 3. on_drone_job_delivered: the shared text of branch fix/process-drip-20261229 (test-job and no-pilot-role
--    guards, both inserts end ON CONFLICT DO NOTHING with no target so delivery never fails whether or not the
--    index exists yet), nothing removed, plus: no row for a $0 deposit or a $0 balance (payments_amount_check
--    refuses amount 0 and rolled back the delivery).
--
-- ORDER: this migration runs SECOND. Migration 20261230110000 (branch fix/process-drip-20261229) must already be
-- applied. This file stops with a clear error, before changing anything, if the live on_drone_job_delivered does
-- not already hold the drip guards (test job, owner without a role).
--
-- Checked live on 2026-12-29 (read only): payments has 0 rows, so the index and columns are safe to add.
-- Apply this BEFORE deploying any of the functions (see the go-live order in the build record).
--
-- UNDO, one transaction, runnable as is: supabase/rollbacks/20261230120000_payments_one_row_per_type.undo.sql
-- (drops the index and the five columns and puts the shared drip text back, together).

-- Refuse to run in the wrong order. Nothing above this block changes anything.
DO $guard$
DECLARE
  v_src text;
BEGIN
  SELECT prosrc INTO v_src FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'public' AND p.proname = 'on_drone_job_delivered';
  IF v_src IS NULL
     OR v_src NOT LIKE '%COALESCE(NEW.is_test, false)%'
     OR v_src NOT LIKE '%no pilot or admin role%' THEN
    RAISE EXCEPTION 'payments_one_row_per_type: apply migration 20261230110000 (process-drip, the test-job and no-role guards in on_drone_job_delivered) first; nothing was changed';
  END IF;
END
$guard$;

alter table public.payments add column if not exists invoice_mail_claimed_at timestamptz;
alter table public.payments add column if not exists invoice_mailed_at timestamptz;
alter table public.payments add column if not exists receipt_sent_at timestamptz;
alter table public.payments add column if not exists receipt_claimed_at timestamptz;
alter table public.payments add column if not exists delivery_claimed_at timestamptz;

create unique index if not exists payments_one_row_per_quote_and_type
  on public.payments (quote_id, payment_type);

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
  v_deposit NUMERIC;
  v_balance NUMERIC;
BEGIN
  -- Only fire on transition TO delivered.
  -- Changed from live (2026-12-30): (1) test-job and no-pilot-role guards below; (2) both payment inserts
  -- end ON CONFLICT DO NOTHING with no conflict target, so a row that already exists (made by
  -- create-balance-invoice) never fails the insert and never rolls back the job's move to delivered,
  -- whether or not the unique index payments_one_row_per_quote_and_type exists yet.
  -- Changed again (2026-12-30, deposit-invoice branch round 1): (3) a deposit or balance of zero or less is not
  -- inserted at all (payments_amount_check refuses it, which rolled back the job's move to delivered when the
  -- quote had a $0 deposit or a 100% deposit).
  -- Everything above (1) and (2) is the shared text of the process-drip branch's migration 20261230110000, which
  -- must be applied first; this file only adds (3).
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

    v_deposit := COALESCE(v_quote.deposit_amount, v_quote.total * 0.25);
    v_balance := v_quote.total - v_deposit;

    -- Create deposit payment record
    -- The create-deposit-invoice edge function picks this up
    -- to actually create the Square invoice
    -- NEW: no row for a zero deposit (a row of 0 is refused by payments_amount_check and would undo the delivery).
    IF v_deposit > 0 THEN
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
        v_deposit,
        COALESCE(v_customer_email, 'unknown@pending.com'),
        now()
      )
      ON CONFLICT DO NOTHING;
    END IF;

    -- Also create the balance payment (Net 15)
    -- NEW: no row when the deposit covers the whole quote.
    IF v_balance > 0 THEN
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
        v_balance,
        COALESCE(v_customer_email, 'unknown@pending.com'),
        now() + interval '15 days',
        now()
      )
      ON CONFLICT DO NOTHING;
    END IF;

    RAISE LOG '[auto-trigger] Job % delivered → deposit + balance payments created for quote %', NEW.id, NEW.quote_id;
  END IF;

  RETURN NEW;
END;
$function$;
