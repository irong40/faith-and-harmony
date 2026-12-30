-- One payments row per quote and payment type (square invoice fix, 2026-12-29/30).
--
-- Why: create-deposit-invoice and create-balance-invoice make the payments row before they call Square, and let
-- the unique index decide which of two simultaneous runs gets to make it. Without it, two accepts at once made
-- two rows and every later call failed.
--
-- Also: on_drone_job_delivered inserts a deposit and a balance row when a job is delivered. With the index, a
-- balance row that already exists (made by create-balance-invoice when the job was complete) would make that
-- insert fail and roll back the job's move to delivered. Both inserts now skip a row that is already there.
-- Nothing else in the function changes.
--
-- Checked live on 2026-12-29 (read only): payments has 0 rows, so the index can be built. Apply this BEFORE
-- deploying create-deposit-invoice, create-balance-invoice or respond-to-quote.
--
-- UNDO (restores the live function text read on 2026-12-29 and drops the index):
--   drop index if exists public.payments_one_row_per_quote_and_type;
--   CREATE OR REPLACE FUNCTION public.on_drone_job_delivered() ... the same body with the two
--   "ON CONFLICT (quote_id, payment_type) DO NOTHING" lines removed (see git history of this file).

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
BEGIN
  -- Only fire on transition TO delivered
  IF NEW.status = 'delivered' AND OLD.status != 'delivered' THEN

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
    ON CONFLICT (quote_id, payment_type) DO NOTHING;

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
    ON CONFLICT (quote_id, payment_type) DO NOTHING;

    RAISE LOG '[auto-trigger] Job % delivered → deposit + balance payments created for quote %', NEW.id, NEW.quote_id;
  END IF;

  RETURN NEW;
END;
$function$;
