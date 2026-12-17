-- Only live isolated intent jobs participate in the reconciling timer.
CREATE INDEX intent_jobs_due ON process_records
  ((data->>'profile'), (data->>'availableAt'), record_key)
  WHERE record_key LIKE 'INTENT_JOB#%' AND data->>'state' <> 'done';
