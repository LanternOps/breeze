import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

/**
 * A `pam` feature link decides whether the devices a policy reaches capture
 * elevation requests for privileged access management. Adding, changing or
 * removing one needs pam.manage_policy and MFA, the same as the PAM policy
 * routes, on top of the devices.write every feature-link write needs. Writes of
 * other feature types are unchanged.
 */
const {
  getConfigPolicyMock,
  addFeatureLinkMock,
  updateFeatureLinkMock,
  removeFeatureLinkMock,
  state,
} = vi.hoisted(() => ({
  getConfigPolicyMock: vi.fn(),
  addFeatureLinkMock: vi.fn(),
  updateFeatureLinkMock: vi.fn(),
  removeFeatureLinkMock: vi.fn(),
  state: {
    permissions: [] as Array<{ resource: string; action: string }>,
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
  // Pass-through: the no-MFA cases prove the PAM gate's own MFA check.
  requireMfa: vi.fn(() => (_c: any, next: any) => next()),
  hasSatisfiedMfa: vi.fn((auth: any) => auth.token?.mfa === true),
}));

vi.mock('../../services/configPolicyExecutableRules', () => ({
  softwarePolicyExecutableRulesInForce: vi.fn(async () => false),
}));
vi.mock('../../services/configPolicyAutomaticUninstall', () => ({
  softwarePolicyUninstallsInForce: vi.fn(async () => false),
  parentPolicyBringsAutomaticUninstall: vi.fn(async () => false),
  defaultListLinkBringsAutomaticUninstall: vi.fn(async () => false),
}));

import { featureLinkRoutes } from './featureLinks';
import { writeRouteAudit } from '../../services/auditEvents';

const ORG_ID = '11111111-1111-1111-1111-111111111111';
const POLICY_ID = '22222222-2222-2222-2222-222222222222';
const PARENT_ID = '55555555-5555-5555-5555-555555555555';
const LINK_ID = '44444444-4444-4444-4444-444444444444';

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
    c.set('permissions', { permissions: state.permissions, partnerId: null, orgId: ORG_ID, roleId: 'role-1', scope: 'organization' } as any);
    await next();
  });
  app.route('/', featureLinkRoutes);
  return app;
}

const POLICY = { id: POLICY_ID, orgId: ORG_ID, partnerId: null, name: 'Policy', parentPolicyId: null, parentPolicy: null, featureLinks: [] as any[] };
const pamLink = (id: string, uacInterceptionEnabled: boolean) => ({ id, featureType: 'pam', featurePolicyId: null, inlineSettings: { uacInterceptionEnabled } });
const lifecycleLink = (id: string) => ({ id, featureType: 'device_lifecycle', featurePolicyId: null, inlineSettings: {} });
const WRITE = [{ resource: 'devices', action: 'read' }, { resource: 'devices', action: 'write' }];
const PAM = [...WRITE, { resource: 'pam', action: 'manage_policy' }];

function post(app: Hono, body: Record<string, unknown>) {
  return app.request(`/${POLICY_ID}/features`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}
function patch(app: Hono, body: Record<string, unknown>) {
  return app.request(`/${POLICY_ID}/features/${LINK_ID}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}
const del = (app: Hono) => app.request(`/${POLICY_ID}/features/${LINK_ID}`, { method: 'DELETE' });

describe('pam feature-link writes need pam.manage_policy', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.permissions = WRITE;
    state.mfa = true;
    addFeatureLinkMock.mockResolvedValue(pamLink(LINK_ID, true));
    updateFeatureLinkMock.mockResolvedValue(pamLink(LINK_ID, false));
    removeFeatureLinkMock.mockResolvedValue({ id: LINK_ID, featureType: 'pam' });
  });

  describe('add', () => {
    it('a caller with devices.write and MFA but no pam.manage_policy is refused', async () => {
      getConfigPolicyMock.mockResolvedValue(POLICY);
      const res = await post(buildApp(), { featureType: 'pam', inlineSettings: { uacInterceptionEnabled: true } });
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ code: 'PAM_MANAGE_POLICY_REQUIRED' });
      expect(addFeatureLinkMock).not.toHaveBeenCalled();
      expect(writeRouteAudit).not.toHaveBeenCalled();
    });

    it('a pam link that switches capture off, or carries empty settings, is refused the same way', async () => {
      getConfigPolicyMock.mockResolvedValue(POLICY);
      expect((await post(buildApp(), { featureType: 'pam', inlineSettings: { uacInterceptionEnabled: false } })).status).toBe(403);
      expect((await post(buildApp(), { featureType: 'pam', inlineSettings: {} })).status).toBe(403);
      expect(addFeatureLinkMock).not.toHaveBeenCalled();
    });

    it('with pam.manage_policy and MFA the link is written with the caller authority', async () => {
      getConfigPolicyMock.mockResolvedValue(POLICY);
      state.permissions = PAM;
      const res = await post(buildApp(), { featureType: 'pam', inlineSettings: { uacInterceptionEnabled: true } });
      expect(res.status).toBe(201);
      expect(addFeatureLinkMock).toHaveBeenCalledTimes(1);
      expect(addFeatureLinkMock.mock.calls[0]![6]).toMatchObject({ codeAuthority: expect.objectContaining({ pamManagePolicy: true, mfaSatisfied: true }) });
    });

    it('with pam.manage_policy but no MFA the gate refuses', async () => {
      getConfigPolicyMock.mockResolvedValue(POLICY);
      state.permissions = PAM;
      state.mfa = false;
      const res = await post(buildApp(), { featureType: 'pam', inlineSettings: { uacInterceptionEnabled: true } });
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ code: 'MFA_REQUIRED' });
      expect(addFeatureLinkMock).not.toHaveBeenCalled();
    });

    it('the same caller may still add another feature type', async () => {
      getConfigPolicyMock.mockResolvedValue(POLICY);
      addFeatureLinkMock.mockResolvedValue(lifecycleLink(LINK_ID));
      const res = await post(buildApp(), { featureType: 'device_lifecycle', inlineSettings: {} });
      expect(res.status).toBe(201);
      expect(addFeatureLinkMock).toHaveBeenCalledTimes(1);
    });
  });

  describe('change', () => {
    it('changing the settings of a pam link without pam.manage_policy is refused', async () => {
      getConfigPolicyMock.mockResolvedValue({ ...POLICY, featureLinks: [pamLink(LINK_ID, true)] });
      const res = await patch(buildApp(), { inlineSettings: { uacInterceptionEnabled: false } });
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ code: 'PAM_MANAGE_POLICY_REQUIRED' });
      expect(updateFeatureLinkMock).not.toHaveBeenCalled();
    });

    it('with pam.manage_policy and MFA the change is written', async () => {
      getConfigPolicyMock.mockResolvedValue({ ...POLICY, featureLinks: [pamLink(LINK_ID, true)] });
      state.permissions = PAM;
      const res = await patch(buildApp(), { inlineSettings: { uacInterceptionEnabled: false } });
      expect(res.status).toBe(200);
      expect(updateFeatureLinkMock).toHaveBeenCalledTimes(1);
      expect(updateFeatureLinkMock.mock.calls[0]![5]).toMatchObject({ codeAuthority: expect.objectContaining({ pamManagePolicy: true, mfaSatisfied: true }) });
    });

    it('with pam.manage_policy but no MFA the change is refused', async () => {
      getConfigPolicyMock.mockResolvedValue({ ...POLICY, featureLinks: [pamLink(LINK_ID, true)] });
      state.permissions = PAM;
      state.mfa = false;
      const res = await patch(buildApp(), { inlineSettings: { uacInterceptionEnabled: false } });
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ code: 'MFA_REQUIRED' });
      expect(updateFeatureLinkMock).not.toHaveBeenCalled();
    });

    it('the same caller may still change another feature type', async () => {
      getConfigPolicyMock.mockResolvedValue({ ...POLICY, featureLinks: [lifecycleLink(LINK_ID)] });
      updateFeatureLinkMock.mockResolvedValue(lifecycleLink(LINK_ID));
      const res = await patch(buildApp(), { inlineSettings: {} });
      expect(res.status).toBe(200);
    });
  });

  describe('remove', () => {
    it('removing a pam link without pam.manage_policy is refused', async () => {
      getConfigPolicyMock.mockResolvedValue({ ...POLICY, featureLinks: [pamLink(LINK_ID, true)] });
      const res = await del(buildApp());
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ code: 'PAM_MANAGE_POLICY_REQUIRED' });
      expect(removeFeatureLinkMock).not.toHaveBeenCalled();
    });

    it('removing a child override so that the parent pam link comes into force is refused', async () => {
      getConfigPolicyMock.mockResolvedValue({
        ...POLICY,
        parentPolicyId: PARENT_ID,
        parentPolicy: { id: PARENT_ID, featureLinks: [pamLink('p', true)] },
        featureLinks: [pamLink(LINK_ID, false)],
      });
      const res = await del(buildApp());
      expect(res.status).toBe(403);
      expect(removeFeatureLinkMock).not.toHaveBeenCalled();
    });

    it('with pam.manage_policy and MFA the link is removed', async () => {
      getConfigPolicyMock.mockResolvedValue({ ...POLICY, featureLinks: [pamLink(LINK_ID, true)] });
      state.permissions = PAM;
      const res = await del(buildApp());
      expect(res.status).toBe(200);
      expect(removeFeatureLinkMock).toHaveBeenCalledTimes(1);
      expect(removeFeatureLinkMock.mock.calls[0]![2]).toMatchObject({ codeAuthority: expect.objectContaining({ pamManagePolicy: true, mfaSatisfied: true }) });
    });

    it('with pam.manage_policy but no MFA the removal is refused', async () => {
      getConfigPolicyMock.mockResolvedValue({ ...POLICY, featureLinks: [pamLink(LINK_ID, true)] });
      state.permissions = PAM;
      state.mfa = false;
      const res = await del(buildApp());
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ code: 'MFA_REQUIRED' });
      expect(removeFeatureLinkMock).not.toHaveBeenCalled();
    });

    it('the same caller may still remove another feature type', async () => {
      getConfigPolicyMock.mockResolvedValue({ ...POLICY, featureLinks: [lifecycleLink(LINK_ID)] });
      removeFeatureLinkMock.mockResolvedValue({ id: LINK_ID, featureType: 'device_lifecycle' });
      expect((await del(buildApp())).status).toBe(200);
    });
  });
});

describe('feature-link update audit', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.permissions = PAM;
    state.mfa = true;
  });

  it('records the feature type and the old and new values of the changed fields', async () => {
    getConfigPolicyMock.mockResolvedValue({ ...POLICY, featureLinks: [pamLink(LINK_ID, true)] });
    updateFeatureLinkMock.mockResolvedValue(pamLink(LINK_ID, false));
    const res = await patch(buildApp(), { inlineSettings: { uacInterceptionEnabled: false } });
    expect(res.status).toBe(200);
    const event = vi.mocked(writeRouteAudit).mock.calls.find(([, e]) => e.action === 'config_policy.feature_link.update')?.[1];
    expect(event?.details).toEqual({
      linkId: LINK_ID,
      featureType: 'pam',
      changedFields: ['inlineSettings'],
      before: { inlineSettings: { uacInterceptionEnabled: true } },
      after: { inlineSettings: { uacInterceptionEnabled: false } },
    });
  });

  // Another writer may change the link between the route's read and the
  // update's row lock: the old values come from the row as read under the lock.
  it.each([
    ['pam', pamLink(LINK_ID, true), pamLink(LINK_ID, false), { uacInterceptionEnabled: false }],
    ['device_lifecycle', { ...lifecycleLink(LINK_ID), inlineSettings: { purgeRemovedAfterDays: 30 } },
      { ...lifecycleLink(LINK_ID), inlineSettings: { purgeRemovedAfterDays: 45 } }, { purgeRemovedAfterDays: 60 }],
  ])('records the old values of a %s link as read under the update row lock', async (_type, routeRead, lockedRead, next) => {
    getConfigPolicyMock.mockResolvedValue({ ...POLICY, featureLinks: [routeRead] });
    updateFeatureLinkMock.mockImplementation(async (...args: any[]) => {
      args[5]?.onLockedPrevious?.(lockedRead);
      return { ...lockedRead, inlineSettings: next };
    });
    const res = await patch(buildApp(), { inlineSettings: next });
    expect(res.status).toBe(200);
    const event = vi.mocked(writeRouteAudit).mock.calls.find(([, e]) => e.action === 'config_policy.feature_link.update')?.[1];
    expect((event?.details as any).before).toEqual({ inlineSettings: lockedRead.inlineSettings });
    expect((event?.details as any).after).toEqual({ inlineSettings: next });
  });

  it('masks secret-named values in the old and new values', async () => {
    const withSecret = (enabled: boolean) => ({ ...pamLink(LINK_ID, enabled), inlineSettings: { uacInterceptionEnabled: enabled, secret: 'stored-value' } });
    getConfigPolicyMock.mockResolvedValue({ ...POLICY, featureLinks: [withSecret(true)] });
    updateFeatureLinkMock.mockResolvedValue(withSecret(false));
    const res = await patch(buildApp(), { inlineSettings: { uacInterceptionEnabled: false } });
    expect(res.status).toBe(200);
    const event = vi.mocked(writeRouteAudit).mock.calls.find(([, e]) => e.action === 'config_policy.feature_link.update')?.[1];
    const details = event?.details as { before: { inlineSettings: Record<string, unknown> }; after: { inlineSettings: Record<string, unknown> } };
    expect(details.before.inlineSettings.secret).toBe('[REDACTED]');
    expect(details.after.inlineSettings.secret).toBe('[REDACTED]');
  });

  it('records command text, script parameters and request headers only as a digest, and masks credential-like names', async () => {
    const withCode = (command: string) => ({
      ...pamLink(LINK_ID, true),
      inlineSettings: {
        uacInterceptionEnabled: true,
        actions: [{ type: 'execute_command', command, parameters: { region: 'eu' }, headers: { 'X-Probe': 'value' } }],
        smtpPassword: 'stored-value',
        serviceApiKey: 'stored-value',
      },
    });
    getConfigPolicyMock.mockResolvedValue({ ...POLICY, featureLinks: [withCode('echo before')] });
    updateFeatureLinkMock.mockResolvedValue(withCode('echo after'));
    const res = await patch(buildApp(), { inlineSettings: { uacInterceptionEnabled: true } });
    expect(res.status).toBe(200);
    const event = vi.mocked(writeRouteAudit).mock.calls.find(([, e]) => e.action === 'config_policy.feature_link.update')?.[1];
    const serialized = JSON.stringify(event?.details);
    expect(serialized).not.toContain('echo before');
    expect(serialized).not.toContain('echo after');
    expect(serialized).not.toContain('"eu"');
    expect(serialized).not.toContain('X-Probe');
    expect(serialized).not.toContain('stored-value');
    const before = (event?.details as any).before.inlineSettings.actions[0];
    const after = (event?.details as any).after.inlineSettings.actions[0];
    expect(before.command).toEqual({ redacted: true, fingerprint: expect.stringMatching(/^fp1:/) });
    expect(before.command.fingerprint).not.toEqual(after.command.fingerprint);
    // Keyed: a reader of the audit log cannot test a guess with a plain hash.
    expect(serialized).not.toContain(createHash('sha256').update(JSON.stringify('echo before')).digest('hex'));
  });
});
