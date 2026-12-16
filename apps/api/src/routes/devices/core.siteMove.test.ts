import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { PgDialect } from 'drizzle-orm/pg-core';

/**
 * Site-move hardening on PATCH /devices/:id (topology site location W1, #7885; spec S§12):
 * an expected-source-site guard (409 before any write), a row lock + guarded UPDATE that turn a
 * concurrent move into a 409 instead of a silent overwrite, and a `device.site_move` audit.
 * The real-Postgres race is pinned in __tests__/integration/deviceSiteMoveGuard.integration.test.ts.
 */

// Group admissions (#13824) are deleted and audited against real Postgres in
// deviceGroupAdmissionsLifecycle.integration.test.ts; stubbed here.
vi.mock('../../services/deviceGroupAdmissionEnd', () => ({
  deleteDeviceAdmissions: vi.fn(async () => []),
  deleteDeviceAdmissionsOutsideSite: vi.fn(async () => []),
  deleteGroupAdmissionsOutsideSite: vi.fn(async () => []),
  auditEndedAdmissions: vi.fn(),
}));

vi.mock('../../db', () => ({
  runOutsideDbContext: vi.fn((fn) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  db: { select: vi.fn(), execute: vi.fn(), insert: vi.fn(), update: vi.fn(), delete: vi.fn(), transaction: vi.fn() },
}));

vi.mock('../../middleware/auth', () => ({
  authMiddleware: vi.fn((c: any, next: any) => {
    c.set('auth', {
      user: { id: 'user-123', email: 'tech@harbor-dental.example', name: 'Test User' },
      scope: 'organization', orgId: 'org-123', partnerId: null, accessibleOrgIds: ['org-123'],
      canAccessOrg: (orgId: string) => orgId === 'org-123', orgCondition: () => undefined, token: { mfa: true },
    });
    return next();
  }),
  requireScope: vi.fn(() => async (_c: any, next: any) => next()),
  requirePermission: vi.fn((resource: string, action: string) => async (c: any, next: any) => {
    const list = c.req.header('x-restrict-site-list');
    c.set('permissions', {
      permissions: [{ resource, action }], partnerId: null, orgId: 'org-123', roleId: 'role-123', scope: 'organization',
      ...(list ? { allowedSiteIds: list.split(',') } : {}),
    });
    return next();
  }),
  requireMfa: vi.fn(() => async (_c: any, next: any) => next()),
}));

vi.mock('../../services/auditEvents', () => ({ writeRouteAudit: vi.fn() }));
vi.mock('../../jobs/peripheralJobs', () => ({ schedulePeripheralPolicyDevice: vi.fn().mockResolvedValue('job-id') }));
vi.mock('../../jobs/deviceGroupJobs', () => ({ requestDeviceGroupReevaluationAfterCommit: vi.fn() }));
vi.mock('../../services/sentry', () => ({ captureException: vi.fn() }));
vi.mock('../../services/remoteAccessPolicy', () => ({ resolveRemoteAccessForDevice: vi.fn().mockResolvedValue({ policyId: null, settings: {} }) }));
vi.mock('../../services/remoteAccessLauncher', () => ({ resolveRemoteAccessLaunch: vi.fn().mockReturnValue({ launchUrl: null, skipReason: 'no_provider_configured' }) }));
vi.mock('../agentWs', () => ({ sendCommandToAgent: vi.fn(), isAgentConnected: vi.fn().mockReturnValue(false) }));
vi.mock('../../services/commandQueue', () => ({ CommandTypes: { SELF_UNINSTALL: 'self_uninstall' }, queueCommandForExecution: vi.fn() }));
vi.mock('../agents/enrollment', () => ({ getGlobalEnrollmentSecret: vi.fn().mockReturnValue(null) }));
vi.mock('../../services/customFields/validateValueMap', async (original) => ({
  ...await original<object>(),
  validateCustomFieldMap: vi.fn(async (_orgId: string, _os: string, values: Record<string, unknown>) =>
    ({ ok: true, values, writes: Object.entries(values).map(([key, value]) => ({ definitionId: key, value })) })),
}));
vi.mock('../../services/customFields/queries', async (original) => ({ ...await original<object>(), persistDeviceCustomFieldValues: vi.fn() }));

import { coreRoutes, DEVICE_SITE_DENORMALIZED_TABLES } from './core';
import { db } from '../../db';
import { writeRouteAudit } from '../../services/auditEvents';
import { persistDeviceCustomFieldValues } from '../../services/customFields/queries';
import { requestDeviceGroupReevaluationAfterCommit } from '../../jobs/deviceGroupJobs';
import { schedulePeripheralPolicyDevice } from '../../jobs/peripheralJobs';
import { validateCustomFieldMap } from '../../services/customFields/validateValueMap';

const DEVICE_ID = '11111111-1111-4111-8111-111111111111';
const SITE_A = '77777777-7777-4777-8777-777777777777';
const SITE_B = '88888888-8888-4888-8888-888888888888';
const SITE_C = '99999999-9999-4999-8999-999999999999';
const device = { id: DEVICE_ID, orgId: 'org-123', siteId: SITE_A, hostname: 'FRONTDESK-01', displayName: null, osType: 'windows', status: 'online' };
const dialect = new PgDialect();

/**
 * Each db.select() takes the next queued result. The chain accepts any builder call
 * (from/where/limit/innerJoin/for) and resolves to that result when awaited.
 */
const selectCalls: { methods: string[]; args: unknown[][] }[] = [];
function queueSelects(results: unknown[][]) {
  const queue = [...results];
  vi.mocked(db.select).mockImplementation((() => {
    const result = queue.shift() ?? [];
    const record = { methods: [] as string[], args: [] as unknown[][] };
    selectCalls.push(record);
    const chain: Record<string, unknown> = {};
    for (const method of ['from', 'where', 'limit', 'innerJoin', 'leftJoin', 'for', 'orderBy']) {
      chain[method] = (...args: unknown[]) => { record.methods.push(method); record.args.push(args); return chain; };
    }
    chain.then = (resolve: (value: unknown) => unknown, reject: (error: unknown) => unknown) => Promise.resolve(result).then(resolve, reject);
    return chain;
  }) as never);
}

/** The savepoint transaction: the devices UPDATE (guarded) then the denormalized loop. */
let updateReturningRows: unknown[];
let updateWheres: unknown[];
let denormalizedSiteUpdates: string[];
function rigTransaction() {
  updateWheres = []; denormalizedSiteUpdates = [];
  vi.mocked(db.transaction).mockImplementation(async (cb: any) => {
    const tx = {
      update: vi.fn().mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockImplementation((where: unknown) => { updateWheres.push(where); return { returning: vi.fn().mockResolvedValue(updateReturningRows) }; }),
        }),
      }),
      execute: vi.fn().mockImplementation(async (query: any) => { denormalizedSiteUpdates.push(String(query?.queryChunks?.[1]?.value)); return []; }),
    };
    return cb(tx);
  });
}
const lastUpdateWhereSql = () => dialect.sqlToQuery(updateWheres.at(-1) as never).sql;

const app = new Hono();
app.route('/devices', coreRoutes);
const patch = (body: unknown, headers: Record<string, string> = {}) => app.request(`/devices/${DEVICE_ID}`, {
  method: 'PATCH', headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
});

beforeEach(() => {
  vi.clearAllMocks();
  selectCalls.length = 0;
  updateReturningRows = [{ ...device, siteId: SITE_B }];
  rigTransaction();
});

/** device lookup → destination site → row lock (current site) → source site name. */
const moveSelects = (current: { siteId: string } = { siteId: SITE_A }) =>
  queueSelects([[device], [{ id: SITE_B, orgId: 'org-123', name: 'Lakeside' }], [current], [{ name: 'Main Office' }]]);

describe('PATCH /devices/:id site-move guard', () => {
  it('rejects with 409 when expectedSiteId differs from the current site, without writing', async () => {
    queueSelects([[device]]);
    const res = await patch({ siteId: SITE_B, expectedSiteId: SITE_C });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'device_site_changed', currentSiteId: SITE_A });
    expect(db.transaction).not.toHaveBeenCalled();
    expect(db.update).not.toHaveBeenCalled();
    expect(writeRouteAudit).not.toHaveBeenCalled();
  });

  it('applies the expected-site guard even when siteId is not being changed', async () => {
    queueSelects([[device]]);
    const res = await patch({ displayName: 'Front desk', expectedSiteId: SITE_C });
    expect(res.status).toBe(409);
    expect(db.update).not.toHaveBeenCalled();
  });

  it('returns 403, not a 409 that names the site, when the caller cannot access the device\'s site', async () => {
    queueSelects([[device]]);
    const res = await patch({ siteId: SITE_B, expectedSiteId: SITE_C }, { 'x-restrict-site-list': `${SITE_B},${SITE_C}` });
    expect(res.status).toBe(403);
    expect(JSON.stringify(await res.json())).not.toContain(SITE_A);
  });

  it('locks the device row and returns 409 when a concurrent move already changed its site, before any write', async () => {
    moveSelects({ siteId: SITE_C });
    const res = await patch({ siteId: SITE_B });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'device_site_changed', currentSiteId: SITE_C });
    const lock = selectCalls[2]!;
    expect(lock.methods).toContain('for');
    expect(lock.args[lock.methods.indexOf('for')]![0]).toBe('update');
    expect(db.transaction).not.toHaveBeenCalled();
    expect(writeRouteAudit).not.toHaveBeenCalled();
    expect(requestDeviceGroupReevaluationAfterCommit).not.toHaveBeenCalled();
  });

  // #8832: a site move can change which dynamic groups the device belongs in
  // (`siteId` rules, and a site-scoped group's own boundary). `siteId` is the
  // field updateDeviceMemberships treats as "re-evaluate every dynamic group".
  it('a successful move requests a dynamic-group re-evaluation on siteId', async () => {
    moveSelects();
    const res = await patch({ siteId: SITE_B });
    expect(res.status).toBe(200);
    expect(requestDeviceGroupReevaluationAfterCommit).toHaveBeenCalledWith({
      deviceId: DEVICE_ID, orgId: 'org-123', eventType: 'device.updated', changedFields: ['siteId'], reason: 'device_patch',
    });
  });

  it('writes nothing of the request — custom fields included — when the lock read finds the device moved', async () => {
    moveSelects({ siteId: SITE_C });
    const res = await patch({ siteId: SITE_B, displayName: 'Front desk', customFields: { assetTag: 'HD-0042' } });
    expect(res.status).toBe(409);
    expect(persistDeviceCustomFieldValues).not.toHaveBeenCalled();
    expect(db.update).not.toHaveBeenCalled();
    expect(db.transaction).not.toHaveBeenCalled();
  });

  it('persists custom fields only after the lock read confirms the site, on a successful move', async () => {
    moveSelects();
    const res = await patch({ siteId: SITE_B, customFields: { assetTag: 'HD-0042' } });
    expect(res.status).toBe(200);
    expect(persistDeviceCustomFieldValues).toHaveBeenCalledTimes(1);
  });

  it('compares expectedSiteId case-insensitively', async () => {
    moveSelects();
    const res = await patch({ siteId: SITE_B, expectedSiteId: SITE_A.toUpperCase() });
    expect(res.status).toBe(200);
  });

  it('omits currentSiteId from the 409 when the caller cannot access the site the device moved to', async () => {
    moveSelects({ siteId: SITE_C });
    const res = await patch({ siteId: SITE_B }, { 'x-restrict-site-list': `${SITE_A},${SITE_B}` });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'device_site_changed' });
  });

  it('guards the UPDATE on the site read at the access check, even without expectedSiteId', async () => {
    moveSelects();
    updateReturningRows = []; // the guarded UPDATE matches 0 rows
    const res = await patch({ siteId: SITE_B });
    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe('device_site_changed');
    expect(lastUpdateWhereSql()).toMatch(/"site_id" = \$\d/);
    expect(denormalizedSiteUpdates).toHaveLength(0); // savepoint rolled back before the denormalized loop
    expect(writeRouteAudit).not.toHaveBeenCalled();
  });

  it('writes a device.site_move audit with old/new site and the trigger, alongside device.update', async () => {
    moveSelects();
    const res = await patch({ siteId: SITE_B, expectedSiteId: SITE_A });
    expect(res.status).toBe(200);
    expect(denormalizedSiteUpdates).toEqual([...DEVICE_SITE_DENORMALIZED_TABLES]);
    expect(writeRouteAudit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      orgId: 'org-123', action: 'device.site_move', resourceType: 'device', resourceId: DEVICE_ID,
      details: { fromSiteId: SITE_A, fromSiteName: 'Main Office', toSiteId: SITE_B, toSiteName: 'Lakeside', expectedSiteId: SITE_A, trigger: 'manual' },
    }));
    expect(writeRouteAudit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: 'device.update', details: { changedFields: ['siteId'] } }));
  });

  it('records a topology_suggestion trigger and a null expectedSiteId when none was sent', async () => {
    moveSelects();
    const res = await patch({ siteId: SITE_B, siteMoveTrigger: 'topology_suggestion' });
    expect(res.status).toBe(200);
    expect(writeRouteAudit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: 'device.site_move', details: expect.objectContaining({ expectedSiteId: null, trigger: 'topology_suggestion' }),
    }));
  });

  describe('topology_suggestion moves: server-derived evidence (W3, S§12.3)', () => {
    const presenceRow = (over: Record<string, unknown> = {}) => ({
      suggested_site_id: SITE_B, suggestion_days: 9, suggestion_first_at: '2026-09-14T08:00:00.000Z', suggestion_last_at: '2026-10-02T18:00:00.000Z',
      matched_site_id: SITE_B, prefix: '10.1.5.0/24', gateway_address: '10.1.5.1', mac_corroborated: true, fingerprint_version: '42',
      assigned_site_id: SITE_A, version_ok: true, fresh: true, confirmed: false, ...over,
    });
    const siteMoveDetails = () => vi.mocked(writeRouteAudit).mock.calls.find(([, e]) => e.action === 'device.site_move')![1].details as Record<string, unknown>;

    it('records server-derived evidence from the presence row, read before the move deletes it', async () => {
      moveSelects();
      vi.mocked(db.execute).mockResolvedValueOnce([presenceRow()] as never);
      const res = await patch({ siteId: SITE_B, expectedSiteId: SITE_A, siteMoveTrigger: 'topology_suggestion' });
      expect(res.status).toBe(200);
      expect(siteMoveDetails()).toMatchObject({
        trigger: 'topology_suggestion', suggestionState: 'eligible',
        evidence: { matchedSiteId: SITE_B, prefix: '10.1.5.0/24', gatewayAddress: '10.1.5.1', macCorroborated: true, days: 9,
          firstObservedAt: '2026-09-14T08:00:00.000Z', lastObservedAt: '2026-10-02T18:00:00.000Z', fingerprintVersion: '42' },
      });
      // Read outside (before) the savepoint whose UPDATE fires the presence-row delete.
      const readOrder = vi.mocked(db.execute).mock.invocationCallOrder[0]!;
      expect(readOrder).toBeLessThan(vi.mocked(db.transaction).mock.invocationCallOrder[0]!);
    });

    it('matches the suggested site case-insensitively (z.guid accepts uppercase)', async () => {
      moveSelects();
      vi.mocked(db.execute).mockResolvedValueOnce([presenceRow()] as never);
      const res = await patch({ siteId: SITE_B.toUpperCase(), expectedSiteId: SITE_A, siteMoveTrigger: 'topology_suggestion' });
      expect(res.status).toBe(200);
      expect(siteMoveDetails()).toMatchObject({ suggestionState: 'eligible' });
    });

    it('rejects client-supplied evidence with 400 (never accepted, never recorded)', async () => {
      moveSelects();
      const res = await patch({ siteId: SITE_B, expectedSiteId: SITE_A, siteMoveTrigger: 'topology_suggestion', evidence: { forged: true } });
      expect(res.status).toBe(400);
      expect(db.transaction).not.toHaveBeenCalled();
      expect(writeRouteAudit).not.toHaveBeenCalled();
    });

    it.each([
      ['the suggestion names another site', { suggested_site_id: SITE_C }],
      ['there is no suggestion any more', { suggested_site_id: null, suggestion_days: null, suggestion_first_at: null, suggestion_last_at: null }],
      ['the presence row is stale', { fresh: false }],
      ['the presence row is from an older evaluation', { version_ok: false }],
      ['the device was confirmed since', { confirmed: true }],
    ])('still moves and records not_eligible when %s', async (_name, over) => {
      moveSelects();
      vi.mocked(db.execute).mockResolvedValueOnce([presenceRow(over)] as never);
      const res = await patch({ siteId: SITE_B, expectedSiteId: SITE_A, siteMoveTrigger: 'topology_suggestion' });
      expect(res.status).toBe(200);
      expect(siteMoveDetails()).toMatchObject({ trigger: 'topology_suggestion', suggestionState: 'not_eligible' });
    });

    it('records not_eligible with no evidence when the device has no presence row', async () => {
      moveSelects();
      vi.mocked(db.execute).mockResolvedValueOnce([] as never);
      const res = await patch({ siteId: SITE_B, siteMoveTrigger: 'topology_suggestion' });
      expect(res.status).toBe(200);
      expect(siteMoveDetails()).toMatchObject({ suggestionState: 'not_eligible', evidence: null });
    });

    it('a manual move reads no presence and records no suggestion fields', async () => {
      moveSelects();
      const res = await patch({ siteId: SITE_B, expectedSiteId: SITE_A });
      expect(res.status).toBe(200);
      expect(db.execute).not.toHaveBeenCalled();
      expect(siteMoveDetails()).not.toHaveProperty('suggestionState');
      expect(siteMoveDetails()).not.toHaveProperty('evidence');
    });
  });

  it('does not write device.site_move when siteId is unchanged', async () => {
    queueSelects([[device]]);
    vi.mocked(db.update).mockReturnValue({ set: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([device]) }) }) } as never);
    const res = await patch({ siteId: SITE_A, expectedSiteId: SITE_A, displayName: 'Front desk' });
    expect(res.status).toBe(200);
    expect(db.transaction).not.toHaveBeenCalled();
    expect(vi.mocked(writeRouteAudit).mock.calls.map(([, event]) => event.action)).toEqual(['device.update']);
    expect(writeRouteAudit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ details: { changedFields: ['displayName', 'siteId'] } }));
  });

  it('never writes site_id when the requested site equals the current one (a stale echo cannot revert a concurrent move)', async () => {
    queueSelects([[device]]);
    const set = vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([device]) }) });
    vi.mocked(db.update).mockReturnValue({ set } as never);
    const res = await patch({ siteId: SITE_A, displayName: 'Front desk' });
    expect(res.status).toBe(200);
    expect(set.mock.calls[0]![0]).not.toHaveProperty('siteId');
    expect(set.mock.calls[0]![0]).toMatchObject({ displayName: 'Front desk' });
  });

  it('rejects a body with only the guard fields as having no updates', async () => {
    queueSelects([[device]]);
    const res = await patch({ expectedSiteId: SITE_A, siteMoveTrigger: 'manual' });
    expect(res.status).toBe(400);
  });

  it('rejects an unknown siteMoveTrigger and a non-uuid expectedSiteId with 400', async () => {
    queueSelects([[device]]);
    expect((await patch({ siteId: SITE_B, siteMoveTrigger: 'auto' })).status).toBe(400);
    expect((await patch({ siteId: SITE_B, expectedSiteId: 'site-a' })).status).toBe(400);
  });
});

/**
 * Characterization of PATCH /devices/:id's site move, pinned BEFORE the move was extracted into
 * services/deviceSiteMove.ts (#9796 D1). Every assertion here held against the inline PATCH body;
 * the extraction must leave PATCH's HTTP codes, bodies, write order and side effects unchanged.
 */
describe('PATCH /devices/:id site move — characterization (#9796 D1)', () => {
  const failedValidation = { ok: false, rejected: [{ key: 'assetTag', reason: 'too_long' }] };

  it('moves: 200 with the public projection of the updated row, no credential columns', async () => {
    moveSelects();
    updateReturningRows = [{ ...device, siteId: SITE_B, agentTokenHash: 'secret-hash', mtlsCertSerialNumber: 'serial' }];
    const res = await patch({ siteId: SITE_B, expectedSiteId: SITE_A });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ id: DEVICE_ID, siteId: SITE_B, hostname: 'FRONTDESK-01' });
    expect(body).not.toHaveProperty('agentTokenHash');
    expect(body).not.toHaveProperty('mtlsCertSerialNumber');
  });

  it('target site outside the device org (or missing): 400 with the exact body, no lock, no writes', async () => {
    queueSelects([[device], []]);
    const res = await patch({ siteId: SITE_B });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Target site not found or belongs to a different organization' });
    expect(selectCalls).toHaveLength(2);
    expect(db.transaction).not.toHaveBeenCalled();
    expect(writeRouteAudit).not.toHaveBeenCalled();
  });

  it('site-scoped caller moving INTO a site outside the allowlist: 403, no lock, no writes', async () => {
    queueSelects([[device], [{ id: SITE_B, orgId: 'org-123', name: 'Lakeside' }]]);
    const res = await patch({ siteId: SITE_B }, { 'x-restrict-site-list': SITE_A });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Access to this site denied' });
    expect(selectCalls).toHaveLength(2);
    expect(db.transaction).not.toHaveBeenCalled();
    expect(writeRouteAudit).not.toHaveBeenCalled();
  });

  it('site-scoped caller moving OUT OF a site outside the allowlist: 403 before any target lookup', async () => {
    queueSelects([[device]]);
    const res = await patch({ siteId: SITE_B }, { 'x-restrict-site-list': SITE_B });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Access to this site denied' });
    expect(selectCalls).toHaveLength(1);
  });

  it('unknown device: 404 with the exact body', async () => {
    queueSelects([[]]);
    const res = await patch({ siteId: SITE_B });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Device not found' });
  });

  it('a stale expectedSiteId wins over invalid custom fields (409 before validation)', async () => {
    queueSelects([[device]]);
    const res = await patch({ siteId: SITE_B, expectedSiteId: SITE_C, customFields: { assetTag: 'x' } });
    expect(res.status).toBe(409);
    expect(validateCustomFieldMap).not.toHaveBeenCalled();
  });

  it('an invalid target site wins over invalid custom fields (target check before validation)', async () => {
    queueSelects([[device], []]);
    const res = await patch({ siteId: SITE_B, customFields: { assetTag: 'x' } });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe('Target site not found or belongs to a different organization');
    expect(validateCustomFieldMap).not.toHaveBeenCalled();
  });

  it('invalid custom fields on a valid move: 400 INVALID_CUSTOM_FIELD_VALUE before the row lock', async () => {
    vi.mocked(validateCustomFieldMap).mockResolvedValueOnce(failedValidation as never);
    moveSelects();
    const res = await patch({ siteId: SITE_B, customFields: { assetTag: 'x' } });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'INVALID_CUSTOM_FIELD_VALUE', fields: failedValidation.rejected });
    expect(selectCalls).toHaveLength(2); // device lookup + target site; no lock
    expect(db.transaction).not.toHaveBeenCalled();
    expect(persistDeviceCustomFieldValues).not.toHaveBeenCalled();
  });

  it('combined move + displayName + tags + customFields: one savepoint carries all of it', async () => {
    moveSelects();
    const sets: unknown[] = [];
    let insideSavepoint = false;
    let persistedInsideSavepoint = false;
    vi.mocked(persistDeviceCustomFieldValues).mockImplementation(async () => { persistedInsideSavepoint = insideSavepoint; return undefined as never; });
    vi.mocked(db.transaction).mockImplementation(async (cb: any) => {
      insideSavepoint = true;
      try {
        return await cb({
          update: vi.fn().mockReturnValue({ set: vi.fn().mockImplementation((s: unknown) => { sets.push(s); return {
            where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue(updateReturningRows) }) }; }) }),
          execute: vi.fn().mockResolvedValue([]),
        });
      } finally { insideSavepoint = false; }
    });
    const res = await patch({ siteId: SITE_B, displayName: 'Front desk', tags: ['lobby'], customFields: { assetTag: 'HD-0042' } });
    expect(res.status).toBe(200);
    expect(persistedInsideSavepoint).toBe(true);
    expect(persistDeviceCustomFieldValues).toHaveBeenCalledTimes(1);
    expect(persistDeviceCustomFieldValues).toHaveBeenCalledWith(DEVICE_ID, 'org-123', [{ definitionId: 'assetTag', value: 'HD-0042' }], 'manual');
    expect(sets).toHaveLength(1);
    expect(sets[0]).toMatchObject({ siteId: SITE_B, displayName: 'Front desk', tags: ['lobby'] });
    expect(sets[0]).toHaveProperty('updatedAt');
    expect(sets[0]).not.toHaveProperty('customFields');
    expect(db.update).not.toHaveBeenCalled();
    expect(requestDeviceGroupReevaluationAfterCommit).toHaveBeenCalledTimes(1);
    expect(requestDeviceGroupReevaluationAfterCommit).toHaveBeenCalledWith({
      deviceId: DEVICE_ID, orgId: 'org-123', eventType: 'device.updated', changedFields: ['tags', 'displayName', 'siteId'], reason: 'device_patch',
    });
    expect(vi.mocked(writeRouteAudit).mock.calls.map(([, e]) => e.action)).toEqual(['device.update', 'device.site_move']);
    expect(writeRouteAudit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: 'device.update', details: { changedFields: ['displayName', 'siteId', 'tags', 'customFields'] },
    }));
  });

  it('site + customFields with a guarded-UPDATE conflict: custom fields were written only inside the rolled-back savepoint, 409', async () => {
    const order: string[] = [];
    vi.mocked(persistDeviceCustomFieldValues).mockImplementation(async () => { order.push('persist'); return undefined as never; });
    vi.mocked(db.transaction).mockImplementation(async (cb: any) => {
      order.push('savepoint:open');
      try {
        return await cb({
          update: vi.fn().mockReturnValue({ set: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([]) }) }) }),
          execute: vi.fn().mockResolvedValue([]),
        });
      } catch (error) { order.push('savepoint:rollback'); throw error; }
    });
    // After the conflict PATCH re-reads the device's current site for the 409 body.
    queueSelects([[device], [{ id: SITE_B, orgId: 'org-123', name: 'Lakeside' }], [{ siteId: SITE_A }], [{ name: 'Main Office' }], [{ siteId: SITE_C }]]);
    const res = await patch({ siteId: SITE_B, customFields: { assetTag: 'HD-0042' } });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'device_site_changed', currentSiteId: SITE_C });
    expect(order).toEqual(['savepoint:open', 'persist', 'savepoint:rollback']);
    expect(writeRouteAudit).not.toHaveBeenCalled();
    expect(requestDeviceGroupReevaluationAfterCommit).not.toHaveBeenCalled();
    expect(schedulePeripheralPolicyDevice).not.toHaveBeenCalled();
  });

  it('a successful move schedules peripheral reconciliation once; a failure to schedule is logged and swallowed (still 200)', async () => {
    vi.mocked(schedulePeripheralPolicyDevice).mockRejectedValueOnce(new Error('redis down'));
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    moveSelects();
    const res = await patch({ siteId: SITE_B });
    expect(res.status).toBe(200);
    expect(schedulePeripheralPolicyDevice).toHaveBeenCalledTimes(1);
    expect(schedulePeripheralPolicyDevice).toHaveBeenCalledWith(DEVICE_ID, 'device_site_changed');
    expect(spy).toHaveBeenCalledWith(expect.stringContaining(DEVICE_ID), expect.any(Error));
    spy.mockRestore();
  });

  it('a non-move PATCH schedules no peripheral reconciliation and writes only device.update', async () => {
    queueSelects([[device]]);
    vi.mocked(db.update).mockReturnValue({ set: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([device]) }) }) } as never);
    const res = await patch({ displayName: 'Front desk' });
    expect(res.status).toBe(200);
    expect(schedulePeripheralPolicyDevice).not.toHaveBeenCalled();
    expect(vi.mocked(writeRouteAudit).mock.calls.map(([, e]) => e.action)).toEqual(['device.update']);
  });
});
