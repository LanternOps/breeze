import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// #12848: POST /devices/:id/cancel-restart. The MFA gate is the real one.
const { dispatch, deliver, mfa } = vi.hoisted(() => ({ dispatch: vi.fn(), deliver: vi.fn(async () => ({ ok: true })), mfa: { value: true } }));

vi.mock('../../db', () => ({ db: {}, runAfterDbContextCommit: vi.fn() }));
vi.mock('../../routes/auth/schemas', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../routes/auth/schemas')>()), ENABLE_2FA: true,
}));
vi.mock('../../middleware/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../middleware/auth')>()),
  authMiddleware: vi.fn((c: any, next: any) => {
    c.set('auth', { user: { id: 'user-1' }, token: { mfa: mfa.value }, scope: 'organization', orgId: 'org-1' });
    return next();
  }),
  requireScope: vi.fn(() => async (_c: any, next: any) => next()),
  requirePermission: vi.fn((resource: string, action: string) => async (c: any, next: any) => {
    if (`${resource}.${action}` !== 'devices.execute') return c.json({ error: 'wrong permission' }, 500);
    c.set('permissions', { permissions: [{ resource, action }], ...(c.req.header('x-site') ? { allowedSiteIds: ['other'] } : {}) });
    return next();
  }),
}));
vi.mock('./helpers', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./helpers')>()), getDeviceWithOrgCheck: vi.fn(),
}));
vi.mock('../../services/auditEvents', () => ({ writeRouteAudit: vi.fn() }));
vi.mock('../../services/dispatchDeviceCommand', () => ({ dispatchDeviceCommand: dispatch }));

import { runAfterDbContextCommit } from '../../db';
import { writeRouteAudit } from '../../services/auditEvents';
import { cancelRestartRoutes } from './cancelRestart';
import { getDeviceWithOrgCheck } from './helpers';

const ID = '33333333-3333-4333-8333-333333333333';
const app = new Hono().route('/devices', cancelRestartRoutes);
const post = (headers: Record<string, string> = {}) => app.request(`/devices/${ID}/cancel-restart`, { method: 'POST', headers });

beforeEach(() => {
  vi.clearAllMocks();
  mfa.value = true;
  vi.mocked(getDeviceWithOrgCheck).mockResolvedValue({
    id: ID, orgId: 'org-1', siteId: 'site-1', hostname: 'PC-1', status: 'online', rebootScheduledAt: new Date('2026-12-29T10:00:00Z'), rebootSource: 'patch_job',
  } as never);
  dispatch.mockResolvedValue({
    ok: true, command: { id: 'cmd-1', deviceId: ID, type: 'cancel_reboot', status: 'pending', createdAt: new Date() }, delivery: 'queued_live', deliverBy: null, deliver,
  });
});

describe('POST /devices/:id/cancel-restart (#12848)', () => {
  it('sends the cancel to an online device after the commit, and records which restart', async () => {
    const res = await post();
    expect(res.status).toBe(201);
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ deviceId: ID, type: 'cancel_reboot', userId: 'user-1', deferDelivery: true, offlinePolicy: { kind: 'reject' } }));
    expect(writeRouteAudit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      orgId: 'org-1', action: 'agent.command.cancel_reboot', resourceId: ID,
      details: { commandId: 'cmd-1', type: 'cancel_reboot', rebootScheduledAt: '2026-12-29T10:00:00.000Z', rebootSource: 'patch_job' },
    }));
    expect(deliver).not.toHaveBeenCalled();
    await vi.mocked(runAfterDbContextCommit).mock.calls[0]![1]();
    expect(deliver).toHaveBeenCalledOnce();
  });

  it.each([
    ['device_offline', 409, 'DEVICE_OFFLINE'],
    ['device_decommissioned', 400, undefined],
    ['tenant_inactive', 409, 'TENANT_INACTIVE'],
    ['insert_failed', 500, undefined],
  ])('answers a refusal (%s) without an audit entry', async (code, status, bodyCode) => {
    dispatch.mockResolvedValue({ ok: false, code, error: 'no' });
    const res = await post();
    expect(res.status).toBe(status);
    expect((await res.json()).code).toBe(bodyCode);
    expect(writeRouteAudit).not.toHaveBeenCalled();
  });

  it('refuses an unknown device, another site and a session without MFA before anything is sent', async () => {
    expect((await post({ 'x-site': '1' })).status).toBe(403);
    vi.mocked(getDeviceWithOrgCheck).mockResolvedValueOnce(null as never);
    expect((await post()).status).toBe(404);
    mfa.value = false;
    expect((await post()).status).toBe(403);
    expect(dispatch).not.toHaveBeenCalled();
  });
});
