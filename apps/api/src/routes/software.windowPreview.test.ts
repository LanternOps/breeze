import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_FILTER_CONDITIONS } from '@breeze/shared';

const h = vi.hoisted(() => ({
  gates: [] as string[],
  denied: new Set<string>(),
  auth: { scope: 'organization', orgId: 'a0000000-0000-4000-8000-0000000000a0', accessibleOrgIds: ['a0000000-0000-4000-8000-0000000000a0'] } as Record<string, unknown>,
  preview: vi.fn(),
  partnerGroups: vi.fn(),
}));

vi.mock('../middleware/auth', () => {
  const gate = (name: string) => async (c: any, next: any) => {
    h.gates.push(name);
    return h.denied.has(name) ? c.json({ error: `denied: ${name}` }, 403) : next();
  };
  return {
    authMiddleware: async (c: any, next: any) => {
      c.set('auth', h.auth);
      c.set('permissions', { allowedSiteIds: ['site-1'] });
      return next();
    },
    requireScope: (...scopes: string[]) => gate(`scope ${scopes.join(',')}`),
    requirePermission: (resource: string, action: string) => gate(`${resource}:${action}`),
    requireMfa: () => gate('mfa'),
    requireSiteAccess: () => gate('site'),
    withAuthDbAccessContext: (_auth: unknown, fn: () => Promise<unknown>) => fn(),
  };
});
vi.mock('../services/deviceGroupOwnership', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/deviceGroupOwnership')>()), findPartnerOwnedGroupIds: h.partnerGroups,
}));
vi.mock('../services/policyWindowPreview', () => ({ previewPolicyWindows: h.preview }));

import { softwareRoutes } from './software';

const ORG_ID = 'a0000000-0000-4000-8000-0000000000a0';
const OTHER_ORG = 'b0000000-0000-4000-8000-0000000000b0';
const DEVICE_ID = 'a0000000-0000-4000-8000-000000000003';
const PATH = '/software/deployments/window-preview';
const GATES = ['scope organization,partner,system', 'devices:execute', 'mfa'];

const app = new Hono().route('/software', softwareRoutes);
const send = (body: unknown, path = PATH) => app.request(path, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});

beforeEach(() => {
  h.gates = [];
  h.denied.clear();
  h.auth = { scope: 'organization', orgId: ORG_ID, accessibleOrgIds: [ORG_ID] };
  h.partnerGroups.mockReset().mockResolvedValue([]);
  h.preview.mockReset().mockResolvedValue({ status: 200, body: { asOf: 'now', organizations: [] } });
});

describe('POST /software/deployments/window-preview', () => {
  it('hands the target fields, the organization and the caller to the preview and sends its answer', async () => {
    const res = await send({ targetType: 'devices', targetIds: [DEVICE_ID], name: 'not a target field' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ asOf: 'now', organizations: [] });
    expect(h.preview).toHaveBeenCalledWith({
      auth: h.auth, permissions: { allowedSiteIds: ['site-1'] }, orgId: ORG_ID,
      target: { targetType: 'devices', targetIds: [DEVICE_ID] }, now: expect.any(Date),
    });
  });

  it('asks for what the create asks for', async () => {
    await send({ targetType: 'all' });
    expect(h.gates).toEqual(GATES);
    h.gates = [];
    await send({}, '/software/deployments');
    expect(h.gates).toEqual(GATES);
  });

  it.each(GATES)('is refused without %s', async (gate) => {
    h.denied.add(gate);
    expect((await send({ targetType: 'all' })).status).toBe(403);
    expect(h.preview).not.toHaveBeenCalled();
  });

  it.each([
    [{}],
    [{ targetType: 'organizations' }],
    [{ targetType: 'devices', targetIds: ['not-an-id'] }],
    [{ targetType: 'filter', targetFilter: { operator: 'AND', conditions: Array.from({ length: MAX_FILTER_CONDITIONS + 1 }, () => ({ field: 'hostname', operator: 'equals', value: 'x' })) } }],
  ])('refuses a wrong target field: %#', async (body) => {
    expect((await send(body)).status).toBe(400);
    expect(h.preview).not.toHaveBeenCalled();
  });

  it('resolves the organization as the create does', async () => {
    expect((await send({ targetType: 'all' }, `${PATH}?orgId=${OTHER_ORG}`)).status).toBe(403);
    h.auth = { scope: 'partner', orgId: null, accessibleOrgIds: [ORG_ID, OTHER_ORG] };
    expect((await send({ targetType: 'all' })).status).toBe(400);
    expect(h.preview).not.toHaveBeenCalled();
    expect((await send({ targetType: 'all' }, `${PATH}?orgId=${OTHER_ORG}`)).status).toBe(200);
    expect(h.preview).toHaveBeenCalledWith(expect.objectContaining({ orgId: OTHER_ORG }));
  });

  it('refuses a partner-wide group before it asks for the organization, as the create does', async () => {
    h.auth = { scope: 'partner', orgId: null, accessibleOrgIds: [ORG_ID, OTHER_ORG] };
    h.partnerGroups.mockResolvedValue([DEVICE_ID]);
    const target = { targetType: 'groups', targetIds: [DEVICE_ID] };
    const res = await send(target);
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body).toMatchObject({ code: 'PARTNER_GROUP_TARGET_UNSUPPORTED', groupIds: [DEVICE_ID] });
    const created = await send({
      ...target, name: 'x', softwareVersionId: DEVICE_ID, deploymentType: 'install', scheduleType: 'immediate',
    }, '/software/deployments');
    expect([created.status, await created.json()]).toEqual([400, body]);
    expect(h.preview).not.toHaveBeenCalled();
  });

  it('sends a refusal of the preview with its status', async () => {
    h.preview.mockResolvedValue({ status: 403, body: { error: 'Access to one or more device sites denied' } });
    const res = await send({ targetType: 'devices', targetIds: [DEVICE_ID] });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Access to one or more device sites denied' });
  });
});
