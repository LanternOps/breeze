import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

/**
 * Policy automations that act on devices (run_script, execute_command,
 * deploy_software) need devices:execute + MFA on the feature-link doors, like
 * the sibling device-acting links. Compared with the stored link: only a write
 * that makes devices do something new is gated; removing, disabling and
 * renaming are not.
 */
const {
  getConfigPolicyMock,
  addFeatureLinkMock,
  updateFeatureLinkMock,
  removeFeatureLinkMock,
  canManagePartnerWideMock,
  state,
} = vi.hoisted(() => ({
  getConfigPolicyMock: vi.fn(),
  addFeatureLinkMock: vi.fn(),
  updateFeatureLinkMock: vi.fn(),
  removeFeatureLinkMock: vi.fn(),
  canManagePartnerWideMock: vi.fn(() => true),
  state: {
    permissions: [] as Array<{ resource: string; action: string }>,
    permissionsResolved: true,
    mfa: true,
  },
}));

vi.mock('../../services/configurationPolicy', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../services/configurationPolicy')>();
  return {
    ...original,
    getConfigPolicy: getConfigPolicyMock,
    addFeatureLink: addFeatureLinkMock,
    updateFeatureLink: updateFeatureLinkMock,
    removeFeatureLink: removeFeatureLinkMock,
    listFeatureLinks: vi.fn(),
    validateFeaturePolicyExists: vi.fn(async () => ({ valid: true })),
    canManagePartnerWidePolicies: canManagePartnerWideMock,
  };
});

vi.mock('../../services/auditEvents', () => ({
  writeRouteAudit: vi.fn(),
  requestLikeFromSnapshot: vi.fn(() => ({ req: { header: () => undefined } })),
}));

vi.mock('../../middleware/auth', () => ({
  authMiddleware: vi.fn((_c: any, next: any) => next()),
  requireScope: vi.fn(() => (_c: any, next: any) => next()),
  requirePermission: vi.fn(() => (_c: any, next: any) => next()),
  requireMfa: vi.fn(() => (_c: any, next: any) => next()),
  hasSatisfiedMfa: vi.fn((auth: any) => auth.token?.mfa === true),
}));

import { featureLinkRoutes } from './featureLinks';

const ORG_ID = '11111111-1111-1111-1111-111111111111';
const POLICY_ID = '22222222-2222-2222-2222-222222222222';
const LINK_ID = '44444444-4444-4444-4444-444444444444';
const PARTNER_ID = '99999999-9999-9999-9999-999999999999';
const SCRIPT_ID = '66666666-6666-6666-6666-666666666666';
const CATALOG_ID = '77777777-7777-7777-7777-777777777777';
const CHANNEL_ID = '88888888-8888-8888-8888-888888888888';

function buildApp() {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('auth', {
      scope: 'organization',
      orgId: ORG_ID,
      partnerId: null,
      user: { id: 'user-1', email: 'test@example.com', name: 'Test User' },
      token: { scope: 'organization', mfa: state.mfa },
      accessibleOrgIds: [ORG_ID],
      canAccessOrg: (orgId: string) => orgId === ORG_ID,
      orgCondition: () => undefined,
    } as any);
    if (state.permissionsResolved) {
      c.set('permissions', { permissions: state.permissions, partnerId: null, orgId: ORG_ID, roleId: 'role-1', scope: 'organization' } as any);
    }
    await next();
  });
  app.route('/', featureLinkRoutes);
  return app;
}

const notify = { type: 'send_notification', notificationChannelId: CHANNEL_ID, title: 'Heads up' };
const alertAction = { type: 'create_alert', alertSeverity: 'high', alertMessage: 'Disk is low' };
const command = (cmd = 'whoami') => ({ type: 'execute_command', command: cmd, shell: 'powershell' });
const script = { type: 'run_script', scriptId: SCRIPT_ID };
const deploy = { type: 'deploy_software', catalogId: CATALOG_ID };

const item = (actions: unknown[], over: Record<string, unknown> = {}) => ({
  name: 'Nightly',
  enabled: true,
  triggerType: 'schedule',
  cronExpression: '0 2 * * *',
  timezone: 'UTC',
  actions,
  onFailure: 'stop',
  ...over,
});
const settings = (...items: unknown[]) => ({ items });

const ORG_POLICY = { id: POLICY_ID, orgId: ORG_ID, partnerId: null, name: 'Policy', parentPolicyId: null, featureLinks: [] as any[] };
const PARTNER_POLICY = { ...ORG_POLICY, orgId: null, partnerId: PARTNER_ID };
const storedLink = (inlineSettings: unknown) => ({ id: LINK_ID, featureType: 'automation', featurePolicyId: null, inlineSettings });
const withStored = (inlineSettings: unknown, policy = ORG_POLICY) => ({ ...policy, featureLinks: [storedLink(inlineSettings)] });

function send(app: Hono, method: 'POST' | 'PATCH', body: Record<string, unknown>) {
  const path = method === 'POST' ? `/${POLICY_ID}/features` : `/${POLICY_ID}/features/${LINK_ID}`;
  return app.request(path, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
}

const WRITE_ONLY = [{ resource: 'devices', action: 'write' }];
const WRITE_AND_EXECUTE = [...WRITE_ONLY, { resource: 'devices', action: 'execute' }];

describe('automation feature links: device-acting actions need devices:execute + MFA', () => {
  let app: Hono;

  beforeEach(() => {
    vi.clearAllMocks();
    state.permissions = WRITE_ONLY;
    state.permissionsResolved = true;
    state.mfa = true;
    canManagePartnerWideMock.mockReturnValue(true);
    app = buildApp();
    getConfigPolicyMock.mockResolvedValue(ORG_POLICY);
    addFeatureLinkMock.mockResolvedValue(storedLink(settings()));
    updateFeatureLinkMock.mockResolvedValue(storedLink(settings()));
  });

  describe('POST /:id/features', () => {
    it.each([
      ['execute_command', command()],
      ['run_script', script],
      ['deploy_software', deploy],
    ])('refuses %s without devices:execute, before anything is written', async (_name, action) => {
      const res = await send(app, 'POST', { featureType: 'automation', inlineSettings: settings(item([action])) });
      expect(res.status).toBe(403);
      const body = await res.json();
      expect(body.code).toBe('AUTOMATION_EXECUTE_REQUIRED');
      expect(body.error).toMatch(/devices:execute/);
      expect(addFeatureLinkMock).not.toHaveBeenCalled();
    });

    it('refuses with MFA_REQUIRED when the caller holds devices:execute but the session is not MFA-assured', async () => {
      state.permissions = WRITE_AND_EXECUTE;
      state.mfa = false;
      const res = await send(app, 'POST', { featureType: 'automation', inlineSettings: settings(item([command()])) });
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: 'MFA required', code: 'MFA_REQUIRED' });
      expect(addFeatureLinkMock).not.toHaveBeenCalled();
    });

    it('saves a device-acting automation for a caller with devices:execute and MFA', async () => {
      state.permissions = WRITE_AND_EXECUTE;
      const inlineSettings = settings(item([command(), notify]));
      const res = await send(app, 'POST', { featureType: 'automation', inlineSettings });
      expect(res.status).toBe(201);
      // The last argument carries the writer's code authority for the shared write path's own check.
      expect(addFeatureLinkMock).toHaveBeenCalledWith(POLICY_ID, 'automation', undefined, inlineSettings, { userId: 'user-1' }, undefined, expect.anything());
    });

    it('saves a notification and alert automation with devices:write only', async () => {
      const res = await send(app, 'POST', { featureType: 'automation', inlineSettings: settings(item([notify, alertAction])) });
      expect(res.status).toBe(201);
      expect(addFeatureLinkMock).toHaveBeenCalledOnce();
    });

    it('saves a disabled device-acting automation with devices:write only', async () => {
      const res = await send(app, 'POST', { featureType: 'automation', inlineSettings: settings(item([command()], { enabled: false })) });
      expect(res.status).toBe(201);
    });

    it('refuses when permissions could not be read (fails closed)', async () => {
      state.permissionsResolved = false;
      const res = await send(app, 'POST', { featureType: 'automation', inlineSettings: settings(item([command()])) });
      expect(res.status).toBe(403);
      expect((await res.json()).code).toBe('AUTOMATION_EXECUTE_REQUIRED');
      expect(addFeatureLinkMock).not.toHaveBeenCalled();
    });

    it('refuses an invalid device-acting action from an unauthorized caller with the permission refusal, not the validation detail', async () => {
      const res = await send(app, 'POST', { featureType: 'automation', inlineSettings: settings(item([{ type: 'run_script' }])) });
      expect(res.status).toBe(403);
      expect((await res.json()).code).toBe('AUTOMATION_EXECUTE_REQUIRED');
    });

    it('partner-wide policy: keeps the partner-wide gate and adds the execute gate on top', async () => {
      getConfigPolicyMock.mockResolvedValue(PARTNER_POLICY);
      canManagePartnerWideMock.mockReturnValue(false);
      let res = await send(app, 'POST', { featureType: 'automation', inlineSettings: settings(item([command()])) });
      expect(res.status).toBe(403);
      expect((await res.json()).code).not.toBe('AUTOMATION_EXECUTE_REQUIRED');

      canManagePartnerWideMock.mockReturnValue(true);
      res = await send(app, 'POST', { featureType: 'automation', inlineSettings: settings(item([command()])) });
      expect(res.status).toBe(403);
      expect((await res.json()).code).toBe('AUTOMATION_EXECUTE_REQUIRED');

      state.permissions = WRITE_AND_EXECUTE;
      res = await send(app, 'POST', { featureType: 'automation', inlineSettings: settings(item([command()])) });
      expect(res.status).toBe(201);
      expect(addFeatureLinkMock).toHaveBeenCalledOnce();
    });
  });

  describe('PATCH /:id/features/:linkId', () => {
    const STORED = settings(item([command()], { name: 'Restart spooler' }), item([notify], { name: 'Ping' }));

    beforeEach(() => {
      getConfigPolicyMock.mockResolvedValue(withStored(STORED));
    });

    it('refuses changing a device-acting action without devices:execute', async () => {
      const res = await send(app, 'PATCH', {
        inlineSettings: settings(item([command('Remove-Item C:\\temp -Recurse')], { name: 'Restart spooler' }), item([notify], { name: 'Ping' })),
      });
      expect(res.status).toBe(403);
      expect((await res.json()).code).toBe('AUTOMATION_EXECUTE_REQUIRED');
      expect(updateFeatureLinkMock).not.toHaveBeenCalled();
    });

    it('refuses adding a device-acting action to an automation without devices:execute', async () => {
      const res = await send(app, 'PATCH', {
        inlineSettings: settings(item([command()], { name: 'Restart spooler' }), item([notify, script], { name: 'Ping' })),
      });
      expect(res.status).toBe(403);
      expect(updateFeatureLinkMock).not.toHaveBeenCalled();
    });

    it('refuses changing the schedule of a device-acting automation without devices:execute', async () => {
      const res = await send(app, 'PATCH', {
        inlineSettings: settings(item([command()], { name: 'Restart spooler', cronExpression: '*/5 * * * *' }), item([notify], { name: 'Ping' })),
      });
      expect(res.status).toBe(403);
    });

    it('refuses enabling a stored, disabled device-acting automation without devices:execute', async () => {
      getConfigPolicyMock.mockResolvedValue(withStored(settings(item([command()], { enabled: false }))));
      const res = await send(app, 'PATCH', { inlineSettings: settings(item([command()])) });
      expect(res.status).toBe(403);
    });

    it('saves removing a device-acting action without devices:execute', async () => {
      const res = await send(app, 'PATCH', { inlineSettings: settings(item([notify], { name: 'Ping' })) });
      expect(res.status).toBe(200);
      expect(updateFeatureLinkMock).toHaveBeenCalledOnce();
    });

    it('saves disabling a device-acting automation without devices:execute', async () => {
      const res = await send(app, 'PATCH', {
        inlineSettings: settings(item([command()], { name: 'Restart spooler', enabled: false }), item([notify], { name: 'Ping' })),
      });
      expect(res.status).toBe(200);
    });

    it('saves renaming a device-acting automation and editing a notification-only one without devices:execute', async () => {
      const res = await send(app, 'PATCH', {
        inlineSettings: settings(
          item([notify, alertAction], { name: 'Ping louder' }),
          item([command()], { name: 'Restart the spooler' }),
        ),
      });
      expect(res.status).toBe(200);
    });

    it('saves a device-acting change for a caller with devices:execute and MFA', async () => {
      state.permissions = WRITE_AND_EXECUTE;
      const res = await send(app, 'PATCH', { inlineSettings: settings(item([command('hostname')])) });
      expect(res.status).toBe(200);
    });

    it('refuses with MFA_REQUIRED for a caller with devices:execute but no MFA-assured session', async () => {
      state.permissions = WRITE_AND_EXECUTE;
      state.mfa = false;
      const res = await send(app, 'PATCH', { inlineSettings: settings(item([command('hostname')])) });
      expect(res.status).toBe(403);
      expect((await res.json()).code).toBe('MFA_REQUIRED');
    });

    it('refuses a device-acting change when permissions could not be read (fails closed)', async () => {
      state.permissionsResolved = false;
      const res = await send(app, 'PATCH', { inlineSettings: settings(item([command('hostname')])) });
      expect(res.status).toBe(403);
      expect(updateFeatureLinkMock).not.toHaveBeenCalled();
    });

    it('a stored link with no settings vouches for nothing', async () => {
      getConfigPolicyMock.mockResolvedValue(withStored(null));
      const res = await send(app, 'PATCH', { inlineSettings: settings(item([command()])) });
      expect(res.status).toBe(403);
      expect(updateFeatureLinkMock).not.toHaveBeenCalled();
    });

    it('refuses an invalid device-acting action from an unauthorized caller with the permission refusal, not the validation detail', async () => {
      const res = await send(app, 'PATCH', { inlineSettings: settings(item([{ type: 'run_script' }])) });
      expect(res.status).toBe(403);
      expect((await res.json()).code).toBe('AUTOMATION_EXECUTE_REQUIRED');
      expect(updateFeatureLinkMock).not.toHaveBeenCalled();
    });

    it('does not gate a featurePolicyId-only edit', async () => {
      const res = await send(app, 'PATCH', { featurePolicyId: null });
      expect(res.status).toBe(200);
    });
  });
});

// Strix finding (round 2) on #13626: deleting a policy's own automation link
// reverts it to the parent's, so the delete is a door to the parent's
// device-acting automation for every device this policy reaches.
describe('DELETE /:id/features/:linkId — reverting to a device-acting parent automation', () => {
  let app: Hono;
  const PARENT_ID = '55555555-5555-5555-5555-555555555555';
  const child = (own: unknown, parentLinks: unknown[] | null) => ({
    ...ORG_POLICY,
    parentPolicyId: PARENT_ID,
    parentPolicy: parentLinks === null ? null : { id: PARENT_ID, featureLinks: parentLinks },
    featureLinks: [storedLink(own)],
  });
  const parentLink = (inlineSettings: unknown) => ({ id: 'parent-link', featureType: 'automation', featurePolicyId: null, inlineSettings });
  const remove = () => app.request(`/${POLICY_ID}/features/${LINK_ID}`, { method: 'DELETE' });

  beforeEach(() => {
    vi.clearAllMocks();
    state.permissions = WRITE_ONLY;
    state.permissionsResolved = true;
    state.mfa = true;
    canManagePartnerWideMock.mockReturnValue(true);
    app = buildApp();
    removeFeatureLinkMock.mockResolvedValue({ featureType: 'automation' });
  });

  it('refuses reverting a notify-only override to a parent that runs a command, before anything is removed', async () => {
    getConfigPolicyMock.mockResolvedValue(child(settings(item([notify])), [parentLink(settings(item([command()])))]));
    const res = await remove();
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'AUTOMATION_EXECUTE_REQUIRED' });
    expect(removeFeatureLinkMock).not.toHaveBeenCalled();
  });

  it('an unreadable parent fails closed', async () => {
    getConfigPolicyMock.mockResolvedValue(child(settings(item([notify])), null));
    expect((await remove()).status).toBe(403);
    expect(removeFeatureLinkMock).not.toHaveBeenCalled();
  });

  it('with execute but no MFA the gate itself refuses; with execute and MFA the revert goes through', async () => {
    getConfigPolicyMock.mockResolvedValue(child(settings(item([notify])), [parentLink(settings(item([command()])))]));
    state.permissions = WRITE_AND_EXECUTE;
    state.mfa = false;
    const refused = await remove();
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ code: 'MFA_REQUIRED' });
    expect(removeFeatureLinkMock).not.toHaveBeenCalled();
    state.mfa = true;
    expect((await remove()).status).toBe(200);
  });

  it('reverting to a disabled or notify-only parent automation, to the same automation, or with no parent is not gated', async () => {
    for (const policy of [
      child(settings(item([notify])), [parentLink(settings(item([command()], { enabled: false })))]),
      child(settings(), [parentLink(settings(item([notify])))]),
      child(settings(item([command()])), [parentLink(settings(item([command()])))]),
      child(settings(item([notify])), []),
      withStored(settings(item([command()]))),
    ]) {
      getConfigPolicyMock.mockResolvedValue(policy);
      expect((await remove()).status).toBe(200);
    }
    expect(removeFeatureLinkMock).toHaveBeenCalledTimes(5);
  });
});
