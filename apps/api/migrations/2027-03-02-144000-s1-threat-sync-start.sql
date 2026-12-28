-- #14971: SentinelOne threats keep their own reading position and announcements.
--
-- s1_integrations.threats_read_until: every threat the vendor changed before this
--   moment has been read (last_sync_at also moves on agent-only runs). NULL = read
--   from the beginning, so every integration does that once after the upgrade.
-- s1_integrations.threats_read_console: the console address that position belongs to.
-- s1_integrations.threats_news_since: start of the last complete read; a threat reported
--   after it is news. NULL = no complete read of this console yet.
-- s1_threats.detection_announced_at: when s1.threat_detected went out, or when it was
--   settled that the threat needs none. NULL = still waiting.
-- s1_threats.detection_claimed_at: a run is sending the event right now.
ALTER TABLE s1_integrations ADD COLUMN IF NOT EXISTS threats_read_until timestamp;
ALTER TABLE s1_integrations ADD COLUMN IF NOT EXISTS threats_read_console text;
ALTER TABLE s1_integrations ADD COLUMN IF NOT EXISTS threats_news_since timestamp;

-- Existing threats count as announced. The default fills them when the column is
-- added, without an UPDATE, so forced RLS cannot hide a row from it and a replay
-- (column exists) leaves waiting threats alone. New rows must start as NULL.
ALTER TABLE s1_threats ADD COLUMN IF NOT EXISTS detection_announced_at timestamp DEFAULT now();
ALTER TABLE s1_threats ALTER COLUMN detection_announced_at DROP DEFAULT;
ALTER TABLE s1_threats ADD COLUMN IF NOT EXISTS detection_claimed_at timestamp;

CREATE INDEX IF NOT EXISTS s1_threats_unannounced_idx
  ON s1_threats (integration_id) WHERE detection_announced_at IS NULL;
