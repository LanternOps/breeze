-- #8318 §9.3, follow-up to #14051: record on each confirmed reattach how its
-- source was parked, so adopting a deploy-key-parked device is auditable from
-- the reattach ledger alone.
--
--   * source_key_parked: whether the source counted as deploy-key parked by
--     the §9.3 rule at confirm (its latest `enrolled` row names a key, or it
--     has holding-area history with no `enrolled` row). False for a source
--     that was never parked.
--   * source_deploy_key_id: the key that `enrolled` row names. A snapshot with
--     NO FK, like every other id here: the record outlives the key.
--
-- Both NULL on rows confirmed before this migration; no backfill (the ledger
-- is append-only, and UPDATE is blocked by trigger). The CHECK keeps a named
-- key on key-parked rows only.
--
-- Idempotent; writes no rows; no inner transaction block (autoMigrate wraps
-- each file). The table has no org_id, so no org-scoped registry applies.
ALTER TABLE public.device_reattachments ADD COLUMN IF NOT EXISTS source_key_parked boolean;
ALTER TABLE public.device_reattachments ADD COLUMN IF NOT EXISTS source_deploy_key_id uuid;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'device_reattachments_deploy_key_provenance_chk'
      AND conrelid = 'public.device_reattachments'::regclass
  ) THEN
    ALTER TABLE public.device_reattachments
      ADD CONSTRAINT device_reattachments_deploy_key_provenance_chk
      CHECK (source_deploy_key_id IS NULL OR source_key_parked IS TRUE);
  END IF;
END $$;
