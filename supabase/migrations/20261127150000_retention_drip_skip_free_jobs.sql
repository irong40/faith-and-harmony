-- ============================================================================
-- Retention drip: do not enroll free jobs (Adam 2026-11-27)
-- ============================================================================
-- Root cause: enroll_post_delivery_drip() queued the day-7 feedback and day-30
-- rebook emails for every delivered client job, free assessments included
-- (DJ-2026-0008 had both rows cancelled by hand).
-- Change: one new guard, "IF NEW.job_price = 0 THEN RETURN NEW", placed right
-- after the is_test guard. The rest of the function is the live body read from
-- pg_proc on 2026-11-27 (identical in logic to 20260728152300).
-- Add-only: CREATE OR REPLACE of one function. No table, column, trigger or
-- existing row is touched; already-queued scheduled_emails rows stay as they are.
-- The trigger keeps its current enabled/disabled state (not re-created here).
-- Undo: re-run the function definition from 20260728152300_post_delivery_retention_drip.sql.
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
  -- Single-shot guard (redundant with the trigger WHEN clause; kept per house
  -- style so the function is safe even if re-attached without the clause).
  IF NOT (NEW.delivery_status IS DISTINCT FROM OLD.delivery_status
          AND NEW.delivery_status IN ('sent', 'delivery_confirmed')) THEN
    RETURN NEW;
  END IF;

  -- Exclusion: portfolio/practice flights (no customer, no billing).
  -- delivery_status = 'portfolio_complete' never enters the IN list above,
  -- so speculative/portfolio terminal states are structurally excluded too.
  IF COALESCE(NEW.is_test, false) THEN
    RAISE LOG '[retention-drip] job % is_test — not enrolling', NEW.id;
    RETURN NEW;
  END IF;

  -- Free jobs get no client follow-up emails (Adam, 2026-11-27: "No feedback
  -- emails for free assessments"). A free job is one with job_price = 0.
  -- NULL means "not priced yet", which is NOT free, so those still enroll.
  IF NEW.job_price = 0 THEN
    RAISE LOG '[retention-drip] job % is free (job_price = 0) — not enrolling', NEW.id;
    RETURN NEW;
  END IF;

  -- Idempotency: at most one enrollment per job, ever. Covers the legitimate
  -- second transition sent -> delivery_confirmed (portal confirm-receipt) and
  -- any re-delivery cycle.
  IF EXISTS (
    SELECT 1 FROM scheduled_emails
    WHERE sequence_type = 'post_delivery'
      AND context->>'job_id' = NEW.id::text
  ) THEN
    RAISE LOG '[retention-drip] job % already enrolled — skipping', NEW.id;
    RETURN NEW;
  END IF;

  -- Resolve the client email. drone-delivery-email stamps delivery_email_to
  -- in the same UPDATE that sets delivery_status='sent', so it is visible to
  -- this AFTER trigger. Fallback: clients.email via client_id (clients is the
  -- only party table; drone_jobs.customer_id is deprecated).
  SELECT c.name, c.company, c.email
    INTO v_client
    FROM clients c
   WHERE c.id = NEW.client_id;

  v_email := NULLIF(BTRIM(COALESCE(NEW.delivery_email_to, v_client.email, '')), '');

  -- Exclusion: no client email -> no enrollment.
  IF v_email IS NULL THEN
    RAISE LOG '[retention-drip] job % delivered with no client email — not enrolling', NEW.id;
    RETURN NEW;
  END IF;

  v_name := COALESCE(v_client.name, v_client.company);

  -- Template merge fields (approved copy v1 renders these in process-drip).
  SELECT pt.preset_name INTO v_preset
    FROM processing_templates pt
   WHERE pt.id = NEW.processing_template_id;

  v_site     := NULLIF(BTRIM(COALESCE(NEW.property_address, NEW.site_address, '')), '');
  v_date_iso := to_char((timezone('America/New_York',
                          COALESCE(NEW.delivery_sent_at, now())))::date, 'YYYY-MM-DD');

  -- Schedule convention copied from enqueue-drip (buildScheduleRows):
  -- target calendar day in UTC at 13:00 UTC (9 AM EDT / 8 AM EST).
  -- post_delivery offsets there are [0,6,13,29]; we enroll only steps 2 and 4:
  --   step 2 = "day 7"  = +6 days  (feedback check-in)
  --   step 4 = "day 30" = +29 days (rebook)
  v_base := (date_trunc('day', now() AT TIME ZONE 'utc') + INTERVAL '13 hours') AT TIME ZONE 'utc';

  INSERT INTO scheduled_emails
    (lead_id, recipient_email, recipient_name, sequence_type, sequence_step,
     scheduled_for, status, context)
  SELECT
    NULL,                                  -- client jobs are not drone_leads rows;
                                           -- NULL lead_id makes process-drip skip
                                           -- its outreach-only lead checks (by design)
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
         (2, INTERVAL '6 days'),   -- day-7 feedback  -> templates.ts key post_delivery_2
         (4, INTERVAL '29 days')   -- day-30 rebook   -> templates.ts key post_delivery_4
       ) AS s(step, offset_days)
  ON CONFLICT ((context->>'job_id'), sequence_step)
    WHERE sequence_type = 'post_delivery'
    DO NOTHING;

  RAISE LOG '[retention-drip] job % (% -> %) enrolled: steps 2 & 4 for %',
    NEW.id, OLD.delivery_status, NEW.delivery_status, v_email;

  RETURN NEW;

EXCEPTION
  WHEN OTHERS THEN
    -- CRITICAL: AFTER UPDATE, shares the caller's transaction. A drip failure
    -- must never un-deliver a mission (same contract as on_drone_job_delivered).
    RAISE LOG '[retention-drip] enrollment FAILED for job %: % (SQLSTATE %)',
      NEW.id, SQLERRM, SQLSTATE;
    RETURN NEW;
END;
$$;
