import { describe, expect, it, vi } from 'vitest';
import { PgDialect, type PgColumn } from 'drizzle-orm/pg-core';
import { eq, sql, type SQL } from 'drizzle-orm';
import { DEVICE_BULK_ACTIONS, LOCK_MIN_AGENT_VERSION_PARTS, type DeviceListQueryInput } from '@breeze/shared';

vi.mock('../../db', () => ({ db: {} }));

import { compileDeviceListQuery } from './run';
import type { DeviceListAuth } from './scope';
import { matchingAction, preflightStatement, resolutionStatement } from './targets';
import { DeviceListQueryError } from './errors';

const ORG = '00000000-0000-4000-8000-000000000001';
const auth = {
  scope: 'organization', orgId: ORG, partnerId: null, partnerOrgAccess: null, accessibleOrgIds: [ORG],
  canAccessOrg: (id: string) => id === ORG,
  orgCondition: (column: PgColumn): SQL => eq(column, ORG),
} as unknown as DeviceListAuth;
const query = (cls: DeviceListQueryInput['class']) => ({ scope: {}, class: cls, page: 1, pageSize: 50 }) as DeviceListQueryInput;
const render = (statement: SQL) => new PgDialect().sqlToQuery(statement);

describe('resolutionStatement', () => {
  it('reads at most maxTargets + 1 eligible ids', () => {
    for (const action of ['run-script', 'move-site'] as const) {
      const limits = DEVICE_BULK_ACTIONS[action];
      const { sql, params } = render(resolutionStatement(compileDeviceListQuery(auth, undefined, query('all')), limits, []));
      const limit = /LIMIT \$(\d+)\)\s*$/.exec(sql);
      expect(limit, action).not.toBeNull();
      expect(params[Number(limit![1]) - 1], action).toBe(limits.maxTargets + 1);
    }
  });

  it('counts and ids come from one statement over the same classified set', () => {
    const { sql } = render(resolutionStatement(compileDeviceListQuery(auth, undefined, query('agent')), DEVICE_BULK_ACTIONS.reboot, ['agent:x']));
    expect(sql.match(/WITH matching AS/g)).toHaveLength(1);
    expect(sql).toContain('GROUP BY classified.skip');
    expect(sql).toContain('WHERE classified.skip IS NULL');
  });

  it('a group decision reads the listed devices in the statement that resolves them, and no other does', () => {
    const review = { state: sql`'proposed'::text`, field: 'admission.state', groupId: ORG, revision: 3 };
    const compiled = compileDeviceListQuery(auth, undefined, query('agent'));
    const { sql: decision } = render(resolutionStatement(compiled, DEVICE_BULK_ACTIONS['group-admit'], [], review));
    expect(decision.match(/WITH matching AS/g)).toHaveLength(1);
    for (const column of ['AS name', 'AS org_name', 'AS site_name', 'AS enrolled_at']) expect(decision, column).toContain(column);
    // The device's site is the one the scope matched on, not a later one.
    expect(decision).toContain('classified.site_id');
    const { sql: reboot } = render(resolutionStatement(compiled, DEVICE_BULK_ACTIONS.reboot, []));
    expect(reboot).not.toContain('AS org_name');
  });

  it('reads only the requested classes', () => {
    const { sql } = render(resolutionStatement(compileDeviceListQuery(auth, undefined, query('manual')), DEVICE_BULK_ACTIONS['delete-manual'], []));
    expect(sql).toMatch(/FROM "manual_assets"/i);
    expect(sql).not.toMatch(/FROM "(devices|discovered_assets)"/i);
  });
});

describe('lock skip rule (#14375)', () => {
  it('lock alone classifies by OS and agent version, from the shared minimum', () => {
    const { sql: lock } = render(resolutionStatement(compileDeviceListQuery(auth, undefined, query('agent')), DEVICE_BULK_ACTIONS.lock, []));
    expect(lock).toContain("'lockMacos'");
    expect(lock).toContain("'lockOsNotSupported'");
    expect(lock).toContain("'lockAgentUpgrade'");
    expect(lock).toContain(`ARRAY[${LOCK_MIN_AGENT_VERSION_PARTS.join(', ')}]::numeric[]`);
    const { sql: reboot } = render(resolutionStatement(compileDeviceListQuery(auth, undefined, query('agent')), DEVICE_BULK_ACTIONS.reboot, []));
    expect(reboot).not.toContain('lockAgentUpgrade');
  });

  it('the preflight count applies the same rule', () => {
    const { sql } = render(preflightStatement(compileDeviceListQuery(auth, undefined, query('agent')), [{ limits: DEVICE_BULK_ACTIONS.lock }], []));
    expect(sql).toContain("'lockAgentUpgrade'");
  });
});

describe('patch install skip rule (#14586)', () => {
  const compiled = () => compileDeviceListQuery(auth, undefined, query('agent'));

  it('patch install alone skips a device with nothing its install takes, read from its pending rows and approvals', () => {
    const { sql: install } = render(resolutionStatement(compiled(), DEVICE_BULK_ACTIONS['patch-install'], []));
    expect(install).toContain("'noApprovedPatches'");
    expect(install).toContain('"device_patches"');
    expect(install).toContain('"patch_approvals"');
    const { sql: scan } = render(resolutionStatement(compiled(), DEVICE_BULK_ACTIONS['patch-scan'], []));
    expect(scan).not.toContain('noApprovedPatches');
  });

  it('the preflight count applies the same rule', () => {
    const { sql } = render(preflightStatement(compiled(), [{ limits: DEVICE_BULK_ACTIONS['patch-install'] }], []));
    expect(sql).toContain("'noApprovedPatches'");
  });
});

describe('preflightStatement', () => {
  it('counts every requested action in one read', () => {
    const actions = (['reboot', 'move-site', 'delete-manual'] as const).map((id) => ({ limits: DEVICE_BULK_ACTIONS[id] }));
    const { sql } = render(preflightStatement(compileDeviceListQuery(auth, undefined, query('all')), actions, []));
    expect(sql.match(/WITH matching AS/g)).toHaveLength(1);
    for (const i of [0, 1, 2]) {
      expect(sql).toContain(`AS eligible_${i}`);
      expect(sql).toContain(`AS orgs_${i}`);
    }
  });
});

describe('matchingAction', () => {
  it('refuses an unknown action and every action offered on selected rows only', () => {
    expect(() => matchingAction('format-disk', ['action'])).toThrow(DeviceListQueryError);
    for (const [id, limits] of Object.entries(DEVICE_BULK_ACTIONS)) {
      if (limits.matching) expect(matchingAction(id, ['action']).id).toBe(id);
      else expect(() => matchingAction(id, ['action']), id).toThrow(/selected rows only/);
    }
  });
});

describe('maintenance skip rule', () => {
  const compiled = () => compileDeviceListQuery(auth, undefined, query('agent'));

  it('End maintenance takes a device whose lease runs, whatever its status column says, except a removed one', () => {
    const { sql } = render(resolutionStatement(compiled(), DEVICE_BULK_ACTIONS['maintenance-off'], []));
    expect(sql).toContain('"devices"."maintenance_until" > now()');
    expect(sql).toContain("WHEN NOT matching.in_maintenance THEN 'status'");
    expect(sql).toContain("matching.status = 'decommissioned'");
  });

  it('the preflight count applies the same rule', () => {
    const { sql } = render(preflightStatement(compiled(), [{ limits: DEVICE_BULK_ACTIONS['maintenance-off'] }], []));
    expect(sql).toContain("WHEN NOT matching.in_maintenance THEN 'status'");
  });

  it('no other action skips on the lease, Start maintenance included (it extends one)', () => {
    for (const [id, limits] of Object.entries(DEVICE_BULK_ACTIONS)) {
      if (id === 'maintenance-off') continue;
      expect(render(preflightStatement(compiled(), [{ limits }], [])).sql, id).not.toContain('WHEN NOT matching.in_maintenance');
    }
  });
});
