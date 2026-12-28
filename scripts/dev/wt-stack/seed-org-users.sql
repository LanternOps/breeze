-- #13687 organization-scope sign-ins for `wt-stack up --org-users`, so a QA run
-- can see what an org user sees. Opt-in: an Org Admin is a second eligible
-- approver, so with it in place a partner admin can no longer self-approve as
-- the sole approver (the WebAuthn approval specs rely on that).
-- Applied after e2e-tests/seed-fixtures.sql, in the organization it seeds.
-- Idempotent. Credentials: scripts/dev/wt-stack/orgUsers.ts.
DO $$
DECLARE
  v_org_id UUID;
  -- Hash of BreezeOrg123!, made with apps/api/src/services/password.ts;
  -- plaintext is never stored.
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
    RAISE EXCEPTION 'No organization with a site; apply e2e-tests/seed-fixtures.sql first';
  END IF;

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

  RAISE NOTICE 'Org users seeded for org %', v_org_id;
END $$;
