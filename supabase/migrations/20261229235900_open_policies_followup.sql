-- Follow-up to signed_in_is_not_admin (qcheck r0 M3, M4, M5). NOT APPLIED. Policies only: no table, column or row changes.
-- Independent of 20261229230000_signed_in_is_not_admin.sql: it touches other policies, plus one on activity_events (it
-- replaces the INSERT policy; that migration leaves the INSERT policy alone), and every statement is DROP ... IF EXISTS
-- then CREATE, so it can be applied before or after that one, or twice. Tested both orders.
-- Record: agent-office/reports/2026-12-29-open-policies-followup.md
--
-- UNDO (policies as they are live on 2026-12-29, read from pg_policies). Run inside BEGIN/COMMIT:
--   DROP POLICY IF EXISTS flight_logs_pilot_insert ON public.flight_logs;
--   DROP POLICY IF EXISTS "Pilots can insert own flight logs" ON public.flight_logs;
--   CREATE POLICY "Pilots can insert own flight logs" ON public.flight_logs FOR INSERT TO public WITH CHECK ((auth.uid() = pilot_id));
--   DROP POLICY IF EXISTS aircraft_pilot_read ON public.aircraft;
--   DROP POLICY IF EXISTS "Pilots can view active aircraft" ON public.aircraft;
--   CREATE POLICY "Pilots can view active aircraft" ON public.aircraft FOR SELECT TO public USING ((status = 'active'::text));
--   DROP POLICY IF EXISTS accessories_pilot_read ON public.accessories;
--   DROP POLICY IF EXISTS "Pilots can view active accessories" ON public.accessories;
--   CREATE POLICY "Pilots can view active accessories" ON public.accessories FOR SELECT TO public USING ((status = 'active'::text));
--   DROP POLICY IF EXISTS batteries_pilot_read ON public.batteries;
--   DROP POLICY IF EXISTS "Pilots can view active batteries" ON public.batteries;
--   CREATE POLICY "Pilots can view active batteries" ON public.batteries FOR SELECT TO public USING ((status = 'active'::text));
--   DROP POLICY IF EXISTS controllers_pilot_read ON public.controllers;
--   DROP POLICY IF EXISTS "Pilots can view active controllers" ON public.controllers;
--   CREATE POLICY "Pilots can view active controllers" ON public.controllers FOR SELECT TO public USING ((status = 'active'::text));
--   DROP POLICY IF EXISTS "Anyone can create conversations" ON public.conversations;
--   CREATE POLICY "Anyone can create conversations" ON public.conversations FOR INSERT TO public WITH CHECK (true);
--   DROP POLICY IF EXISTS "Anyone can insert messages" ON public.messages;
--   CREATE POLICY "Anyone can insert messages" ON public.messages FOR INSERT TO public WITH CHECK (true);
--   DROP POLICY IF EXISTS "Anyone can create documents" ON public.generated_documents;
--   CREATE POLICY "Anyone can create documents" ON public.generated_documents FOR INSERT TO public WITH CHECK (true);
--   DROP POLICY IF EXISTS service_requests_admin_insert ON public.service_requests;
--   DROP POLICY IF EXISTS "Anyone can create service requests" ON public.service_requests;
--   CREATE POLICY "Anyone can create service requests" ON public.service_requests FOR INSERT TO public WITH CHECK (true);
--   DROP POLICY IF EXISTS product_waitlist_public_join ON public.product_waitlist;
--   DROP POLICY IF EXISTS "Anyone can join waitlist" ON public.product_waitlist;
--   CREATE POLICY "Anyone can join waitlist" ON public.product_waitlist FOR INSERT TO public WITH CHECK (true);
--   DROP POLICY IF EXISTS activity_events_signed_in_insert ON public.activity_events;
--   DROP POLICY IF EXISTS "Authenticated can insert activity events" ON public.activity_events;
--   CREATE POLICY "Authenticated can insert activity events" ON public.activity_events FOR INSERT TO authenticated WITH CHECK (true);

BEGIN;
SET LOCAL lock_timeout = '5s';

-- M3: a flight log may be added only by a pilot (or admin), under their own id, for a mission that is theirs.
-- The log trigger marks the mission complete and adds flight hours to the aircraft, so this is the gate.
DROP POLICY IF EXISTS "Pilots can insert own flight logs" ON public.flight_logs;
DROP POLICY IF EXISTS flight_logs_pilot_insert ON public.flight_logs;
CREATE POLICY flight_logs_pilot_insert ON public.flight_logs FOR INSERT TO authenticated
  WITH CHECK (pilot_id = auth.uid() AND (public.has_role(auth.uid(), 'pilot'::public.app_role) OR public.has_role(auth.uid(), 'admin'::public.app_role))
    AND EXISTS (SELECT 1 FROM public.drone_jobs j WHERE j.id = flight_logs.mission_id AND (j.pilot_id = auth.uid() OR public.has_role(auth.uid(), 'admin'::public.app_role))));

-- M4: fleet details (serial numbers, registrations, insurance dates) for signed-in pilots and admins only, not signed-out visitors.
DROP POLICY IF EXISTS "Pilots can view active aircraft" ON public.aircraft;
DROP POLICY IF EXISTS aircraft_pilot_read ON public.aircraft;
CREATE POLICY aircraft_pilot_read ON public.aircraft FOR SELECT TO authenticated
  USING (status = 'active' AND (public.has_role(auth.uid(), 'pilot'::public.app_role) OR public.has_role(auth.uid(), 'admin'::public.app_role)));
DROP POLICY IF EXISTS "Pilots can view active accessories" ON public.accessories;
DROP POLICY IF EXISTS accessories_pilot_read ON public.accessories;
CREATE POLICY accessories_pilot_read ON public.accessories FOR SELECT TO authenticated
  USING (status = 'active' AND (public.has_role(auth.uid(), 'pilot'::public.app_role) OR public.has_role(auth.uid(), 'admin'::public.app_role)));
DROP POLICY IF EXISTS "Pilots can view active batteries" ON public.batteries;
DROP POLICY IF EXISTS batteries_pilot_read ON public.batteries;
CREATE POLICY batteries_pilot_read ON public.batteries FOR SELECT TO authenticated
  USING (status = 'active' AND (public.has_role(auth.uid(), 'pilot'::public.app_role) OR public.has_role(auth.uid(), 'admin'::public.app_role)));
DROP POLICY IF EXISTS "Pilots can view active controllers" ON public.controllers;
DROP POLICY IF EXISTS controllers_pilot_read ON public.controllers;
CREATE POLICY controllers_pilot_read ON public.controllers FOR SELECT TO authenticated
  USING (status = 'active' AND (public.has_role(auth.uid(), 'pilot'::public.app_role) OR public.has_role(auth.uid(), 'admin'::public.app_role)));

-- M5: open inserts.
DROP POLICY IF EXISTS "Anyone can create conversations" ON public.conversations;
DROP POLICY IF EXISTS "Anyone can insert messages" ON public.messages;
DROP POLICY IF EXISTS "Anyone can create documents" ON public.generated_documents;
-- service_requests: the admin form is the only caller found; admins keep creating requests.
DROP POLICY IF EXISTS "Anyone can create service requests" ON public.service_requests;
DROP POLICY IF EXISTS service_requests_admin_insert ON public.service_requests;
CREATE POLICY service_requests_admin_insert ON public.service_requests FOR INSERT TO authenticated WITH CHECK (public.has_role(auth.uid(), 'admin'::public.app_role));
-- product_waitlist: a public sign-up form may exist, so joining stays open but only for a plausible, unnotified entry.
DROP POLICY IF EXISTS "Anyone can join waitlist" ON public.product_waitlist;
DROP POLICY IF EXISTS product_waitlist_public_join ON public.product_waitlist;
CREATE POLICY product_waitlist_public_join ON public.product_waitlist FOR INSERT TO anon, authenticated
  WITH CHECK (notified_at IS NULL AND length(email) BETWEEN 5 AND 254 AND email ~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$'
    AND length(product_id) <= 100 AND length(product_name) <= 200);
-- activity_events: still any signed-in account, but short rows only, and an actor id can only be the caller.
DROP POLICY IF EXISTS "Authenticated can insert activity events" ON public.activity_events;
DROP POLICY IF EXISTS activity_events_signed_in_insert ON public.activity_events;
CREATE POLICY activity_events_signed_in_insert ON public.activity_events FOR INSERT TO authenticated
  WITH CHECK (length(event_type) <= 100 AND length(entity_type) <= 100 AND length(summary) <= 500
    AND (metadata IS NULL OR pg_column_size(metadata) <= 8192)
    AND (actor_id IS NULL OR actor_id = auth.uid()));

COMMIT;
