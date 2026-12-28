-- Cursors for signed feeds the API pulls (#14129, wave W5a #14137). Plan W5a Task 2 (decision P9);
-- spec §10.3 and §10.4.
--
--   signed_feed_cursors   one row per feed namespace (the patch advisory feed is
--                         'patch-advisories'): the last sequence applied, the hash of the last
--                         manifest applied, the last check, the last error, and the last error an
--                         ops alert was delivered for. On apply, the cursor moves in the same
--                         system transaction that applies the entries.
--
-- Instance-level: no org_id and no partner_id, so no org cascade, merge or export-policy
-- registration applies (listed in INTENTIONAL_UNSCOPED in rls-coverage). It holds no tenant data.
--
-- RLS: forced, one system-only FOR ALL policy, the same shape as ai_kill_state. Only the system
-- context (the sync job and the platform-admin feed routes) reads or writes it.
--
-- This file writes no rows; the scope election keeps it safe to replay raw.

SELECT set_config('breeze.scope', 'system', true);

CREATE TABLE IF NOT EXISTS signed_feed_cursors (
  namespace          text PRIMARY KEY,
  last_seq           bigint NOT NULL DEFAULT 0,
  last_manifest_hash text,
  last_applied_at    timestamptz,
  last_checked_at    timestamptz,
  last_error         text,
  last_error_at      timestamptz,
  last_alerted_error text,
  CONSTRAINT signed_feed_cursors_namespace_chk CHECK (namespace ~ '^[a-z][a-z0-9-]{0,63}$'),
  CONSTRAINT signed_feed_cursors_last_seq_chk CHECK (last_seq >= 0),
  CONSTRAINT signed_feed_cursors_manifest_hash_chk
    CHECK (last_manifest_hash IS NULL OR last_manifest_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT signed_feed_cursors_last_error_chk
    CHECK (last_error IS NULL OR char_length(last_error) <= 2000),
  CONSTRAINT signed_feed_cursors_last_alerted_error_chk
    CHECK (last_alerted_error IS NULL OR char_length(last_alerted_error) <= 2000)
);

ALTER TABLE signed_feed_cursors ENABLE ROW LEVEL SECURITY;
ALTER TABLE signed_feed_cursors FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS signed_feed_cursors_system_only ON signed_feed_cursors;
CREATE POLICY signed_feed_cursors_system_only ON signed_feed_cursors
  FOR ALL
  USING (current_setting('breeze.scope', true) = 'system')
  WITH CHECK (current_setting('breeze.scope', true) = 'system');
