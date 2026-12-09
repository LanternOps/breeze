-- E2E test fixtures for fresh-DB runs (raw-SQL fallback).
--
-- PREFER the app-layer seed: `pnpm --filter @breeze/api db:seed:e2e`
-- (apps/api/src/db/seedE2eFixtures.ts). It runs through Drizzle inside
-- withSystemDbAccessContext, so it works anywhere the API can reach the DB —
-- not just where a `breeze-postgres` container happens to be named — and is
-- kept in sync with the schema by the type-checker. This SQL file is retained
-- only as a zero-dependency fallback for psql-only environments.
--
-- Run via:
--   docker exec -i breeze-postgres psql -U breeze -d breeze < e2e-tests/seed-fixtures.sql
--
-- Idempotent: safe to re-run. Inserts the minimum data the YAML test
-- suite under e2e-tests/tests/ assumes already exists. Pure SQL via
-- the breeze superuser — bypasses the API, so RLS / business
-- validation are NOT exercised. That's fine for fixture setup.
--
-- Tracks issue #518.

DO $$
DECLARE
  v_org_id UUID;
  v_site_id UUID;
  v_user_id UUID;
  v_portal_user_id UUID;
  v_macos_device_id  UUID := '42fc7de0-48f5-48f2-846b-6dd95924baf9';
  v_windows_device_id UUID := 'e65460f3-413c-4599-a9a6-90ee71bbc4ff';
  v_baseline_win UUID;
  v_baseline_mac UUID;
  v_backup_config UUID;
  v_patch_critical UUID;
  v_patch_important UUID;
  v_patch_moderate UUID;
  v_vuln_critical UUID;
  -- Hash of BreezeOrg123! (scripts/dev/wt-stack/orgUsers.ts), made with
  -- apps/api/src/services/password.ts; plaintext is never stored.
  v_org_user_hash TEXT := '$argon2id$v=19$m=65536,p=4,t=3$DXatdcYD9PHNZxIyvotUGQ$7YOGSTTUgzoEZbR0XropAOSc24RfSU85JKRBBM9+XsU';
  v_org_user RECORD;
  v_org_user_id UUID;
BEGIN
  SELECT o.id INTO v_org_id
  FROM organizations o
  WHERE EXISTS (SELECT 1 FROM sites s WHERE s.org_id = o.id)
  ORDER BY o.created_at
  LIMIT 1;
  IF v_org_id IS NULL THEN
    RAISE NOTICE 'No organization found — run autoMigrate seed first.';
    RETURN;
  END IF;

  SELECT id INTO v_site_id FROM sites WHERE org_id = v_org_id LIMIT 1;
  IF v_site_id IS NULL THEN
    RAISE NOTICE 'No site found — run autoMigrate seed first.';
    RETURN;
  END IF;

  SELECT id INTO v_user_id FROM users WHERE email = 'admin@breeze.local' LIMIT 1;

  -- ───────────────────────────────────────────────────────────────────
  -- Mark admin setup complete so the setup wizard is skipped on login.
  -- userRequiresSetup() returns true for admin@breeze.local when
  -- setup_completed_at IS NULL, redirecting to /setup and breaking E2E.
  -- ───────────────────────────────────────────────────────────────────
  IF v_user_id IS NOT NULL THEN
    UPDATE users
    SET setup_completed_at = NOW(),
        preferences = preferences - 'bootstrapSetupRequired'
    WHERE id = v_user_id AND setup_completed_at IS NULL;
  END IF;

  -- ───────────────────────────────────────────────────────────────────
  -- Customer portal visibility + report self-service
  -- Password hash generated with apps/api/src/services/password.ts for
  -- E2E_PORTAL_PASSWORD's default, PortalTest123!; plaintext is never stored.
  -- ───────────────────────────────────────────────────────────────────
  SELECT id INTO v_portal_user_id
  FROM portal_users
  WHERE org_id = v_org_id AND email = 'portal@breeze.local'
  ORDER BY created_at
  LIMIT 1;

  IF v_portal_user_id IS NULL THEN
    INSERT INTO portal_users (
      org_id,
      email,
      name,
      password_hash,
      auth_method,
      status,
      browser_access
    ) VALUES (
      v_org_id,
      'portal@breeze.local',
      'E2E Portal Customer',
      '$argon2id$v=19$m=65536,p=4,t=3$q5hKTRQYCXO6bbaMerNeMA$khldmE+NStz0U5xbEZGHFtSp7MVJ8eVmiGMZ0gAj5oE',
      'password',
      'active',
      'granted'
    )
    RETURNING id INTO v_portal_user_id;
  ELSE
    UPDATE portal_users
    SET name = 'E2E Portal Customer',
        password_hash = '$argon2id$v=19$m=65536,p=4,t=3$q5hKTRQYCXO6bbaMerNeMA$khldmE+NStz0U5xbEZGHFtSp7MVJ8eVmiGMZ0gAj5oE',
        auth_method = 'password',
        status = 'active',
        updated_at = NOW()
    WHERE id = v_portal_user_id;
  END IF;

  -- enable_dashboard is opt-in (column default false), so the Dashboard nav
  -- entry and /dashboard page only exist for this org because it is set here.
  -- enable_self_service stays false on purpose: portal-visibility.spec.ts
  -- asserts the Devices nav entry is absent, which is the fail-open flag's
  -- only negative case. (Note for portal-lifecycle.spec.ts: this means the
  -- lifecycle plan table's device row link cannot be click-through-tested
  -- end to end against this org without breaking that negative case — the
  -- spec asserts the link's href instead. A second self-service-enabled org
  -- fixture would be needed for full click-through coverage.)
  -- enable_lifecycle is this wave's own flag (2026-10-16-181500), read
  -- alongside enable_reports by /reports/lifecycle's narrower mount.
  INSERT INTO portal_branding (
    org_id,
    enable_dashboard,
    enable_reports,
    enable_lifecycle,
    enable_self_service
  ) VALUES (
    v_org_id,
    true,
    true,
    true,
    false
  )
  ON CONFLICT (org_id) DO UPDATE
    SET enable_dashboard = EXCLUDED.enable_dashboard,
        enable_reports = EXCLUDED.enable_reports,
        enable_lifecycle = EXCLUDED.enable_lifecycle,
        enable_self_service = EXCLUDED.enable_self_service,
        updated_at = NOW();

  IF v_user_id IS NOT NULL THEN
    INSERT INTO reports (
      org_id,
      name,
      type,
      config,
      schedule,
      format,
      created_by,
      execution_scope_version,
      execution_scope_kind,
      execution_scope_site_ids,
      execution_scope_user_id,
      execution_scope_fingerprint,
      execution_scope_captured_at,
      execution_scope_principal_kind,
      portal_self_service
    ) VALUES
      (
        v_org_id,
        'Customer portal — Executive summary',
        'executive_summary',
        '{"dateRange":{"preset":"last_30_days"},"filters":{"siteIds":[]}}'::jsonb,
        'one_time',
        'pdf',
        v_user_id,
        1,
        'unrestricted',
        NULL,
        v_user_id,
        encode(
          sha256(convert_to(
            '{"version":1,"kind":"unrestricted","orgId":"' || v_org_id::text || '"}',
            'UTF8'
          )),
          'hex'
        ),
        NOW(),
        'user',
        true
      ),
      (
        v_org_id,
        'Customer portal — Security & compliance posture',
        'security_compliance_posture',
        '{"dateRange":{"preset":"last_30_days"},"sites":[],"windowDays":30,"minPasswordLength":8,"maxLocalAdmins":2,"maxAvDefinitionsAgeDays":7,"maxSecurityStatusAgeDays":30,"includeCis":true,"backupRequired":true}'::jsonb,
        'one_time',
        'pdf',
        v_user_id,
        1,
        'unrestricted',
        NULL,
        v_user_id,
        encode(
          sha256(convert_to(
            '{"version":1,"kind":"unrestricted","orgId":"' || v_org_id::text || '"}',
            'UTF8'
          )),
          'hex'
        ),
        NOW(),
        'user',
        true
      ),
      (
        v_org_id,
        'Customer portal — Hardware lifecycle',
        'hardware_lifecycle',
        '{}'::jsonb,
        'one_time',
        'pdf',
        v_user_id,
        1,
        'unrestricted',
        NULL,
        v_user_id,
        encode(
          sha256(convert_to(
            '{"version":1,"kind":"unrestricted","orgId":"' || v_org_id::text || '"}',
            'UTF8'
          )),
          'hex'
        ),
        NOW(),
        'user',
        true
      )
    ON CONFLICT (org_id, type) WHERE portal_self_service = true
    DO UPDATE SET
      name = EXCLUDED.name,
      config = EXCLUDED.config,
      format = EXCLUDED.format,
      execution_scope_version = EXCLUDED.execution_scope_version,
      execution_scope_kind = EXCLUDED.execution_scope_kind,
      execution_scope_site_ids = EXCLUDED.execution_scope_site_ids,
      execution_scope_user_id = EXCLUDED.execution_scope_user_id,
      execution_scope_fingerprint = EXCLUDED.execution_scope_fingerprint,
      execution_scope_captured_at = EXCLUDED.execution_scope_captured_at,
      execution_scope_principal_kind = EXCLUDED.execution_scope_principal_kind,
      updated_at = NOW();
  END IF;

  -- ───────────────────────────────────────────────────────────────────
  -- Devices
  -- Purchase dates give portal-lifecycle.spec.ts a lifecycle-plan-eligible
  -- row for each device (the report computes replaceBy from purchase_date +
  -- the default replace-age; nothing else in the e2e suite reads these).
  -- ───────────────────────────────────────────────────────────────────
  INSERT INTO devices (id, org_id, site_id, agent_id, hostname, display_name, os_type, os_version, architecture, agent_version, status, last_seen_at, purchase_date, purchase_date_source)
  VALUES
    (v_macos_device_id,   v_org_id, v_site_id, 'e2e-macos-agent',   'e2e-macos.local',   'E2E macOS Test Device',   'macos',   '14.5',         'arm64', '0.63.0', 'online', NOW(), '2019-04-01', 'manual'),
    (v_windows_device_id, v_org_id, v_site_id, 'e2e-windows-agent', 'e2e-windows.local', 'E2E Windows Test Device', 'windows', '11.0.22631',   'amd64', '0.63.0', 'online', NOW(), '2023-01-15', 'vendor')
  ON CONFLICT (id) DO UPDATE
    SET status = 'online', last_seen_at = NOW(), updated_at = NOW(),
        purchase_date = EXCLUDED.purchase_date, purchase_date_source = EXCLUDED.purchase_date_source;

  -- ───────────────────────────────────────────────────────────────────
  -- Device groups
  -- ───────────────────────────────────────────────────────────────────
  INSERT INTO device_groups (org_id, site_id, name, type)
  SELECT v_org_id, v_site_id, 'E2E All Test Devices', 'static'
  WHERE NOT EXISTS (SELECT 1 FROM device_groups WHERE org_id = v_org_id AND name = 'E2E All Test Devices');

  -- ───────────────────────────────────────────────────────────────────
  -- Alerts
  -- ───────────────────────────────────────────────────────────────────
  INSERT INTO alerts (org_id, device_id, severity, status, title, message, triggered_at)
  SELECT v_org_id, v_macos_device_id, 'medium', 'active', 'E2E fixture: high CPU', 'Synthetic alert for e2e suite.', NOW()
  WHERE NOT EXISTS (SELECT 1 FROM alerts WHERE device_id = v_macos_device_id AND title = 'E2E fixture: high CPU');

  INSERT INTO alerts (org_id, device_id, severity, status, title, message, triggered_at)
  SELECT v_org_id, v_windows_device_id, 'critical', 'active', 'E2E fixture: disk full', 'Synthetic alert for e2e suite.', NOW()
  WHERE NOT EXISTS (SELECT 1 FROM alerts WHERE device_id = v_windows_device_id AND title = 'E2E fixture: disk full');

  -- ───────────────────────────────────────────────────────────────────
  -- Audit log seed
  -- ───────────────────────────────────────────────────────────────────
  INSERT INTO audit_logs (org_id, actor_type, actor_id, action, resource_type, resource_id, result, ip_address)
  SELECT v_org_id, 'user', v_user_id, 'e2e.fixture.seeded', 'system', v_org_id, 'success', '127.0.0.1'
  WHERE v_user_id IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM audit_logs WHERE action = 'e2e.fixture.seeded' AND org_id = v_org_id);

  -- ───────────────────────────────────────────────────────────────────
  -- Device software (inventory rows so list/filter pages aren't empty)
  -- ───────────────────────────────────────────────────────────────────
  INSERT INTO device_software (device_id, name, version, publisher, is_system)
  SELECT v_macos_device_id, n, v, p, false FROM (VALUES
    ('Google Chrome',  '120.0.6099', 'Google LLC'),
    ('Slack',          '4.36.140',   'Slack Technologies'),
    ('Visual Studio Code', '1.85.0', 'Microsoft Corporation')
  ) AS s(n, v, p)
  WHERE NOT EXISTS (SELECT 1 FROM device_software WHERE device_id = v_macos_device_id AND name = s.n);

  INSERT INTO device_software (device_id, name, version, publisher, is_system)
  SELECT v_windows_device_id, n, v, p, false FROM (VALUES
    ('Microsoft Edge',     '120.0.2210', 'Microsoft Corporation'),
    ('7-Zip 19.00 (x64)',  '19.00',      'Igor Pavlov'),
    ('Notepad++ (64-bit)', '8.6.0',      'Notepad++ Team')
  ) AS s(n, v, p)
  WHERE NOT EXISTS (SELECT 1 FROM device_software WHERE device_id = v_windows_device_id AND name = s.n);

  -- ───────────────────────────────────────────────────────────────────
  -- Browser extensions (Windows device only)
  -- ───────────────────────────────────────────────────────────────────
  INSERT INTO browser_extensions (org_id, device_id, browser, extension_id, name, version, source, permissions, risk_level, enabled, first_seen_at, last_seen_at)
  VALUES
    (v_org_id, v_windows_device_id, 'edge', 'cjpalhdlnbpafiamejdnhcphjbkeiagm', 'uBlock Origin', '1.54.0', 'webstore', '["webRequest","storage"]'::jsonb, 'low',    true, NOW(), NOW()),
    (v_org_id, v_windows_device_id, 'edge', 'gighmmpiobklfepjocnamgkkbiglidom', 'AdBlock',       '5.16.1', 'webstore', '["webRequest","tabs"]'::jsonb,    'medium', true, NOW(), NOW())
  ON CONFLICT (org_id, device_id, browser, extension_id) DO NOTHING;

  -- ───────────────────────────────────────────────────────────────────
  -- CIS baselines + per-device results
  -- ───────────────────────────────────────────────────────────────────
  SELECT id INTO v_baseline_win FROM cis_baselines WHERE org_id = v_org_id AND name = 'E2E Windows L1' LIMIT 1;
  IF v_baseline_win IS NULL THEN
    INSERT INTO cis_baselines (org_id, name, os_type, benchmark_version, level)
    VALUES (v_org_id, 'E2E Windows L1', 'windows', '2.0.0', 'l1')
    RETURNING id INTO v_baseline_win;
  END IF;

  SELECT id INTO v_baseline_mac FROM cis_baselines WHERE org_id = v_org_id AND name = 'E2E macOS L1' LIMIT 1;
  IF v_baseline_mac IS NULL THEN
    INSERT INTO cis_baselines (org_id, name, os_type, benchmark_version, level)
    VALUES (v_org_id, 'E2E macOS L1', 'macos', '4.0.0', 'l1')
    RETURNING id INTO v_baseline_mac;
  END IF;

  INSERT INTO cis_baseline_results (org_id, device_id, baseline_id, checked_at, total_checks, passed_checks, failed_checks, score)
  SELECT v_org_id, v_windows_device_id, v_baseline_win, NOW(), 100, 87, 13, 87
  WHERE NOT EXISTS (SELECT 1 FROM cis_baseline_results WHERE device_id = v_windows_device_id AND baseline_id = v_baseline_win);

  INSERT INTO cis_baseline_results (org_id, device_id, baseline_id, checked_at, total_checks, passed_checks, failed_checks, score)
  SELECT v_org_id, v_macos_device_id, v_baseline_mac, NOW(), 80, 72, 8, 90
  WHERE NOT EXISTS (SELECT 1 FROM cis_baseline_results WHERE device_id = v_macos_device_id AND baseline_id = v_baseline_mac);

  -- ───────────────────────────────────────────────────────────────────
  -- Backup config + backup jobs (one per device, one success + one failed)
  -- ───────────────────────────────────────────────────────────────────
  SELECT id INTO v_backup_config FROM backup_configs WHERE org_id = v_org_id AND name = 'E2E Default Backup' LIMIT 1;
  IF v_backup_config IS NULL THEN
    INSERT INTO backup_configs (org_id, name, type, provider, provider_config)
    VALUES (v_org_id, 'E2E Default Backup', 'file', 'local', '{"path":"/var/breeze/backups"}'::jsonb)
    RETURNING id INTO v_backup_config;
  END IF;

  INSERT INTO backup_jobs (org_id, config_id, device_id, status, type, started_at, completed_at, total_size, transferred_size, file_count)
  SELECT v_org_id, v_backup_config, v_macos_device_id, 'completed', 'scheduled', NOW() - INTERVAL '2 hours', NOW() - INTERVAL '1 hour 45 minutes', 1234567890, 1234567890, 4823
  WHERE NOT EXISTS (SELECT 1 FROM backup_jobs WHERE device_id = v_macos_device_id AND status = 'completed');

  INSERT INTO backup_jobs (org_id, config_id, device_id, status, type, started_at, completed_at, error_log)
  SELECT v_org_id, v_backup_config, v_windows_device_id, 'failed', 'scheduled', NOW() - INTERVAL '6 hours', NOW() - INTERVAL '5 hours 50 minutes', 'E2E synthetic failure: target unreachable'
  WHERE NOT EXISTS (SELECT 1 FROM backup_jobs WHERE device_id = v_windows_device_id AND status = 'failed');

  -- ───────────────────────────────────────────────────────────────────
  -- Patches + device_patches links (Windows device gets the queue)
  -- ───────────────────────────────────────────────────────────────────
  SELECT id INTO v_patch_critical FROM patches WHERE source = 'microsoft' AND external_id = 'E2E-KB5000001' LIMIT 1;
  IF v_patch_critical IS NULL THEN
    INSERT INTO patches (source, external_id, title, severity, os_types, kb_article_url, requires_reboot)
    VALUES ('microsoft', 'E2E-KB5000001', 'Cumulative Update for Windows 11 (E2E synthetic)', 'critical', ARRAY['windows'], 'https://support.microsoft.com/en-us/help/E2E-KB5000001', true)
    RETURNING id INTO v_patch_critical;
  END IF;

  SELECT id INTO v_patch_important FROM patches WHERE source = 'microsoft' AND external_id = 'E2E-KB5000002' LIMIT 1;
  IF v_patch_important IS NULL THEN
    INSERT INTO patches (source, external_id, title, severity, os_types, requires_reboot)
    VALUES ('microsoft', 'E2E-KB5000002', 'Microsoft Defender Definition Update (E2E)', 'important', ARRAY['windows'], false)
    RETURNING id INTO v_patch_important;
  END IF;

  SELECT id INTO v_patch_moderate FROM patches WHERE source = 'apple' AND external_id = 'E2E-MAC-001' LIMIT 1;
  IF v_patch_moderate IS NULL THEN
    INSERT INTO patches (source, external_id, title, severity, os_types, requires_reboot)
    VALUES ('apple', 'E2E-MAC-001', 'Safari 17.2 Security Update (E2E)', 'moderate', ARRAY['macos'], false)
    RETURNING id INTO v_patch_moderate;
  END IF;

  INSERT INTO device_patches (org_id, device_id, patch_id, status, last_checked_at)
  SELECT v_org_id, v_windows_device_id, v_patch_critical, 'pending', NOW()
  WHERE NOT EXISTS (SELECT 1 FROM device_patches WHERE device_id = v_windows_device_id AND patch_id = v_patch_critical);

  INSERT INTO device_patches (org_id, device_id, patch_id, status, installed_at, last_checked_at)
  SELECT v_org_id, v_windows_device_id, v_patch_important, 'installed', NOW() - INTERVAL '1 day', NOW()
  WHERE NOT EXISTS (SELECT 1 FROM device_patches WHERE device_id = v_windows_device_id AND patch_id = v_patch_important);

  INSERT INTO device_patches (org_id, device_id, patch_id, status, last_checked_at)
  SELECT v_org_id, v_macos_device_id, v_patch_moderate, 'pending', NOW()
  WHERE NOT EXISTS (SELECT 1 FROM device_patches WHERE device_id = v_macos_device_id AND patch_id = v_patch_moderate);

  -- Vulnerability management (BE-16): one open, KEV-flagged CVE on the Windows
  -- device so the fleet dashboard + per-device tab render a row and the
  -- accept-risk flow has something to act on. Idempotent like the rest.
  SELECT id INTO v_vuln_critical FROM vulnerabilities WHERE cve_id = 'CVE-2025-E2E-0001' LIMIT 1;
  IF v_vuln_critical IS NULL THEN
    INSERT INTO vulnerabilities (cve_id, source, description, severity, cvss_version, cvss_score, known_exploited, patch_available, raw_payload)
    VALUES ('CVE-2025-E2E-0001', 'nvd', 'E2E synthetic critical vulnerability', 'critical', '3.1', 9.8, true, true, '{"e2e": true}'::jsonb)
    RETURNING id INTO v_vuln_critical;
  END IF;

  INSERT INTO device_vulnerabilities (org_id, device_id, vulnerability_id, status, risk_score, detected_at)
  SELECT v_org_id, v_windows_device_id, v_vuln_critical, 'open', 100.00, NOW()
  WHERE NOT EXISTS (
    SELECT 1 FROM device_vulnerabilities WHERE device_id = v_windows_device_id AND vulnerability_id = v_vuln_critical
  );

  -- Reset to OPEN on every seed run so the accept-risk e2e (which mutates this
  -- row to 'accepted') is re-runnable without a fresh DB.
  UPDATE device_vulnerabilities
    SET status = 'open', accepted_by = NULL, accepted_until = NULL, resolved_at = NULL, mitigation_note = NULL
    WHERE device_id = v_windows_device_id AND vulnerability_id = v_vuln_critical;

  -- ───────────────────────────────────────────────────────────────────
  -- AI budget alert event (#4388 W03): one fired monthly 80% rung for the
  -- current UTC calendar month so the AI usage settings page
  -- (/settings/ai-usage) renders `ai-budget-fired-rungs`. period_key
  -- computed the same way as aiCostTracker.ts getUsageSummary() (UTC
  -- `YYYY-MM`) so it's found by the same query. Mirrored in
  -- apps/api/src/db/seedE2eFixtures.ts.
  -- ───────────────────────────────────────────────────────────────────
  INSERT INTO ai_budget_alert_events (org_id, period, period_key, threshold_pct, cap_cents, used_cents, billing_source, delivered_at, recipient_count)
  SELECT v_org_id, 'monthly', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM'), 80, 10000, 8500, 'platform', NOW(), 1
  WHERE NOT EXISTS (
    SELECT 1 FROM ai_budget_alert_events
    WHERE org_id = v_org_id
      AND period = 'monthly'
      AND period_key = to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM')
      AND threshold_pct = 80
  );

  -- ───────────────────────────────────────────────────────────────────
  -- #13687 organization-scope sign-ins, so a QA run can see what an org
  -- user sees. wt-stack lists them under orgUsers in .breeze-stack.json.
  -- ───────────────────────────────────────────────────────────────────
  FOR v_org_user IN
    SELECT u.email, u.name, r.id AS role_id
    FROM (VALUES
      ('orgadmin@breeze.local', 'E2E Org Admin', 'Org Admin'),
      ('orgviewer@breeze.local', 'E2E Org Viewer', 'Org Viewer')
    ) AS u(email, name, role_name)
    JOIN roles r ON r.name = u.role_name AND r.scope = 'organization' AND r.is_system
  LOOP
    INSERT INTO users (partner_id, org_id, email, name, password_hash, status, email_verified_at, setup_completed_at)
    SELECT o.partner_id, v_org_id, v_org_user.email, v_org_user.name, v_org_user_hash, 'active', NOW(), NOW()
    FROM organizations o WHERE o.id = v_org_id
    ON CONFLICT (email) DO UPDATE SET password_hash = EXCLUDED.password_hash, status = 'active'
    RETURNING id INTO v_org_user_id;

    INSERT INTO organization_users (org_id, user_id, role_id)
    SELECT v_org_id, v_org_user_id, v_org_user.role_id
    WHERE NOT EXISTS (SELECT 1 FROM organization_users WHERE org_id = v_org_id AND user_id = v_org_user_id);
  END LOOP;

  RAISE NOTICE 'E2E fixtures seeded for org %', v_org_id;
END $$;
