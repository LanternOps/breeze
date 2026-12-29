import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';

/**
 * A device's elevation-capture setting is the `pam` link of the winning
 * assignment among active policies. Unassigning, deactivating, archiving or
 * deleting a policy that carries one (own or inherited) hands the decision to
 * the next policy or the organization's fallback, so each of those doors needs
 * pam.manage_policy with MFA, the same as writing the link. A policy with no
 * `pam` link is unaffected. Route-level tests with the services mocked; the
 * services' own checks are in configurationPolicy.pamInEffect.test.ts and the
 * real-database case in configPolicyPamRemovalDoors.integration.test.ts.
 */

const m = vi.hoisted(() => ({
  getConfigPolicy: vi.fn(),
  getAssignment: vi.fn(),
  getAssignments: vi.fn(),
  listAssignments: vi.fn(),
  unassignPolicy: vi.fn(),
  updateConfigPolicy: vi.fn(),
  deleteConfigPolicy: vi.fn(),
  authorizeAssignmentTarget: vi.fn(),
  authorizeAssignmentTargets: vi.fn(),
  computeAssignmentDelta: vi.fn(),
  state: {
    permissions: [] as Array<{ resource: string; action: string }>,
    mfa: true,
  },
}));

vi.mock('../../services/configurationPolicy', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../services/configurationPolicy')>();
  return {
    ...original,
    getConfigPolicy: m.getConfigPolicy,
    getAssignment: m.getAssignment,
    getAssignments: m.getAssignments,
    listAssignments: m.listAssignments,
    unassignPolicy: m.unassignPolicy,
    updateConfigPolicy: m.updateConfigPolicy,
    deleteConfigPolicy: m.deleteConfigPolicy,
    authorizeAssignmentTarget: m.authorizeAssignmentTarget,
    authorizeAssignmentTargets: m.authorizeAssignmentTargets,
  };
});
vi.mock('../../services/configPolicyReach', () => ({ computeAssignmentDelta: m.computeAssignmentDelta }));
vi.mock('../../services/auditEvents', () => ({ writeRouteAudit: vi.fn() }));
vi.mock('../../services/remoteAccessPolicy', () => ({ invalidateRemoteAccessCache: vi.fn() }));
vi.mock('../../services/configPolicyGroupGating', () => ({ selfReportedGroupAssignmentWarnings: vi.fn(async () => []) }));
vi.mock('../../db', () => ({
  db: { select: vi.fn(), insert: vi.fn(), update: vi.fn(), delete: vi.fn() },
  runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  withDbTransaction: vi.fn(async (fn: () => Promise<unknown>) => fn()),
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

import { assignmentRoutes } from './assignments';
import { crudRoutes } from './crud';

const ORG_ID = '11111111-1111-1111-1111-111111111111';
const POLICY_ID = '22222222-2222-2222-2222-222222222222';
const PARENT_ID = '33333333-3333-3333-3333-333333333333';
const ASSIGNMENT_ID = '44444444-4444-4444-4444-444444444444';
const SITE_ID = '55555555-5555-5555-5555-555555555555';

const WRITE = [{ resource: 'devices', action: 'read' }, { resource: 'devices', action: 'write' }];
const WRITE_AND_PAM = [...WRITE, { resource: 'pam', action: 'manage_policy' }];

function buildApp() {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('auth', {
      scope: 'organization',
      orgId: ORG_ID,
      partnerId: null,
      user: { id: 'user-1' },
      token: { scope: 'organization', mfa: m.state.mfa },
      accessibleOrgIds: [ORG_ID],
      canAccessOrg: (o: string) => o === ORG_ID,
      orgCondition: () => undefined,
    } as any);
    c.set('permissions', { permissions: m.state.permissions, partnerId: null, orgId: ORG_ID, roleId: 'r', scope: 'organization' } as any);
    await next();
  });
  app.route('/', assignmentRoutes);
  app.route('/', crudRoutes);
  return app;
}

const pamLink = { id: 'pam-link', featureType: 'pam', featurePolicyId: null, inlineSettings: { uacInterceptionEnabled: false } };
const lifecycleLink = { id: 'lc-link', featureType: 'device_lifecycle', featurePolicyId: null, inlineSettings: {} };
const policy = (over: Record<string, unknown> = {}) => ({
  id: POLICY_ID, orgId: ORG_ID, partnerId: null, name: 'P', status: 'active',
  parentPolicyId: null, parentPolicy: null, featureLinks: [pamLink], ...over,
});
const inherited = policy({
  parentPolicyId: PARENT_ID,
  parentPolicy: { id: PARENT_ID, featureLinks: [pamLink] },
  featureLinks: [],
});
const noPam = policy({ featureLinks: [lifecycleLink] });
const row = { id: ASSIGNMENT_ID, configPolicyId: POLICY_ID, level: 'site', targetId: SITE_ID, priority: 0, roleFilter: null, osFilter: null };

const json = (method: string, path: string, body?: unknown) => buildApp().request(path, {
  method,
  headers: { 'Content-Type': 'application/json' },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});

type Door = { name: string; run: () => Response | Promise<Response>; service: ReturnType<typeof vi.fn>; ok: number; authorityArg: number };
const DOORS: Door[] = [
  { name: 'unassign', run: () => json('DELETE', `/${POLICY_ID}/assignments/${ASSIGNMENT_ID}`), service: m.unassignPolicy, ok: 200, authorityArg: 2 },
  { name: 'staged Apply remove', run: () => json('POST', `/${POLICY_ID}/assignments/apply`, { remove: [ASSIGNMENT_ID] }), service: m.unassignPolicy, ok: 201, authorityArg: 2 },
  { name: 'deactivate', run: () => json('PATCH', `/${POLICY_ID}`, { status: 'inactive' }), service: m.updateConfigPolicy, ok: 200, authorityArg: 4 },
  { name: 'archive', run: () => json('PATCH', `/${POLICY_ID}`, { status: 'archived' }), service: m.updateConfigPolicy, ok: 200, authorityArg: 4 },
  { name: 'delete', run: () => json('DELETE', `/${POLICY_ID}`), service: m.deleteConfigPolicy, ok: 200, authorityArg: 2 },
];

beforeEach(() => {
  vi.clearAllMocks();
  m.state.permissions = WRITE;
  m.state.mfa = true;
  m.getConfigPolicy.mockResolvedValue(policy());
  m.getAssignment.mockResolvedValue(row);
  m.getAssignments.mockResolvedValue([row]);
  m.listAssignments.mockResolvedValue([row]);
  m.authorizeAssignmentTarget.mockResolvedValue({ valid: true });
  m.authorizeAssignmentTargets.mockImplementation(async (_a: unknown, targets: Array<{ level: string; targetId: string }>) =>
    new Map(targets.map((t) => [`${t.level}:${t.targetId}`, true])));
  m.computeAssignmentDelta.mockResolvedValue({ added: 0, removed: 1 });
  m.unassignPolicy.mockResolvedValue(row);
  m.updateConfigPolicy.mockResolvedValue({ ...policy(), status: 'inactive' });
  m.deleteConfigPolicy.mockResolvedValue({ id: POLICY_ID, orgId: ORG_ID, name: 'P' });
});

describe('taking a policy with PAM settings out of force needs pam.manage_policy', () => {
  for (const door of DOORS) {
    describe(door.name, () => {
      it('devices.write with MFA but no pam.manage_policy is refused, for an own or an inherited pam link', async () => {
        for (const stored of [policy(), inherited]) {
          m.getConfigPolicy.mockResolvedValue(stored);
          const res = await door.run();
          expect(res.status, await res.clone().text()).toBe(403);
          expect(await res.json()).toMatchObject({ code: 'PAM_MANAGE_POLICY_REQUIRED' });
        }
        expect(door.service).not.toHaveBeenCalled();
      });

      it('pam.manage_policy without MFA is refused', async () => {
        m.state.permissions = WRITE_AND_PAM;
        m.state.mfa = false;
        const res = await door.run();
        expect(res.status).toBe(403);
        expect(await res.json()).toMatchObject({ code: 'MFA_REQUIRED' });
        expect(door.service).not.toHaveBeenCalled();
      });

      it('pam.manage_policy with MFA goes through, and the service receives that authority', async () => {
        m.state.permissions = WRITE_AND_PAM;
        const res = await door.run();
        expect(res.status, await res.clone().text()).toBe(door.ok);
        expect(door.service).toHaveBeenCalledTimes(1);
        expect(door.service.mock.calls[0]![door.authorityArg]).toMatchObject({
          codeAuthority: expect.objectContaining({ pamManagePolicy: true, mfaSatisfied: true }),
        });
      });

      it('a policy with no pam link is unaffected for a devices.write holder', async () => {
        m.getConfigPolicy.mockResolvedValue(noPam);
        const res = await door.run();
        expect(res.status, await res.clone().text()).toBe(door.ok);
        expect(door.service).toHaveBeenCalledTimes(1);
      });
    });
  }

  it('a staged Apply dry run that removes an assignment of such a policy is refused the same way', async () => {
    const res = await json('POST', `/${POLICY_ID}/assignments/apply`, { remove: [ASSIGNMENT_ID], dryRun: true });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'PAM_MANAGE_POLICY_REQUIRED' });
    expect(m.computeAssignmentDelta).not.toHaveBeenCalled();
  });

  it('renaming an active policy, or moving it between two inactive states, is not gated', async () => {
    const rename = await json('PATCH', `/${POLICY_ID}`, { name: 'Renamed' });
    expect(rename.status).toBe(200);
    m.getConfigPolicy.mockResolvedValue(policy({ status: 'inactive' }));
    const archive = await json('PATCH', `/${POLICY_ID}`, { status: 'archived' });
    expect(archive.status).toBe(200);
    expect(m.updateConfigPolicy).toHaveBeenCalledTimes(2);
  });

  it('a refusal the service raises itself is answered as the same 403', async () => {
    const { PamLinkWriteError } = await import('../../services/configurationPolicy');
    m.state.permissions = WRITE_AND_PAM;
    for (const door of DOORS) {
      door.service.mockRejectedValueOnce(new PamLinkWriteError());
      const res = await door.run();
      expect(res.status, door.name).toBe(403);
      expect(await res.json()).toMatchObject({ code: 'PAM_MANAGE_POLICY_REQUIRED' });
    }
  });
});

// The same doors hand a policy's devices to the next policy in line; when
// that policy runs code the service refuses without the authority to author
// it (configPolicyCodeAuthoring.ts assertCodeHandoffAllowed). Each door
// answers that refusal with its own body and status.
describe('a code handoff refusal from the service', () => {
  it('is answered with its body and status by every door', async () => {
    const { ConfigPolicyCodeAuthoringError } = await import('../../services/configPolicyCodeAuthoring');
    m.getConfigPolicy.mockResolvedValue(noPam);
    for (const door of DOORS) {
      door.service.mockRejectedValueOnce(new ConfigPolicyCodeAuthoringError('SCRIPTS_EXECUTE_REQUIRED'));
      const res = await door.run();
      expect(res.status, door.name).toBe(403);
      expect(await res.json(), door.name).toMatchObject({ code: 'SCRIPTS_EXECUTE_REQUIRED' });
    }
  });
});
