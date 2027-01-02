-- AI auto mode, wave 1, the silent trial (#11990): what the action reviewer
-- would have answered for a tool call a person had already approved, rejected
-- or let expire. Written only by the background job
-- (jobs/aiActionReviewShadow.ts); nothing on the request path reads it.
--
-- Tenancy shape 1 (direct org_id), RLS enabled and forced.
--
-- org_id NOT NULL, not org XOR partner: this is a record of one conversation's
-- tool call, not configuration. org_id is the SESSION's org, so a review is
-- erased, exported and merged with the conversation it describes. The orgs or
-- devices the call targeted are not stored, and there is no device_id.
--
-- The composite FK (session_id, org_id) -> ai_sessions(id, org_id) pins the
-- row to its session's org.
--   ON UPDATE CASCADE: a device org move re-stamps ai_sessions.org_id for the
--     device's sessions, and the review follows.
--   DEFERRABLE INITIALLY IMMEDIATE: org merge defers constraints and re-points
--     the two tables in separate statements.
-- execution_id is UNIQUE: one review per call, also with several workers. A
-- failure that may pass (no model, no budget, a timeout, a provider error) is
-- asked again a day later, at most three times; the later attempt replaces the
-- failure in the same row. `attempts` counts them and `earlier_latencies_ms`
-- keeps how long the unanswered model calls took.
--
-- The CHECKs mirror services/aiActionReview/types.ts. A row is either a
-- complete verdict or a failure with no verdict; a failure names the model only
-- when one was asked. `reason` alone may be null in a verdict: transcript
-- retention clears it with the conversation.
--
-- `action` holds only the name of a reviewed action (services/aiActionReview/
-- effects.ts), never what a tool of the customer's own received under that name.
--
-- Writes no rows, so it does not elect system scope.

CREATE TABLE IF NOT EXISTS ai_action_reviews (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  session_id uuid NOT NULL,
  execution_id uuid NOT NULL REFERENCES ai_tool_executions(id) ON DELETE CASCADE,
  tool_name varchar(100) NOT NULL,
  action varchar(100),
  eligible boolean,
  risk_floor text,
  model_risk text,
  final_risk text,
  authorization_level text,
  would_clear boolean,
  ask_rule text,
  reason text,
  failed_cause text,
  model text,
  prompt_version text,
  latency_ms integer NOT NULL,
  earlier_latencies_ms integer[] NOT NULL DEFAULT '{}'::integer[],
  attempts smallint NOT NULL DEFAULT 1,
  last_attempt_at timestamptz NOT NULL DEFAULT now(),
  human_decision text NOT NULL,
  decided_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ai_action_reviews_session_org_fk
    FOREIGN KEY (session_id, org_id) REFERENCES ai_sessions (id, org_id)
    ON UPDATE CASCADE ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  CONSTRAINT ai_action_reviews_risk_chk CHECK (
    (risk_floor IS NULL OR risk_floor IN ('low', 'medium', 'high', 'critical'))
    AND (model_risk IS NULL OR model_risk IN ('low', 'medium', 'high', 'critical'))
    AND (final_risk IS NULL OR final_risk IN ('low', 'medium', 'high', 'critical'))
  ),
  CONSTRAINT ai_action_reviews_authorization_chk CHECK (
    authorization_level IS NULL OR authorization_level IN ('explicit', 'implied', 'none')
  ),
  CONSTRAINT ai_action_reviews_ask_rule_chk CHECK (
    ask_rule IS NULL OR ask_rule IN (
      'no_effect_entry', 'always_asks', 'many_targets', 'unresolved_target', 'risk', 'authorization', 'not_undoable'
    )
  ),
  CONSTRAINT ai_action_reviews_failed_cause_chk CHECK (
    failed_cause IS NULL OR failed_cause IN ('no_model', 'budget', 'timeout', 'provider', 'unreadable')
  ),
  CONSTRAINT ai_action_reviews_human_decision_chk CHECK (
    human_decision IN ('approved', 'rejected', 'expired')
  ),
  CONSTRAINT ai_action_reviews_reason_chk CHECK (reason IS NULL OR char_length(reason) <= 300),
  CONSTRAINT ai_action_reviews_latency_chk CHECK (latency_ms >= 0),
  CONSTRAINT ai_action_reviews_attempts_chk CHECK (attempts >= 1),
  CONSTRAINT ai_action_reviews_outcome_chk CHECK (
    (failed_cause IS NULL AND num_nulls(
      eligible, risk_floor, model_risk, final_risk, authorization_level, would_clear, model, prompt_version) = 0)
    OR (failed_cause IS NOT NULL AND num_nonnulls(
      eligible, risk_floor, model_risk, final_risk, authorization_level, would_clear, ask_rule, reason) = 0)
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS ai_action_reviews_execution_uq ON ai_action_reviews (execution_id);
-- The session cascade and transcript retention.
CREATE INDEX IF NOT EXISTS ai_action_reviews_session_idx ON ai_action_reviews (session_id);
-- The org cascade, merge and export.
CREATE INDEX IF NOT EXISTS ai_action_reviews_org_idx ON ai_action_reviews (org_id, created_at);
-- The job's daily cap.
CREATE INDEX IF NOT EXISTS ai_action_reviews_last_attempt_at_idx ON ai_action_reviews (last_attempt_at);

ALTER TABLE ai_action_reviews ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_action_reviews FORCE ROW LEVEL SECURITY;

DO $$ BEGIN
  CREATE POLICY ai_action_reviews_org_access ON ai_action_reviews FOR ALL TO breeze_app
    USING (public.breeze_current_scope() = 'system' OR public.breeze_has_org_access(org_id))
    WITH CHECK (public.breeze_current_scope() = 'system' OR public.breeze_has_org_access(org_id));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

GRANT SELECT, INSERT, UPDATE, DELETE ON ai_action_reviews TO breeze_app;
