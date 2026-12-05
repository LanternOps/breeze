import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PERMISSION_GRANTS } from '@breeze/shared';
import {
  resolveBootstrapAdminConfig,
  resolveDefaultPartnerSeedSettings,
  DEFAULT_PERMISSIONS,
  SYSTEM_ROLES,
  DEV_SEED_DEFAULT_PARTNER_SETTINGS,
} from './seed';

it('seeds the billing_profiles read/write permissions referenced by system roles', () => {
  const seeded = new Set(DEFAULT_PERMISSIONS.map((p) => `${p.resource}:${p.action}`));
  expect(seeded.has('billing_profiles:read')).toBe(true);
  expect(seeded.has('billing_profiles:write')).toBe(true);
});

it('grants billing profile read to time-entry readers and leaves write to the role editor', () => {
  for (const role of SYSTEM_ROLES) {
    if (role.permissions.includes('time_entries:read')) {
      expect(role.permissions).toContain('billing_profiles:read');
    }
    expect(role.permissions).not.toContain('billing_profiles:write');
  }
});

describe('resolveBootstrapAdminConfig', () => {
  it('keeps the development convenience admin when no explicit bootstrap env is set', () => {
    expect(resolveBootstrapAdminConfig({ NODE_ENV: 'development' })).toEqual({
      email: 'admin@breeze.local',
      name: 'Breeze Admin',
      password: 'BreezeAdmin123!',
      logPassword: true,
      isProduction: false,
    });
  });

  it('uses explicit development bootstrap credentials without logging the password', () => {
    expect(
      resolveBootstrapAdminConfig({
        NODE_ENV: 'development',
        BREEZE_BOOTSTRAP_ADMIN_EMAIL: 'dev-admin@example.test',
        BREEZE_BOOTSTRAP_ADMIN_PASSWORD: 'local-only-credential',
        BREEZE_BOOTSTRAP_ADMIN_NAME: 'Dev Admin',
      }),
    ).toEqual({
      email: 'dev-admin@example.test',
      name: 'Dev Admin',
      password: 'local-only-credential',
      logPassword: false,
      isProduction: false,
    });
  });

  it('fails production bootstrap without operator-provided admin material', () => {
    expect(() => resolveBootstrapAdminConfig({ NODE_ENV: 'production' })).toThrow(
      'Production bootstrap requires BREEZE_BOOTSTRAP_ADMIN_EMAIL',
    );
  });

  it('rejects the development default admin identity in production', () => {
    expect(() =>
      resolveBootstrapAdminConfig({
        NODE_ENV: 'production',
        BREEZE_BOOTSTRAP_ADMIN_EMAIL: 'admin@breeze.local',
        BREEZE_BOOTSTRAP_ADMIN_PASSWORD: 'a-production-credential-32-chars',
      }),
    ).toThrow('development default admin address');
  });

  it('rejects the development default admin password in production', () => {
    expect(() =>
      resolveBootstrapAdminConfig({
        NODE_ENV: 'production',
        BREEZE_BOOTSTRAP_ADMIN_EMAIL: 'owner@example.test',
        BREEZE_BOOTSTRAP_ADMIN_PASSWORD: 'BreezeAdmin123!',
      }),
    ).toThrow('development default password');
  });

  it('rejects placeholder bootstrap passwords in production', () => {
    expect(() =>
      resolveBootstrapAdminConfig({
        NODE_ENV: 'production',
        BREEZE_BOOTSTRAP_ADMIN_EMAIL: 'owner@example.test',
        BREEZE_BOOTSTRAP_ADMIN_PASSWORD: 'generate-a-one-time-bootstrap-password',
      }),
    ).toThrow('generated one-time secret');
  });

  it('accepts production bootstrap credentials without allowing password logging', () => {
    expect(
      resolveBootstrapAdminConfig({
        NODE_ENV: 'production',
        BREEZE_BOOTSTRAP_ADMIN_EMAIL: 'owner@example.test',
        BREEZE_BOOTSTRAP_ADMIN_PASSWORD: 'operator-generated-credential-32-chars',
        BREEZE_BOOTSTRAP_ADMIN_NAME: 'Owner Admin',
      }),
    ).toEqual({
      email: 'owner@example.test',
      name: 'Owner Admin',
      password: 'operator-generated-credential-32-chars',
      logPassword: false,
      isProduction: true,
    });
  });
});

describe('SYSTEM_ROLES ⊆ DEFAULT_PERMISSIONS', () => {
  // seedRoles() looks each role permission up in a Map built from the rows
  // seedPermissions() inserted from DEFAULT_PERMISSIONS. A permission a role
  // references but DEFAULT_PERMISSIONS omits is silently dropped at seed time
  // (a console.warn + continue), producing a partial grant set with no surfaced
  // error. This pure-data invariant converts that silent runtime partial-grant
  // into a failing test.
  //
  // Scope note: this asserts the SECURITY-relevant direction only — every
  // permission a system role grants must be seeded. The reverse is NOT asserted:
  // DEFAULT_PERMISSIONS (and the shared PERMISSION_GRANTS registry) may legitimately
  // be a superset, defining permissions no system role grants yet (e.g.
  // automations:* lives in the registry but isn't seeded because no system role
  // references it). A registry/seed superset is fine; an unseeded role grant is
  // the bug. time_entries:* used to be the example here; #4251 moved it into
  // DEFAULT_PERMISSIONS when Partner Technician started granting it.
  const seededKeys = new Set(
    DEFAULT_PERMISSIONS.map((p) => `${p.resource}:${p.action}`),
  );

  for (const role of SYSTEM_ROLES) {
    for (const permKey of role.permissions) {
      // The wildcard grant is matched at authorization time (resource '*',
      // action '*'), not looked up as a literal in DEFAULT_PERMISSIONS — but it
      // IS seeded as the '*:*' row, so it's present anyway. Skip it explicitly
      // to keep intent clear.
      if (permKey === '*:*') continue;

      it(`role "${role.name}" grant "${permKey}" exists in DEFAULT_PERMISSIONS`, () => {
        expect(seededKeys.has(permKey)).toBe(true);
      });
    }
  }

  it('every DEFAULT_PERMISSIONS entry is a unique resource:action', () => {
    const keys = DEFAULT_PERMISSIONS.map((p) => `${p.resource}:${p.action}`);
    expect(new Set(keys).size).toBe(keys.length);
  });
});

describe('agent rollback RBAC', () => {
  const byName = (name: string) => SYSTEM_ROLES.find((role) => role.name === name);

  it('seeds agent_rollback:create and grants it explicitly only to Org Admin', () => {
    expect(DEFAULT_PERMISSIONS).toContainEqual(expect.objectContaining({ resource: 'agent_rollback', action: 'create' }));
    expect(byName('Partner Admin')?.permissions).toContain('*:*');
    expect(byName('Org Admin')?.permissions).toContain('agent_rollback:create');
    for (const role of SYSTEM_ROLES.filter((candidate) => !['Partner Admin', 'Org Admin'].includes(candidate.name))) {
      expect(role.permissions).not.toContain('agent_rollback:create');
    }
  });
});

describe('agent recovery RBAC (#9234)', () => {
  const holdersOf = (perm: string) => SYSTEM_ROLES.filter((role) => role.permissions.includes(perm)).map((r) => r.name);

  it('seeds devices:recover_agent', () => {
    expect(DEFAULT_PERMISSIONS).toContainEqual(expect.objectContaining({ resource: 'devices', action: 'recover_agent' }));
  });

  it('grants it to exactly the built-in roles that hold devices:execute', () => {
    // Restarting the agent through the watchdog is already reachable with
    // devices:execute (the trigger_agent_restart AI tool), so the dedicated
    // grant gives no built-in role new authority — it only lets an MSP
    // separate the two.
    expect(holdersOf('devices:recover_agent').sort()).toEqual(holdersOf('devices:execute').sort());
    expect(holdersOf('devices:recover_agent').length).toBeGreaterThan(0);
  });
});

describe('billing-role device isolation', () => {
  it.each(['Partner Billing', 'Partner Billing Viewer'])('%s does not grant devices:read', (roleName) => {
    const role = SYSTEM_ROLES.find((candidate) => candidate.name === roleName);

    expect(role).toBeDefined();
    expect(role?.permissions).not.toContain('devices:read');
  });
});

describe('ticket mailbox permissions', () => {
  it('registers and seeds the ticket mailbox permissions', () => {
    expect(PERMISSION_GRANTS.TICKET_MAILBOX_READ).toEqual({ resource: 'ticket_mailbox', action: 'read' });
    expect(PERMISSION_GRANTS.TICKET_MAILBOX_ADMIN).toEqual({ resource: 'ticket_mailbox', action: 'admin' });
    expect(DEFAULT_PERMISSIONS).toEqual(expect.arrayContaining([
      expect.objectContaining({ resource: 'ticket_mailbox', action: 'read' }),
      expect.objectContaining({ resource: 'ticket_mailbox', action: 'admin' }),
    ]));
  });

  it('grants mailbox read to partner technicians/viewers but not mailbox admin', () => {
    for (const roleName of ['Partner Technician', 'Partner Viewer']) {
      const role = SYSTEM_ROLES.find((candidate) => candidate.name === roleName)!;
      expect(role.permissions).toContain('ticket_mailbox:read');
      expect(role.permissions).not.toContain('ticket_mailbox:admin');
    }
  });
});

describe('vulnerability risk-acceptance RBAC', () => {
  const byName = (name: string) => SYSTEM_ROLES.find((r) => r.name === name);

  it('defines vulnerabilities:accept_risk in DEFAULT_PERMISSIONS', () => {
    expect(
      DEFAULT_PERMISSIONS.some(
        (p) => p.resource === 'vulnerabilities' && p.action === 'accept_risk',
      ),
    ).toBe(true);
  });

  it('grants vulnerabilities:accept_risk to Org Admin', () => {
    expect(byName('Org Admin')?.permissions).toContain('vulnerabilities:accept_risk');
  });

  it('does NOT grant vulnerabilities:accept_risk to Org Technician', () => {
    expect(byName('Org Technician')?.permissions).not.toContain('vulnerabilities:accept_risk');
  });

  it('does NOT grant vulnerabilities:accept_risk to Org Viewer', () => {
    expect(byName('Org Viewer')?.permissions).not.toContain('vulnerabilities:accept_risk');
  });

  it('seeds an org-scope Security Approver role with minimal perms', () => {
    const role = byName('Security Approver');
    expect(role?.scope).toBe('organization');
    expect(role?.permissions).toEqual(['devices:read', 'vulnerabilities:accept_risk']);
  });

  it('seeds a partner-scope Partner Security Approver role with minimal perms', () => {
    const role = byName('Partner Security Approver');
    expect(role?.scope).toBe('partner');
    expect(role?.permissions).toEqual([
      'devices:read',
      'organizations:read',
      'client_ai_templates:read',
      'vulnerabilities:accept_risk',
    ]);
  });
});

describe('approvals:decide permission (action intents approval layer, §4)', () => {
  const byName = (name: string) => SYSTEM_ROLES.find((r) => r.name === name);

  it('defines approvals:decide in DEFAULT_PERMISSIONS', () => {
    expect(
      DEFAULT_PERMISSIONS.some(
        (p) => p.resource === 'approvals' && p.action === 'decide',
      ),
    ).toBe(true);
  });

  it('registers approvals:decide in the shared PERMISSION_GRANTS registry', () => {
    expect(PERMISSION_GRANTS.APPROVALS_DECIDE).toEqual({ resource: 'approvals', action: 'decide' });
  });

  it('grants approvals:decide to Org Admin', () => {
    expect(byName('Org Admin')?.permissions).toContain('approvals:decide');
  });

  it('does NOT grant approvals:decide to Org Technician', () => {
    expect(byName('Org Technician')?.permissions).not.toContain('approvals:decide');
  });

  it('does NOT grant approvals:decide to Org Viewer', () => {
    expect(byName('Org Viewer')?.permissions).not.toContain('approvals:decide');
  });

  it('Partner Admin covers approvals:decide via the wildcard grant (does not need a redundant literal entry)', () => {
    const role = byName('Partner Admin');
    expect(role?.permissions).toContain('*:*');
    expect(role?.permissions).not.toContain('approvals:decide');
  });
});

describe('audit:manage permission (audit retention policy settings, #4633)', () => {
  const byName = (name: string) => SYSTEM_ROLES.find((r) => r.name === name);

  it('defines audit:manage in DEFAULT_PERMISSIONS', () => {
    expect(
      DEFAULT_PERMISSIONS.some(
        (p) => p.resource === 'audit' && p.action === 'manage',
      ),
    ).toBe(true);
  });

  it('registers audit:manage in the shared PERMISSION_GRANTS registry', () => {
    expect(PERMISSION_GRANTS.AUDIT_MANAGE).toEqual({ resource: 'audit', action: 'manage' });
  });

  it('grants audit:manage to Org Admin', () => {
    expect(byName('Org Admin')?.permissions).toContain('audit:manage');
  });

  it('does NOT grant audit:manage to Org Technician or Org Viewer', () => {
    expect(byName('Org Technician')?.permissions).not.toContain('audit:manage');
    expect(byName('Org Viewer')?.permissions).not.toContain('audit:manage');
  });

  it('Partner Admin covers audit:manage via the wildcard grant (does not need a redundant literal entry)', () => {
    const role = byName('Partner Admin');
    expect(role?.permissions).toContain('*:*');
    expect(role?.permissions).not.toContain('audit:manage');
  });
});

describe('backup:cross_site_restore permission', () => {
  const byName = (name: string) => SYSTEM_ROLES.find((role) => role.name === name);

  it('registers and seeds the distinct cross-site restore capability', () => {
    expect(PERMISSION_GRANTS.BACKUP_CROSS_SITE_RESTORE).toEqual({
      resource: 'backup',
      action: 'cross_site_restore',
    });
    expect(DEFAULT_PERMISSIONS).toEqual(expect.arrayContaining([
      expect.objectContaining({ resource: 'backup', action: 'cross_site_restore' }),
    ]));
  });

  it('grants cross-site restore only to recovery administrators by default', () => {
    expect(byName('Partner Admin')?.permissions).toContain('*:*');
    expect(byName('Org Admin')?.permissions).toContain('backup:cross_site_restore');

    for (const role of SYSTEM_ROLES) {
      if (role.name === 'Partner Admin' || role.name === 'Org Admin') continue;
      expect(role.permissions).not.toContain('backup:cross_site_restore');
    }
  });

  it('does not broaden ordinary backup:write into cross-site recovery', () => {
    const technician = byName('Partner Technician');
    expect(technician?.permissions).toContain('backup:write');
    expect(technician?.permissions).not.toContain('backup:cross_site_restore');
  });
});

describe('topology:write permission (issue #1728)', () => {
  it('topology:write is a seeded permission', () => {
    const keys = DEFAULT_PERMISSIONS.map((p) => `${p.resource}:${p.action}`);
    expect(keys).toContain('topology:write');
  });

  it('topology:read is a seeded permission', () => {
    const keys = DEFAULT_PERMISSIONS.map((p) => `${p.resource}:${p.action}`);
    expect(keys).toContain('topology:read');
  });

  // SYSTEM_ROLES must grant the SAME topology permissions as the role-grant
  // migration 2026-06-29-b-topology-write-permission.sql so fresh-seeded and
  // migrated DBs converge. Reconciled set: read+write to Org Admin / Org
  // Technician / Partner Admin; read to Org Viewer / Partner Technician.
  it('Org Admin carries topology read+write', () => {
    const role = SYSTEM_ROLES.find((r) => r.name === 'Org Admin');
    expect(role?.permissions).toEqual(expect.arrayContaining(['topology:read', 'topology:write']));
  });

  it('Org Technician carries topology read+write (matches the migration)', () => {
    const role = SYSTEM_ROLES.find((r) => r.name === 'Org Technician');
    expect(role?.permissions).toEqual(expect.arrayContaining(['topology:read', 'topology:write']));
  });

  it('Org Viewer carries topology:read only (matches the migration)', () => {
    const role = SYSTEM_ROLES.find((r) => r.name === 'Org Viewer');
    expect(role?.permissions).toContain('topology:read');
    expect(role?.permissions).not.toContain('topology:write');
  });

  it('Partner Technician carries topology:read only (matches the migration)', () => {
    const role = SYSTEM_ROLES.find((r) => r.name === 'Partner Technician');
    expect(role?.permissions).toContain('topology:read');
    expect(role?.permissions).not.toContain('topology:write');
  });

  it('Partner Admin covers topology via the wildcard grant', () => {
    const role = SYSTEM_ROLES.find((r) => r.name === 'Partner Admin');
    expect(role?.permissions).toContain('*:*');
  });
});

describe('technician ticket + time-entry RBAC (#4251)', () => {
  // #3206 shipped a mobile start/stop timer whose routes require
  // time_entries:write. The seeded technician roles held tickets:read only, so
  // the only grant path (2026-06-12-a-ticketing-time-parts.sql, which
  // propagates time_entries:* off the matching tickets:* perm) gave them
  // time_entries:read and nothing else: the timesheet renders, start/stop 403s.
  // These assertions pin the fix so a later trim of the role can't silently
  // re-break the timer.
  const byName = (name: string) => SYSTEM_ROLES.find((r) => r.name === name);

  it('Partner Technician can update a ticket and log time against it', () => {
    expect(byName('Partner Technician')?.permissions).toEqual(
      expect.arrayContaining(['tickets:read', 'tickets:write', 'time_entries:read', 'time_entries:write']),
    );
  });

  it('Partner Technician does NOT gain tickets:manage', () => {
    // tickets:manage reassigns ticket organization and edits any author's
    // comment — an admin action, deliberately still withheld.
    expect(byName('Partner Technician')?.permissions).not.toContain('tickets:manage');
  });

  it('Partner Viewer stays read-only on tickets and time entries', () => {
    const perms = byName('Partner Viewer')?.permissions ?? [];
    expect(perms).not.toContain('tickets:write');
    expect(perms).not.toContain('time_entries:write');
  });

  it('time_entries:read/write are seeded, or seedRoles silently drops the grant', () => {
    const seeded = new Set(DEFAULT_PERMISSIONS.map((p) => `${p.resource}:${p.action}`));
    expect(seeded.has('time_entries:read')).toBe(true);
    expect(seeded.has('time_entries:write')).toBe(true);
  });
});

describe('system role MFA posture (RMM-QA-164)', () => {
  // The stored roles.force_mfa flag is what services/mfaPolicy.ts reads; the
  // 2026-05-25-f migration only ever flipped rows that existed when it ran,
  // and on a fresh database autoMigrate applies it BEFORE seed(). The seed
  // definition is therefore the source of truth for a fresh install, and it
  // must state the posture of every role explicitly rather than leave the
  // column to its DEFAULT false.
  it('every system role declares forceMfa as a boolean', () => {
    for (const role of SYSTEM_ROLES) {
      expect(typeof role.forceMfa, `role "${role.name}" must declare forceMfa`).toBe('boolean');
    }
  });

  it('forces MFA for Partner Admin and for no other system role (D9: Org Admin stays MSP opt-in)', () => {
    expect(SYSTEM_ROLES.filter((role) => role.forceMfa).map((role) => role.name)).toEqual(['Partner Admin']);
  });
});

describe('PAM dedicated permissions (pam:approve / pam:manage_policy)', () => {
  const byName = (name: string) => SYSTEM_ROLES.find((r) => r.name === name);

  it('defines pam:approve and pam:manage_policy in DEFAULT_PERMISSIONS', () => {
    expect(
      DEFAULT_PERMISSIONS.some((p) => p.resource === 'pam' && p.action === 'approve'),
    ).toBe(true);
    expect(
      DEFAULT_PERMISSIONS.some((p) => p.resource === 'pam' && p.action === 'manage_policy'),
    ).toBe(true);
  });

  it('registers pam:approve and pam:manage_policy in the shared PERMISSION_GRANTS registry', () => {
    expect(PERMISSION_GRANTS.PAM_APPROVE).toEqual({ resource: 'pam', action: 'approve' });
    expect(PERMISSION_GRANTS.PAM_MANAGE_POLICY).toEqual({ resource: 'pam', action: 'manage_policy' });
  });

  it('grants BOTH pam:approve and pam:manage_policy to Org Admin', () => {
    expect(byName('Org Admin')?.permissions).toContain('pam:approve');
    expect(byName('Org Admin')?.permissions).toContain('pam:manage_policy');
  });

  it('does NOT grant pam:approve or pam:manage_policy to Org Technician (holds devices:execute/write, but PAM authority is dedicated)', () => {
    const perms = byName('Org Technician')?.permissions ?? [];
    expect(perms).not.toContain('pam:approve');
    expect(perms).not.toContain('pam:manage_policy');
    // Sanity: the whole point is that devices:execute/write is NOT sufficient.
    expect(perms).toContain('devices:execute');
    expect(perms).toContain('devices:write');
  });

  it('does NOT grant PAM permissions to any other role (Partner Technician/Viewer/Billing, Org Viewer, approver roles)', () => {
    for (const role of SYSTEM_ROLES.filter((r) => !['Partner Admin', 'Org Admin'].includes(r.name))) {
      expect(role.permissions, `role "${role.name}"`).not.toContain('pam:approve');
      expect(role.permissions, `role "${role.name}"`).not.toContain('pam:manage_policy');
    }
  });

  it('Partner Admin covers PAM via the wildcard grant (does not need a redundant literal entry)', () => {
    expect(byName('Partner Admin')?.permissions).toContain('*:*');
  });
});

describe('Accounting dedicated permissions (accounting:read / accounting:manage)', () => {
  const byName = (name: string) => SYSTEM_ROLES.find((r) => r.name === name);

  it('defines accounting:read and accounting:manage in DEFAULT_PERMISSIONS', () => {
    expect(
      DEFAULT_PERMISSIONS.some((p) => p.resource === 'accounting' && p.action === 'read'),
    ).toBe(true);
    expect(
      DEFAULT_PERMISSIONS.some((p) => p.resource === 'accounting' && p.action === 'manage'),
    ).toBe(true);
  });

  it('registers accounting:read and accounting:manage in the shared PERMISSION_GRANTS registry', () => {
    expect(PERMISSION_GRANTS.ACCOUNTING_READ).toEqual({ resource: 'accounting', action: 'read' });
    expect(PERMISSION_GRANTS.ACCOUNTING_MANAGE).toEqual({ resource: 'accounting', action: 'manage' });
  });

  it('grants BOTH accounting permissions to Org Admin (the same built-in role the PAM 150200 migration granted)', () => {
    expect(byName('Org Admin')?.permissions).toContain('accounting:read');
    expect(byName('Org Admin')?.permissions).toContain('accounting:manage');
  });

  it('does NOT grant either accounting permission to any other built-in role', () => {
    // The finding is precisely that full-partner low-role
    // members reached the shared QuickBooks realm. Partner Technician /
    // Partner Billing must NOT acquire that authority automatically.
    for (const role of SYSTEM_ROLES.filter((r) => !['Partner Admin', 'Org Admin'].includes(r.name))) {
      expect(role.permissions, `role "${role.name}"`).not.toContain('accounting:read');
      expect(role.permissions, `role "${role.name}"`).not.toContain('accounting:manage');
    }
  });

  it('Partner Admin covers accounting via the wildcard grant (does not need a redundant literal entry)', () => {
    expect(byName('Partner Admin')?.permissions).toContain('*:*');
  });
});

describe('permission-registry consistency: every SYSTEM_ROLES literal is seeded (§6G)', () => {
  // seedRoles() drops any permission literal it can't resolve to a seeded
  // permissions row (a console.warn + continue) — a role definition can
  // reference a resource:action that was never added to DEFAULT_PERMISSIONS
  // and the grant silently never lands. This is the same invariant as the
  // "SYSTEM_ROLES ⊆ DEFAULT_PERMISSIONS" describe block above, restated as one
  // assertion over the full closed set so a future permission addition can't
  // slip past by only updating one of the two lists.
  it('every non-wildcard permission literal referenced by any SYSTEM_ROLES role exists in DEFAULT_PERMISSIONS', () => {
    const seededKeys = new Set(DEFAULT_PERMISSIONS.map((p) => `${p.resource}:${p.action}`));
    const missing: string[] = [];
    for (const role of SYSTEM_ROLES) {
      for (const permKey of role.permissions) {
        if (permKey === '*:*') continue;
        if (!seededKeys.has(permKey)) missing.push(`${role.name}: ${permKey}`);
      }
    }
    expect(missing).toEqual([]);
  });
});

describe('Workspace extension permissions', () => {
  const workspaceKeys = ['workspace:read', 'workspace:write', 'workspace:credentials', 'workspace:execute'];

  it('seeds every closed Workspace capability so custom roles can receive it', () => {
    const seeded = new Set(DEFAULT_PERMISSIONS.map((permission) =>
      `${permission.resource}:${permission.action}`));
    for (const permission of workspaceKeys) expect(seeded.has(permission)).toBe(true);
  });

  it('does not grandfather accidental Workspace authority to non-admin roles', () => {
    for (const role of SYSTEM_ROLES) {
      if (role.name === 'Partner Admin' || role.name === 'Org Admin') continue;
      for (const permission of workspaceKeys) {
        expect(role.permissions, `${role.name} received ${permission}`).not.toContain(permission);
      }
    }
    expect(SYSTEM_ROLES.find((role) => role.name === 'Partner Admin')?.permissions)
      .toContain('*:*');
  });
});

describe('Workspace and connected-app permission defaults on upgrade (fail-closed except Org Admin)', () => {
  // Org Admin is the existing full-access-within-organization role. When the
  // workspace:* and connected_apps:* permissions were introduced, they were
  // granted to no built-in role except Partner Admin (via *:*) — silently
  // dropping Workspace and connected-app access for every pre-existing Org
  // Admin on upgrade. Org Admin must carry every new key explicitly; every
  // other non-wildcard role stays fail-closed.
  const newKeys = [
    'workspace:read', 'workspace:write', 'workspace:credentials', 'workspace:execute',
    'connected_apps:read', 'connected_apps:manage',
  ];
  const byName = (name: string) => SYSTEM_ROLES.find((role) => role.name === name);

  it('every new key is seeded in DEFAULT_PERMISSIONS', () => {
    const seeded = new Set(DEFAULT_PERMISSIONS.map((permission) =>
      `${permission.resource}:${permission.action}`));
    for (const key of newKeys) expect(seeded.has(key)).toBe(true);
  });

  it('grants Org Admin every new workspace:* and connected_apps:* permission', () => {
    const orgAdminPermissions = byName('Org Admin')?.permissions ?? [];
    for (const key of newKeys) {
      expect(orgAdminPermissions, `Org Admin missing ${key}`).toContain(key);
    }
  });

  it('does not grant the new permissions to Org Technician, Org Viewer, or partner non-admin roles', () => {
    const roleNames = ['Org Technician', 'Org Viewer', 'Partner Technician', 'Partner Viewer', 'Partner Billing', 'Partner Billing Viewer'];
    for (const roleName of roleNames) {
      const permissions = byName(roleName)?.permissions ?? [];
      for (const key of newKeys) {
        expect(permissions, `${roleName} unexpectedly received ${key}`).not.toContain(key);
      }
    }
  });
});

describe('agreements RBAC (W02)', () => {
  const byName = (name: string) => SYSTEM_ROLES.find((role) => role.name === name);

  it('seeds both agreements permission rows', () => {
    const keys = DEFAULT_PERMISSIONS.map((p) => `${p.resource}:${p.action}`);
    expect(keys).toContain('agreements:read');
    expect(keys).toContain('agreements:write');
  });

  it('Partner Billing can read and write agreements', () => {
    expect(byName('Partner Billing')!.permissions).toEqual(
      expect.arrayContaining(['agreements:read', 'agreements:write']),
    );
  });

  it('Partner Billing Viewer can read agreements but not write them', () => {
    const perms = byName('Partner Billing Viewer')!.permissions;
    expect(perms).toContain('agreements:read');
    expect(perms).not.toContain('agreements:write');
  });

  // Spec §4: templates are partner-scope in the UI today (partnerScopeOnly),
  // so Org Admin's grant set is deliberately unchanged by this wave.
  it('leaves Org Admin without an agreements grant', () => {
    const perms = byName('Org Admin')!.permissions;
    expect(perms).not.toContain('agreements:read');
    expect(perms).not.toContain('agreements:write');
  });
});

describe('agreements:send RBAC (#9075 W2a, OD7 B)', () => {
  const byName = (name: string) => SYSTEM_ROLES.find((role) => role.name === name)!;
  const MIGRATION = join(
    dirname(fileURLToPath(import.meta.url)),
    '../../migrations/2027-01-05-110000-agreements-send-permission.sql',
  );

  it('seeds the agreements:send permission row', () => {
    const keys = DEFAULT_PERMISSIONS.map((p) => `${p.resource}:${p.action}`);
    expect(keys).toContain('agreements:send');
  });

  it('Partner Billing can send agreements', () => {
    expect(byName('Partner Billing').permissions).toContain('agreements:send');
  });

  it('Partner Billing Viewer cannot send agreements', () => {
    expect(byName('Partner Billing Viewer').permissions).not.toContain('agreements:send');
  });

  // Back-fill is action-for-action from agreements:write: every seeded role
  // that can write agreements can send them, and no role gains send without it.
  it('every seeded role holding agreements:write also holds agreements:send, and vice versa', () => {
    for (const role of SYSTEM_ROLES) {
      const perms = role.permissions as readonly string[];
      expect(perms.includes('agreements:send'), role.name).toBe(perms.includes('agreements:write'));
    }
  });

  // A fresh install seeds from DEFAULT_PERMISSIONS, an upgrade from the
  // migration: the two descriptions must be byte-identical.
  it('the seeded description is byte-identical to the migration', () => {
    const seeded = DEFAULT_PERMISSIONS.find((p) => p.resource === 'agreements' && p.action === 'send');
    expect(seeded).toBeDefined();
    const sql = readFileSync(MIGRATION, 'utf8');
    expect(sql).toContain(`VALUES ('agreements', 'send', '${seeded!.description}')`);
  });
});

// Spec D2: docs/superpowers/specs/2026-09-18-mfa-required-default-new-partners-design.md
// New partners default to security.requireMfa=true. The first-boot Default
// Partner follows that default in production, like every other new partner.
// Development/test must OPT OUT: the dev bootstrap admin logs in without a
// factor, and a forced-enrolment wall on every fresh local stack is the
// 2026-09-08 R1 lockout replayed locally. Both branches are pinned here so a
// future "cleanup" in either direction fails.
describe('Default Partner seed settings', () => {
  it('keeps requireMfa=false in the dev constant while still carrying the other new-partner defaults', () => {
    expect(DEV_SEED_DEFAULT_PARTNER_SETTINGS).toEqual({
      ticketing: { inbound: { enabled: false } },
      security: { requireMfa: false },
    });
  });

  it('production first boot: the Default Partner gets the standard new-partner defaults (Require MFA on)', () => {
    const admin = resolveBootstrapAdminConfig({
      NODE_ENV: 'production',
      BREEZE_BOOTSTRAP_ADMIN_EMAIL: 'owner@example.test',
      BREEZE_BOOTSTRAP_ADMIN_PASSWORD: 'operator-generated-credential-32-chars',
    });
    expect(resolveDefaultPartnerSeedSettings(admin)).toEqual({
      ticketing: { inbound: { enabled: false } },
      security: { requireMfa: true },
    });
  });

  it.each(['development', 'test'])('%s first boot: the Default Partner keeps the dev opt-out (Require MFA off)', (nodeEnv) => {
    const admin = resolveBootstrapAdminConfig({ NODE_ENV: nodeEnv });
    expect(resolveDefaultPartnerSeedSettings(admin)).toEqual(DEV_SEED_DEFAULT_PARTNER_SETTINGS);
  });

  it('returns a fresh object, so a caller cannot mutate the shared dev constant', () => {
    const settings = resolveDefaultPartnerSeedSettings({ isProduction: false }) as {
      security: { requireMfa: boolean };
    };
    settings.security.requireMfa = true;
    expect(DEV_SEED_DEFAULT_PARTNER_SETTINGS).toEqual({
      ticketing: { inbound: { enabled: false } },
      security: { requireMfa: false },
    });
  });
});

describe('ai_sessions:use (#6396)', () => {
  const byName = (name: string) => SYSTEM_ROLES.find((r) => r.name === name)!;
  it('is seeded in the permission catalog', () => {
    expect(DEFAULT_PERMISSIONS.some((p) => p.resource === 'ai_sessions' && p.action === 'use')).toBe(true);
  });
  it('is granted to Org Admin, Org Technician and Partner Technician so they can open chat', () => {
    expect(byName('Org Admin').permissions).toContain('ai_sessions:use');
    expect(byName('Org Technician').permissions).toContain('ai_sessions:use');
    expect(byName('Partner Technician').permissions).toContain('ai_sessions:use');
  });
  it('is NOT granted to viewer or billing roles', () => {
    for (const name of ['Org Viewer', 'Partner Viewer', 'Partner Billing', 'Partner Billing Viewer']) {
      expect(byName(name).permissions).not.toContain('ai_sessions:use');
    }
  });
});

describe('webhooks:read', () => {
  const byName = (name: string) => SYSTEM_ROLES.find((r) => r.name === name)!;

  it('is seeded in the permission catalog and registered in PERMISSION_GRANTS', () => {
    expect(DEFAULT_PERMISSIONS.some((p) => p.resource === 'webhooks' && p.action === 'read')).toBe(true);
    expect(PERMISSION_GRANTS.WEBHOOKS_READ).toEqual({ resource: 'webhooks', action: 'read' });
  });

  it('is granted to Org Admin, Org Technician and Partner Technician', () => {
    for (const name of ['Org Admin', 'Org Technician', 'Partner Technician']) {
      expect(byName(name).permissions, `${name} missing webhooks:read`).toContain('webhooks:read');
    }
  });

  it('is NOT granted to viewer, billing or security-approver roles', () => {
    for (const name of [
      'Org Viewer', 'Partner Viewer', 'Partner Billing', 'Partner Billing Viewer',
      'Security Approver', 'Partner Security Approver',
    ]) {
      expect(byName(name).permissions, `${name} unexpectedly received webhooks:read`).not.toContain('webhooks:read');
    }
  });

  it('Partner Admin covers webhooks:read via the wildcard grant', () => {
    expect(byName('Partner Admin').permissions).toEqual(['*:*']);
  });
});
