-- Install as the platform schema owner during reviewed Azure bootstrap.
-- Grant the release reader SELECT on this view and aidlc_schema only.
-- Keep this optional reporting view outside the runtime migration history
-- so a retained ZIP can still verify the exact schema it shipped with.
CREATE OR REPLACE VIEW public.quorum_drain_status WITH (security_barrier = true) AS
SELECT
  (SELECT count(*)::integer
     FROM public.process_records q JOIN public.executions e USING (execution_id)
    WHERE q.record_key LIKE 'QEDIT#%'
      AND (e.data #>> '{migration,historical}') IS DISTINCT FROM 'true'
      AND coalesce(q.data->>'state', '') NOT IN ('SUCCEEDED', 'FAILED', 'REJECTED', 'CANCELLED')
  ) AS edits,
  (SELECT count(*)::integer FROM public.workflow_outbox
    WHERE delivered_at IS NULL
      AND signal_name IN ('quorum-edit-requested', 'quorum-edit-decided')
  ) AS signals,
  (SELECT count(*)::integer FROM public.quorum_dispatches) AS dispatches;
REVOKE ALL ON public.quorum_drain_status FROM PUBLIC;
