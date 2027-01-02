import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { createHmac } from 'crypto';

/**
 * "Run now" and the webhook trigger through the real run creation: its tenant
 * check is not replaced. Only the database, the queue and auth are. Tenant
 * statuses come from the unit-test fixture, decided by the real rule.
 */

const ORG_ID = 'org-123';
const AUTOMATION_ID = '11111111-1111-4111-8111-111111111111';
const PARTNER_ID = '22222222-2222-4222-8222-222222222222';

/**
 * The context the database is used under: null for system scope, else the
 * tenant context, whose organizations outside `accessibleOrgIds` the
 * database does not return (row-level security, simulated).
 */
const { dbContext } = vi.hoisted(() => ({
  dbContext: { current: null as null | { accessibleOrgIds: string[] | null } },
}));

vi.mock('../services/flows/conversion/ledger', () => ({
  conversionSummariesFor: vi.fn(async () => new Map()),
  resetShadowIfChanged: vi.fn(async () => false),
}));
vi.mock('../services/automationReadProjection', () => ({
  projectAutomationRunsToSites: vi.fn(),
  scanProjectedAutomationRuns: vi.fn(),
}));
vi.mock('../jobs/automationWorker', () => ({
  enqueueAutomationRun: vi.fn(async () => ({ enqueued: true, jobId: 'job-1' })),
}));
vi.mock('../services/sentry', () => ({ captureException: vi.fn() }));
vi.mock('../services/redis', () => ({ getRedis: vi.fn(() => null) }));
vi.mock('../services/automationRuntime', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/automationRuntime')>();
  return {
    ...actual,
    // The real run creation, observed.
    createAutomationRunRecord: vi.fn(actual.createAutomationRunRecord),
    checkAutomationTargetsWithinSiteScope: vi.fn(async () => ({ ok: true, outOfScopeDeviceIds: [], unbounded: false })),
  };
});
async function inContext<T>(context: null | { accessibleOrgIds: string[] | null }, fn: () => T): Promise<Awaited<T>> {
  const previous = dbContext.current;
  dbContext.current = context;
  try {
    return await fn();
  } finally {
    dbContext.current = previous;
  }
}
vi.mock('../db', () => ({
  db: {
    select: vi.fn(),
    selectDistinct: vi.fn(),
    insert: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    transaction: vi.fn(),
  },
  runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => unknown) => inContext(null, fn)),
  withDbAccessContext: vi.fn(async (ctx: { accessibleOrgIds: string[] | null }, fn: () => unknown) => inContext(ctx, fn)),
  withDbTransaction: vi.fn(async (fn: () => unknown) => fn()),
  getCurrentDbAccessContext: vi.fn(() => ({ scope: 'system' })),
}));
vi.mock('../services/automationWebhookContext', () => ({
  // The owner was active when the webhook was resolved; it is not by the time
  // the run is created.
  resolveAutomationWebhookOwnerContext: vi.fn(async () => ({
    scope: 'organization',
    orgId: ORG_ID,
    accessibleOrgIds: [ORG_ID],
    accessiblePartnerIds: [],
    currentPartnerId: 'partner-123',
    userId: null,
    label: 'automations.webhook',
  })),
}));
vi.mock('../services/auditEvents', () => ({
  ANONYMOUS_ACTOR_ID: '00000000-0000-0000-0000-000000000000',
  writeRouteAudit: vi.fn(),
  writeAuditEvent: vi.fn(),
}));

/**
 * The caller. `partner` makes it a partner admin with full organization access
 * whose request context sees only `partner.visibleOrgIds` (the partner's
 * active organizations: row-level security hides the others).
 */
const authState: {
  orgId: string;
  partner: null | { partnerId: string; visibleOrgIds: string[] };
} = { orgId: ORG_ID, partner: null };
vi.mock('../middleware/auth', () => ({
  authMiddleware: vi.fn((c: { set: (k: string, v: unknown) => void }, next: () => Promise<void>) => {
    const partner = authState.partner;
    c.set('auth', partner
      ? {
          user: { id: 'user-123', email: 'test@example.com', name: 'Test User' },
          scope: 'partner',
          partnerId: partner.partnerId,
          partnerOrgAccess: 'all',
          orgId: null,
          token: { sub: 'user-123' },
          accessibleOrgIds: partner.visibleOrgIds,
          canAccessOrg: (orgId: string) => partner.visibleOrgIds.includes(orgId),
        }
      : {
          user: { id: 'user-123', email: 'test@example.com', name: 'Test User' },
          scope: 'organization',
          partnerId: null,
          orgId: authState.orgId,
          token: { sub: 'user-123' },
          accessibleOrgIds: [authState.orgId],
          canAccessOrg: (orgId: string) => orgId === authState.orgId,
        });
    c.set('permissions', undefined);
    return next();
  }),
  requireMfa: vi.fn(() => async (_c: unknown, next: () => Promise<void>) => next()),
  requirePermission: vi.fn(() => async (_c: unknown, next: () => Promise<void>) => next()),
  requireScope: vi.fn(() => async (_c: unknown, next: () => Promise<void>) => next()),
  withAuthDbAccessContext: vi.fn(async (auth: { accessibleOrgIds?: string[] | null }, fn: () => Promise<unknown>) =>
    inContext({ accessibleOrgIds: auth.accessibleOrgIds ?? null }, fn)),
}));
vi.mock('../services/flows/conversion/claims', async () =>
  (await import('../__tests__/helpers/noConversionClaims')).noConversionClaims());
vi.mock('../services/flows/conversion/legacyWebhookForward', () => ({ forwardLegacyWebhook: vi.fn(async () => null) }));
vi.mock('../services/eventBus', () => ({ publishEvent: vi.fn(async () => 'event-id') }));
vi.mock('../services/partnerWideAccess', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/partnerWideAccess')>();
  return { ...actual, canManagePartnerWidePolicies: vi.fn(actual.canManagePartnerWidePolicies) };
});
// Each organization's devices: `dev-a` in org-a, `dev-b` in org-b.
vi.mock('../services/deploymentEngine', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/deploymentEngine')>()),
  resolveDeploymentTargets: vi.fn(async (target: { orgId: string }) => devicesByOrg.get(target.orgId) ?? []),
}));
const devicesByOrg = new Map<string, string[]>();

import { automationRoutes, automationWebhookRoutes } from './automations';
import { db } from '../db';
import { enqueueAutomationRun } from '../jobs/automationWorker';
import { writeAuditEvent, writeRouteAudit } from '../services/auditEvents';
import { createAutomationRunRecord } from '../services/automationRuntime';
import { automationTenantReads, tenantOrgByDevice, tenantStatusByOrg } from '../__tests__/tenantWorkFixture';
import { automationResourceBindings, automationRuns, automations, organizations } from '../db/schema';
import { resolveAutomationWebhookOwnerContext } from '../services/automationWebhookContext';
import { canManagePartnerWidePolicies } from '../services/partnerWideAccess';

const MANUAL_ROW = {
  id: AUTOMATION_ID,
  name: 'Automation One',
  orgId: ORG_ID,
  partnerId: null,
  enabled: true,
  runCount: 0,
  trigger: { type: 'manual' },
  actions: [{ type: 'execute_command', command: 'echo ok' }],
  conditions: null,
  onFailure: 'stop',
  notificationTargets: null,
  createdBy: 'user-123',
  managedByAgentId: null,
  managedByMonitorId: null,
};
const WEBHOOK_ROW = { ...MANUAL_ROW, name: 'Webhook Automation', trigger: { type: 'webhook', secret: 'secret-123' } };

function automationReads(row: unknown) {
  vi.mocked(db.select).mockReturnValue({
    from: vi.fn().mockReturnValue({
      where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([row]) }),
    }),
  } as never);
}

function app() {
  const instance = new Hono();
  instance.route('/automations/webhooks', automationWebhookRoutes);
  instance.route('/automations', automationRoutes);
  return instance;
}

function signedWebhookRequest(eventId: string) {
  const rawBody = JSON.stringify({ ping: true, eventId });
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = `sha256=${createHmac('sha256', 'secret-123').update(`${timestamp}.${rawBody}`).digest('hex')}`;
  return app().request(`/automations/webhooks/${AUTOMATION_ID}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-breeze-timestamp': timestamp,
      'x-breeze-signature': signature,
      'x-breeze-event-id': eventId,
    },
    body: rawBody,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  authState.orgId = ORG_ID;
  authState.partner = null;
  dbContext.current = null;
  devicesByOrg.clear();
});

describe('run now through the real run creation', () => {
  it.each(['trigger', 'run'])('POST /:id/%s for a suspended organization answers 409 TENANT_INACTIVE and creates nothing', async (path) => {
    tenantStatusByOrg.set(ORG_ID, { orgStatus: 'suspended' });
    automationReads(MANUAL_ROW);

    const res = await app().request(`/automations/${AUTOMATION_ID}/${path}`, {
      method: 'POST',
      headers: { Authorization: 'Bearer valid-token' },
    });

    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'TENANT_INACTIVE' });
    expect(createAutomationRunRecord).toHaveBeenCalledTimes(1);
    expect(automationTenantReads).toEqual([{ kind: 'orgs', ids: [ORG_ID] }]);
    expect(db.insert).not.toHaveBeenCalled();
    expect(db.transaction).not.toHaveBeenCalled();
    expect(enqueueAutomationRun).not.toHaveBeenCalled();
    expect(writeRouteAudit).toHaveBeenCalledTimes(1);
    expect(writeRouteAudit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: 'automation.trigger',
      result: 'denied',
      details: expect.objectContaining({ reason: 'owner_inactive' }),
    }));
  });

  it('a caller without access to the automation gets 404, and no tenant status is read', async () => {
    tenantStatusByOrg.set(ORG_ID, { orgStatus: 'suspended' });
    authState.orgId = 'org-other';
    automationReads(MANUAL_ROW);

    const res = await app().request(`/automations/${AUTOMATION_ID}/run`, {
      method: 'POST',
      headers: { Authorization: 'Bearer valid-token' },
    });

    expect(res.status).toBe(404);
    expect(createAutomationRunRecord).not.toHaveBeenCalled();
    expect(automationTenantReads).toEqual([]);
    expect(enqueueAutomationRun).not.toHaveBeenCalled();
  });
});

describe('the webhook trigger through the real run creation', () => {
  it('an owner that stopped being active before the run was created gets 403, a denied entry and no run', async () => {
    tenantStatusByOrg.set(ORG_ID, { orgStatus: 'churned' });
    automationReads(WEBHOOK_ROW);

    const res = await signedWebhookRequest('event-real-check-1');

    expect(res.status).toBe(403);
    expect(createAutomationRunRecord).toHaveBeenCalledTimes(1);
    expect(automationTenantReads).toEqual([{ kind: 'orgs', ids: [ORG_ID] }]);
    expect(db.insert).not.toHaveBeenCalled();
    expect(db.transaction).not.toHaveBeenCalled();
    expect(enqueueAutomationRun).not.toHaveBeenCalled();
    expect(writeAuditEvent).toHaveBeenCalledTimes(1);
    expect(writeAuditEvent).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      orgId: ORG_ID,
      action: 'automation.trigger.webhook',
      result: 'denied',
      details: { triggeredBy: 'webhook', reason: 'owner_inactive' },
    }));
  });
});

describe('the webhook trigger of a partner-wide automation, through the real run creation', () => {
  const PARTNER_WEBHOOK_ROW = {
    ...WEBHOOK_ROW,
    id: AUTOMATION_ID,
    orgId: null,
    partnerId: PARTNER_ID,
    conditions: { type: 'all' },
  };
  const PARTNER_ORGS = ['org-a', 'org-b'];

  /** A database that answers by table, hiding organizations outside the tenant context. */
  function partnerDatabase() {
    const rowsFor = (table: unknown): unknown[] => {
      if (table === automations) return [PARTNER_WEBHOOK_ROW];
      if (table === organizations) {
        const visible = dbContext.current?.accessibleOrgIds ?? null;
        return PARTNER_ORGS.filter((id) => visible === null || visible.includes(id)).map((id) => ({ id }));
      }
      if (table === automationResourceBindings) return [];
      if (table === automationRuns) return [];
      return [];
    };
    const query = (table: unknown) => {
      const chain: Record<string, unknown> = {};
      for (const method of ['where', 'limit', 'innerJoin', 'leftJoin', 'orderBy', 'for']) chain[method] = () => chain;
      chain.then = (resolve: (rows: unknown[]) => unknown, reject: (err: unknown) => unknown) =>
        Promise.resolve(rowsFor(table)).then(resolve, reject);
      return chain;
    };
    vi.mocked(db.select).mockImplementation((() => ({ from: query })) as never);
    // The started-event read: the run's device organizations, each with its partner.
    vi.mocked(db.selectDistinct).mockImplementation((() => ({
      from: () => ({ innerJoin: () => ({ where: async () => [{ orgId: 'org-a', partnerId: PARTNER_ID }] }) }),
    })) as never);
    vi.mocked(db.insert).mockImplementation((() => ({
      values: (values: { devicesTargeted: number }) => {
        const returning = async () => [{ id: 'run-1', status: 'running', devicesTargeted: values.devicesTargeted, startedAt: new Date() }];
        // A webhook run is inserted against its delivery's unique key.
        return { returning, onConflictDoNothing: () => ({ returning }) };
      },
    })) as never);
    vi.mocked(db.update).mockImplementation((() => ({ set: () => ({ where: async () => undefined }) })) as never);
    vi.mocked(db.transaction).mockImplementation((async (fn: (tx: unknown) => unknown) => fn(db)) as never);
    // The webhook's owner context: the partner's active or trial organizations.
    vi.mocked(resolveAutomationWebhookOwnerContext).mockImplementation(async () => ({
      scope: 'partner',
      orgId: null,
      accessibleOrgIds: PARTNER_ORGS.filter((id) => !tenantStatusByOrg.has(id)
        || ['active', 'trial'].includes(tenantStatusByOrg.get(id)?.orgStatus ?? 'active')),
      accessiblePartnerIds: [PARTNER_ID],
      currentPartnerId: PARTNER_ID,
      userId: null,
      label: 'automations.webhook',
    }) as never);
  }

  beforeEach(() => {
    tenantOrgByDevice.set('dev-a', 'org-a');
    tenantOrgByDevice.set('dev-b', 'org-b');
    devicesByOrg.set('org-a', ['dev-a']);
    devicesByOrg.set('org-b', ['dev-b']);
    partnerDatabase();
  });

  it('with no active target organization: the owner refusal, no run record, one denied entry naming the partner', async () => {
    tenantStatusByOrg.set('org-a', { orgStatus: 'suspended' });
    tenantStatusByOrg.set('org-b', { orgStatus: 'churned' });

    const res = await signedWebhookRequest('event-partner-none-active');

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Automation owner is not active' });
    expect(db.insert).not.toHaveBeenCalled();
    expect(db.transaction).not.toHaveBeenCalled();
    expect(enqueueAutomationRun).not.toHaveBeenCalled();
    expect(writeAuditEvent).toHaveBeenCalledTimes(1);
    expect(writeAuditEvent).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      orgId: null,
      partnerId: PARTNER_ID,
      action: 'automation.trigger.webhook',
      result: 'denied',
      details: { triggeredBy: 'webhook', reason: 'no_active_target_organization' },
    }));
  });

  describe('run now by a partner admin, whose request context hides organizations that are not active', () => {
    function asPartnerAdmin() {
      authState.partner = {
        partnerId: PARTNER_ID,
        visibleOrgIds: PARTNER_ORGS.filter((id) => !tenantStatusByOrg.has(id)
          || ['active', 'trial'].includes(tenantStatusByOrg.get(id)?.orgStatus ?? 'active')),
      };
    }

    it.each(['trigger', 'run'])('POST /:id/%s with no active target organization: 409 TENANT_INACTIVE, a denied entry, no run record', async (path) => {
      tenantStatusByOrg.set('org-a', { orgStatus: 'suspended' });
      tenantStatusByOrg.set('org-b', { orgStatus: 'suspended' });
      asPartnerAdmin();

      const res = await app().request(`/automations/${AUTOMATION_ID}/${path}`, {
        method: 'POST',
        headers: { Authorization: 'Bearer valid-token' },
      });

      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ code: 'TENANT_INACTIVE' });
      expect(createAutomationRunRecord).not.toHaveBeenCalled();
      expect(db.insert).not.toHaveBeenCalled();
      expect(enqueueAutomationRun).not.toHaveBeenCalled();
      expect(writeRouteAudit).toHaveBeenCalledTimes(1);
      expect(writeRouteAudit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        action: 'automation.trigger',
        result: 'denied',
        details: expect.objectContaining({ reason: 'no_active_target_organization' }),
      }));
    });

    it('with one active organization: triggered, for that organization\'s devices only', async () => {
      tenantStatusByOrg.set('org-b', { orgStatus: 'suspended' });
      asPartnerAdmin();

      const res = await app().request(`/automations/${AUTOMATION_ID}/trigger`, {
        method: 'POST',
        headers: { Authorization: 'Bearer valid-token' },
      });

      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ message: 'Automation triggered' });
      expect(enqueueAutomationRun).toHaveBeenCalledWith('run-1', ['dev-a']);
    });

    it('a partner user without full organization access gets the partner-wide refusal, and no tenant status is read', async () => {
      tenantStatusByOrg.set('org-a', { orgStatus: 'suspended' });
      tenantStatusByOrg.set('org-b', { orgStatus: 'suspended' });
      asPartnerAdmin();
      vi.mocked(canManagePartnerWidePolicies).mockReturnValueOnce(false).mockReturnValueOnce(false);

      const res = await app().request(`/automations/${AUTOMATION_ID}/trigger`, {
        method: 'POST',
        headers: { Authorization: 'Bearer valid-token' },
      });

      expect(res.status).toBe(403);
      expect(automationTenantReads).toEqual([]);
      expect(createAutomationRunRecord).not.toHaveBeenCalled();
    });
  });

  it('with one active organization: accepted, a run for that organization\'s devices only, and the entry names the partner', async () => {
    tenantStatusByOrg.set('org-b', { orgStatus: 'suspended' });

    const res = await signedWebhookRequest('event-partner-one-active');

    expect(res.status).toBe(202);
    expect(createAutomationRunRecord).toHaveBeenCalledTimes(1);
    expect(enqueueAutomationRun).toHaveBeenCalledWith('run-1', ['dev-a']);
    expect(writeAuditEvent).toHaveBeenCalledTimes(1);
    expect(writeAuditEvent).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      orgId: null,
      partnerId: PARTNER_ID,
      action: 'automation.trigger.webhook',
      details: expect.objectContaining({ runId: 'run-1', devicesTargeted: 1 }),
    }));
    expect(vi.mocked(writeAuditEvent).mock.calls[0]![1]).not.toHaveProperty('result');
  });

  it('with active organizations and no matching device: accepted as a zero-device run', async () => {
    devicesByOrg.clear();

    const res = await signedWebhookRequest('event-partner-no-device');

    expect(res.status).toBe(202);
    expect(enqueueAutomationRun).toHaveBeenCalledWith('run-1', []);
    expect(writeAuditEvent).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      partnerId: PARTNER_ID,
      details: expect.objectContaining({ devicesTargeted: 0 }),
    }));
  });

  it('an organization-owned automation\'s accepted entry names its organization and no partner', async () => {
    vi.mocked(db.select).mockImplementation((() => ({
      from: (table: unknown) => {
        const rows = table === automations
          ? [WEBHOOK_ROW]
          : table === organizations ? [{ id: ORG_ID, partnerId: 'partner-123' }] : [];
        const chain: Record<string, unknown> = {};
        for (const method of ['where', 'limit', 'innerJoin', 'leftJoin', 'orderBy', 'for']) chain[method] = () => chain;
        chain.then = (resolve: (value: unknown[]) => unknown) => Promise.resolve(rows).then(resolve);
        return chain;
      },
    })) as never);
    vi.mocked(db.selectDistinct).mockImplementation((() => ({ from: () => ({ where: async () => [] }) })) as never);
    vi.mocked(resolveAutomationWebhookOwnerContext).mockResolvedValue({
      scope: 'organization',
      orgId: ORG_ID,
      accessibleOrgIds: [ORG_ID],
      accessiblePartnerIds: [],
      currentPartnerId: 'partner-123',
      userId: null,
      label: 'automations.webhook',
    } as never);

    const res = await signedWebhookRequest('event-org-accepted');

    expect(res.status).toBe(202);
    const entry = vi.mocked(writeAuditEvent).mock.calls[0]![1] as unknown as Record<string, unknown>;
    expect(entry).toMatchObject({ orgId: ORG_ID, action: 'automation.trigger.webhook' });
    expect(entry).not.toHaveProperty('partnerId');
  });
});
