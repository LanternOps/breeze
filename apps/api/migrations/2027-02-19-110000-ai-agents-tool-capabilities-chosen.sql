-- Agent tool grants W2 (#13236): record which capabilities the operator chose
-- in full in the picker, so the picker and the agents list can show operations
-- such a capability has that the agent does not hold. A picker record with no
-- effect on authority: tool_allowlist stays the agent's only grant. Constant
-- default, so no table rewrite; DDL only, so no system-scope election.
ALTER TABLE ai_agents ADD COLUMN IF NOT EXISTS tool_capabilities_chosen text[] NOT NULL DEFAULT '{}';

COMMENT ON COLUMN ai_agents.tool_capabilities_chosen IS
  'Capability ids the operator chose in full in the picker. No effect on authority: never merged, snapshotted or read by the guardrail; the picker uses it to show ungranted operations for review.';
