-- Install once as the schema owner before enabling hosted intent releases.
-- This optional interlock is independent of the ZIP's migration manifest.
BEGIN;
CREATE TABLE IF NOT EXISTS public.intent_admission (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  active_sha256 text CHECK (active_sha256 ~ '^[0-9a-f]{64}$'),
  initialized boolean NOT NULL DEFAULT false
);
REVOKE ALL ON public.intent_admission FROM PUBLIC;
INSERT INTO public.intent_admission DEFAULT VALUES ON CONFLICT DO NOTHING;

-- AFTER INSERT excludes cursor updates (INSERT ... ON CONFLICT DO UPDATE).
-- The shared lock remains held until the run and its outbox start commit.
CREATE OR REPLACE FUNCTION public.check_intent_admission() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  IF TG_RELID <> 'public.process_records'::regclass OR
     NOT pg_try_advisory_xact_lock_shared(hashtextextended('aidlc.intent.drain', 0)) THEN
    RAISE EXCEPTION 'Intent admission is closed' USING ERRCODE = 'AI503';
  END IF;
  -- Read only after acquiring the fence. A repeatable-read transaction
  -- that saw a prior activation must also fail on a concurrent closure.
  PERFORM FROM public.intent_admission WHERE active_sha256 IS NOT NULL FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Intent admission is closed' USING ERRCODE = 'AI503';
  END IF;
  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION public.check_intent_admission() FROM PUBLIC;
CREATE OR REPLACE TRIGGER intent_admission_guard
AFTER INSERT ON public.process_records FOR EACH ROW
WHEN (NEW.record_key LIKE 'INTENT#%') EXECUTE FUNCTION public.check_intent_admission();

CREATE OR REPLACE VIEW public.intent_drain_status WITH (security_barrier = true) AS
WITH live AS (
  SELECT execution_id, status, data FROM public.executions
  WHERE data #>> '{migration,historical}' IS DISTINCT FROM 'true'
), runs AS (
  SELECT e.execution_id, r.record_key, e.status, e.data FROM live e
  JOIN public.process_records r USING (execution_id) WHERE r.record_key LIKE 'INTENT#%'
)
SELECT
  (SELECT count(*)::integer FROM runs
    WHERE coalesce(status,'') NOT IN ('SUCCEEDED','CANCELLED','FAILED')
       OR data->>'status' IS DISTINCT FROM status) AS runs,
  (SELECT count(*)::integer FROM public.process_records j JOIN live USING (execution_id)
    WHERE (starts_with(j.record_key, 'INTENT_JOB#') AND j.data->>'state' IS DISTINCT FROM 'done')
       OR (starts_with(j.record_key,'DELIVERY#') AND j.data->>'hostedGitHub'='true'
           AND j.data->>'lease' IS NOT NULL AND (j.data->>'availableAt')::timestamptz > now())) AS jobs,
  (SELECT count(*)::integer FROM public.workflow_outbox w JOIN live USING (execution_id)
    WHERE w.delivered_at IS NULL AND (w.signal_name LIKE 'intent-%' OR
      EXISTS (SELECT FROM runs r WHERE r.execution_id=w.execution_id AND r.record_key='INTENT#'||w.run_id
              AND w.signal_name='human-task-answered'))) AS signals,
  EXISTS (SELECT FROM pg_catalog.pg_trigger WHERE tgrelid='public.process_records'::regclass
    AND tgname='intent_admission_guard' AND tgenabled IN ('O','A')
    AND tgfoid='public.check_intent_admission()'::regprocedure) AS guarded;
REVOKE ALL ON public.intent_drain_status FROM PUBLIC;
COMMIT;
