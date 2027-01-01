/**
 * #13183 — the fleet request service, with every collaborator mocked: per-org
 * outcome mapping, order, the request lock, the reuse pre-check and the audit
 * rows it writes itself. Real Postgres behaviour (RLS, advisory lock, rollback
 * of one organization) is proven in
 * __tests__/integration/softwareDeploymentRequest.integration.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  selectQueue: [] as unknown[][],
  /** What each organization's transaction finds of this request id after its first lock. */
  rechecks: [] as unknown[][],
  executed: [] as string[],
  /** One entry per commitThenDeliverWithAuth call: the statements run inside it. */
  transactions: [] as string[][],
  redisStore: new Map<string, string>(),
  redisAvailable: true,
  redisSetThrows: false,
  createMock: vi.fn(),
  resolveMock: vi.fn(),
  packageMock: vi.fn(),
  statusMapMock: vi.fn(),
  ready: vi.fn(),
  countByGroup: vi.fn(),
}));

function chain(rows: unknown[]): any {
  const p: any = Promise.resolve(rows);
  for (const m of ['from', 'where', 'limit', 'offset', 'orderBy', 'groupBy', 'innerJoin', 'leftJoin']) p[m] = () => p;
  return p;
}

function sqlText(query: any): string {
  return (query?.queryChunks ?? [])
    .map((chunk: any) => (Array.isArray(chunk?.value) ? chunk.value.join('') : typeof chunk === 'string' ? chunk : '?'))
    .join('');
}

// Only the results read asks it, and it brings the whole fan-out with it.
vi.mock('./policyWindowStart', () => ({}));
vi.mock('./policyWindowPreview', () => ({ countPolicyWindowsByGroup: h.countByGroup }));
vi.mock('./serverFeatures', () => ({ serverFeatureReady: h.ready }));
vi.mock('../db', () => ({
  db: {
    select: vi.fn(() => {
      h.transactions.at(-1)?.push('select');
      return chain(h.selectQueue.shift() ?? []);
    }),
    selectDistinct: vi.fn(() => {
      const transaction = h.transactions.at(-1);
      transaction?.push('read_request');
      return chain((transaction ? h.rechecks : h.selectQueue).shift() ?? []);
    }),
    execute: vi.fn(async (query: unknown) => {
      const text = sqlText(query);
      h.executed.push(text);
      h.transactions.at(-1)?.push(text.includes('pg_advisory_xact_lock') ? 'advisory_lock' : 'execute');
      return [];
    }),
  },
}));

vi.mock('../middleware/auth', () => ({
  withAuthDbAccessContext: vi.fn(async (_auth: unknown, fn: () => Promise<unknown>) => fn()),
}));

vi.mock('./redis', () => ({
  getRedis: () => (h.redisAvailable
    ? {
      set: vi.fn(async (key: string, value: string) => {
        if (h.redisSetThrows) throw new Error('connection reset');
        if (h.redisStore.has(key)) return null;
        h.redisStore.set(key, value);
        return 'OK';
      }),
      eval: vi.fn(async (script: string, _n: number, key: string, token: string) => {
        if (h.redisStore.get(key) !== token) return 0;
        if (script.includes('del')) h.redisStore.delete(key);
        return 1;
      }),
    }
    : null),
}));

vi.mock('./softwareDeploymentOps', () => ({
  createSoftwareDeploymentFromRequest: h.createMock,
  commitThenDeliverWithAuth: vi.fn(async (_auth: unknown, admit: (d: Array<() => Promise<unknown>>) => Promise<unknown>) => {
    h.transactions.push([]);
    const deliveries: Array<() => Promise<unknown>> = [];
    const response = await admit(deliveries);
    // As the real wrapper: the pushes run after the block commits.
    for (const deliver of deliveries) await deliver();
    return response;
  }),
  getDeploymentStatusMap: h.statusMapMock,
}));

vi.mock('./fleetDeploymentTargets', async (importOriginal) => ({
  ...await importOriginal<typeof import('./fleetDeploymentTargets')>(),
  resolveFleetDeploymentTargets: h.resolveMock,
  checkFleetPackage: h.packageMock,
}));

import { db } from '../db';
import { commitThenDeliverWithAuth } from './softwareDeploymentOps';
import { withAuthDbAccessContext } from '../middleware/auth';
import { createFleetDeploymentRequest, fleetRequestLockKey, previewFleetDeploymentRequest } from './fleetDeploymentRequests';
import type { FleetDeploymentPayload } from './fleetDeploymentTargets';

const P1 = '99999999-9999-4999-8999-999999999999';
const OA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const C1 = '55555555-5555-4555-8555-555555555555';
const C2 = '77777777-7777-4777-8777-777777777777';
const V1 = '44444444-4444-4444-8444-444444444444';
const G1 = '11111111-1111-4111-8111-111111111111';
const REQ = '66666666-6666-4666-8666-666666666666';
const USER = '88888888-8888-4888-8888-888888888888';
const SECRET = 'Failed query: insert into "software_deployments" params: secret-ish';

const payload: FleetDeploymentPayload = {
  requestId: REQ,
  name: 'Chrome',
  catalogId: C1,
  deploymentType: 'install',
  partnerGroupIds: [G1],
  scheduleType: 'immediate',
};

let audit: ReturnType<typeof vi.fn>;

function call(overrides: Partial<FleetDeploymentPayload> = {}) {
  return createFleetDeploymentRequest({
    auth: { scope: 'partner', partnerId: P1, partnerOrgAccess: 'all', canAccessOrg: () => true } as never,
    permissions: undefined,
    partnerId: P1,
    payload: { ...payload, ...overrides },
    createdBy: USER,
    audit: audit as never,
  });
}

/** Targets: OB listed first, so sorting by org id is observable; names sort the other way. */
function resolvesTo(byOrg: Record<string, string[]>, names: Record<string, string>) {
  h.resolveMock.mockResolvedValue({
    ok: true,
    byOrg: new Map(Object.entries(byOrg)),
    orgNames: new Map(Object.entries(names)),
    deviceCount: Object.values(byOrg).flat().length,
    warnings: [],
  });
}

const created = (id: string) => ({ status: 201, body: { data: { id }, deployments: [{ id }] } });

beforeEach(() => {
  h.selectQueue.length = 0;
  h.rechecks.length = 0;
  h.executed.length = 0;
  h.transactions.length = 0;
  h.redisStore.clear();
  h.redisAvailable = true;
  h.redisSetThrows = false;
  h.createMock.mockReset();
  h.resolveMock.mockReset();
  h.packageMock.mockReset().mockResolvedValue({ ok: true, catalogId: C1 });
  h.statusMapMock.mockReset().mockResolvedValue(new Map());
  h.ready.mockReset().mockResolvedValue({ ok: true });
  h.countByGroup.mockReset();
  vi.mocked(withAuthDbAccessContext).mockClear();
  vi.mocked(commitThenDeliverWithAuth).mockClear();
  vi.mocked(db.execute).mockClear();
  audit = vi.fn();
});

/** The reuse pre-check read answers no rows; each org's existing-rows read answers none. */
function noEarlierRows(orgCount: number) {
  h.selectQueue.push([]);
  for (let i = 0; i < orgCount; i++) h.selectQueue.push([]);
}

describe('createFleetDeploymentRequest', () => {
  it('maps a 201 org result to created', async () => {
    resolvesTo({ [OA]: ['d1', 'd2'] }, { [OA]: 'Org A' });
    noEarlierRows(1);
    h.createMock.mockResolvedValueOnce(created('dep-a'));

    const result = await call();

    expect(result.status).toBe(201);
    expect(result.body).toMatchObject({
      requestId: REQ,
      organizations: [{ orgId: OA, orgName: 'Org A', outcome: 'created', deploymentIds: ['dep-a'], deviceCount: 2 }],
    });
    expect(h.createMock.mock.calls[0]![0]).toMatchObject({
      orgId: OA,
      requestId: REQ,
      createdBy: USER,
      payload: { targetType: 'devices', targetIds: ['d1', 'd2'], catalogId: C1, deploymentType: 'install', scheduleType: 'immediate' },
    });
  });

  it('one call gives the deployment of each organization the schedule type of that call', async () => {
    resolvesTo({ [OA]: ['d1'], [OB]: ['d2'] }, { [OA]: 'Org A', [OB]: 'Org B' });
    noEarlierRows(2);
    h.createMock.mockResolvedValueOnce(created('dep-a')).mockResolvedValueOnce(created('dep-b'));

    await call({ scheduleType: 'scheduled', scheduledAt: '2099-01-01T00:00:00.000Z' });

    expect(h.createMock.mock.calls.map(([input]) => [input.orgId, input.payload.scheduleType]))
      .toEqual([[OA, 'scheduled'], [OB, 'scheduled']]);
  });

  it('maps a failed deployment to failed with its message', async () => {
    resolvesTo({ [OA]: ['d1'] }, { [OA]: 'Org A' });
    noEarlierRows(1);
    h.createMock.mockResolvedValueOnce({
      status: 200,
      body: { data: { id: 'dep-a', status: 'failed', message: 'No EDR mapping for this organization' }, deployments: [{ id: 'dep-a' }] },
    });

    const result = await call();

    expect(result.status).toBe(201);
    expect((result.body as any).organizations[0]).toMatchObject({
      outcome: 'failed', deploymentIds: ['dep-a'], message: 'No EDR mapping for this organization',
    });
  });

  it('maps a thrown create to not_created with a fixed message, never err.message', async () => {
    resolvesTo({ [OA]: ['d1'], [OB]: ['d2'] }, { [OA]: 'Org A', [OB]: 'Org B' });
    noEarlierRows(2);
    h.createMock
      .mockResolvedValueOnce(created('dep-a'))
      .mockRejectedValueOnce(new Error(SECRET));
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const result = await call();
    consoleError.mockRestore();

    expect(result.status).toBe(201);
    const orgB = (result.body as any).organizations.find((o: any) => o.orgId === OB);
    expect(orgB).toMatchObject({ outcome: 'not_created', deploymentIds: [], deviceCount: 1 });
    expect(orgB.message).toMatch(/could not be created/);
    expect(JSON.stringify(result.body)).not.toContain('secret-ish');
    const failedAudit = audit.mock.calls.map(([event]) => event).find((event) => event.action === 'software.deployment_request.org_failed');
    expect(failedAudit).toMatchObject({ orgId: OB, result: 'failure', details: { requestId: REQ } });
    expect(JSON.stringify(failedAudit)).not.toContain('secret-ish');
  });

  it('answers 200 success false when every org is not_created', async () => {
    resolvesTo({ [OA]: ['d1'] }, { [OA]: 'Org A' });
    noEarlierRows(1);
    h.createMock.mockRejectedValueOnce(new Error(SECRET));
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const result = await call();
    consoleError.mockRestore();

    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({
      success: false,
      code: 'FLEET_DEPLOYMENT_NOT_CREATED',
      requestId: REQ,
      organizations: [{ orgId: OA, outcome: 'not_created' }],
    });
    expect(typeof (result.body as any).error).toBe('string');
  });

  it('maps a refused create (no rows written) to not_created with the refusal', async () => {
    resolvesTo({ [OA]: ['d1'] }, { [OA]: 'Org A' });
    noEarlierRows(1);
    h.createMock.mockResolvedValueOnce({ status: 400, body: { error: 'This catalog item has no enabled install method to deploy' } });

    const result = await call();

    expect(result.status).toBe(200);
    expect((result.body as any).organizations[0]).toMatchObject({
      outcome: 'not_created', message: 'This catalog item has no enabled install method to deploy',
    });
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({
      orgId: OA,
      action: 'software.deployment_request.org_failed',
      details: expect.objectContaining({ requestId: REQ, message: 'This catalog item has no enabled install method to deploy' }),
    }));
  });

  it('processes orgs sorted by org id, one commitThenDeliverWithAuth per org, advisory lock first; answers ordered by name', async () => {
    // Org B's name sorts first, Org A's id sorts first.
    resolvesTo({ [OB]: ['d2'], [OA]: ['d1'] }, { [OA]: 'Zeta', [OB]: 'Alpha' });
    noEarlierRows(2);
    h.createMock.mockResolvedValueOnce(created('dep-a')).mockResolvedValueOnce(created('dep-b'));

    const result = await call();

    expect(h.createMock.mock.calls.map(([input]) => input.orgId)).toEqual([OA, OB]);
    expect(commitThenDeliverWithAuth).toHaveBeenCalledTimes(2);
    // The lock of the request, its rows, the lock of the organization, its rows.
    for (const statements of h.transactions) expect(statements).toEqual(['advisory_lock', 'read_request', 'advisory_lock', 'select']);
    // Keyed on the request, then on the request and the organization (the key is a bound parameter).
    const boundKeys = vi.mocked(db.execute).mock.calls.flatMap(([query]) =>
      ((query as any).queryChunks as any[]).filter((chunk) => typeof chunk === 'string' && chunk.includes(REQ)));
    expect(boundKeys).toEqual([`fleet-deployment-request:${REQ}`, `${REQ}:${OA}`, `fleet-deployment-request:${REQ}`, `${REQ}:${OB}`]);
    expect((result.body as any).organizations.map((o: any) => o.orgName)).toEqual(['Alpha', 'Zeta']);
  });

  it('an organization that already has rows of this request is existing; nothing is created there', async () => {
    resolvesTo({ [OA]: ['d1'], [OB]: ['d2'] }, { [OA]: 'Org A', [OB]: 'Org B' });
    h.selectQueue.push(
      // reuse pre-check: an earlier row in A with the same package, type and sender
      [{ id: 'dep-a', orgId: OA, softwareVersionId: null, methodCatalogId: C1, deploymentType: 'install', scheduleType: 'immediate', createdBy: USER }],
      // A: existing rows, then their result count
      [{ id: 'dep-a' }],
      [{ count: 1 }],
      // B: none
      [],
    );
    h.createMock.mockResolvedValueOnce(created('dep-b'));

    const result = await call();

    expect(h.createMock).toHaveBeenCalledTimes(1);
    expect(h.createMock.mock.calls[0]![0].orgId).toBe(OB);
    expect((result.body as any).organizations).toEqual([
      expect.objectContaining({ orgId: OA, outcome: 'existing', deploymentIds: ['dep-a'], deviceCount: 1 }),
      expect.objectContaining({ orgId: OB, outcome: 'created', deploymentIds: ['dep-b'] }),
    ]);
  });

  it.each([
    ['a different package', { methodCatalogId: C2 }],
    ['a version row for a catalog request', { softwareVersionId: V1, methodCatalogId: null }],
    ['another sender', { createdBy: 'someone-else' }],
    ['another deployment type', { deploymentType: 'uninstall' }],
    ['another schedule type', { scheduleType: 'policy_window' }],
  ])('calls nothing when the reuse pre-check finds %s → 409 DEPLOYMENT_REQUEST_ID_REUSED', async (_label, differ) => {
    resolvesTo({ [OA]: ['d1'] }, { [OA]: 'Org A' });
    h.selectQueue.push([{
      id: 'dep-x', orgId: OA, softwareVersionId: null, methodCatalogId: C1, deploymentType: 'install', scheduleType: 'immediate', createdBy: USER, ...differ,
    }]);

    const result = await call();

    expect(result.status).toBe(409);
    expect(result.body).toMatchObject({ code: 'DEPLOYMENT_REQUEST_ID_REUSED' });
    expect(h.resolveMock).not.toHaveBeenCalled();
    expect(commitThenDeliverWithAuth).not.toHaveBeenCalled();
    expect(h.createMock).not.toHaveBeenCalled();
  });

  describe('the rows of the request id are read again under its lock in the database', () => {
    const same = { softwareVersionId: null, methodCatalogId: C1, deploymentType: 'install', scheduleType: 'immediate', createdBy: USER };
    const OTHER_REQUEST = 'This request id was already used for another package, deployment type or user. Start a new request.';
    const cases = [
      ['a different package', { methodCatalogId: C2 }, OTHER_REQUEST],
      ['another deployment type', { deploymentType: 'uninstall' }, OTHER_REQUEST],
      ['another sender', { createdBy: 'someone-else' }, OTHER_REQUEST],
      ['another schedule type', { scheduleType: 'policy_window' }, 'This request id was already used with another schedule type. Start a new request.'],
    ] as const;

    it.each(cases)('%s before anything was made → 409 for the request', async (_label, differ, error) => {
      resolvesTo({ [OA]: ['d1'], [OB]: ['d2'] }, { [OA]: 'Org A', [OB]: 'Org B' });
      noEarlierRows(2);
      h.rechecks.push([same, { ...same, ...differ }]);

      expect(await call()).toEqual({ status: 409, body: { code: 'DEPLOYMENT_REQUEST_ID_REUSED', error, requestId: REQ } });
      expect(h.createMock).not.toHaveBeenCalled();
      expect(commitThenDeliverWithAuth).toHaveBeenCalledTimes(1);
      expect(audit).not.toHaveBeenCalled();
      expect(h.redisStore.has(fleetRequestLockKey(P1, REQ))).toBe(false);
    });

    it.each(cases)('%s after an organization was made → the remaining ones are not_created with the text', async (_label, differ, error) => {
      const OC = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
      resolvesTo({ [OA]: ['d1'], [OB]: ['d2'], [OC]: ['d3'] }, { [OA]: 'Org A', [OB]: 'Org B', [OC]: 'Org C' });
      noEarlierRows(3);
      h.rechecks.push([], [same, { ...same, ...differ }]);
      h.createMock.mockResolvedValue(created('dep-a'));

      const result = await call();
      expect(result.status).toBe(201);
      expect((result.body as any).organizations).toEqual([
        expect.objectContaining({ orgId: OA, outcome: 'created' }),
        { orgId: OB, orgName: 'Org B', deviceCount: 1, outcome: 'not_created', deploymentIds: [], message: error },
        { orgId: OC, orgName: 'Org C', deviceCount: 1, outcome: 'not_created', deploymentIds: [], message: error },
      ]);
      expect(h.createMock).toHaveBeenCalledTimes(1);
      const failed = audit.mock.calls.map(([event]) => event).filter((event) => event.action === 'software.deployment_request.org_failed');
      expect(failed.map((event) => [event.orgId, event.details.message])).toEqual([[OB, error], [OC, error]]);
    });

    it('an organization that only existed before was not made by this call → 409', async () => {
      resolvesTo({ [OA]: ['d1'], [OB]: ['d2'] }, { [OA]: 'Org A', [OB]: 'Org B' });
      h.selectQueue.push([same], [{ id: 'dep-a' }], [{ count: 1 }]);
      h.rechecks.push([same], [same, { ...same, scheduleType: 'policy_window' }]);
      expect(await call()).toMatchObject({ status: 409, body: { code: 'DEPLOYMENT_REQUEST_ID_REUSED' } });
      expect(h.createMock).not.toHaveBeenCalled();
    });
  });

  it('a held request lock → 409 DEPLOYMENT_REQUEST_IN_PROGRESS, nothing created', async () => {
    h.redisStore.set(fleetRequestLockKey(P1, REQ), 'other-holder');
    resolvesTo({ [OA]: ['d1'] }, { [OA]: 'Org A' });

    const result = await call();

    expect(result.status).toBe(409);
    expect(result.body).toMatchObject({ code: 'DEPLOYMENT_REQUEST_IN_PROGRESS' });
    expect(h.packageMock).not.toHaveBeenCalled();
    expect(commitThenDeliverWithAuth).not.toHaveBeenCalled();
    expect(h.redisStore.get(fleetRequestLockKey(P1, REQ))).toBe('other-holder');
  });

  it('a Redis error on the lock → 503, nothing created', async () => {
    h.redisSetThrows = true;
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const result = await call();
    consoleError.mockRestore();

    expect(result.status).toBe(503);
    expect(h.packageMock).not.toHaveBeenCalled();
    expect(commitThenDeliverWithAuth).not.toHaveBeenCalled();
  });

  it('the lock is per partner: another partner holding the same request id does not block this one', async () => {
    h.redisStore.set(fleetRequestLockKey('other-partner', REQ), 'other-holder');
    resolvesTo({ [OA]: ['d1'] }, { [OA]: 'Org A' });
    noEarlierRows(1);
    h.createMock.mockResolvedValueOnce(created('dep-a'));

    expect((await call()).status).toBe(201);
  });

  it('a push that fails after the organization committed keeps the outcome created, and no org_failed audit', async () => {
    resolvesTo({ [OA]: ['d1'] }, { [OA]: 'Org A' });
    noEarlierRows(1);
    h.createMock.mockImplementationOnce(async (params: { deliveries: Array<() => Promise<unknown>> }) => {
      params.deliveries.push(async () => { throw new Error(SECRET); });
      return created('dep-a');
    });
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const result = await call();
    const logged = consoleError.mock.calls.flat().join(' ');
    consoleError.mockRestore();

    expect(result.status).toBe(201);
    expect((result.body as any).organizations[0]).toMatchObject({ outcome: 'created', deploymentIds: ['dep-a'] });
    expect(audit.mock.calls.some(([event]) => event.action === 'software.deployment_request.org_failed')).toBe(false);
    expect(logged).toContain('a push failed');
    expect(logged).not.toContain('secret-ish');
  });

  it('no Redis → 503, nothing created (never proceeds unlocked)', async () => {
    h.redisAvailable = false;

    const result = await call();

    expect(result.status).toBe(503);
    expect(commitThenDeliverWithAuth).not.toHaveBeenCalled();
  });

  it('the lock is released after success and after a thrown org', async () => {
    resolvesTo({ [OA]: ['d1'] }, { [OA]: 'Org A' });
    noEarlierRows(1);
    h.createMock.mockResolvedValueOnce(created('dep-a'));
    await call();
    expect(h.redisStore.has(fleetRequestLockKey(P1, REQ))).toBe(false);

    noEarlierRows(1);
    h.createMock.mockRejectedValueOnce(new Error(SECRET));
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await call();
    consoleError.mockRestore();
    expect(h.redisStore.has(fleetRequestLockKey(P1, REQ))).toBe(false);
  });

  it('the lock is released when target resolution refuses', async () => {
    h.selectQueue.push([]);
    h.resolveMock.mockResolvedValue({ ok: false, status: 400, code: 'NO_TARGETS', error: 'none' });

    const result = await call();

    expect(result).toMatchObject({ status: 400, body: { code: 'NO_TARGETS' } });
    expect(h.redisStore.has(fleetRequestLockKey(P1, REQ))).toBe(false);
  });

  it('a failed version-path org gets a software.deployment.create audit with status failed', async () => {
    h.packageMock.mockResolvedValue({ ok: true, catalogId: C1 });
    resolvesTo({ [OA]: ['d1'] }, { [OA]: 'Org A' });
    noEarlierRows(1);
    // The version path returns before its own audit when the deployment failed.
    h.createMock.mockResolvedValueOnce({ status: 200, body: { data: { id: 'dep-a', status: 'failed', message: 'Installer unavailable' } } });

    await call({ catalogId: undefined, softwareVersionId: V1 });

    const createAudits = audit.mock.calls.map(([event]) => event).filter((event) => event.action === 'software.deployment.create');
    expect(createAudits).toEqual([expect.objectContaining({
      orgId: OA,
      resourceId: 'dep-a',
      result: 'failure',
      details: expect.objectContaining({ status: 'failed', requestId: REQ, partnerGroupIds: [G1] }),
    })]);
  });

  it('the shared path\'s own create audits gain requestId and partnerGroupIds', async () => {
    resolvesTo({ [OA]: ['d1'] }, { [OA]: 'Org A' });
    noEarlierRows(1);
    h.createMock.mockImplementationOnce(async (params: { audit: (e: unknown) => void }) => {
      params.audit({ orgId: OA, action: 'software.deployment.create', resourceType: 'software_deployment', resourceId: 'dep-a', details: { deviceCount: 1 } });
      return created('dep-a');
    });

    await call();

    expect(audit).toHaveBeenCalledWith(expect.objectContaining({
      action: 'software.deployment.create',
      details: { deviceCount: 1, requestId: REQ, partnerGroupIds: [G1] },
    }));
  });
});

describe('createFleetDeploymentRequest with policy_window', () => {
  const waiting = { scheduleType: 'policy_window' as const };
  const WINDOWS = { devices: 1, withWindow: 1 };
  const UPDATING = { code: 'SERVERS_UPDATING', error: 'The servers are being updated. Try again in a few minutes.' };
  let warn: ReturnType<typeof vi.spyOn>;
  beforeEach(() => { warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined); });
  afterEach(() => { warn.mockRestore(); });

  it('passes the type on, and answers `windows` only for an organization that was created', async () => {
    resolvesTo({ [OA]: ['d1'], [OB]: ['d2'] }, { [OA]: 'Org A', [OB]: 'Org B' });
    noEarlierRows(2);
    h.createMock
      .mockResolvedValueOnce({ status: 201, body: { data: { id: 'dep-a' }, windows: WINDOWS } })
      .mockResolvedValueOnce({ status: 409, body: UPDATING });

    const result = await call(waiting);

    expect(h.createMock.mock.calls[0]![0].payload).toMatchObject({ scheduleType: 'policy_window', scheduledAt: undefined });
    expect(result).toEqual({
      status: 201,
      body: {
        requestId: REQ, warnings: [],
        organizations: [
          { orgId: OA, orgName: 'Org A', deviceCount: 1, outcome: 'created', deploymentIds: ['dep-a'], windows: WINDOWS },
          { orgId: OB, orgName: 'Org B', deviceCount: 1, outcome: 'not_created', deploymentIds: [], message: UPDATING.error },
        ],
      },
    });
  });

  it.each(['old_process', 'no_process', 'no_worker', 'unreadable', 'too_soon'])('the servers are not ready (%s) → 409 for the whole request, and its lock is free', async (reason) => {
    resolvesTo({ [OA]: ['d1'] }, { [OA]: 'Org A' });
    h.selectQueue.push([]);
    h.ready.mockResolvedValue({ ok: false, reason });

    expect(await call(waiting)).toEqual({ status: 409, body: UPDATING });

    expect(warn.mock.calls.flat().join(' ')).toContain(reason);
    expect(commitThenDeliverWithAuth).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
    expect(h.redisStore.has(fleetRequestLockKey(P1, REQ))).toBe(false);
  });

  it('asks the servers once, after the targets and outside of every database context', async () => {
    resolvesTo({ [OA]: ['d1'], [OB]: ['d2'] }, { [OA]: 'Org A', [OB]: 'Org B' });
    noEarlierRows(2);
    h.createMock.mockResolvedValue(created('dep'));
    let open = 0;
    vi.mocked(withAuthDbAccessContext).mockImplementationOnce(async (_auth, fn) => {
      open += 1;
      try { return await fn(); } finally { open -= 1; }
    });
    h.ready.mockImplementation(async () => {
      expect(open).toBe(0);
      expect(h.resolveMock).toHaveBeenCalledTimes(1);
      expect(commitThenDeliverWithAuth).not.toHaveBeenCalled();
      return { ok: true };
    });

    expect((await call(waiting)).status).toBe(201);
    expect(h.ready.mock.calls).toEqual([['policy_window']]);
  });

  it('the other schedules ask no server', async () => {
    h.ready.mockResolvedValue({ ok: false, reason: 'old_process' });
    resolvesTo({ [OA]: ['d1'] }, { [OA]: 'Org A' });
    noEarlierRows(1);
    h.createMock.mockResolvedValueOnce(created('dep-a'));
    expect((await call()).status).toBe(201);
    expect(h.ready).not.toHaveBeenCalled();
  });

  it('another schedule type has its own text; another package keeps the one it had', async () => {
    const earlier = { id: 'dep-x', orgId: OA, softwareVersionId: null, methodCatalogId: C1, deploymentType: 'install', scheduleType: 'immediate', createdBy: USER };
    h.selectQueue.push([earlier]);
    expect((await call(waiting)).body.error).toBe('This request id was already used with another schedule type. Start a new request.');
    h.selectQueue.push([{ ...earlier, methodCatalogId: C2 }]);
    expect((await call(waiting)).body.error).toBe('This request id was already used for another package, deployment type or user. Start a new request.');
    expect(h.ready).not.toHaveBeenCalled();
  });
});

describe('previewFleetDeploymentRequest', () => {
  const { requestId: _drop, ...previewPayload } = payload;
  const preview = (scheduleType: 'immediate' | 'policy_window') => previewFleetDeploymentRequest({
    auth: { canAccessOrg: () => true } as never, partnerId: P1, payload: { ...previewPayload, scheduleType },
  });

  it('reads the windows once for all organizations, and only for policy_window', async () => {
    resolvesTo({ [OA]: ['d1'], [OB]: ['d2'] }, { [OA]: 'Org A', [OB]: 'Org B' });
    expect((await preview('immediate')).body).toEqual({
      deviceCount: 2, warnings: [], organizations: [{ orgId: OA, orgName: 'Org A', deviceCount: 1 }, { orgId: OB, orgName: 'Org B', deviceCount: 1 }],
    });
    expect(h.countByGroup).not.toHaveBeenCalled();

    h.countByGroup.mockResolvedValue({ byGroup: new Map([[OA, 'of A'], [OB, 'of B']]), all: 'of all' });
    const { body } = await preview('policy_window');
    expect(body).toEqual({
      deviceCount: 2, warnings: [], asOf: expect.any(String), windows: 'of all',
      organizations: [{ orgId: OA, orgName: 'Org A', deviceCount: 1, windows: 'of A' }, { orgId: OB, orgName: 'Org B', deviceCount: 1, windows: 'of B' }],
    });
    expect(h.countByGroup).toHaveBeenCalledTimes(1);
    expect(h.countByGroup.mock.calls[0]).toEqual([new Map([[OA, ['d1']], [OB, ['d2']]]), new Date(body.asOf as string)]);
  });
});
