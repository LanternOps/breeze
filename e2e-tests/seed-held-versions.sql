-- Isolated, idempotent fixture for patch-held-versions.spec.ts (#14134): one manual hold on a fake winget
-- package, and one update ring with both outcome switches on. Re-running restores both, so the spec can run again.
DO $$
DECLARE
  v_partner uuid;
  v_user uuid;
  v_ring uuid := 'e2e14134-0000-4000-8000-000000000001';
BEGIN
  PERFORM set_config('breeze.scope', 'system', true);
  -- One beforeAll per Playwright worker: serialize the seeds.
  PERFORM pg_advisory_xact_lock(hashtext('e2e-held-versions-seed'));
  SELECT u.partner_id, u.id INTO v_partner, v_user FROM users u WHERE u.email = 'admin@breeze.local' LIMIT 1;
  IF v_partner IS NULL THEN RAISE EXCEPTION 'seed: admin@breeze.local has no partner'; END IF;

  -- Clear any earlier hold (held or released) so the insert is the only row for this key.
  DELETE FROM patch_version_holds
   WHERE partner_id = v_partner AND source = 'winget' AND lower(package_id) = 'e2e.heldapp' AND lower(version) = '9.9.9';
  INSERT INTO patch_version_holds (partner_id, source, package_id, version, state, origin, reason_code, note, created_by)
  VALUES (v_partner, 'winget', 'E2E.HeldApp', '9.9.9', 'held', 'manual', 'manual', 'E2E seeded hold', v_user);

  INSERT INTO patch_policies (id, partner_id, kind, name, ring_order, hold_failing_versions, restore_previous_on_missing)
  VALUES (v_ring, v_partner, 'ring', 'E2E Outcome Ring', 0, true, true)
  ON CONFLICT (id) DO UPDATE SET hold_failing_versions = true, restore_previous_on_missing = true, updated_at = NOW();
END $$;
