import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';

const {
  getConfigPolicyMock,
  addFeatureLinkMock,
  updateFeatureLinkMock,
  validateFeaturePolicyExistsMock,
} = vi.hoisted(() => ({
  getConfigPolicyMock: vi.fn(),
  addFeatureLinkMock: vi.fn(),
  updateFeatureLinkMock: vi.fn(),
  validateFeaturePolicyExistsMock: vi.fn(),
}));

vi.mock('../../services/configurationPolicy', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../services/configurationPolicy')>();
  return {
    ...original,
    getConfigPolicy: getConfigPolicyMock,
    addFeatureLink: addFeatureLinkMock,
    updateFeatureLink: updateFeatureLinkMock,
    removeFeatureLink: vi.fn(),
    listFeatureLinks: vi.fn(),
    validateFeaturePolicyExists: validateFeaturePolicyExistsMock,
  };
});

vi.mock('../../services/monitors/monitorAttachability', () => ({
  isMonitorAttachableToPolicy: vi.fn(),
}));
vi.mock('../../services/monitors/monitorService', () => ({
  getMonitorDefinition: vi.fn(),
}));

// Same export shape as featureLinks.monitors.test.ts (see the comment there).
vi.mock('../../services/auditEvents', () => ({
  writeRouteAudit: vi.fn(),
  requestLikeFromSnapshot: vi.fn(() => ({ req: { header: () => undefined } })),
}));

vi.mock('../../middleware/auth', () => ({
  authMiddleware: vi.fn((c: any, next: any) => next()),
  requireScope: vi.fn(() => (c: any, next: any) => next()),
  requirePermission: vi.fn(() => (c: any, next: any) => next()),
  requireMfa: vi.fn(() => (_c: any, next: any) => next()),
  hasSatisfiedMfa: vi.fn((auth: any) => auth.token?.mfa === true),
}));

import { featureLinkRoutes } from './featureLinks';

const ORG_ID = '11111111-1111-1111-1111-111111111111';
const POLICY_ID = '22222222-2222-2222-2222-222222222222';
const LINK_ID = '44444444-4444-4444-4444-444444444444';
const SCRIPT_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const LINK = { id: LINK_ID, featureType: 'automation' };

function makeAuth(): any {
  return {
    scope: 'organization',
    orgId: ORG_ID,
    partnerId: null,
    user: { id: 'user-1', email: 'test@example.com', name: 'Test User' },
    token: { scope: 'organization', mfa: true },
    accessibleOrgIds: [ORG_ID],
    canAccessOrg: (orgId: string) => orgId === ORG_ID,
    orgCondition: () => undefined,
  };
}

function buildApp() {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('auth', makeAuth());
    // These cases are about validation, so the caller is one the automation
    // execute gate (#13626) lets through: devices:execute on an MFA-assured
    // session. Authorization runs first; an unauthorized caller gets 403
    // (featureLinks.automationExecute.test.ts).
    c.set('permissions', {
      permissions: [
        { resource: 'devices', action: 'write' },
        { resource: 'devices', action: 'execute' },
      ],
      partnerId: null,
      orgId: ORG_ID,
      roleId: 'role-1',
      scope: 'organization',
    } as any);
    await next();
  });
  app.route('/', featureLinkRoutes);
  return app;
}

const post = (app: Hono, inlineSettings: unknown) =>
  app.request(`/${POLICY_ID}/features`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ featureType: 'automation', inlineSettings }),
  });
const patch = (app: Hono, inlineSettings: unknown) =>
  app.request(`/${POLICY_ID}/features/${LINK_ID}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ inlineSettings }),
  });
const items = (actions: unknown) => ({ items: [{ name: 'Fix', enabled: true, actions }] });

describe('featureLinks routes — automation inlineSettings validation (#13623)', () => {
  let app: Hono;

  beforeEach(() => {
    vi.clearAllMocks();
    app = buildApp();
    getConfigPolicyMock.mockResolvedValue({
      id: POLICY_ID,
      orgId: ORG_ID,
      name: 'Test Policy',
      featureLinks: [LINK],
    });
    validateFeaturePolicyExistsMock.mockResolvedValue({ valid: true });
    addFeatureLinkMock.mockResolvedValue(LINK);
    updateFeatureLinkMock.mockResolvedValue(LINK);
  });

  it('a later item with an incomplete action is rejected with its own index', async () => {
    const res = await post(app, {
      items: [
        { name: 'ok', actions: [{ type: 'run_script', scriptId: SCRIPT_ID }] },
        { name: 'bad', actions: [{ type: 'run_script', scriptId: SCRIPT_ID }, { type: 'execute_command' }] },
      ],
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe(
      'actions[1] execute_command requires command',
    );
    expect(addFeatureLinkMock).not.toHaveBeenCalled();
  });

  it('does not apply automation validation to other feature types', async () => {
    const res = await app.request(`/${POLICY_ID}/features`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        featureType: 'monitoring',
        inlineSettings: { items: [{ actions: [] }] },
      }),
    });
    const body = (await res.json()) as { error?: string };
    expect(body.error ?? '').not.toMatch(/actions/);
  });

  for (const [label, run, writeMock] of [
    ['POST', post, addFeatureLinkMock],
    ['PATCH', patch, updateFeatureLinkMock],
  ] as const) {
    describe(label, () => {
      it('run_script without scriptId → 400 with the message, nothing written', async () => {
        const res = await run(app, items([{ type: 'run_script' }]));
        expect(res.status).toBe(400);
        expect(((await res.json()) as { error: string }).error).toBe(
          'actions[0] run_script requires scriptId',
        );
        expect(writeMock).not.toHaveBeenCalled();
      });

      it('empty actions → 400, nothing written', async () => {
        const res = await run(app, items([]));
        expect(res.status).toBe(400);
        expect(((await res.json()) as { error: string }).error).toBe(
          'actions must be a non-empty array',
        );
        expect(writeMock).not.toHaveBeenCalled();
      });

      it('a validation error thrown by the service write is mapped to 400', async () => {
        const { AutomationValidationError } = await import('../../services/automationRuntime');
        writeMock.mockRejectedValueOnce(
          new AutomationValidationError('actions[0] deploy_software requires catalogId'),
        );
        const res = await run(app, items([{ type: 'run_script', scriptId: SCRIPT_ID }]));
        expect(res.status).toBe(400);
        expect(((await res.json()) as { error: string }).error).toBe(
          'actions[0] deploy_software requires catalogId',
        );
      });

      it('six triggers on one item → 400 TRIGGER_LIMIT, nothing written (at most 5, #13838)', async () => {
        const res = await run(app, { items: [{
          name: 'Fix', enabled: true, actions: [{ type: 'run_script', scriptId: SCRIPT_ID }],
          triggers: [
          { kind: 'schedule', cron: '0 1 * * *', timezone: 'UTC' },
          { kind: 'schedule', cron: '0 2 * * *', timezone: 'UTC' },
          { kind: 'schedule', cron: '0 3 * * *', timezone: 'UTC' },
          { kind: 'event', eventType: 'device.online' },
          { kind: 'event', eventType: 'device.offline' },
          { kind: 'event', eventType: 'alert.triggered' },
        ],
        }] });
        expect(res.status).toBe(400);
        expect(((await res.json()) as { code: string }).code).toBe('TRIGGER_LIMIT');
        expect(writeMock).not.toHaveBeenCalled();
      });

      it('an invalid trigger list or quiet period → 400 TRIGGER_INVALID, nothing written (#13837)', async () => {
        for (const extra of [
          { triggers: [{ kind: 'schedule', cron: '0 0 2 * * *', timezone: 'UTC' }] },
          { triggers: [{ kind: 'event', eventType: 'patch.available' }] },
          { triggers: [{ kind: 'webhook' }] },
          { triggers: 'nightly' },
          { quietPeriodMinutes: 2000 },
        ]) {
          const res = await run(app, { items: [{ name: 'Fix', enabled: true, actions: [{ type: 'run_script', scriptId: SCRIPT_ID }], ...extra }] });
          expect(res.status).toBe(400);
          expect(((await res.json()) as { code: string }).code).toBe('TRIGGER_INVALID');
        }
        expect(writeMock).not.toHaveBeenCalled();
      });

      it('a trigger refusal thrown by the service write is mapped to 400 with its code (#13837)', async () => {
        const { AutomationTriggerError } = await import('../../services/configPolicyAutomationTriggers');
        writeMock.mockRejectedValueOnce(new AutomationTriggerError('TRIGGER_CONFLICT', 'Automation "Fix": triggers and the legacy trigger fields disagree.'));
        const res = await run(app, items([{ type: 'run_script', scriptId: SCRIPT_ID }]));
        expect(res.status).toBe(400);
        expect(await res.json()).toEqual({ error: 'Automation "Fix": triggers and the legacy trigger fields disagree.', code: 'TRIGGER_CONFLICT' });
      });

      it('one schedule trigger → unchanged success (#13837)', async () => {
        const res = await run(app, { items: [{
          name: 'Fix', enabled: true, actions: [{ type: 'run_script', scriptId: SCRIPT_ID }],
          triggers: [{ kind: 'schedule', cron: '0 2 * * *', timezone: 'UTC' }], quietPeriodMinutes: 30,
        }] });
        expect(res.status).toBe(label === 'POST' ? 201 : 200);
        expect(writeMock).toHaveBeenCalled();
      });

      it('valid automation → unchanged success', async () => {
        const res = await run(app, items([{ type: 'run_script', scriptId: SCRIPT_ID }]));
        expect(res.status).toBe(label === 'POST' ? 201 : 200);
        expect(writeMock).toHaveBeenCalled();
      });
    });
  }
});
