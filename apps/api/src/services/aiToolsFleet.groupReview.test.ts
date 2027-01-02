/**
 * The assistant's `manage_groups` and a reviewed device group (#13824 A5):
 * `review_state` reads the review list through the reader the
 * `GET /groups/:id/admissions` route uses, and an update that moves a group
 * into or out of review settles as the assistant may: it confirms entering
 * review with the confirmation its approver saw, and a person leaves review.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ERROR_CODES } from '@breeze/shared';

const { listMock, reviewableMock, updateMock } = vi.hoisted(() => ({
  listMock: vi.fn(),
  reviewableMock: vi.fn(async (_groupId: string) => true),
  updateMock: vi.fn(),
}));

vi.mock('../db', () => ({
  hasDbAccessContext: () => false,
  withDbTransaction: (fn: () => Promise<unknown>) => fn(),
  runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  withDbTransactionIfHeld: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  db: { select: vi.fn(), insert: vi.fn(), update: vi.fn(), delete: vi.fn(), transaction: vi.fn(), execute: vi.fn() },
}));
vi.mock('./groupAdmissions', async (importOriginal) => ({
  ...await importOriginal<typeof import('./groupAdmissions')>(),
  isReviewableGroup: reviewableMock,
  listGroupAdmissions: listMock,
}));
vi.mock('./deviceGroupSave', async (importOriginal) => ({
  ...await importOriginal<typeof import('./deviceGroupSave')>(),
  updateOrgDeviceGroup: updateMock,
}));
vi.mock('./groupExecutionSummary', () => ({ summarizeGroupExecution: vi.fn(async () => new Map()), UNAVAILABLE_EXECUTION: { source: 'refused', reason: 'unavailable', memberCount: 0 } }));
vi.mock('./flows/conversion/ledger', () => ({ conversionSummariesFor: vi.fn(async () => new Map()) }));
vi.mock('../jobs/peripheralJobs', () => ({ schedulePeripheralPolicyDevice: vi.fn(async () => undefined) }));
vi.mock('./permissions', async (importOriginal) => ({
  ...await importOriginal<typeof import('./permissions')>(),
  getUserPermissions: vi.fn(async () => null),
}));

import { db } from '../db';
import { registerFleetTools } from './aiToolsFleet';
import type { AuthContext } from '../middleware/auth';
import type { AiTool } from './aiTools';

const GROUP_ID = '0b9a1c2d-0000-4000-8000-000000000001';
const OUTER_ID = '0b9a1c2d-0000-4000-8000-000000000002';
const ORG_ID = '0b9a1c2d-0000-4000-8000-0000000000aa';
const SITE_ID = '0b9a1c2d-0000-4000-8000-0000000000bb';

const STATES = ['admitted', 'proposed', 'removal_proposed', 'dismissed', 'pinned_unmatched'] as const;
const COUNTS = { admitted: 2, proposed: 5, removalProposed: 1, dismissed: 3, pinnedUnmatched: 4 };

function handler(): AiTool['handler'] {
  const reg = new Map<string, AiTool>();
  registerFleetTools(reg);
  return reg.get('manage_groups')!.handler;
}

function auth(overrides: Partial<AuthContext> = {}): AuthContext {
  return {
    principal: { kind: 'user_session' },
    user: { id: 'u-1', email: 'op@example.test', name: 'Op', isPlatformAdmin: false },
    token: { mfa: true }, partnerId: 'p-1', orgId: ORG_ID, scope: 'organization',
    accessibleOrgIds: [ORG_ID], partnerOrgAccess: null,
    orgCondition: () => undefined, canAccessOrg: () => true, canAccessSite: () => true,
    ...overrides,
  } as unknown as AuthContext;
}

type GroupRow = { id: string; orgId: string | null; partnerId: string | null; siteId: string | null; name: string; type: 'static' | 'dynamic'; filterConditions: unknown; filterRevision: number };
const kioskGroup = (overrides: Partial<GroupRow> = {}): GroupRow => ({
  id: GROUP_ID, orgId: ORG_ID, partnerId: null, siteId: SITE_ID, name: 'Kiosks', type: 'dynamic',
  filterConditions: { operator: 'AND', conditions: [{ field: 'hostname', operator: 'contains', value: 'kiosk' }] },
  filterRevision: 7, ...overrides,
});

function groupLookupReturns(row: GroupRow | undefined) {
  vi.mocked(db.select).mockImplementation((() => ({
    from: () => ({ where: () => ({ limit: () => Promise.resolve(row ? [row] : []) }) }),
  })) as never);
}

const device = (id: string, state: typeof STATES[number]) => ({
  id, orgId: ORG_ID, orgName: 'Org', siteId: SITE_ID, siteName: 'HQ', hostname: `kiosk-${id.slice(-2)}`, displayName: null,
  status: 'online', os: 'windows', lastSeenAt: null, enrolledAt: null,
  admission: { state, decidedBy: null, decidedAt: null, ruleMatches: state !== 'pinned_unmatched' },
});

beforeEach(() => {
  vi.clearAllMocks();
  reviewableMock.mockResolvedValue(true);
});

describe('manage_groups review_state', () => {
  it('manage_groups review_state returns counts and a page of each state', async () => {
    groupLookupReturns(kioskGroup());
    for (const [index, state] of STATES.entries()) {
      const deviceId = `0b9a1c2d-0000-4000-8000-0000000001${index}0`;
      listMock.mockResolvedValueOnce({ data: [device(deviceId, state)], nextCursor: deviceId, counts: COUNTS });
      const body = JSON.parse(await handler()({ action: 'review_state', groupId: GROUP_ID, admissionState: state, limit: 1 }, auth()));
      expect(body).toMatchObject({
        groupId: GROUP_ID, groupRevision: 7, admissionState: state, counts: COUNTS, nextCursor: deviceId, showing: 1,
      });
      expect(body.devices.map((d: { id: string; admission: { state: string } }) => [d.id, d.admission.state])).toEqual([[deviceId, state]]);
      expect(listMock).toHaveBeenLastCalledWith(
        expect.objectContaining({ id: GROUP_ID, orgId: ORG_ID, siteId: SITE_ID, type: 'dynamic' }),
        { state, cursor: undefined, limit: 1 },
        { allowedSiteIds: null },
      );
    }
  });

  it('pages on with the cursor, every state when none is named, 25 rows by default', async () => {
    groupLookupReturns(kioskGroup());
    listMock.mockResolvedValueOnce({ data: [], nextCursor: null, counts: COUNTS });
    const body = JSON.parse(await handler()({ action: 'review_state', groupId: GROUP_ID, cursor: OUTER_ID }, auth()));
    expect(body.admissionState).toBe('all');
    expect(listMock).toHaveBeenCalledWith(expect.anything(), { state: undefined, cursor: OUTER_ID, limit: 25 }, { allowedSiteIds: null });
  });

  it('says that admitting is a person\'s decision in the app', async () => {
    groupLookupReturns(kioskGroup());
    listMock.mockResolvedValueOnce({ data: [], nextCursor: null, counts: COUNTS });
    const body = JSON.parse(await handler()({ action: 'review_state', groupId: GROUP_ID }, auth()));
    expect(body.note).toMatch(/run only on the admitted devices/);
    expect(body.note).toMatch(/A person signed in to the dashboard admits, dismisses and removes devices in the Devices list/);
  });

  it('pages at most 40 rows, the most the assistant\'s output keeps of a list', async () => {
    groupLookupReturns(kioskGroup());
    listMock.mockResolvedValue({ data: [], nextCursor: null, counts: COUNTS });
    await handler()({ action: 'review_state', groupId: GROUP_ID, limit: 200 }, auth());
    expect(listMock).toHaveBeenLastCalledWith(expect.anything(), { state: undefined, cursor: undefined, limit: 40 }, { allowedSiteIds: null });
  });

  it('reads with the caller\'s site ceiling', async () => {
    groupLookupReturns(kioskGroup());
    listMock.mockResolvedValueOnce({ data: [], nextCursor: null, counts: COUNTS });
    await handler()({ action: 'review_state', groupId: GROUP_ID }, auth({ allowedSiteIds: [SITE_ID], canAccessSite: (s?: string | null) => s === SITE_ID } as Partial<AuthContext>));
    expect(listMock).toHaveBeenCalledWith(expect.anything(), expect.anything(), { allowedSiteIds: [SITE_ID] });
  });

  it('answers GROUP_NOT_REVIEWED for a group whose jobs run on its members as they are', async () => {
    groupLookupReturns(kioskGroup());
    reviewableMock.mockResolvedValueOnce(false);
    const body = JSON.parse(await handler()({ action: 'review_state', groupId: GROUP_ID }, auth()));
    expect(body.code).toBe(ERROR_CODES.GROUP_NOT_REVIEWED);
    expect(listMock).not.toHaveBeenCalled();
  });

  it('answers not found for an unknown group and for a group outside the caller\'s sites, before any review read', async () => {
    groupLookupReturns(undefined);
    expect(JSON.parse(await handler()({ action: 'review_state', groupId: GROUP_ID }, auth())).error).toBe('Group not found or access denied');
    groupLookupReturns(kioskGroup({ siteId: OUTER_ID }));
    const restricted = auth({ allowedSiteIds: [SITE_ID], canAccessSite: (s?: string | null) => s === SITE_ID } as Partial<AuthContext>);
    expect(JSON.parse(await handler()({ action: 'review_state', groupId: GROUP_ID }, restricted)).error).toBe('Group not found or access denied');
    expect(reviewableMock).not.toHaveBeenCalled();
    expect(listMock).not.toHaveBeenCalled();
  });

  it('refuses a partner-wide review even for a partner operator with access to every organization', async () => {
    groupLookupReturns(kioskGroup({ orgId: null, partnerId: 'p-1' }));
    const partnerAuth = auth({ scope: 'partner', partnerOrgAccess: 'all' } as Partial<AuthContext>);
    const body = JSON.parse(await handler()({ action: 'review_state', groupId: GROUP_ID }, partnerAuth));
    expect(body.code).toBe(ERROR_CODES.PARTNER_GROUP_READ_ONLY);
    expect(body.error).toBe('The review list of a partner-wide device group cannot be read here.');
    expect(reviewableMock).not.toHaveBeenCalled();
    expect(listMock).not.toHaveBeenCalled();
  });

  it('a device-bound run gets no group-wide review list', async () => {
    groupLookupReturns(kioskGroup());
    const body = JSON.parse(await handler()({ action: 'review_state', groupId: GROUP_ID }, auth({ allowedDeviceIds: ['dev-1'] } as Partial<AuthContext>)));
    expect(body.error).toBe('This run is bound to a fixed set of devices and cannot act on the fleet.');
    expect(listMock).not.toHaveBeenCalled();
  });
});

describe('manage_groups update and review changes', () => {
  const RULE = { operator: 'AND', conditions: [{ field: 'hostname', operator: 'contains', value: 'kiosk' }] };
  const change = (groupId: string, direction: 'enter' | 'exit', revision: number) => ({
    groupId, direction, revision, effect: { runsOnBefore: 3, runsOnAfter: 0, consumers: [], consumersTotal: 0 },
  });
  const confirmationRequired = (changes: unknown[]) => ({
    ok: false,
    refusal: { status: 409, body: { error: 'confirm', code: ERROR_CODES.GROUP_REVIEW_CHANGE_CONFIRMATION_REQUIRED, changes } },
  });

  it('passes the confirmations of entering review it was approved with, never as a person', async () => {
    groupLookupReturns(kioskGroup({ filterConditions: null }));
    updateMock.mockResolvedValueOnce({ ok: true, deviceCount: 0, reviewChanges: [{ groupId: GROUP_ID, direction: 'enter' }, { groupId: OUTER_ID, direction: 'enter' }] });
    const confirm = [{ groupId: GROUP_ID, direction: 'enter', revision: 7 }, { groupId: OUTER_ID, direction: 'enter', revision: 2 }];
    const body = JSON.parse(await handler()({ action: 'update', groupId: GROUP_ID, filterConditions: RULE, confirmReviewChange: confirm }, auth()));
    expect(body.success).toBe(true);
    expect(body.enteredReview).toEqual([GROUP_ID, OUTER_ID]);
    expect(body.reviewNote).toMatch(/run on 0 devices until a person admits members/);
    expect(updateMock).toHaveBeenCalledTimes(1);
    const review = updateMock.mock.calls[0]![2].review;
    expect(review.confirm).toEqual(confirm);
    expect(review.interactive).toBe(false);
  });

  it('never hands the save a confirmation of leaving review, whatever reaches the handler', async () => {
    groupLookupReturns(kioskGroup());
    updateMock.mockResolvedValueOnce({ ok: true, deviceCount: 0 });
    await handler()({
      action: 'update', groupId: GROUP_ID, filterConditions: RULE,
      confirmReviewChange: [{ groupId: GROUP_ID, direction: 'exit', revision: 7 }, { groupId: OUTER_ID, direction: 'enter', revision: 2 }],
    }, auth());
    expect(updateMock.mock.calls[0]![2].review.confirm).toEqual([{ groupId: OUTER_ID, direction: 'enter', revision: 2 }]);
  });

  it('an update that would leave review is refused for the tool with REVIEW_EXIT_REQUIRES_PERSON', async () => {
    groupLookupReturns(kioskGroup());
    updateMock.mockResolvedValueOnce(confirmationRequired([change(GROUP_ID, 'exit', 7)]));
    const body = JSON.parse(await handler()({ action: 'update', groupId: GROUP_ID, filterConditions: { operator: 'AND', conditions: [{ field: 'osType', operator: 'equals', value: 'windows' }] } }, auth()));
    expect(body.code).toBe(ERROR_CODES.REVIEW_EXIT_REQUIRES_PERSON);
    expect(body.groupIds).toEqual([GROUP_ID]);
    expect(body.changes).toEqual([change(GROUP_ID, 'exit', 7)]);
    expect(body.error).toMatch(/Only a person signed in to the dashboard/);
    expect(body.confirmReviewChange).toBeUndefined();
  });

  it('a save that moves one group in and another out of review is refused with REVIEW_EXIT_REQUIRES_PERSON too', async () => {
    groupLookupReturns(kioskGroup());
    updateMock.mockResolvedValueOnce(confirmationRequired([change(GROUP_ID, 'enter', 7), change(OUTER_ID, 'exit', 2)]));
    const body = JSON.parse(await handler()({ action: 'update', groupId: GROUP_ID, filterConditions: RULE }, auth()));
    expect(body.code).toBe(ERROR_CODES.REVIEW_EXIT_REQUIRES_PERSON);
    expect(body.groupIds).toEqual([OUTER_ID]);
  });

  it('an update that would enter review answers the changes and how to confirm them', async () => {
    groupLookupReturns(kioskGroup());
    updateMock.mockResolvedValueOnce(confirmationRequired([change(GROUP_ID, 'enter', 7)]));
    const body = JSON.parse(await handler()({ action: 'update', groupId: GROUP_ID, filterConditions: RULE }, auth()));
    expect(body.code).toBe(ERROR_CODES.GROUP_REVIEW_CHANGE_CONFIRMATION_REQUIRED);
    expect(body.changes).toEqual([change(GROUP_ID, 'enter', 7)]);
    expect(body.confirmReviewChange).toEqual([{ groupId: GROUP_ID, direction: 'enter', revision: 7 }]);
    expect(body.next).toMatch(/confirmReviewChange/);
  });

  it('a stale confirmation says to send the update again without it', async () => {
    groupLookupReturns(kioskGroup());
    const refusal = { error: 'A device group changed', code: ERROR_CODES.GROUP_REVISION_CHANGED, groupId: GROUP_ID, currentRevision: 8 };
    updateMock.mockResolvedValueOnce({ ok: false, refusal: { status: 409, body: refusal } });
    const body = JSON.parse(await handler()({ action: 'update', groupId: GROUP_ID, filterConditions: RULE, confirmReviewChange: [{ groupId: GROUP_ID, direction: 'enter', revision: 7 }] }, auth()));
    expect(body).toMatchObject(refusal);
    expect(body.next).toMatch(/no confirmReviewChange/);
  });

  it('an update that changes no group\'s review state says nothing about review', async () => {
    groupLookupReturns(kioskGroup());
    updateMock.mockResolvedValueOnce({ ok: true, deviceCount: 3, reviewChanges: [] });
    const body = JSON.parse(await handler()({ action: 'update', groupId: GROUP_ID, name: 'Renamed' }, auth()));
    expect(body).toEqual({ success: true, message: 'Group "Kiosks" updated', deviceCount: 3 });
  });

  it('passes every other refusal through unchanged', async () => {
    groupLookupReturns(kioskGroup());
    const refusal = { error: 'Too many referenced groups', code: ERROR_CODES.GROUP_REFERENCE_LIMIT };
    updateMock.mockResolvedValueOnce({ ok: false, refusal: { status: 400, body: refusal } });
    const body = JSON.parse(await handler()({ action: 'update', groupId: GROUP_ID, filterConditions: RULE }, auth()));
    expect(body).toEqual(refusal);
  });
});
