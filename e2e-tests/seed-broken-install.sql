-- Isolated, idempotent fixture for patch-broken-install.spec.ts (#14132): one Windows device whose agent
-- can verify packages, with one open broken install (Zoom 6.3.9.1100 -> 6.4.1.1234, restore failed).
-- Re-running reopens the record, so the spec can run again.
DO $$
DECLARE
  v_org uuid;
  v_site uuid;
  v_device uuid := 'e2e14132-0000-4000-8000-000000000001';
  v_outcome uuid := 'e2e14132-0000-4000-8000-000000000002';
  v_record uuid := 'e2e14132-0000-4000-8000-000000000003';
  v_command uuid := 'e2e14132-0000-4000-8000-000000000004';
BEGIN
  PERFORM set_config('breeze.scope', 'system', true);
  -- One beforeAll per Playwright worker: serialize the seeds.
  PERFORM pg_advisory_xact_lock(hashtext('e2e-broken-install-seed'));
  SELECT o.id INTO v_org
    FROM organizations o JOIN users u ON u.partner_id = o.partner_id
   WHERE u.email = 'admin@breeze.local' AND o.name = 'Default Organization' LIMIT 1;
  IF v_org IS NULL THEN RAISE EXCEPTION 'seed: Default Organization missing'; END IF;
  SELECT id INTO v_site FROM sites WHERE org_id = v_org ORDER BY created_at, id LIMIT 1;
  IF v_site IS NULL THEN RAISE EXCEPTION 'seed: no site in Default Organization'; END IF;

  -- The agent version is the floor above which Repair and Re-check are offered.
  INSERT INTO devices (id, org_id, site_id, agent_id, hostname, display_name, os_type, os_version, architecture, agent_version, status, last_seen_at)
  VALUES (v_device, v_org, v_site, 'e2e-broken-install-agent', 'e2e-broken-install.local', 'E2E Broken Install Device',
          'windows', '11.0.22631', 'amd64', '999.0.0', 'online', NOW())
  ON CONFLICT (id) DO UPDATE SET status = 'online', last_seen_at = NOW(), agent_version = '999.0.0', updated_at = NOW();

  INSERT INTO patch_install_outcomes (id, org_id, device_id, kind, command_id, reported_by_command_id, source, package_id,
                                      from_version, expected_version, acted_version, outcome, bound)
  VALUES (v_outcome, v_org, v_device, 'install', v_command, v_command, 'winget', 'Zoom.Zoom',
          '6.3.9.1100', '6.4.1.1234', '6.4.1.1234', 'missing', true)
  ON CONFLICT (id) DO NOTHING;

  INSERT INTO device_broken_installs (id, org_id, device_id, source, package_id, status, from_version, failed_version,
                                      opened_outcome_id, restore_result, opened_at, closed_at, closed_by)
  VALUES (v_record, v_org, v_device, 'winget', 'Zoom.Zoom', 'open', '6.3.9.1100', '6.4.1.1234',
          v_outcome, 'failed', NOW(), NULL, NULL)
  ON CONFLICT (id) DO UPDATE SET status = 'open', closed_at = NULL, closed_by = NULL, restore_result = 'failed', opened_at = NOW();

  -- No agent answers in the stack, so the re-check of an earlier run still waits and a new one would be refused.
  DELETE FROM device_commands WHERE device_id = v_device;
END $$;
