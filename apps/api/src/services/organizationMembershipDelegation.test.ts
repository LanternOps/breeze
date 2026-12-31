import { describe, expect, it, vi } from 'vitest';
import type { db } from '../db';
import { resolveDelegatedSiteIds } from './organizationMembershipDelegation';

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

function transactionWithRows(membershipRows: unknown[], siteRows: unknown[] = []) {
  let selectIndex = 0;
  const select = vi.fn(() => {
    const rows = selectIndex++ === 0 ? membershipRows : siteRows;
    const terminal = { for: vi.fn().mockResolvedValue(rows) };
    return {
      from: () => ({
        where: () => ({
          ...terminal,
          limit: () => terminal,
        }),
      }),
    };
  });
  return { tx: { select } as unknown as Transaction, select };
}

describe('resolveDelegatedSiteIds', () => {
  it('inherits and deduplicates a restricted inviter scope when siteIds is omitted', async () => {
    const { tx, select } = transactionWithRows([{ siteIds: ['site-a', 'site-a', 'site-b'] }], [
      { id: 'site-a' },
      { id: 'site-b' },
    ]);

    await expect(resolveDelegatedSiteIds(tx, {
      inviterUserId: 'user-a',
      orgId: 'org-a',
    })).resolves.toEqual(['site-a', 'site-b']);
    expect(select).toHaveBeenCalledTimes(2);
  });

  it('allows only an explicit subset of a restricted inviter scope', async () => {
    const { tx } = transactionWithRows([{ siteIds: ['site-a', 'site-b'] }], [{ id: 'site-b' }]);
    await expect(resolveDelegatedSiteIds(tx, {
      inviterUserId: 'user-a',
      orgId: 'org-a',
      requestedSiteIds: ['site-b'],
    })).resolves.toEqual(['site-b']);
  });

  it('preserves an explicit empty scope as restricted-to-no-sites', async () => {
    const { tx, select } = transactionWithRows([{ siteIds: ['site-a'] }]);
    await expect(resolveDelegatedSiteIds(tx, {
      inviterUserId: 'user-a',
      orgId: 'org-a',
      requestedSiteIds: [],
    })).resolves.toEqual([]);
    expect(select).toHaveBeenCalledTimes(1);
  });

  it('rejects an explicit site outside the inviter scope before probing site existence', async () => {
    const { tx, select } = transactionWithRows([{ siteIds: ['site-a'] }]);
    await expect(resolveDelegatedSiteIds(tx, {
      inviterUserId: 'user-a',
      orgId: 'org-a',
      requestedSiteIds: ['site-hidden'],
    })).rejects.toMatchObject({ status: 403 });
    expect(select).toHaveBeenCalledTimes(1);
  });

  it('preserves unrestricted only for an unrestricted inviter', async () => {
    const { tx, select } = transactionWithRows([{ siteIds: null }]);
    await expect(resolveDelegatedSiteIds(tx, {
      inviterUserId: 'user-a',
      orgId: 'org-a',
    })).resolves.toBeNull();
    expect(select).toHaveBeenCalledTimes(1);
  });

  it('rejects an unknown or foreign site for an unrestricted inviter', async () => {
    const { tx } = transactionWithRows([{ siteIds: null }], []);
    await expect(resolveDelegatedSiteIds(tx, {
      inviterUserId: 'user-a',
      orgId: 'org-a',
      requestedSiteIds: ['not-in-org-a'],
    })).rejects.toMatchObject({ status: 400 });
  });

  it('fails closed if the inviter no longer has an organization membership', async () => {
    const { tx, select } = transactionWithRows([]);
    await expect(resolveDelegatedSiteIds(tx, {
      inviterUserId: 'user-a',
      orgId: 'org-a',
    })).rejects.toMatchObject({ status: 403 });
    expect(select).toHaveBeenCalledTimes(1);
  });

  describe('partner inviter (#12683 D4)', () => {
    const inviter = { kind: 'partner' as const, userId: 'partner-user', partnerId: 'partner-a' };

    it('writes an unrestricted member when siteIds is omitted, with no membership lock', async () => {
      const { tx, select } = transactionWithRows([]);
      await expect(resolveDelegatedSiteIds(tx, {
        inviterUserId: 'partner-user',
        orgId: 'org-a',
        inviter,
      })).resolves.toBeNull();
      expect(select).not.toHaveBeenCalled();
    });

    it('validates given sites against the org under FOR KEY SHARE', async () => {
      let terminal: { for: ReturnType<typeof vi.fn> } | undefined;
      const select = vi.fn(() => {
        terminal = { for: vi.fn().mockResolvedValue([{ id: 'site-a' }, { id: 'site-b' }]) };
        return { from: () => ({ where: () => terminal }) };
      });
      await expect(resolveDelegatedSiteIds({ select } as unknown as Transaction, {
        inviterUserId: 'partner-user',
        orgId: 'org-a',
        requestedSiteIds: ['site-a', 'site-b', 'site-a'],
        inviter,
      })).resolves.toEqual(['site-a', 'site-b']);
      expect(select).toHaveBeenCalledTimes(1);
      expect(terminal!.for).toHaveBeenCalledWith('key share');
    });

    it('refuses a site outside the org', async () => {
      const select = vi.fn(() => ({ from: () => ({ where: () => ({ for: vi.fn().mockResolvedValue([]) }) }) }));
      await expect(resolveDelegatedSiteIds({ select } as unknown as Transaction, {
        inviterUserId: 'partner-user',
        orgId: 'org-a',
        requestedSiteIds: ['not-in-org-a'],
        inviter,
      })).rejects.toMatchObject({ status: 400 });
    });

    it('refuses an empty list', async () => {
      const { tx, select } = transactionWithRows([]);
      await expect(resolveDelegatedSiteIds(tx, {
        inviterUserId: 'partner-user',
        orgId: 'org-a',
        requestedSiteIds: [],
        inviter,
      })).rejects.toMatchObject({ status: 400 });
      expect(select).not.toHaveBeenCalled();
    });
  });
});
