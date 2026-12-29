/**
 * #13183 — a fleet request's id reaches every deployment row the shared create
 * path writes for one organization: both rows of a platform split, and the
 * version path. Without a request id nothing is stamped.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { selectQueue, createSoftwareDeploymentMock, resolveDeploymentTargetsMock } = vi.hoisted(() => ({
  selectQueue: [] as unknown[][],
  createSoftwareDeploymentMock: vi.fn(),
  resolveDeploymentTargetsMock: vi.fn(),
}));

function chain(rows: unknown[]): any {
  const p: any = Promise.resolve(rows);
  for (const m of ['from', 'where', 'limit', 'innerJoin', 'leftJoin', 'orderBy']) p[m] = () => p;
  return p;
}

vi.mock('../db', () => ({
  db: { select: vi.fn(() => chain(selectQueue.shift() ?? [])) },
}));

vi.mock('../middleware/auth', () => ({
  withAuthDbAccessContext: vi.fn(async (_auth: unknown, fn: () => Promise<unknown>) => fn()),
}));

vi.mock('./softwareDeployment', () => ({
  createSoftwareDeployment: createSoftwareDeploymentMock,
}));

vi.mock('./deploymentTargetResolver', () => ({
  resolveDeploymentTargets: resolveDeploymentTargetsMock,
}));

import { createSoftwareDeploymentFromRequest, type CreateDeploymentPayload } from './softwareDeploymentOps';

const ORG = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const CATALOG = '11111111-1111-4111-8111-111111111111';
const VERSION = '22222222-2222-4222-8222-222222222222';
const REQUEST = '33333333-3333-4333-8333-333333333333';
const WIN = 'dddddddd-dddd-4ddd-8ddd-000000000001';
const MAC = 'dddddddd-dddd-4ddd-8ddd-000000000002';

const managerPayload: CreateDeploymentPayload = {
  name: 'App',
  catalogId: CATALOG,
  deploymentType: 'install',
  targetType: 'devices',
  targetIds: [WIN, MAC],
  scheduleType: 'immediate',
};

function primeManagerSplit() {
  selectQueue.push(
    [{ id: CATALOG, orgId: null, name: 'App', integrationProvider: null }],
    [
      { id: 'im-win', catalogId: CATALOG, platform: 'windows', kind: 'winget', packageId: 'Vendor.App', enabled: true },
      { id: 'im-mac', catalogId: CATALOG, platform: 'macos', kind: 'homebrew_cask', packageId: 'app', enabled: true },
    ],
    [{ id: WIN, osType: 'windows' }, { id: MAC, osType: 'macos' }],
  );
  resolveDeploymentTargetsMock.mockResolvedValue([WIN, MAC]);
}

function run(payload: CreateDeploymentPayload, requestId?: string) {
  return createSoftwareDeploymentFromRequest({
    auth: {} as never,
    permissions: undefined,
    orgId: ORG,
    payload,
    createdBy: 'user-1',
    deliveries: [],
    audit: vi.fn(),
    ...(requestId === undefined ? {} : { requestId }),
  });
}

beforeEach(() => {
  selectQueue.length = 0;
  createSoftwareDeploymentMock.mockReset().mockImplementation(async (input: { installMethodId?: string }) => ({
    deploymentId: `dep-${input.installMethodId ?? 'version'}`,
    deployment: { id: `dep-${input.installMethodId ?? 'version'}` },
    status: 'pending',
  }));
  resolveDeploymentTargetsMock.mockReset();
});

describe('createSoftwareDeploymentFromRequest: request id', () => {
  it('passes requestId to every createSoftwareDeployment call of a platform split', async () => {
    primeManagerSplit();

    const result = await run(managerPayload, REQUEST);

    expect(result.status).toBe(201);
    expect(createSoftwareDeploymentMock).toHaveBeenCalledTimes(2);
    for (const [input] of createSoftwareDeploymentMock.mock.calls) {
      expect(input).toMatchObject({ requestId: REQUEST });
    }
  });

  it('passes requestId on the version path', async () => {
    selectQueue.push(
      [{ id: VERSION, catalogId: CATALOG }],
      [{ id: CATALOG, orgId: null, name: 'App', integrationProvider: null }],
    );
    resolveDeploymentTargetsMock.mockResolvedValue([WIN]);
    const { catalogId: _drop, ...rest } = managerPayload;

    const result = await run({ ...rest, softwareVersionId: VERSION, targetIds: [WIN] }, REQUEST);

    expect(result.status).toBe(201);
    expect(createSoftwareDeploymentMock).toHaveBeenCalledTimes(1);
    expect(createSoftwareDeploymentMock.mock.calls[0]![0]).toMatchObject({ requestId: REQUEST });
  });

  it('omits requestId when the caller passes none', async () => {
    primeManagerSplit();

    await run(managerPayload);

    expect(createSoftwareDeploymentMock).toHaveBeenCalledTimes(2);
    for (const [input] of createSoftwareDeploymentMock.mock.calls) {
      expect(input.requestId ?? null).toBeNull();
    }
  });
});
