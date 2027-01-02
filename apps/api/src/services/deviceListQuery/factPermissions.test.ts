import { describe, expect, it, vi } from 'vitest';
import { eq, type SQL } from 'drizzle-orm';
import type { PgColumn } from 'drizzle-orm/pg-core';
import { DEVICE_FACTS, type DeviceFactFamily, type DeviceFactFamilyDefinition, type DeviceListQueryInput } from '@breeze/shared';

vi.mock('../../db', () => ({ db: {} }));

import { assertFactPermissions, factNamesInFilter, factNamesInQuery } from './factPermissions';
import { readDeviceListCounts } from './counts';
import { DeviceListQueryError } from './errors';
import { runDeviceListExport } from './export';
import { runDeviceListQuery } from './run';
import type { DeviceListAuth, DeviceListPermissions } from './scope';
import { preflightMatchingTargets, resolveMatchingTargets } from './targets';

/** `security` as a family that needs `audit:read`. */
const FAMILIES: Record<DeviceFactFamily, DeviceFactFamilyDefinition> = {
  ...DEVICE_FACTS,
  security: { ...DEVICE_FACTS.security, permission: { resource: 'audit', action: 'read' } },
};
const holding = (...grants: Array<[string, string]>): DeviceListPermissions =>
  ({ permissions: grants.map(([resource, action]) => ({ resource, action })) });
const READER = holding(['devices', 'read']);
const query = (over: Record<string, unknown> = {}) => ({ scope: {}, class: 'agent', page: 1, pageSize: 50, ...over }) as DeviceListQueryInput;
const leaf = (field: string) => ({ field, operator: 'equals', value: true });
const and = (...conditions: unknown[]) => ({ operator: 'AND', conditions });

const refusal = (names: readonly string[], permissions: DeviceListPermissions, families = FAMILIES): DeviceListQueryError | null => {
  try {
    assertFactPermissions(names, permissions, families);
    return null;
  } catch (error) {
    if (error instanceof DeviceListQueryError) return error;
    throw error;
  }
};

/** Every way a request names the family's facts. */
const NAMED: Array<[string, Record<string, unknown>]> = [
  ['include', { include: [{ name: 'onedrive' }, { name: 'securityStatus' }] }],
  ['a filter', { filter: and(leaf('hostname'), leaf('securityStatus.firewallEnabled')) }],
  ['a nested filter', { filter: and(and({ operator: 'OR', conditions: [leaf('hostname'), leaf('securityStatus.firewallEnabled')] })) }],
  ['the sort', { sort: { key: 'securityStatus.encryptionStatus', dir: 'asc' } }],
  ['a sort key that is no fact', { sort: { key: 'securityStatus.riskLevel', dir: 'asc' } }],
];

describe('the facts a request names', () => {
  it.each(NAMED)('finds a family in %s', (_label, over) => {
    expect(refusal(factNamesInQuery(query(over)), READER)).toMatchObject({ status: 403, errorCode: 'ACCESS_DENIED' });
  });

  it('finds a family in a count\'s filter and an export column', () => {
    expect(refusal(factNamesInFilter(and(and(leaf('securityStatus.firewallEnabled'))) as never), READER)?.status).toBe(403);
    expect(refusal(['securityStatus'], READER)?.status).toBe(403);
  });

  it('names nothing in a request without facts', () => {
    const names = factNamesInQuery(query({ include: [{ name: 'patch' }], filter: and(leaf('hostname')), sort: { key: 'patch.pending', dir: 'asc' } }));
    expect(refusal(names, READER)).toBeNull();
    expect(refusal(factNamesInFilter(undefined), READER)).toBeNull();
  });

  it('another projection whose name starts alike is another one', () => {
    expect(refusal(['securityStatusHistory', 'securityStatusHistory.at'], READER)).toBeNull();
  });
});

describe('assertFactPermissions', () => {
  it("403 ACCESS_DENIED without the family's permission, or without a permissions object", () => {
    for (const permissions of [READER, holding(), { allowedSiteIds: [] }, undefined]) {
      expect(refusal(['securityStatus'], permissions)).toMatchObject({ status: 403, errorCode: 'ACCESS_DENIED' });
    }
  });

  it("the family's permission, or every permission, is enough", () => {
    for (const permissions of [holding(['audit', 'read']), holding(['*', '*'])]) {
      expect(refusal(['securityStatus', 'securityStatus.provider'], permissions)).toBeNull();
    }
  });

  it('no family permission means devices:read is enough', () => {
    for (const { projection } of Object.values(DEVICE_FACTS)) {
      expect(refusal([projection, `${projection}.reported`], READER, DEVICE_FACTS), projection).toBeNull();
      expect(refusal([projection], undefined, DEVICE_FACTS), projection).toBeNull();
    }
    expect(refusal(['onedrive'], READER)).toBeNull();
  });
});

describe('every list read refuses before it reads', () => {
  const ORG = '00000000-0000-4000-8000-000000000001';
  const auth = {
    scope: 'organization', orgId: ORG, partnerId: null, partnerOrgAccess: null, accessibleOrgIds: [ORG],
    canAccessOrg: (id: string) => id === ORG,
    orgCondition: (column: PgColumn): SQL => eq(column, ORG),
  } as unknown as DeviceListAuth;
  const include = [{ name: 'securityStatus' }];
  const counted = and(leaf('securityStatus.firewallEnabled')) as never;

  /** `db` is empty here: a read before the refusal would be another error. */
  const refused = async (run: () => Promise<unknown>) => {
    const family = DEVICE_FACTS.security;
    family.permission = { resource: 'audit', action: 'read' };
    try {
      await expect(run()).rejects.toMatchObject({ status: 403, errorCode: 'ACCESS_DENIED' });
    } finally {
      delete family.permission;
    }
  };

  it.each(NAMED)('rows, counts, export and targets, for a family in %s', async (_label, over) => {
    const q = query(over);
    await refused(() => runDeviceListQuery(auth, READER, q));
    await refused(() => readDeviceListCounts(auth, READER, q, [{ key: 'total' }]));
    await refused(() => runDeviceListExport(auth as never, READER, { query: q, columns: ['hostname'] }));
    await refused(() => preflightMatchingTargets(auth, READER, { query: q, excluded: [], actions: ['reboot'] }));
    await refused(() => resolveMatchingTargets(auth, READER, { query: q, excluded: [], action: 'reboot' }));
  });

  it("a count's filter alone, and an export column alone", async () => {
    await refused(() => readDeviceListCounts(auth, READER, query(), [{ key: 'total' }, { key: 'on', filter: counted }]));
    await refused(() => runDeviceListExport(auth as never, READER, {
      query: query(), columns: ['hostname'], projectionColumns: [{ header: 'Firewall', projection: 'securityStatus', field: 'firewallEnabled' }],
    }));
    await refused(() => runDeviceListExport(auth as never, READER, { query: query({ include }), columns: ['hostname'] }));
  });
});
