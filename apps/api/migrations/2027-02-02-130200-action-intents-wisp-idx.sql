-- @no-transaction
-- action_intents: the two lookups of the Wisp lifecycle (#12956 W02, wave map
-- C10; columns from 2027-02-02-130000-action-intents-wisp-lifecycle.sql).
--
--   * action_intents_wisp_effect_idx (org_id, scope_device_id, wisp_effect_key)
--     WHERE wisp_effect_key IS NOT NULL: the effect guard looks for a
--     same-effect holder on one device of one org, inside the creation
--     transaction of every Wisp proposal.
--   * action_intents_wisp_adverse_idx (org_id, wisp_op_key) WHERE the row is a
--     Wisp attempt, unacknowledged, and failed or did_not_hold: derived
--     suspension asks whether an (org, operation) has an unacknowledged
--     adverse attempt, on every Wisp decision. The predicate is a superset of
--     the adverse rule (plan D8 also needs the disposition), so the query
--     applies the rest; the index stays small because acknowledged and
--     successful attempts leave it.
--
-- Both predicates match no existing row (the columns are new), so each build
-- reads action_intents once and writes an empty index.
--
-- CREATE INDEX CONCURRENTLY: action_intents is written by every approval,
-- release and Wisp run, and a plain CREATE INDEX would block those writes for
-- the whole build. IF NOT EXISTS keeps re-application a no-op, so an index
-- built by hand before deploy is accepted as is. No lock_timeout: a
-- concurrent build waits for older transactions without blocking writers, and
-- cutting that wait short would leave an INVALID index.
--
-- An interrupted CONCURRENTLY build leaves an INVALID index that IF NOT EXISTS
-- would silently accept, so the DO block after each build fails loudly in that
-- state. Recovery: DROP INDEX CONCURRENTLY the named index, then let
-- autoMigrate re-run this file.
--
-- Tenancy: indexes only, no column, policy or registration change. No row is
-- written, so no system-scope election (precedent
-- 2027-01-02-190000-action-intents-live-origin-idx.sql).

CREATE INDEX CONCURRENTLY IF NOT EXISTS action_intents_wisp_effect_idx
  ON public.action_intents (org_id, scope_device_id, wisp_effect_key)
  WHERE wisp_effect_key IS NOT NULL;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
      FROM pg_index i
      JOIN pg_class c ON c.oid = i.indexrelid
     WHERE i.indrelid = 'public.action_intents'::regclass
       AND c.relname = 'action_intents_wisp_effect_idx'
       AND NOT i.indisvalid
  ) THEN
    RAISE EXCEPTION 'action_intents_wisp_effect_idx build left an INVALID index — DROP INDEX CONCURRENTLY it and re-apply this migration';
  END IF;
END $$;

CREATE INDEX CONCURRENTLY IF NOT EXISTS action_intents_wisp_adverse_idx
  ON public.action_intents (org_id, wisp_op_key)
  WHERE trigger_kind = 'wisp_assessment'
    AND wisp_ack_at IS NULL
    AND (status = 'failed' OR wisp_verification = 'did_not_hold');

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
      FROM pg_index i
      JOIN pg_class c ON c.oid = i.indexrelid
     WHERE i.indrelid = 'public.action_intents'::regclass
       AND c.relname = 'action_intents_wisp_adverse_idx'
       AND NOT i.indisvalid
  ) THEN
    RAISE EXCEPTION 'action_intents_wisp_adverse_idx build left an INVALID index — DROP INDEX CONCURRENTLY it and re-apply this migration';
  END IF;
END $$;
