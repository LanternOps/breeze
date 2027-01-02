/**
 * What one `GET /groups/unconverted-saved-filters` reads and builds for N rows
 * (#13435 item 5), with the real classification (`checkConvertedOrgGroup`)
 * over a mocked database: the organization's group-reference graph is built
 * once per organization per request, not once per row. Each build reads every
 * rule group's stored rule once, so the test counts those reads.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  rows: [] as Record<string, unknown>[],
  selects: [] as string[],
  ruleReads: 0,
}));

vi.mock('../db', async () => {
  const schema = await vi.importActual<typeof import('../db/schema')>('../db/schema');
  const chain = (resolve: (table: unknown) => unknown) => {
    let table: unknown;
    let limit: number | undefined;
    const proxy: any = new Proxy({}, {
      get(_target, prop) {
        if (prop === 'then') {
          const promise = Promise.resolve().then(() => resolve(table)).then((rows) => (limit === undefined ? rows : (rows as unknown[]).slice(0, limit)));
          return promise.then.bind(promise);
        }
        return (...args: unknown[]) => {
          if (prop === 'from') table = args[0];
          if (prop === 'limit') limit = args[0] as number;
          return proxy;
        };
      },
    });
    return proxy;
  };
  return {
    db: {
      select: vi.fn(() => chain((table) => {
        if (table === schema.savedFilters) { state.selects.push('saved_filters'); return state.rows; }
        if (table === schema.organizations) {
          state.selects.push('organizations');
          return [...new Set(state.rows.map((row) => row.orgId))].map((id) => ({ id, partnerId: 'partner-1' }));
        }
        state.selects.push('other');
        return [];
      })),
    },
    withDbTransaction: vi.fn((fn: () => unknown) => fn()),
    getCurrentDbAccessContext: () => ({ scope: 'organization' }),
    runOutsideDbContext: (fn: () => unknown) => fn(),
    withSystemDbAccessContext: (fn: () => unknown) => fn(),
    hasDbAccessContext: () => true,
  };
});
vi.mock('../services/redis', () => ({ getRedis: () => null, getBullMQConnection: () => ({}) }));

/** Three rule groups that reference one another, each counting reads of its stored rule. */
function countedRuleGroups(orgId: string) {
  const ids = [1, 2, 3].map((n) => `${orgId.slice(0, 8)}-0000-4000-8000-00000000000${n}`);
  return ids.map((id, index) => {
    const rule = { operator: 'AND', conditions: [{ field: 'groupId', operator: 'equals', value: ids[(index + 1) % ids.length] }] };
    return {
      id, name: `g${index}`, siteId: null,
      get filterConditions() { state.ruleReads += 1; return rule; },
    };
  });
}

vi.mock('../services/groupFilterRefs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/groupFilterRefs')>()),
  readOrgRuleGroups: vi.fn(async (orgId: string) => countedRuleGroups(orgId)),
}));
vi.mock('../services/deviceGroupOwnership', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/deviceGroupOwnership')>()),
  deviceGroupIdsTakenByAnyOwner: vi.fn(async () => new Set<string>()),
  findPartnerOwnedGroupIdsOfPartner: vi.fn(async () => []),
}));

import { readOrgRuleGroups } from '../services/groupFilterRefs';
import { deviceGroupIdsTakenByAnyOwner } from '../services/deviceGroupOwnership';
import { listUnconvertedSavedFilters } from './groupsUnconverted';

const ORG_A = '11111111-1111-4111-8111-111111111111';
const ORG_B = '22222222-2222-4222-8222-222222222222';
const VALID_RULE = { operator: 'AND', conditions: [{ field: 'hostname', operator: 'equals', value: 'x' }] };

let seq = 0;
function row(orgId: string) {
  seq += 1;
  return {
    id: `00000000-0000-4000-8000-${String(seq).padStart(12, '0')}`, orgId, name: 'Filter', description: null,
    conditions: VALID_RULE, updatedAtRaw: '2026-01-01 00:00:00',
  };
}

describe('listUnconvertedSavedFilters reads per request (#13435)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.rows = [];
    state.selects = [];
    state.ruleReads = 0;
  });

  it('builds each organization\'s reference graph once per request, whatever the number of rows', async () => {
    const perOrg = 250;
    state.rows = [...Array.from({ length: perOrg }, () => row(ORG_A)), ...Array.from({ length: perOrg }, () => row(ORG_B))];

    const page = await listUnconvertedSavedFilters([ORG_A, ORG_B]);

    expect(page.data).toEqual([]);
    // Reads: the rows, their organizations, one id check, one rule-group read per organization.
    expect(state.selects).toEqual(['saved_filters', 'organizations']);
    expect(deviceGroupIdsTakenByAnyOwner).toHaveBeenCalledTimes(1);
    expect(readOrgRuleGroups).toHaveBeenCalledTimes(2);
    // Three rule groups per organization, each stored rule read once per graph build: one build per organization.
    expect(state.ruleReads).toBe(2 * 3);
  });
});
