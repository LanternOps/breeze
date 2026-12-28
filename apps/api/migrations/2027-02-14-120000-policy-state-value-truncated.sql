-- Reported registry and config state: a value longer than the server stores
-- (routes/agents/policyStateLimits.ts) is kept cut short, and this column
-- marks it, so policy evaluation reports a rule that compares the value as not
-- assessed instead of comparing a value it does not have in full.
-- Additive with a constant default: no row is rewritten.
ALTER TABLE device_registry_state
  ADD COLUMN IF NOT EXISTS value_truncated boolean NOT NULL DEFAULT false;
ALTER TABLE device_config_state
  ADD COLUMN IF NOT EXISTS value_truncated boolean NOT NULL DEFAULT false;
