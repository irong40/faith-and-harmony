-- RISK-2026-12-29-004 finding 1: "signed in" is not "admin".
-- Public sign-up is on, so any signed-in account was able to read the quote requests (names, emails, phones),
-- change or delete every quote, and rewrite the content pipeline tables. This replaces those policies with an
-- admin check (public.has_role(auth.uid(), 'admin')). The service role bypasses RLS and is not affected.
-- Who still gets in, by design:
--   * pilots: their own missions, own processing jobs, drone_assets by delivery token (existing policies),
--     aircraft_capabilities (read), and creating their own test missions (portfolio flights);
--   * every signed-in user: one INSERT into activity_events (404 page, error boundary, audit helper).
--
-- NOT APPLIED. Apply on its own (not db push), after reading docs in the record
-- (agent-office/reports/2026-12-29-signed-in-is-not-admin.md). Every policy dropped here is recreated by the
-- undo block below, exactly as it was live on 2026-12-29 (pg_policies).
--
-- UNDO (run as one script):
--   DROP POLICY IF EXISTS "audio_assets_admin_all" ON public.audio_assets;
--   CREATE POLICY "Authenticated users have full access to audio_assets" ON public.audio_assets FOR ALL TO authenticated USING (true) WITH CHECK (true);
--   DROP POLICY IF EXISTS "compliance_documents_admin_all" ON public.compliance_documents;
--   CREATE POLICY "compliance_documents_authenticated" ON public.compliance_documents FOR ALL TO authenticated USING (true) WITH CHECK (true);
--   DROP POLICY IF EXISTS "construction_sites_admin_all" ON public.construction_sites;
--   CREATE POLICY "construction_sites_authenticated" ON public.construction_sites FOR ALL TO authenticated USING (true) WITH CHECK (true);
--   DROP POLICY IF EXISTS "content_pieces_admin_all" ON public.content_pieces;
--   CREATE POLICY "Authenticated users have full access to content_pieces" ON public.content_pieces FOR ALL TO authenticated USING (true) WITH CHECK (true);
--   DROP POLICY IF EXISTS "cost_tracking_admin_all" ON public.cost_tracking;
--   CREATE POLICY "Authenticated users have full access to cost_tracking" ON public.cost_tracking FOR ALL TO authenticated USING (true) WITH CHECK (true);
--   DROP POLICY IF EXISTS "errors_admin_all" ON public.errors;
--   CREATE POLICY "errors_authenticated_all" ON public.errors FOR ALL TO authenticated USING (true) WITH CHECK (true);
--   DROP POLICY IF EXISTS "performance_metrics_admin_all" ON public.performance_metrics;
--   CREATE POLICY "Authenticated users have full access to performance_metrics" ON public.performance_metrics FOR ALL TO authenticated USING (true) WITH CHECK (true);
--   DROP POLICY IF EXISTS "personas_admin_all" ON public.personas;
--   CREATE POLICY "Authenticated users have full access to personas" ON public.personas FOR ALL TO authenticated USING (true) WITH CHECK (true);
--   DROP POLICY IF EXISTS "published_log_admin_all" ON public.published_log;
--   CREATE POLICY "Authenticated users have full access to published_log" ON public.published_log FOR ALL TO authenticated USING (true) WITH CHECK (true);
--   DROP POLICY IF EXISTS "reference_packs_admin_all" ON public.reference_packs;
--   CREATE POLICY "reference_packs_authenticated_all" ON public.reference_packs FOR ALL TO authenticated USING (true) WITH CHECK (true);
--   DROP POLICY IF EXISTS "site_visits_admin_all" ON public.site_visits;
--   CREATE POLICY "site_visits_authenticated" ON public.site_visits FOR ALL TO authenticated USING (true) WITH CHECK (true);
--   DROP POLICY IF EXISTS "topics_admin_all" ON public.topics;
--   CREATE POLICY "Authenticated users have full access to topics" ON public.topics FOR ALL TO authenticated USING (true) WITH CHECK (true);
--   DROP POLICY IF EXISTS "visual_assets_admin_all" ON public.visual_assets;
--   CREATE POLICY "Authenticated users have full access to visual_assets" ON public.visual_assets FOR ALL TO authenticated USING (true) WITH CHECK (true);
--   DROP POLICY IF EXISTS "voices_admin_all" ON public.voices;
--   CREATE POLICY "Authenticated users have full access to voices" ON public.voices FOR ALL TO authenticated USING (true) WITH CHECK (true);
--   CREATE POLICY "Anon may read performance_metrics" ON public.performance_metrics FOR SELECT TO anon USING (true);
--   DROP POLICY IF EXISTS "activity_events_admin_read" ON public.activity_events;
--   CREATE POLICY "Authenticated can read activity events" ON public.activity_events FOR SELECT TO authenticated USING (true);
--   DROP POLICY IF EXISTS "n8n_heartbeat_admin_read" ON public.n8n_heartbeat;
--   CREATE POLICY "Authenticated can read heartbeat" ON public.n8n_heartbeat FOR SELECT TO authenticated USING (true);
--   DROP POLICY IF EXISTS "pipeline_dlq_admin_read" ON public.pipeline_dlq;
--   CREATE POLICY "authenticated can read pipeline_dlq" ON public.pipeline_dlq FOR SELECT TO authenticated USING (true);
--   DROP POLICY IF EXISTS "pipeline_errors_admin_read" ON public.pipeline_errors;
--   CREATE POLICY "authenticated can read pipeline_errors" ON public.pipeline_errors FOR SELECT TO authenticated USING (true);
--   DROP POLICY IF EXISTS "processing_jobs_admin_read" ON public.processing_jobs;
--   CREATE POLICY "Authenticated users can read processing_jobs" ON public.processing_jobs FOR SELECT TO authenticated USING (true);
--   DROP POLICY IF EXISTS "vegetation_analysis_summary_admin_read" ON public.vegetation_analysis_summary;
--   CREATE POLICY "Authenticated users can read vegetation_analysis_summary" ON public.vegetation_analysis_summary FOR SELECT TO authenticated USING (true);
--   DROP POLICY IF EXISTS "vegetation_detections_admin_read" ON public.vegetation_detections;
--   CREATE POLICY "Authenticated users can read vegetation_detections" ON public.vegetation_detections FOR SELECT TO authenticated USING (true);
--   DROP POLICY IF EXISTS "aircraft_capabilities_pilot_read" ON public.aircraft_capabilities;
--   CREATE POLICY "Pilots can view aircraft capabilities" ON public.aircraft_capabilities FOR SELECT TO public USING (true);
--   DROP POLICY IF EXISTS "admins_read_quote_requests" ON public.quote_requests;
--   CREATE POLICY "admins_read_quote_requests" ON public.quote_requests FOR SELECT TO authenticated USING (true);
--   CREATE POLICY "anon_insert_quote_requests" ON public.quote_requests FOR INSERT TO anon WITH CHECK (true);
--   DROP POLICY IF EXISTS "admins_manage_quotes" ON public.quotes;
--   CREATE POLICY "admins_manage_quotes" ON public.quotes FOR ALL TO authenticated
--     USING (EXISTS (SELECT 1 FROM public.profiles WHERE profiles.id = auth.uid()))
--     WITH CHECK (EXISTS (SELECT 1 FROM public.profiles WHERE profiles.id = auth.uid()));
--   DROP POLICY IF EXISTS "pilots_insert_test_missions" ON public.drone_jobs;
--   CREATE POLICY "pilots_insert_test_missions" ON public.drone_jobs FOR INSERT TO authenticated
--     WITH CHECK (is_test = true AND pilot_id = auth.uid());
--   CREATE POLICY "Anyone can insert drone assets" ON public.drone_assets FOR INSERT TO public WITH CHECK (true);
--   DROP POLICY IF EXISTS "Governance Admin Read" ON storage.objects;
--   CREATE POLICY "Governance Authenticated Read" ON storage.objects FOR SELECT TO authenticated USING (bucket_id = 'governance');
-- ===========================================================================

-- 1. Content pipeline tables: full access for any signed-in user -> admins only.
DROP POLICY IF EXISTS "Authenticated users have full access to audio_assets" ON public.audio_assets;
DROP POLICY IF EXISTS "audio_assets_admin_all" ON public.audio_assets;
CREATE POLICY "audio_assets_admin_all" ON public.audio_assets FOR ALL TO authenticated
  USING (public.has_role(auth.uid(), 'admin'::public.app_role)) WITH CHECK (public.has_role(auth.uid(), 'admin'::public.app_role));
DROP POLICY IF EXISTS "compliance_documents_authenticated" ON public.compliance_documents;
DROP POLICY IF EXISTS "compliance_documents_admin_all" ON public.compliance_documents;
CREATE POLICY "compliance_documents_admin_all" ON public.compliance_documents FOR ALL TO authenticated
  USING (public.has_role(auth.uid(), 'admin'::public.app_role)) WITH CHECK (public.has_role(auth.uid(), 'admin'::public.app_role));
DROP POLICY IF EXISTS "construction_sites_authenticated" ON public.construction_sites;
DROP POLICY IF EXISTS "construction_sites_admin_all" ON public.construction_sites;
CREATE POLICY "construction_sites_admin_all" ON public.construction_sites FOR ALL TO authenticated
  USING (public.has_role(auth.uid(), 'admin'::public.app_role)) WITH CHECK (public.has_role(auth.uid(), 'admin'::public.app_role));
DROP POLICY IF EXISTS "Authenticated users have full access to content_pieces" ON public.content_pieces;
DROP POLICY IF EXISTS "content_pieces_admin_all" ON public.content_pieces;
CREATE POLICY "content_pieces_admin_all" ON public.content_pieces FOR ALL TO authenticated
  USING (public.has_role(auth.uid(), 'admin'::public.app_role)) WITH CHECK (public.has_role(auth.uid(), 'admin'::public.app_role));
DROP POLICY IF EXISTS "Authenticated users have full access to cost_tracking" ON public.cost_tracking;
DROP POLICY IF EXISTS "cost_tracking_admin_all" ON public.cost_tracking;
CREATE POLICY "cost_tracking_admin_all" ON public.cost_tracking FOR ALL TO authenticated
  USING (public.has_role(auth.uid(), 'admin'::public.app_role)) WITH CHECK (public.has_role(auth.uid(), 'admin'::public.app_role));
DROP POLICY IF EXISTS "errors_authenticated_all" ON public.errors;
DROP POLICY IF EXISTS "errors_admin_all" ON public.errors;
CREATE POLICY "errors_admin_all" ON public.errors FOR ALL TO authenticated
  USING (public.has_role(auth.uid(), 'admin'::public.app_role)) WITH CHECK (public.has_role(auth.uid(), 'admin'::public.app_role));
DROP POLICY IF EXISTS "Authenticated users have full access to performance_metrics" ON public.performance_metrics;
DROP POLICY IF EXISTS "performance_metrics_admin_all" ON public.performance_metrics;
CREATE POLICY "performance_metrics_admin_all" ON public.performance_metrics FOR ALL TO authenticated
  USING (public.has_role(auth.uid(), 'admin'::public.app_role)) WITH CHECK (public.has_role(auth.uid(), 'admin'::public.app_role));
DROP POLICY IF EXISTS "Authenticated users have full access to personas" ON public.personas;
DROP POLICY IF EXISTS "personas_admin_all" ON public.personas;
CREATE POLICY "personas_admin_all" ON public.personas FOR ALL TO authenticated
  USING (public.has_role(auth.uid(), 'admin'::public.app_role)) WITH CHECK (public.has_role(auth.uid(), 'admin'::public.app_role));
DROP POLICY IF EXISTS "Authenticated users have full access to published_log" ON public.published_log;
DROP POLICY IF EXISTS "published_log_admin_all" ON public.published_log;
CREATE POLICY "published_log_admin_all" ON public.published_log FOR ALL TO authenticated
  USING (public.has_role(auth.uid(), 'admin'::public.app_role)) WITH CHECK (public.has_role(auth.uid(), 'admin'::public.app_role));
DROP POLICY IF EXISTS "reference_packs_authenticated_all" ON public.reference_packs;
DROP POLICY IF EXISTS "reference_packs_admin_all" ON public.reference_packs;
CREATE POLICY "reference_packs_admin_all" ON public.reference_packs FOR ALL TO authenticated
  USING (public.has_role(auth.uid(), 'admin'::public.app_role)) WITH CHECK (public.has_role(auth.uid(), 'admin'::public.app_role));
DROP POLICY IF EXISTS "site_visits_authenticated" ON public.site_visits;
DROP POLICY IF EXISTS "site_visits_admin_all" ON public.site_visits;
CREATE POLICY "site_visits_admin_all" ON public.site_visits FOR ALL TO authenticated
  USING (public.has_role(auth.uid(), 'admin'::public.app_role)) WITH CHECK (public.has_role(auth.uid(), 'admin'::public.app_role));
DROP POLICY IF EXISTS "Authenticated users have full access to topics" ON public.topics;
DROP POLICY IF EXISTS "topics_admin_all" ON public.topics;
CREATE POLICY "topics_admin_all" ON public.topics FOR ALL TO authenticated
  USING (public.has_role(auth.uid(), 'admin'::public.app_role)) WITH CHECK (public.has_role(auth.uid(), 'admin'::public.app_role));
DROP POLICY IF EXISTS "Authenticated users have full access to visual_assets" ON public.visual_assets;
DROP POLICY IF EXISTS "visual_assets_admin_all" ON public.visual_assets;
CREATE POLICY "visual_assets_admin_all" ON public.visual_assets FOR ALL TO authenticated
  USING (public.has_role(auth.uid(), 'admin'::public.app_role)) WITH CHECK (public.has_role(auth.uid(), 'admin'::public.app_role));
DROP POLICY IF EXISTS "Authenticated users have full access to voices" ON public.voices;
DROP POLICY IF EXISTS "voices_admin_all" ON public.voices;
CREATE POLICY "voices_admin_all" ON public.voices FOR ALL TO authenticated
  USING (public.has_role(auth.uid(), 'admin'::public.app_role)) WITH CHECK (public.has_role(auth.uid(), 'admin'::public.app_role));

-- The anonymous read of performance_metrics: no reader found (see the record).
DROP POLICY IF EXISTS "Anon may read performance_metrics" ON public.performance_metrics;

-- 2. Read-only tables open to any signed-in user -> admins only (writers use the service role).
DROP POLICY IF EXISTS "Authenticated can read activity events" ON public.activity_events;
DROP POLICY IF EXISTS "activity_events_admin_read" ON public.activity_events;
CREATE POLICY "activity_events_admin_read" ON public.activity_events FOR SELECT TO authenticated
  USING (public.has_role(auth.uid(), 'admin'::public.app_role));
DROP POLICY IF EXISTS "Authenticated can read heartbeat" ON public.n8n_heartbeat;
DROP POLICY IF EXISTS "n8n_heartbeat_admin_read" ON public.n8n_heartbeat;
CREATE POLICY "n8n_heartbeat_admin_read" ON public.n8n_heartbeat FOR SELECT TO authenticated
  USING (public.has_role(auth.uid(), 'admin'::public.app_role));
DROP POLICY IF EXISTS "authenticated can read pipeline_dlq" ON public.pipeline_dlq;
DROP POLICY IF EXISTS "pipeline_dlq_admin_read" ON public.pipeline_dlq;
CREATE POLICY "pipeline_dlq_admin_read" ON public.pipeline_dlq FOR SELECT TO authenticated
  USING (public.has_role(auth.uid(), 'admin'::public.app_role));
DROP POLICY IF EXISTS "authenticated can read pipeline_errors" ON public.pipeline_errors;
DROP POLICY IF EXISTS "pipeline_errors_admin_read" ON public.pipeline_errors;
CREATE POLICY "pipeline_errors_admin_read" ON public.pipeline_errors FOR SELECT TO authenticated
  USING (public.has_role(auth.uid(), 'admin'::public.app_role));
DROP POLICY IF EXISTS "Authenticated users can read processing_jobs" ON public.processing_jobs;
DROP POLICY IF EXISTS "processing_jobs_admin_read" ON public.processing_jobs;
CREATE POLICY "processing_jobs_admin_read" ON public.processing_jobs FOR SELECT TO authenticated
  USING (public.has_role(auth.uid(), 'admin'::public.app_role));
DROP POLICY IF EXISTS "Authenticated users can read vegetation_analysis_summary" ON public.vegetation_analysis_summary;
DROP POLICY IF EXISTS "vegetation_analysis_summary_admin_read" ON public.vegetation_analysis_summary;
CREATE POLICY "vegetation_analysis_summary_admin_read" ON public.vegetation_analysis_summary FOR SELECT TO authenticated
  USING (public.has_role(auth.uid(), 'admin'::public.app_role));
DROP POLICY IF EXISTS "Authenticated users can read vegetation_detections" ON public.vegetation_detections;
DROP POLICY IF EXISTS "vegetation_detections_admin_read" ON public.vegetation_detections;
CREATE POLICY "vegetation_detections_admin_read" ON public.vegetation_detections FOR SELECT TO authenticated
  USING (public.has_role(auth.uid(), 'admin'::public.app_role));

-- processing_jobs keeps its existing "Pilots can view own processing jobs" policy (own missions, or admin).
-- activity_events keeps "Authenticated can insert activity events": the 404 page, the error boundary and the
-- audit helper write one row each for whoever is signed in.

-- 3. aircraft_capabilities: readable by anyone (even signed out) -> pilots and admins.
DROP POLICY IF EXISTS "Pilots can view aircraft capabilities" ON public.aircraft_capabilities;
DROP POLICY IF EXISTS "aircraft_capabilities_pilot_read" ON public.aircraft_capabilities;
CREATE POLICY "aircraft_capabilities_pilot_read" ON public.aircraft_capabilities FOR SELECT TO authenticated
  USING (public.has_role(auth.uid(), 'pilot'::public.app_role) OR public.has_role(auth.uid(), 'admin'::public.app_role));

-- 4. quote_requests: reading is for admins; the public insert goes (the forms use the service role).
DROP POLICY IF EXISTS "admins_read_quote_requests" ON public.quote_requests;
CREATE POLICY "admins_read_quote_requests" ON public.quote_requests FOR SELECT TO authenticated
  USING (public.has_role(auth.uid(), 'admin'::public.app_role));
DROP POLICY IF EXISTS "anon_insert_quote_requests" ON public.quote_requests;

-- 5. quotes: "anyone with a profile" -> admins.
DROP POLICY IF EXISTS "admins_manage_quotes" ON public.quotes;
CREATE POLICY "admins_manage_quotes" ON public.quotes FOR ALL TO authenticated
  USING (public.has_role(auth.uid(), 'admin'::public.app_role)) WITH CHECK (public.has_role(auth.uid(), 'admin'::public.app_role));

-- 6. drone_jobs: test missions may be created by pilots and admins, not by every signed-in account.
DROP POLICY IF EXISTS "pilots_insert_test_missions" ON public.drone_jobs;
CREATE POLICY "pilots_insert_test_missions" ON public.drone_jobs FOR INSERT TO authenticated
  WITH CHECK (is_test = true AND pilot_id = auth.uid()
    AND (public.has_role(auth.uid(), 'pilot'::public.app_role) OR public.has_role(auth.uid(), 'admin'::public.app_role)));

-- 7. drone_assets: the public insert goes (uploads are recorded by drone-job-token with the service role;
--    the admin screens use the existing admin policy).
DROP POLICY IF EXISTS "Anyone can insert drone assets" ON public.drone_assets;

-- 8. governance bucket: read by admins, not by every signed-in account.
DROP POLICY IF EXISTS "Governance Authenticated Read" ON storage.objects;
DROP POLICY IF EXISTS "Governance Admin Read" ON storage.objects;
CREATE POLICY "Governance Admin Read" ON storage.objects FOR SELECT TO authenticated
  USING (bucket_id = 'governance' AND public.has_role(auth.uid(), 'admin'::public.app_role));
