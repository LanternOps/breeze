import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { sent } = vi.hoisted(() => ({ sent: [] as string[] }));
vi.mock('../../db', () => ({ db: {}, runOutsideDbContext: (run: () => unknown) => run(), withDbAccessContext: (_context: unknown, run: () => unknown) => run() }));
const { facts } = vi.hoisted(() => ({ facts: {} as { registry?: import('../deviceFactTestFamily').DeviceFactTestRegistry } }));
vi.mock('../deviceFacts', () => ({
  deviceFactCompiler: (key: string) => facts.registry?.deviceFactCompiler(key),
  deviceFactRead: (family: 'security') => facts.registry?.deviceFactRead(family),
}));
vi.mock('../deviceFacts/ready', async () => ({ readyDeviceFactField: (await import('@breeze/shared')).deviceFactField }));
vi.mock('../filterEngine', async (importOriginal) => ({
  ...await importOriginal<typeof import('../filterEngine')>(),
  withFilterStatementTimeout: async (run: (tx: unknown) => Promise<unknown>) => run({
    execute: async (query: SQL) => {
      const text = new PgDialect().sqlToQuery(query).sql.replace(/\s+/g, ' ');
      if (text.includes("set_config('jit'")) return [];
      sent.push(text);
      return [{ count_0: 1, count_1: 2, count_2: 3 }];
    },
  }),
}));

import { deviceFactTestRegistry } from '../deviceFactTestFamily';
import { readDeviceListCounts } from './counts';
import { DEVICE_LIST_PROJECTIONS } from './projections';
import type { DeviceListAuth } from './scope';

facts.registry = deviceFactTestRegistry();
facts.registry.use(DEVICE_LIST_PROJECTIONS);

const auth = { scope: 'organization', partnerId: null, orgId: null, accessibleOrgIds: [], canAccessOrg: () => true, orgCondition: () => undefined } as unknown as DeviceListAuth;
const query = { scope: {}, class: 'agent', page: 1, pageSize: 50 } as never;
const tile = (key: string, field: string, operator: string, value: unknown) =>
  ({ key, filter: { operator: 'AND', conditions: [{ field, operator, value }] } }) as never;
const TILES = [
  tile('policy', 'securityStatus.passwordPolicyCompliant', 'equals', false),
  tile('admins', 'securityStatus.adminAccounts', 'greaterThan', 2),
  tile('firewall', 'securityStatus.firewallEnabled', 'equals', false),
];
const laterals = (text: string) => text.split('LEFT JOIN LATERAL').length - 1;

describe('tile counts of device facts (#15690)', () => {
  beforeEach(() => { sent.length = 0; });

  it('two tiles that test facts of one read join it once', async () => {
    const { counts } = await readDeviceListCounts(auth, undefined as never, query, TILES);
    expect(counts).toEqual({ policy: 1, admins: 2, firewall: 3 });
    await readDeviceListCounts(auth, undefined as never, query, [TILES[0]!]);
    expect(sent).toHaveLength(2);
    // The same joins whether one tile or two test it, beside the devices and not in a tile's own condition.
    expect(laterals(sent[0]!)).toBe(laterals(sent[1]!));
    expect(laterals(sent[1]!)).toBeGreaterThan(0);
    expect(sent[0]!).toMatch(/FROM "devices" LEFT JOIN LATERAL/);
    expect(sent[0]!).not.toContain('filter_row');
  });

  it('the same statement as with the projection', async () => {
    await readDeviceListCounts(auth, undefined as never, query, TILES);
    await readDeviceListCounts(auth, undefined as never, { ...(query as object), include: [{ name: 'securityStatus' }] } as never, TILES);
    expect(sent[0]).toBe(sent[1]);
  });
});
