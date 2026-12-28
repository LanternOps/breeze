import { describe, it, expect, vi, beforeEach } from 'vitest';

const { serviceMocks, authRef, permsRef, auditMock, suggestionMocks } = vi.hoisted(() => ({
  serviceMocks: {
    createTimeEntry: vi.fn(),
    startTimer: vi.fn(),
    stopTimer: vi.fn(),
    updateTimeEntry: vi.fn(),
    deleteTimeEntry: vi.fn(),
    approveTimeEntries: vi.fn(),
    listTimeEntries: vi.fn(),
    getRunningTimer: vi.fn(),
    getTimesheet: vi.fn()
  },
  authRef: {
    current: {
      scope: 'partner' as string,
      principal: { kind: 'user_session' as string },
      user: { id: '1f2f1d8e-0001-4000-8000-000000000001', name: 'Tess Tech', email: 'tess@msp.example', isPlatformAdmin: false },
      partnerId: 'p-1' as string | null,
      orgId: null as string | null,
      accessibleOrgIds: null as string[] | null,
      orgCondition: () => undefined,
      canAccessOrg: (_id: string) => true as boolean
    }
  },
  // wildcard permission present => manageAll admin
  permsRef: { current: { permissions: [{ resource: 'time_entries', action: 'write' }, { resource: 'time_entries', action: 'read' }] } },
  auditMock: vi.fn(),
  suggestionMocks: {
    listTimeSuggestions: vi.fn(),
    confirmTimeSuggestion: vi.fn(),
    dismissTimeSuggestions: vi.fn(),
    undismissTimeSuggestions: vi.fn(),
  },
}));

vi.mock('../../services/timeEntryService', async () => {
  const actual = await vi.importActual<typeof import('../../services/timeEntryService')>('../../services/timeEntryService');
  return { ...actual, ...serviceMocks };
});

// The suggestion sub-router is mounted on this hub; stub its service so the
// registration-order guard below can assert a POSITIVE outcome (200 + the
// suggestion handler ran) instead of merely "not 404".
vi.mock('../../services/timeSuggestionService', async () => {
  const actual = await vi.importActual<typeof import('../../services/timeSuggestionService')>('../../services/timeSuggestionService');
  return { ...actual, ...suggestionMocks };
});

vi.mock('../../middleware/auth', async () => ({
  authMiddleware: vi.fn(async (c: any, next: any) => {
    if (!authRef.current) return c.json({ error: 'Not authenticated' }, 401);
    c.set('auth', authRef.current);
    await next();
  }),
  requireScope: (...scopes: string[]) => async (c: any, next: any) => {
    const auth = c.get('auth');
    if (!auth) return c.json({ error: 'Not authenticated' }, 401);
    if (!scopes.includes(auth.scope)) return c.json({ error: 'Forbidden' }, 403);
    await next();
  },
  requirePermission: () => async (c: any, next: any) => {
    c.set('permissions', permsRef.current);
    await next();
  }
}));

vi.mock('../../services/auditEvents', () => ({
  writeRouteAudit: auditMock,
}));

import { timeEntriesRoutes } from './index';
import { TimeEntryServiceError } from '../../services/timeEntryService';

const ADMIN_PERMS = { permissions: [{ resource: '*', action: '*' }] };
const TIME_ENTRY_ID = '3f2f1d8e-1111-4222-8333-444455556666';

beforeEach(() => {
  Object.values(serviceMocks).forEach((m) => m.mockReset());
  auditMock.mockReset();
  authRef.current.scope = 'partner';
  permsRef.current = { permissions: [{ resource: 'time_entries', action: 'write' }, { resource: 'time_entries', action: 'read' }] };
});

describe('GET /time-entries', () => {
  it('403s org-scope callers (internal-only, spec D4)', async () => {
    authRef.current.scope = 'organization';
    const res = await timeEntriesRoutes.request('/');
    expect(res.status).toBe(403);
  });

  it('forces userId=self for non-admin callers (D5)', async () => {
    serviceMocks.listTimeEntries.mockResolvedValue({ entries: [], total: 0 });
    const res = await timeEntriesRoutes.request('/?userId=1f2f1d8e-0001-4000-8000-000000000002');
    expect(res.status).toBe(200);
    expect(serviceMocks.listTimeEntries).toHaveBeenCalledWith(expect.objectContaining({ userId: '1f2f1d8e-0001-4000-8000-000000000001' }));
  });

  it('lets wildcard-permission admins query any user', async () => {
    permsRef.current = ADMIN_PERMS;
    serviceMocks.listTimeEntries.mockResolvedValue({ entries: [], total: 0 });
    const res = await timeEntriesRoutes.request('/?userId=1f2f1d8e-0001-4000-8000-000000000002');
    expect(res.status).toBe(200);
    expect(serviceMocks.listTimeEntries).toHaveBeenCalledWith(expect.objectContaining({ userId: '1f2f1d8e-0001-4000-8000-000000000002' }));
  });

  it('403s when caller supplies a foreign orgId not in their accessible set (#sec-review-1)', async () => {
    // canAccessOrg returns false for this org — simulates orgAccess='selected' partner user
    authRef.current.canAccessOrg = (_id: string) => false;
    const res = await timeEntriesRoutes.request('/?orgId=1f2f1d8e-ffff-4000-8000-000000000099');
    expect(res.status).toBe(403);
    expect(serviceMocks.listTimeEntries).not.toHaveBeenCalled();
    // restore
    authRef.current.canAccessOrg = (_id: string) => true;
  });

  it('passes orgId through and calls the service when org is accessible', async () => {
    // canAccessOrg returns true (default) — caller has access to this org
    const GRANTED_ORG = '1f2f1d8e-aaaa-4000-8000-000000000010';
    serviceMocks.listTimeEntries.mockResolvedValue({ entries: [], total: 0 });
    const res = await timeEntriesRoutes.request(`/?orgId=${GRANTED_ORG}`);
    expect(res.status).toBe(200);
    expect(serviceMocks.listTimeEntries).toHaveBeenCalledWith(expect.objectContaining({ orgId: GRANTED_ORG }));
  });
});

describe('timer endpoints', () => {
  it('POST /start passes manageAll=false actor and returns the entry', async () => {
    serviceMocks.startTimer.mockResolvedValue({ id: 'te-1', endedAt: null });
    const res = await timeEntriesRoutes.request('/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ticketId: '3f2f1d8e-1111-4222-8333-444455556666' })
    });
    expect(res.status).toBe(201);
    expect(serviceMocks.startTimer).toHaveBeenCalledWith(
      expect.objectContaining({ ticketId: '3f2f1d8e-1111-4222-8333-444455556666' }),
      expect.objectContaining({ userId: '1f2f1d8e-0001-4000-8000-000000000001', partnerId: 'p-1', manageAll: false })
    );
  });

  it('maps TimeEntryServiceError to its status', async () => {
    const { TimeEntryServiceError } = await vi.importActual<typeof import('../../services/timeEntryService')>('../../services/timeEntryService');
    serviceMocks.stopTimer.mockRejectedValue(new TimeEntryServiceError('No running timer', 404, 'NO_RUNNING_TIMER'));
    const res = await timeEntriesRoutes.request('/stop', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    });
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ error: 'No running timer', code: 'NO_RUNNING_TIMER' });
  });

  it('GET /running returns null data when nothing is running', async () => {
    serviceMocks.getRunningTimer.mockResolvedValue(null);
    const res = await timeEntriesRoutes.request('/running');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: null });
  });
});

describe('location start and site filter (#4186)', () => {
  const ORG = '3f2f1d8e-1111-4222-8333-444455557777';
  const SITE = '3f2f1d8e-1111-4222-8333-444455558888';
  const post = (path: string, body: unknown) => timeEntriesRoutes.request(path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });

  it('POST /start forwards orgId/siteId/source and actor.allowedSiteIds', async () => {
    (authRef.current as any).allowedSiteIds = [SITE];
    serviceMocks.startTimer.mockResolvedValue({ id: 'te-1', endedAt: null });
    const res = await post('/start', { orgId: ORG, siteId: SITE, source: 'location' });
    expect(res.status).toBe(201);
    expect(serviceMocks.startTimer).toHaveBeenCalledWith(
      expect.objectContaining({ orgId: ORG, siteId: SITE, source: 'location' }),
      expect.objectContaining({ allowedSiteIds: [SITE] })
    );
    delete (authRef.current as any).allowedSiteIds;
  });

  it('POST /start rejects server-only sources with 400', async () => {
    const res = await post('/start', { orgId: ORG, source: 'remote_session' });
    expect(res.status).toBe(400);
    expect(serviceMocks.startTimer).not.toHaveBeenCalled();
  });

  it('POST /start rejects a siteId with neither orgId nor ticketId', async () => {
    const res = await post('/start', { siteId: SITE });
    expect(res.status).toBe(400);
  });

  it.each([
    ['SITE_ORG_MISMATCH', 422], ['SITE_DENIED', 403], ['ORG_DENIED', 403], ['ORG_MISMATCH', 422],
  ] as const)('POST /start maps service %s to HTTP %i with the code in the body', async (code, status) => {
    serviceMocks.startTimer.mockRejectedValue(new TimeEntryServiceError('nope', status, code));
    const res = await post('/start', { orgId: ORG, siteId: SITE });
    expect(res.status).toBe(status);
    expect((await res.json()).code).toBe(code);
  });

  it('POST /start passes 409 APPROVAL_REQUIRED details through (#4617) so a client can offer "request approval"', async () => {
    serviceMocks.startTimer.mockRejectedValue(new TimeEntryServiceError('needs approval', 409, 'APPROVAL_REQUIRED',
      { trigger: 'budget', pendingRequestId: 'req-1' }));
    const res = await post('/start', { ticketId: ORG });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      code: 'APPROVAL_REQUIRED', details: { trigger: 'budget', pendingRequestId: 'req-1' },
    });
  });

  it('POST /start forwards isBillable (#4617 "log as non-billable")', async () => {
    serviceMocks.startTimer.mockResolvedValue({ id: 'te-9' });
    const res = await post('/start', { ticketId: ORG, isBillable: false });
    expect(res.status).toBe(201);
    expect(serviceMocks.startTimer).toHaveBeenCalledWith(expect.objectContaining({ isBillable: false }), expect.anything());
  });

  it('POST / forwards orgId/siteId/source=location (offline replay) and rejects source=timer', async () => {
    serviceMocks.createTimeEntry.mockResolvedValue({ id: 'te-2' });
    const base = { startedAt: '2026-06-11T09:00:00Z', endedAt: '2026-06-11T09:30:00Z' };
    const ok = await post('/', { ...base, orgId: ORG, siteId: SITE, source: 'location' });
    expect(ok.status).toBe(201);
    expect(serviceMocks.createTimeEntry).toHaveBeenCalledWith(
      expect.objectContaining({ orgId: ORG, siteId: SITE, source: 'location' }),
      expect.anything()
    );
    const bad = await post('/', { ...base, source: 'timer' });
    expect(bad.status).toBe(400);
  });

  it('GET /?siteId= passes the filter to the service', async () => {
    serviceMocks.listTimeEntries.mockResolvedValue({ entries: [], total: 0 });
    const res = await timeEntriesRoutes.request(`/?siteId=${SITE}`);
    expect(res.status).toBe(200);
    expect(serviceMocks.listTimeEntries).toHaveBeenCalledWith(expect.objectContaining({ siteId: SITE }));
  });
});

describe('POST /bulk-approve', () => {
  it('surfaces skippedReasons from the service', async () => {
    permsRef.current = ADMIN_PERMS;
    serviceMocks.approveTimeEntries.mockResolvedValue({ updated: 1, skipped: 1, skippedReasons: { ENTRY_RUNNING: 1 } });
    const res = await timeEntriesRoutes.request('/bulk-approve', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids: ['3f2f1d8e-1111-4222-8333-444455556666'] })
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ data: { updated: 1, skippedReasons: { ENTRY_RUNNING: 1 } } });
  });
});

describe('PATCH /:id and DELETE /:id', () => {
  it('rejects billed as an invoice-only lifecycle state before the update service', async () => {
    const res = await timeEntriesRoutes.request(`/${TIME_ENTRY_ID}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ billingStatus: 'billed' })
    });
    expect(res.status).toBe(400);
    expect(serviceMocks.updateTimeEntry).not.toHaveBeenCalled();
  });
  it('PATCH /:id passes the parsed update body and actor to the service', async () => {
    serviceMocks.updateTimeEntry.mockResolvedValue({ id: TIME_ENTRY_ID, description: 'fixed' });
    const res = await timeEntriesRoutes.request(`/${TIME_ENTRY_ID}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ description: 'fixed', endedAt: '2026-06-11T10:00:00Z' })
    });
    expect(res.status).toBe(200);
    expect(serviceMocks.updateTimeEntry).toHaveBeenCalledWith(
      TIME_ENTRY_ID,
      expect.objectContaining({ description: 'fixed', endedAt: expect.any(Date) }),
      expect.objectContaining({ userId: '1f2f1d8e-0001-4000-8000-000000000001', partnerId: 'p-1', manageAll: false })
    );
    await expect(res.json()).resolves.toEqual({ data: { id: TIME_ENTRY_ID, description: 'fixed' } });
  });

  it('PATCH /:id maps TimeEntryServiceError to its status', async () => {
    const { TimeEntryServiceError } = await vi.importActual<typeof import('../../services/timeEntryService')>('../../services/timeEntryService');
    serviceMocks.updateTimeEntry.mockRejectedValue(new TimeEntryServiceError('Approved entries can only be changed by an approver', 403, 'APPROVED_IMMUTABLE'));
    const res = await timeEntriesRoutes.request(`/${TIME_ENTRY_ID}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ description: 'fixed' })
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'APPROVED_IMMUTABLE' });
  });

  it('DELETE /:id deletes through the service and returns deleted true', async () => {
    serviceMocks.deleteTimeEntry.mockResolvedValue(undefined);
    const res = await timeEntriesRoutes.request(`/${TIME_ENTRY_ID}`, { method: 'DELETE' });
    expect(res.status).toBe(200);
    expect(serviceMocks.deleteTimeEntry).toHaveBeenCalledWith(
      TIME_ENTRY_ID,
      expect.objectContaining({ userId: '1f2f1d8e-0001-4000-8000-000000000001', partnerId: 'p-1', manageAll: false })
    );
    expect(await res.json()).toEqual({ data: { deleted: true } });
  });

  it('DELETE /:id maps service not-found to 404', async () => {
    const { TimeEntryServiceError } = await vi.importActual<typeof import('../../services/timeEntryService')>('../../services/timeEntryService');
    serviceMocks.deleteTimeEntry.mockRejectedValue(new TimeEntryServiceError('Time entry not found', 404, 'ENTRY_NOT_FOUND'));
    const res = await timeEntriesRoutes.request(`/${TIME_ENTRY_ID}`, { method: 'DELETE' });
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ code: 'ENTRY_NOT_FOUND' });
  });

  // #6620 — the service now refuses a zero-row delete; the route must surface
  // that as a 409 rather than its usual `{ deleted: true }`.
  it('DELETE /:id surfaces a lost-delete race as 409 ENTRY_DELETE_LOST', async () => {
    const { TimeEntryServiceError } = await vi.importActual<typeof import('../../services/timeEntryService')>('../../services/timeEntryService');
    serviceMocks.deleteTimeEntry.mockRejectedValue(
      new TimeEntryServiceError('Entry could not be deleted — reload and retry', 409, 'ENTRY_DELETE_LOST')
    );
    const res = await timeEntriesRoutes.request(`/${TIME_ENTRY_ID}`, { method: 'DELETE' });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'ENTRY_DELETE_LOST' });
  });
});

describe('POST /time-entries billed-state admission', () => {
  it('rejects billed before the create service', async () => {
    const res = await timeEntriesRoutes.request('/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        startedAt: '2026-06-11T09:00:00Z',
        endedAt: '2026-06-11T09:30:00Z',
        billingStatus: 'billed'
      })
    });
    expect(res.status).toBe(400);
    expect(serviceMocks.createTimeEntry).not.toHaveBeenCalled();
  });
});

describe('the limits on start, end and length (an invoice bills these minutes)', () => {
  const send = (path: string, method: string, body: unknown) => timeEntriesRoutes.request(path, {
    method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });

  it('POST takes 24 hours and refuses one second more, with the field, the message and the code', async () => {
    serviceMocks.createTimeEntry.mockResolvedValue({ id: TIME_ENTRY_ID });
    const startedAt = '2026-06-11T09:00:00+02:00';
    expect((await send('/', 'POST', { startedAt, endedAt: '2026-06-12T02:00:00-05:00' })).status).toBe(201);
    serviceMocks.createTimeEntry.mockClear();

    const res = await send('/', 'POST', { startedAt, endedAt: '2026-06-12T02:00:01-05:00' });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: 'endedAt: A time entry can be at most 24 hours long', code: 'TIME_ENTRY_TOO_LONG',
      details: { formErrors: [], fieldErrors: { endedAt: ['A time entry can be at most 24 hours long'] } },
    });
    expect(serviceMocks.createTimeEntry).not.toHaveBeenCalled();
  });

  it.each([null, 0, false, true])('PATCH refuses %j as an end and names the field', async (endedAt) => {
    const res = await send(`/${TIME_ENTRY_ID}`, 'PATCH', { endedAt });
    expect(res.status).toBe(400);
    expect((await res.json()).details.fieldErrors).toEqual({ endedAt: ['endedAt must be a valid date'] });
    expect(serviceMocks.updateTimeEntry).not.toHaveBeenCalled();
  });

  it('PATCH lets the end of a timer of 55 hours through to the service', async () => {
    serviceMocks.updateTimeEntry.mockResolvedValue({ id: TIME_ENTRY_ID });
    expect((await send(`/${TIME_ENTRY_ID}`, 'PATCH', { endedAt: '2020-06-13T16:00:00Z' })).status).toBe(200);
    expect(serviceMocks.updateTimeEntry).toHaveBeenCalledWith(
      TIME_ENTRY_ID, { endedAt: new Date('2020-06-13T16:00:00Z') }, expect.anything());
  });

  it('PATCH answers a refusal of the service with its message and code', async () => {
    serviceMocks.updateTimeEntry.mockRejectedValue(
      new TimeEntryServiceError('This entry is longer than 24 hours. Its times can only be changed to make it shorter', 400, 'TIME_ENTRY_ONLY_SHORTER'));
    const res = await send(`/${TIME_ENTRY_ID}`, 'PATCH', { endedAt: '2026-06-13T16:00:00Z' });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: 'This entry is longer than 24 hours. Its times can only be changed to make it shorter', code: 'TIME_ENTRY_ONLY_SHORTER',
    });
  });
});

describe('POST /time-entries workTypeId admission', () => {
  const WORK_TYPE_ID = 'aaaaaaaa-1111-4111-8111-111111111111';
  const span = { startedAt: '2026-06-11T09:00:00Z', endedAt: '2026-06-11T09:30:00Z' };

  const post = (body: unknown) => timeEntriesRoutes.request('/', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });

  it('threads a well-formed workTypeId to the service', async () => {
    serviceMocks.createTimeEntry.mockResolvedValue({ id: TIME_ENTRY_ID, workTypeId: WORK_TYPE_ID });
    const res = await post({ ...span, workTypeId: WORK_TYPE_ID });
    expect(res.status).toBe(201);
    expect(serviceMocks.createTimeEntry.mock.calls[0]?.[0]).toMatchObject({ workTypeId: WORK_TYPE_ID });
  });

  it('rejects a malformed workTypeId at the validator, before the service', async () => {
    const res = await post({ ...span, workTypeId: 'not-a-uuid' });
    expect(res.status).toBe(400);
    expect(serviceMocks.createTimeEntry).not.toHaveBeenCalled();
  });

  // Foreign and archived ids are the SAME miss in the service (getActiveWorkType
  // filters both). The route contract under test is that the refusal surfaces as
  // a 400 with a machine-readable code -- never the raw 500 an uncaught composite
  // -FK 23503 would produce once it aborted the request transaction.
  it.each(['a foreign partner\'s work type', 'an archived work type'])('maps the service refusal for %s to 400 WORK_TYPE_NOT_FOUND', async () => {
    serviceMocks.createTimeEntry.mockRejectedValue(
      new TimeEntryServiceError('Unknown work type', 400, 'WORK_TYPE_NOT_FOUND'),
    );
    const res = await post({ ...span, workTypeId: WORK_TYPE_ID });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'WORK_TYPE_NOT_FOUND' });
  });
});

describe('GET /timesheet', () => {
  it("403s a non-admin requesting someone else's timesheet", async () => {
    const res = await timeEntriesRoutes.request('/timesheet?userId=1f2f1d8e-0001-4000-8000-000000000002&weekStart=2026-06-08');
    expect(res.status).toBe(403);
  });

  it('defaults to own timesheet and passes null accessibleOrgIds', async () => {
    serviceMocks.getTimesheet.mockResolvedValue({ weekStart: '2026-06-08', days: [], totals: { totalMinutes: 0, billableMinutes: 0 } });
    const res = await timeEntriesRoutes.request('/timesheet?weekStart=2026-06-08');
    expect(res.status).toBe(200);
    expect(serviceMocks.getTimesheet).toHaveBeenCalledWith('1f2f1d8e-0001-4000-8000-000000000001', expect.any(Date), null);
  });

  it('threads accessibleOrgIds to getTimesheet for org-axis narrowing (#sec-review-1)', async () => {
    // Simulate orgAccess='selected': only two granted orgs
    const grantedOrgs = ['1f2f1d8e-aaaa-4000-8000-000000000010', '1f2f1d8e-bbbb-4000-8000-000000000011'];
    authRef.current.accessibleOrgIds = grantedOrgs;
    serviceMocks.getTimesheet.mockResolvedValue({ weekStart: '2026-06-08', days: [], totals: { totalMinutes: 0, billableMinutes: 0 } });
    const res = await timeEntriesRoutes.request('/timesheet?weekStart=2026-06-08');
    expect(res.status).toBe(200);
    // Third argument must be the org allowlist so the service can apply orgAxisSql
    expect(serviceMocks.getTimesheet).toHaveBeenCalledWith(
      '1f2f1d8e-0001-4000-8000-000000000001',
      expect.any(Date),
      grantedOrgs
    );
    // restore
    authRef.current.accessibleOrgIds = null;
  });
});

describe('explicit time-entry mutation audits', () => {
  const ORG_A = '1f2f1d8e-aaaa-4000-8000-000000000010';
  const ORG_B = '1f2f1d8e-bbbb-4000-8000-000000000011';
  const ENTRY_A = '3f2f1d8e-aaaa-4222-8333-444455556661';
  const ENTRY_B = '3f2f1d8e-bbbb-4222-8333-444455556662';

  it.each([
    {
      label: 'create',
      service: serviceMocks.createTimeEntry,
      path: '/',
      method: 'POST',
      body: {
        startedAt: '2026-06-11T09:00:00Z',
        endedAt: '2026-06-11T09:30:00Z',
      },
      action: 'time_entry.created',
      status: 201,
    },
    {
      label: 'stop',
      service: serviceMocks.stopTimer,
      path: '/stop',
      method: 'POST',
      body: {},
      action: 'time_entry.stopped',
      status: 200,
    },
    {
      label: 'update',
      service: serviceMocks.updateTimeEntry,
      path: `/${ENTRY_A}`,
      method: 'PATCH',
      body: { description: 'updated' },
      action: 'time_entry.updated',
      status: 200,
    },
    {
      label: 'delete',
      service: serviceMocks.deleteTimeEntry,
      path: `/${ENTRY_A}`,
      method: 'DELETE',
      body: undefined,
      action: 'time_entry.deleted',
      status: 200,
    },
  ])('writes one exact explicit audit for $label', async ({
    service,
    path,
    method,
    body,
    action,
    status,
  }) => {
    service.mockImplementation(async (...args: unknown[]) => {
      const actor = args.at(-1) as {
        recordAuditMutation?: (mutation: unknown) => void;
      };
      actor.recordAuditMutation?.({
        action,
        entryId: ENTRY_A,
        orgId: ORG_A,
      });
      return method === 'DELETE' ? undefined : { id: ENTRY_A, orgId: ORG_A };
    });

    const res = await timeEntriesRoutes.request(path, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });

    expect(res.status).toBe(status);
    expect(auditMock).toHaveBeenCalledTimes(1);
    expect(auditMock).toHaveBeenCalledWith(expect.anything(), {
      orgId: ORG_A,
      action,
      resourceType: 'time_entry',
      resourceId: ENTRY_A,
      details: { entryIds: [ENTRY_A], count: 1 },
    });
  });

  it('audit details carry the stamped source (W06 #3900)', async () => {
    serviceMocks.createTimeEntry.mockImplementation(async (...args: unknown[]) => {
      const actor = args.at(-1) as { recordAuditMutation?: (m: unknown) => void };
      actor.recordAuditMutation?.({ action: 'time_entry.created', entryId: ENTRY_A, orgId: ORG_A, source: 'manual' });
      return { id: ENTRY_A, orgId: ORG_A };
    });
    const res = await timeEntriesRoutes.request('/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ startedAt: '2026-08-29T09:00:00Z', endedAt: '2026-08-29T09:30:00Z' }),
    });
    expect(res.status).toBe(201);
    expect(auditMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      resourceType: 'time_entry',
      details: expect.objectContaining({ source: 'manual' }),
    }));
  });

  it('files a time_suggestion mutation under resourceType time_suggestion, not time_entry (W06 #3900)', async () => {
    serviceMocks.createTimeEntry.mockImplementation(async (...args: unknown[]) => {
      const actor = args.at(-1) as { recordAuditMutation?: (m: unknown) => void };
      actor.recordAuditMutation?.({ action: 'time_suggestion.dismissed', entryId: 'sig-1', orgId: null });
      return { id: ENTRY_A, orgId: ORG_A };
    });
    await timeEntriesRoutes.request('/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ startedAt: '2026-08-29T09:00:00Z', endedAt: '2026-08-29T09:30:00Z' }),
    });
    expect(auditMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: 'time_suggestion.dismissed',
      resourceType: 'time_suggestion',
    }));
  });

  // W06 (#3900). These assert the suggestion sub-router is MOUNTED on this hub
  // and dispatches to its own handlers — verified by mutation: deleting the
  // `route('/suggestions', …)` line reddens both.
  // They deliberately do NOT claim to guard registration ORDER: moving the
  // mount below `/:id` keeps them green, because at today's route shape
  // nothing can swallow either path (no GET /:id exists, and
  // `/suggestions/confirm` is two segments). The old "status !== 404 and
  // updateTimeEntry not called" form asserted the order hazard but could not
  // fail at all — a 500 from the unmocked service satisfied it (review W06A).
  it('GET /suggestions reaches the suggestion handler, not an entry handler', async () => {
    suggestionMocks.listTimeSuggestions.mockResolvedValue({
      enabled: true, date: '2026-08-29', timezone: 'UTC', suggestions: [], unloggedCount: 0,
    });
    const res = await timeEntriesRoutes.request('/suggestions?date=2026-08-29');
    expect(res.status).toBe(200);
    expect(suggestionMocks.listTimeSuggestions).toHaveBeenCalled();
    expect(await res.json()).toMatchObject({ data: { enabled: true, unloggedCount: 0 } });
  });

  // The real hazard the comment names: POST /:id-shaped writes vs the two-segment
  // suggestion paths. Pin that confirm reaches confirmTimeSuggestion and never
  // createTimeEntry.
  it('POST /suggestions/confirm reaches the confirm handler, never createTimeEntry', async () => {
    suggestionMocks.confirmTimeSuggestion.mockResolvedValue({ entry: { id: ENTRY_A, orgId: ORG_A }, replay: false });
    const res = await timeEntriesRoutes.request('/suggestions/confirm', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        signals: [{ kind: 'remote_session', id: '1f2f1d8e-0002-4000-8000-000000000002' }],
        startedAt: '2026-08-29T14:02:00Z', endedAt: '2026-08-29T14:40:00Z',
      }),
    });
    expect(res.status).toBe(201);
    expect(suggestionMocks.confirmTimeSuggestion).toHaveBeenCalled();
    expect(serviceMocks.createTimeEntry).not.toHaveBeenCalled();
  });

  it('emits one audit per affected entry for start auto-stop ownership', async () => {
    serviceMocks.startTimer.mockImplementation(async (_input, actor) => {
      actor.recordAuditMutation?.({
        action: 'time_entry.stopped',
        entryId: ENTRY_A,
        orgId: ORG_A,
      });
      actor.recordAuditMutation?.({
        action: 'time_entry.started',
        entryId: ENTRY_B,
        orgId: ORG_B,
      });
      return { id: ENTRY_B, orgId: ORG_B };
    });

    const res = await timeEntriesRoutes.request('/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ description: 'next task' }),
    });

    expect(res.status).toBe(201);
    expect(auditMock.mock.calls.map(([, event]) => event)).toEqual([
      {
        orgId: ORG_A,
        action: 'time_entry.stopped',
        resourceType: 'time_entry',
        resourceId: ENTRY_A,
        details: { entryIds: [ENTRY_A], count: 1 },
      },
      {
        orgId: ORG_B,
        action: 'time_entry.started',
        resourceType: 'time_entry',
        resourceId: ENTRY_B,
        details: { entryIds: [ENTRY_B], count: 1 },
      },
    ]);
  });

  it('groups bulk audit records by exact org, preserving NULL org ownership', async () => {
    permsRef.current = ADMIN_PERMS;
    serviceMocks.approveTimeEntries.mockImplementation(async (_ids, _approve, actor) => {
      actor.recordAuditMutation?.({
        action: 'time_entry.approved',
        entryId: ENTRY_A,
        orgId: ORG_A,
      });
      actor.recordAuditMutation?.({
        action: 'time_entry.approved',
        entryId: ENTRY_B,
        orgId: ORG_A,
      });
      actor.recordAuditMutation?.({
        action: 'time_entry.approved',
        entryId: TIME_ENTRY_ID,
        orgId: null,
      });
      return { updated: 3, skipped: 1, skippedReasons: { ENTRY_NOT_FOUND: 1 } };
    });

    const res = await timeEntriesRoutes.request('/bulk-approve', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ids: [ENTRY_A, ENTRY_B, TIME_ENTRY_ID, '3f2f1d8e-cccc-4222-8333-444455556663'],
        approve: true,
      }),
    });

    expect(res.status).toBe(200);
    expect(auditMock.mock.calls.map(([, event]) => event)).toEqual([
      {
        orgId: ORG_A,
        action: 'time_entry.approved',
        resourceType: 'time_entry',
        details: { entryIds: [ENTRY_A, ENTRY_B], count: 2 },
      },
      {
        orgId: null,
        action: 'time_entry.approved',
        resourceType: 'time_entry',
        details: { entryIds: [TIME_ENTRY_ID], count: 1 },
      },
    ]);
  });

  it('does not audit a failed service operation', async () => {
    const { TimeEntryServiceError } = await vi.importActual<
      typeof import('../../services/timeEntryService')
    >('../../services/timeEntryService');
    serviceMocks.updateTimeEntry.mockRejectedValue(
      new TimeEntryServiceError('Time entry not found', 404, 'ENTRY_NOT_FOUND'),
    );

    const res = await timeEntriesRoutes.request(`/${ENTRY_A}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ description: 'denied' }),
    });

    expect(res.status).toBe(404);
    expect(auditMock).not.toHaveBeenCalled();
  });

  it('keeps a successful response when explicit audit delivery throws', async () => {
    serviceMocks.createTimeEntry.mockImplementation(async (_input, actor) => {
      actor.recordAuditMutation?.({
        action: 'time_entry.created',
        entryId: ENTRY_A,
        orgId: ORG_A,
      });
      return { id: ENTRY_A, orgId: ORG_A };
    });
    auditMock.mockImplementation(() => {
      throw new Error('audit backend unavailable');
    });
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      const res = await timeEntriesRoutes.request('/', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          startedAt: '2026-06-11T09:00:00Z',
          endedAt: '2026-06-11T09:30:00Z',
        }),
      });

      expect(res.status).toBe(201);
      await expect(res.json()).resolves.toEqual({
        data: { id: ENTRY_A, orgId: ORG_A },
      });
    } finally {
      consoleSpy.mockRestore();
    }
  });
});


describe('billing override actor plumbing', () => {
  it.each([false, true])('passes manageBilling=%s on REST create/update and timer start', async manageBilling => {
    if (manageBilling) permsRef.current.permissions.push({ resource: 'time_entries', action: 'manage_billing' });
    serviceMocks.createTimeEntry.mockResolvedValue({ id: TIME_ENTRY_ID });
    serviceMocks.updateTimeEntry.mockResolvedValue({ id: TIME_ENTRY_ID });
    serviceMocks.startTimer.mockResolvedValue({ id: TIME_ENTRY_ID });
    const requests = [
      ['/', 'POST', { startedAt: '2026-06-11T09:00:00Z', endedAt: '2026-06-11T09:30:00Z', hourlyRate: 225 }, serviceMocks.createTimeEntry],
      [`/${TIME_ENTRY_ID}`, 'PATCH', { resetBilling: true, minimumMinutes: 30 }, serviceMocks.updateTimeEntry],
      ['/start', 'POST', {}, serviceMocks.startTimer],
    ] as const;
    for (const [path, method, body, service] of requests) {
      const res = await timeEntriesRoutes.request(path, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      expect(res.status).toBe(method === 'PATCH' ? 200 : 201);
      expect(service.mock.calls[0]?.at(-1)).toMatchObject({ manageBilling });
    }
    expect(serviceMocks.updateTimeEntry.mock.calls[0]?.[1]).toMatchObject({ resetBilling: true, minimumMinutes: 30 });
  });
});


// Exercise the real service gate behind the route/tool actor, with only the
// org link and card lookup controlled. No database writes should be reached.
vi.mock('../../services/billingProfileService', () => ({
  loadCardsForOrg: vi.fn(async () => ({ assignedCard: null, partnerDefaultCard: {
    id: 'card-1', currencyCode: 'USD', roundingIncrementMinutes: null,
    baseCoverage: 'billable', baseHourlyRate: '225.00', baseMinimumMinutes: null, rules: [],
  } })),
}));

it('REST off-card rates reach the service and are refused without manage_billing', async () => {
  const actual = await vi.importActual<typeof import('../../services/timeEntryService')>('../../services/timeEntryService');
  serviceMocks.createTimeEntry.mockImplementation((input, actor) => actual.createTimeEntry(input, actor, {
    source: 'manual', orgLink: { orgId: 'org-1', currencyCode: 'USD' },
  }));
  const res = await timeEntriesRoutes.request('/', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ startedAt: '2026-06-11T09:00:00Z', endedAt: '2026-06-11T09:30:00Z', hourlyRate: 999 }),
  });
  expect(res.status).toBe(403);
  expect(await res.json()).toMatchObject({ code: 'MANAGE_BILLING_REQUIRED' });
});
