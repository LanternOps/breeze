-- #12956 / Wisp autonomy ladder W01: the grant-level assessment autonomy level
-- (wave map C3). It says how far Wisp may act on what its assessments find:
-- 'record_only' < 'ask' < 'act_within_policy' < 'full_auto'. Default 'ask',
-- which is today's behaviour (every proposed fix becomes an approval card).
-- Stored like unattended reads (2027-01-22-120000):
--   * wisp_grant_revisions.ceiling_snapshot->>'assessmentAutonomy' is the
--     PINNED maximum. Only a step-up refresh writes it (W03); absent = 'ask'.
--   * wisp_grants.assessment_autonomy is the LIVE level, so lowering it takes
--     effect at the next decision.
-- Outside system scope, only the grantor changes the level. A partner admin's
-- brakes are pause and revoke, which already stop every path.
--
-- Writes no rows; elects system scope first anyway, per the migrations README.
SELECT set_config('breeze.scope', 'system', true);

ALTER TABLE wisp_grants ADD COLUMN IF NOT EXISTS assessment_autonomy text NOT NULL DEFAULT 'ask';

ALTER TABLE wisp_grants DROP CONSTRAINT IF EXISTS wisp_grants_assessment_autonomy_chk;
ALTER TABLE wisp_grants ADD CONSTRAINT wisp_grants_assessment_autonomy_chk
  CHECK (assessment_autonomy IN ('record_only','ask','act_within_policy','full_auto'));

-- ---------------------------------------------------------------------------
-- wisp_grants_update_guard — every rule from 2027-01-22-120000-wisp-grants-
-- unattended-reads.sql is unchanged; three are added, in the same pattern:
--   * a non-grantor may not change assessment_autonomy at all, in either
--     direction;
--   * a level above 'ask' requires the current revision's
--     ceiling_snapshot->>'assessmentAutonomy' to rank at least as high
--     (absent ranks as 'ask'), checked whenever the level rises or the pointer
--     moves. This one binds system scope too: no UPDATE raises the level past
--     its pin. (A system-scope INSERT is not checked; see the insert
--     guard.)
--   * a revision erased underneath (ON DELETE SET NULL of current_revision_id)
--     drops a level above 'ask' back to 'ask' rather than blocking the erasure.
-- Ranks compare with array_position over the ordered level list.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.wisp_grants_update_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  v_system boolean := public.breeze_current_scope() = 'system';
  v_status_changed boolean := NEW.status IS DISTINCT FROM OLD.status;
  v_levels text[] := ARRAY['record_only','ask','act_within_policy','full_auto'];
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.partner_id IS DISTINCT FROM OLD.partner_id
     OR NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.grantor_user_id IS DISTINCT FROM OLD.grantor_user_id
     OR NEW.grantee IS DISTINCT FROM OLD.grantee
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'wisp_grants: ownership columns are immutable';
  END IF;

  IF OLD.status IN ('revoked','expired') AND v_status_changed THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'wisp_grants: a revoked or expired grant cannot change status';
  END IF;

  IF NOT v_system THEN
    IF NOT v_status_changed
       AND (NEW.paused_reason IS DISTINCT FROM OLD.paused_reason
            OR NEW.paused_at IS DISTINCT FROM OLD.paused_at
            OR NEW.revoked_at IS DISTINCT FROM OLD.revoked_at
            -- revoked_by_user_id may only fall to NULL (ON DELETE SET NULL of the revoker).
            OR (NEW.revoked_by_user_id IS DISTINCT FROM OLD.revoked_by_user_id AND NEW.revoked_by_user_id IS NOT NULL)) THEN
      RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'wisp_grants: pause/revoke stamps change only with a status change';
    END IF;

    IF OLD.status = 'paused' AND NEW.status = 'active' AND OLD.paused_reason IS DISTINCT FROM 'user_paused' THEN
      RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'wisp_grants: only a user pause can be resumed by a user';
    END IF;

    IF public.breeze_current_user_id() IS DISTINCT FROM OLD.grantor_user_id THEN
      IF NEW.current_revision_id IS DISTINCT FROM OLD.current_revision_id
         OR NEW.expires_at IS DISTINCT FROM OLD.expires_at
         OR (v_status_changed AND NEW.status NOT IN ('paused','revoked'))
         OR (v_status_changed AND NEW.status = 'paused' AND OLD.status <> 'active') THEN
        RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'wisp_grants: a partner admin may only pause, revoke, or change budget/tick';
      END IF;
      IF NEW.unattended_reads IS DISTINCT FROM OLD.unattended_reads THEN
        RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'wisp_grants: only the grantor can change unattended_reads';
      END IF;
      IF NEW.assessment_autonomy IS DISTINCT FROM OLD.assessment_autonomy THEN
        RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'wisp_grants: only the grantor can change assessment_autonomy';
      END IF;
    END IF;
  END IF;

  IF NEW.current_revision_id IS NULL AND OLD.current_revision_id IS NOT NULL THEN
    NEW.unattended_reads := false;
    IF array_position(v_levels, NEW.assessment_autonomy) > array_position(v_levels, 'ask') THEN
      NEW.assessment_autonomy := 'ask';
    END IF;
  END IF;

  IF NEW.unattended_reads
     AND (NOT OLD.unattended_reads OR NEW.current_revision_id IS DISTINCT FROM OLD.current_revision_id)
     AND NOT EXISTS (
       SELECT 1 FROM public.wisp_grant_revisions r
        WHERE r.id = NEW.current_revision_id
          AND r.grant_id = NEW.id
          AND r.ceiling_snapshot->>'unattendedReads' = 'true'
     ) THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'wisp_grants: unattended_reads requires a current revision that pins it';
  END IF;

  -- An unknown pin value ranks NULL and so never satisfies the check (fails closed).
  IF array_position(v_levels, NEW.assessment_autonomy) > array_position(v_levels, 'ask')
     AND (array_position(v_levels, NEW.assessment_autonomy) > array_position(v_levels, OLD.assessment_autonomy)
          OR NEW.current_revision_id IS DISTINCT FROM OLD.current_revision_id)
     AND NOT EXISTS (
       SELECT 1 FROM public.wisp_grant_revisions r
        WHERE r.id = NEW.current_revision_id
          AND r.grant_id = NEW.id
          AND array_position(v_levels, COALESCE(r.ceiling_snapshot->>'assessmentAutonomy', 'ask'))
              >= array_position(v_levels, NEW.assessment_autonomy)
     ) THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'wisp_grants: assessment_autonomy above ask requires a current revision that pins it';
  END IF;

  NEW.updated_at := now();
  RETURN NEW;
END $$;

-- A grant is born with the switch off: turning it on is always a later,
-- step-up-bound refresh of a revision that already exists. Likewise a new
-- grant starts at 'ask' or 'record_only' outside system scope: a higher level
-- needs a revision that pins it, which a new grant does not have yet.
CREATE OR REPLACE FUNCTION public.wisp_grants_insert_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.unattended_reads AND public.breeze_current_scope() <> 'system' THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'wisp_grants: a new grant starts with unattended_reads off';
  END IF;
  IF NEW.assessment_autonomy NOT IN ('record_only','ask') AND public.breeze_current_scope() <> 'system' THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'wisp_grants: a new grant starts at ask or record_only';
  END IF;
  RETURN NEW;
END $$;
