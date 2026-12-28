import { beforeEach, describe, expect, it, vi } from 'vitest';

const { getCurrentDbAccessContextMock } = vi.hoisted(() => ({
  getCurrentDbAccessContextMock: vi.fn(() => ({ scope: 'system' })),
}));

vi.mock('../db', () => ({
  getCurrentDbAccessContext: getCurrentDbAccessContextMock,
}));

import { getTableName } from 'drizzle-orm';
import {
  assertNoMembershipOutsideScope,
  listAccountMemberships,
  MembershipOutsideScopeError,
} from './membershipOutsideScope';

type Call = { table: string; joined: string[]; lock: string | null; fields: string[] | null };

/**
 * Minimal tx double: records every SELECT (table, joins, row lock) and answers
 * each one from `rows[table]`.
 */
function fakeTx(rows: Record<string, unknown[]>) {
  const calls: Call[] = [];
  const tx = {
    select: vi.fn((fields?: Record<string, unknown>) => {
      const call: Call = { table: '', joined: [], lock: null, fields: fields ? Object.keys(fields) : null };
      calls.push(call);
      const builder: any = {
        from: (table: any) => { call.table = getTableName(table); return builder; },
        innerJoin: (table: any) => { call.joined.push(getTableName(table)); return builder; },
        where: () => builder,
        limit: () => builder,
        for: (mode: string) => { call.lock = mode; return builder; },
        then: (resolve: (v: unknown[]) => unknown, reject: (e: unknown) => unknown) => {
          let result = (rows[call.table] ?? []) as Array<Record<string, unknown>>;
          // A partner-scope org-membership read that joins `organizations` exists
          // to keep only organizations of OTHER partners; model that filter.
          if (call.table === 'organization_users' && call.joined.includes('organizations')) {
            result = result.filter((r) => r.partnerId !== PARTNER.partnerId);
          }
          // Project the selected columns, so a column the code never selects
          // reads as undefined.
          if (call.fields) {
            const keys = call.fields;
            result = result.map((r) => Object.fromEntries(keys.map((k) => [k, r[k]])));
          }
          return Promise.resolve(result).then(resolve, reject);
        },
      };
      return builder;
    }),
  };
  return { tx, calls };
}

const USER = '11111111-1111-4111-8111-111111111111';
const ORG = { scope: 'organization' as const, orgId: '22222222-2222-4222-8222-222222222222' };
const PARTNER = { scope: 'partner' as const, partnerId: '33333333-3333-4333-8333-333333333333' };

beforeEach(() => {
  getCurrentDbAccessContextMock.mockReturnValue({ scope: 'system' });
});

describe('listAccountMemberships', () => {
  it('returns every organization and partner membership', async () => {
    const { tx } = fakeTx({
      organization_users: [{ orgId: 'org-a' }, { orgId: 'org-b' }],
      partner_users: [{ partnerId: 'partner-a' }],
    });
    expect(await listAccountMemberships(tx as never, USER)).toEqual({ orgIds: ['org-a', 'org-b'], partnerIds: ['partner-a'] });
  });

  it.each([['organization'], ['partner'], [undefined]])('refuses to run in a %s context', async (scope) => {
    getCurrentDbAccessContextMock.mockReturnValue(scope ? { scope } : (undefined as never));
    const { tx, calls } = fakeTx({});
    await expect(listAccountMemberships(tx as never, USER)).rejects.toThrow(/system DB context/);
    expect(calls).toEqual([]);
  });
});

describe('assertNoMembershipOutsideScope', () => {
  it('locks the identity row FOR UPDATE before reading any membership', async () => {
    const { tx, calls } = fakeTx({ users: [{ id: USER }] });
    await assertNoMembershipOutsideScope(tx as never, USER, ORG);
    expect(calls[0]).toMatchObject({ table: 'users', joined: [], lock: 'update' });
    expect(calls.slice(1).map((c) => c.table)).toEqual(['partner_users', 'organization_users']);
  });

  it('organization scope: refuses a target with a partner membership', async () => {
    const { tx } = fakeTx({ users: [{ id: USER }], partner_users: [{ id: 'p' }] });
    await expect(assertNoMembershipOutsideScope(tx as never, USER, ORG)).rejects.toBeInstanceOf(MembershipOutsideScopeError);
  });

  it('organization scope: refuses a target with a membership in another organization', async () => {
    const { tx } = fakeTx({ users: [{ id: USER }], organization_users: [{ id: 'o' }] });
    await expect(assertNoMembershipOutsideScope(tx as never, USER, ORG)).rejects.toBeInstanceOf(MembershipOutsideScopeError);
  });

  it('organization scope: allows a target whose only membership is the caller organization', async () => {
    const { tx } = fakeTx({ users: [{ id: USER, isPlatformAdmin: false }] });
    await expect(assertNoMembershipOutsideScope(tx as never, USER, ORG)).resolves.toBeUndefined();
  });

  it('partner scope: refuses a target with a membership in another partner', async () => {
    const { tx } = fakeTx({ users: [{ id: USER }], partner_users: [{ id: 'p' }] });
    await expect(assertNoMembershipOutsideScope(tx as never, USER, PARTNER)).rejects.toBeInstanceOf(MembershipOutsideScopeError);
  });

  it('partner scope: refuses a target with a membership in an organization of another partner', async () => {
    const { tx } = fakeTx({ users: [{ id: USER }], organization_users: [{ id: 'o', partnerId: 'other-partner' }] });
    await expect(assertNoMembershipOutsideScope(tx as never, USER, PARTNER)).rejects.toBeInstanceOf(MembershipOutsideScopeError);
  });

  it('partner scope: a membership in another partner\'s organization gets the neutral refusal, not the membership type', async () => {
    const { tx } = fakeTx({ users: [{ id: USER }], organization_users: [{ id: 'o', partnerId: 'other-partner' }] });
    const err = await assertNoMembershipOutsideScope(tx as never, USER, PARTNER).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(MembershipOutsideScopeError);
    expect(err).toMatchObject({ reason: 'outside_scope' });
    expect((err as Error).message).toMatch(/outside this partner/);
    expect((err as Error).message).not.toMatch(/customer organization/);
  });

  it('partner scope: refuses a target that is also a member of an organization of the same partner', async () => {
    // The partner-scope rank check compares only the partner role; the
    // account's role inside the organization is never compared, so the
    // account-wide mutation is refused.
    const { tx } = fakeTx({ users: [{ id: USER }], organization_users: [{ id: 'o', partnerId: PARTNER.partnerId }] });
    await expect(assertNoMembershipOutsideScope(tx as never, USER, PARTNER)).rejects.toThrow(/member of a customer organization/);
  });

  it.each([
    ['organization', ORG],
    ['partner', PARTNER],
  ] as const)('%s scope: refuses a platform administrator even with no membership outside the scope', async (_label, scope) => {
    const { tx, calls } = fakeTx({ users: [{ id: USER, isPlatformAdmin: true }] });
    const err = await assertNoMembershipOutsideScope(tx as never, USER, scope).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(MembershipOutsideScopeError);
    expect(err).toMatchObject({ reason: 'platform_admin' });
    // The refusal does not tell a tenant administrator the account's
    // platform role: it reads like any other account-wide refusal.
    expect((err as Error).message).not.toMatch(/platform/i);
    // The flag is read on the locked identity row itself.
    expect(calls[0]).toMatchObject({ table: 'users', lock: 'update' });
    expect(calls[0]?.fields).toContain('isPlatformAdmin');
  });

  it('partner scope: allows a target whose only membership is the caller partner', async () => {
    const { tx } = fakeTx({ users: [{ id: USER, isPlatformAdmin: false }] });
    await expect(assertNoMembershipOutsideScope(tx as never, USER, PARTNER)).resolves.toBeUndefined();
  });

  it('carries a scope-specific message', async () => {
    const org = fakeTx({ users: [{ id: USER }], partner_users: [{ id: 'p' }] });
    await expect(assertNoMembershipOutsideScope(org.tx as never, USER, ORG)).rejects.toThrow(/outside this organization/);
    const partner = fakeTx({ users: [{ id: USER }], partner_users: [{ id: 'p' }] });
    await expect(assertNoMembershipOutsideScope(partner.tx as never, USER, PARTNER)).rejects.toThrow(/outside this partner/);
  });

  it('fails closed outside a system DB context, where RLS could hide memberships', async () => {
    getCurrentDbAccessContextMock.mockReturnValue({ scope: 'organization' });
    const { tx, calls } = fakeTx({ users: [{ id: USER }] });
    await expect(assertNoMembershipOutsideScope(tx as never, USER, ORG)).rejects.toThrow(/system DB context/);
    expect(calls).toHaveLength(0);
    expect(() => new MembershipOutsideScopeError('organization')).not.toThrow();
  });

  it('fails closed with no DB context at all', async () => {
    getCurrentDbAccessContextMock.mockReturnValue(undefined as never);
    const { tx } = fakeTx({ users: [{ id: USER }] });
    await expect(assertNoMembershipOutsideScope(tx as never, USER, ORG)).rejects.toThrow(/system DB context/);
  });
});
