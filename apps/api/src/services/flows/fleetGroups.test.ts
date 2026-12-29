import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * #14682 Task 3: the pre-approval digest covers a partner's own groups, and
 * binds their rules only. The digest of a partner group does not depend on the
 * organization a run reads it in, so the grant (owner `{ null, P }`) and every
 * run (`{ A, P }`) agree.
 */
const h = vi.hoisted(() => ({
  rows: [] as Array<Record<string, unknown>>,
  log: [] as string[],
}));

vi.mock('../../db', () => {
  const chain = (rows: () => unknown[]): unknown => {
    const proxy: unknown = new Proxy(() => {}, {
      get(_t, prop) {
        if (prop === 'then') return (res: (v: unknown) => void) => Promise.resolve(rows()).then(res);
        return () => proxy;
      },
    });
    return proxy;
  };
  const project = (rows: Array<Record<string, unknown>>, projection: Record<string, unknown>) =>
    rows.map((r) => Object.fromEntries(Object.entries(r).filter(([key]) => key in projection)));
  return {
    db: { select: (projection: Record<string, unknown>) => { h.log.push('db.select'); return chain(() => project(h.rows, projection)); } },
    runOutsideDbContext: (fn: () => unknown) => fn(),
    withSystemDbAccessContext: (fn: () => unknown, label?: string) => { h.log.push(`system:${label}`); return fn(); },
  };
});

import { loadDynamicGroupDefinitions } from './fleetGroups';

const P = '11111111-1111-4111-8111-111111111111';
const Q = '22222222-2222-4222-8222-222222222222';
const A = '33333333-3333-4333-8333-333333333333';
const B = '44444444-4444-4444-8444-444444444444';
const PARTNER_GROUP = '55555555-5555-4555-8555-555555555555';
const OTHER_PARTNER_GROUP = '66666666-6666-4666-8666-666666666666';
const ORG_A_GROUP = '77777777-7777-4777-8777-777777777777';
const ORG_B_GROUP = '88888888-8888-4888-8888-888888888888';
const STATIC_PARTNER_GROUP = '99999999-9999-4999-8999-999999999999';

const rules = { operator: 'AND', conditions: [{ field: 'osType', operator: 'equals', value: 'windows' }] };

beforeEach(() => {
  h.log.length = 0;
  h.rows = [
    { id: PARTNER_GROUP, orgId: null, partnerId: P, type: 'dynamic', filterConditions: rules, rules: null },
    { id: OTHER_PARTNER_GROUP, orgId: null, partnerId: Q, type: 'dynamic', filterConditions: rules, rules: null },
    { id: ORG_A_GROUP, orgId: A, partnerId: null, type: 'dynamic', filterConditions: rules, rules: null },
    { id: ORG_B_GROUP, orgId: B, partnerId: null, type: 'dynamic', filterConditions: rules, rules: null },
    { id: STATIC_PARTNER_GROUP, orgId: null, partnerId: P, type: 'static', filterConditions: null, rules: null },
  ];
});

const ALL = [PARTNER_GROUP, OTHER_PARTNER_GROUP, ORG_A_GROUP, ORG_B_GROUP, STATIC_PARTNER_GROUP];

describe('loadDynamicGroupDefinitions with partner groups (#14682)', () => {
  it('a partner group\'s digest is the same for the owner { null, P } and a run { A, P }; another partner\'s group is absent', async () => {
    const grant = await loadDynamicGroupDefinitions({ orgId: null, partnerId: P }, ALL);
    const run = await loadDynamicGroupDefinitions({ orgId: A, partnerId: P }, ALL);
    expect(Object.keys(grant)).toEqual([PARTNER_GROUP]);
    expect(grant[PARTNER_GROUP]).toMatch(/^[0-9a-f]{64}$/);
    expect(run[PARTNER_GROUP]).toBe(grant[PARTNER_GROUP]);
    // The run also binds its own organization's groups, never another organization's.
    expect(Object.keys(run).sort()).toEqual([ORG_A_GROUP, PARTNER_GROUP].sort());
    expect(h.log).toContain('system:flows.fleetGroups.definitions');
  });

  it('an organization owner keeps its own groups as before, and a static partner group has no digest', async () => {
    expect(Object.keys(await loadDynamicGroupDefinitions({ orgId: B, partnerId: null }, ALL))).toEqual([ORG_B_GROUP]);
    h.rows = h.rows.filter((r) => r.id === STATIC_PARTNER_GROUP);
    expect(await loadDynamicGroupDefinitions({ orgId: null, partnerId: P }, [STATIC_PARTNER_GROUP])).toEqual({});
  });

  it('a rule edit changes the digest; the digest reads no member', async () => {
    const before = (await loadDynamicGroupDefinitions({ orgId: null, partnerId: P }, [PARTNER_GROUP]))[PARTNER_GROUP];
    h.rows[0] = { ...h.rows[0], filterConditions: { ...rules, conditions: [{ field: 'osType', operator: 'equals', value: 'macos' }] } };
    const after = (await loadDynamicGroupDefinitions({ orgId: null, partnerId: P }, [PARTNER_GROUP]))[PARTNER_GROUP];
    expect(after).not.toBe(before);
  });

  it('no owner axis or no well-formed id reads nothing', async () => {
    expect(await loadDynamicGroupDefinitions({ orgId: null, partnerId: null }, ALL)).toEqual({});
    expect(await loadDynamicGroupDefinitions({ orgId: A, partnerId: P }, ['nope'])).toEqual({});
    expect(h.log).toEqual([]);
  });
});
