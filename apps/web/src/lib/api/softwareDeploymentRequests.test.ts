import { beforeEach, describe, expect, it, vi } from 'vitest';

const auth = vi.hoisted(() => ({ fetchWithAuth: vi.fn() }));
vi.mock('../../stores/auth', () => auth);

import {
  FleetRequestError,
  createFleetRequest,
  getFleetRequest,
  listFleetRequests,
  previewFleetRequest,
  type FleetRequestBody,
} from './softwareDeploymentRequests';

const res = (ok: boolean, body: unknown, status = ok ? 200 : 400) => ({ ok, status, json: async () => body }) as unknown as Response;

const body: FleetRequestBody = {
  name: 'Zoom latest',
  catalogId: 'cat-1',
  versionMode: 'latest',
  deploymentType: 'install',
  partnerGroupIds: ['g1', 'g2'],
  scheduleType: 'immediate',
};

describe('createFleetRequest', () => {
  beforeEach(() => vi.clearAllMocks());

  it('sends requestId and partnerGroupIds to /software/deployment-requests with skipOrgIdInjection', async () => {
    auth.fetchWithAuth.mockResolvedValue(res(true, {}, 201));
    await createFleetRequest('11111111-1111-4111-8111-111111111111', body);
    const [url, init] = auth.fetchWithAuth.mock.calls[0];
    expect(url).toBe('/software/deployment-requests');
    expect(init.method).toBe('POST');
    expect(init.skipOrgIdInjection).toBe(true);
    expect(JSON.parse(init.body)).toEqual({ requestId: '11111111-1111-4111-8111-111111111111', ...body });
  });
});

describe('previewFleetRequest', () => {
  beforeEach(() => vi.clearAllMocks());

  it('has no requestId and parses the C1 shape', async () => {
    auth.fetchWithAuth.mockResolvedValue(
      res(true, { deviceCount: 3, warnings: ['w'], organizations: [{ orgId: 'o1', orgName: 'Acme', deviceCount: 3 }] }),
    );
    const out = await previewFleetRequest(body);
    const [url, init] = auth.fetchWithAuth.mock.calls[0];
    expect(url).toBe('/software/deployment-requests/preview');
    expect(init.skipOrgIdInjection).toBe(true);
    expect(JSON.parse(init.body)).not.toHaveProperty('requestId');
    expect(out.deviceCount).toBe(3);
    expect(out.organizations[0].orgName).toBe('Acme');
  });

  it('throws a FleetRequestError carrying the code, message and warnings', async () => {
    auth.fetchWithAuth.mockResolvedValue(
      res(false, { code: 'FLEET_DEPLOYMENT_TOO_MANY_DEVICES', error: 'resolve to 900 devices', warnings: ['x'] }, 400),
    );
    await expect(previewFleetRequest(body)).rejects.toMatchObject({
      name: 'FleetRequestError',
      status: 400,
      code: 'FLEET_DEPLOYMENT_TOO_MANY_DEVICES',
      message: 'resolve to 900 devices',
      warnings: ['x'],
    });
    expect(new FleetRequestError('m', 500)).toBeInstanceOf(Error);
  });
});

describe('list and detail', () => {
  beforeEach(() => vi.clearAllMocks());

  it('list parses rows and pagination', async () => {
    auth.fetchWithAuth.mockResolvedValue(
      res(true, {
        data: [{ requestId: 'r1', name: 'n', createdAt: '2026-01-01T00:00:00Z', createdBy: null, organizationCount: 2, deviceCount: 5, status: 'pending' }],
        pagination: { page: 1, limit: 20, total: 1 },
      }),
    );
    const out = await listFleetRequests(1, 20);
    expect(auth.fetchWithAuth.mock.calls[0][0]).toBe('/software/deployment-requests?page=1&limit=20');
    expect(auth.fetchWithAuth.mock.calls[0][1].skipOrgIdInjection).toBe(true);
    expect(out.data[0].organizationCount).toBe(2);
    expect(out.pagination.total).toBe(1);
  });

  it('list sends the filters it is given', async () => {
    auth.fetchWithAuth.mockResolvedValue(res(true, { data: [], pagination: { page: 2, limit: 20, total: 0 } }));
    await listFleetRequests(2, 20, { status: 'failed', createdFrom: '2026-07-20T07:00:00.000Z' });
    expect(auth.fetchWithAuth.mock.calls[0][0]).toBe(
      '/software/deployment-requests?page=2&limit=20&status=failed&createdFrom=2026-07-20T07%3A00%3A00.000Z',
    );
  });

  it('list throws on a 200 with no list', async () => {
    auth.fetchWithAuth.mockResolvedValue(res(true, {}));
    await expect(listFleetRequests(1, 20)).rejects.toThrow(/malformed/);
  });

  it('detail parses organizations, encodes the id and answers null on 404', async () => {
    auth.fetchWithAuth.mockResolvedValueOnce(
      res(true, { requestId: 'r1', name: 'n', organizations: [{ orgId: 'o1', orgName: 'Acme', deployments: [] }] }),
    );
    const out = await getFleetRequest('r1');
    expect(auth.fetchWithAuth.mock.calls[0][0]).toBe('/software/deployment-requests/r1');
    expect(out?.organizations[0].orgName).toBe('Acme');
    auth.fetchWithAuth.mockResolvedValueOnce(res(false, {}, 404));
    expect(await getFleetRequest('r1')).toBeNull();
  });
});
