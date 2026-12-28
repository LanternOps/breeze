-- Record on a log correlation rule how many scheduled runs in a row its
-- pattern hit the detection time limit, and when the last one did. The rule
-- sweep backs a timing-out rule off from these, error reporting fires on the
-- first timeout of a streak and then about once a day, and a run that
-- completes resets both. Only a counter and a timestamp are stored.
--
-- ADD COLUMN with a constant default is catalog-only on PostgreSQL 11+, so no
-- table rewrite. No row writes, so no breeze.scope elevation is needed.
ALTER TABLE log_correlation_rules
  ADD COLUMN IF NOT EXISTS consecutive_timeouts integer NOT NULL DEFAULT 0;

ALTER TABLE log_correlation_rules
  ADD COLUMN IF NOT EXISTS last_timeout_at timestamptz;

COMMENT ON COLUMN log_correlation_rules.consecutive_timeouts IS
  'Runs in a row whose pattern detection hit the time limit. Reset by a run that completes.';
COMMENT ON COLUMN log_correlation_rules.last_timeout_at IS
  'When the most recent pattern detection time-limit hit happened; cleared by a run that completes.';
