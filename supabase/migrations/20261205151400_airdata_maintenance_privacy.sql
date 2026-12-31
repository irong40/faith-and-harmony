-- Imported AirData records can contain service notes and operator names.
-- Preserve the existing visibility of legacy rows, but limit imported rows to admins.
ALTER TABLE public.maintenance_log
  ADD COLUMN airdata_imported boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN public.maintenance_log.airdata_imported IS
  'True for user-reviewed AirData maintenance report imports, not scheduled sync.';

CREATE POLICY "Only admins can read AirData maintenance imports"
  ON public.maintenance_log AS RESTRICTIVE FOR SELECT
  USING (NOT airdata_imported OR (SELECT public.has_role(auth.uid(), 'admin'::public.app_role)));
