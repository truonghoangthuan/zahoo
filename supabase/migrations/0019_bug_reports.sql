CREATE TABLE IF NOT EXISTS public.bug_reports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  reporter_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  title text NOT NULL CHECK (char_length(btrim(title)) BETWEEN 3 AND 120),
  description text NOT NULL CHECK (char_length(btrim(description)) BETWEEN 10 AND 4000),
  app_version text NOT NULL CHECK (char_length(btrim(app_version)) BETWEEN 1 AND 32),
  os_info text NOT NULL CHECK (char_length(btrim(os_info)) BETWEEN 1 AND 64),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_bug_reports_reporter_created
  ON public.bug_reports (reporter_id, created_at DESC);

ALTER TABLE public.bug_reports ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.bug_reports FROM anon, authenticated;
GRANT INSERT (reporter_id, title, description, app_version, os_info)
  ON TABLE public.bug_reports TO authenticated;

CREATE POLICY bug_reports_insert_own
  ON public.bug_reports
  FOR INSERT
  TO authenticated
  WITH CHECK (reporter_id = auth.uid());

CREATE OR REPLACE FUNCTION public.enforce_bug_report_rate_limit()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  recent_count integer;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(NEW.reporter_id::text, 0));

  SELECT count(*) INTO recent_count
  FROM public.bug_reports
  WHERE reporter_id = NEW.reporter_id
    AND created_at >= now() - interval '1 hour';

  IF recent_count > 10 THEN
    RAISE EXCEPTION 'BUG_REPORT_RATE_LIMITED'
      USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_bug_reports_rate_limit ON public.bug_reports;
CREATE TRIGGER trg_bug_reports_rate_limit
  AFTER INSERT ON public.bug_reports
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_bug_report_rate_limit();
