import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  live: null as unknown,
  subset: true,
  mfa: true,
  locked: null as unknown,
  updates: [] as Array<{ set: Record<string, unknown>; where: unknown }>,
}));

vi.mock('../../db', () => ({ db: {} }));
vi.mock('../../db/schema', () => ({
  reports: { id: 'reports.id', orgId: 'reports.orgId', partnerId: 'reports.partnerId', seriesId: 'reports.seriesId' },
}));
vi.mock('../../middleware/auth', () => ({ hasSatisfiedMfa: () => h.mfa }));
vi.mock('../../services/permissions', () => ({
  PERMISSIONS: { REPORTS_EXPORT: { resource: 'reports', action: 'export' } },
  hasPermission: (perms: any, resource: string, action: string) =>
    (perms?.permissions ?? []).some((p: any) => (p.resource === resource || p.resource === '*') && (p.action === action || p.action === '*')),
}));
vi.mock('./helpers', () => ({
  reportOwnerOfRow: (row: { orgId?: string | null; partnerId?: string | null }) =>
    row.orgId ? { orgId: row.orgId } : row.partnerId ? { partnerId: row.partnerId } : null,
  decodeOwnerKey: (owner: { orgId?: string; partnerId?: string }) => owner.partnerId !== undefined ? owner : owner.orgId,
  reportOwnerCondition: (owner: { orgId?: string }) => ({ owner }),
  resolveReportOwnerAuthority: vi.fn(async () => h.live),
}));
vi.mock('../../services/siteScope', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/siteScope')>();
  return { ...actual, isSiteScopeSubset: () => h.subset };
});

import {
  emailRecipientSetChanged,
  recipientChangeStamp,
  restampAfterRecipientChange,
  restampForRecipientChange,
} from './recipientRestamp';
import { siteScopeFingerprint, type SiteScopeV1 } from '../../services/siteScope';

const ORG_ID = '11111111-1111-4111-8111-111111111111';
const CREATOR = '22222222-2222-4222-8222-222222222222';
const EDITOR = '33333333-3333-4333-8333-333333333333';
const SITE_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const STORED_AT = new Date('2026-07-25T12:00:00.000Z');
const EXPORT_HOLDER = { permissions: [{ resource: '*', action: '*' }] } as any;
const WRITE_ONLY = { permissions: [{ resource: 'reports', action: 'write' }] } as any;
const restricted: SiteScopeV1 = { version: 1, kind: 'restricted', orgId: ORG_ID, siteIds: [SITE_A] };

const row = (overrides: Record<string, unknown> = {}) => ({
  id: 'rep1',
  orgId: ORG_ID,
  partnerId: null,
  seriesId: null,
  executionScopeVersion: 1,
  executionScopeKind: 'restricted' as const,
  executionScopeSiteIds: [SITE_A],
  executionScopeUserId: CREATOR,
  executionScopeFingerprint: siteScopeFingerprint(restricted),
  executionScopeCapturedAt: STORED_AT,
  executionScopePrincipalKind: 'user' as const,
  ...overrides,
});
/** A well-formed platform- or portal-stamped row: those principals only ever hold an unrestricted scope and no user. */
const nonUserRow = (principalKind: 'system' | 'portal_user') => row({
  executionScopeKind: 'unrestricted',
  executionScopeSiteIds: null,
  executionScopeUserId: null,
  executionScopeFingerprint: siteScopeFingerprint({ version: 1, kind: 'unrestricted', orgId: ORG_ID }),
  executionScopePrincipalKind: principalKind,
});
const executor = {
  select: vi.fn(() => ({
    from: () => ({ where: () => ({ limit: () => ({ for: async () => (h.locked ? [h.locked] : []) }) }) }),
  })),
  update: vi.fn(() => ({
    set: (set: Record<string, unknown>) => ({
      where: async (where: unknown) => { h.updates.push({ set, where }); },
    }),
  })),
} as any;
const auth = { user: { id: EDITOR }, token: { mfa: true } } as any;

beforeEach(() => {
  h.updates.length = 0;
  h.subset = true;
  h.mfa = true;
  h.live = {
    ok: true,
    authority: {
      principalKind: 'user',
      principalUserId: EDITOR,
      scope: { version: 1, kind: 'unrestricted', orgId: ORG_ID },
      capturedAt: new Date(),
      fingerprint: 'x',
    },
  };
  executor.update.mockClear();
  h.locked = row();
});

describe('emailRecipientSetChanged', () => {
  it('ignores case, spacing, order and duplicates', () => {
    expect(emailRecipientSetChanged(['A@x.test', 'b@x.test'], [' b@x.test', 'a@x.test', 'a@x.test'])).toBe(false);
    expect(emailRecipientSetChanged(undefined, [])).toBe(false);
  });
  it('sees an added, removed or replaced address', () => {
    expect(emailRecipientSetChanged(['a@x.test'], ['a@x.test', 'b@x.test'])).toBe(true);
    expect(emailRecipientSetChanged(['a@x.test'], [])).toBe(true);
    expect(emailRecipientSetChanged(['a@x.test'], ['b@x.test'])).toBe(true);
  });
});

describe('recipientChangeStamp', () => {
  it('names the caller as execution user and keeps the stored scope', () => {
    const stamp = recipientChangeStamp((h.live as any).authority, restricted, 'user');
    expect(stamp).toMatchObject({
      executionScopeUserId: EDITOR,
      executionScopePrincipalKind: 'user',
      executionScopeKind: 'restricted',
      executionScopeSiteIds: [SITE_A],
      executionScopeFingerprint: siteScopeFingerprint(restricted),
    });
    expect(stamp!.executionScopeCapturedAt).not.toEqual(STORED_AT);
  });
  it('leaves a legacy, platform or portal definition alone', () => {
    const authority = (h.live as any).authority;
    expect(recipientChangeStamp(authority, { version: 1, kind: 'legacy_unscoped', orgId: ORG_ID }, 'user')).toBeNull();
    expect(recipientChangeStamp(authority, restricted, 'system')).toBeNull();
    expect(recipientChangeStamp(authority, restricted, 'portal_user')).toBeNull();
    expect(recipientChangeStamp(authority, restricted, null)).toBeNull();
  });
});

describe('restampAfterRecipientChange', () => {
  it('an export holder with MFA becomes the execution user of the changed report', async () => {
    await expect(restampAfterRecipientChange(executor, row(), auth, EXPORT_HOLDER)).resolves.toBe(true);
    expect(h.updates).toHaveLength(1);
    expect(h.updates[0]!.set).toMatchObject({ executionScopeUserId: EDITOR, executionScopeSiteIds: [SITE_A] });
  });

  it('computes the stamp from the row as it stands under the lock, not the copy it was handed', async () => {
    h.locked = row({
      executionScopeKind: 'unrestricted',
      executionScopeSiteIds: null,
      executionScopeFingerprint: siteScopeFingerprint({ version: 1, kind: 'unrestricted', orgId: ORG_ID }),
    });
    await expect(restampAfterRecipientChange(executor, row(), auth, EXPORT_HOLDER)).resolves.toBe(true);
    expect(h.updates[0]!.set).toMatchObject({ executionScopeKind: 'unrestricted', executionScopeSiteIds: null });
  });

  it('says why it kept a stamp', async () => {
    await expect(restampForRecipientChange(executor, row(), auth, WRITE_ONLY)).resolves.toBe('caller_fails_rule');
    h.subset = false;
    await expect(restampForRecipientChange(executor, row(), auth, EXPORT_HOLDER)).resolves.toBe('caller_cannot_cover');
    h.subset = true;
    h.locked = nonUserRow('system');
    await expect(restampForRecipientChange(executor, row(), auth, EXPORT_HOLDER)).resolves.toBe('kept_by_design');
    h.locked = null;
    await expect(restampForRecipientChange(executor, row(), auth, EXPORT_HOLDER)).resolves.toBe('not_found');
    expect(executor.update).not.toHaveBeenCalled();
  });

  it.each([
    ['a caller without export', () => ({ perms: WRITE_ONLY })],
    ['a caller without MFA', () => { h.mfa = false; return { perms: EXPORT_HOLDER }; }],
    ['a series child (it runs as its series owner)', () => { h.locked = row({ seriesId: 'series-1' }); return { perms: EXPORT_HOLDER }; }],
    ['a caller whose live scope no longer covers the stored scope', () => { h.subset = false; return { perms: EXPORT_HOLDER }; }],
    ['a caller with no live authority', () => { h.live = { ok: false, reason: 'membership_removed' }; return { perms: EXPORT_HOLDER }; }],
  ])('keeps the stamp for %s', async (_name, arrange) => {
    const { perms, row: target } = arrange() as { perms: unknown; row?: ReturnType<typeof row> };
    await expect(restampAfterRecipientChange(executor, target ?? row(), auth, perms as any)).resolves.toBe(false);
    expect(executor.update).not.toHaveBeenCalled();
  });
});

describe('planRecipientRestamp checks the caller covers the report before keeping any stamp', () => {
  const legacy = () => row({
    executionScopeVersion: null,
    executionScopeKind: null,
    executionScopeSiteIds: null,
    executionScopeUserId: null,
    executionScopeFingerprint: null,
    executionScopeCapturedAt: null,
    executionScopePrincipalKind: null,
  });

  it.each([
    ['a legacy unscoped definition', legacy],
    ['a definition stamped for the platform', () => nonUserRow('system')],
    ['a definition stamped for a portal user', () => nonUserRow('portal_user')],
    ['a series child', () => row({ seriesId: 'series-1' })],
  ])('refuses a caller whose live scope does not cover %s', async (_name, locked) => {
    h.locked = locked();
    h.subset = false;
    await expect(restampForRecipientChange(executor, row(), auth, EXPORT_HOLDER)).resolves.toBe('caller_cannot_cover');
    expect(executor.update).not.toHaveBeenCalled();
  });

  it('refuses a caller with no live authority over a definition that keeps its stamp', async () => {
    h.locked = legacy();
    h.live = { ok: false, reason: 'membership_removed' };
    await expect(restampForRecipientChange(executor, row(), auth, EXPORT_HOLDER)).resolves.toBe('caller_cannot_cover');
  });

  it('refuses when the stored scope cannot be read, as the coverage check does', async () => {
    h.locked = row({ executionScopeVersion: null });
    await expect(restampForRecipientChange(executor, row(), auth, EXPORT_HOLDER)).resolves.toBe('caller_cannot_cover');
  });

  it.each([
    ['a legacy unscoped definition', legacy],
    ['a definition stamped for the platform', () => nonUserRow('system')],
    ['a definition stamped for a portal user', () => nonUserRow('portal_user')],
    ['a series child', () => row({ seriesId: 'series-1' })],
  ])('a covering caller still leaves %s stamped as it is', async (_name, locked) => {
    h.locked = locked();
    await expect(restampForRecipientChange(executor, row(), auth, EXPORT_HOLDER)).resolves.toBe('kept_by_design');
    expect(executor.update).not.toHaveBeenCalled();
  });
});
