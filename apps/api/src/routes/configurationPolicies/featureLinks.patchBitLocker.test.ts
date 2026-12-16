import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

/**
 * BitLocker suspension before restarts (`patch.rebootSuspendBitLocker`,
 * #13202): the feature-link doors. Turning it on (against what is in effect
 * before: the own link, else the parent's) needs devices.execute + MFA, like
 * arming vendor updates; turning it off or leaving it off needs only the normal
 * link write.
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
  // Pass-through: the no-MFA cases prove the gate's own MFA check.
  requireMfa: vi.fn(() => (_c: any, next: any) => next()),
  hasSatisfiedMfa: vi.fn((auth: any) => auth.token?.mfa === true),
}));

import { featureLinkRoutes } from './featureLinks';
import { PatchBitLockerLinkWriteError } from '../../services/patchBitLockerLinkWrite';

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

const ON = { rebootPolicy: 'always', rebootSuspendBitLocker: true };
const OFF = { rebootPolicy: 'always', rebootSuspendBitLocker: false };

const POLICY = { id: POLICY_ID, orgId: ORG_ID, partnerId: null, name: 'Policy', parentPolicyId: null, featureLinks: [] as any[] };
const OWN = (inlineSettings: unknown) => ({ id: LINK_ID, featureType: 'patch', featurePolicyId: null, inlineSettings });
const child = (parentSettings: unknown | undefined, ownSettings?: unknown) => ({
  ...POLICY,
  parentPolicyId: PARENT_ID,
  featureLinks: ownSettings === undefined ? [] : [OWN(ownSettings)],
  parentPolicy: {
    id: PARENT_ID,
    featureLinks: parentSettings === undefined ? [] : [{ id: 'parent-link', featureType: 'patch', inlineSettings: parentSettings }],
  },
});

function send(app: Hono, method: 'POST' | 'PATCH' | 'DELETE', body?: Record<string, unknown>) {
  const path = method === 'POST' ? `/${POLICY_ID}/features` : `/${POLICY_ID}/features/${LINK_ID}`;
  return app.request(path, {
    method,
    headers: { 'Content-Type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
}

const WRITE_ONLY = [{ resource: 'devices', action: 'write' }];
const WRITE_AND_EXECUTE = [...WRITE_ONLY, { resource: 'devices', action: 'execute' }];

describe('patch feature links: BitLocker suspension before restarts (#13202)', () => {
  let app: Hono;

  beforeEach(() => {
    vi.clearAllMocks();
    state.permissions = WRITE_ONLY;
    state.mfa = true;
    app = buildApp();
    getConfigPolicyMock.mockResolvedValue(POLICY);
    addFeatureLinkMock.mockResolvedValue(OWN(OFF));
    updateFeatureLinkMock.mockResolvedValue(OWN(OFF));
    removeFeatureLinkMock.mockResolvedValue({ id: LINK_ID, featureType: 'patch' });
  });

  describe('POST /:id/features', () => {
    it('turning it on without devices.execute is 403 before validation, nothing written', async () => {
      const res = await send(app, 'POST', { featureType: 'patch', inlineSettings: { ...ON, scheduleTime: 'bogus' } });
      expect(res.status).toBe(403);
      expect((await res.json()).code).toBe('patch_bitlocker_execute_required');
      expect(addFeatureLinkMock).not.toHaveBeenCalled();
    });

    it('turning it on with devices.execute but no MFA is 403 MFA_REQUIRED', async () => {
      state.permissions = WRITE_AND_EXECUTE;
      state.mfa = false;
      const res = await send(app, 'POST', { featureType: 'patch', inlineSettings: ON });
      expect(res.status).toBe(403);
      expect((await res.json()).code).toBe('MFA_REQUIRED');
      expect(addFeatureLinkMock).not.toHaveBeenCalled();
    });

    it('turning it on with devices.execute and MFA passes, and the service is told it is authorized', async () => {
      state.permissions = WRITE_AND_EXECUTE;
      const res = await send(app, 'POST', { featureType: 'patch', inlineSettings: ON });
      expect(res.status).toBe(201);
      const call = addFeatureLinkMock.mock.calls[0]!;
      expect(call[1]).toBe('patch');
      expect((call[3] as Record<string, unknown>).rebootSuspendBitLocker).toBe(true);
      expect(call[6]).toEqual({ patchBitLockerArmAuthorized: true });
    });

    it('a link with it off (or omitted) needs only devices.write, and the service is told it is not authorized', async () => {
      for (const inlineSettings of [OFF, { rebootPolicy: 'never' }]) {
        addFeatureLinkMock.mockClear();
        const res = await send(app, 'POST', { featureType: 'patch', inlineSettings });
        expect(res.status).toBe(201);
        expect(addFeatureLinkMock.mock.calls[0]![6]).toEqual({ patchBitLockerArmAuthorized: false });
      }
    });

    it('an override that keeps a parent\'s "on" needs only devices.write', async () => {
      getConfigPolicyMock.mockResolvedValue(child(ON));
      const res = await send(app, 'POST', { featureType: 'patch', inlineSettings: ON });
      expect(res.status).toBe(201);
    });

    it('an override that turns it on under a parent with it off needs devices.execute', async () => {
      getConfigPolicyMock.mockResolvedValue(child(OFF));
      const res = await send(app, 'POST', { featureType: 'patch', inlineSettings: ON });
      expect(res.status).toBe(403);
      expect((await res.json()).code).toBe('patch_bitlocker_execute_required');
    });

    it('an override with an unresolvable parent is compared with nothing (fails closed)', async () => {
      getConfigPolicyMock.mockResolvedValue({ ...child(ON), parentPolicy: null });
      const res = await send(app, 'POST', { featureType: 'patch', inlineSettings: ON });
      expect(res.status).toBe(403);
      expect(addFeatureLinkMock).not.toHaveBeenCalled();
    });

    it('a service-backstop refusal comes back as its coded 403', async () => {
      addFeatureLinkMock.mockRejectedValue(new PatchBitLockerLinkWriteError());
      const res = await send(app, 'POST', { featureType: 'patch', inlineSettings: OFF });
      expect(res.status).toBe(403);
      expect((await res.json()).code).toBe('patch_bitlocker_execute_required');
    });
  });

  describe('PATCH /:id/features/:linkId', () => {
    it('turning the stored link on needs devices.execute', async () => {
      getConfigPolicyMock.mockResolvedValue({ ...POLICY, featureLinks: [OWN(OFF)] });
      const res = await send(app, 'PATCH', { inlineSettings: ON });
      expect(res.status).toBe(403);
      expect((await res.json()).code).toBe('patch_bitlocker_execute_required');
      expect(updateFeatureLinkMock).not.toHaveBeenCalled();
    });

    it('turning it on with devices.execute but no MFA is refused', async () => {
      state.permissions = WRITE_AND_EXECUTE;
      state.mfa = false;
      getConfigPolicyMock.mockResolvedValue({ ...POLICY, featureLinks: [OWN(OFF)] });
      const res = await send(app, 'PATCH', { inlineSettings: ON });
      expect(res.status).toBe(403);
      expect((await res.json()).code).toBe('MFA_REQUIRED');
      expect(updateFeatureLinkMock).not.toHaveBeenCalled();
    });

    it('with devices.execute and MFA it passes, authorized to the service', async () => {
      state.permissions = WRITE_AND_EXECUTE;
      getConfigPolicyMock.mockResolvedValue({ ...POLICY, featureLinks: [OWN(OFF)] });
      const res = await send(app, 'PATCH', { inlineSettings: ON });
      expect(res.status).toBe(200);
      expect(updateFeatureLinkMock.mock.calls[0]![5]).toEqual({ patchBitLockerArmAuthorized: true, onLockedPrevious: expect.any(Function) });
    });

    it('narrowing is never gated: off, omitted (replace semantics), resending an "on" already stored, or no settings', async () => {
      getConfigPolicyMock.mockResolvedValue({ ...POLICY, featureLinks: [OWN(ON)] });
      for (const body of [{ inlineSettings: OFF }, { inlineSettings: { rebootPolicy: 'never' } }, { inlineSettings: ON }, { featurePolicyId: null }]) {
        const res = await send(app, 'PATCH', body);
        expect(res.status).toBe(200);
      }
      expect(updateFeatureLinkMock.mock.calls[0]![5]).toEqual({ patchBitLockerArmAuthorized: false, onLockedPrevious: expect.any(Function) });
    });
  });

  describe('DELETE /:id/features/:linkId', () => {
    it('deleting an override with it off under a parent with it on needs devices.execute', async () => {
      getConfigPolicyMock.mockResolvedValue(child(ON, OFF));
      const res = await send(app, 'DELETE');
      expect(res.status).toBe(403);
      expect((await res.json()).code).toBe('patch_bitlocker_execute_required');
      expect(removeFeatureLinkMock).not.toHaveBeenCalled();
    });

    it('without MFA it is refused; with devices.execute and MFA the revert goes through', async () => {
      state.permissions = WRITE_AND_EXECUTE;
      state.mfa = false;
      getConfigPolicyMock.mockResolvedValue(child(ON, OFF));
      const refused = await send(app, 'DELETE');
      expect(refused.status).toBe(403);
      expect((await refused.json()).code).toBe('MFA_REQUIRED');
      state.mfa = true;
      expect((await send(app, 'DELETE')).status).toBe(200);
    });

    it('deleting a link that exposes no inherited "on" is not gated', async () => {
      for (const policy of [child(undefined, OFF), child(OFF, ON), child(ON, ON), { ...POLICY, featureLinks: [OWN(ON)] }]) {
        getConfigPolicyMock.mockResolvedValue(policy);
        const res = await send(app, 'DELETE');
        expect(res.status).toBe(200);
      }
    });

    it('an unresolvable parent fails closed', async () => {
      getConfigPolicyMock.mockResolvedValue({ ...child(undefined, OFF), parentPolicy: null });
      const res = await send(app, 'DELETE');
      expect(res.status).toBe(403);
      expect(removeFeatureLinkMock).not.toHaveBeenCalled();
    });
  });
});
