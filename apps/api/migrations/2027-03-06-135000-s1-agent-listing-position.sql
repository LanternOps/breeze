-- #16037: the SentinelOne agent listing is read over several runs.
--
-- agents_read_console: the console address the next three columns belong to. NULL or
--   another address = list every agent from the beginning, so every integration does
--   that once after the upgrade.
-- agents_read_until: start of the last agent run that stored its answer; the next run
--   asks for the changes since then (last_sync_at also moves on threat-only runs).
-- agent_listing_started_at: start of the full listing under way, NULL = none.
-- agent_listing_read_until: how far that listing has been read, NULL = nothing yet.
-- s1_agents.last_listed_at: when the console last returned the agent.
ALTER TABLE s1_integrations ADD COLUMN IF NOT EXISTS agents_read_console text;
ALTER TABLE s1_integrations ADD COLUMN IF NOT EXISTS agents_read_until timestamp;
ALTER TABLE s1_integrations ADD COLUMN IF NOT EXISTS agent_listing_started_at timestamp;
ALTER TABLE s1_integrations ADD COLUMN IF NOT EXISTS agent_listing_read_until timestamp;
ALTER TABLE s1_agents ADD COLUMN IF NOT EXISTS last_listed_at timestamp;
