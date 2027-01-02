-- #14971: SentinelOne threats keep their own reading position.
--
-- threats_read_until: every threat the vendor changed before this moment has been
--   read (last_sync_at also moves on agent-only runs). NULL = read from the
--   beginning, so every integration does that once after the upgrade.
-- threats_read_console: the console address that position belongs to.
-- threats_news_since: start of the last complete read; a threat reported after it is
--   news. NULL = no complete read of this console yet.
ALTER TABLE s1_integrations ADD COLUMN IF NOT EXISTS threats_read_until timestamp;
ALTER TABLE s1_integrations ADD COLUMN IF NOT EXISTS threats_read_console text;
ALTER TABLE s1_integrations ADD COLUMN IF NOT EXISTS threats_news_since timestamp;
