-- Capability-token hardening: plan owners can rotate or revoke their access token.
-- The current token hash stays on plans.owner_token_hash (all existing queries and the
-- private-plan encryption context keep working unchanged). Rotated-out hashes are kept
-- in this table so clients still presenting an old token can migrate their stored plans
-- to a new one; revoked hashes deny everything, including migration.
CREATE TABLE plan_owner_tokens (
    owner_token_hash text PRIMARY KEY,
    rotated_at timestamptz NOT NULL DEFAULT now(),
    revoked boolean NOT NULL DEFAULT false
);

CREATE INDEX plan_owner_tokens_revoked_at_idx ON plan_owner_tokens (rotated_at DESC) WHERE revoked;