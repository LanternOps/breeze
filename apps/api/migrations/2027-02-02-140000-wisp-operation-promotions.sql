-- #12956 / Wisp autonomy ladder W03a: the Wisp promotion record (wave map
-- C12; plan D2, D3, D7, D9).
--
-- wisp_operation_promotions: one row per promotion of one operation for one
-- org, earned on that org's own proven Wisp record and approved by two
-- different people. A promotion arms nothing in W03a; its validity is derived
-- when it is read (unrevoked, bound to the current baseline triage agent, and
-- no adverse Wisp attempt for (org, op) newer than promoted_at).
--
--   * agent_id: the partner baseline triage agent at promotion. No FK: a
--     historical copy that must outlive the agent row.
--   * op_key: 'manage_services:restart' only in this wave (CHECK).
--   * promoting_intent_id: the four-eyes intent whose executor granted it.
--     UNIQUE: one row per intent. No FK: action_intents is left for erasure on
--     merge, and the org cascade deletes intents before this table.
--   * requested_by_user_id <> approved_by_user_id (CHECK): two people. No FKs:
--     historical copies, as on the other Wisp provenance columns.
--   * promoted_at: written by the executor with clock_timestamp() after it
--     takes the operation lock (the trigger does not replace it).
--   * revoked_*: NULL until revoked; then revoked_at, revoked_via and a reason
--     are all set, and an operator revoke names its person (CHECK).
--   * One unrevoked row per (org_id, op_key) (partial unique index). A
--     re-promotion is a new row with a new id.
--
-- org_id NOT NULL (partner-wide-first exception): a promotion is earned by one
-- org's own record and approved for that org. It is a per-org fact, not a
-- configuration a partner could apply to every org.
--
-- wisp_operation_promotions_guard() (BEFORE INSERT OR UPDATE OR DELETE):
--   * INSERT: system scope only (the promotion executor), with every revoke
--     column NULL;
--   * UPDATE: only the four revoke columns, once, from NULL, and only as a
--     revoke (revoked_at set). Outside system scope only an operator revoke
--     naming the signed-in person (breeze_current_user_id()); in system scope
--     an operator revoke with a person, or an org merge. Every other change,
--     and a second revoke, raises;
--   * DELETE: system scope only (tenant erasure).
--
-- Tenancy: shape 1. RLS enabled and forced, one FOR ALL policy (system OR
-- breeze_has_org_access(org_id)). Registered in CORE_ORG_CASCADE_DELETE_ORDER,
-- orgMergeRegistry.ts (custom: a merge revokes the survivor's unrevoked rows
-- and leaves the loser's for erasure) and CORE_TENANT_EXPORT_POLICY (every
-- column included). No device_id, no ticket_id. The one FK is a plain
-- org_id -> organizations(id), which a merge never moves.
--
-- New, empty table: its indexes are built here, not concurrently. Idempotent
-- (IF NOT EXISTS, CREATE OR REPLACE, DROP ... IF EXISTS then CREATE). Writes no
-- rows; elects system scope first anyway, per the migrations README.
--
-- Lock cost: the inline foreign key takes SHARE ROW EXCLUSIVE on the existing
-- `organizations` table, which waits for any open org write and makes every
-- later org write wait behind it. lock_timeout bounds that wait: if a long
-- transaction holds `organizations`, this file fails after 5 s instead of
-- queueing org writes behind it, rolls back, and re-runs on the next start.
SELECT set_config('breeze.scope', 'system', true);
SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS wisp_operation_promotions (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id               uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  agent_id             uuid NOT NULL,
  op_key               text NOT NULL,
  promoting_intent_id  uuid NOT NULL UNIQUE,
  requested_by_user_id uuid NOT NULL,
  approved_by_user_id  uuid NOT NULL,
  promoted_at          timestamptz NOT NULL,
  revoked_at           timestamptz,
  revoked_by_user_id   uuid,
  revoked_via          text,
  revoked_reason       text,
  created_at           timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT wisp_operation_promotions_op_key_chk
    CHECK (char_length(op_key) BETWEEN 1 AND 200 AND op_key = 'manage_services:restart'),
  CONSTRAINT wisp_operation_promotions_distinct_people_chk
    CHECK (requested_by_user_id <> approved_by_user_id),
  CONSTRAINT wisp_operation_promotions_revoked_via_chk
    CHECK (revoked_via IS NULL OR revoked_via IN ('operator', 'org_merge')),
  CONSTRAINT wisp_operation_promotions_revoked_reason_chk
    CHECK (revoked_reason IS NULL OR char_length(revoked_reason) BETWEEN 1 AND 500),
  CONSTRAINT wisp_operation_promotions_revoke_shape_chk
    CHECK (
      (revoked_at IS NULL AND revoked_by_user_id IS NULL AND revoked_via IS NULL AND revoked_reason IS NULL)
      OR (revoked_at IS NOT NULL AND revoked_via IS NOT NULL AND revoked_reason IS NOT NULL
          AND (revoked_via <> 'operator' OR revoked_by_user_id IS NOT NULL))
    )
);

CREATE UNIQUE INDEX IF NOT EXISTS wisp_operation_promotions_one_active_uq
  ON wisp_operation_promotions (org_id, op_key)
  WHERE revoked_at IS NULL;

CREATE INDEX IF NOT EXISTS wisp_operation_promotions_org_op_promoted_idx
  ON wisp_operation_promotions (org_id, op_key, promoted_at DESC);

-- ---------------------------------------------------------------------------
-- RLS: enabled and forced in the creating file; one FOR ALL policy.
-- ---------------------------------------------------------------------------
ALTER TABLE wisp_operation_promotions ENABLE ROW LEVEL SECURITY;
ALTER TABLE wisp_operation_promotions FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS wisp_operation_promotions_isolation ON wisp_operation_promotions;
CREATE POLICY wisp_operation_promotions_isolation ON wisp_operation_promotions
  FOR ALL
  USING (public.breeze_current_scope() = 'system' OR public.breeze_has_org_access(org_id))
  WITH CHECK (public.breeze_current_scope() = 'system' OR public.breeze_has_org_access(org_id));

-- The API connects as the unprivileged app role. INSERT, UPDATE and DELETE
-- are narrowed to their writers by the guard below.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'breeze_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON wisp_operation_promotions TO breeze_app;
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- The guard: three writers, nothing else changes.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION wisp_operation_promotions_guard()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  v_system boolean := public.breeze_current_scope() = 'system';
BEGIN
  -- Only tenant erasure (system scope) deletes a promotion.
  IF TG_OP = 'DELETE' THEN
    IF NOT v_system THEN
      RAISE EXCEPTION 'wisp_operation_promotions: a promotion is deleted only with its tenant'
        USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    RETURN OLD;
  END IF;

  -- Only the promotion executor (system scope) grants, and a grant is born
  -- unrevoked.
  IF TG_OP = 'INSERT' THEN
    IF NOT v_system THEN
      RAISE EXCEPTION 'wisp_operation_promotions: only system scope grants a promotion'
        USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    IF NEW.revoked_at IS NOT NULL
       OR NEW.revoked_by_user_id IS NOT NULL
       OR NEW.revoked_via IS NOT NULL
       OR NEW.revoked_reason IS NOT NULL THEN
      RAISE EXCEPTION 'wisp_operation_promotions: a new promotion is not revoked'
        USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    RETURN NEW;
  END IF;

  -- UPDATE. A revoked promotion is final.
  IF OLD.revoked_at IS NOT NULL
     OR OLD.revoked_by_user_id IS NOT NULL
     OR OLD.revoked_via IS NOT NULL
     OR OLD.revoked_reason IS NOT NULL THEN
    RAISE EXCEPTION 'wisp_operation_promotions: a promotion is revoked once'
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;

  -- Only the four revoke columns change, and only by a revoke.
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.agent_id IS DISTINCT FROM OLD.agent_id
     OR NEW.op_key IS DISTINCT FROM OLD.op_key
     OR NEW.promoting_intent_id IS DISTINCT FROM OLD.promoting_intent_id
     OR NEW.requested_by_user_id IS DISTINCT FROM OLD.requested_by_user_id
     OR NEW.approved_by_user_id IS DISTINCT FROM OLD.approved_by_user_id
     OR NEW.promoted_at IS DISTINCT FROM OLD.promoted_at
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.revoked_at IS NULL THEN
    RAISE EXCEPTION 'wisp_operation_promotions: a promotion changes only by being revoked'
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;

  -- Outside system scope: an operator revoke by the signed-in person.
  IF NOT v_system THEN
    IF NEW.revoked_via IS DISTINCT FROM 'operator'
       OR NEW.revoked_by_user_id IS NULL
       OR NEW.revoked_by_user_id IS DISTINCT FROM public.breeze_current_user_id() THEN
      RAISE EXCEPTION 'wisp_operation_promotions: outside system scope only the signed-in person revokes, as an operator'
        USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    RETURN NEW;
  END IF;

  -- System scope: an operator revoke with its person, or an org merge.
  IF NOT ((NEW.revoked_via = 'operator' AND NEW.revoked_by_user_id IS NOT NULL)
          OR NEW.revoked_via = 'org_merge') THEN
    RAISE EXCEPTION 'wisp_operation_promotions: a system revoke is an operator revoke with its person or an org merge'
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS wisp_operation_promotions_guard ON wisp_operation_promotions;
CREATE TRIGGER wisp_operation_promotions_guard
  BEFORE INSERT OR UPDATE OR DELETE ON wisp_operation_promotions
  FOR EACH ROW
  EXECUTE FUNCTION wisp_operation_promotions_guard();
