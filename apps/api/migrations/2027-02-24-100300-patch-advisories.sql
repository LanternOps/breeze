-- Instance advisories for third-party patch versions (#14129, wave W4a #14135). Plan W4a Task 1,
-- contract C7; spec §9, §11, §13.
--
--   patch_advisories             "version V of package P is doing damage on several partners'
--                                devices", computed by the patch-advisory-aggregator job from bound
--                                install outcomes. Created as `candidate` (shadow: platform admins
--                                only, enforced nowhere); only `active`, unexpired rows are enforced.
--   breeze_patch_held_versions() replaced to add the advisory branch. Same signature, SECURITY
--                                DEFINER, pinned search_path, breeze_has_org_access gate, and it
--                                still changes no tenant setting.
--   patch_install_outcomes       one partial index for the aggregator's window scan.
--
-- Instance-level: no org_id and no partner_id, so no org cascade, merge or export-policy
-- registration applies (listed in INTENTIONAL_UNSCOPED in rls-coverage). A row holds only a public
-- winget package id (the aggregator requires it in winget_package_index), a version, a severity and
-- a failure class: no counts, no tenant identity, no device text. Package ids and versions match
-- the shared validators (packages/shared/src/validators/patchOutcome.ts). Identity is
-- case-insensitive, like patch_version_holds.
--
-- RLS: any context may SELECT `active` and `withdrawn` rows; `candidate` and `expired` rows and
-- every write are system-only. No policy is declared TO a role, so a SECURITY DEFINER owner that is
-- not exempt from RLS reads the same rows its caller can.
--
-- The resolver returns an advisory only when automatic holds are asked for (an advisory is an
-- automatic hold that comes from the instance), only while it is `active` and unexpired, and never
-- when the org's partner has a `released` row for the same package and version (case-insensitive).
-- The released check reads patch_version_holds with the caller's settings when the owner is subject
-- to RLS; every enforcement caller can read its own partner's rows (system scope, partner access,
-- or the SELECT-only own-partner branch).
--
-- This file writes no rows; the scope election keeps it safe to replay raw.

SELECT set_config('breeze.scope', 'system', true);

-- ---------------------------------------------------------------------------
-- 1. patch_advisories
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS patch_advisories (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  origin             text NOT NULL,
  source             text NOT NULL,
  package_id         text NOT NULL,
  version            text NOT NULL,
  severity           text NOT NULL,
  failure_class      text,
  state              text NOT NULL DEFAULT 'candidate',
  first_flagged_at   timestamptz NOT NULL DEFAULT now(),
  activated_at       timestamptz,
  expires_at         timestamptz NOT NULL,
  -- The last withdrawal; kept when new evidence brings the row back as a candidate.
  withdrawn_at       timestamptz,
  withdrawal_reason  text,
  publish_state      text NOT NULL DEFAULT 'none',
  reviewed_by        uuid REFERENCES users(id) ON DELETE SET NULL,
  feed_id            text,
  feed_revision      integer,
  content_hash       text,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT patch_advisories_origin_chk CHECK (origin IN ('instance', 'feed')),
  CONSTRAINT patch_advisories_source_chk CHECK (source IN ('winget')),
  CONSTRAINT patch_advisories_severity_chk CHECK (severity IN ('removes_app', 'fails_to_install')),
  CONSTRAINT patch_advisories_state_chk CHECK (state IN ('candidate', 'active', 'withdrawn', 'expired')),
  CONSTRAINT patch_advisories_publish_state_chk CHECK (publish_state IN ('none', 'approved')),
  CONSTRAINT patch_advisories_failure_class_chk CHECK (failure_class IS NULL OR failure_class IN (
    'installer_failed', 'hash_mismatch', 'download_failed', 'no_applicable_installer', 'disk_full',
    'network', 'app_in_use', 'pending_reboot', 'blocked_by_policy', 'timed_out', 'unknown')),
  CONSTRAINT patch_advisories_package_id_chk
    CHECK (package_id ~ '^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$'),
  CONSTRAINT patch_advisories_version_chk
    CHECK (version ~ '^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$'),
  CONSTRAINT patch_advisories_withdrawal_reason_chk
    CHECK (withdrawal_reason IS NULL OR char_length(withdrawal_reason) <= 500),
  -- An active row records when it was activated; a withdrawn row when and why.
  CONSTRAINT patch_advisories_active_shape_chk CHECK (state <> 'active' OR activated_at IS NOT NULL),
  CONSTRAINT patch_advisories_withdrawn_shape_chk
    CHECK (state <> 'withdrawn' OR (withdrawn_at IS NOT NULL AND withdrawal_reason IS NOT NULL))
);

CREATE UNIQUE INDEX IF NOT EXISTS patch_advisories_key_uidx
  ON patch_advisories (source, lower(package_id), lower(version));
CREATE INDEX IF NOT EXISTS patch_advisories_state_expires_idx
  ON patch_advisories (state, expires_at);
CREATE INDEX IF NOT EXISTS patch_advisories_reviewed_by_idx
  ON patch_advisories (reviewed_by);

ALTER TABLE patch_advisories ENABLE ROW LEVEL SECURITY;
ALTER TABLE patch_advisories FORCE ROW LEVEL SECURITY;

-- Read: enforcement reads active rows from every context (including the agent's claim context);
-- a withdrawn row is readable so a tenant can be told an advisory no longer applies. Candidates
-- and expired rows stay with system scope (the aggregator and the platform review page).
DROP POLICY IF EXISTS patch_advisories_read ON patch_advisories;
CREATE POLICY patch_advisories_read ON patch_advisories
  FOR SELECT
  USING (state IN ('active', 'withdrawn') OR current_setting('breeze.scope', true) = 'system');

-- Writes are system-context only (the aggregator and the platform-admin routes). Same shape as
-- winget_package_index_system_write.
DROP POLICY IF EXISTS patch_advisories_system_write ON patch_advisories;
CREATE POLICY patch_advisories_system_write ON patch_advisories
  FOR ALL
  USING (current_setting('breeze.scope', true) = 'system')
  WITH CHECK (current_setting('breeze.scope', true) = 'system');

-- ---------------------------------------------------------------------------
-- 2. The aggregator's evidence scan: bound install rows in a recent window, across every org.
-- patch_install_outcomes is new and unreleased (2027-02-22-100300), so a plain CREATE INDEX is cheap.
-- ---------------------------------------------------------------------------
CREATE INDEX IF NOT EXISTS patch_install_outcomes_bound_install_created_idx
  ON patch_install_outcomes (created_at)
  WHERE kind = 'install' AND bound;

-- ---------------------------------------------------------------------------
-- 3. breeze_patch_held_versions (contract C7, partner holds + instance advisories)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.breeze_patch_held_versions(
  p_org_id uuid,
  p_source text,
  p_package_ids text[],
  p_include_automatic boolean
)
RETURNS TABLE (package_id text, version text, origin text, reason_code text, expires_at timestamptz)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  -- The org's partner's own holds (unchanged from 2027-02-23-100300-patch-version-holds.sql).
  SELECT h.package_id, h.version, h.origin, h.reason_code, h.expires_at
  FROM public.organizations o
  JOIN public.patch_version_holds h ON h.partner_id = o.partner_id
  -- The caller's own access to the org gates everything else.
  WHERE p_org_id IS NOT NULL
    AND public.breeze_has_org_access(p_org_id)
    AND o.id = p_org_id
    AND h.source = p_source
    AND lower(h.package_id) IN (SELECT lower(x) FROM unnest(p_package_ids) AS x)
    AND h.state = 'held'
    AND (h.expires_at IS NULL OR h.expires_at > now())
    AND (h.origin = 'manual' OR COALESCE(p_include_automatic, false))
  UNION ALL
  -- Instance advisories: automatic, so only when asked for; active and unexpired only; never one
  -- the org's partner has released.
  SELECT a.package_id, a.version, 'advisory'::text, a.severity, a.expires_at
  FROM public.organizations o
  JOIN public.patch_advisories a ON a.source = p_source
  WHERE p_org_id IS NOT NULL
    AND public.breeze_has_org_access(p_org_id)
    AND o.id = p_org_id
    AND COALESCE(p_include_automatic, false)
    AND lower(a.package_id) IN (SELECT lower(x) FROM unnest(p_package_ids) AS x)
    AND a.state = 'active'
    AND a.expires_at > now()
    AND NOT EXISTS (
      SELECT 1
      FROM public.patch_version_holds r
      WHERE r.partner_id = o.partner_id
        AND r.source = a.source
        AND lower(r.package_id) = lower(a.package_id)
        AND lower(r.version) = lower(a.version)
        AND r.state = 'released'
    );
$$;

REVOKE ALL ON FUNCTION public.breeze_patch_held_versions(uuid, text, text[], boolean) FROM PUBLIC;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'breeze_app') THEN
    GRANT EXECUTE ON FUNCTION public.breeze_patch_held_versions(uuid, text, text[], boolean) TO breeze_app;
  END IF;
END $$;
