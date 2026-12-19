-- Optional managed activation, installed only while the Quorum API is stopped.
-- Keep this outside the migration manifest so retained ZIPs can still drain.
CREATE TABLE IF NOT EXISTS public.quorum_admission (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  active_sha256 text CHECK (active_sha256 ~ '^[0-9a-f]{64}$')
);
REVOKE ALL ON public.quorum_admission FROM PUBLIC;
INSERT INTO public.quorum_admission DEFAULT VALUES ON CONFLICT DO NOTHING;

-- A stopped runner can lose its advisory lock while the API is starting.
-- Only a transaction stamped by the admitted API release may create work.
-- Existing edits can still complete after admission closes.
CREATE OR REPLACE FUNCTION public.check_quorum_admission() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  IF TG_RELID <> 'public.process_records'::regclass THEN
    RAISE EXCEPTION 'Invalid Quorum guard';
  END IF;
  IF EXISTS (SELECT FROM public.executions WHERE execution_id=NEW.execution_id
             AND data #>> '{migration,historical}' = 'true') THEN
    RETURN NEW;
  END IF;
  IF NOT pg_try_advisory_xact_lock_shared(hashtextextended('aidlc.quorum.drain', 0)) THEN
    RAISE EXCEPTION 'Quorum admission is closed' USING ERRCODE = 'AI503';
  END IF;
  PERFORM FROM public.quorum_admission
    WHERE active_sha256 = current_setting('aidlc.quorum_release', true) FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Quorum admission is closed' USING ERRCODE = 'AI503';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.check_quorum_admission() FROM PUBLIC;
CREATE OR REPLACE TRIGGER quorum_admission_guard AFTER INSERT ON public.process_records
FOR EACH ROW WHEN (NEW.record_key LIKE 'QEDIT#%')
EXECUTE FUNCTION public.check_quorum_admission();
