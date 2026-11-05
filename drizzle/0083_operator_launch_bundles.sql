CREATE TABLE launch_bundle_attempts (
  id uuid PRIMARY KEY,
  client_id text NOT NULL,
  idempotency_key uuid NOT NULL,
  request_digest char(64) NOT NULL,
  request jsonb NOT NULL,
  market_id bigint NOT NULL REFERENCES markets(id),
  github_repo_id bigint NOT NULL REFERENCES repositories(github_repo_id),
  mint text NOT NULL,
  state text NOT NULL CHECK (state IN ('prepared','cancelled','expired','signed','submitting','acknowledged','unknown','partial','finalized')),
  manifest jsonb NOT NULL,
  manifest_json text NOT NULL,
  manifest_digest char(64) NOT NULL,
  transactions jsonb NOT NULL,
  mint_secret text,
  signed_transactions jsonb,
  signatures jsonb,
  submit_digest char(64),
  bundle_id text,
  error_code text,
  dispatch_started_at timestamptz,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(client_id,idempotency_key),
  CHECK (github_repo_id > 0 AND github_repo_id < 4503599627370496),
  CHECK (jsonb_typeof(transactions)='array' AND jsonb_array_length(transactions) BETWEEN 1 AND 5),
  CHECK ((state='prepared') = (mint_secret IS NOT NULL)),
  CHECK ((state IN ('prepared','cancelled','expired')) = (signed_transactions IS NULL)),
  CHECK ((signed_transactions IS NULL) = (signatures IS NULL)),
  CHECK ((signed_transactions IS NULL) = (submit_digest IS NULL)),
  CHECK (signed_transactions IS NULL OR (jsonb_typeof(signed_transactions)='array'
    AND jsonb_array_length(signed_transactions)=jsonb_array_length(transactions)
    AND jsonb_typeof(signatures)='array' AND jsonb_array_length(signatures)=jsonb_array_length(transactions))),
  CHECK (expires_at > created_at)
);
CREATE INDEX launch_bundle_attempts_repository ON launch_bundle_attempts(github_repo_id,state);
CREATE INDEX launch_bundle_attempts_expiry ON launch_bundle_attempts(expires_at) WHERE state='prepared';
