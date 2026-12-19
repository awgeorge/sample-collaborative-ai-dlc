-- Private, phase-scoped receipts. Never put prompts, credentials or candidate
-- text in an outbox message or the Durable Functions history.
CREATE TABLE quorum_dispatches (
  execution_id text NOT NULL,
  record_key text NOT NULL,
  dispatch_key text NOT NULL,
  request_hash text NOT NULL,
  claim_hash text NOT NULL,
  expires_at timestamptz NOT NULL,
  started boolean NOT NULL DEFAULT false,
  result jsonb,
  PRIMARY KEY (execution_id, record_key, dispatch_key),
  FOREIGN KEY (execution_id, record_key) REFERENCES process_records ON DELETE CASCADE,
  CHECK (result IS NULL OR started)
);
