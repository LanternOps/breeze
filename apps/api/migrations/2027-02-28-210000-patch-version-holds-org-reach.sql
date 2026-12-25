-- How far an automatic version hold reaches (#14129, follows 2027-02-23-100300 and 2027-02-24-100300).
--
-- limited_to_org_id  NULL: the hold applies to every org under the partner (manual holds, and
--                    automatic ones that devices of two or more orgs evidenced).
--                    Set: it applies to that org only, whose devices alone evidenced it.
--
-- The key stays (partner, provider, package, version): one row, whose reach grows. It is not the
-- row's tenancy (that is partner_id), so no org cascade, merge or export registration applies. The
-- FK deletes a limited hold with its org; SET NULL would open it to every org. An org merge moves a
-- limited hold with the outcomes that evidenced it (orgMergeCustomExecutors.ts).
--
-- A partner user limited to some orgs passes the partner policies of this table, as for every
-- partner-axis table; the route that lists holds leaves out those limited to an org they cannot reach.
--
-- No rows are written; the scope election keeps the file safe to replay raw.

SELECT set_config('breeze.scope', 'system', true);

ALTER TABLE patch_version_holds
  ADD COLUMN IF NOT EXISTS limited_to_org_id uuid REFERENCES organizations(id) ON DELETE CASCADE;

-- The FK's referencing side, read when an org is deleted.
CREATE INDEX IF NOT EXISTS patch_version_holds_limited_org_idx
  ON patch_version_holds (limited_to_org_id) WHERE limited_to_org_id IS NOT NULL;

-- Only an automatic hold is limited: a technician's hold or release speaks for every org.
ALTER TABLE patch_version_holds DROP CONSTRAINT IF EXISTS patch_version_holds_limited_org_chk;
ALTER TABLE patch_version_holds ADD CONSTRAINT patch_version_holds_limited_org_chk
  CHECK (limited_to_org_id IS NULL OR (state = 'held' AND origin = 'auto'));

-- An org-scoped session reads its partner's holds, except those limited to another org.
DROP POLICY IF EXISTS breeze_own_partner_select ON patch_version_holds;
CREATE POLICY breeze_own_partner_select ON patch_version_holds
  FOR SELECT
  USING (
    partner_id = public.breeze_current_partner_id()
    AND (limited_to_org_id IS NULL OR public.breeze_has_org_access(limited_to_org_id))
  );

-- The one reader for enforcement: as in 2027-02-24-100300, plus the reach of a hold.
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
  SELECT h.package_id, h.version, h.origin, h.reason_code, h.expires_at
  FROM public.organizations o
  JOIN public.patch_version_holds h ON h.partner_id = o.partner_id
  -- The caller's own access to the org gates everything else.
  WHERE p_org_id IS NOT NULL
    AND public.breeze_has_org_access(p_org_id)
    AND o.id = p_org_id
    AND (h.limited_to_org_id IS NULL OR h.limited_to_org_id = o.id)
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
