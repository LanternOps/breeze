import { describe, it, expect, vi, beforeEach } from 'vitest';

const { dbSelectMock, linkSelectMock, insertValuesMock, deleteWhereMock, systemContextMock, outsideMock, formLockMock, queryLog } = vi.hoisted(() => ({
  // Ordered log of the tables read and the row locks taken (with their
  // strength), for ordering asserts.
  queryLog: [] as Array<{ op: 'read' | 'lock'; table: unknown; strength?: string }>,
  dbSelectMock: vi.fn(),
  // `SELECT ... FOR UPDATE` on the parent ticket_forms row.
  formLockMock: vi.fn(async () => [{ id: 'form-1' }] as Array<{ id: string }>),
  // Reads awaited straight off `.where()` (the form's existing link rows).
  linkSelectMock: vi.fn(async () => [] as Array<{ orgId: string }>),
  insertValuesMock: vi.fn(),
  deleteWhereMock: vi.fn(),
  systemContextMock: vi.fn(),
  outsideMock: vi.fn(async () => new Set<string>())
}));

vi.mock('./orgLinkAccess', () => ({
  orgIdsOutsideCallerAccess: outsideMock
}));

vi.mock('../db', () => ({
  runOutsideDbContext: (fn: () => unknown) => fn(),
  withSystemDbAccessContext: (fn: () => unknown) => {
    systemContextMock();
    return fn();
  },
  // syncTicketFormOrgLinks runs its WRITE on the ambient request transaction
  // when one exists (the FK-seam fix); a truthy context makes it use `db`
  // directly, which is the mocked query builder these tests assert against.
  // Its org-ownership validation READ always escalates to a system context
  // (#2357) — systemContextMock counts those escalations.
  getCurrentDbAccessContext: () => ({ scope: 'partner' }),
  db: {
    select: vi.fn(() => ({
      from: vi.fn((table: unknown) => ({
        where: vi.fn(() => ({
          limit: vi.fn(() => dbSelectMock()),
          orderBy: vi.fn(() => dbSelectMock()),
          for: vi.fn((strength: string) => {
            queryLog.push({ op: 'lock', table, strength });
            return formLockMock();
          }),
          then: (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) => {
            queryLog.push({ op: 'read', table });
            return linkSelectMock().then(resolve, reject);
          }
        }))
      }))
    })),
    insert: vi.fn(() => ({
      values: vi.fn((v: unknown) => {
        insertValuesMock(v);
        return Promise.resolve();
      })
    })),
    delete: vi.fn(() => ({
      where: vi.fn((...args: unknown[]) => {
        deleteWhereMock(...args);
        return Promise.resolve();
      })
    }))
  }
}));

import {
  applyIntakeForm,
  getTicketFormForOrg,
  getTicketFormOrgLinkMap,
  syncTicketFormOrgLinks,
  TicketFormError
} from './ticketFormService';
import type { OrgLinkCaller } from './orgLinkAccess';
import { ticketFormOrgLinks, ticketForms } from '../db/schema';

const form = {
  id: 'form-1',
  orgId: null,
  partnerId: 'p-1',
  name: 'New user onboarding',
  description: null,
  categoryId: 'cat-1',
  fields: [
    { key: 'affected_user', label: 'Affected user', type: 'text', required: true },
    { key: 'needs_vpn', label: 'Needs VPN', type: 'checkbox', required: false }
  ],
  titleTemplate: 'Onboard {{affected_user}}',
  descriptionIntro: 'HR request.',
  defaultPriority: 'high',
  defaultTags: ['onboarding'],
  showInPortal: true,
  isActive: true,
  sortOrder: 0,
  version: 2,
  createdBy: null,
  createdAt: new Date(),
  updatedAt: new Date()
} as never;

describe('applyIntakeForm', () => {
  it('validates, composes subject/description, and snapshots responses', () => {
    const r = applyIntakeForm(form, { affected_user: 'jdoe@client.example', needs_vpn: true });
    expect(r.subjectFromForm).toBe('Onboard jdoe@client.example');
    expect(r.descriptionBlock).toContain('HR request.');
    expect(r.descriptionBlock).toContain('- **Affected user:** jdoe@client.example');
    expect(r.categoryId).toBe('cat-1');
    expect(r.defaultPriority).toBe('high');
    expect(r.defaultTags).toEqual(['onboarding']);
    expect(r.intakeSnapshot).toEqual({
      intakeForm: {
        formId: 'form-1',
        formName: 'New user onboarding',
        formVersion: 2,
        responses: { affected_user: 'jdoe@client.example', needs_vpn: true }
      }
    });
  });

  it('throws TicketFormError 400 with field detail on invalid responses', () => {
    try {
      applyIntakeForm(form, { needs_vpn: 'yes' });
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(TicketFormError);
      expect((err as TicketFormError).status).toBe(400);
      expect((err as TicketFormError).message).toContain('affected_user');
    }
  });
});

describe('getTicketFormForOrg', () => {
  beforeEach(() => vi.clearAllMocks());

  it('404 when missing', async () => {
    dbSelectMock.mockResolvedValueOnce([]);
    await expect(getTicketFormForOrg('nope', { id: 'org-1', partnerId: 'p-1' })).rejects.toMatchObject({ status: 404 });
  });

  it('400 when the form belongs to another tenant (org-owned-elsewhere AND partner-wide-elsewhere both fail)', async () => {
    dbSelectMock.mockResolvedValueOnce([{ ...(form as object), partnerId: 'p-OTHER' }]);
    await expect(getTicketFormForOrg('form-1', { id: 'org-1', partnerId: 'p-1' })).rejects.toMatchObject({ status: 400 });
    // Only the single form select ran — a tenant mismatch never reaches the
    // allowlist check.
    expect(dbSelectMock).toHaveBeenCalledTimes(1);
  });

  it('org-owned forms skip the allowlist check entirely (single select)', async () => {
    const orgOwned = { ...(form as object), orgId: 'org-1', partnerId: null };
    dbSelectMock.mockResolvedValueOnce([orgOwned]);
    await expect(getTicketFormForOrg('form-1', { id: 'org-1', partnerId: 'p-1' })).resolves.toMatchObject({ id: 'form-1' });
    expect(dbSelectMock).toHaveBeenCalledTimes(1);
  });

  // isOrgAllowedForPartnerWideForm now issues ONE query with two EXISTS
  // probes (anyLinks / linkForOrg) instead of fetching up to 500 link rows
  // and doing the membership check in JS — see ticketFormService.ts. The
  // second dbSelectMock resolution below stands in for that probe's row.
  it('resolves when partner-wide form has no link rows (allowlist not in effect)', async () => {
    dbSelectMock.mockResolvedValueOnce([form]); // form select
    dbSelectMock.mockResolvedValueOnce([{ anyLinks: false, linkForOrg: false }]); // probe: no links
    await expect(getTicketFormForOrg('form-1', { id: 'org-1', partnerId: 'p-1' })).resolves.toMatchObject({ id: 'form-1' });
  });

  it('resolves when partner-wide form has link rows that include this org', async () => {
    dbSelectMock.mockResolvedValueOnce([form]);
    dbSelectMock.mockResolvedValueOnce([{ anyLinks: true, linkForOrg: true }]); // probe: links exist, org included
    await expect(getTicketFormForOrg('form-1', { id: 'org-1', partnerId: 'p-1' })).resolves.toMatchObject({ id: 'form-1' });
  });

  it('400 (tenant-miss message, deliberately indistinguishable) when partner-wide form has link rows that EXCLUDE this org', async () => {
    dbSelectMock.mockResolvedValueOnce([form]);
    dbSelectMock.mockResolvedValueOnce([{ anyLinks: true, linkForOrg: false }]); // probe: links exist, org excluded
    const err = await getTicketFormForOrg('form-1', { id: 'org-1', partnerId: 'p-1' }).catch((e) => e);
    expect(err).toBeInstanceOf(TicketFormError);
    expect(err.status).toBe(400);
    expect(err.message).toBe('Ticket form is not available for this organization');
  });

  it('400 when inactive (isActive is checked after the allowlist passes)', async () => {
    dbSelectMock.mockResolvedValueOnce([{ ...(form as object), isActive: false }]);
    dbSelectMock.mockResolvedValueOnce([{ anyLinks: false, linkForOrg: false }]); // no links — allowlist passes
    await expect(getTicketFormForOrg('form-1', { id: 'org-1', partnerId: 'p-1' })).rejects.toMatchObject({ status: 400 });
  });

  it('requirePortalVisible: 400 when showInPortal is false', async () => {
    const orgOwned = { ...(form as object), orgId: 'org-1', partnerId: null, showInPortal: false };
    dbSelectMock.mockResolvedValueOnce([orgOwned]);
    const err = await getTicketFormForOrg('form-1', { id: 'org-1', partnerId: 'p-1' }, { requirePortalVisible: true }).catch(
      (e) => e
    );
    expect(err).toBeInstanceOf(TicketFormError);
    expect(err.status).toBe(400);
    expect(err.message).toBe('Ticket form is not available in the portal');
  });

  it('requirePortalVisible: resolves when showInPortal is true', async () => {
    const orgOwned = { ...(form as object), orgId: 'org-1', partnerId: null, showInPortal: true };
    dbSelectMock.mockResolvedValueOnce([orgOwned]);
    await expect(
      getTicketFormForOrg('form-1', { id: 'org-1', partnerId: 'p-1' }, { requirePortalVisible: true })
    ).resolves.toMatchObject({ id: 'form-1' });
  });

  it('requirePortalVisible absent: does not enforce portal visibility even when showInPortal is false', async () => {
    const orgOwned = { ...(form as object), orgId: 'org-1', partnerId: null, showInPortal: false };
    dbSelectMock.mockResolvedValueOnce([orgOwned]);
    await expect(getTicketFormForOrg('form-1', { id: 'org-1', partnerId: 'p-1' })).resolves.toMatchObject({ id: 'form-1' });
  });
});

const caller: OrgLinkCaller = { scope: 'partner', partnerId: 'p-1', accessibleOrgIds: ['org-a', 'org-b'], partnerOrgAccess: 'all' };

describe('syncTicketFormOrgLinks', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    queryLog.length = 0;
    linkSelectMock.mockResolvedValue([]);
    outsideMock.mockResolvedValue(new Set());
  });

  // Two saves of the same form compute their link delta from the rows they
  // read; the parent form row is locked first so the second save reads the
  // first one's committed links instead of both deleting each other's.
  it('locks the parent form row before reading the existing links', async () => {
    dbSelectMock.mockResolvedValueOnce([{ id: 'org-a', partnerId: 'p-1' }]);
    linkSelectMock.mockResolvedValueOnce([{ orgId: 'org-b' }]);
    await syncTicketFormOrgLinks('form-1', ['org-a'], 'p-1', caller);
    const lockIndex = queryLog.findIndex((q) => q.op === 'lock' && q.table === ticketForms);
    const linkReadIndex = queryLog.findIndex((q) => q.op === 'read' && q.table === ticketFormOrgLinks);
    expect(lockIndex).toBeGreaterThanOrEqual(0);
    expect(linkReadIndex).toBeGreaterThan(lockIndex);
  });

  it('locks the parent form row when clearing the allowlist', async () => {
    linkSelectMock.mockResolvedValueOnce([{ orgId: 'org-a' }]);
    await syncTicketFormOrgLinks('form-1', null, 'p-1', caller);
    expect(queryLog[0]?.op).toBe('lock');
    expect(queryLog[0]?.table === ticketForms).toBe(true);
  });

  // Two saves of the same form computing their deletes from the same unlocked
  // link read could each delete the other's kept link and leave none (which
  // reads as "visible to every org of the partner"). The parent row lock makes
  // the second save read the first one's committed links.
  it('locks the parent form row before reading its links', async () => {
    dbSelectMock.mockResolvedValueOnce([{ id: 'org-a', partnerId: 'p-1' }]);
    linkSelectMock.mockResolvedValueOnce([{ orgId: 'org-a' }, { orgId: 'org-b' }]);
    await syncTicketFormOrgLinks('form-1', ['org-a'], 'p-1', caller);
    expect(queryLog.map((q) => (q.op === 'lock' && q.table === ticketForms
      ? `lock:${q.strength}`
      : q.op === 'read' && q.table === ticketFormOrgLinks ? 'links' : 'other'))).toEqual(['lock:update', 'links']);
  });

  it('null orgIds deletes every existing link, never validates orgs or inserts', async () => {
    linkSelectMock.mockResolvedValueOnce([{ orgId: 'o1' }, { orgId: 'o2' }]);
    await syncTicketFormOrgLinks('form-1', null, 'p-1', caller);
    expect(deleteWhereMock).toHaveBeenCalledTimes(1);
    expect(dbSelectMock).not.toHaveBeenCalled();
    expect(insertValuesMock).not.toHaveBeenCalled();
  });

  // Not a distinct "allowlist nobody" state (routes normalize [] -> null
  // before calling this) — an empty array converges on the exact same
  // zero-row result as null.
  it('empty array converges on the same zero-row result as null', async () => {
    linkSelectMock.mockResolvedValueOnce([{ orgId: 'o1' }]);
    await syncTicketFormOrgLinks('form-1', [], 'p-1', caller);
    expect(deleteWhereMock).toHaveBeenCalledTimes(1);
    expect(dbSelectMock).not.toHaveBeenCalled();
    expect(insertValuesMock).not.toHaveBeenCalled();
  });

  it('no links and nothing requested: no delete, no insert', async () => {
    await syncTicketFormOrgLinks('form-1', null, 'p-1', caller);
    expect(deleteWhereMock).not.toHaveBeenCalled();
    expect(insertValuesMock).not.toHaveBeenCalled();
  });

  it('non-empty array: validates every org belongs to partnerId, dedupes, then replaces only what changed', async () => {
    dbSelectMock.mockResolvedValueOnce([
      { id: 'org-a', partnerId: 'p-1' },
      { id: 'org-b', partnerId: 'p-1' }
    ]);
    linkSelectMock.mockResolvedValueOnce([{ orgId: 'org-b' }, { orgId: 'org-c' }]);
    await syncTicketFormOrgLinks('form-1', ['org-a', 'org-b', 'org-a'], 'p-1', caller);
    expect(deleteWhereMock).toHaveBeenCalledTimes(1); // org-c
    expect(insertValuesMock).toHaveBeenCalledTimes(1);
    const inserted = insertValuesMock.mock.calls[0]![0] as Array<{ formId: string; orgId: string }>;
    expect(inserted).toEqual([{ formId: 'form-1', orgId: 'org-a' }]); // org-b already linked
  });

  // #2357 — the ownership validation read must escalate to a system context
  // (a request context's breeze_has_org_access hides suspended/churned/soft-
  // deleted orgs, which turned every save of a form allowlisting one into a
  // false cross-partner 400), while the WRITE stays on the ambient request
  // transaction (the FK/WITH-CHECK seam). With an ambient context present,
  // exactly ONE system-context escalation may occur here: the validation read
  // (the caller-access read is its own module, mocked in this file).
  it('non-empty array: validation read escalates to a system context exactly once; the write does not', async () => {
    dbSelectMock.mockResolvedValueOnce([{ id: 'org-a', partnerId: 'p-1' }]);
    await syncTicketFormOrgLinks('form-1', ['org-a'], 'p-1', caller);
    expect(systemContextMock).toHaveBeenCalledTimes(1);
    expect(insertValuesMock).toHaveBeenCalledTimes(1);
  });

  it('null orgIds: no validation read, so no system-context escalation at all', async () => {
    await syncTicketFormOrgLinks('form-1', null, 'p-1', caller);
    expect(systemContextMock).not.toHaveBeenCalled();
  });

  it('throws when an org belongs to a different partner (write aborted before delete/insert)', async () => {
    dbSelectMock.mockResolvedValueOnce([{ id: 'org-a', partnerId: 'p-OTHER' }]);
    const err = await syncTicketFormOrgLinks('form-1', ['org-a'], 'p-1', caller).catch((e) => e);
    expect(err).toBeInstanceOf(TicketFormError);
    expect(err.status).toBe(400);
    expect(err.message).toBe('visibleOrgIds must reference organizations of the owning partner');
    expect(deleteWhereMock).not.toHaveBeenCalled();
    expect(insertValuesMock).not.toHaveBeenCalled();
  });

  it('throws when an org id does not exist at all', async () => {
    dbSelectMock.mockResolvedValueOnce([]); // org-a not found
    const err = await syncTicketFormOrgLinks('form-1', ['org-a'], 'p-1', caller).catch((e) => e);
    expect(err).toBeInstanceOf(TicketFormError);
    expect(err.status).toBe(400);
    expect(deleteWhereMock).not.toHaveBeenCalled();
  });

  it('refuses (403) to name an organization outside the caller access, before any write', async () => {
    dbSelectMock.mockResolvedValueOnce([{ id: 'org-a', partnerId: 'p-1' }, { id: 'org-c', partnerId: 'p-1' }]);
    outsideMock.mockResolvedValueOnce(new Set(['org-c']));
    const err = await syncTicketFormOrgLinks('form-1', ['org-a', 'org-c'], 'p-1', caller).catch((e) => e);
    expect(err).toBeInstanceOf(TicketFormError);
    expect(err.status).toBe(403);
    expect(outsideMock).toHaveBeenCalledWith(caller, expect.arrayContaining(['org-a', 'org-c']));
    expect(deleteWhereMock).not.toHaveBeenCalled();
    expect(insertValuesMock).not.toHaveBeenCalled();
  });

  it('keeps the existing link of an organization outside the caller access', async () => {
    dbSelectMock.mockResolvedValueOnce([{ id: 'org-b', partnerId: 'p-1' }]);
    linkSelectMock.mockResolvedValueOnce([{ orgId: 'org-a' }, { orgId: 'org-c' }]);
    outsideMock.mockResolvedValueOnce(new Set(['org-c']));
    await syncTicketFormOrgLinks('form-1', ['org-b'], 'p-1', caller);
    expect(deleteWhereMock).toHaveBeenCalledTimes(1); // org-a only
    expect(insertValuesMock.mock.calls[0]![0]).toEqual([{ formId: 'form-1', orgId: 'org-b' }]);
  });

  it('refuses (403) to clear an allowlist that names an organization outside the caller access', async () => {
    linkSelectMock.mockResolvedValueOnce([{ orgId: 'org-a' }, { orgId: 'org-c' }]);
    outsideMock.mockResolvedValueOnce(new Set(['org-c']));
    const err = await syncTicketFormOrgLinks('form-1', null, 'p-1', caller).catch((e) => e);
    expect(err).toBeInstanceOf(TicketFormError);
    expect(err.status).toBe(403);
    expect(deleteWhereMock).not.toHaveBeenCalled();
  });
});

describe('getTicketFormOrgLinkMap', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    outsideMock.mockResolvedValue(new Set());
  });

  it('returns an empty map without querying when formIds is empty', async () => {
    const map = await getTicketFormOrgLinkMap([], caller);
    expect(map.size).toBe(0);
    expect(dbSelectMock).not.toHaveBeenCalled();
  });

  it('returns a map keyed only by forms that have link rows', async () => {
    dbSelectMock.mockResolvedValueOnce([
      { formId: 'f1', orgId: 'o1' },
      { formId: 'f1', orgId: 'o2' },
      { formId: 'f2', orgId: 'o3' }
    ]);
    const map = await getTicketFormOrgLinkMap(['f1', 'f2', 'f3'], caller);
    expect(map.get('f1')).toEqual(['o1', 'o2']);
    expect(map.get('f2')).toEqual(['o3']);
    expect(map.has('f3')).toBe(false);
  });

  it('leaves out organizations outside the caller access, keeping an empty list for a form limited to those only', async () => {
    dbSelectMock.mockResolvedValueOnce([
      { formId: 'f1', orgId: 'o1' },
      { formId: 'f1', orgId: 'o2' },
      { formId: 'f2', orgId: 'o2' }
    ]);
    outsideMock.mockResolvedValueOnce(new Set(['o2']));
    const map = await getTicketFormOrgLinkMap(['f1', 'f2'], caller);
    expect(map.get('f1')).toEqual(['o1']);
    expect(map.get('f2')).toEqual([]);
  });
});
