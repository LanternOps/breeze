import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  order: [] as string[],
  userRows: [] as Array<{ id: string }>,
  authorityByOrg: new Map<string, unknown>(),
  resolverCalls: [] as string[],
  ambient: undefined as { scope: string } | undefined,
}));

// `db` serves the users probe (`select`) and the savepointed resolver
// (`transaction` → `execute`); the resolver answer is keyed by the org id it
// was asked about, read off the compiled query's params.
vi.mock('../db', async () => {
  const { PgDialect } = await import('drizzle-orm/pg-core');
  const dialect = new PgDialect();
  return {
    db: {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: async () => {
              m.order.push('users-probe');
              return m.userRows;
            },
          }),
        }),
      }),
      transaction: async (fn: (sp: unknown) => Promise<unknown>) =>
        fn({
          execute: async (q: Parameters<InstanceType<typeof PgDialect>['sqlToQuery']>[0]) => {
            const orgId = String(dialect.sqlToQuery(q).params[1]);
            m.resolverCalls.push(orgId);
            const authority = m.authorityByOrg.get(orgId) ?? null;
            return [{ authority, requesters: { 'user-1': { platformAdmin: false, memberships: authority ? [authority] : [] } } }];
          },
        }),
    },
    getCurrentDbAccessContext: () => m.ambient,
    runOutsideDbContext: async (fn: () => Promise<unknown>) => {
      m.order.push('enter-outside');
      try { return await fn(); } finally { m.order.push('exit-outside'); }
    },
    withSystemDbAccessContext: async (fn: () => Promise<unknown>) => {
      m.order.push('enter-system');
      try { return await fn(); } finally { m.order.push('exit-system'); }
    },
  };
});

import { db } from '../db';
import {
  devicesOutsideRequesterScriptAuthority,
  findDevicesOutsideRequesterScriptAuthority,
  requesterMayRunScriptOn,
} from './scriptRequesterAuthority';
import type { UserPermissions } from './permissions';

const EXECUTE = { resource: 'scripts', action: 'execute' };

const partnerAuthority = (over: Record<string, unknown> = {}) => ({
  scope: 'partner', roleId: 'r', orgAccess: 'all', allowedOrgIds: null, allowedSiteIds: null,
  permissions: [EXECUTE], ...over,
});

const perms = (over: Partial<UserPermissions> = {}): UserPermissions => ({
  permissions: [EXECUTE], partnerId: null, orgId: 'org-a', roleId: 'r',
  scope: 'organization', ...over,
} as UserPermissions);

const target = (id: string, orgId = 'org-a', siteId = 'site-a') => ({ id, orgId, siteId });

beforeEach(() => {
  m.order.length = 0;
  m.userRows = [{ id: 'user-1' }];
  m.authorityByOrg.clear();
  m.resolverCalls.length = 0;
  m.ambient = undefined;
});

describe('requesterMayRunScriptOn — the rule delivery and admission share (#13624)', () => {
  it('refuses a requester with no membership (the resolver found none)', () => {
    expect(requesterMayRunScriptOn(null, target('d'))).toBe(false);
  });

  it('refuses without scripts:execute', () => {
    expect(requesterMayRunScriptOn(perms({ permissions: [{ resource: 'devices', action: 'read' }] }), target('d'))).toBe(false);
  });

  it('refuses a partner member whose org access does not cover the device org', () => {
    expect(requesterMayRunScriptOn(
      perms({ scope: 'partner', orgId: 'org-a', orgAccess: 'selected', allowedOrgIds: [] }),
      target('d'),
    )).toBe(false);
  });

  it('refuses a device outside a restricted site allowlist', () => {
    expect(requesterMayRunScriptOn(perms({ allowedSiteIds: ['site-b'] }), target('d'))).toBe(false);
  });

  it('allows a member holding scripts:execute with access to the org and site', () => {
    expect(requesterMayRunScriptOn(perms(), target('d'))).toBe(true);
    expect(requesterMayRunScriptOn(perms({ scope: 'partner', orgAccess: 'all' }), target('d'))).toBe(true);
  });
});

describe('devicesOutsideRequesterScriptAuthority', () => {
  it('asks the resolver once per org and returns only the devices outside authority', async () => {
    m.authorityByOrg.set('org-a', partnerAuthority());
    // org-b: no membership answer → every org-b device is outside.

    const outside = await devicesOutsideRequesterScriptAuthority(db as never, 'user-1', [
      target('a1'), target('a2'), target('b1', 'org-b'), target('b2', 'org-b'),
    ]);

    expect([...outside].sort()).toEqual(['b1', 'b2']);
    expect(m.resolverCalls).toEqual(['org-a', 'org-b']);
  });
});

describe('findDevicesOutsideRequesterScriptAuthority — the admission entry point', () => {
  it('reads in its own system context, escaping the caller\'s first', async () => {
    const outside = await findDevicesOutsideRequesterScriptAuthority('user-1', [target('a1')]);

    expect([...outside]).toEqual(['a1']);
    expect(m.order).toEqual(['enter-outside', 'enter-system', 'users-probe', 'exit-system', 'exit-outside']);
  });

  it('joins an ambient system context instead of taking a second connection (fleet remediation chunk)', async () => {
    m.ambient = { scope: 'system' };

    const outside = await findDevicesOutsideRequesterScriptAuthority('user-1', [target('a1')]);

    expect([...outside]).toEqual(['a1']);
    expect(m.order).toEqual(['users-probe']);
  });

  it('escapes an ambient tenant-scoped context rather than reading users through it', async () => {
    m.ambient = { scope: 'organization' };

    await findDevicesOutsideRequesterScriptAuthority('user-1', [target('a1')]);

    expect(m.order).toEqual(['enter-outside', 'enter-system', 'users-probe', 'exit-system', 'exit-outside']);
  });

  it('does not refuse an id that is not a users row (delivery does not revalidate created_by NULL)', async () => {
    m.userRows = [];

    const outside = await findDevicesOutsideRequesterScriptAuthority('agent-id', [target('a1')]);

    expect(outside.size).toBe(0);
    expect(m.resolverCalls).toEqual([]);
  });

  it('opens no context for an empty target list', async () => {
    expect((await findDevicesOutsideRequesterScriptAuthority('user-1', [])).size).toBe(0);
    expect(m.order).toEqual([]);
  });

  it('propagates a resolver fault rather than reading it as "no authority"', async () => {
    const spy = vi.spyOn(db, 'transaction').mockRejectedValueOnce(new Error('resolver down'));
    await expect(findDevicesOutsideRequesterScriptAuthority('user-1', [target('a1')])).rejects.toThrow('resolver down');
    spy.mockRestore();
  });
});
