-- #14971: when the last complete SentinelOne threat read STARTED. The next threat
-- sync asks for what changed since then; last_sync_at also moves on agent-only runs.
-- NULL means "read all threats", so every integration does that once after the upgrade.
ALTER TABLE s1_integrations ADD COLUMN IF NOT EXISTS last_threat_sync_started_at timestamp;
