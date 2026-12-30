import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';
import { createHmac } from 'crypto';
import { JOB_FLOW_STILL_ON_MESSAGE } from '../services/automationDelete';
import { automationRoutes, automationWebhookRoutes } from './automations';

// W06 R1 (#5221, Decision 8): with Flows enabled (the default) POST /automations
// answers 410. The legacy create suites below run with Flows off; the R1 suite
// sets the flag itself.
beforeEach(() => { vi.stubEnv('FLOWS_ENABLED', 'false'); });
afterEach(() => { vi.unstubAllEnvs(); });

// #7347: models withAuthDbAccessContext as a fresh transaction that COMMITS
// when its callback resolves (or throws "commit failed" when `failNextCommit`).
// `stack` is the currently-open contexts, `committed` the ids that committed.
const authDbContexts = vi.hoisted(() => ({
  seq: 0,
  stack: [] as number[],
  committed: new Set<number>(),
  failNextCommit: false,
}));

const {
  resolveAutomationReferencesForOwnerMock,
  replaceAutomationResourceBindingsMock,
  projectAutomationRunsToSitesMock,
  scanProjectedAutomationRunsMock,
} = vi.hoisted(() => ({
  resolveAutomationReferencesForOwnerMock: vi.fn(),
  replaceAutomationResourceBindingsMock: vi.fn(),
  projectAutomationRunsToSitesMock: vi.fn(),
  scanProjectedAutomationRunsMock: vi.fn(),
}));

// Tool Catalog W06 (#5221) B1: the conversion summary on reads and the shadow
// reset on edits come from the ledger leaf module.
const { conversionSummariesForMock, resetShadowIfChangedMock } = vi.hoisted(() => ({
  conversionSummariesForMock: vi.fn(async () => new Map()),
  resetShadowIfChangedMock: vi.fn(async () => false),
}));
vi.mock('../services/flows/conversion/ledger', () => ({
  conversionSummariesFor: conversionSummariesForMock,
  resetShadowIfChanged: resetShadowIfChangedMock,
}));

vi.mock('../services/automationReadProjection', () => ({
  projectAutomationRunsToSites: projectAutomationRunsToSitesMock,
  scanProjectedAutomationRuns: scanProjectedAutomationRunsMock,
}));

// #13827: a config-policy run answers to a reader of its policy. The policy
// read is the seam; the projection and serializers stay real.
const readableConfigPolicyMock = vi.hoisted(() => vi.fn());
vi.mock('../services/configPolicyAutomationRuns', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/configPolicyAutomationRuns')>()),
  readableConfigPolicy: readableConfigPolicyMock,
}));

vi.mock('../jobs/automationWorker', () => ({
  enqueueAutomationRun: vi.fn(async () => ({ enqueued: true, jobId: 'job-1' }))
}));

const captureExceptionMock = vi.hoisted(() => vi.fn());
vi.mock('../services/sentry', () => ({ captureException: captureExceptionMock }));

vi.mock('../services/redis', () => ({
  getRedis: vi.fn(() => null)
}));

vi.mock('../services/automationRuntime', () => ({
  AutomationValidationError: class AutomationValidationError extends Error {},
  assertAutomationHasActiveTargetOrganization: vi.fn(async () => undefined),
  createAutomationRunRecord: vi.fn(async () => ({
    run: {
      id: 'run-1',
      automationId: '11111111-1111-4111-8111-111111111111',
      triggeredBy: 'manual:user-123',
      status: 'running',
      devicesTargeted: 2,
      devicesSucceeded: 0,
      devicesFailed: 0,
      startedAt: new Date(),
      completedAt: null,
      logs: [],
      createdAt: new Date()
    },
    targetDeviceIds: ['device-1', 'device-2']
  })),
  normalizeAutomationActions: vi.fn((actions) => actions),
  normalizeAutomationTrigger: vi.fn((trigger) => trigger),
  normalizeNotificationTargets: vi.fn((targets) => targets ?? {}),
  resolveAutomationReferencesForOwner: resolveAutomationReferencesForOwnerMock,
  replaceAutomationResourceBindings: replaceAutomationResourceBindingsMock,
  withWebhookDefaults: vi.fn((trigger) => trigger),
  checkAutomationTargetsWithinSiteScope: vi.fn(async () => ({
    ok: true,
    outOfScopeDeviceIds: [],
    unbounded: false,
  })),
}));

const { resolveOwnedAutomationReferencesMock } = vi.hoisted(() => ({
  resolveOwnedAutomationReferencesMock: vi.fn(),
}));
vi.mock('../services/automationReferenceAuthorization', () => ({
  AutomationReferenceAuthorizationError: class AutomationReferenceAuthorizationError extends Error {
    readonly code = 'unknown_or_unauthorized_reference';
    constructor() {
      super('Unknown or unauthorized automation reference');
    }
  },
  resolveOwnedAutomationReferences: resolveOwnedAutomationReferencesMock,
}));

// #8598 — target-shape validation has its own unit suite
// (services/automationTargetValidation.test.ts); here it is a seam the
// create/update routes must call, defaulting to "valid".
const { validateAutomationTargetConditionsMock } = vi.hoisted(() => ({
  validateAutomationTargetConditionsMock: vi.fn(async (_input?: unknown): Promise<Record<string, unknown>> => ({ ok: true })),
}));
vi.mock('../services/automationTargetValidation', () => ({
  validateAutomationTargetConditions: validateAutomationTargetConditionsMock,
}));

// What a delete takes with it (run history, the flow a moved-back Job left on) has
// its own suites (automationDeleteFlows.integration.test.ts and
// services/automationDelete.test.ts); here it is the seam DELETE must call.
const { deleteAutomationMock } = vi.hoisted(() => ({
  deleteAutomationMock: vi.fn(async (_auth?: unknown, _automationId?: unknown): Promise<Record<string, unknown>> => ({ deleted: true, disabledFlows: [] })),
}));
vi.mock('../services/automationDelete', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/automationDelete')>()), deleteAutomation: deleteAutomationMock,
}));

vi.mock('../db', () => ({
  db: {
    select: vi.fn(() => ({
      from: vi.fn(() => ({
        where: vi.fn(() => ({
          limit: vi.fn(() => Promise.resolve([]))
        }))
      }))
    })),
    insert: vi.fn(() => ({
      values: vi.fn(() => ({
        returning: vi.fn(() => Promise.resolve([]))
      }))
    })),
    update: vi.fn(() => ({
      set: vi.fn(() => ({
        where: vi.fn(() => ({
          returning: vi.fn(() => Promise.resolve([]))
        }))
      }))
    })),
    delete: vi.fn(() => ({
      where: vi.fn(() => Promise.resolve())
    })),
    transaction: vi.fn(),
  },
  runOutsideDbContext: vi.fn((fn: () => any) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => any) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => any) => fn())
}));

const WEBHOOK_OWNER_CONTEXT = {
  scope: 'organization',
  orgId: 'org-123',
  accessibleOrgIds: ['org-123'],
  accessiblePartnerIds: [],
  currentPartnerId: 'partner-123',
  userId: null,
  label: 'automations.webhook',
};
vi.mock('../services/automationWebhookContext', () => ({
  resolveAutomationWebhookOwnerContext: vi.fn(async () => WEBHOOK_OWNER_CONTEXT),
}));

vi.mock('../db/schema', () => ({
  // managedAutomationOwnerIsLive (the delete-path liveness probe) reads
  // ai_agents through the same schema module.
  aiAgents: {},
  automations: {},
  automationRuns: {},
  automationRunDeviceResults: {},
  automationActionResults: {},
  configurationPolicies: {},
  policies: {},
  policyCompliance: {},
  organizations: {},
  devices: {},
  scripts: {},
  scriptExecutions: {}
}));

// The run-detail route issues a final select for per-device results (#2023):
//   db.select().from().leftJoin().where().orderBy()
// Tests that reach a 200 must supply this via mockReturnValueOnce.
function deviceResultsSelectMock(rows: any[]) {
  return {
    from: vi.fn().mockReturnValue({
      innerJoin: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          orderBy: vi.fn().mockResolvedValue(rows),
        }),
      }),
    }),
  } as any;
}

/**
 * The run's script_executions rows (#3162) — same select shape as the
 * per-device results query, issued right after it inside the same Promise.all.
 * Captures the WHERE argument so a test can prove the query is keyed on
 * automation_run_id (dropping that predicate would otherwise return every
 * execution in the tenant and still pass).
 */
const capturedScriptExecWhere: unknown[] = [];
function scriptExecutionsSelectMock(rows: any[]) {
  return {
    from: vi.fn().mockReturnValue({
      innerJoin: vi.fn().mockReturnValue({
        leftJoin: vi.fn().mockReturnValue({
          where: vi.fn((condition: unknown) => {
            capturedScriptExecWhere.push(condition);
            return { orderBy: vi.fn().mockResolvedValue(rows) };
          }),
        }),
      }),
    }),
  } as any;
}

/**
 * The run's `execute_command` action results (#3188) — the agent's real
 * stdout for ad-hoc commands, which have no script_executions row. Issued
 * third inside the same Promise.all. Captures WHERE so a test can prove the
 * query is keyed on the run AND the action type.
 */
const capturedCommandResultsWhere: unknown[] = [];
function commandResultsSelectMock(rows: any[]) {
  return {
    from: vi.fn().mockReturnValue({
      innerJoin: vi.fn().mockReturnValue({
        where: vi.fn((condition: unknown) => {
          capturedCommandResultsWhere.push(condition);
          return { orderBy: vi.fn().mockResolvedValue(rows) };
        }),
      }),
    }),
  } as any;
}

// #3525 W05 — the cancel route delegates every state decision to the service.
const cancelAutomationRunMock = vi.hoisted(() => vi.fn());
vi.mock('../services/automationRunCancellation', () => ({
  cancelAutomationRun: cancelAutomationRunMock,
}));
// scriptCancellation reaches agentWs/commandQueue at module load; the route
// only needs the grace bound from it.
vi.mock('../services/scriptCancellation', () => ({
  MAX_GRACE_SECONDS: 30,
}));

vi.mock('../services/auditEvents', () => ({
  ANONYMOUS_ACTOR_ID: '00000000-0000-0000-0000-000000000000',
  writeRouteAudit: vi.fn(),
  writeAuditEvent: vi.fn(),
}));

const mockState: { permissions: any; auth: any } = { permissions: undefined, auth: undefined };

vi.mock('../middleware/auth', () => ({
  authMiddleware: vi.fn((c: any, next: any) => {
    c.set('auth', mockState.auth ?? {
      user: { id: 'user-123', email: 'test@example.com', name: 'Test User' },
      scope: 'organization',
      partnerId: null,
      orgId: 'org-123',
      token: { sub: 'user-123' },
      accessibleOrgIds: ['org-123'],
      canAccessOrg: (orgId: string) => orgId === 'org-123'
    });
    c.set('permissions', mockState.permissions);
    return next();
  }),
  requireMfa: vi.fn(() => async (_c: any, next: any) => next()),
  // The write routes' requireMfa above admits the request; the shared
  // software-deploy authority check reads the same claim.
  hasSatisfiedMfa: vi.fn(() => true),
  requirePermission: vi.fn(() => async (_c: any, next: any) => next()),
  requireScope: vi.fn(() => async (_c: any, next: any) => next()),
  withAuthDbAccessContext: vi.fn(async (_auth: any, fn: () => Promise<unknown>) => {
    const id = ++authDbContexts.seq;
    authDbContexts.stack.push(id);
    try {
      const result = await fn();
      if (authDbContexts.failNextCommit) {
        authDbContexts.failNextCommit = false;
        throw new Error('commit failed');
      }
      authDbContexts.committed.add(id);
      return result;
    } finally {
      authDbContexts.stack.pop();
    }
  }),
}));

// #5221 B2 — no conversion unless a test says so; the webhook claim cases set one.
vi.mock('../services/flows/conversion/claims', async () =>
  (await import('../__tests__/helpers/noConversionClaims')).noConversionClaims());
import { claimOccurrence, currentConversionForAutomation } from '../services/flows/conversion/claims';
// #5221 B6 — a switched Job's old URL forwards to its flow (the forwarder is unit-tested on its own).
vi.mock('../services/flows/conversion/legacyWebhookForward', () => ({ forwardLegacyWebhook: vi.fn(async () => null) }));
import { forwardLegacyWebhook } from '../services/flows/conversion/legacyWebhookForward';
import { db, withDbAccessContext, withSystemDbAccessContext } from '../db';
import { scripts as scriptsTable } from '../db/schema';
import { resolveAutomationWebhookOwnerContext } from '../services/automationWebhookContext';
import { enqueueAutomationRun } from '../jobs/automationWorker';
import { getRedis } from '../services/redis';
import { writeAuditEvent, writeRouteAudit } from '../services/auditEvents';
import { AutomationTenantInactiveError } from '../services/tenantWorkEligibility';
import { checkAutomationTargetsWithinSiteScope, createAutomationRunRecord, normalizeNotificationTargets } from '../services/automationRuntime';

// Saving a script or command action needs the saver's scripts:execute and
// reads every script it names (assertAutomationScriptAuthority). Fixtures that
// save one as a detail of what they test grant the permission and answer the
// script read with these.
const SCRIPTS_EXECUTE = { resource: 'scripts', action: 'execute' };
function holdingScriptsExecute(perms: Record<string, unknown> = {}) {
  return { ...perms, permissions: [...((perms.permissions as unknown[] | undefined) ?? []), SCRIPTS_EXECUTE] };
}
function scriptLookupOnce(scriptIds: string[], orgId = 'org-123') {
  vi.mocked(db.select).mockReturnValueOnce({
    from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({
      limit: vi.fn().mockResolvedValue(scriptIds.map((id) => ({ id, orgId, isSystem: false }))),
    }) }),
  } as any);
}

describe('automations routes', () => {
  let app: Hono;

	  beforeEach(() => {
	    vi.clearAllMocks();
	    authDbContexts.stack.length = 0;
	    authDbContexts.committed.clear();
	    authDbContexts.failNextCommit = false;
	    capturedScriptExecWhere.length = 0;
	    capturedCommandResultsWhere.length = 0;
	    mockState.permissions = undefined;
	    mockState.auth = undefined;
	    vi.mocked(checkAutomationTargetsWithinSiteScope).mockResolvedValue({
	      ok: true,
	      outOfScopeDeviceIds: [],
	      unbounded: false,
	    } as any);
	    projectAutomationRunsToSitesMock.mockImplementation(async (runs: unknown[]) => runs);
	    validateAutomationTargetConditionsMock.mockImplementation(async () => ({ ok: true }));
	    scanProjectedAutomationRunsMock.mockResolvedValue({
	      rows: [], total: 0, statusCounts: { completed: 0, failed: 0, partial: 0 },
	    });
	    delete process.env.AUTOMATION_WEBHOOK_ALLOW_LEGACY_SECRET;
	    delete process.env.AUTOMATION_WEBHOOK_ALLOW_LOCAL_REPLAY_FALLBACK;
	    vi.mocked(getRedis).mockReturnValue(null);
	    resolveOwnedAutomationReferencesMock.mockReset().mockResolvedValue({
	      scriptsById: new Map(),
	      softwareCatalogsById: new Map(),
	      softwareVersionsByCatalogId: new Map(),
	      notificationChannelsById: new Map(),
	    });
	    resolveAutomationReferencesForOwnerMock.mockReset().mockResolvedValue({
	      scriptsById: new Map(),
	      softwareCatalogsById: new Map(),
	      softwareVersionsByCatalogId: new Map(),
	      notificationChannelsById: new Map(),
	    });
	    replaceAutomationResourceBindingsMock.mockReset().mockResolvedValue(undefined);
	    vi.mocked(db.transaction).mockImplementation(async (fn: any) => fn(db as any));
	    conversionSummariesForMock.mockReset().mockResolvedValue(new Map());
	    resetShadowIfChangedMock.mockReset().mockResolvedValue(false);
	    app = new Hono();
	    app.route('/automations/webhooks', automationWebhookRoutes);
	    app.route('/automations', automationRoutes);
	  });

  it('should list automations with pagination', async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([{ count: 2 }])
        })
      } as any)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            orderBy: vi.fn().mockReturnValue({
              limit: vi.fn().mockReturnValue({
                offset: vi.fn().mockResolvedValue([
                  { id: '11111111-1111-4111-8111-111111111111', name: 'Automation One' },
                  { id: 'auto-2', name: 'Automation Two' }
                ])
              })
            })
          })
        })
      } as any);

    const res = await app.request('/automations?limit=10&page=1', {
      method: 'GET',
      headers: { Authorization: 'Bearer valid-token' }
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data).toHaveLength(2);
    expect(body.pagination.total).toBe(2);
  });

  it('omits out-of-scope automation definitions and computes pagination from visible rows', async () => {
    mockState.permissions = { allowedSiteIds: ['site-allowed'] };
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          orderBy: vi.fn().mockReturnValue({
            limit: vi.fn().mockReturnValue({
              offset: vi.fn().mockResolvedValue([
                { id: '11111111-1111-4111-8111-111111111111', name: 'Visible', orgId: 'org-123' },
                { id: '22222222-2222-4222-8222-222222222222', name: 'Hidden', orgId: 'org-123' },
              ]),
            }),
          }),
        }),
      }),
    } as any);
    vi.mocked(checkAutomationTargetsWithinSiteScope)
      .mockResolvedValueOnce({ ok: true, outOfScopeDeviceIds: [], unbounded: false } as any)
      .mockResolvedValueOnce({ ok: false, outOfScopeDeviceIds: ['hidden'], unbounded: false } as any);

    const res = await app.request('/automations?limit=10&page=1', {
      headers: { Authorization: 'Bearer valid-token' },
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      data: [{ id: '11111111-1111-4111-8111-111111111111', name: 'Visible' }],
      pagination: { total: 1 },
    });
  });

  it('scans beyond a full hidden definition page to preserve visible pagination', async () => {
    mockState.permissions = { allowedSiteIds: ['site-allowed'] };
    const queryPage = (rows: unknown[]) => ({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          orderBy: vi.fn().mockReturnValue({
            limit: vi.fn().mockReturnValue({ offset: vi.fn().mockResolvedValue(rows) }),
          }),
        }),
      }),
    });
    const hidden = Array.from({ length: 100 }, (_, index) => ({
      id: `hidden-${index}`, name: 'Hidden', orgId: 'org-123',
    }));
    vi.mocked(db.select)
      .mockReturnValueOnce(queryPage(hidden) as any)
      .mockReturnValueOnce(queryPage([{
        id: '11111111-1111-4111-8111-111111111111', name: 'Visible', orgId: 'org-123',
      }]) as any);
    vi.mocked(checkAutomationTargetsWithinSiteScope).mockImplementation(async (automation: any) => ({
      ok: automation.name === 'Visible', outOfScopeDeviceIds: [], unbounded: false,
    } as any));

    const res = await app.request('/automations?limit=10&page=1', {
      headers: { Authorization: 'Bearer valid-token' },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      data: [{ id: '11111111-1111-4111-8111-111111111111' }],
      pagination: { total: 1 },
    });
    expect(db.select).toHaveBeenCalledTimes(2);
  });

  describe('GET /automations jobCounts (Flows completion W01b #12435)', () => {
    const selectPage = (rows: unknown[]) => ({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          orderBy: vi.fn().mockReturnValue({
            limit: vi.fn().mockReturnValue({ offset: vi.fn().mockResolvedValue(rows) }),
          }),
        }),
      }),
    }) as any;
    const base = {
      orgId: 'org-123',
      retiredAt: null,
      managedByMonitorId: null,
      managedByAgentId: null,
      convertedToFlowId: null,
      trigger: { type: 'manual' },
    };

    it('GET /automations reports jobCounts.notMoved for standalone unswitched rows only', async () => {
      // The SQL predicate cannot be checked against the mocked schema; the
      // real-DB case in __tests__/integration/flowDraftRoutes.integration.test.ts
      // covers it. Here: the count query's FILTER column surfaces as
      // jobCounts.notMoved, with no extra query.
      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([{ count: 4, notMoved: 1 }]) }),
        } as any)
        .mockReturnValueOnce(selectPage([{ ...base, id: 'auto-1', name: 'One' }]));

      const res = await app.request('/automations?limit=10&page=1', {
        headers: { Authorization: 'Bearer valid-token' },
      });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.jobCounts).toEqual({ notMoved: 1 });
      expect(body.pagination.total).toBe(4);
      expect(db.select).toHaveBeenCalledTimes(2);
    });

    it("a site-limited caller's notMoved counts only rows within their sites", async () => {
      mockState.permissions = { allowedSiteIds: ['site-allowed'] };
      const rows = [
        { ...base, id: 'in-scope-plain', name: 'in-scope-plain', trigger: { type: 'event', filter: { eventType: 'x' } } },
        { ...base, id: 'out-of-scope', name: 'out-of-scope' },
        { ...base, id: 'monitor', name: 'monitor', managedByMonitorId: 'mon-1' },
        { ...base, id: 'agent', name: 'agent', managedByAgentId: 'agent-1' },
        { ...base, id: 'policy', name: 'policy', trigger: { type: 'event', filter: { _policyWorkflow: 'x' } } },
        { ...base, id: 'switched', name: 'switched', retiredAt: new Date(), convertedToFlowId: '33333333-3333-4333-8333-333333333333' },
        // No `filter` key at all: the SQL NULL trap; must still count.
        { ...base, id: 'no-filter', name: 'no-filter', trigger: { type: 'manual' } },
      ];
      vi.mocked(db.select).mockReturnValueOnce(selectPage(rows));
      vi.mocked(checkAutomationTargetsWithinSiteScope).mockImplementation(async (automation: any) => ({
        ok: automation.name !== 'out-of-scope', outOfScopeDeviceIds: [], unbounded: false,
      } as any));

      const res = await app.request('/automations?limit=10&page=1', {
        headers: { Authorization: 'Bearer valid-token' },
      });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.jobCounts).toEqual({ notMoved: 2 });
      expect(db.select).toHaveBeenCalledTimes(1);
    });

    it('a partner caller with no reachable org gets jobCounts.notMoved 0', async () => {
      mockState.auth = {
        user: { id: 'user-123', email: 'test@example.com', name: 'Test User' },
        scope: 'partner',
        partnerId: null,
        orgId: null,
        token: { sub: 'user-123' },
        accessibleOrgIds: [],
        canAccessOrg: () => false,
      };
      const res = await app.request('/automations?limit=10&page=1', {
        headers: { Authorization: 'Bearer valid-token' },
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        data: [],
        pagination: { page: 1, limit: 10, total: 0 },
        jobCounts: { notMoved: 0 },
      });
      expect(db.select).not.toHaveBeenCalled();
    });
  });

  // The web list renders the "Managed by AI agent" badge and its edit lock off
  // this field alone (#3824). `shapeAutomationForResponse` spreads the whole
  // row today, so the field rides along for free — this pins that, because
  // narrowing the list query to an explicit column set would silently unlock
  // every managed automation in the UI with no other test failing.
  it('carries managedByAgentId on the list response so the web edit lock can render', async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([{ count: 2 }])
        })
      } as any)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            orderBy: vi.fn().mockReturnValue({
              limit: vi.fn().mockReturnValue({
                offset: vi.fn().mockResolvedValue([
                  {
                    id: '11111111-1111-4111-8111-111111111111',
                    name: 'Triage agent — alert triage',
                    managedByAgentId: '22222222-2222-4222-8222-222222222222'
                  },
                  { id: 'auto-2', name: 'Ordinary automation', managedByAgentId: null }
                ])
              })
            })
          })
        })
      } as any);

    const res = await app.request('/automations?limit=10&page=1', {
      method: 'GET',
      headers: { Authorization: 'Bearer valid-token' }
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data[0].managedByAgentId).toBe('22222222-2222-4222-8222-222222222222');
    expect(body.data[1].managedByAgentId).toBeNull();
  });

  it('should get an automation by id with run history', async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              id: '11111111-1111-4111-8111-111111111111',
              name: 'Automation One',
              orgId: 'org-123',
              trigger: { type: 'manual' },
              runCount: 3
            }])
          })
        })
      } as any)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            orderBy: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([
                { id: 'run-1', status: 'completed' }
              ])
            })
          })
        })
      } as any)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([{
            totalRuns: 3,
            completedRuns: 2,
            failedRuns: 1,
            partialRuns: 0
          }])
        })
      } as any);

    const res = await app.request('/automations/11111111-1111-4111-8111-111111111111', {
      method: 'GET',
      headers: { Authorization: 'Bearer valid-token' }
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.id).toBe('11111111-1111-4111-8111-111111111111');
    expect(body.recentRuns).toHaveLength(1);
    expect(body.statistics.totalRuns).toBe(3);
  });

  it('GET /automations/:id has conversion null', async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              id: '11111111-1111-4111-8111-111111111111', name: 'Automation One', orgId: 'org-123', trigger: { type: 'manual' },
            }]),
          }),
        }),
      } as any)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ orderBy: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) }) }),
        }),
      } as any)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([{ totalRuns: 0, completedRuns: 0, failedRuns: 0, partialRuns: 0 }]),
        }),
      } as any);

    const res = await app.request('/automations/11111111-1111-4111-8111-111111111111', {
      method: 'GET',
      headers: { Authorization: 'Bearer valid-token' },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toHaveProperty('conversion', null);
    expect(conversionSummariesForMock).toHaveBeenCalledWith(['11111111-1111-4111-8111-111111111111']);
  });

  it('GET /automations carries each row\'s conversion (#5221)', async () => {
    const conversion = { id: '22222222-2222-4222-8222-222222222222', state: 'shadow', flowId: '33333333-3333-4333-8333-333333333333' };
    conversionSummariesForMock.mockResolvedValue(new Map([['a-1', conversion]]));
    vi.mocked(db.select)
      .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([{ count: 2 }]) }) } as any)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            orderBy: vi.fn().mockReturnValue({
              limit: vi.fn().mockReturnValue({
                offset: vi.fn().mockResolvedValue([
                  { id: 'a-1', name: 'One', orgId: 'org-123', trigger: { type: 'manual' } },
                  { id: 'a-2', name: 'Two', orgId: 'org-123', trigger: { type: 'manual' } },
                ]),
              }),
            }),
          }),
        }),
      } as any);
    const res = await app.request('/automations', { method: 'GET', headers: { Authorization: 'Bearer valid-token' } });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.map((r: any) => r.conversion)).toEqual([conversion, null]);
  });

  it('returns opaque not-found for an automation definition whose targets escape site scope', async () => {
    mockState.permissions = { allowedSiteIds: ['site-allowed'] };
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue([{
            id: '11111111-1111-4111-8111-111111111111',
            name: 'Hidden-target automation',
            orgId: 'org-123',
          }]),
        }),
      }),
    } as any);
    vi.mocked(checkAutomationTargetsWithinSiteScope).mockResolvedValueOnce({
      ok: false,
      outOfScopeDeviceIds: ['device-hidden'],
      unbounded: false,
    } as any);

    const res = await app.request('/automations/11111111-1111-4111-8111-111111111111', {
      headers: { Authorization: 'Bearer valid-token' },
    });

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Automation not found' });
    expect(db.select).toHaveBeenCalledTimes(1);
  });

  it('returns only the restricted run projection and its visible device output', async () => {
    mockState.permissions = { allowedSiteIds: ['site-allowed'] };
    const runId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const safeRun = {
      id: runId,
      automationId: '11111111-1111-4111-8111-111111111111',
      status: 'completed',
      devicesTargeted: 1,
      devicesSucceeded: 1,
      devicesFailed: 0,
      devicesCancelled: 0,
      startedAt: new Date('2026-09-05T00:00:10Z'),
      completedAt: new Date('2026-09-05T00:00:20Z'),
      logs: [{ level: 'info', message: 'visible-log', deviceId: 'device-visible' }],
    };
    vi.mocked(db.select)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ ...safeRun, devicesTargeted: 2 }]) }) }),
      } as any)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{
          id: safeRun.automationId, name: 'Visible automation', orgId: 'org-123',
        }]) }) }),
      } as any)
      .mockReturnValueOnce(deviceResultsSelectMock([{
        deviceId: 'device-visible', status: 'success', output: 'visible-output',
        hostname: 'visible-host', displayName: null, startedAt: safeRun.startedAt, completedAt: safeRun.completedAt,
      }]))
      .mockReturnValueOnce(scriptExecutionsSelectMock([]))
      .mockReturnValueOnce(commandResultsSelectMock([]));
    projectAutomationRunsToSitesMock.mockResolvedValueOnce([safeRun]);

    const res = await app.request(`/automations/runs/${runId}`, {
      headers: { Authorization: 'Bearer valid-token' },
    });
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body).toMatchObject({
      status: 'success', devicesTargeted: 1, devicesSucceeded: 1, devicesFailed: 0,
      startedAt: '2026-09-05T00:00:10.000Z', completedAt: '2026-09-05T00:00:20.000Z',
      logs: ['[info] visible-log'],
      deviceResults: [{ deviceId: 'device-visible', output: 'visible-output' }],
    });
    expect(JSON.stringify(body)).not.toContain('hidden');
  });

  it('returns opaque not-found for a run with no visible child', async () => {
    mockState.permissions = { allowedSiteIds: ['site-allowed'] };
    const runId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    vi.mocked(db.select)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{
          id: runId, automationId: '11111111-1111-4111-8111-111111111111', status: 'failed', logs: [],
        }]) }) }),
      } as any)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{
          id: '11111111-1111-4111-8111-111111111111', name: 'Automation', orgId: 'org-123',
        }]) }) }),
      } as any);
    projectAutomationRunsToSitesMock.mockResolvedValueOnce([]);

    const res = await app.request(`/automations/runs/${runId}`, {
      headers: { Authorization: 'Bearer valid-token' },
    });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Automation run not found' });
    expect(db.select).toHaveBeenCalledTimes(2);
  });

  it('uses the exact visible scan for restricted history pagination and status', async () => {
    mockState.permissions = { allowedSiteIds: ['site-allowed'] };
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{
        id: '11111111-1111-4111-8111-111111111111', name: 'Automation', orgId: 'org-123',
      }]) }) }),
    } as any);
    scanProjectedAutomationRunsMock.mockResolvedValueOnce({
      rows: [{ id: 'visible-after-hidden-page', status: 'failed', logs: [] }],
      total: 101,
      statusCounts: { completed: 0, failed: 101, partial: 0 },
    });

    const res = await app.request('/automations/11111111-1111-4111-8111-111111111111/runs?page=2&limit=100&status=failed', {
      headers: { Authorization: 'Bearer valid-token' },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      data: [{ id: 'visible-after-hidden-page', status: 'failed' }],
      pagination: { page: 2, limit: 100, total: 101 },
    });
    expect(scanProjectedAutomationRunsMock).toHaveBeenCalledWith({
      automationId: '11111111-1111-4111-8111-111111111111',
      allowedSiteIds: ['site-allowed'], offset: 100, limit: 100, status: 'failed',
    });
  });

  it('returns 404 without querying the database for a malformed automation id', async () => {
    const res = await app.request('/automations/not-a-uuid', {
      method: 'GET',
      headers: { Authorization: 'Bearer valid-token' }
    });

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Automation not found' });
    expect(db.select).not.toHaveBeenCalled();
  });

  it('returns 404 without querying the database for a malformed run id', async () => {
    const res = await app.request('/automations/runs/not-a-uuid', {
      method: 'GET',
      headers: { Authorization: 'Bearer valid-token' }
    });

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Automation run not found' });
    expect(db.select).not.toHaveBeenCalled();
  });

  it('should create an automation with trigger configuration', async () => {
    mockState.permissions = holdingScriptsExecute();
    scriptLookupOnce(['script-1']);
    vi.mocked(db.insert).mockReturnValue({
      values: vi.fn().mockReturnValue({
        returning: vi.fn().mockResolvedValue([{
          id: '11111111-1111-4111-8111-111111111111',
          name: 'Reboot Devices',
          orgId: 'org-123',
          trigger: { type: 'manual' },
          enabled: true
        }])
      })
    } as any);

    const res = await app.request('/automations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
      body: JSON.stringify({
        name: 'Reboot Devices',
        description: 'Reboot on schedule',
        enabled: true,
        trigger: { type: 'manual' },
        conditions: { type: 'all' },
        actions: [{ type: 'run_script', scriptId: 'script-1' }],
        onFailure: 'stop',
        notificationTargets: { emails: ['alerts@example.com'] }
      })
    });

    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.id).toBe('11111111-1111-4111-8111-111111111111');
    expect(body.trigger.type).toBe('manual');
  });

  describe('the time zone of a schedule is checked when it is saved', () => {
    const ID = '11111111-1111-4111-8111-111111111111';
    const UNKNOWN_ZONE = 'Not/A_Zone';
    const schedule = (over: Record<string, unknown> = {}) => ({ type: 'schedule', cronExpression: '0 9 * * *', timezone: 'UTC', ...over });
    const request = (method: string, path: string, body: unknown) => app.request(path, {
      method,
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
      body: JSON.stringify(body),
    });
    const expectZoneRefusal = async (res: Response, field: string) => {
      expect(res.status).toBe(400);
      expect(((await res.json()) as { issues: unknown }).issues).toEqual([
        expect.objectContaining({ path: [field, 'timezone'], message: 'Invalid IANA timezone' }),
      ]);
    };

    const mockCreate = () => {
      const values = vi.fn((row: Record<string, unknown>) => ({ returning: vi.fn().mockResolvedValue([row]) }));
      vi.mocked(db.insert).mockReset().mockReturnValue({ values } as any);
      return values;
    };
    const create = (trigger: Record<string, unknown>) => request('POST', '/automations', {
      name: 'Morning check', ...trigger, conditions: { type: 'all' }, actions: [{ type: 'create_alert', severity: 'low', title: 'x' }],
    });

    const mockUpdate = (trigger: unknown, enabled = true) => {
      const stored = {
        id: ID, name: 'Morning check', orgId: 'org-123', partnerId: null, enabled, trigger,
        conditions: null, actions: [], onFailure: 'stop', notificationTargets: null,
      };
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([stored]) }) }),
      } as any);
      const set = vi.fn((row: Record<string, unknown>) => ({
        where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([{ ...stored, ...row }]) }),
      }));
      vi.mocked(db.update).mockReset().mockReturnValue({ set } as any);
      return set;
    };

    beforeEach(() => { mockState.permissions = holdingScriptsExecute(); });

    it('a new automation with an unknown time zone is refused on the field', async () => {
      const values = mockCreate();
      await expectZoneRefusal(await create({ trigger: schedule({ timezone: UNKNOWN_ZONE }) }), 'trigger');
      await expectZoneRefusal(await create({ trigger: schedule({ timezone: '' }) }), 'trigger');
      await expectZoneRefusal(await create({ triggerType: 'schedule', triggerConfig: { cron: '0 9 * * *', timezone: UNKNOWN_ZONE } }), 'triggerConfig');
      expect(values).not.toHaveBeenCalled();
    });

    it.each(['America/Denver', 'US/Mountain', 'Etc/GMT+7', 'utc'])('a new automation in %s is saved', async (timezone) => {
      const values = mockCreate();
      expect((await create({ trigger: schedule({ timezone }) })).status).toBe(201);
      expect(values).toHaveBeenCalledWith(expect.objectContaining({ trigger: expect.objectContaining({ timezone }) }));
    });

    it('an update that sets an unknown time zone is refused on the field', async () => {
      const set = mockUpdate(schedule());
      await expectZoneRefusal(await request('PATCH', `/automations/${ID}`, { trigger: schedule({ timezone: UNKNOWN_ZONE }) }), 'trigger');
      expect(set).not.toHaveBeenCalled();
    });

    it('an update that leaves the stored schedule as it is is saved, whatever its time zone', async () => {
      const set = mockUpdate(schedule({ timezone: UNKNOWN_ZONE }));
      expect((await request('PATCH', `/automations/${ID}`, { name: 'Renamed' })).status).toBe(200);
      // The form sends the whole automation back.
      expect((await request('PATCH', `/automations/${ID}`, { name: 'Renamed', trigger: schedule({ timezone: UNKNOWN_ZONE }) })).status).toBe(200);
      expect(set).toHaveBeenCalledTimes(2);
    });

    it('an update that changes the schedule must name a known time zone', async () => {
      const set = mockUpdate(schedule({ timezone: UNKNOWN_ZONE }));
      await expectZoneRefusal(
        await request('PATCH', `/automations/${ID}`, { trigger: schedule({ timezone: UNKNOWN_ZONE, cronExpression: '0 10 * * *' }) }),
        'trigger',
      );
      expect((await request('PATCH', `/automations/${ID}`, { trigger: schedule({ timezone: 'Europe/Paris' }) })).status).toBe(200);
      expect(set).toHaveBeenCalledTimes(1);
    });

    it('turning on an automation whose stored time zone is unknown is refused on the field', async () => {
      const unknown = schedule({ timezone: UNKNOWN_ZONE });
      const set = mockUpdate(unknown, false);
      await expectZoneRefusal(await request('PATCH', `/automations/${ID}`, { enabled: true }), 'trigger');
      await expectZoneRefusal(await request('PATCH', `/automations/${ID}`, { enabled: true, trigger: unknown }), 'trigger');
      expect(set).not.toHaveBeenCalled();
      expect((await request('PATCH', `/automations/${ID}`, { enabled: true, trigger: schedule() })).status).toBe(200);
      expect((await request('PATCH', `/automations/${ID}`, { name: 'Renamed', enabled: false })).status).toBe(200);

      // On already, or not a schedule in an unknown zone: not checked.
      mockUpdate(unknown);
      expect((await request('PATCH', `/automations/${ID}`, { enabled: true, name: 'Renamed' })).status).toBe(200);
      for (const trigger of [schedule({ timezone: 'US/Mountain' }), { type: 'event', eventType: 'device.offline' }]) {
        mockUpdate(trigger, false);
        expect((await request('PATCH', `/automations/${ID}`, { enabled: true })).status).toBe(200);
      }
    });
  });

  // #12310: W06 R1 refused new Jobs while Flows was on (410
  // `automations_moved_to_flows`). A flow can only be drafted in AI chat, so
  // that left a tenant without AI unable to create any automation. The refusal
  // returns with the manual flow editor (#10336).
  describe('Job creation while Flows is on (#12310)', () => {
    const body = {
      name: 'New Job', trigger: { type: 'manual' }, conditions: { type: 'all' },
      actions: [{ type: 'run_script', scriptId: 'script-1' }], onFailure: 'stop',
    };
    const post = (payload: unknown = body) => app.request('/automations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
      body: JSON.stringify(payload),
    });
    const mockInsert = () => vi.mocked(db.insert).mockReturnValue({
      values: vi.fn().mockReturnValue({
        returning: vi.fn().mockResolvedValue([{
          id: '11111111-1111-4111-8111-111111111111', name: 'New Job', orgId: 'org-123',
          trigger: { type: 'manual' }, enabled: true,
        }]),
      }),
    } as any);

    it.each([['unset', undefined], ['true', 'true'], ['false', 'false']] as const)(
      'POST /automations creates a Job (FLOWS_ENABLED %s)', async (_label, value) => {
        if (value === undefined) vi.stubEnv('FLOWS_ENABLED', undefined as unknown as string);
        else vi.stubEnv('FLOWS_ENABLED', value);
        mockState.permissions = holdingScriptsExecute();
        scriptLookupOnce(['script-1']);
        mockInsert();
        const res = await post();
        expect(res.status).toBe(201);
        expect((await res.json()).id).toBe('11111111-1111-4111-8111-111111111111');
        expect(vi.mocked(db.insert)).toHaveBeenCalled();
      },
    );

    it('an invalid body is refused by validation (400), not by a Flows redirect', async () => {
      vi.stubEnv('FLOWS_ENABLED', 'true');
      const res = await post({ name: '' });
      expect(res.status).toBe(400);
      expect(vi.mocked(db.insert)).not.toHaveBeenCalled();
    });
  });

  // An automation's install runs under its creator: the software deployment it
  // creates carries the creator as requester. Saving an automation that
  // installs software therefore needs the saving user's own devices:execute
  // (and MFA), the rule configuration-policy automations already follow
  // (services/configPolicyCodeAuthoring.ts), judged on what the save keeps.
  describe('software install action needs the author\'s devices:execute', () => {
    const id = '11111111-1111-4111-8111-111111111111';
    const install = { type: 'deploy_software', catalogId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' };
    const notify = { type: 'send_notification', notificationChannelId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' };
    const withoutExecute = {
      permissions: [{ resource: 'automations', action: 'write' }, { resource: 'devices', action: 'read' }],
      partnerId: null, orgId: 'org-123', roleId: 'role-1', scope: 'organization',
    };
    const withExecute = {
      ...withoutExecute,
      permissions: [...withoutExecute.permissions, { resource: 'devices', action: 'execute' }],
    };

    function stored(actions: unknown[]) {
      const row = { id, orgId: 'org-123', name: 'Existing', trigger: { type: 'manual' }, actions };
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue([row]),
        }) }),
      } as any);
      const set = vi.fn((updates) => ({ where: vi.fn().mockReturnValue({
        returning: vi.fn().mockResolvedValue([{ ...row, ...updates }]),
      }) }));
      vi.mocked(db.update).mockReturnValue({ set } as any);
      return set;
    }

    function create(actions: unknown[]) {
      vi.mocked(db.insert).mockReturnValue({
        values: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([{ id, name: 'New', orgId: 'org-123', trigger: { type: 'manual' }, enabled: true, actions }]),
        }),
      } as any);
      return app.request('/automations', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'New', trigger: { type: 'manual' }, actions }),
      });
    }

    it('refuses a new install action from an author without devices:execute, before any write', async () => {
      mockState.permissions = withoutExecute;
      const res = await create([install]);
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ code: 'SOFTWARE_DEPLOY_EXECUTE_REQUIRED' });
      expect(db.transaction).not.toHaveBeenCalled();
    });

    it('saves the install action for an author who holds devices:execute', async () => {
      mockState.permissions = withExecute;
      const res = await create([install]);
      expect(res.status).toBe(201);
      expect(db.transaction).toHaveBeenCalled();
    });

    it('saves an automation without an install action for an author without devices:execute', async () => {
      mockState.permissions = withoutExecute;
      const res = await create([notify]);
      expect(res.status).toBe(201);
    });

    it.each(['PUT', 'PATCH'])('%s refuses adding an install action without devices:execute', async (method) => {
      mockState.permissions = withoutExecute;
      stored([notify]);
      const res = await app.request(`/automations/${id}`, {
        method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ actions: [notify, install] }),
      });
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ code: 'SOFTWARE_DEPLOY_EXECUTE_REQUIRED' });
      expect(db.transaction).not.toHaveBeenCalled();
    });

    it('refuses changing the catalog of an existing install action without devices:execute', async () => {
      mockState.permissions = withoutExecute;
      stored([install]);
      const res = await app.request(`/automations/${id}`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ actions: [{ ...install, catalogId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee' }] }),
      });
      expect(res.status).toBe(403);
    });

    it.each([
      ['a rename', { name: 'Renamed' }],
      ['new targets', { conditions: { deviceIds: ['ffffffff-ffff-4fff-8fff-ffffffffffff'] } }],
      ['enabling it', { enabled: true }],
      ['the same install action re-sent', { actions: [{ type: 'deploy_software', catalogId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' }] }],
    ])('refuses %s of an automation that installs software, without devices:execute', async (_label, body) => {
      mockState.permissions = withoutExecute;
      stored([install]);
      const res = await app.request(`/automations/${id}`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ code: 'SOFTWARE_DEPLOY_EXECUTE_REQUIRED' });
      expect(db.transaction).not.toHaveBeenCalled();
    });

    it('lets an edit that removes the install action through without devices:execute', async () => {
      mockState.permissions = withoutExecute;
      stored([install, notify]);
      const res = await app.request(`/automations/${id}`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ actions: [notify] }),
      });
      expect(res.status).toBe(200);
    });

    it('edits an automation that installs software for an editor who holds devices:execute', async () => {
      mockState.permissions = withExecute;
      stored([install]);
      const res = await app.request(`/automations/${id}`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Renamed' }),
      });
      expect(res.status).toBe(200);
    });

    // The save is judged again on the actions stored when its UPDATE takes the
    // row lock: another editor may have added an install action after this
    // request read the row.
    function storedNowAfterUpdate(actions: unknown[]) {
      const row = { id, orgId: 'org-123', name: 'Existing', trigger: { type: 'manual' }, actions };
      const set = vi.fn((updates) => ({ where: vi.fn().mockReturnValue({
        returning: vi.fn().mockResolvedValue([{ ...row, ...updates, actions }]),
      }) }));
      vi.mocked(db.update).mockReturnValue({ set } as any);
      return set;
    }

    it('refuses a save when an install action was added after it read the automation, without devices:execute', async () => {
      mockState.permissions = withoutExecute;
      stored([notify]);
      storedNowAfterUpdate([notify, install]);
      const res = await app.request(`/automations/${id}`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Renamed' }),
      });
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ code: 'SOFTWARE_DEPLOY_EXECUTE_REQUIRED' });
      expect(writeRouteAudit).not.toHaveBeenCalled();
    });

    it('binds references from the actions stored when the save takes the row lock', async () => {
      mockState.permissions = withExecute;
      stored([notify]);
      storedNowAfterUpdate([notify, install]);
      const res = await app.request(`/automations/${id}`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Renamed' }),
      });
      expect(res.status).toBe(200);
      expect(resolveAutomationReferencesForOwnerMock).toHaveBeenLastCalledWith(
        expect.anything(),
        expect.anything(),
        expect.arrayContaining([expect.objectContaining({ type: 'deploy_software' })]),
        expect.anything(),
      );
    });

    it('adds an install action for an editor who holds devices:execute', async () => {
      mockState.permissions = withExecute;
      stored([notify]);
      const res = await app.request(`/automations/${id}`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ actions: [notify, install] }),
      });
      expect(res.status).toBe(200);
    });

    // Turning an install automation off stops installs and starts none, so it
    // needs automations:write only; any other change in the same save is
    // still judged as an edit.
    it.each(['PUT', 'PATCH'])('%s turns an automation that installs software off without devices:execute', async (method) => {
      mockState.permissions = withoutExecute;
      const set = stored([install]);
      const res = await app.request(`/automations/${id}`, {
        method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled: false }),
      });
      expect(res.status).toBe(200);
      expect(set).toHaveBeenCalledWith(expect.objectContaining({ enabled: false }));
    });

    it('turns an automation that installs software off for an editor who holds devices:execute', async () => {
      mockState.permissions = withExecute;
      const set = stored([install]);
      const res = await app.request(`/automations/${id}`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled: false }),
      });
      expect(res.status).toBe(200);
      expect(set).toHaveBeenCalledWith(expect.objectContaining({ enabled: false }));
    });

    it('refuses turning it off together with another change, without devices:execute', async () => {
      mockState.permissions = withoutExecute;
      stored([install]);
      const res = await app.request(`/automations/${id}`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled: false, name: 'Renamed' }),
      });
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ code: 'SOFTWARE_DEPLOY_EXECUTE_REQUIRED' });
      expect(db.transaction).not.toHaveBeenCalled();
    });

    it('deletes an automation that installs software without devices:execute', async () => {
      mockState.permissions = withoutExecute;
      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{ id, orgId: 'org-123', name: 'Existing', trigger: { type: 'manual' }, actions: [install] }]),
          }) }),
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([{ count: 0 }]) }),
        } as any);
      const res = await app.request(`/automations/${id}`, { method: 'DELETE' });
      expect(res.status).toBe(200);
      expect(deleteAutomationMock).toHaveBeenCalledWith(expect.anything(), id);
    });
  });

  // A script or command action runs under the automation's creator, and an
  // edit keeps the creator. Saving an automation whose kept actions run a
  // script or a command therefore needs the saving user's own scripts:execute
  // and access to every script named, the rule configuration-policy
  // automations already follow (services/configPolicyCodeAuthoring.ts),
  // judged on what the save keeps, with the software-install rule's shape.
  describe('script and command actions need the author\'s scripts:execute', () => {
    const id = '11111111-1111-4111-8111-111111111111';
    const ownScriptId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const foreignScriptId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const runScript = { type: 'run_script', scriptId: ownScriptId };
    const foreignScript = { type: 'run_script', scriptId: foreignScriptId };
    const command = { type: 'execute_command', command: 'whoami' };
    const notify = { type: 'send_notification', notificationChannelId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' };
    const scriptRows = [
      { id: ownScriptId, orgId: 'org-123', isSystem: false },
      { id: foreignScriptId, orgId: 'org-999', isSystem: false },
    ];
    const withoutExecute = {
      permissions: [{ resource: 'automations', action: 'write' }, { resource: 'scripts', action: 'read' }],
      partnerId: null, orgId: 'org-123', roleId: 'role-1', scope: 'organization',
    };
    const withExecute = {
      ...withoutExecute,
      permissions: [...withoutExecute.permissions, { resource: 'scripts', action: 'execute' }],
    };

    // The automation row for the route's own reads; the scripts the gate
    // looks up, by the ids it asks for.
    function selects(row: Record<string, unknown> | null) {
      vi.mocked(db.select).mockImplementation((() => ({
        from: vi.fn((table: unknown) => ({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue(
              table === scriptsTable ? scriptRows : row ? [row] : [],
            ),
          }),
        })),
      })) as any);
    }

    function stored(actions: unknown[]) {
      const row = { id, orgId: 'org-123', name: 'Existing', trigger: { type: 'manual' }, actions };
      selects(row);
      const set = vi.fn((updates) => ({ where: vi.fn().mockReturnValue({
        returning: vi.fn().mockResolvedValue([{ ...row, ...updates }]),
      }) }));
      vi.mocked(db.update).mockReturnValue({ set } as any);
      return set;
    }

    // The actions stored when the save's UPDATE takes the row lock.
    function storedNowAfterUpdate(actions: unknown[]) {
      const row = { id, orgId: 'org-123', name: 'Existing', trigger: { type: 'manual' }, actions };
      const set = vi.fn((updates) => ({ where: vi.fn().mockReturnValue({
        returning: vi.fn().mockResolvedValue([{ ...row, ...updates, actions }]),
      }) }));
      vi.mocked(db.update).mockReturnValue({ set } as any);
      return set;
    }

    function create(actions: unknown[]) {
      selects(null);
      vi.mocked(db.insert).mockReturnValue({
        values: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([{ id, name: 'New', orgId: 'org-123', trigger: { type: 'manual' }, enabled: true, actions }]),
        }),
      } as any);
      return app.request('/automations', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'New', trigger: { type: 'manual' }, actions }),
      });
    }

    function edit(method: string, body: unknown) {
      return app.request(`/automations/${id}`, {
        method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
    }

    it.each([
      ['a script', runScript],
      ['a command', command],
    ])('refuses creating an automation that runs %s without scripts:execute, before any write', async (_label, action) => {
      mockState.permissions = withoutExecute;
      const res = await create([action]);
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ code: 'SCRIPTS_EXECUTE_REQUIRED' });
      expect(db.transaction).not.toHaveBeenCalled();
    });

    it.each([
      ['a script', runScript],
      ['a command', command],
    ])('creates an automation that runs %s for an author who holds scripts:execute', async (_label, action) => {
      mockState.permissions = withExecute;
      const res = await create([action]);
      expect(res.status).toBe(201);
      expect(db.transaction).toHaveBeenCalled();
    });

    it('refuses creating an automation that names a script outside the author\'s access', async () => {
      mockState.permissions = withExecute;
      const res = await create([foreignScript]);
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ code: 'SCRIPT_NOT_ACCESSIBLE' });
      expect(db.transaction).not.toHaveBeenCalled();
    });

    it('creates an automation that runs neither for an author without scripts:execute', async () => {
      mockState.permissions = withoutExecute;
      const res = await create([notify]);
      expect(res.status).toBe(201);
    });

    it.each([
      ['PUT', 'a script', runScript],
      ['PATCH', 'a script', runScript],
      ['PUT', 'a command', command],
      ['PATCH', 'a command', command],
    ])('%s refuses adding %s action without scripts:execute', async (method, _label, action) => {
      mockState.permissions = withoutExecute;
      stored([notify]);
      const res = await edit(method, { actions: [notify, action] });
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ code: 'SCRIPTS_EXECUTE_REQUIRED' });
      expect(db.transaction).not.toHaveBeenCalled();
    });

    it('refuses rewriting the command of an existing command action without scripts:execute', async () => {
      mockState.permissions = withoutExecute;
      stored([command]);
      const res = await edit('PUT', { actions: [{ ...command, command: 'net user' }] });
      expect(res.status).toBe(403);
      expect(db.transaction).not.toHaveBeenCalled();
    });

    it.each([
      ['a rename', { name: 'Renamed' }],
      ['new targets', { conditions: { deviceIds: ['ffffffff-ffff-4fff-8fff-ffffffffffff'] } }],
      ['enabling it', { enabled: true }],
    ])('refuses %s of an automation that runs a command, without scripts:execute', async (_label, body) => {
      mockState.permissions = withoutExecute;
      stored([command]);
      const res = await edit('PATCH', body);
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ code: 'SCRIPTS_EXECUTE_REQUIRED' });
      expect(db.transaction).not.toHaveBeenCalled();
    });

    it.each(['PUT', 'PATCH'])('%s turns an automation that runs a script off without scripts:execute', async (method) => {
      mockState.permissions = withoutExecute;
      const set = stored([runScript, command]);
      const res = await edit(method, { enabled: false });
      expect(res.status).toBe(200);
      expect(set).toHaveBeenCalledWith(expect.objectContaining({ enabled: false }));
    });

    it('refuses turning it off together with another change, without scripts:execute', async () => {
      mockState.permissions = withoutExecute;
      stored([runScript]);
      const res = await edit('PATCH', { enabled: false, name: 'Renamed' });
      expect(res.status).toBe(403);
      expect(db.transaction).not.toHaveBeenCalled();
    });

    it('lets an edit that removes the script and command actions through without scripts:execute', async () => {
      mockState.permissions = withoutExecute;
      stored([runScript, command, notify]);
      const res = await edit('PUT', { actions: [notify] });
      expect(res.status).toBe(200);
    });

    it.each([
      ['a rename', { name: 'Renamed' }],
      ['a new command', { actions: [{ ...command, command: 'hostname' }] }],
    ])('edits an automation that runs a script for an editor who holds scripts:execute (%s)', async (_label, body) => {
      mockState.permissions = withExecute;
      stored([runScript]);
      const res = await edit('PATCH', body);
      expect(res.status).toBe(200);
    });

    it('refuses swapping in a script outside the editor\'s access', async () => {
      mockState.permissions = withExecute;
      stored([runScript]);
      const res = await edit('PUT', { actions: [foreignScript] });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ code: 'SCRIPT_NOT_ACCESSIBLE' });
      expect(db.transaction).not.toHaveBeenCalled();
    });

    it.each([
      ['a script', runScript],
      ['a command', command],
    ])('refuses a save when %s action was added after it read the automation, without scripts:execute', async (_label, action) => {
      mockState.permissions = withoutExecute;
      stored([notify]);
      storedNowAfterUpdate([notify, action]);
      const res = await edit('PATCH', { name: 'Renamed' });
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ code: 'SCRIPTS_EXECUTE_REQUIRED' });
      expect(writeRouteAudit).not.toHaveBeenCalled();
    });

    it('refuses a save when a script outside the editor\'s access was added after it read the automation', async () => {
      mockState.permissions = withExecute;
      stored([notify]);
      storedNowAfterUpdate([notify, foreignScript]);
      const res = await edit('PATCH', { name: 'Renamed' });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ code: 'SCRIPT_NOT_ACCESSIBLE' });
      expect(writeRouteAudit).not.toHaveBeenCalled();
    });

    it('saves when a script action was added after it read the automation, for an editor who holds scripts:execute', async () => {
      mockState.permissions = withExecute;
      stored([notify]);
      storedNowAfterUpdate([notify, runScript]);
      const res = await edit('PATCH', { name: 'Renamed' });
      expect(res.status).toBe(200);
    });
  });

  describe('script action elevation at the HTTP boundary', () => {
    const id = '11111111-1111-4111-8111-111111111111';
    const elevated = { type: 'run_script', scriptId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', runAs: 'elevated' };
    const ordinary = { ...elevated, runAs: 'system' };

    // The editors here may run and edit scripts; elevation is what is under test.
    beforeEach(() => {
      const perms = holdingScriptsExecute();
      mockState.permissions = { ...perms, permissions: [...perms.permissions, { resource: 'scripts', action: 'write' }] };
    });

    function stored(actions: unknown[], orgId = 'org-123') {
      const row = { id, orgId, name: 'Existing', trigger: { type: 'manual' }, actions };
      const scriptRow = { id: elevated.scriptId, orgId: 'org-123', isSystem: false };
      vi.mocked(db.select).mockImplementation((() => ({
        from: vi.fn((table: unknown) => ({ where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue(table === scriptsTable ? [scriptRow] : [row]),
        }) })),
      })) as any);
      const set = vi.fn((updates) => ({ where: vi.fn().mockReturnValue({
        returning: vi.fn().mockResolvedValue([{ ...row, ...updates }]),
      }) }));
      vi.mocked(db.update).mockReturnValue({ set } as any);
      return set;
    }

    it('refuses elevated actions on create before any write', async () => {
      const res = await app.request('/automations', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'New', trigger: { type: 'manual' }, actions: [elevated] }),
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ code: 'elevated_automation_action_refused' });
      expect(db.transaction).not.toHaveBeenCalled();
    });

    it.each(['PUT', 'PATCH'])('%s preserves an existing elevated action when editing', async (method) => {
      const set = stored([elevated]);
      const actions = [{ ...elevated, parameters: { message: 'edited' } }];
      const res = await app.request(`/automations/${id}`, {
        method, headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Renamed', actions }),
      });
      expect(res.status).toBe(200);
      expect(set).toHaveBeenCalledWith(expect.objectContaining({ actions }));
      expect((await res.json()).actions[0].runAs).toBe('elevated');
    });

    it.each(['PUT', 'PATCH'])('%s preserves elevation on an unrelated save', async (method) => {
      const set = stored([elevated]);
      const res = await app.request(`/automations/${id}`, {
        method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Renamed' }),
      });
      expect(res.status).toBe(200);
      expect(set.mock.calls[0]?.[0]).not.toHaveProperty('actions');
      expect((await res.json()).actions[0].runAs).toBe('elevated');
    });

    it.each([
      { before: elevated, after: { type: 'run_script', script_id: elevated.scriptId, runAs: 'elevated' } },
      { before: { type: 'run_script', script_id: elevated.scriptId, runAs: 'elevated' }, after: elevated },
    ])('preserves elevation when the same script uses a different ID alias', async ({ before, after }) => {
      const set = stored([before]);
      const res = await app.request(`/automations/${id}`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ actions: [after] }),
      });
      expect(res.status).toBe(200);
      expect(set).toHaveBeenCalledWith(expect.objectContaining({ actions: [after] }));
    });

    it.each([
      { label: 'swapping the script in an elevated slot', before: [elevated], after: [{ ...elevated, scriptId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' }] },
      { label: 'swapping the script through the legacy alias', before: [elevated], after: [{ type: 'run_script', script_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', runAs: 'elevated' }] },
      { label: 'changing system to elevated', before: [ordinary], after: [elevated] },
      { label: 'appending elevated', before: [elevated], after: [elevated, elevated] },
      { label: 'moving elevated to an ordinary position', before: [elevated, ordinary], after: [ordinary, elevated] },
      { label: 'replacing a non-script action', before: [{ type: 'execute_command', command: 'true', runAs: 'elevated' }], after: [elevated] },
    ])('refuses $label on update', async ({ before, after }) => {
      stored(before);
      const res = await app.request(`/automations/${id}`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ actions: after }),
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ code: 'elevated_automation_action_refused' });
      expect(db.transaction).not.toHaveBeenCalled();
    });

    it('does not grant the exception for a foreign organization', async () => {
      stored([elevated], 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');
      const res = await app.request(`/automations/${id}`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ actions: [elevated] }),
      });
      expect(res.status).toBe(404);
      expect(db.update).not.toHaveBeenCalled();
    });

    it.each(['root', 1, {}])('rejects invalid script runAs %j rather than silently defaulting', async (runAs) => {
      const res = await app.request('/automations', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'New', trigger: { type: 'manual' }, actions: [{ ...ordinary, runAs }] }),
      });
      expect(res.status).toBe(400);
      expect(db.transaction).not.toHaveBeenCalled();
    });
  });

  it('rejects a foreign standalone reference before storing the automation or bindings', async () => {
    mockState.permissions = holdingScriptsExecute();
    scriptLookupOnce(['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa']);
    const insertSpy = vi.fn();
    const tx = { insert: insertSpy };
    vi.mocked(db.transaction).mockImplementation(async (fn: any) => fn(tx));
    resolveAutomationReferencesForOwnerMock.mockRejectedValueOnce(
      Object.assign(new Error('Unknown or unauthorized automation reference'), {
        code: 'unknown_or_unauthorized_reference',
      }),
    );

    const res = await app.request('/automations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
      body: JSON.stringify({
        name: 'Foreign script automation',
        trigger: { type: 'manual' },
        actions: [{
          type: 'run_script',
          scriptId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        }],
      }),
    });

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Unknown or unauthorized automation reference' });
    expect(insertSpy).toHaveBeenCalledTimes(0);
    expect(vi.mocked(db.insert)).toHaveBeenCalledTimes(0);
  });

  it('rejects user-authored ai_triage wiring before inserting an automation', async () => {
    const res = await app.request('/automations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
      body: JSON.stringify({
        name: 'Unmanaged triage',
        trigger: { type: 'event', eventType: 'alert.triggered' },
        actions: [{ type: 'ai_triage' }],
      }),
    });

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'ai_triage_is_system_managed' });
    expect(vi.mocked(db.insert)).not.toHaveBeenCalled();
  });

  it('encrypts and redacts webhook automation trigger secrets on create', async () => {
    mockState.permissions = holdingScriptsExecute();
    vi.mocked(db.insert).mockReturnValueOnce({
      values: vi.fn((values: any) => ({
        returning: vi.fn(() => Promise.resolve([{
          id: values.id,
          name: values.name,
          orgId: values.orgId,
          trigger: values.trigger,
          enabled: true,
          notificationTargets: {},
          createdAt: new Date(),
          updatedAt: new Date()
        }]))
      }))
    } as any);

    const res = await app.request('/automations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
      body: JSON.stringify({
        name: 'Webhook Automation',
        trigger: { type: 'webhook', secret: 'webhook-secret' },
        actions: [{ type: 'execute_command', command: 'echo ok' }]
      })
    });

    expect(res.status).toBe(201);
    const insertValues = vi.mocked(db.insert).mock.results[0]?.value.values.mock.calls[0][0];
    expect(insertValues.trigger.secret).not.toBe('webhook-secret');
    expect(String(insertValues.trigger.secret)).toMatch(/^enc:v1:/);
    const body = await res.json();
    expect(JSON.stringify(body)).not.toContain('webhook-secret');
    expect(body.trigger.secret).toEqual({
      redacted: true,
      hasSecret: true,
      masked: '********'
    });
  });

  it('should update automation enabled state', async () => {
    vi.mocked(db.select).mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue([{
            id: '11111111-1111-4111-8111-111111111111',
            name: 'Automation One',
            orgId: 'org-123',
            enabled: true,
            trigger: { type: 'manual' }
          }])
        })
      })
    } as any);
    vi.mocked(db.update).mockReturnValue({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([{
            id: '11111111-1111-4111-8111-111111111111',
            enabled: false,
            trigger: { type: 'manual' }
          }])
        })
      })
    } as any);

    const res = await app.request('/automations/11111111-1111-4111-8111-111111111111', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
      body: JSON.stringify({
        enabled: false
      })
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.enabled).toBe(false);
  });

  it.each([
    ['null', null], ['an empty object', {}], ['an empty list', []], ['no channels', { channelIds: [] }],
  ])('PUT with %s for notificationTargets stores no targets', async (_label, notificationTargets) => {
    // What the real normalizer answers for an empty value; the integration case
    // (automationFailureTargets) runs the real one.
    vi.mocked(normalizeNotificationTargets).mockReturnValueOnce(undefined);
    const id = '11111111-1111-4111-8111-111111111111';
    const before = {
      id, name: 'Automation One', orgId: 'org-123', partnerId: null, enabled: true, trigger: { type: 'manual' },
      conditions: null, actions: [], onFailure: 'notify', notificationTargets: { channelIds: ['channel-1', 'channel-2'] },
    };
    vi.mocked(db.select).mockReturnValue({
      from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([before]) }) }),
    } as any);
    const set = vi.fn().mockReturnValue({
      where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([{ ...before, notificationTargets: null }]) }),
    });
    vi.mocked(db.update).mockReturnValue({ set } as any);

    const res = await app.request(`/automations/${id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
      body: JSON.stringify({ onFailure: 'stop', notificationTargets }),
    });

    expect(res.status).toBe(200);
    // An `undefined` here would leave the stored channels in place.
    expect(set.mock.calls[0]![0].notificationTargets).toBeNull();
  });

  it('editing the automation resets shadow counters', async () => {
    const before = {
      id: '11111111-1111-4111-8111-111111111111', name: 'Automation One', orgId: 'org-123', partnerId: null, enabled: true,
      trigger: { type: 'manual' }, conditions: null, actions: [], onFailure: 'stop', notificationTargets: null,
    };
    vi.mocked(db.select).mockReturnValue({
      from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([before]) }) }),
    } as any);
    vi.mocked(db.update).mockReturnValue({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([{ ...before, onFailure: 'continue' }]) }),
      }),
    } as any);

    const res = await app.request('/automations/11111111-1111-4111-8111-111111111111', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
      body: JSON.stringify({ onFailure: 'continue' }),
    });
    expect(res.status).toBe(200);
    // Inside the update transaction, with the pre-edit row: the ledger compares its source digest with the stored row's.
    expect(resetShadowIfChangedMock).toHaveBeenCalledTimes(1);
    expect(resetShadowIfChangedMock).toHaveBeenCalledWith(db, {
      automationId: '11111111-1111-4111-8111-111111111111',
      previous: expect.objectContaining({ trigger: { type: 'manual' }, onFailure: 'stop' }),
    });
  });

  it.each(['PATCH', 'PUT'])('%s rejects even an enabled toggle on a managed automation', async (method) => {
    const agentId = '33333333-3333-4333-8333-333333333333';
    vi.mocked(db.select).mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue([{
            id: '11111111-1111-4111-8111-111111111111',
            name: 'Managed triage',
            orgId: 'org-123',
            managedByAgentId: agentId,
            enabled: true,
            trigger: { type: 'event', eventType: 'alert.triggered' },
          }]),
        }),
      }),
    } as any);

    const res = await app.request('/automations/11111111-1111-4111-8111-111111111111', {
      method,
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
      body: JSON.stringify({ enabled: false }),
    });

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: 'automation_managed_by_agent',
      agentId,
    });
    expect(vi.mocked(db.update)).not.toHaveBeenCalled();
  });

  it('rejects PATCHing an ai_triage action onto an ordinary automation', async () => {
    // The create gate alone is trivially bypassed: POST an ordinary automation,
    // then PATCH the system-managed action onto it.
    vi.mocked(db.select).mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue([{
            id: '11111111-1111-4111-8111-111111111111',
            name: 'Ordinary automation',
            orgId: 'org-123',
            managedByAgentId: null,
            enabled: true,
            conditions: [],
            trigger: { type: 'manual' },
          }]),
        }),
      }),
    } as any);

    const res = await app.request('/automations/11111111-1111-4111-8111-111111111111', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
      body: JSON.stringify({ actions: [{ type: 'ai_triage' }] }),
    });

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'ai_triage_is_system_managed' });
    expect(vi.mocked(db.update)).not.toHaveBeenCalled();
  });

  it('keeps ordinary automation updates unchanged when managedByAgentId is null', async () => {
    vi.mocked(db.select).mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue([{
            id: '11111111-1111-4111-8111-111111111111',
            name: 'Ordinary automation',
            orgId: 'org-123',
            managedByAgentId: null,
            enabled: true,
            conditions: [],
            trigger: { type: 'manual' },
          }]),
        }),
      }),
    } as any);
    vi.mocked(db.update).mockReturnValue({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([{
            id: '11111111-1111-4111-8111-111111111111',
            name: 'Ordinary automation',
            orgId: 'org-123',
            managedByAgentId: null,
            enabled: false,
            trigger: { type: 'manual' },
          }]),
        }),
      }),
    } as any);

    const res = await app.request('/automations/11111111-1111-4111-8111-111111111111', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
      body: JSON.stringify({ enabled: false }),
    });

    expect(res.status).toBe(200);
    expect(vi.mocked(db.update)).toHaveBeenCalled();
  });

  it('rejects an UPDATE from a site-restricted caller when the new target set escapes their sites', async () => {
    mockState.permissions = { allowedSiteIds: ['site-allowed'] };
    vi.mocked(db.select).mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue([{
            id: '11111111-1111-4111-8111-111111111111', name: 'Automation One', orgId: 'org-123',
            enabled: true, conditions: [], trigger: { type: 'manual' },
          }]),
        }),
      }),
    } as any);
    // Post-update target set resolves outside the caller's allowlist.
    vi.mocked(checkAutomationTargetsWithinSiteScope).mockResolvedValue({
      ok: false, outOfScopeDeviceIds: ['dev-out-of-site'], unbounded: false,
    } as any);

    const res = await app.request('/automations/11111111-1111-4111-8111-111111111111', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
      body: JSON.stringify({ trigger: { type: 'all' } }),
    });

    expect(res.status).toBe(403);
    expect(vi.mocked(checkAutomationTargetsWithinSiteScope)).toHaveBeenCalled();
    expect(vi.mocked(db.update)).not.toHaveBeenCalled();
  });

  it('allows an UPDATE from a site-restricted caller when targets stay in scope', async () => {
    mockState.permissions = { allowedSiteIds: ['site-allowed'] };
    vi.mocked(db.select).mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue([{
            id: '11111111-1111-4111-8111-111111111111', name: 'Automation One', orgId: 'org-123',
            enabled: true, conditions: [], trigger: { type: 'manual' },
          }]),
        }),
      }),
    } as any);
    vi.mocked(db.update).mockReturnValue({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([{ id: '11111111-1111-4111-8111-111111111111', enabled: false, trigger: { type: 'manual' } }]),
        }),
      }),
    } as any);
    // Default beforeEach mock already returns ok:true, but set it explicitly.
    vi.mocked(checkAutomationTargetsWithinSiteScope).mockResolvedValue({
      ok: true, outOfScopeDeviceIds: [], unbounded: false,
    } as any);

    const res = await app.request('/automations/11111111-1111-4111-8111-111111111111', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
      body: JSON.stringify({ enabled: false }),
    });

    expect(res.status).toBe(200);
    expect(vi.mocked(db.update)).toHaveBeenCalled();
  });

  /** A Job the caller may delete: the row, then no running run. */
  function mockDeletableAutomation(row: Record<string, unknown> = {}) {
    vi.mocked(db.select)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              id: '11111111-1111-4111-8111-111111111111',
              name: 'Automation One',
              orgId: 'org-123',
              ...row,
            }])
          })
        })
      } as any)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([{ count: 0 }])
        })
      } as any);
  }

  it('should delete an automation', async () => {
    mockDeletableAutomation();

    const res = await app.request('/automations/11111111-1111-4111-8111-111111111111', {
      method: 'DELETE',
      headers: { Authorization: 'Bearer valid-token' }
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true, disabledFlows: [] });
    expect(deleteAutomationMock).toHaveBeenCalledExactlyOnceWith(expect.anything(), '11111111-1111-4111-8111-111111111111');
    expect(vi.mocked(writeRouteAudit).mock.calls.at(-1)![1]).not.toHaveProperty('details');
  });

  it('answers not found and deletes nothing when the targets are outside the sites of the caller', async () => {
    mockState.permissions = { allowedSiteIds: ['site-allowed'] };
    // The Job alone: no running run is looked for.
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({
        limit: vi.fn().mockResolvedValue([{ id: '11111111-1111-4111-8111-111111111111', name: 'Automation One', orgId: 'org-123' }]),
      }) }),
    } as any);
    vi.mocked(checkAutomationTargetsWithinSiteScope).mockResolvedValueOnce({
      ok: false, outOfScopeDeviceIds: ['device-hidden'], unbounded: false,
    } as any);

    const res = await app.request('/automations/11111111-1111-4111-8111-111111111111', {
      method: 'DELETE',
      headers: { Authorization: 'Bearer valid-token' }
    });

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Automation not found' });
    expect(deleteAutomationMock).not.toHaveBeenCalled();
  });

  it('deletes for a caller limited to sites when every target is in them', async () => {
    mockState.permissions = { allowedSiteIds: ['site-allowed'] };
    mockDeletableAutomation();
    vi.mocked(checkAutomationTargetsWithinSiteScope).mockResolvedValueOnce({ ok: true, restricted: true, targetDeviceIds: ['device-1'] } as any);

    const res = await app.request('/automations/11111111-1111-4111-8111-111111111111', {
      method: 'DELETE',
      headers: { Authorization: 'Bearer valid-token' }
    });

    expect(res.status).toBe(200);
    expect(checkAutomationTargetsWithinSiteScope).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: '11111111-1111-4111-8111-111111111111' }), { allowedSiteIds: ['site-allowed'] },
    );
    expect(deleteAutomationMock).toHaveBeenCalledTimes(1);
  });

  it('names the flows a delete turned off, in the answer and in the audit entry', async () => {
    mockDeletableAutomation();
    deleteAutomationMock.mockResolvedValueOnce({ deleted: true, disabledFlows: [{ id: 'flow-1', name: 'Automation One' }] });

    const res = await app.request('/automations/11111111-1111-4111-8111-111111111111', {
      method: 'DELETE',
      headers: { Authorization: 'Bearer valid-token' }
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true, disabledFlows: [{ id: 'flow-1', name: 'Automation One' }] });
    expect(vi.mocked(writeRouteAudit)).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({
      action: 'automation.delete', details: { disabledFlowIds: ['flow-1'] },
    }));
  });

  it('answers 409 and audits nothing when the Job was moved to Flows since it was read (#10685)', async () => {
    mockDeletableAutomation();
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({
        limit: vi.fn().mockResolvedValue([{ id: '11111111-1111-4111-8111-111111111111', orgId: 'org-123', convertedToFlowId: 'flow-9' }]),
      }) }),
    } as any);
    deleteAutomationMock.mockResolvedValueOnce({ deleted: false });
    vi.mocked(writeRouteAudit).mockClear();

    const res = await app.request('/automations/11111111-1111-4111-8111-111111111111', {
      method: 'DELETE',
      headers: { Authorization: 'Bearer valid-token' }
    });

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'automation_converted', flowId: 'flow-9' });
    expect(writeRouteAudit).not.toHaveBeenCalled();
  });

  it('answers 403 and audits nothing when the delete would turn off a flow the caller may not turn off', async () => {
    mockDeletableAutomation();
    deleteAutomationMock.mockResolvedValueOnce({ deleted: false, refused: 'delegation_scope_restricted' });
    vi.mocked(writeRouteAudit).mockClear();

    const res = await app.request('/automations/11111111-1111-4111-8111-111111111111', {
      method: 'DELETE',
      headers: { Authorization: 'Bearer valid-token' }
    });

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: JOB_FLOW_STILL_ON_MESSAGE });
    expect(writeRouteAudit).not.toHaveBeenCalled();
  });

  // The DELETE path issues two selects: the automation itself, then the
  // owning agent's liveness (managedAutomationOwnerIsLive). Feeding them
  // separately is what makes the "agent is disabled" case provable — a single
  // blanket mock would answer both from the same row.
  function mockManagedDeleteSelects(agentId: string, agentRows: any[]) {
    vi.mocked(db.select)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              id: '11111111-1111-4111-8111-111111111111',
              name: 'Managed triage',
              orgId: 'org-123',
              managedByAgentId: agentId,
            }]),
          }),
        }),
      } as any)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue(agentRows),
          }),
        }),
      } as any);
  }

  it('rejects deletion of a managed automation while its agent is live', async () => {
    const agentId = '33333333-3333-4333-8333-333333333333';
    mockManagedDeleteSelects(agentId, [{ disabledAt: null }]);

    const res = await app.request('/automations/11111111-1111-4111-8111-111111111111', {
      method: 'DELETE',
      headers: { Authorization: 'Bearer valid-token' },
    });

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'automation_managed_by_agent', agentId });
    expect(deleteAutomationMock).not.toHaveBeenCalled();
  });

  it('rejects deletion of a managed automation when the agent cannot be read (fails closed)', async () => {
    const agentId = '33333333-3333-4333-8333-333333333333';
    mockManagedDeleteSelects(agentId, []);

    const res = await app.request('/automations/11111111-1111-4111-8111-111111111111', {
      method: 'DELETE',
      headers: { Authorization: 'Bearer valid-token' },
    });

    expect(res.status).toBe(409);
    expect(deleteAutomationMock).not.toHaveBeenCalled();
  });

  it('allows deletion of a managed automation left behind by a disabled agent', async () => {
    // disableAgent soft-deletes the agent and only flips this row to
    // enabled:false; a disabled agent can never be re-enabled, so if delete
    // stayed refused the row would be unremovable by any product path and
    // every disable+recreate cycle would strand another one.
    mockManagedDeleteSelects('33333333-3333-4333-8333-333333333333', [{ disabledAt: new Date() }]);

    const res = await app.request('/automations/11111111-1111-4111-8111-111111111111', {
      method: 'DELETE',
      headers: { Authorization: 'Bearer valid-token' },
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ success: true });
    expect(deleteAutomationMock).toHaveBeenCalled();
  });

  it('should trigger an automation using configured device targets', async () => {
    vi.mocked(db.select).mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue([{
            id: '11111111-1111-4111-8111-111111111111',
            name: 'Automation One',
            orgId: 'org-123',
            enabled: true,
            runCount: 0,
            trigger: { type: 'manual' }
          }])
        })
      })
    } as any);

    const res = await app.request('/automations/11111111-1111-4111-8111-111111111111/trigger', {
      method: 'POST',
      headers: { Authorization: 'Bearer valid-token' }
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.message).toContain('triggered');
    expect(body.run.devicesTargeted).toBe(2);
  });

  describe('#7347 — manual trigger enqueues only after the run row commits', () => {
    const AUTOMATION_ROW = {
      id: '11111111-1111-4111-8111-111111111111',
      name: 'Automation One',
      orgId: 'org-123',
      enabled: true,
      runCount: 0,
      trigger: { type: 'manual' },
    };

    function mockAutomationRow() {
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([AUTOMATION_ROW]) }),
        }),
      } as any);
    }

    /** Records which auth context created the run and whether it had committed at enqueue. */
    function trackRunAndEnqueue() {
      const seen: { createdIn?: number; openAtEnqueue?: number; committedAtEnqueue?: boolean } = {};
      vi.mocked(createAutomationRunRecord).mockImplementationOnce(async () => {
        seen.createdIn = authDbContexts.stack.at(-1);
        return {
          run: { id: 'run-1', status: 'running', devicesTargeted: 2, startedAt: new Date() },
          targetDeviceIds: ['device-1', 'device-2'],
          reused: false,
        } as any;
      });
      vi.mocked(enqueueAutomationRun).mockImplementationOnce(async () => {
        seen.openAtEnqueue = authDbContexts.stack.length;
        seen.committedAtEnqueue = seen.createdIn !== undefined && authDbContexts.committed.has(seen.createdIn);
        return { enqueued: true, jobId: 'job-1' };
      });
      return seen;
    }

    it.each(['trigger', 'run'])('POST /:id/%s creates the run in a committed context, then enqueues with none open', async (path) => {
      mockAutomationRow();
      const seen = trackRunAndEnqueue();

      const res = await app.request(`/automations/11111111-1111-4111-8111-111111111111/${path}`, {
        method: 'POST',
        headers: { Authorization: 'Bearer valid-token' },
      });

      expect(res.status).toBe(200);
      expect(seen.createdIn, 'the run was not created in its own auth context').toBeDefined();
      expect(seen.committedAtEnqueue, 'execute-run was enqueued before the run committed').toBe(true);
      expect(seen.openAtEnqueue).toBe(0);
      expect(vi.mocked(enqueueAutomationRun)).toHaveBeenCalledWith('run-1', ['device-1', 'device-2']);
    });

    it.each(['trigger', 'run'])('POST /:id/%s for a tenant that is not active answers 409 TENANT_INACTIVE and enqueues nothing', async (path) => {
      mockAutomationRow();
      vi.mocked(createAutomationRunRecord).mockRejectedValueOnce(new AutomationTenantInactiveError('owner_inactive'));

      const res = await app.request(`/automations/11111111-1111-4111-8111-111111111111/${path}`, {
        method: 'POST',
        headers: { Authorization: 'Bearer valid-token' },
      });

      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ code: 'TENANT_INACTIVE' });
      expect(vi.mocked(enqueueAutomationRun)).not.toHaveBeenCalled();
      expect(writeRouteAudit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        action: 'automation.trigger',
        result: 'denied',
        details: expect.objectContaining({ reason: 'owner_inactive' }),
      }));
    });

    it('a run transaction that rolls back enqueues nothing', async () => {
      mockAutomationRow();
      trackRunAndEnqueue();
      authDbContexts.failNextCommit = true;

      const res = await app.request('/automations/11111111-1111-4111-8111-111111111111/trigger', {
        method: 'POST',
        headers: { Authorization: 'Bearer valid-token' },
      });

      expect(res.status).toBe(500);
      expect(vi.mocked(createAutomationRunRecord)).toHaveBeenCalledTimes(1);
      expect(vi.mocked(enqueueAutomationRun)).not.toHaveBeenCalled();
    });

    it('an enqueue that fails after commit fails the committed run and reports it', async () => {
      mockAutomationRow();
      trackRunAndEnqueue();
      vi.mocked(enqueueAutomationRun).mockReset().mockRejectedValueOnce(new Error('redis down'));
      const setSpy = vi.fn(() => ({ where: vi.fn().mockResolvedValue(undefined) }));
      vi.mocked(db.update).mockReturnValue({ set: setSpy } as any);

      const res = await app.request('/automations/11111111-1111-4111-8111-111111111111/trigger', {
        method: 'POST',
        headers: { Authorization: 'Bearer valid-token' },
      });

      expect(res.status).toBe(500);
      expect(await res.json()).toMatchObject({ error: expect.any(String), runId: 'run-1' });
      // The committed run would otherwise sit `running` with no job, forever.
      expect(setSpy).toHaveBeenCalledWith(expect.objectContaining({ status: 'failed' }));
      expect(captureExceptionMock).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'redis down' }),
        undefined,
        { runId: 'run-1', automationId: '11111111-1111-4111-8111-111111111111' },
      );
      expect(vi.mocked(writeRouteAudit)).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ action: 'automation.trigger', result: 'failure' }),
      );
    });
  });

  it('rejects manual triggering of a managed automation before creating a run', async () => {
    const agentId = '33333333-3333-4333-8333-333333333333';
    vi.mocked(db.select).mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue([{
            id: '11111111-1111-4111-8111-111111111111',
            name: 'Managed triage',
            orgId: 'org-123',
            managedByAgentId: agentId,
            enabled: true,
            trigger: { type: 'event', eventType: 'alert.triggered' },
          }]),
        }),
      }),
    } as any);

    const res = await app.request('/automations/11111111-1111-4111-8111-111111111111/trigger', {
      method: 'POST',
      headers: { Authorization: 'Bearer valid-token' },
    });

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'automation_managed_by_agent', agentId });
    expect(vi.mocked(createAutomationRunRecord)).not.toHaveBeenCalled();
  });

  it('should prevent triggering disabled automations', async () => {
    vi.mocked(db.select).mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue([{
            id: '11111111-1111-4111-8111-111111111111',
            name: 'Automation One',
            orgId: 'org-123',
            enabled: false,
            trigger: { type: 'manual' }
          }])
        })
      })
    } as any);

    const res = await app.request('/automations/11111111-1111-4111-8111-111111111111/trigger', {
      method: 'POST',
      headers: { Authorization: 'Bearer valid-token' }
    });

    expect(res.status).toBe(400);
  });

  // ============================================
  // Site-scope enforcement (tenant isolation)
  // ============================================

  it('rejects create from a site-restricted caller when target set is unbounded (all-org)', async () => {
    mockState.permissions = holdingScriptsExecute({ allowedSiteIds: ['site-allowed'] });
    scriptLookupOnce(['script-1']);
    vi.mocked(checkAutomationTargetsWithinSiteScope).mockResolvedValue({
      ok: false,
      outOfScopeDeviceIds: [],
      unbounded: true,
    } as any);
    vi.mocked(db.insert).mockReturnValue({
      values: vi.fn().mockReturnValue({
        returning: vi.fn().mockResolvedValue([{ id: 'auto-x', name: 'x', orgId: 'org-123', trigger: { type: 'manual' } }])
      })
    } as any);

    const res = await app.request('/automations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
      body: JSON.stringify({
        name: 'All-org reboot',
        trigger: { type: 'manual' },
        conditions: { type: 'all' },
        actions: [{ type: 'run_script', scriptId: 'script-1' }]
      })
    });

    expect(res.status).toBe(403);
    expect(vi.mocked(checkAutomationTargetsWithinSiteScope)).toHaveBeenCalled();
    // Must not have written the automation.
    expect(vi.mocked(db.insert)).not.toHaveBeenCalled();
  });

  it('allows create from a site-restricted caller when targets are within an allowed site', async () => {
    mockState.permissions = holdingScriptsExecute({ allowedSiteIds: ['site-allowed'] });
    scriptLookupOnce(['script-1']);
    vi.mocked(checkAutomationTargetsWithinSiteScope).mockResolvedValue({
      ok: true,
      outOfScopeDeviceIds: [],
      unbounded: false,
    } as any);
    vi.mocked(db.insert).mockReturnValue({
      values: vi.fn().mockReturnValue({
        returning: vi.fn().mockResolvedValue([{
          id: 'auto-ok',
          name: 'Scoped reboot',
          orgId: 'org-123',
          trigger: { type: 'manual' },
          enabled: true
        }])
      })
    } as any);

    const res = await app.request('/automations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
      body: JSON.stringify({
        name: 'Scoped reboot',
        trigger: { type: 'manual', deviceIds: ['device-in-allowed-site'] },
        conditions: { type: 'devices', deviceIds: ['device-in-allowed-site'] },
        actions: [{ type: 'run_script', scriptId: 'script-1' }]
      })
    });

    expect(res.status).toBe(201);
    expect(vi.mocked(db.insert)).toHaveBeenCalled();
  });

  it('rejects trigger from a site-restricted caller when resolved targets escape the allowlist', async () => {
    mockState.permissions = { allowedSiteIds: ['site-allowed'] };
    vi.mocked(checkAutomationTargetsWithinSiteScope).mockResolvedValue({
      ok: false,
      outOfScopeDeviceIds: ['device-elsewhere'],
      unbounded: false,
    } as any);
    vi.mocked(db.select).mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue([{
            id: '11111111-1111-4111-8111-111111111111',
            name: 'Automation One',
            orgId: 'org-123',
            enabled: true,
            runCount: 0,
            trigger: { type: 'manual' }
          }])
        })
      })
    } as any);

    const res = await app.request('/automations/11111111-1111-4111-8111-111111111111/trigger', {
      method: 'POST',
      headers: { Authorization: 'Bearer valid-token' }
    });

    expect(res.status).toBe(403);
    expect(vi.mocked(createAutomationRunRecord)).not.toHaveBeenCalled();
  });

  it('allows trigger from a site-restricted caller when all targets are in scope', async () => {
    mockState.permissions = { allowedSiteIds: ['site-allowed'] };
    vi.mocked(checkAutomationTargetsWithinSiteScope).mockResolvedValue({
      ok: true,
      outOfScopeDeviceIds: [],
      unbounded: false,
    } as any);
    vi.mocked(db.select).mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue([{
            id: '11111111-1111-4111-8111-111111111111',
            name: 'Automation One',
            orgId: 'org-123',
            enabled: true,
            runCount: 0,
            trigger: { type: 'manual' }
          }])
        })
      })
    } as any);

    const res = await app.request('/automations/11111111-1111-4111-8111-111111111111/run', {
      method: 'POST',
      headers: { Authorization: 'Bearer valid-token' }
    });

    expect(res.status).toBe(200);
    expect(vi.mocked(createAutomationRunRecord)).toHaveBeenCalled();
  });

  it('does not gate an unrestricted caller (no allowedSiteIds) on trigger', async () => {
    mockState.permissions = undefined; // unrestricted org admin / partner / system
    vi.mocked(db.select).mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue([{
            id: '11111111-1111-4111-8111-111111111111',
            name: 'Automation One',
            orgId: 'org-123',
            enabled: true,
            runCount: 0,
            trigger: { type: 'manual' }
          }])
        })
      })
    } as any);

    const res = await app.request('/automations/11111111-1111-4111-8111-111111111111/trigger', {
      method: 'POST',
      headers: { Authorization: 'Bearer valid-token' }
    });

    expect(res.status).toBe(200);
    // Helper still consulted (it short-circuits internally for unrestricted callers).
    expect(vi.mocked(createAutomationRunRecord)).toHaveBeenCalled();
  });

	  it('should trigger automation via webhook when signed payload is valid', async () => {
	    vi.mocked(db.select).mockReturnValue({
	      from: vi.fn().mockReturnValue({
	        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue([{
            id: '11111111-1111-4111-8111-111111111111',
            name: 'Webhook Automation',
            orgId: 'org-123',
            enabled: true,
            trigger: { type: 'webhook', secret: 'secret-123' },
            actions: [{ type: 'execute_command', command: 'echo ok' }]
          }])
        })
	      })
	    } as any);
	    const rawBody = JSON.stringify({ ping: true });
	    const timestamp = String(Math.floor(Date.now() / 1000));
	    const signature = `sha256=${createHmac('sha256', 'secret-123').update(`${timestamp}.${rawBody}`).digest('hex')}`;

	    const res = await app.request('/automations/webhooks/11111111-1111-4111-8111-111111111111', {
	      method: 'POST',
	      headers: {
	        'Content-Type': 'application/json',
	        'x-breeze-timestamp': timestamp,
	        'x-breeze-signature': signature,
	        'x-breeze-event-id': 'event-valid-1',
	      },
	      body: rawBody
	    });

	    expect(res.status).toBe(202);
    const body = await res.json();
    expect(body.accepted).toBe(true);
	    expect(body.run.id).toBe('run-1');
    // #5221 B2: a row with no conversion takes today's path — no claim hook.
    expect(vi.mocked(createAutomationRunRecord).mock.calls.at(-1)![0]).not.toHaveProperty('onCreated');
    // #5221 B6: and never consults the forwarder.
    expect(forwardLegacyWebhook).not.toHaveBeenCalled();
	  });

  describe('a switched row is frozen (#5221 B7, Decision 9)', () => {
    const AUTO = '11111111-1111-4111-8111-111111111111';
    const FLOW = '33333333-3333-4333-8333-333333333333';
    function switchedRow(over: Record<string, unknown> = {}) {
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              id: AUTO, name: 'Converted Job', orgId: 'org-123', partnerId: null, enabled: false,
              retiredAt: new Date(), retiredReason: 'converted_to_flow', convertedToFlowId: FLOW,
              managedByAgentId: null, managedByMonitorId: null,
              trigger: { type: 'manual' }, actions: [{ type: 'execute_command', command: 'echo ok' }],
              ...over,
            }]),
          }),
        }),
      } as any);
    }
    const call = (method: string, path: string, body?: unknown) => app.request(`/automations/${AUTO}${path}`, {
      method,
      headers: { Authorization: 'Bearer valid-token', 'Content-Type': 'application/json' },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });

    it.each([
      ['PUT', '', { name: 'renamed' }],
      ['PATCH', '', { enabled: true }],
      ['DELETE', '', undefined],
      ['POST', '/trigger', undefined],
      ['POST', '/run', undefined],
    ] as const)('PUT, DELETE and trigger on a switched row are 409 with flowId (%s %s)', async (method, path, body) => {
      switchedRow();
      const res = await call(method, path, body);
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: 'automation_converted', flowId: FLOW });
      expect(vi.mocked(db.update)).not.toHaveBeenCalled();
      expect(vi.mocked(db.delete)).not.toHaveBeenCalled();
      expect(deleteAutomationMock).not.toHaveBeenCalled();
      expect(vi.mocked(db.transaction)).not.toHaveBeenCalled();
      expect(createAutomationRunRecord).not.toHaveBeenCalled();
      expect(enqueueAutomationRun).not.toHaveBeenCalled();
    });

    it('a reverted row (no convertedToFlowId) is not frozen', async () => {
      mockState.permissions = holdingScriptsExecute();
      switchedRow({ convertedToFlowId: null, retiredAt: null, retiredReason: null, enabled: true });
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([{ id: AUTO, name: 'renamed', orgId: 'org-123' }]) }),
        }),
      } as any);
      const res = await call('PUT', '', { name: 'renamed' });
      expect(res.status).toBe(200);
    });
  });

  describe('a switched row forwards to its flow (#5221 B6)', () => {
    const AUTO = '11111111-1111-4111-8111-111111111111';
    function convertedRow(over: Record<string, unknown> = {}) {
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              id: AUTO, name: 'Webhook Automation', orgId: 'org-123', partnerId: null, enabled: false,
              retiredReason: 'converted_to_flow', convertedToFlowId: '33333333-3333-4333-8333-333333333333',
              trigger: { type: 'webhook', secret: 'secret-123' }, actions: [{ type: 'execute_command', command: 'echo ok' }],
              ...over,
            }]),
          }),
        }),
      } as any);
    }
    const send = (headers: Record<string, string> = {}) => app.request(`/automations/webhooks/${AUTO}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: '{"ping":true}',
    });

    beforeEach(() => {
      vi.mocked(forwardLegacyWebhook).mockReset().mockResolvedValue(null);
    });

    it("answers with the forwarder's response before any legacy verification or Redis write", async () => {
      convertedRow();
      const redis = { set: vi.fn(async () => 'OK') };
      vi.mocked(getRedis).mockReturnValue(redis as any);
      vi.mocked(forwardLegacyWebhook).mockImplementationOnce(async (c: any) => c.json({ status: 'accepted', runId: 'fr-1', deliveryId: 'd-1' }, 202));
      const res = await send({ 'x-webhook-secret': 'secret-123' });
      expect(res.status).toBe(202);
      expect(await res.json()).toEqual({ status: 'accepted', runId: 'fr-1', deliveryId: 'd-1' });
      expect(vi.mocked(forwardLegacyWebhook).mock.calls[0]![1]).toBe(AUTO);
      expect(redis.set).not.toHaveBeenCalled();
      expect(resolveAutomationWebhookOwnerContext).not.toHaveBeenCalled();
      expect(createAutomationRunRecord).not.toHaveBeenCalled();
      expect(withDbAccessContext).not.toHaveBeenCalled();
    });

    it('a row the forwarder does not take (no switched generation) continues on legacy unchanged', async () => {
      convertedRow();
      const res = await send();
      expect(forwardLegacyWebhook).toHaveBeenCalledTimes(1);
      // Still the disabled row legacy has always refused, with the generic refusal.
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: 'Unauthorized' });
    });
  });

  describe('occurrence claims on a converted row (#5221 B2)', () => {
    const AUTO = '11111111-1111-4111-8111-111111111111';
    const CONV = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    function signedRequest(eventId: string) {
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              id: AUTO, name: 'Webhook Automation', orgId: 'org-123', partnerId: null, enabled: true,
              trigger: { type: 'webhook', secret: 'secret-123' }, actions: [{ type: 'execute_command', command: 'echo ok' }],
            }]),
          }),
        }),
      } as any);
      // A distinct body per case: the Redis replay guard would refuse a repeat signature.
      const rawBody = JSON.stringify({ ping: eventId });
      const timestamp = String(Math.floor(Date.now() / 1000));
      const signature = `sha256=${createHmac('sha256', 'secret-123').update(`${timestamp}.${rawBody}`).digest('hex')}`;
      return {
        timestamp,
        send: () => app.request(`/automations/webhooks/${AUTO}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-breeze-timestamp': timestamp, 'x-breeze-signature': signature, 'x-breeze-event-id': eventId },
          body: rawBody,
        }),
      };
    }
    function runRecordCallingHook() {
      vi.mocked(createAutomationRunRecord).mockImplementationOnce(async (options: any) => {
        const run = { id: 'run-1', status: 'running', devicesTargeted: 0, startedAt: new Date() };
        if (options.onCreated) await options.onCreated({ tx: true }, run);
        return { run, targetDeviceIds: [], reused: false } as any;
      });
    }

    beforeEach(() => {
      vi.mocked(currentConversionForAutomation).mockReset().mockResolvedValue({ id: CONV, state: 'shadow', switchAt: null });
      vi.mocked(claimOccurrence).mockReset().mockResolvedValue({ ok: true });
    });

    it('claims both delivery aliases in the run transaction', async () => {
      runRecordCallingHook();
      const req = signedRequest('dlv-1');
      const res = await req.send();
      expect(res.status).toBe(202);
      expect(currentConversionForAutomation).toHaveBeenCalledWith(expect.anything(), AUTO);
      const [tx, claim] = vi.mocked(claimOccurrence).mock.calls[0]!;
      expect(tx).toEqual({ tx: true });
      expect(claim).toMatchObject({
        automationId: AUTO, owner: { orgId: 'org-123', partnerId: null }, engine: 'legacy',
        conversionId: CONV, legacyRunId: 'run-1', occurrenceAt: new Date(Number(req.timestamp) * 1000),
      });
      expect(claim.keys).toHaveLength(2);
      expect(claim.keys[0]).toMatch(/^webhook:sig:[0-9a-f]{64}$/);
      expect(claim.keys[1]).toBe('webhook:dlv:dlv-1');
    });

    it('a delivery the other engine already admitted is a 409 duplicate and enqueues nothing', async () => {
      runRecordCallingHook();
      vi.mocked(claimOccurrence).mockResolvedValue({ ok: false, existing: { engine: 'flow', legacyRunId: null, flowRunId: 'f' } });
      vi.mocked(enqueueAutomationRun).mockClear();
      const res = await signedRequest('dlv-2').send();
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: 'Duplicate webhook delivery' });
      expect(enqueueAutomationRun).not.toHaveBeenCalled();
    });

    // #10685 review — a switch or revert committing mid-request never 404s the delivery on both engines.
    function rowsInTurn(...rows: Array<Record<string, unknown>>) {
      let n = 0;
      vi.mocked(db.select).mockImplementation(() => ({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockImplementation(async () => [rows[Math.min(n++, rows.length - 1)]]),
          }),
        }),
      }) as any);
    }
    const LIVE = {
      id: AUTO, name: 'Webhook Automation', orgId: 'org-123', partnerId: null, enabled: true, convertedToFlowId: null,
      trigger: { type: 'webhook', secret: 'secret-123' }, actions: [{ type: 'execute_command', command: 'echo ok' }],
    };
    const SWITCHED = { ...LIVE, enabled: false, retiredReason: 'converted_to_flow', convertedToFlowId: '33333333-3333-4333-8333-333333333333' };

    it('a switch committed between the lookup and the write phase forwards the delivery to the flow', async () => {
      const req = signedRequest('dlv-race-switch');
      rowsInTurn(LIVE, SWITCHED);
      vi.mocked(forwardLegacyWebhook).mockReset().mockImplementationOnce(async (c: any) => c.json({ status: 'accepted', runId: 'fr-9' }, 202));
      const res = await req.send();
      expect(res.status).toBe(202);
      expect(await res.json()).toEqual({ status: 'accepted', runId: 'fr-9' });
      expect(createAutomationRunRecord).not.toHaveBeenCalled();
    });

    it('a revert committed between the lookup and the forward continues on legacy with the re-read row', async () => {
      const req = signedRequest('dlv-race-revert');
      rowsInTurn(SWITCHED, LIVE, LIVE);
      vi.mocked(forwardLegacyWebhook).mockReset().mockResolvedValue(null);
      runRecordCallingHook();
      const res = await req.send();
      expect(forwardLegacyWebhook).toHaveBeenCalledTimes(1);
      expect(res.status).toBe(202);
      expect(createAutomationRunRecord).toHaveBeenCalledTimes(1);
    });

    it('a delivery id the flow side cannot carry is left out of the claim', async () => {
      runRecordCallingHook();
      await signedRequest('has spaces/and slashes').send();
      expect(vi.mocked(claimOccurrence).mock.calls[0]![1].keys).toEqual([expect.stringMatching(/^webhook:sig:/)]);
    });
  });

	  it('rejects automation webhook when signed body is modified', async () => {
	    vi.mocked(db.select).mockReturnValue({
	      from: vi.fn().mockReturnValue({
	        where: vi.fn().mockReturnValue({
	          limit: vi.fn().mockResolvedValue([{
	            id: '11111111-1111-4111-8111-111111111111',
	            name: 'Webhook Automation',
	            orgId: 'org-123',
	            enabled: true,
	            trigger: { type: 'webhook', secret: 'secret-123' }
	          }])
	        })
	      })
	    } as any);
	    const signedBody = JSON.stringify({ ping: true });
	    const sentBody = JSON.stringify({ ping: false });
	    const timestamp = String(Math.floor(Date.now() / 1000));
	    const signature = `sha256=${createHmac('sha256', 'secret-123').update(`${timestamp}.${signedBody}`).digest('hex')}`;

	    const res = await app.request('/automations/webhooks/11111111-1111-4111-8111-111111111111', {
	      method: 'POST',
	      headers: {
	        'Content-Type': 'application/json',
	        'x-breeze-timestamp': timestamp,
	        'x-breeze-signature': signature,
	        'x-breeze-event-id': 'event-mutated-1',
	      },
	      body: sentBody
	    });

	    expect(res.status).toBe(401);
	  });

	  it('rejects automation webhook when signature is missing', async () => {
	    vi.mocked(db.select).mockReturnValue({
	      from: vi.fn().mockReturnValue({
	        where: vi.fn().mockReturnValue({
	          limit: vi.fn().mockResolvedValue([{
	            id: '11111111-1111-4111-8111-111111111111',
	            name: 'Webhook Automation',
	            orgId: 'org-123',
	            enabled: true,
	            trigger: { type: 'webhook', secret: 'secret-123' }
	          }])
	        })
	      })
	    } as any);

	    const res = await app.request('/automations/webhooks/11111111-1111-4111-8111-111111111111', {
	      method: 'POST',
	      headers: {
	        'Content-Type': 'application/json',
	        'x-breeze-timestamp': String(Math.floor(Date.now() / 1000)),
	        'x-breeze-event-id': 'event-missing-signature-1',
	      },
	      body: JSON.stringify({ ping: true })
	    });

	    expect(res.status).toBe(401);
	    await expect(res.json()).resolves.toEqual({ error: 'Unauthorized' });
	  });

	  it('rejects stale signed automation webhooks', async () => {
	    vi.mocked(db.select).mockReturnValue({
	      from: vi.fn().mockReturnValue({
	        where: vi.fn().mockReturnValue({
	          limit: vi.fn().mockResolvedValue([{
	            id: '11111111-1111-4111-8111-111111111111',
	            name: 'Webhook Automation',
	            orgId: 'org-123',
	            enabled: true,
	            trigger: { type: 'webhook', secret: 'secret-123' }
	          }])
	        })
	      })
	    } as any);
	    const rawBody = JSON.stringify({ ping: true });
	    const timestamp = String(Math.floor((Date.now() - 10 * 60 * 1000) / 1000));
	    const signature = `sha256=${createHmac('sha256', 'secret-123').update(`${timestamp}.${rawBody}`).digest('hex')}`;

	    const res = await app.request('/automations/webhooks/11111111-1111-4111-8111-111111111111', {
	      method: 'POST',
	      headers: {
	        'Content-Type': 'application/json',
	        'x-breeze-timestamp': timestamp,
	        'x-breeze-signature': signature,
	        'x-breeze-event-id': 'event-stale-1',
	      },
	      body: rawBody
	    });

	    expect(res.status).toBe(401);
	  });

	  it('rejects duplicate signed automation webhook deliveries', async () => {
	    vi.mocked(db.select).mockReturnValue({
	      from: vi.fn().mockReturnValue({
	        where: vi.fn().mockReturnValue({
	          limit: vi.fn().mockResolvedValue([{
	            id: '11111111-1111-4111-8111-111111111111',
	            name: 'Webhook Automation',
	            orgId: 'org-123',
	            enabled: true,
	            trigger: { type: 'webhook', secret: 'secret-123' }
	          }])
	        })
	      })
	    } as any);
	    const rawBody = JSON.stringify({ ping: true, id: 'dup' });
	    const timestamp = String(Math.floor(Date.now() / 1000));
	    const signature = `sha256=${createHmac('sha256', 'secret-123').update(`${timestamp}.${rawBody}`).digest('hex')}`;
	    const request = () => app.request('/automations/webhooks/11111111-1111-4111-8111-111111111111', {
	      method: 'POST',
	      headers: {
	        'Content-Type': 'application/json',
	        'x-breeze-timestamp': timestamp,
	        'x-breeze-signature': signature,
	        'x-breeze-event-id': 'event-duplicate-1',
	      },
	      body: rawBody
	    });

	    expect((await request()).status).toBe(202);
	    expect((await request()).status).toBe(409);
	  });

	  it('rejects a byte-identical signed webhook resend carrying a different event-id header', async () => {
	    vi.mocked(db.select).mockReturnValue({
	      from: vi.fn().mockReturnValue({
	        where: vi.fn().mockReturnValue({
	          limit: vi.fn().mockResolvedValue([{
	            id: '11111111-1111-4111-8111-111111111111',
	            name: 'Webhook Automation',
	            orgId: 'org-123',
	            enabled: true,
	            trigger: { type: 'webhook', secret: 'secret-123' }
	          }])
	        })
	      })
	    } as any);
	    const rawBody = JSON.stringify({ ping: true, id: 'resend-different-event-id' });
	    const timestamp = String(Math.floor(Date.now() / 1000));
	    const signature = `sha256=${createHmac('sha256', 'secret-123').update(`${timestamp}.${rawBody}`).digest('hex')}`;
	    const requestWith = (eventId: string) => app.request('/automations/webhooks/11111111-1111-4111-8111-111111111111', {
	      method: 'POST',
	      headers: {
	        'Content-Type': 'application/json',
	        'x-breeze-timestamp': timestamp,
	        'x-breeze-signature': signature,
	        'x-breeze-event-id': eventId,
	      },
	      body: rawBody
	    });

	    expect((await requestWith('event-original')).status).toBe(202);
	    // Same signed request, resent with only the unsigned event-id header changed,
	    // must still be caught as a duplicate delivery.
	    expect((await requestWith('event-foreign-resend')).status).toBe(409);
	  });

  describe('every refusal before the signature verifies is the same 401', () => {
    const AUTO = '11111111-1111-4111-8111-111111111111';
    // The same body flow ingest answers, which this URL reaches for a switched Job.
    const GENERIC = { error: 'Unauthorized' };
    function rowIs(row: Record<string, unknown> | null) {
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue(row ? [{
              id: AUTO, name: 'Webhook Automation', orgId: 'org-123', enabled: true,
              trigger: { type: 'webhook', secret: 'secret-123' },
              actions: [{ type: 'execute_command', command: 'echo ok' }],
              ...row,
            }] : []),
          }),
        }),
      } as any);
    }
    function signed(rawBody: string, secret = 'secret-123', at = Date.now()) {
      const timestamp = String(Math.floor(at / 1000));
      const signature = `sha256=${createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex')}`;
      return { 'x-breeze-timestamp': timestamp, 'x-breeze-signature': signature };
    }
    const post = (path: string, headers: Record<string, string>, body = '{"ping":true}') =>
      app.request(path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body });

    beforeEach(() => {
      delete process.env.AUTOMATION_WEBHOOK_ALLOW_LEGACY_SECRET;
    });

    const cases: Array<[string, () => Promise<Response>]> = [
      ['a malformed id', async () => post('/automations/webhooks/not-a-uuid', signed('{"ping":true}'))],
      ['an unknown id', async () => { rowIs(null); return post(`/automations/webhooks/${AUTO}`, signed('{"ping":true}')); }],
      ['a disabled automation', async () => { rowIs({ enabled: false }); return post(`/automations/webhooks/${AUTO}`, signed('{"ping":true}')); }],
      ['an unreadable trigger', async () => { rowIs({ trigger: { type: 'webhook', secret: 'enc:v3:not-a-ciphertext' } }); return post(`/automations/webhooks/${AUTO}`, signed('{"ping":true}')); }],
      ['a trigger that is not a webhook', async () => { rowIs({ trigger: { type: 'manual' } }); return post(`/automations/webhooks/${AUTO}`, signed('{"ping":true}')); }],
      ['no configured secret', async () => { rowIs({ trigger: { type: 'webhook' } }); return post(`/automations/webhooks/${AUTO}`, signed('{"ping":true}')); }],
      ['a bad body under a signature for another body', async () => { rowIs({}); return post(`/automations/webhooks/${AUTO}`, signed('{"ping":true}'), '{not json'); }],
      ['a bad signature', async () => { rowIs({}); return post(`/automations/webhooks/${AUTO}`, signed('{"ping":true}', 'wrong-secret')); }],
      ['a missing signature', async () => { rowIs({}); const { 'x-breeze-timestamp': ts } = signed('{}'); return post(`/automations/webhooks/${AUTO}`, { 'x-breeze-timestamp': ts }); }],
      ['a malformed timestamp', async () => { rowIs({}); return post(`/automations/webhooks/${AUTO}`, { ...signed('{"ping":true}'), 'x-breeze-timestamp': 'soon' }); }],
      ['a stale timestamp', async () => { rowIs({}); return post(`/automations/webhooks/${AUTO}`, signed('{"ping":true}', 'secret-123', Date.now() - 10 * 60 * 1000)); }],
      ['no verification at all', async () => { rowIs({}); return post(`/automations/webhooks/${AUTO}`, {}); }],
      ['a plain header secret while that path is off', async () => { rowIs({}); return post(`/automations/webhooks/${AUTO}`, { 'x-automation-secret': 'secret-123' }); }],
      ['a query-string secret', async () => { rowIs({}); return post(`/automations/webhooks/${AUTO}?secret=secret-123`, {}); }],
    ];

    it.each(cases)('%s answers the generic 401', async (_label, send) => {
      const res = await send();
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual(GENERIC);
      expect(createAutomationRunRecord).not.toHaveBeenCalled();
    });

    it('every refusal answers with the same headers, including Cache-Control: no-store', async () => {
      const seen: Array<[string, string]> = [];
      for (const [label, send] of cases) {
        const res = await send();
        expect(res.status).toBe(401);
        seen.push([label, JSON.stringify([...res.headers.entries()].sort())]);
      }
      const first = seen[0]![1];
      expect(JSON.parse(first)).toContainEqual(['cache-control', 'no-store']);
      expect(seen.filter(([, headers]) => headers !== first)).toEqual([]);
    });

    it('a correctly signed delivery is still accepted', async () => {
      rowIs({});
      const body = '{"ping":"generic-401-honest"}';
      const res = await post(`/automations/webhooks/${AUTO}`, { ...signed(body), 'x-breeze-event-id': 'generic-401-honest' }, body);
      expect(res.status).toBe(202);
    });

    it('a correctly signed delivery whose body is not JSON keeps its own 400', async () => {
      rowIs({});
      const res = await post(`/automations/webhooks/${AUTO}`, { ...signed('{not json'), 'x-breeze-event-id': 'generic-401-badjson' }, '{not json');
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'Invalid JSON payload' });
    });
  });

	  it('refuses a malformed webhook automation id without querying the database', async () => {
	    const res = await app.request('/automations/webhooks/not-a-uuid', {
	      method: 'POST',
	      headers: { 'Content-Type': 'application/json' },
	      body: JSON.stringify({ ping: true })
	    });

	    expect(res.status).toBe(401);
	    expect(await res.json()).toEqual({ error: 'Unauthorized' });
	    expect(db.select).not.toHaveBeenCalled();
	  });

	  it('rejects webhook automations without a configured signing secret', async () => {
	    vi.mocked(db.select).mockReturnValue({
	      from: vi.fn().mockReturnValue({
	        where: vi.fn().mockReturnValue({
	          limit: vi.fn().mockResolvedValue([{
	            id: '11111111-1111-4111-8111-111111111111',
	            name: 'Webhook Automation',
	            orgId: 'org-123',
	            enabled: true,
	            trigger: { type: 'webhook' }
	          }])
	        })
	      })
	    } as any);

	    const res = await app.request('/automations/webhooks/11111111-1111-4111-8111-111111111111', {
	      method: 'POST',
	      headers: {
	        'Content-Type': 'application/json',
	      },
	      body: JSON.stringify({ ping: true })
	    });

	    expect(res.status).toBe(401);
	  });

	  it('stores signed automation webhook replay nonces in Redis when available', async () => {
	    const redis = {
	      set: vi.fn()
	        .mockResolvedValueOnce('OK') // first request: signature-derived key
	        .mockResolvedValueOnce('OK') // first request: event-id-derived key
	        .mockResolvedValueOnce(null) // second request: signature-derived key (duplicate)
	        .mockResolvedValueOnce('OK'),
	      get: vi.fn().mockResolvedValue('run'),
	    };
	    vi.mocked(getRedis).mockReturnValue(redis as any);
	    vi.mocked(db.select).mockReturnValue({
	      from: vi.fn().mockReturnValue({
	        where: vi.fn().mockReturnValue({
	          limit: vi.fn().mockResolvedValue([{
	            id: '11111111-1111-4111-8111-111111111111',
	            name: 'Webhook Automation',
	            orgId: 'org-123',
	            enabled: true,
	            trigger: { type: 'webhook', secret: 'secret-123' }
	          }])
	        })
	      })
	    } as any);
	    const rawBody = JSON.stringify({ ping: true, id: 'redis-dup' });
	    const timestamp = String(Math.floor(Date.now() / 1000));
	    const signature = `sha256=${createHmac('sha256', 'secret-123').update(`${timestamp}.${rawBody}`).digest('hex')}`;
	    const request = () => app.request('/automations/webhooks/11111111-1111-4111-8111-111111111111', {
	      method: 'POST',
	      headers: {
	        'Content-Type': 'application/json',
	        'x-breeze-timestamp': timestamp,
	        'x-breeze-signature': signature,
	        'x-breeze-event-id': 'event-redis-duplicate-1',
	      },
	      body: rawBody
	    });

	    expect((await request()).status).toBe(202);
	    expect((await request()).status).toBe(409);
	    expect(redis.set).toHaveBeenCalledWith(
	      expect.stringMatching(/^automation-webhook-replay:11111111-1111-4111-8111-111111111111:/),
	      'run',
	      'PX',
	      5 * 60 * 1000,
	      'NX',
	    );
	  });

	  it('rejects header-secret-only request by default (HMAC-only)', async () => {
	    delete process.env.AUTOMATION_WEBHOOK_ALLOW_LEGACY_SECRET;
	    vi.mocked(db.select).mockReturnValue({
	      from: vi.fn().mockReturnValue({
	        where: vi.fn().mockReturnValue({
	          limit: vi.fn().mockResolvedValue([{
	            id: '11111111-1111-4111-8111-111111111111',
	            name: 'Webhook Automation',
	            orgId: 'org-123',
	            enabled: true,
	            trigger: { type: 'webhook', secret: 'secret-123' },
	            actions: [{ type: 'execute_command', command: 'echo ok' }]
	          }])
	        })
	      })
	    } as any);

	    const res = await app.request('/automations/webhooks/11111111-1111-4111-8111-111111111111', {
	      method: 'POST',
	      headers: {
	        'Content-Type': 'application/json',
	        'x-automation-secret': 'secret-123'
	      },
	      body: JSON.stringify({ ping: true })
	    });

	    expect(res.status).toBe(401);
	  });

	  it('accepts header-secret when explicitly enabled (legacy escape hatch)', async () => {
	    process.env.AUTOMATION_WEBHOOK_ALLOW_LEGACY_SECRET = 'true';
	    vi.mocked(db.select).mockReturnValue({
	      from: vi.fn().mockReturnValue({
	        where: vi.fn().mockReturnValue({
	          limit: vi.fn().mockResolvedValue([{
	            id: '11111111-1111-4111-8111-111111111111',
	            name: 'Webhook Automation',
	            orgId: 'org-123',
	            enabled: true,
	            trigger: { type: 'webhook', secret: 'secret-123' },
	            actions: [{ type: 'execute_command', command: 'echo ok' }]
	          }])
	        })
	      })
	    } as any);

	    const res = await app.request('/automations/webhooks/11111111-1111-4111-8111-111111111111', {
	      method: 'POST',
	      headers: {
	        'Content-Type': 'application/json',
	        'x-automation-secret': 'secret-123'
	      },
	      body: JSON.stringify({ ping: true })
	    });

	    expect(res.status).toBe(202);
	  });

	  it('rejects ?secret= query path unconditionally (even when ALLOW_LEGACY_SECRET=true)', async () => {
	    process.env.AUTOMATION_WEBHOOK_ALLOW_LEGACY_SECRET = 'true';
	    vi.mocked(db.select).mockReturnValue({
	      from: vi.fn().mockReturnValue({
	        where: vi.fn().mockReturnValue({
	          limit: vi.fn().mockResolvedValue([{
	            id: '11111111-1111-4111-8111-111111111111',
	            name: 'Webhook Automation',
	            orgId: 'org-123',
	            enabled: true,
	            trigger: { type: 'webhook', secret: 'secret-123' }
	          }])
	        })
	      })
	    } as any);

	    const res = await app.request('/automations/webhooks/11111111-1111-4111-8111-111111111111?secret=secret-123', {
	      method: 'POST',
	      headers: { 'Content-Type': 'application/json' },
	      body: JSON.stringify({ ping: true })
	    });

	    expect(res.status).toBe(401);
	  });

	  it('rejects ?secret= query path when ALLOW_LEGACY_SECRET is not set (default)', async () => {
	    delete process.env.AUTOMATION_WEBHOOK_ALLOW_LEGACY_SECRET;
	    vi.mocked(db.select).mockReturnValue({
	      from: vi.fn().mockReturnValue({
	        where: vi.fn().mockReturnValue({
	          limit: vi.fn().mockResolvedValue([{
	            id: '11111111-1111-4111-8111-111111111111',
	            name: 'Webhook Automation',
	            orgId: 'org-123',
	            enabled: true,
	            trigger: { type: 'webhook', secret: 'secret-123' }
	          }])
	        })
	      })
	    } as any);

	    const res = await app.request('/automations/webhooks/11111111-1111-4111-8111-111111111111?secret=secret-123', {
	      method: 'POST',
	      headers: { 'Content-Type': 'application/json' },
	      body: JSON.stringify({ ping: true })
	    });

	    expect(res.status).toBe(401);
	  });

	  it('should reject webhook trigger when secret is invalid', async () => {
	    process.env.AUTOMATION_WEBHOOK_ALLOW_LEGACY_SECRET = 'true';
	    vi.mocked(db.select).mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue([{
            id: '11111111-1111-4111-8111-111111111111',
            name: 'Webhook Automation',
            orgId: 'org-123',
            enabled: true,
            trigger: { type: 'webhook', secret: 'secret-123' }
          }])
        })
      })
    } as any);

    const res = await app.request('/automations/webhooks/11111111-1111-4111-8111-111111111111', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-automation-secret': 'wrong-secret'
      },
      body: JSON.stringify({ ping: true })
    });

    expect(res.status).toBe(401);
  });

  // ============================================
  // F3 (IDOR): config-policy run cross-tenant access
  // ============================================

  function configPolicyRunSelectOnce() {
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue([{
            id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
            automationId: null,
            configPolicyId: 'policy-1',
            configItemName: 'Patch Policy',
            configItemKey: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
            triggeredBy: 'schedule:slot',
            status: 'skipped',
            skipReason: 'no_target_devices',
            devicesNotAdmitted: null,
            devicesTargeted: 0,
            devicesSucceeded: 0,
            devicesFailed: 0,
            devicesCancelled: 0,
            targetDeviceIds: null,
            triggerContext: { secret: 'trigger-context' },
            logs: [{ level: 'warning', message: 'Skipped: the policy\'s assignments resolve to no devices' }],
          }]),
        }),
      }),
    } as any);
  }

  it('a config-policy run is 404 for a caller who cannot read its policy', async () => {
    configPolicyRunSelectOnce();
    readableConfigPolicyMock.mockResolvedValueOnce(null);

    const res = await app.request('/automations/runs/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', {
      method: 'GET',
      headers: { Authorization: 'Bearer valid-token' }
    });

    expect(res.status).toBe(404);
    const body = await res.json();
    expect(body.error).toBe('Automation run not found');
    // Must not leak any of the config-policy run details.
    expect(JSON.stringify(body)).not.toContain('policy-1');
    expect(JSON.stringify(body)).not.toContain('Patch Policy');
    expect(readableConfigPolicyMock).toHaveBeenCalledWith('policy-1', expect.objectContaining({ orgId: 'org-123' }));
  });

  for (const [label, owner] of [
    ['org-owned', { id: 'policy-1', orgId: 'org-123', partnerId: null }],
    ['partner-owned', { id: 'policy-1', orgId: null, partnerId: 'partner-123' }],
  ] as const) {
    it(`a config-policy run is readable by a reader of its policy (${label})`, async () => {
      configPolicyRunSelectOnce();
      readableConfigPolicyMock.mockResolvedValueOnce(owner);
      vi.mocked(db.select)
        // Per-device results (#2023), script executions (#3162), command results (#3188).
        .mockReturnValueOnce(deviceResultsSelectMock([]))
        .mockReturnValueOnce(scriptExecutionsSelectMock([]))
        .mockReturnValueOnce(commandResultsSelectMock([]));

      const res = await app.request('/automations/runs/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', {
        method: 'GET',
        headers: { Authorization: 'Bearer valid-token' }
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body).toMatchObject({
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        configPolicyId: 'policy-1',
        configItemName: 'Patch Policy',
        itemName: 'Patch Policy',
        itemKey: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        status: 'skipped',
        skipReason: 'no_target_devices',
        automation: null,
        deviceResults: [],
        logs: ["[warning] Skipped: the policy's assignments resolve to no devices"],
      });
      // The trigger context is withheld from the run view.
      expect(body.triggerContext).toBeUndefined();
    });
  }

  it('returns 404 for an automation-backed run whose org the caller cannot access', async () => {
    // First select: the run (automationId set).
    vi.mocked(db.select)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
              automationId: 'auto-OTHER',
              configPolicyId: null,
              status: 'running',
              logs: [],
            }])
          })
        })
      } as any)
      // Second select (getAutomationWithOrgCheck): the automation resolving to org-OTHER.
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              id: 'auto-OTHER',
              name: 'Other Tenant Automation',
              orgId: 'org-OTHER',
            }])
          })
        })
      } as any);

    const res = await app.request('/automations/runs/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', {
      method: 'GET',
      headers: { Authorization: 'Bearer valid-token' }
    });

    expect(res.status).toBe(404);
    const body = await res.json();
    expect(body.error).toBe('Automation run not found');
    // Must not leak the automation name or the owning org id.
    expect(JSON.stringify(body)).not.toContain('Other Tenant Automation');
    expect(JSON.stringify(body)).not.toContain('org-OTHER');
  });

  it('returns 200 for an automation-backed run whose org the caller can access', async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
              automationId: '11111111-1111-4111-8111-111111111111',
              configPolicyId: null,
              status: 'completed',
              logs: [],
            }])
          })
        })
      } as any)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              id: '11111111-1111-4111-8111-111111111111',
              name: 'Automation One',
              orgId: 'org-123',
            }])
          })
        })
      } as any)
      // Third select: per-device results (#2023).
      .mockReturnValueOnce(deviceResultsSelectMock([
        {
          deviceId: 'device-1',
          status: 'success',
          startedAt: '2026-07-08T00:00:00.000Z',
          completedAt: '2026-07-08T00:00:03.000Z',
          output: '[info] Script queued',
          error: null,
          hostname: 'HOST-1',
          displayName: 'Reception PC',
        },
        {
          deviceId: 'device-2',
          status: 'failed',
          startedAt: '2026-07-08T00:00:00.000Z',
          completedAt: '2026-07-08T00:00:02.000Z',
          output: '[error] boom',
          error: 'boom',
          hostname: 'HOST-2',
          displayName: null,
        },
      ]))
      // Fourth select: the run's script executions (#3162) — the REAL stdout
      // from `run_script` actions, which automation_run_device_results.output
      // never carries.
      .mockReturnValueOnce(scriptExecutionsSelectMock([
        {
          executionId: 'ee111111-1111-4111-8111-111111111111',
          deviceId: 'device-1',
          scriptId: 'script-1',
          scriptName: 'Collect logs',
          status: 'completed',
          exitCode: 0,
          stdout: 'hello from the agent',
          stderr: null,
          errorMessage: null,
          createdAt: '2026-07-08T00:00:00.000Z',
        },
        // Second action on the SAME device — must group, not overwrite. Null
        // scriptName is the partner-wide-script case (invisible under an
        // org-scoped RLS context), which must still yield an output row.
        {
          executionId: 'ee222222-2222-4222-8222-222222222222',
          deviceId: 'device-1',
          scriptId: 'script-2',
          scriptName: null,
          status: 'failed',
          exitCode: 3,
          stdout: null,
          stderr: 'kaboom',
          errorMessage: 'script exited non-zero',
          createdAt: '2026-07-08T00:00:01.000Z',
        },
      ]))
      .mockReturnValueOnce(commandResultsSelectMock([]));

    const res = await app.request('/automations/runs/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', {
      method: 'GET',
      headers: { Authorization: 'Bearer valid-token' }
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.id).toBe('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');
    expect(body.status).toBe('success');
    expect(body.automation).toEqual({
      id: '11111111-1111-4111-8111-111111111111',
      name: 'Automation One',
      orgId: 'org-123',
    });
    // Per-device breakdown is included and shaped for the UI (#2023):
    // display name falls back to hostname, duration is derived from timestamps.
    expect(body.deviceResults).toHaveLength(2);
    expect(body.deviceResults[0]).toMatchObject({
      deviceId: 'device-1',
      deviceName: 'Reception PC',
      status: 'success',
      duration: 3000,
      output: '[info] Script queued',
    });
    expect(body.deviceResults[1]).toMatchObject({
      deviceId: 'device-2',
      deviceName: 'HOST-2',
      status: 'failed',
      duration: 2000,
      error: 'boom',
    });
    // #3162: the script's real stdout rides along on the device that ran it,
    // and only on that device. Both of the device's executions are present, in
    // created_at order — a second run_script action must not clobber the first.
    expect(body.deviceResults[0].scriptResults).toHaveLength(2);
    expect(body.deviceResults[0].scriptResults[0]).toMatchObject({
      executionId: 'ee111111-1111-4111-8111-111111111111',
      scriptId: 'script-1',
      scriptName: 'Collect logs',
      status: 'completed',
      exitCode: 0,
      stdout: 'hello from the agent',
    });
    expect(body.deviceResults[0].scriptResults[1]).toMatchObject({
      executionId: 'ee222222-2222-4222-8222-222222222222',
      status: 'failed',
      exitCode: 3,
      stderr: 'kaboom',
      error: 'script exited non-zero',
    });
    // A script whose name RLS hid is still reported, just unnamed.
    expect(body.deviceResults[0].scriptResults[1].scriptName).toBeUndefined();
    expect(body.deviceResults[1].scriptResults).toBeUndefined();

    // The executions query is keyed on the run — without this predicate it
    // would return every execution the caller can see.
    expect(capturedScriptExecWhere).toHaveLength(1);
    expect(JSON.stringify(capturedScriptExecWhere[0]))
      .toContain('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');
  });

  it('truncates oversized script stdout/stderr and flags it (#3162)', async () => {
    const longStdout = 'x'.repeat(20_000);
    vi.mocked(db.select)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
              automationId: '11111111-1111-4111-8111-111111111111',
              status: 'completed',
              logs: [],
            }])
          })
        })
      } as any)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              id: '11111111-1111-4111-8111-111111111111',
              name: 'Automation One',
              orgId: 'org-123',
            }])
          })
        })
      } as any)
      .mockReturnValueOnce(deviceResultsSelectMock([
        {
          deviceId: 'device-1',
          status: 'success',
          startedAt: '2026-07-08T00:00:00.000Z',
          completedAt: '2026-07-08T00:00:03.000Z',
          output: null,
          error: null,
          hostname: 'HOST-1',
          displayName: null,
        },
      ]))
      .mockReturnValueOnce(scriptExecutionsSelectMock([
        {
          executionId: 'ee333333-3333-4333-8333-333333333333',
          deviceId: 'device-1',
          scriptId: 'script-1',
          scriptName: 'Chatty',
          status: 'completed',
          exitCode: 0,
          // SQL selects left(col, N+1); anything longer than N overflowed.
          stdout: longStdout,
          stderr: null,
          errorMessage: null,
          createdAt: '2026-07-08T00:00:00.000Z',
        },
      ]))
      .mockReturnValueOnce(commandResultsSelectMock([]));

    const res = await app.request('/automations/runs/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', {
      method: 'GET',
      headers: { Authorization: 'Bearer valid-token' }
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    const script = body.deviceResults[0].scriptResults[0];
    // This response is re-polled every few seconds while a run is live, and
    // stdout is accepted up to 5MB per execution — it must not ship whole.
    expect(script.stdout.length).toBe(16_384);
    expect(script.stdoutTruncated).toBe(true);
  });

  it('returns execute_command output per device as commandResults (#3188)', async () => {
    const longOutput = 'y'.repeat(20_000);
    vi.mocked(db.select)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
              automationId: '11111111-1111-4111-8111-111111111111',
              status: 'completed',
              logs: [],
            }])
          })
        })
      } as any)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              id: '11111111-1111-4111-8111-111111111111',
              name: 'Automation One',
              orgId: 'org-123',
            }])
          })
        })
      } as any)
      .mockReturnValueOnce(deviceResultsSelectMock([
        {
          deviceId: 'device-1',
          status: 'success',
          startedAt: '2026-07-08T00:00:00.000Z',
          completedAt: '2026-07-08T00:00:03.000Z',
          output: null,
          error: null,
          hostname: 'HOST-1',
          displayName: null,
        },
        {
          deviceId: 'device-2',
          status: 'running',
          startedAt: '2026-07-08T00:00:00.000Z',
          completedAt: null,
          output: null,
          error: null,
          hostname: 'HOST-2',
          displayName: null,
        },
      ]))
      .mockReturnValueOnce(scriptExecutionsSelectMock([]))
      .mockReturnValueOnce(commandResultsSelectMock([
        {
          deviceId: 'device-1',
          actionIndex: 0,
          status: 'succeeded',
          output: 'ipconfig says hi',
          error: null,
          message: null,
        },
        // A second execute_command on the same device groups, in action order.
        {
          deviceId: 'device-1',
          actionIndex: 2,
          status: 'failed',
          // SQL selects left(col, N+1); anything longer than N overflowed.
          output: longOutput,
          error: 'e'.repeat(9_000),
          message: null,
        },
        {
          deviceId: 'device-2',
          actionIndex: 0,
          status: 'queued',
          output: null,
          error: null,
          message: 'Queued — device offline',
        },
      ]));

    const res = await app.request('/automations/runs/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', {
      method: 'GET',
      headers: { Authorization: 'Bearer valid-token' }
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    const first = body.deviceResults[0].commandResults;
    expect(first).toHaveLength(2);
    expect(first[0]).toMatchObject({ actionIndex: 0, status: 'succeeded', output: 'ipconfig says hi' });
    expect(first[0].outputTruncated).toBeUndefined();
    expect(first[1]).toMatchObject({ actionIndex: 2, status: 'failed', outputTruncated: true, errorTruncated: true });
    expect(first[1].output.length).toBe(16_384);
    expect(first[1].error.length).toBe(8_192);
    expect(body.deviceResults[1].commandResults).toEqual([
      { actionIndex: 0, status: 'queued', message: 'Queued — device offline' },
    ]);
    expect(body.deviceResults[0].scriptResults).toBeUndefined();

    // Keyed on the run and restricted to execute_command actions — dropping
    // either predicate would return every action result the caller can see.
    expect(capturedCommandResultsWhere).toHaveLength(1);
    const where = JSON.stringify(capturedCommandResultsWhere[0]);
    expect(where).toContain('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');
    expect(where).toContain('execute_command');
  });

  // ============================================
  // F8 (audit): webhook-triggered run must be audited
  // ============================================

  it('writes an audit event when a signed webhook creates a run', async () => {
    vi.mocked(db.select).mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue([{
            id: '11111111-1111-4111-8111-111111111111',
            name: 'Webhook Automation',
            orgId: 'org-123',
            enabled: true,
            trigger: { type: 'webhook', secret: 'secret-123' },
            actions: [{ type: 'execute_command', command: 'echo ok' }]
          }])
        })
      })
    } as any);
    const rawBody = JSON.stringify({ ping: true, id: 'audit-1' });
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = `sha256=${createHmac('sha256', 'secret-123').update(`${timestamp}.${rawBody}`).digest('hex')}`;

    const res = await app.request('/automations/webhooks/11111111-1111-4111-8111-111111111111', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-breeze-timestamp': timestamp,
        'x-breeze-signature': signature,
        'x-breeze-event-id': 'event-audit-1',
      },
      body: rawBody
    });

    expect(res.status).toBe(202);
    expect(writeAuditEvent).toHaveBeenCalledTimes(1);
    expect(writeAuditEvent).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        orgId: 'org-123',
        action: 'automation.trigger.webhook',
        resourceType: 'automation',
        resourceId: '11111111-1111-4111-8111-111111111111',
        resourceName: 'Webhook Automation',
        actorType: 'system',
        details: expect.objectContaining({
          runId: 'run-1',
          devicesTargeted: 2,
        }),
      }),
    );
  });

  // #7363 — the webhook route has no auth context of its own.
  const WEBHOOK_ROW = {
    id: '11111111-1111-4111-8111-111111111111',
    name: 'Webhook Automation',
    orgId: 'org-123',
    partnerId: null,
    enabled: true,
    trigger: { type: 'webhook', secret: 'secret-123' },
    actions: [{ type: 'execute_command', command: 'echo ok' }]
  };
  const mockAutomationReads = (...rows: unknown[][]) => {
    const limit = vi.fn();
    for (const r of rows) limit.mockResolvedValueOnce(r);
    limit.mockResolvedValue(rows[rows.length - 1]);
    vi.mocked(db.select).mockReturnValue({
      from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit }) })
    } as any);
  };
  const signedWebhookRequest = (eventId: string) => {
    const rawBody = JSON.stringify({ ping: true, eventId });
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = `sha256=${createHmac('sha256', 'secret-123').update(`${timestamp}.${rawBody}`).digest('hex')}`;
    return app.request('/automations/webhooks/11111111-1111-4111-8111-111111111111', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-breeze-timestamp': timestamp,
        'x-breeze-signature': signature,
        'x-breeze-event-id': eventId,
      },
      body: rawBody
    });
  };

  it('creates the webhook run inside the automation owner context, not system scope (#7363)', async () => {
    mockAutomationReads([WEBHOOK_ROW]);
    let activeContext: unknown = null;
    let createdUnderContext: unknown = 'not-created';
    vi.mocked(withDbAccessContext).mockImplementationOnce(async (ctx: unknown, fn: () => any) => {
      activeContext = ctx;
      try { return await fn(); } finally { activeContext = null; }
    });
    const defaultCreate = vi.mocked(createAutomationRunRecord).getMockImplementation();
    vi.mocked(createAutomationRunRecord).mockImplementationOnce(async (...args: any[]) => {
      createdUnderContext = activeContext;
      return (defaultCreate as any)(...args);
    });

    const res = await signedWebhookRequest('event-owner-ctx-1');

    expect(res.status).toBe(202);
    // System scope only for the two read-only lookups.
    expect(vi.mocked(withSystemDbAccessContext).mock.calls.map((call) => call[1])).toEqual([
      'automations.webhook.lookup',
      'automations.webhook.owner',
    ]);
    expect(createdUnderContext).toMatchObject({
      scope: 'organization',
      orgId: 'org-123',
      accessibleOrgIds: ['org-123'],
      accessiblePartnerIds: [],
    });
    expect(enqueueAutomationRun).toHaveBeenCalledTimes(1);
  });

  it('refuses a verified webhook with 403 and an audit trace when the owning tenant is not active (#7363)', async () => {
    mockAutomationReads([WEBHOOK_ROW]);
    vi.mocked(resolveAutomationWebhookOwnerContext).mockResolvedValueOnce(null);

    const res = await signedWebhookRequest('event-owner-inactive-1');

    expect(res.status).toBe(403);
    expect(createAutomationRunRecord).not.toHaveBeenCalled();
    expect(enqueueAutomationRun).not.toHaveBeenCalled();
    expect(writeAuditEvent).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: 'automation.trigger.webhook',
        result: 'denied',
        details: expect.objectContaining({ reason: 'owner_inactive' }),
      }),
    );
  });

  it('refuses a verified webhook with 403 and an audit trace when no target organization is active', async () => {
    mockAutomationReads([WEBHOOK_ROW]);
    vi.mocked(createAutomationRunRecord).mockRejectedValueOnce(
      new AutomationTenantInactiveError('no_active_target_organization'),
    );

    const res = await signedWebhookRequest('event-no-active-target-1');

    expect(res.status).toBe(403);
    expect(enqueueAutomationRun).not.toHaveBeenCalled();
    expect(writeAuditEvent).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: 'automation.trigger.webhook',
        result: 'denied',
        details: expect.objectContaining({ reason: 'no_active_target_organization' }),
      }),
    );
  });

  const PARTNER_ID = '22222222-2222-4222-8222-222222222222';
  const PARTNER_WEBHOOK_ROW = { ...WEBHOOK_ROW, orgId: null, partnerId: PARTNER_ID };

  it('the denied entry of a partner-wide automation whose partner is not active carries that partner', async () => {
    mockAutomationReads([PARTNER_WEBHOOK_ROW]);
    vi.mocked(resolveAutomationWebhookOwnerContext).mockResolvedValueOnce(null);

    const res = await signedWebhookRequest('event-partner-inactive-1');

    expect(res.status).toBe(403);
    expect(writeAuditEvent).toHaveBeenCalledTimes(1);
    expect(writeAuditEvent).toHaveBeenCalledWith(expect.anything(), {
      orgId: null,
      partnerId: PARTNER_ID,
      action: 'automation.trigger.webhook',
      resourceType: 'automation',
      resourceId: PARTNER_WEBHOOK_ROW.id,
      resourceName: PARTNER_WEBHOOK_ROW.name,
      actorType: 'system',
      details: { triggeredBy: 'webhook', reason: 'owner_inactive' },
      result: 'denied',
    });
  });

  it('the denied entry of a partner-wide automation with no active target organization carries its partner', async () => {
    mockAutomationReads([PARTNER_WEBHOOK_ROW]);
    vi.mocked(createAutomationRunRecord).mockRejectedValueOnce(
      new AutomationTenantInactiveError('no_active_target_organization'),
    );

    const res = await signedWebhookRequest('event-partner-no-target-1');

    expect(res.status).toBe(403);
    expect(writeAuditEvent).toHaveBeenCalledTimes(1);
    expect(writeAuditEvent).toHaveBeenCalledWith(expect.anything(), {
      orgId: null,
      partnerId: PARTNER_ID,
      action: 'automation.trigger.webhook',
      resourceType: 'automation',
      resourceId: PARTNER_WEBHOOK_ROW.id,
      resourceName: PARTNER_WEBHOOK_ROW.name,
      actorType: 'system',
      details: { triggeredBy: 'webhook', reason: 'no_active_target_organization' },
      result: 'denied',
    });
  });

  it('the denied entry of an organization-owned automation names its organization and no partner', async () => {
    mockAutomationReads([WEBHOOK_ROW]);
    vi.mocked(resolveAutomationWebhookOwnerContext).mockResolvedValueOnce(null);

    await signedWebhookRequest('event-org-inactive-attr-1');

    expect(writeAuditEvent).toHaveBeenCalledTimes(1);
    const entry = vi.mocked(writeAuditEvent).mock.calls[0]![1];
    expect(entry).toMatchObject({ orgId: 'org-123', result: 'denied' });
    expect(entry).not.toHaveProperty('partnerId');
  });

  it('does not resolve the owner for a caller whose signature fails (#7363)', async () => {
    mockAutomationReads([{ ...WEBHOOK_ROW, trigger: { type: 'webhook', secret: 'other-secret' } }]);

    const res = await signedWebhookRequest('event-owner-unsigned-1');

    expect(res.status).toBe(401);
    expect(resolveAutomationWebhookOwnerContext).not.toHaveBeenCalled();
  });

  it.each([
    ['deleted', []],
    ['disabled', [{ ...WEBHOOK_ROW, enabled: false }]],
    ['re-owned', [{ ...WEBHOOK_ROW, orgId: 'org-other' }]],
    ['re-keyed', [{ ...WEBHOOK_ROW, trigger: { type: 'webhook', secret: 'rotated' } }]],
  ])('404s when the automation was %s between the lookup and the owner-context re-read (#7363)', async (_label, reread) => {
    mockAutomationReads([WEBHOOK_ROW], reread);

    const res = await signedWebhookRequest(`event-reread-${_label}`);

    expect(res.status).toBe(404);
    expect(createAutomationRunRecord).not.toHaveBeenCalled();
    expect(enqueueAutomationRun).not.toHaveBeenCalled();
  });
});

// ============================================================
// Dual-ownership (#2133): partner-wide automations (org_id NULL,
// partner_id set). Create is gated on canManagePartnerWidePolicies;
// loaded-row access allows the owning partner and system, never org
// tokens; mutations/trigger on partner-wide rows require the capability.
// ============================================================

describe('automations routes — partner-wide dual-ownership (#2133)', () => {
  let app: Hono;

  const partnerAdminAuth = {
    user: { id: 'user-123', email: 'admin@example.com', name: 'Partner Admin' },
    scope: 'partner',
    partnerId: 'partner-1',
    partnerOrgAccess: 'all',
    orgId: null,
    token: { sub: 'user-123' },
    accessibleOrgIds: ['org-123'],
    canAccessOrg: (orgId: string) => orgId === 'org-123',
  };

  const partnerSelectedAuth = {
    ...partnerAdminAuth,
    partnerOrgAccess: 'selected',
  };

  const partnerWideAutomation = {
    id: '22222222-2222-4222-8222-222222222222',
    name: 'Partner-wide automation',
    orgId: null,
    partnerId: 'partner-1',
    trigger: { type: 'event', eventType: 'device.offline' },
    conditions: null,
    actions: [{ type: 'create_alert', alertSeverity: 'medium', alertMessage: 'x' }],
    onFailure: 'stop',
    notificationTargets: {},
    enabled: true,
    runCount: 0,
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  function mockSelectAutomationOnce(row: Record<string, unknown> | undefined) {
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue(row ? [row] : []),
        }),
      }),
    } as any);
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockState.permissions = undefined;
    mockState.auth = undefined;
    app = new Hono();
    app.route('/automations', automationRoutes);
  });

  it('creates a partner-wide automation (orgId NULL, partnerId from token) for a full partner admin', async () => {
    mockState.auth = partnerAdminAuth;
    const valuesSpy = vi.fn().mockReturnValue({
      returning: vi.fn().mockResolvedValue([partnerWideAutomation]),
    });
    vi.mocked(db.insert).mockReturnValue({ values: valuesSpy } as any);

    const res = await app.request('/automations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
      body: JSON.stringify({
        ownerScope: 'partner',
        name: 'Partner-wide automation',
        trigger: { type: 'event', eventType: 'device.offline' },
        actions: [{ type: 'create_alert', alertSeverity: 'medium', alertMessage: 'x' }],
      }),
    });

    expect(res.status).toBe(201);
    expect(valuesSpy).toHaveBeenCalledWith(
      expect.objectContaining({ orgId: null, partnerId: 'partner-1' }),
    );
  });

  it('rejects ownerScope=partner for a partner user without full org access (403)', async () => {
    mockState.auth = partnerSelectedAuth;

    const res = await app.request('/automations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
      body: JSON.stringify({
        ownerScope: 'partner',
        name: 'Denied',
        trigger: { type: 'manual' },
        actions: [{ type: 'create_alert', alertSeverity: 'medium', alertMessage: 'x' }],
      }),
    });

    expect(res.status).toBe(403);
    expect(vi.mocked(db.insert)).not.toHaveBeenCalled();
  });

  it('rejects ownerScope=partner for an org-scope caller (403)', async () => {
    const res = await app.request('/automations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
      body: JSON.stringify({
        ownerScope: 'partner',
        name: 'Denied',
        trigger: { type: 'manual' },
        actions: [{ type: 'create_alert', alertSeverity: 'medium', alertMessage: 'x' }],
      }),
    });

    expect(res.status).toBe(403);
    expect(vi.mocked(db.insert)).not.toHaveBeenCalled();
  });

  it('an org-scope caller gets 404 for a partner-wide automation (no existence oracle)', async () => {
    mockSelectAutomationOnce(partnerWideAutomation);

    const res = await app.request('/automations/22222222-2222-4222-8222-222222222222', {
      method: 'GET',
      headers: { Authorization: 'Bearer valid-token' },
    });

    expect(res.status).toBe(404);
  });

  it('the owning partner can read its partner-wide automation', async () => {
    mockState.auth = partnerAdminAuth;
    mockSelectAutomationOnce(partnerWideAutomation);
    // recent runs + run stats queries
    vi.mocked(db.select)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            orderBy: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) }),
          }),
        }),
      } as any)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([{ totalRuns: 0, completedRuns: 0, failedRuns: 0, partialRuns: 0 }]),
        }),
      } as any);

    const res = await app.request('/automations/22222222-2222-4222-8222-222222222222', {
      method: 'GET',
      headers: { Authorization: 'Bearer valid-token' },
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.id).toBe('22222222-2222-4222-8222-222222222222');
    expect(body.orgId).toBeNull();
  });

  it('a DIFFERENT partner gets 404 for a partner-wide automation', async () => {
    mockState.auth = { ...partnerAdminAuth, partnerId: 'partner-2' };
    mockSelectAutomationOnce(partnerWideAutomation);

    const res = await app.request('/automations/22222222-2222-4222-8222-222222222222', {
      method: 'GET',
      headers: { Authorization: 'Bearer valid-token' },
    });

    expect(res.status).toBe(404);
  });

  it('a partner user WITHOUT full org access can see but not update a partner-wide automation (403)', async () => {
    mockState.auth = partnerSelectedAuth;
    mockSelectAutomationOnce(partnerWideAutomation);

    const res = await app.request('/automations/22222222-2222-4222-8222-222222222222', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
      body: JSON.stringify({ name: 'Renamed' }),
    });

    expect(res.status).toBe(403);
    expect(vi.mocked(db.update)).not.toHaveBeenCalled();
  });

  it('a partner user WITHOUT full org access cannot delete a partner-wide automation (403)', async () => {
    mockState.auth = partnerSelectedAuth;
    mockSelectAutomationOnce(partnerWideAutomation);

    const res = await app.request('/automations/22222222-2222-4222-8222-222222222222', {
      method: 'DELETE',
      headers: { Authorization: 'Bearer valid-token' },
    });

    expect(res.status).toBe(403);
    expect(deleteAutomationMock).not.toHaveBeenCalled();
  });

  it('a partner user WITHOUT full org access cannot manually trigger a partner-wide automation (403)', async () => {
    mockState.auth = partnerSelectedAuth;
    mockSelectAutomationOnce(partnerWideAutomation);

    const res = await app.request('/automations/22222222-2222-4222-8222-222222222222/trigger', {
      method: 'POST',
      headers: { Authorization: 'Bearer valid-token' },
    });

    expect(res.status).toBe(403);
    expect(vi.mocked(createAutomationRunRecord)).not.toHaveBeenCalled();
  });

  it('a full partner admin CAN update its partner-wide automation', async () => {
    mockState.auth = partnerAdminAuth;
    mockSelectAutomationOnce(partnerWideAutomation);
    vi.mocked(db.update).mockReturnValue({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([{ ...partnerWideAutomation, name: 'Renamed' }]),
        }),
      }),
    } as any);

    const res = await app.request('/automations/22222222-2222-4222-8222-222222222222', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
      body: JSON.stringify({ name: 'Renamed' }),
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.name).toBe('Renamed');
  });
});

describe('automations routes — POST /runs/:runId/cancel (#3525 W05)', () => {
  let app: Hono;

  const RUN_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const AUTOMATION_ID = '11111111-1111-4111-8111-111111111111';

  const orgRun = {
    id: RUN_ID,
    automationId: AUTOMATION_ID,
    configPolicyId: null,
    status: 'running',
    triggeredBy: 'manual:user-123',
  };
  const orgAutomation = {
    id: AUTOMATION_ID,
    name: 'Nightly patch',
    orgId: 'org-123',
    partnerId: null,
    conditions: null,
    trigger: { type: 'manual' },
  };
  const partnerWideAutomation = { ...orgAutomation, orgId: null, partnerId: 'partner-1' };

  const cancelledOutcome = {
    kind: 'cancelled',
    alreadyCancelling: false,
    actionsCancelled: 2,
    executionsStopped: 0,
    executionsRequested: 3,
    executions: { requested: 3, retracted: 0, alreadyCancelling: 1, noActionNeeded: 0, failed: 0 },
    uncancellableActions: [
      { actionIndex: 4, actionType: 'deploy_software', reason: 'Software deployments cannot be recalled.' },
    ],
  };

  function mockSelectOnce(rows: unknown[]) {
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue(rows) }),
      }),
    } as any);
  }

  function post(body?: unknown) {
    return app.request(`/automations/runs/${RUN_ID}/cancel`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer valid-token',
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockState.permissions = undefined;
    mockState.auth = undefined;
    cancelAutomationRunMock.mockReset().mockResolvedValue(cancelledOutcome);
    vi.mocked(checkAutomationTargetsWithinSiteScope).mockResolvedValue({
      ok: true, outOfScopeDeviceIds: [], unbounded: false,
    } as any);
    app = new Hono();
    app.route('/automations', automationRoutes);
  });

  it('404s an unknown run without touching the service', async () => {
    mockSelectOnce([]);
    const res = await post();
    expect(res.status).toBe(404);
    expect(cancelAutomationRunMock).not.toHaveBeenCalled();
  });

  it('404s a malformed run id', async () => {
    const res = await app.request('/automations/runs/not-a-uuid/cancel', {
      method: 'POST',
      headers: { Authorization: 'Bearer valid-token' },
    });
    expect(res.status).toBe(404);
    expect(cancelAutomationRunMock).not.toHaveBeenCalled();
  });

  it('404s a config-policy run (stop is not offered for runs without an automation row)', async () => {
    mockSelectOnce([{ ...orgRun, automationId: null, configPolicyId: 'policy-1' }]);
    const res = await post();
    expect(res.status).toBe(404);
    expect(cancelAutomationRunMock).not.toHaveBeenCalled();
  });

  it('404s (never 403) a run belonging to another tenant, to avoid an existence oracle', async () => {
    mockSelectOnce([orgRun]);
    mockSelectOnce([{ ...orgAutomation, orgId: 'org-other' }]);
    const res = await post();
    expect(res.status).toBe(404);
    expect(cancelAutomationRunMock).not.toHaveBeenCalled();
  });

  it('403s an org-scoped operator stopping a PARTNER-WIDE run', async () => {
    // OD7-A: they may stop individual executions on their own devices, but not
    // a run that fans out across sibling tenants.
    mockState.auth = {
      user: { id: 'user-123', email: 'tech@example.com', name: 'Org Tech' },
      scope: 'partner',
      partnerId: 'partner-1',
      partnerOrgAccess: 'selected',
      orgId: null,
      token: { sub: 'user-123' },
      accessibleOrgIds: ['org-123'],
      canAccessOrg: (orgId: string) => orgId === 'org-123',
    };
    mockSelectOnce([orgRun]);
    mockSelectOnce([partnerWideAutomation]);
    const res = await post();
    expect(res.status).toBe(403);
    expect(cancelAutomationRunMock).not.toHaveBeenCalled();
  });

  it('403s a site-restricted user whose run spans sibling sites', async () => {
    mockSelectOnce([orgRun]);
    mockSelectOnce([orgAutomation]);
    vi.mocked(checkAutomationTargetsWithinSiteScope).mockResolvedValue({
      ok: false, outOfScopeDeviceIds: ['device-9'], unbounded: false,
    } as any);
    const res = await post();
    expect(res.status).toBe(403);
    expect(cancelAutomationRunMock).not.toHaveBeenCalled();
  });

  it('cancels, audits, and reports the tally honestly', async () => {
    mockSelectOnce([orgRun]);
    mockSelectOnce([orgAutomation]);
    const res = await post();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({
      success: true,
      run: { id: RUN_ID, status: 'cancelled' },
      // Nothing was PROVEN stopped: three devices were merely asked.
      executionsStopped: 0,
      executionsRequested: 3,
      actionsCancelled: 2,
      executions: { alreadyCancelling: 1 },
      uncancellableActions: [{ actionIndex: 4, actionType: 'deploy_software' }],
    });
    expect(cancelAutomationRunMock).toHaveBeenCalledWith({
      runId: RUN_ID,
      actorId: 'user-123',
      actorLabel: 'test@example.com',
      graceSeconds: undefined,
    });
    expect(vi.mocked(writeRouteAudit)).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: 'automation.run.cancel',
        resourceType: 'automation_run',
        resourceId: RUN_ID,
      }),
    );
  });

  it('409s a run that already finished on its own rather than relabelling it', async () => {
    mockSelectOnce([{ ...orgRun, status: 'completed' }]);
    mockSelectOnce([orgAutomation]);
    cancelAutomationRunMock.mockResolvedValue({ kind: 'already_terminal', status: 'completed' });
    const res = await post();
    expect(res.status).toBe(409);
  });

  it('404s when the run vanished between the read and the cancel', async () => {
    mockSelectOnce([orgRun]);
    mockSelectOnce([orgAutomation]);
    cancelAutomationRunMock.mockResolvedValue({ kind: 'not_found' });
    const res = await post();
    expect(res.status).toBe(404);
  });

  it('forwards an in-range graceSeconds and rejects an out-of-range one', async () => {
    mockSelectOnce([orgRun]);
    mockSelectOnce([orgAutomation]);
    expect((await post({ graceSeconds: 12 })).status).toBe(200);
    expect(cancelAutomationRunMock).toHaveBeenCalledWith(expect.objectContaining({ graceSeconds: 12 }));

    // Out of range is rejected, never silently reinterpreted as the default.
    cancelAutomationRunMock.mockClear();
    const res = await post({ graceSeconds: 999 });
    expect(res.status).toBe(400);
    expect(cancelAutomationRunMock).not.toHaveBeenCalled();
  });
});

describe('automations routes — target validation on write (#8598)', () => {
  let app: Hono;
  const G1 = '99999999-9999-4999-8999-999999999991';
  const AUTOMATION_ID = '11111111-1111-4111-8111-111111111111';
  const invalidGroup = {
    ok: false,
    code: 'INVALID_TARGET',
    error: `Device group(s) not found in this automation's organization: ${G1}`,
    groupIds: [G1],
  };

  const orgAutomation = {
    id: AUTOMATION_ID,
    name: 'Automation One',
    orgId: 'org-123',
    partnerId: null,
    enabled: true,
    trigger: { type: 'manual' },
    conditions: { type: 'all' },
    actions: [],
  };

  function mockSelectAutomationOnce(row: Record<string, unknown>) {
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([row]) }),
      }),
    } as any);
  }

  const send = (method: string, path: string, body: unknown) => app.request(path, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
    body: JSON.stringify(body),
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mockState.permissions = undefined;
    mockState.auth = undefined;
    validateAutomationTargetConditionsMock.mockImplementation(async () => ({ ok: true }));
    vi.mocked(db.transaction).mockImplementation(async (fn: any) => fn(db as any));
    conversionSummariesForMock.mockReset().mockResolvedValue(new Map());
    resetShadowIfChangedMock.mockReset().mockResolvedValue(false);
    app = new Hono();
    app.route('/automations', automationRoutes);
  });

  it.each(['POST', 'PATCH', 'PUT'])('%s returns the partner-group refusal code with 400 before persisting', async (method) => {
    if (method !== 'POST') mockSelectAutomationOnce(orgAutomation);
    validateAutomationTargetConditionsMock.mockResolvedValueOnce({ ...invalidGroup, code: 'PARTNER_GROUP_TARGET_UNSUPPORTED' });
    const res = await send(method, method === 'POST' ? '/automations' : `/automations/${AUTOMATION_ID}`, {
      ...(method === 'POST' ? { name: 'Group target', trigger: { type: 'manual' }, actions: [{ type: 'create_alert', alertSeverity: 'medium', alertMessage: 'x' }] } : {}),
      conditions: { type: 'groups', groupIds: [G1] },
      caller: expect.objectContaining({ scope: expect.any(String) }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'PARTNER_GROUP_TARGET_UNSUPPORTED', groupIds: [G1] });
    expect(db.insert).not.toHaveBeenCalled();
    expect(db.update).not.toHaveBeenCalled();
  });

  it('create validates the conditions against the resolved owner and rejects with 400 before writing', async () => {
    validateAutomationTargetConditionsMock.mockResolvedValueOnce(invalidGroup);

    const res = await send('POST', '/automations', {
      name: 'Group target',
      trigger: { type: 'manual' },
      conditions: { type: 'groups', groupIds: [G1] },
      actions: [{ type: 'create_alert', alertSeverity: 'medium', alertMessage: 'x' }],
    });

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: invalidGroup.error, code: 'INVALID_TARGET', groupIds: [G1] });
    expect(validateAutomationTargetConditionsMock).toHaveBeenCalledWith({
      owner: { orgId: 'org-123', partnerId: null },
      conditions: { type: 'groups', groupIds: [G1] },
      caller: expect.objectContaining({ scope: expect.any(String) }),
    });
    expect(db.insert).not.toHaveBeenCalled();
    expect(checkAutomationTargetsWithinSiteScope).not.toHaveBeenCalled();
  });

  it('create passes a partner-wide owner to the validator', async () => {
    mockState.auth = {
      user: { id: 'user-123', email: 'admin@example.com', name: 'Partner Admin' },
      scope: 'partner',
      partnerId: 'partner-1',
      partnerOrgAccess: 'all',
      orgId: null,
      token: { sub: 'user-123' },
      accessibleOrgIds: ['org-123'],
      canAccessOrg: (orgId: string) => orgId === 'org-123',
    };
    validateAutomationTargetConditionsMock.mockResolvedValueOnce({
      ok: false, code: 'INVALID_TARGET', error: 'Partner-wide automations cannot target specific device groups',
    });

    const res = await send('POST', '/automations', {
      ownerScope: 'partner',
      name: 'Partner group target',
      trigger: { type: 'manual' },
      conditions: { type: 'groups', groupIds: [G1] },
      actions: [{ type: 'create_alert', alertSeverity: 'medium', alertMessage: 'x' }],
    });

    expect(res.status).toBe(400);
    expect(validateAutomationTargetConditionsMock).toHaveBeenCalledWith(expect.objectContaining({
      owner: { orgId: null, partnerId: 'partner-1' },
    }));
    expect(db.insert).not.toHaveBeenCalled();
  });

  it.each(['PATCH', 'PUT'])('%s validates new conditions against the stored owner', async (method) => {
    mockSelectAutomationOnce(orgAutomation);
    validateAutomationTargetConditionsMock.mockResolvedValueOnce(invalidGroup);

    const res = await send(method, `/automations/${AUTOMATION_ID}`, { conditions: { type: 'groups', groupIds: [G1] } });

    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'INVALID_TARGET', groupIds: [G1] });
    expect(validateAutomationTargetConditionsMock).toHaveBeenCalledWith({
      owner: { orgId: 'org-123', partnerId: null },
      conditions: { type: 'groups', groupIds: [G1] },
      caller: expect.objectContaining({ scope: expect.any(String) }),
    });
    expect(db.update).not.toHaveBeenCalled();
  });

  it('a site-restricted manual trigger hands the check\'s target diagnostics to the run', async () => {
    mockState.permissions = { allowedSiteIds: ['site-allowed'] };
    const targetDiagnostics = { warnings: [], problems: [`Target device group(s) ${G1} no longer exist`] };
    vi.mocked(checkAutomationTargetsWithinSiteScope).mockResolvedValueOnce({
      ok: true,
      outOfScopeDeviceIds: [],
      unbounded: false,
      restricted: true,
      targetDeviceIds: [],
      targetDiagnostics,
    } as any);
    vi.mocked(db.select).mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([orgAutomation]) }),
      }),
    } as any);

    await app.request(`/automations/${AUTOMATION_ID}/trigger`, {
      method: 'POST',
      headers: { Authorization: 'Bearer valid-token' },
    });

    expect(createAutomationRunRecord).toHaveBeenCalledWith(expect.objectContaining({
      boundDeviceIds: [],
      targetDiagnostics,
    }));
  });

  describe("a partner user with selected organization access and a partner group target", () => {
    const selectedAuth = {
      user: { id: 'user-123', email: 'tech@example.com', name: 'Partner Tech' },
      scope: 'partner',
      partnerId: 'partner-1',
      partnerOrgAccess: 'selected',
      orgId: null,
      token: { sub: 'user-123' },
      accessibleOrgIds: ['org-123'],
      canAccessOrg: (orgId: string) => orgId === 'org-123',
    };
    const partnerGroupAutomation = {
      ...orgAutomation,
      orgId: null,
      partnerId: 'partner-1',
      conditions: { type: 'groups', groupIds: [G1] },
    };

    it('cannot create it: 403 before the target is validated', async () => {
      mockState.auth = selectedAuth;
      const res = await send('POST', '/automations', {
        ownerScope: 'partner',
        name: 'Partner group target',
        trigger: { type: 'manual' },
        conditions: { type: 'groups', groupIds: [G1] },
        actions: [{ type: 'create_alert', alertSeverity: 'medium', alertMessage: 'x' }],
      });
      expect(res.status).toBe(403);
      expect(validateAutomationTargetConditionsMock).not.toHaveBeenCalled();
      expect(db.insert).not.toHaveBeenCalled();
    });

    it.each(['PATCH', 'PUT'])('cannot %s it: 403 before the target is validated', async (method) => {
      mockState.auth = selectedAuth;
      mockSelectAutomationOnce(partnerGroupAutomation);
      const res = await send(method, `/automations/${AUTOMATION_ID}`, { conditions: { type: 'groups', groupIds: [G1] } });
      expect(res.status).toBe(403);
      expect(validateAutomationTargetConditionsMock).not.toHaveBeenCalled();
      expect(db.update).not.toHaveBeenCalled();
    });

    it('cannot run it: 403 before any target is resolved', async () => {
      mockState.auth = selectedAuth;
      mockSelectAutomationOnce(partnerGroupAutomation);
      const res = await app.request(`/automations/${AUTOMATION_ID}/trigger`, {
        method: 'POST',
        headers: { Authorization: 'Bearer valid-token' },
      });
      expect(res.status).toBe(403);
      expect(checkAutomationTargetsWithinSiteScope).not.toHaveBeenCalled();
      expect(createAutomationRunRecord).not.toHaveBeenCalled();
    });
  });

  describe('a target filter on fields the device reports about itself', () => {
    const byHostname = { type: 'filter', filter: { operator: 'AND', conditions: [{ field: 'hostname', operator: 'contains', value: 'srv' }] } };
    const byOs = { type: 'filter', filter: { operator: 'AND', conditions: [{ field: 'osType', operator: 'equals', value: 'windows' }] } };
    const stored = { ...orgAutomation, conditions: byHostname };
    const url = `/automations/${AUTOMATION_ID}`;
    const newJob = { name: 'By name', trigger: { type: 'manual' }, actions: [{ type: 'create_alert', alertSeverity: 'medium', alertMessage: 'x' }] };

    function mockUpdateOnce(row: Record<string, unknown>) {
      vi.mocked(db.update).mockReturnValueOnce({
        set: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([row]) }) }),
      } as any);
    }
    async function expectRefused(res: Response) {
      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body).toMatchObject({ code: 'TARGET_FILTER_REFUSED', fields: ['hostname'] });
      expect(body.error).toContain('(hostname)');
      expect(db.insert).not.toHaveBeenCalled();
      expect(db.update).not.toHaveBeenCalled();
    }

    it.each([true, false])('create is refused by the field name (enabled: %s)', async (enabled) => {
      await expectRefused(await send('POST', '/automations', { ...newJob, enabled, conditions: byHostname }));
    });

    it.each(['PATCH', 'PUT'])('%s to such a filter is refused', async (method) => {
      mockSelectAutomationOnce({ ...orgAutomation, conditions: byOs });
      await expectRefused(await send(method, url, { conditions: byHostname }));
    });

    it.each([
      ['alone', { enabled: true }],
      ['with the stored filter sent back', { enabled: true, conditions: byHostname }],
    ])('turning a Job on that has one is refused (%s)', async (_name, body) => {
      mockSelectAutomationOnce({ ...stored, enabled: false });
      await expectRefused(await send('PATCH', url, body));
    });

    it.each([
      ['a rename', { name: 'Other name' }, true],
      ['turning it off', { enabled: false }, true],
      ['a rename while it is off', { name: 'Other name', enabled: false }, false],
    ])('%s of a Job that has one is saved', async (_name, body, enabled) => {
      mockSelectAutomationOnce({ ...stored, enabled });
      mockUpdateOnce(stored);
      const res = await send('PATCH', url, body);
      expect(res.status).toBe(200);
      expect(await res.json()).not.toHaveProperty('warnings');
    });

    it('the whole Job sent back with the same filter is saved, with a warning', async () => {
      mockSelectAutomationOnce(stored);
      mockUpdateOnce(stored);
      const res = await send('PUT', url, { name: 'Other name', enabled: true, conditions: byHostname });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ warnings: [expect.stringContaining('(hostname)')], refusedFilterFields: ['hostname'] });
    });
  });

  describe('the target check\'s warnings on a successful save (#13871)', () => {
    const warning = `Device group ${G1} was excluded from this execution target because its rules use device-reported fields (hostname).`;
    const groupsTarget = { type: 'groups', groupIds: [G1] };
    const createBody = {
      name: 'Group target',
      trigger: { type: 'manual' },
      conditions: groupsTarget,
      actions: [{ type: 'create_alert', alertSeverity: 'medium', alertMessage: 'x' }],
    };

    function mockInsertOnce() {
      vi.mocked(db.insert).mockReturnValueOnce({
        values: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([{ ...orgAutomation, conditions: groupsTarget }]),
        }),
      } as any);
    }

    function mockUpdateOnce() {
      vi.mocked(db.update).mockReturnValueOnce({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([{ ...orgAutomation, conditions: groupsTarget }]),
          }),
        }),
      } as any);
    }

    it('create answers 201 with the warnings', async () => {
      validateAutomationTargetConditionsMock.mockResolvedValueOnce({ ok: true, warnings: [warning] });
      mockInsertOnce();

      const res = await send('POST', '/automations', createBody);

      expect(res.status).toBe(201);
      const body = await res.json();
      expect(body).toMatchObject({ id: AUTOMATION_ID, warnings: [warning] });
    });

    it('create without warnings answers no warnings field', async () => {
      mockInsertOnce();

      const res = await send('POST', '/automations', createBody);

      expect(res.status).toBe(201);
      const body = await res.json();
      expect(body.id).toBe(AUTOMATION_ID);
      expect(body).not.toHaveProperty('warnings');
    });

    it.each(['PATCH', 'PUT'])('%s answers 200 with the warnings', async (method) => {
      mockSelectAutomationOnce(orgAutomation);
      validateAutomationTargetConditionsMock.mockResolvedValueOnce({ ok: true, warnings: [warning] });
      mockUpdateOnce();

      const res = await send(method, `/automations/${AUTOMATION_ID}`, { conditions: groupsTarget });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body).toMatchObject({ id: AUTOMATION_ID, warnings: [warning] });
    });

    it.each(['PATCH', 'PUT'])('%s without warnings answers no warnings field', async (method) => {
      mockSelectAutomationOnce(orgAutomation);
      mockUpdateOnce();

      const res = await send(method, `/automations/${AUTOMATION_ID}`, { conditions: groupsTarget });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.id).toBe(AUTOMATION_ID);
      expect(body).not.toHaveProperty('warnings');
    });
  });

  it('an update that omits conditions skips target validation', async () => {
    mockSelectAutomationOnce(orgAutomation);
    vi.mocked(db.update).mockReturnValue({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([{ ...orgAutomation, enabled: false }]),
        }),
      }),
    } as any);

    const res = await send('PATCH', `/automations/${AUTOMATION_ID}`, { enabled: false });

    expect(res.status).toBe(200);
    expect(validateAutomationTargetConditionsMock).not.toHaveBeenCalled();
  });
});
