-- Third-party patch version holds (#14129, wave W3a #14133). Plan contract C7; spec §8.1, §8.2, §8.5.
--
--   patch_version_holds          "do not install version V of package P" for every org under a
--                                partner. One row per (partner, provider, package, version); a
--                                `released` row is how a partner releases (or overrules) a hold.
--   breeze_patch_held_versions() the one SQL reader for enforcement (eligibility, every install
--                                creator, delivery re-check).
--   patch_policies               two update-ring switches, both default on, also for existing rings.
--
-- RLS shape 3 (partner axis), not org-XOR-partner: a hold gates ring approvals, and rings and
-- patch_approvals are partner-axis; an org-level hold would have nothing to evaluate it (spec §8.2).
-- The four breeze_partner_isolation_* policies (2026-06-27-b-patch-approvals-partner-scope.sql) plus
-- the separate, SELECT-only own-partner branch (2026-11-13-140000-patch-partner-axis-own-partner-select.sql),
-- so an org-scoped user sees that a version is held but can never write one. The own-partner branch
-- is never appended to a FOR ALL policy.
--
-- No org_id column, so no org cascade, merge or export-policy registration applies; the partner FK
-- cascades on partner deletion. `source` is the provider (`winget`), never `patches.source`
-- (`third_party`). Package ids and versions match the shared validators
-- (packages/shared/src/validators/patchOutcome.ts). Identity is case-insensitive (winget ids are),
-- so uniqueness is on lower(package_id), lower(version): a writer upserts with
-- ON CONFLICT (partner_id, source, lower(package_id), lower(version)).
--
-- breeze_patch_held_versions is SECURITY DEFINER because the delivery re-check runs in the agent's
-- org context, which cannot read partner rows (plan P4). It answers only a caller that has access to
-- the org (breeze_has_org_access, true for system scope), checked with the CALLER's settings before
-- it elects system scope for its own read. The election is transaction-local and restored before
-- returning; an error aborts the (sub)transaction, which reverts it. This wave returns partner holds
-- only; W4a replaces the body to add instance advisories.
--
-- This file writes no rows; the scope election keeps it safe to replay raw.

SELECT set_config('breeze.scope', 'system', true);

-- ---------------------------------------------------------------------------
-- 1. patch_version_holds
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS patch_version_holds (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  partner_id       uuid NOT NULL REFERENCES partners(id) ON DELETE CASCADE,
  source           text NOT NULL,
  package_id       text NOT NULL,
  version          text NOT NULL,
  state            text NOT NULL DEFAULT 'held',
  origin           text NOT NULL,
  reason_code      text NOT NULL,
  -- Distinct devices that evidenced the hold, across every org under the partner (automatic holds).
  damaged_devices  integer NOT NULL DEFAULT 0,
  failed_devices   integer NOT NULL DEFAULT 0,
  -- Written by a technician on a manual hold, never by a device.
  note             text,
  created_by       uuid REFERENCES users(id) ON DELETE SET NULL,
  released_by      uuid REFERENCES users(id) ON DELETE SET NULL,
  released_at      timestamptz,
  -- NULL = until released (manual holds).
  expires_at       timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT patch_version_holds_state_chk CHECK (state IN ('held', 'released')),
  CONSTRAINT patch_version_holds_origin_chk CHECK (origin IN ('auto', 'manual')),
  CONSTRAINT patch_version_holds_reason_code_chk
    CHECK (reason_code IN ('removes_app', 'fails_to_install', 'manual')),
  CONSTRAINT patch_version_holds_source_chk CHECK (source IN ('winget')),
  CONSTRAINT patch_version_holds_package_id_chk
    CHECK (package_id ~ '^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$'),
  CONSTRAINT patch_version_holds_version_chk
    CHECK (version ~ '^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$'),
  CONSTRAINT patch_version_holds_counts_chk CHECK (damaged_devices >= 0 AND failed_devices >= 0),
  CONSTRAINT patch_version_holds_note_chk CHECK (note IS NULL OR char_length(note) <= 200),
  -- Released exactly when a release time is recorded.
  CONSTRAINT patch_version_holds_released_shape_chk CHECK ((state = 'released') = (released_at IS NOT NULL))
);

CREATE UNIQUE INDEX IF NOT EXISTS patch_version_holds_key_uidx
  ON patch_version_holds (partner_id, source, lower(package_id), lower(version));

ALTER TABLE patch_version_holds ENABLE ROW LEVEL SECURITY;
ALTER TABLE patch_version_holds FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS breeze_partner_isolation_select ON patch_version_holds;
DROP POLICY IF EXISTS breeze_partner_isolation_insert ON patch_version_holds;
DROP POLICY IF EXISTS breeze_partner_isolation_update ON patch_version_holds;
DROP POLICY IF EXISTS breeze_partner_isolation_delete ON patch_version_holds;
CREATE POLICY breeze_partner_isolation_select ON patch_version_holds
  FOR SELECT USING (public.breeze_has_partner_access(partner_id));
CREATE POLICY breeze_partner_isolation_insert ON patch_version_holds
  FOR INSERT WITH CHECK (public.breeze_has_partner_access(partner_id));
CREATE POLICY breeze_partner_isolation_update ON patch_version_holds
  FOR UPDATE USING (public.breeze_has_partner_access(partner_id))
  WITH CHECK (public.breeze_has_partner_access(partner_id));
CREATE POLICY breeze_partner_isolation_delete ON patch_version_holds
  FOR DELETE USING (public.breeze_has_partner_access(partner_id));

-- Additive, SELECT-only: an org-scoped session (accessible_partner_ids = []) reads its own MSP's
-- holds; writes stay on breeze_has_partner_access.
DROP POLICY IF EXISTS breeze_own_partner_select ON patch_version_holds;
CREATE POLICY breeze_own_partner_select ON patch_version_holds
  FOR SELECT
  USING (partner_id = public.breeze_current_partner_id());

-- ---------------------------------------------------------------------------
-- 2. breeze_patch_held_versions (contract C7, partner holds only)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.breeze_patch_held_versions(
  p_org_id uuid,
  p_source text,
  p_package_ids text[],
  p_include_automatic boolean
)
RETURNS TABLE (package_id text, version text, origin text, reason_code text, expires_at timestamptz)
LANGUAGE plpgsql
-- VOLATILE, not STABLE: the body sets a configuration value.
VOLATILE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  _prev_scope text := current_setting('breeze.scope', true);
BEGIN
  -- The caller's own access, judged before the election below.
  IF p_org_id IS NULL OR NOT public.breeze_has_org_access(p_org_id) THEN
    RETURN;
  END IF;
  IF p_package_ids IS NULL OR cardinality(p_package_ids) = 0 THEN
    RETURN;
  END IF;

  PERFORM set_config('breeze.scope', 'system', true);
  RETURN QUERY
    SELECT h.package_id, h.version, h.origin, h.reason_code, h.expires_at
    FROM public.organizations o
    JOIN public.patch_version_holds h ON h.partner_id = o.partner_id
    WHERE o.id = p_org_id
      AND h.source = p_source
      AND lower(h.package_id) IN (SELECT lower(x) FROM unnest(p_package_ids) AS x)
      AND h.state = 'held'
      AND (h.expires_at IS NULL OR h.expires_at > now())
      AND (h.origin = 'manual' OR COALESCE(p_include_automatic, false));
  PERFORM set_config('breeze.scope', COALESCE(_prev_scope, ''), true);
END;
$$;

REVOKE ALL ON FUNCTION public.breeze_patch_held_versions(uuid, text, text[], boolean) FROM PUBLIC;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'breeze_app') THEN
    GRANT EXECUTE ON FUNCTION public.breeze_patch_held_versions(uuid, text, text[], boolean) TO breeze_app;
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 3. Update-ring switches (spec §8.5). DDL only; existing rings read true.
-- ---------------------------------------------------------------------------
ALTER TABLE patch_policies
  ADD COLUMN IF NOT EXISTS hold_failing_versions boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS restore_previous_on_missing boolean NOT NULL DEFAULT true;
