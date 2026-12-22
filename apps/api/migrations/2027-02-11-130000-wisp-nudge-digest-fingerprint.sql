-- #12941: fingerprint of the last digested concern set, so an unchanged set is
-- not re-sent every cadence window. Adds a nullable column to
-- wisp_nudge_preferences (user/partner axis, no org_id: outside the org
-- cascade and export policy). RLS is unchanged. Writes no rows.
ALTER TABLE wisp_nudge_preferences ADD COLUMN IF NOT EXISTS last_digest_fingerprint text NULL;
