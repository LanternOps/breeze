import { Hono, type Context, type Next } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  preview: vi.fn(),
  getUserPermissions: vi.fn(),
  update: vi.fn(),
  returning: vi.fn(),
  audit: vi.fn(),
}));

vi.mock('../db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../db')>()),
  db: { update: mocks.update },
}));
vi.mock('./auth/schemas', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./auth/schemas')>()),
  ENABLE_2FA: true,
}));
vi.mock('../middleware/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../middleware/auth')>()),
  authMiddleware: (c: Context, next: Next) => {
    if (!c.get('auth')) throw new HTTPException(401);
    return next();
  },
}));
vi.mock('../services/permissions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/permissions')>()),
  getUserPermissions: mocks.getUserPermissions,
}));
vi.mock('../services/softwarePolicyRollout', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/softwarePolicyRollout')>()),
  previewAdditiveSoftwarePolicies: mocks.preview,
}));
vi.mock('../services/auditEvents', () => ({ writeRouteAudit: mocks.audit }));

import { softwarePolicyRolloutRoutes } from './softwarePolicies.rollout';

const ORG = '11111111-1111-4111-8111-111111111111';
const OTHER_ORG = '22222222-2222-4222-8222-222222222222';
const PATH = '/additive-rollout';
const PREVIEW = {
  enabled: false,
  fingerprint: 'reviewed-rules',
  summary: { devicesEvaluated: 2 },
  devices: [],
  sampleLimit: 25,
  pamHistoryLimitPerDevice: 25,
};

const GRANTS = [
  { resource: 'organizations', action: 'write' },
  { resource: 'devices', action: 'read' },
  { resource: 'devices', action: 'execute' },
  { resource: 'pam', action: 'manage_policy' },
];

function grant(permissions = GRANTS, allowedSiteIds?: string[]) {
  mocks.getUserPermissions.mockResolvedValue({
    permissions, allowedSiteIds, orgId: ORG, roleId: 'r', scope: 'organization',
  });
}

function app(opts: {
  userId?: string;
  authenticated?: boolean;
  mfa?: boolean;
  machinePrincipal?: boolean;
  allowedDeviceIds?: string[];
} = {}) {
  const instance = new Hono();
  instance.onError((err, c) => {
    if (err instanceof HTTPException) return c.json({ error: err.message }, err.status);
    throw err;
  });
  instance.use('*', async (c, next) => {
    if (opts.authenticated !== false) {
      c.set('auth', {
        scope: 'organization',
        orgId: ORG,
        user: { id: opts.userId ?? 'user1' },
        principal: { kind: opts.machinePrincipal ? 'api_key' : 'user_session' },
        token: { mfa: opts.mfa ?? true },
        allowedDeviceIds: opts.allowedDeviceIds,
        canAccessOrg: (id: string) => id === ORG,
      } as never);
    }
    await next();
  });
  instance.route(PATH, softwarePolicyRolloutRoutes);
  return instance;
}

async function makePreview() {
  const res = await app().request(`${PATH}/${ORG}/preview`);
  expect(res.status).toBe(200);
  expect(res.headers.get('Cache-Control')).toBe('no-store');
  const data = await res.json();
  expect(data.previewVersion).toBe(PREVIEW.fingerprint);
  return data.previewToken as string;
}

function enable(previewToken: string, instance = app(), orgId = ORG) {
  return instance.request(`${PATH}/${orgId}/enable`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ previewToken }),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  grant();
  mocks.preview.mockResolvedValue(PREVIEW);
  mocks.update.mockReturnValue({
    set: () => ({ where: () => ({ returning: mocks.returning }) }),
  });
  mocks.returning.mockResolvedValue([{ id: ORG }]);
});

describe('organization opt-in for additive software policy evaluation', () => {
  it('passes the requested affected-device offset and rejects an invalid offset', async () => {
    expect((await app().request(`${PATH}/${ORG}/preview?offset=25`)).status).toBe(200);
    expect(mocks.preview).toHaveBeenLastCalledWith(ORG, 25);
    expect((await app().request(`${PATH}/${ORG}/preview?offset=-1`)).status).toBe(400);
  });

  it('updates and audits only after a same-user impact preview is generated', async () => {
    const previewToken = await makePreview();
    expect((await enable(previewToken)).status).toBe(200);
    expect(mocks.preview).toHaveBeenCalledTimes(2);
    expect(mocks.update).toHaveBeenCalledOnce();
    expect(mocks.audit.mock.calls[0]?.[1]).toMatchObject({
      orgId: ORG,
      action: 'organization.additive_software_policies_enabled',
    });
  });

  it('denies access from other tenants and site/device-ceiling callers before reading data', async () => {
    expect((await app().request(`${PATH}/${OTHER_ORG}/preview`)).status).toBe(403);
    expect((await app({ allowedDeviceIds: [] }).request(`${PATH}/${ORG}/preview`)).status).toBe(403);
    grant(GRANTS, ['site1']);
    expect((await app().request(`${PATH}/${ORG}/preview`)).status).toBe(403);
    expect(mocks.preview).not.toHaveBeenCalled();
  });

  it('denies anonymous sessions, automation and users missing the PAM grant', async () => {
    expect((await app({ authenticated: false }).request(`${PATH}/${ORG}/preview`)).status).toBe(401);
    expect((await app({ machinePrincipal: true }).request(`${PATH}/${ORG}/preview`)).status).toBe(403);
    grant(GRANTS.filter(({ resource }) => resource !== 'pam'));
    expect((await app().request(`${PATH}/${ORG}/preview`)).status).toBe(403);
    expect(mocks.preview).not.toHaveBeenCalled();
  });

  it('rejects altered previews, tokens for another user, and changed impact', async () => {
    const previewToken = await makePreview();
    expect((await enable('invalid')).status).toBe(409);
    expect((await enable(previewToken, app({ userId: 'user2' }))).status).toBe(409);
    expect((await enable(previewToken, app(), OTHER_ORG)).status).toBe(403);
    mocks.preview.mockResolvedValue({ ...PREVIEW, fingerprint: 'changed-rules' });
    const stale = await enable(previewToken);
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ code: 'STALE_ADDITIVE_SOFTWARE_POLICY_PREVIEW' });
    expect(mocks.update).not.toHaveBeenCalled();
  });

  it('validates input and requires remediation execution authority and a satisfied MFA policy', async () => {
    expect((await app().request(`${PATH}/not-a-uuid/preview`)).status).toBe(400);
    expect((await enable('')).status).toBe(400);
    const previewToken = await makePreview();
    expect((await enable(previewToken, app({ mfa: false }))).status).toBe(403);
    grant(GRANTS.filter(({ action }) => action !== 'execute'));
    expect((await enable(previewToken)).status).toBe(403);
    expect(mocks.update).not.toHaveBeenCalled();
  });

  it('returns 404 for a missing organization and treats retried enablement as success', async () => {
    mocks.preview.mockResolvedValueOnce(null);
    expect((await app().request(`${PATH}/${ORG}/preview`)).status).toBe(404);
    const previewToken = await makePreview();
    mocks.preview.mockResolvedValue({ ...PREVIEW, enabled: true });
    expect((await enable(previewToken)).status).toBe(200);
    expect(mocks.update).not.toHaveBeenCalled();
  });
});
