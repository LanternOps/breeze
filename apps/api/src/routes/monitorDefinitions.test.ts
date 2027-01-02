import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { MONITOR_KINDS } from '@breeze/shared';

/**
 * Route tests for /monitor-definitions (#5287 W02).
 *
 * Style follows apps/api/src/routes/aiAgents.test.ts: middleware
 * (requireScope/requirePermission/requireMfa) is replaced with cheap gates
 * controlled by hoisted mocks, and the monitor service layer is mocked
 * entirely — its own correctness (ownership axis, validation, ecompilation)
 * is covered by monitorService.test.ts. These tests exercise only routing,
 * status codes, and error-shape mapping.
 */

const {
  loadPolicyApplicationProvidersMock,
  hasPermMock,
  mfaOkMock,
  listMonitorDefinitionsMock,
  getMonitorDefinitionMock,
  createMonitorDefinitionMock,
  updateMonitorDefinitionMock,
  deleteMonitorDefinitionMock,
  writeRouteAuditMock,
  selectMock,
  isMonitorAttachableToPolicyMock,
  readMonitorCoverageMock,
} = vi.hoisted(() => ({
  readMonitorCoverageMock: vi.fn(),
  loadPolicyApplicationProvidersMock: vi.fn(async (): Promise<string[]> => []),
  hasPermMock: vi.fn<(resource: string, action: string) => boolean>(() => true),
  mfaOkMock: vi.fn(() => true),
  listMonitorDefinitionsMock: vi.fn(),
  getMonitorDefinitionMock: vi.fn(),
  createMonitorDefinitionMock: vi.fn(),
  updateMonitorDefinitionMock: vi.fn(),
  deleteMonitorDefinitionMock: vi.fn(),
  writeRouteAuditMock: vi.fn(),
  selectMock: vi.fn(),
  // Defaults to attachable — tests that need the pre-check to refuse override
  // it with mockResolvedValueOnce(false). Its own ownership-axis correctness
  // is covered by monitorAttachability.test.ts; these route tests only check
  // that the route respects the pre-check's answer.
  isMonitorAttachableToPolicyMock: vi.fn(async () => true),
}));

vi.mock('../services/eventLogPolicyProviders', () => ({ loadPolicyApplicationProviders: loadPolicyApplicationProvidersMock }));

vi.mock('../middleware/auth', () => ({
  authMiddleware: async (_c: unknown, next: () => Promise<void>) => next(),
  requireScope: () => async (_c: unknown, next: () => Promise<void>) => next(),
  requireMfa: () => async (c: { json: (body: unknown, status: number) => Response }, next: () => Promise<void>) => (
    mfaOkMock() ? next() : c.json({ error: 'MFA required', code: 'MFA_REQUIRED' }, 403)
  ),
  requirePermission: (resource: string, action: string) => async (
    c: { json: (body: unknown, status: number) => Response },
    next: () => Promise<void>,
  ) => (hasPermMock(resource, action) ? next() : c.json({ error: 'Permission denied' }, 403)),
}));

// Real error classes (not vi.fn stand-ins): the route's `errorResponse()` does
// `instanceof` checks against these exact exports, so the mock must supply
// classes rather than functions for the instanceof branch to fire correctly.
const { MonitorNotFoundError, MonitorOwnershipError, MonitorValidationError, MonitorHasDependentsError } = vi.hoisted(() => ({
  MonitorNotFoundError: class MonitorNotFoundError extends Error {
    constructor(id: string) {
      super(`Monitor definition ${id} not found`);
      this.name = 'MonitorNotFoundError';
    }
  },
  MonitorOwnershipError: class MonitorOwnershipError extends Error {
    constructor(message: string) {
      super(message);
      this.name = 'MonitorOwnershipError';
    }
  },
  MonitorValidationError: class MonitorValidationError extends Error {
    constructor(message: string) {
      super(message);
      this.name = 'MonitorValidationError';
    }
  },
  MonitorHasDependentsError: class MonitorHasDependentsError extends Error {
    constructor(id: string) {
      super(`Monitor definition ${id} still has rows referencing it that cannot be cascaded`);
      this.name = 'MonitorHasDependentsError';
    }
  },
}));

vi.mock('../services/monitors/monitorService', () => ({
  MonitorNotFoundError,
  MonitorOwnershipError,
  MonitorValidationError,
  MonitorHasDependentsError,
  listMonitorDefinitions: listMonitorDefinitionsMock,
  getMonitorDefinition: getMonitorDefinitionMock,
  createMonitorDefinition: createMonitorDefinitionMock,
  updateMonitorDefinition: updateMonitorDefinitionMock,
  deleteMonitorDefinition: deleteMonitorDefinitionMock,
}));

// Not exercised by any of the covered routes below (POST /:id/test only) but
// imported at module load time — a bare stub keeps the route module
// importable without pulling in the real condition-evaluation machinery.
vi.mock('../services/monitors/monitorCompiler', () => ({
  buildCompiledCondition: vi.fn(),
}));

vi.mock('../services/monitors/monitorBatchResolver', () => ({
  resolveMonitorsForDevices: vi.fn(),
}));

// Proven against a real database in monitorCoverage.integration.test.ts.
vi.mock('../services/monitors/monitorCoverage', () => ({
  readMonitorCoverage: readMonitorCoverageMock,
}));

vi.mock('../services/monitors/ruleConversionService', () => ({
  convertRuleToMonitor: vi.fn(),
}));

vi.mock('../services/alertConditions', () => ({
  evaluateConditions: vi.fn(),
}));

vi.mock('../services/configurationPolicy', () => ({
  addFeatureLink: vi.fn(),
  assignPolicy: vi.fn(),
  createConfigPolicy: vi.fn(),
  getConfigPolicy: vi.fn(),
  removeFeatureLink: vi.fn(),
  updateFeatureLink: vi.fn(),
  validateAssignmentTarget: vi.fn(async () => ({ valid: true })),
  authorizeAssignmentTarget: vi.fn(async () => ({ valid: true })),
}));

// Real pre-check function replaced with a controllable mock — see
// isMonitorAttachableToPolicyMock above. Its own ownership-axis logic is unit
// tested directly in monitorAttachability.test.ts.
vi.mock('../services/monitors/monitorAttachability', () => ({
  isMonitorAttachableToPolicy: isMonitorAttachableToPolicyMock,
}));

vi.mock('../services/auditEvents', () => ({
  writeRouteAudit: writeRouteAuditMock,
}));

/**
 * Minimal chainable stand-in for `db.select(...)` (pattern lifted from
 * aiAgents.test.ts's `selectChain`) — every chain method returns the same
 * object; `then` resolves it to `rows`. Only the GET / attachment-count
 * query (`.from().where().groupBy()`) is exercised by the covered routes.
 */
function selectChain<T>(rows: T) {
  const chain = {
    from: () => chain,
    innerJoin: () => chain,
    leftJoin: () => chain,
    where: () => chain,
    groupBy: () => chain,
    orderBy: () => chain,
    limit: () => chain,
    offset: () => chain,
    then: (resolve: (v: T) => unknown, reject?: (e: unknown) => unknown) =>
      Promise.resolve(rows).then(resolve, reject),
  };
  return chain;
}

const { keepReadableMock } = vi.hoisted(() => ({ keepReadableMock: vi.fn() }));
vi.mock('../services/configPolicyReadable', () => ({ keepReadablePolicies: keepReadableMock }));

vi.mock('../db', () => ({
  db: { select: selectMock, transaction: async (fn: () => Promise<unknown>) => fn() },
  hasDbAccessContext: () => true,
  withDbTransaction: async (fn: () => Promise<unknown>) => fn(),
}));

import { monitorDefinitionRoutes } from './monitorDefinitions';
import {
  addFeatureLink as addFeatureLinkMock,
  assignPolicy as assignPolicyMock,
  createConfigPolicy as createConfigPolicyMock,
  getConfigPolicy as getConfigPolicyMock,
  removeFeatureLink as removeFeatureLinkMock,
  updateFeatureLink as updateFeatureLinkMock,
} from '../services/configurationPolicy';
import { PARTNER_WIDE_WRITE_DENIED_MESSAGE } from '../services/partnerWideAccess';
import { SITE_CEILING_WRITE_DENIED_MESSAGE } from '../services/siteCeilingAccess';
import { ConfigPolicyCodeAuthoringError } from '../services/configPolicyCodeAuthoring';
import { resolveMonitorsForDevices as resolveMonitorsForDevicesMock } from '../services/monitors/monitorBatchResolver';
import { convertRuleToMonitor as convertRuleToMonitorMock } from '../services/monitors/ruleConversionService';
import { evaluateConditions as evaluateConditionsMock } from '../services/alertConditions';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

const ORG_ID = '33333333-3333-4333-8333-333333333333';
const USER_ID = '77777777-7777-4777-8777-777777777777';
const MONITOR_ID = '11111111-1111-4111-8111-111111111111';
const POLICY_ID = '22222222-2222-4222-8222-222222222222';
const RULE_ID = '66666666-6666-4666-8666-666666666666';
const PARTNER_ID = '44444444-4444-4444-8444-444444444444';
const OTHER_ORG_ID = '55555555-5555-4555-8555-555555555555';

function monitorRow(overrides: Record<string, unknown> = {}) {
  return {
    id: MONITOR_ID,
    orgId: ORG_ID,
    partnerId: null,
    name: 'High CPU',
    description: null,
    kind: 'cpu',
    enabled: true,
    condition: { operator: 'gt', value: 90 },
    severity: 'high',
    cooldownMinutes: 5,
    autoResolve: false,
    autoResolveConditions: null,
    responses: [],
    deliveryMode: 'inherit',
    deliveryChannelIds: [],
    escalationPolicyId: null,
    recurrenceThreshold: null,
    recurrenceWindowHours: null,
    recurrenceActions: [],
    pauseResponsesOnEscalation: true,
    aiAgentId: null,
    createdBy: USER_ID,
    compiledAlertTemplateId: 'tmpl-1',
    compiledAlertRuleId: 'rule-1',
    compiledAutomationId: 'auto-1',
    ...overrides,
  };
}

function validCreateBody(overrides: Record<string, unknown> = {}) {
  return {
    name: 'High CPU',
    kind: 'cpu',
    condition: { operator: 'gt', value: 90 },
    severity: 'high',
    ...overrides,
  };
}

function buildApp(authOverrides: Record<string, unknown> = {}): Hono {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('auth', {
      scope: 'organization',
      orgId: ORG_ID,
      partnerId: null,
      user: { id: USER_ID, email: 'tech@example.com', name: 'Tech' },
      canAccessOrg: () => true,
      orgCondition: () => undefined,
      ...authOverrides,
    } as never);
    await next();
  });
  app.route('/monitor-definitions', monitorDefinitionRoutes);
  return app;
}

function jsonRequest(app: Hono, method: string, path: string, body?: unknown) {
  return app.request(`/monitor-definitions${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  loadPolicyApplicationProvidersMock.mockResolvedValue([]);
  hasPermMock.mockReturnValue(true);
  mfaOkMock.mockReturnValue(true);
  selectMock.mockReturnValue(selectChain([]));
});

describe('GET /monitor-definitions', () => {
  it('returns { data } with attachmentCount per row, defaulting to 0 when uncounted', async () => {
    listMonitorDefinitionsMock.mockResolvedValue([
      monitorRow({ id: MONITOR_ID, name: 'High CPU' }),
      monitorRow({ id: 'other-id', name: 'Low Disk' }),
    ]);
    selectMock.mockReturnValueOnce(selectChain([{ monitorId: MONITOR_ID, count: 3 }]));

    const res = await jsonRequest(buildApp(), 'GET', '');

    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: Array<Record<string, unknown>> };
    expect(body.data).toHaveLength(2);
    expect(body.data.find((r) => r.id === MONITOR_ID)).toMatchObject({ attachmentCount: 3 });
    expect(body.data.find((r) => r.id === 'other-id')).toMatchObject({ attachmentCount: 0 });
    // The REST list is unpaged: no page argument reaches the service (#6735).
    expect(listMonitorDefinitionsMock).toHaveBeenCalledTimes(1);
    expect(listMonitorDefinitionsMock.mock.calls[0]).toHaveLength(2);
  });

  it('skips the count query and returns an empty list when there are no monitors', async () => {
    listMonitorDefinitionsMock.mockResolvedValue([]);

    const res = await jsonRequest(buildApp(), 'GET', '');

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: [] });
    expect(selectMock).not.toHaveBeenCalled();
  });

  it('passes the organization to the list', async () => {
    listMonitorDefinitionsMock.mockResolvedValue([]);
    const res = await jsonRequest(buildApp({ scope: 'partner', orgId: null }), 'GET', `?orgId=${ORG_ID}`);
    expect(res.status).toBe(200);
    expect(listMonitorDefinitionsMock.mock.calls[0]![1]).toMatchObject({ orgId: ORG_ID });
  });

  it('refuses an organization the caller may not use, without a read', async () => {
    const app = buildApp({ canAccessOrg: (id: string) => id === ORG_ID });
    const res = await jsonRequest(app, 'GET', `?orgId=${OTHER_ORG_ID}`);
    expect(res.status).toBe(403);
    expect(listMonitorDefinitionsMock).not.toHaveBeenCalled();
  });

  it('answers 400 for an organization that is not a uuid', async () => {
    expect((await jsonRequest(buildApp(), 'GET', '?orgId=acme')).status).toBe(400);
    expect(listMonitorDefinitionsMock).not.toHaveBeenCalled();
  });
});

describe('ids in the path that are not uuids', () => {
  it.each([
    ['GET', '/nope', undefined],
    ['PATCH', '/nope', { name: 'x' }],
    ['DELETE', '/nope', undefined],
    ['POST', '/nope/attachments', { configPolicyId: POLICY_ID }],
    ['DELETE', `/nope/attachments/${POLICY_ID}`, undefined],
    ['DELETE', `/${MONITOR_ID}/attachments/nope`, undefined],
    ['GET', '/nope/devices', undefined],
    ['GET', '/nope/episodes', undefined],
    ['GET', `/${MONITOR_ID}/episodes?deviceId=nope`, undefined],
    ['POST', `/nope/devices/${POLICY_ID}/reset`, undefined],
    ['POST', `/${MONITOR_ID}/devices/nope/reset`, undefined],
    ['POST', '/nope/test', { deviceId: POLICY_ID }],
    ['POST', '/convert-from-rule/nope', undefined],
  ])('%s %s answers 400 and reads nothing', async (method, path, body) => {
    const res = await jsonRequest(buildApp(), method, path, body);
    expect(res.status).toBe(400);
    expect(getMonitorDefinitionMock).not.toHaveBeenCalled();
    expect(updateMonitorDefinitionMock).not.toHaveBeenCalled();
    expect(deleteMonitorDefinitionMock).not.toHaveBeenCalled();
    expect(convertRuleToMonitorMock).not.toHaveBeenCalled();
    expect(selectMock).not.toHaveBeenCalled();
  });
});

describe('GET /monitor-definitions/kinds', () => {
  it('returns twenty-three monitor kinds with kind/overridableKeys/defaultSeverity/agentDelivered', async () => {
    const res = await jsonRequest(buildApp(), 'GET', '/kinds');

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      data: Array<{ kind: string; overridableKeys: string[]; defaultSeverity: string; agentDelivered: boolean }>;
    };
    expect(body.data).toHaveLength(23);
    expect(body.data).toHaveLength(MONITOR_KINDS.length);
    expect(new Set(body.data.map((d) => d.kind))).toEqual(new Set(MONITOR_KINDS));
    for (const entry of body.data) {
      expect(Array.isArray(entry.overridableKeys)).toBe(true);
      expect(typeof entry.defaultSeverity).toBe('string');
      expect(typeof entry.agentDelivered).toBe('boolean');
    }
    expect(body.data.find(entry => entry.kind === 'hardware_health')).toMatchObject({
      overridableKeys: ['minHealth', 'includePredictiveFailure', 'consecutiveSnapshots'],
      defaultSeverity: 'high', agentDelivered: false,
    });
  });
});

describe('GET /monitor-definitions/coverage', () => {
  const SITE_ID = '99999999-9999-4999-8999-999999999999';

  it('answers for each organization, with nothing more than the service says', async () => {
    const rows = [{ orgId: ORG_ID, watched: 'yes' }, { orgId: OTHER_ORG_ID, watched: 'unknown' }];
    readMonitorCoverageMock.mockResolvedValue(rows);
    const res = await jsonRequest(buildApp({ scope: 'partner', orgId: null }), 'GET', '/coverage');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: rows });
    // Not read as the id of a monitor.
    expect(getMonitorDefinitionMock).not.toHaveBeenCalled();
    expect(readMonitorCoverageMock).toHaveBeenCalledWith(
      expect.objectContaining({ scope: 'partner' }),
      { orgId: undefined, siteId: undefined, recommendedOnly: false },
    );
  });

  it('passes the organization, the site and the choice of monitors on', async () => {
    readMonitorCoverageMock.mockResolvedValue([]);
    const res = await jsonRequest(buildApp(), 'GET', `/coverage?orgId=${ORG_ID}&siteId=${SITE_ID}&monitors=recommended`);
    expect(res.status).toBe(200);
    expect(readMonitorCoverageMock.mock.calls[0]![1]).toEqual({ orgId: ORG_ID, siteId: SITE_ID, recommendedOnly: true });
  });

  it('refuses an organization the caller may not use, without a read', async () => {
    const app = buildApp({ canAccessOrg: (id: string) => id === ORG_ID });
    expect((await jsonRequest(app, 'GET', `/coverage?orgId=${OTHER_ORG_ID}`)).status).toBe(403);
    expect(readMonitorCoverageMock).not.toHaveBeenCalled();
  });

  it('needs the permission to read alerts', async () => {
    hasPermMock.mockImplementation((resource, action) => !(resource === 'alerts' && action === 'read'));
    expect((await jsonRequest(buildApp(), 'GET', '/coverage')).status).toBe(403);
    expect(readMonitorCoverageMock).not.toHaveBeenCalled();
  });

  it.each(['?orgId=acme', '?siteId=main', '?monitors=some'])('answers 400 for %s', async (query) => {
    expect((await jsonRequest(buildApp(), 'GET', `/coverage${query}`)).status).toBe(400);
    expect(readMonitorCoverageMock).not.toHaveBeenCalled();
  });
});

describe('#10935: autoResolveConditions without logic never reaches the service', () => {
  const noLogic = { conditions: [{ type: 'event_log', category: 'application', level: 'info', countThreshold: 1, windowMinutes: 60 }] };
  const eventLog = { kind: 'event_log', condition: { category: 'application', level: 'warning', countThreshold: 1, windowMinutes: 60 } };

  it('POST returns 400 at autoResolveConditions, not 201', async () => {
    const res = await jsonRequest(buildApp(), 'POST', '', validCreateBody({ ...eventLog, autoResolveConditions: noLogic }));

    expect(res.status).toBe(400);
    expect(JSON.stringify(await res.json())).toContain('autoResolveConditions');
    expect(createMonitorDefinitionMock).not.toHaveBeenCalled();
  });

  it('PATCH returns 400 at autoResolveConditions, with or without the kind', async () => {
    for (const body of [{ autoResolveConditions: noLogic }, { kind: 'event_log', autoResolveConditions: noLogic }]) {
      const res = await jsonRequest(buildApp(), 'PATCH', `/${MONITOR_ID}`, body);

      expect(res.status).toBe(400);
      expect(JSON.stringify(await res.json())).toContain('autoResolveConditions');
    }
    expect(updateMonitorDefinitionMock).not.toHaveBeenCalled();
  });

  it('POST accepts the event_log shape', async () => {
    createMonitorDefinitionMock.mockResolvedValue(monitorRow());
    const res = await jsonRequest(buildApp(), 'POST', '', validCreateBody({
      ...eventLog,
      autoResolveConditions: { category: 'application', level: 'info', messagePattern: 'Power Restored' },
    }));

    expect(res.status).toBe(201);
    expect(createMonitorDefinitionMock).toHaveBeenCalledTimes(1);
  });

  it('returns the warning for a recovery event that is not collected', async () => {
    createMonitorDefinitionMock.mockResolvedValue(monitorRow({
      ...eventLog,
      autoResolveConditions: { category: 'application', level: 'info', sourcePattern: 'Nothing-Collects-This', countThreshold: 1, windowMinutes: 60 },
    }));
    const res = await jsonRequest(buildApp(), 'POST', '', validCreateBody({
      ...eventLog,
      autoResolveConditions: { category: 'application', level: 'info', sourcePattern: 'Nothing-Collects-This' },
    }));

    expect(res.status).toBe(201);
    const body = (await res.json()) as { warnings?: string[] };
    expect(body.warnings).toEqual(expect.arrayContaining([expect.stringContaining('Recovery condition')]));
  });
});

describe('POST /monitor-definitions', () => {
  it('creates and returns 201 { data }', async () => {
    const created = monitorRow();
    createMonitorDefinitionMock.mockResolvedValue(created);

    const res = await jsonRequest(buildApp(), 'POST', '', validCreateBody());

    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ data: created });
    expect(createMonitorDefinitionMock).toHaveBeenCalledTimes(1);
  });

  it('falls back to the ambient ?orgId= query when the body carries none (partner tokens have auth.orgId null, cf. #808)', async () => {
    const created = monitorRow();
    createMonitorDefinitionMock.mockResolvedValue(created);
    const orgId = '44444444-4444-4444-8444-444444444444';

    const res = await jsonRequest(buildApp(), 'POST', `?orgId=${orgId}`, validCreateBody());

    expect(res.status).toBe(201);
    expect(createMonitorDefinitionMock).toHaveBeenCalledWith(
      expect.objectContaining({ orgId }),
      expect.anything(),
    );
  });

  it('prefers an explicit body orgId over the ambient query', async () => {
    const created = monitorRow();
    createMonitorDefinitionMock.mockResolvedValue(created);
    const bodyOrg = '55555555-5555-4555-8555-555555555555';

    const res = await jsonRequest(buildApp(), 'POST', '?orgId=44444444-4444-4444-8444-444444444444', {
      ...validCreateBody(),
      orgId: bodyOrg,
    });

    expect(res.status).toBe(201);
    expect(createMonitorDefinitionMock).toHaveBeenCalledWith(
      expect.objectContaining({ orgId: bodyOrg }),
      expect.anything(),
    );
  });

  it('maps a MonitorOwnershipError to 403 with the error message', async () => {
    createMonitorDefinitionMock.mockRejectedValue(
      new MonitorOwnershipError('Partner-wide monitors require partner scope'),
    );

    const res = await jsonRequest(buildApp(), 'POST', '', validCreateBody());

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Partner-wide monitors require partner scope' });

    createMonitorDefinitionMock.mockRejectedValue(Object.assign(new MonitorOwnershipError('Not yours to choose'), { code: 'SOME_CODE' }));
    expect(await (await jsonRequest(buildApp(), 'POST', '', validCreateBody())).json())
      .toEqual({ error: 'Not yours to choose', code: 'SOME_CODE' });
  });

  it('maps a MonitorValidationError to 400 { error: INVALID_MONITOR, details }', async () => {
    createMonitorDefinitionMock.mockRejectedValue(
      new MonitorValidationError('condition does not match kind cpu'),
    );

    const res = await jsonRequest(buildApp(), 'POST', '', validCreateBody());

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: 'INVALID_MONITOR',
      details: 'condition does not match kind cpu',
    });
  });
});

describe('a monitor whose responses run code the caller may not author', () => {
  beforeEach(() => vi.clearAllMocks());

  it('create answers the automation rule: 403 with the code', async () => {
    createMonitorDefinitionMock.mockRejectedValue(new ConfigPolicyCodeAuthoringError('SCRIPTS_EXECUTE_REQUIRED', 'needs scripts:execute'));
    const res = await jsonRequest(buildApp(), 'POST', '', validCreateBody());
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'needs scripts:execute', code: 'SCRIPTS_EXECUTE_REQUIRED' });
  });

  it('a script the caller cannot use answers 400 with the code', async () => {
    createMonitorDefinitionMock.mockRejectedValue(new ConfigPolicyCodeAuthoringError('SCRIPT_NOT_ACCESSIBLE'));
    const res = await jsonRequest(buildApp(), 'POST', '', validCreateBody());
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'SCRIPT_NOT_ACCESSIBLE' });
  });
});

describe('event_log collection warnings at save (#8174)', () => {
  const infoCondition = (sourcePattern: string) => ({
    category: 'application',
    level: 'info',
    sourcePattern,
    countThreshold: 1,
    windowMinutes: 60,
  });

  it.each(['POST', 'PATCH'])('%s uses scoped policy providers for advisory warnings', async (method) => {
    const row = { ...monitorRow(), kind: 'event_log', condition: infoCondition('Dell UPS Local Node Manager') };
    createMonitorDefinitionMock.mockResolvedValue(row);
    updateMonitorDefinitionMock.mockResolvedValue(row);
    const request = () => jsonRequest(buildApp(), method, method === 'POST' ? '' : `/${MONITOR_ID}`, method === 'POST' ? validCreateBody() : { name: 'Renamed' });
    expect((await (await request()).json()).warnings).toHaveLength(1);
    loadPolicyApplicationProvidersMock.mockResolvedValue(['Dell UPS Local Node Manager']);
    expect((await (await request()).json()).warnings).toBeUndefined();
    expect(loadPolicyApplicationProvidersMock).toHaveBeenLastCalledWith({ orgId: ORG_ID, partnerId: null });
  });

  it('does not query providers for other monitor kinds or composites without event logs', async () => {
    for (const row of [monitorRow(), monitorRow({ kind: 'composite', condition: { children: [{ kind: 'cpu', condition: {} }] } })]) {
      createMonitorDefinitionMock.mockResolvedValue(row);
      await jsonRequest(buildApp(), 'POST', '', validCreateBody());
    }
    expect(loadPolicyApplicationProvidersMock).not.toHaveBeenCalled();
  });

  it('queries providers for an event-log composite child', async () => {
    loadPolicyApplicationProvidersMock.mockResolvedValue(['Dell UPS Local Node Manager']);
    createMonitorDefinitionMock.mockResolvedValue(monitorRow({ kind: 'composite', condition: { children: [
      { kind: 'event_log', condition: infoCondition('Dell UPS') },
    ] } }));
    const response = await jsonRequest(buildApp(), 'POST', '', validCreateBody());
    expect((await response.json()).warnings).toBeUndefined();
    expect(loadPolicyApplicationProvidersMock).toHaveBeenCalledTimes(1);
  });

  it('POST returns warnings for an info-level Application source outside the agent allowlist', async () => {
    const created = { ...monitorRow(), kind: 'event_log', condition: infoCondition('Application Error') };
    createMonitorDefinitionMock.mockResolvedValue(created);

    const res = await jsonRequest(buildApp(), 'POST', '', validCreateBody());

    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.data).toEqual(created);
    expect(body.warnings).toHaveLength(1);
    expect(body.warnings[0]).toContain('Application Error');
    expect(body.warnings[0]).toContain('MsiInstaller');
  });

  it('POST omits warnings for an allowlisted provider', async () => {
    const created = { ...monitorRow(), kind: 'event_log', condition: infoCondition('MsiInstaller') };
    createMonitorDefinitionMock.mockResolvedValue(created);

    const res = await jsonRequest(buildApp(), 'POST', '', validCreateBody());

    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ data: created });
  });

  it('PATCH returns warnings computed from the saved row (a partial patch carries no kind)', async () => {
    const updated = { ...monitorRow(), kind: 'event_log', condition: infoCondition('VSS') };
    updateMonitorDefinitionMock.mockResolvedValue(updated);

    const res = await jsonRequest(buildApp(), 'PATCH', `/${MONITOR_ID}`, { name: 'Renamed' });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.warnings).toHaveLength(1);
    expect(body.warnings[0]).toContain('VSS');
  });
});

describe('PATCH /monitor-definitions/:id', () => {
  it('passes only the sent keys to the service, so a description-only PATCH resets nothing', async () => {
    updateMonitorDefinitionMock.mockResolvedValue({ id: MONITOR_ID, orgId: 'org-1', name: 'Monitor', kind: 'offline' });

    const res = await jsonRequest(buildApp(), 'PATCH', `/${MONITOR_ID}`, { description: 'x' });

    expect(res.status).toBe(200);
    expect(updateMonitorDefinitionMock).toHaveBeenCalledTimes(1);
    expect(updateMonitorDefinitionMock.mock.calls[0]?.[1]).toStrictEqual({ description: 'x' });
  });

  it('maps a MonitorValidationError to 400 { error: INVALID_MONITOR, details }', async () => {
    updateMonitorDefinitionMock.mockRejectedValue(
      new MonitorValidationError('deliveryChannelIds required when deliveryMode is channels'),
    );

    const res = await jsonRequest(buildApp(), 'PATCH', `/${MONITOR_ID}`, { name: 'Renamed' });

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: 'INVALID_MONITOR',
      details: 'deliveryChannelIds required when deliveryMode is channels',
    });
  });
});

describe('GET /monitor-definitions/:id', () => {
  it('names only the attaching policies the caller may read (W03a)', async () => {
    getMonitorDefinitionMock.mockResolvedValue(monitorRow());
    selectMock.mockReturnValueOnce(selectChain([
      { id: 'att-1', configPolicyId: 'p-mine', policyOrgId: null, policyName: 'Mine', enabled: true, overrides: {} },
      { id: 'att-2', configPolicyId: 'p-hidden', policyOrgId: null, policyName: 'Hidden', enabled: true, overrides: {} },
    ]));
    keepReadableMock.mockImplementation(async (_auth: unknown, rows: Array<{ configPolicyId: string }>, pick: (r: unknown) => unknown) => {
      expect(pick(rows[0])).toEqual({ id: 'p-mine', orgId: null });
      return rows.filter((r) => r.configPolicyId === 'p-mine');
    });

    const res = await jsonRequest(buildApp(), 'GET', `/${MONITOR_ID}`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.attachments).toEqual([
      { id: 'att-1', configPolicyId: 'p-mine', policyName: 'Mine', enabled: true, overrides: {} },
    ]);
  });

  it('returns 404 { error: Monitor not found } when the service returns null', async () => {
    getMonitorDefinitionMock.mockResolvedValue(null);

    const res = await jsonRequest(buildApp(), 'GET', `/${MONITOR_ID}`);

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Monitor not found' });
  });
});

describe('DELETE /monitor-definitions/:id', () => {
  it('deletes and returns 204 with an empty body', async () => {
    getMonitorDefinitionMock.mockResolvedValue(monitorRow());
    deleteMonitorDefinitionMock.mockResolvedValue(undefined);

    const res = await jsonRequest(buildApp(), 'DELETE', `/${MONITOR_ID}`);

    expect(res.status).toBe(204);
    expect(await res.text()).toBe('');
    expect(deleteMonitorDefinitionMock).toHaveBeenCalledWith(MONITOR_ID, expect.anything());
  });

  // Regression for #6509: a monitor that has ever produced an alert used to
  // 500 with the raw postgres FK constraint text. The service now maps that
  // to MonitorHasDependentsError; the route must turn it into a clean 409,
  // never leak the underlying error to the client.
  it('maps MonitorHasDependentsError to a clean 409 instead of a raw postgres error', async () => {
    getMonitorDefinitionMock.mockResolvedValue(monitorRow());
    deleteMonitorDefinitionMock.mockRejectedValue(new MonitorHasDependentsError(MONITOR_ID));

    const res = await jsonRequest(buildApp(), 'DELETE', `/${MONITOR_ID}`);

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: 'MONITOR_HAS_DEPENDENTS',
      details: expect.any(String),
    });
  });
});

describe('POST /monitor-definitions/:id/attachments', () => {
  it('returns 404 when the monitor is invisible to the caller', async () => {
    getMonitorDefinitionMock.mockResolvedValue(null);

    const res = await jsonRequest(buildApp(), 'POST', `/${MONITOR_ID}/attachments`, {
      configPolicyId: POLICY_ID,
    });

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Monitor not found' });
  });

  it('refuses to attach to a PARTNER-WIDE policy when the caller cannot manage partner-wide policies (#5289 review fix)', async () => {
    getMonitorDefinitionMock.mockResolvedValue(monitorRow());
    vi.mocked(getConfigPolicyMock).mockResolvedValue({ id: POLICY_ID, orgId: null, partnerId: PARTNER_ID } as never);

    const res = await jsonRequest(
      buildApp({ scope: 'partner', orgId: null, partnerId: PARTNER_ID, partnerOrgAccess: 'none' }),
      'POST',
      `/${MONITOR_ID}/attachments`,
      { configPolicyId: POLICY_ID },
    );

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: PARTNER_WIDE_WRITE_DENIED_MESSAGE });
    expect(addFeatureLinkMock).not.toHaveBeenCalled();
    expect(updateFeatureLinkMock).not.toHaveBeenCalled();
  });

  it('allows attaching to a PARTNER-WIDE policy when the caller CAN manage partner-wide policies (#5289 review fix)', async () => {
    getMonitorDefinitionMock.mockResolvedValue(monitorRow());
    vi.mocked(getConfigPolicyMock).mockResolvedValue({ id: POLICY_ID, orgId: null, partnerId: PARTNER_ID } as never);

    const res = await jsonRequest(
      buildApp({ scope: 'partner', orgId: null, partnerId: PARTNER_ID, partnerOrgAccess: 'all' }),
      'POST',
      `/${MONITOR_ID}/attachments`,
      { configPolicyId: POLICY_ID },
    );

    expect(res.status).toBe(201);
    expect(addFeatureLinkMock).toHaveBeenCalledTimes(1);
  });

  it('refuses createPolicyFor with a partner-owned monitor when the caller cannot manage partner-wide policies (#5289 review fix)', async () => {
    // Partner-owned monitor: orgId null, partnerId set. Default buildApp auth
    // is org-scoped, which can never manage partner-wide policies.
    getMonitorDefinitionMock.mockResolvedValue(monitorRow({ orgId: null, partnerId: PARTNER_ID }));

    const res = await jsonRequest(buildApp(), 'POST', `/${MONITOR_ID}/attachments`, {
      createPolicyFor: { level: 'organization', targetId: OTHER_ORG_ID },
    });

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: PARTNER_WIDE_WRITE_DENIED_MESSAGE });
    expect(createConfigPolicyMock).not.toHaveBeenCalled();
    expect(assignPolicyMock).not.toHaveBeenCalled();
  });

  it('refuses a policy for all organizations to a person who may not manage partner-wide policies', async () => {
    getMonitorDefinitionMock.mockResolvedValue(monitorRow({ orgId: null, partnerId: PARTNER_ID }));
    const app = buildApp({ scope: 'partner', orgId: null, partnerId: PARTNER_ID, partnerOrgAccess: 'selected' });
    const res = await jsonRequest(app, 'POST', `/${MONITOR_ID}/attachments`, { createPolicyFor: { level: 'partner' } });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: PARTNER_WIDE_WRITE_DENIED_MESSAGE });
    expect(createConfigPolicyMock).not.toHaveBeenCalled();
  });

  it('refuses a policy for all organizations with a monitor of one organization', async () => {
    getMonitorDefinitionMock.mockResolvedValue(monitorRow());
    const app = buildApp({ scope: 'partner', orgId: null, partnerId: PARTNER_ID, partnerOrgAccess: 'all' });
    const res = await jsonRequest(app, 'POST', `/${MONITOR_ID}/attachments`, { createPolicyFor: { level: 'partner' } });
    expect(res.status).toBe(400);
    expect(createConfigPolicyMock).not.toHaveBeenCalled();
  });

  it('still needs a target for every other level', async () => {
    const res = await jsonRequest(buildApp(), 'POST', `/${MONITOR_ID}/attachments`, { createPolicyFor: { level: 'organization' } });
    expect(res.status).toBe(400);
    expect(createConfigPolicyMock).not.toHaveBeenCalled();
  });

  describe('createPolicyFor writes the entries of the policy routes (#15859)', () => {
    const SITE_ID = '99999999-9999-4999-8999-999999999999';
    const entries = () => writeRouteAuditMock.mock.calls.map(([, entry]) => entry);

    it('a partner-wide monitor: policy created by the partner, assigned in the target organization', async () => {
      getMonitorDefinitionMock.mockResolvedValue(monitorRow({ orgId: null, partnerId: PARTNER_ID }));
      vi.mocked(createConfigPolicyMock).mockResolvedValue({ id: POLICY_ID, orgId: null, partnerId: PARTNER_ID, name: 'New policy', parentPolicyId: null } as never);
      const partner = buildApp({ scope: 'partner', orgId: null, partnerId: PARTNER_ID, partnerOrgAccess: 'all' });
      const attach = (level: string, targetId: string) =>
        jsonRequest(partner, 'POST', `/${MONITOR_ID}/attachments`, { createPolicyFor: { level, targetId, name: 'New policy' } });

      expect((await attach('organization', OTHER_ORG_ID)).status).toBe(201);
      const policy = { resourceType: 'configuration_policy', resourceId: POLICY_ID, resourceName: 'New policy' };
      expect(entries()).toEqual([
        { ...policy, orgId: null, action: 'config_policy.create', details: { ownerScope: 'partner', partnerId: PARTNER_ID, parentPolicyId: null, monitorId: MONITOR_ID } },
        { ...policy, orgId: OTHER_ORG_ID, action: 'config_policy.assign', details: { level: 'organization', targetId: OTHER_ORG_ID, priority: 0 } },
        expect.objectContaining({ action: 'monitor.attach' }),
      ]);

      // A site or a group is looked up; a group of the partner has no organization.
      for (const [level, found, orgId] of [['site', [{ orgId: OTHER_ORG_ID }], OTHER_ORG_ID], ['device_group', [{ orgId: null }], null]] as const) {
        writeRouteAuditMock.mockClear();
        selectMock.mockReturnValueOnce(selectChain(found));
        expect((await attach(level, SITE_ID)).status).toBe(201);
        expect(entries()[1]).toMatchObject({ action: 'config_policy.assign', orgId, details: { level, targetId: SITE_ID } });
      }
    });

    it('a monitor of an organization: both entries name it', async () => {
      getMonitorDefinitionMock.mockResolvedValue(monitorRow());
      vi.mocked(createConfigPolicyMock).mockResolvedValue({ id: POLICY_ID, orgId: ORG_ID, partnerId: null, name: 'Monitor: High CPU', parentPolicyId: null } as never);
      const res = await jsonRequest(buildApp(), 'POST', `/${MONITOR_ID}/attachments`, { createPolicyFor: { level: 'site', targetId: SITE_ID } });
      expect(res.status).toBe(201);
      expect(entries().map(({ action, orgId }) => [action, orgId])).toEqual([
        ['config_policy.create', ORG_ID], ['config_policy.assign', ORG_ID], ['monitor.attach', ORG_ID],
      ]);
    });

    it('all organizations: assigned to the partner that owns the monitor, never to one that the request names', async () => {
      getMonitorDefinitionMock.mockResolvedValue(monitorRow({ orgId: null, partnerId: PARTNER_ID }));
      vi.mocked(createConfigPolicyMock).mockResolvedValue({ id: POLICY_ID, orgId: null, partnerId: PARTNER_ID, name: 'New policy', parentPolicyId: null } as never);
      const partner = buildApp({ scope: 'partner', orgId: null, partnerId: PARTNER_ID, partnerOrgAccess: 'all' });
      for (const extra of [{}, { targetId: OTHER_ORG_ID }]) {
        writeRouteAuditMock.mockClear();
        vi.mocked(assignPolicyMock).mockClear();
        const res = await jsonRequest(partner, 'POST', `/${MONITOR_ID}/attachments`, { createPolicyFor: { level: 'partner', ...extra } });
        expect(res.status).toBe(201);
        expect(assignPolicyMock).toHaveBeenCalledWith(POLICY_ID, 'partner', PARTNER_ID, 0, USER_ID);
        expect(entries()[1]).toMatchObject({
          action: 'config_policy.assign', orgId: null, details: { level: 'partner', targetId: PARTNER_ID, priority: 0 },
        });
      }
    });

    it('an existing policy gets neither', async () => {
      getMonitorDefinitionMock.mockResolvedValue(monitorRow());
      vi.mocked(getConfigPolicyMock).mockResolvedValue({ id: POLICY_ID, orgId: ORG_ID, partnerId: null } as never);
      expect((await jsonRequest(buildApp(), 'POST', `/${MONITOR_ID}/attachments`, { configPolicyId: POLICY_ID })).status).toBe(201);
      expect(entries().map(({ action }) => action)).toEqual(['monitor.attach']);
    });
  });

  it('returns 400 MONITOR_NOT_ATTACHABLE when the pre-check refuses, and never writes the feature link (#5289 review fix)', async () => {
    getMonitorDefinitionMock.mockResolvedValue(monitorRow());
    vi.mocked(getConfigPolicyMock).mockResolvedValue({ id: POLICY_ID, orgId: ORG_ID, partnerId: null } as never);
    isMonitorAttachableToPolicyMock.mockResolvedValueOnce(false);

    const res = await jsonRequest(buildApp(), 'POST', `/${MONITOR_ID}/attachments`, {
      configPolicyId: POLICY_ID,
    });

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'MONITOR_NOT_ATTACHABLE' });
    expect(addFeatureLinkMock).not.toHaveBeenCalled();
    expect(updateFeatureLinkMock).not.toHaveBeenCalled();
  });
  // A monitors link's `inheritance` lives in the link's inline settings, which
  // this route rewrites on every attach. Writing `{ items }` alone silently
  // turned a `replace` policy back into `cumulative`, re-admitting every
  // inherited monitor the policy was set up to shadow.
  it('keeps a replace link replace when attaching another monitor', async () => {
    const OTHER_MONITOR_ID = '88888888-8888-4888-8888-888888888888';
    getMonitorDefinitionMock.mockResolvedValue(monitorRow());
    vi.mocked(getConfigPolicyMock).mockResolvedValue({ id: POLICY_ID, orgId: ORG_ID, partnerId: null } as never);
    selectMock
      .mockReturnValueOnce(selectChain([{ id: 'fl-1', inlineSettings: { items: [], inheritance: 'replace' } }]))
      .mockReturnValueOnce(selectChain([{ monitorId: OTHER_MONITOR_ID, enabled: true, overrides: null, sortOrder: 0 }]));

    const res = await jsonRequest(buildApp(), 'POST', `/${MONITOR_ID}/attachments`, {
      configPolicyId: POLICY_ID,
    });

    expect(res.status).toBe(201);
    expect(updateFeatureLinkMock).toHaveBeenCalledTimes(1);
    const [, updates] = vi.mocked(updateFeatureLinkMock).mock.calls[0]!;
    expect(updates).toEqual({
      inlineSettings: {
        inheritance: 'replace',
        items: [
          { monitorId: OTHER_MONITOR_ID, enabled: true, overrides: null, sortOrder: 0 },
          { monitorId: MONITOR_ID, enabled: true, overrides: null, sortOrder: 1 },
        ],
      },
    });
  });
});

describe('DELETE /monitor-definitions/:id/attachments/:attachmentId', () => {
  const ATTACHMENT_ID = '66666666-6666-4666-8666-666666666666';

  function mockAttachmentRow(overrides: Record<string, unknown> = {}) {
    selectMock.mockReturnValueOnce(
      selectChain([{ id: ATTACHMENT_ID, featureLinkId: 'fl-1', configPolicyId: POLICY_ID, ...overrides }]),
    );
  }

  it('refuses to detach from a PARTNER-WIDE policy when the caller cannot manage partner-wide policies (#5289 review fix)', async () => {
    getMonitorDefinitionMock.mockResolvedValue(monitorRow());
    mockAttachmentRow();
    vi.mocked(getConfigPolicyMock).mockResolvedValue({ id: POLICY_ID, orgId: null, partnerId: PARTNER_ID } as never);

    const res = await jsonRequest(
      buildApp({ scope: 'partner', orgId: null, partnerId: PARTNER_ID, partnerOrgAccess: 'none' }),
      'DELETE',
      `/${MONITOR_ID}/attachments/${ATTACHMENT_ID}`,
    );

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: PARTNER_WIDE_WRITE_DENIED_MESSAGE });
    expect(removeFeatureLinkMock).not.toHaveBeenCalled();
    expect(updateFeatureLinkMock).not.toHaveBeenCalled();
  });

  it('allows detaching from a PARTNER-WIDE policy when the caller CAN manage partner-wide policies (#5289 review fix)', async () => {
    getMonitorDefinitionMock.mockResolvedValue(monitorRow());
    mockAttachmentRow();
    vi.mocked(getConfigPolicyMock).mockResolvedValue({ id: POLICY_ID, orgId: null, partnerId: PARTNER_ID } as never);

    const res = await jsonRequest(
      buildApp({ scope: 'partner', orgId: null, partnerId: PARTNER_ID, partnerOrgAccess: 'all' }),
      'DELETE',
      `/${MONITOR_ID}/attachments/${ATTACHMENT_ID}`,
    );

    expect(res.status).toBe(204);
    expect(removeFeatureLinkMock).toHaveBeenCalledTimes(1);
  });
  it('keeps a replace link replace when detaching one of several monitors', async () => {
    const OTHER_MONITOR_ID = '88888888-8888-4888-8888-888888888888';
    getMonitorDefinitionMock.mockResolvedValue(monitorRow());
    mockAttachmentRow();
    vi.mocked(getConfigPolicyMock).mockResolvedValue({ id: POLICY_ID, orgId: ORG_ID, partnerId: null } as never);
    selectMock
      .mockReturnValueOnce(selectChain([{ id: 'fl-1', inlineSettings: { items: [], inheritance: 'replace' } }]))
      .mockReturnValueOnce(
        selectChain([
          { monitorId: MONITOR_ID, enabled: true, overrides: null, sortOrder: 0 },
          { monitorId: OTHER_MONITOR_ID, enabled: true, overrides: null, sortOrder: 1 },
        ]),
      );

    const res = await jsonRequest(buildApp(), 'DELETE', `/${MONITOR_ID}/attachments/${ATTACHMENT_ID}`);

    expect(res.status).toBe(204);
    expect(removeFeatureLinkMock).not.toHaveBeenCalled();
    expect(updateFeatureLinkMock).toHaveBeenCalledWith(
      'fl-1',
      {
        inlineSettings: {
          inheritance: 'replace',
          items: [{ monitorId: OTHER_MONITOR_ID, enabled: true, overrides: null, sortOrder: 1 }],
        },
      },
      POLICY_ID,
    );
  });

  // An empty `replace` link is how a policy says "none of my parents' monitors
  // apply here". Deleting it on the last detach would quietly re-admit them.
  it('keeps an emptied replace link instead of deleting it', async () => {
    getMonitorDefinitionMock.mockResolvedValue(monitorRow());
    mockAttachmentRow();
    vi.mocked(getConfigPolicyMock).mockResolvedValue({ id: POLICY_ID, orgId: ORG_ID, partnerId: null } as never);
    selectMock
      .mockReturnValueOnce(selectChain([{ id: 'fl-1', inlineSettings: { items: [], inheritance: 'replace' } }]))
      .mockReturnValueOnce(selectChain([{ monitorId: MONITOR_ID, enabled: true, overrides: null, sortOrder: 0 }]));

    const res = await jsonRequest(buildApp(), 'DELETE', `/${MONITOR_ID}/attachments/${ATTACHMENT_ID}`);

    expect(res.status).toBe(204);
    expect(removeFeatureLinkMock).not.toHaveBeenCalled();
    expect(updateFeatureLinkMock).toHaveBeenCalledWith(
      'fl-1',
      { inlineSettings: { inheritance: 'replace', items: [] } },
      POLICY_ID,
    );
  });

  it('still removes an emptied cumulative link', async () => {
    getMonitorDefinitionMock.mockResolvedValue(monitorRow());
    mockAttachmentRow();
    vi.mocked(getConfigPolicyMock).mockResolvedValue({ id: POLICY_ID, orgId: ORG_ID, partnerId: null } as never);
    selectMock
      .mockReturnValueOnce(selectChain([{ id: 'fl-1', inlineSettings: { items: [] } }]))
      .mockReturnValueOnce(selectChain([{ monitorId: MONITOR_ID, enabled: true, overrides: null, sortOrder: 0 }]));

    const res = await jsonRequest(buildApp(), 'DELETE', `/${MONITOR_ID}/attachments/${ATTACHMENT_ID}`);

    expect(res.status).toBe(204);
    expect(removeFeatureLinkMock).toHaveBeenCalledWith('fl-1', POLICY_ID);
    expect(updateFeatureLinkMock).not.toHaveBeenCalled();
  });
});

/**
 * Site-axis scoping (#5289 CI fix). Site is an app-layer concept only — RLS
 * does not defend it — so a site-restricted organization technician
 * (`auth.allowedSiteIds` set) must never see or probe a device outside their
 * sites through a monitor. `undefined` = unrestricted; `[]` = no site at all.
 */
describe('site scope on device-reading monitor routes', () => {
  const SITE_A = '88888888-8888-4888-8888-888888888888';
  const SITE_B = '99999999-9999-4999-8999-999999999999';
  const DEVICE_IN_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const DEVICE_IN_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const dialect = new PgDialect();
  const resolvedMatch = {
    kind: 'resolved' as const,
    monitors: [
      { monitorId: MONITOR_ID, enabled: true, overrides: null, sourcePolicyId: POLICY_ID, sourceLevel: 'organization' },
    ],
  };

  /** selectChain that records every `.where()` argument it receives. */
  function recordingChain<T>(rows: T, sink: unknown[]) {
    const chain = selectChain(rows);
    chain.where = ((w: unknown) => {
      sink.push(w);
      return chain;
    }) as typeof chain.where;
    return chain;
  }

  /** Queue the three lookups that precede the device-candidate query. */
  function queueAttachmentLookups(assignment = { level: 'organization', targetId: ORG_ID }) {
    selectMock
      .mockReturnValueOnce(selectChain([{ configPolicyId: POLICY_ID }])) // attaching policies
      .mockReturnValueOnce(selectChain([])) // child policies
      .mockReturnValueOnce(selectChain([assignment])); // assignments
  }

  describe('GET /monitor-definitions/:id/devices', () => {
    it("narrows the candidate device query to the caller's allowed sites", async () => {
      getMonitorDefinitionMock.mockResolvedValue(monitorRow());
      queueAttachmentLookups();
      const wheres: unknown[] = [];
      selectMock.mockReturnValueOnce(recordingChain([{ id: DEVICE_IN_A, hostname: 'a', displayName: null }], wheres));
      vi.mocked(resolveMonitorsForDevicesMock).mockResolvedValue(new Map([[DEVICE_IN_A, resolvedMatch]]) as never);

      const res = await jsonRequest(buildApp({ allowedSiteIds: [SITE_A] }), 'GET', `/${MONITOR_ID}/devices`);

      expect(res.status).toBe(200);
      expect(wheres).toHaveLength(1);
      const compiled = dialect.sqlToQuery(wheres[0] as SQL);
      expect(compiled.sql).toMatch(/"devices"\."site_id" in \(\$\d+\)/);
      expect(compiled.params).toContain(SITE_A);
      expect(compiled.params).not.toContain(SITE_B);
    });

    it('ANDs the site scope with the assignment targets, never ORs it (site-level assignment outside scope)', async () => {
      getMonitorDefinitionMock.mockResolvedValue(monitorRow());
      // The policy targets SITE_B; the caller may only see SITE_A. Both emit a
      // devices.site_id IN — only the nesting tells scope (AND) from target (OR).
      queueAttachmentLookups({ level: 'site', targetId: SITE_B });
      const wheres: unknown[] = [];
      selectMock.mockReturnValueOnce(recordingChain([], wheres));

      const res = await jsonRequest(buildApp({ allowedSiteIds: [SITE_A] }), 'GET', `/${MONITOR_ID}/devices`);

      expect(res.status).toBe(200);
      const compiled = dialect.sqlToQuery(wheres[0] as SQL);
      expect(compiled.params).toEqual([SITE_A, SITE_B]);
      expect(compiled.sql).toBe('("devices"."site_id" in ($1) and ("devices"."site_id" in ($2)))');
    });

    it('returns no devices and never queries devices for a caller restricted to zero sites', async () => {
      getMonitorDefinitionMock.mockResolvedValue(monitorRow());
      queueAttachmentLookups();

      const res = await jsonRequest(buildApp({ allowedSiteIds: [] }), 'GET', `/${MONITOR_ID}/devices`);

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ data: [], hasMore: false });
      expect(selectMock).toHaveBeenCalledTimes(3); // the device query is never issued
      expect(resolveMonitorsForDevicesMock).not.toHaveBeenCalled();
    });

    it('applies no site predicate for an unrestricted caller', async () => {
      getMonitorDefinitionMock.mockResolvedValue(monitorRow());
      queueAttachmentLookups();
      const wheres: unknown[] = [];
      selectMock.mockReturnValueOnce(
        recordingChain(
          [
            { id: DEVICE_IN_A, hostname: 'a', displayName: null },
            { id: DEVICE_IN_B, hostname: 'b', displayName: null },
          ],
          wheres,
        ),
      );
      vi.mocked(resolveMonitorsForDevicesMock).mockResolvedValue(new Map([[DEVICE_IN_A, resolvedMatch], [DEVICE_IN_B, resolvedMatch]]) as never);

      const res = await jsonRequest(buildApp(), 'GET', `/${MONITOR_ID}/devices`);

      expect(res.status).toBe(200);
      const body = (await res.json()) as { data: Array<{ deviceId: string }> };
      expect(body.data.map((d) => d.deviceId)).toEqual([DEVICE_IN_A, DEVICE_IN_B]);
      expect(dialect.sqlToQuery(wheres[0] as SQL).sql).not.toMatch(/"site_id"/);
    });

    it.each([
      ['no policy attaches the monitor', [[]]],
      ['the policies are assigned to nothing', [[{ configPolicyId: POLICY_ID }], [], []]],
      ['the assignments reach no device by themselves', [[{ configPolicyId: POLICY_ID }], [], [{ level: 'unknown', targetId: ORG_ID }]]],
    ] as const)('says that there are no more devices when %s', async (_when, answers) => {
      getMonitorDefinitionMock.mockResolvedValue(monitorRow());
      for (const rows of answers) selectMock.mockReturnValueOnce(selectChain(rows));
      const res = await jsonRequest(buildApp(), 'GET', `/${MONITOR_ID}/devices`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ data: [], hasMore: false });
    });

    it('drops a device that raced a delete (resolver returns device_missing) from the listing, same as no match (#5677)', async () => {
      getMonitorDefinitionMock.mockResolvedValue(monitorRow());
      queueAttachmentLookups();
      selectMock.mockReturnValueOnce(
        selectChain([
          { id: DEVICE_IN_A, hostname: 'a', displayName: null },
          { id: DEVICE_IN_B, hostname: 'b', displayName: null },
        ]),
      );
      // DEVICE_IN_A raced a delete; DEVICE_IN_B still resolves normally.
      vi.mocked(resolveMonitorsForDevicesMock).mockResolvedValue(
        new Map<string, unknown>([[DEVICE_IN_A, { kind: 'device_missing' }], [DEVICE_IN_B, resolvedMatch]]) as never,
      );

      const res = await jsonRequest(buildApp(), 'GET', `/${MONITOR_ID}/devices`);

      expect(res.status).toBe(200);
      const body = (await res.json()) as { data: Array<{ deviceId: string }> };
      expect(body.data.map((d) => d.deviceId)).toEqual([DEVICE_IN_B]);
    });
  });

  describe('POST /monitor-definitions/:id/test', () => {
    it("404s without evaluating for a device outside the caller's allowed sites", async () => {
      getMonitorDefinitionMock.mockResolvedValue(monitorRow());
      selectMock.mockReturnValueOnce(selectChain([{ id: DEVICE_IN_B, siteId: SITE_B }]));

      const res = await jsonRequest(buildApp({ allowedSiteIds: [SITE_A] }), 'POST', `/${MONITOR_ID}/test`, {
        deviceId: DEVICE_IN_B,
      });

      expect(res.status).toBe(404);
      expect(evaluateConditionsMock).not.toHaveBeenCalled();
    });

    it('404s without evaluating for a caller restricted to zero sites', async () => {
      getMonitorDefinitionMock.mockResolvedValue(monitorRow());
      selectMock.mockReturnValueOnce(selectChain([{ id: DEVICE_IN_A, siteId: SITE_A }]));

      const res = await jsonRequest(buildApp({ allowedSiteIds: [] }), 'POST', `/${MONITOR_ID}/test`, {
        deviceId: DEVICE_IN_A,
      });

      expect(res.status).toBe(404);
      expect(evaluateConditionsMock).not.toHaveBeenCalled();
    });

    it("evaluates a device inside the caller's allowed sites", async () => {
      getMonitorDefinitionMock.mockResolvedValue(monitorRow());
      selectMock.mockReturnValueOnce(selectChain([{ id: DEVICE_IN_A, siteId: SITE_A }]));
      vi.mocked(evaluateConditionsMock).mockResolvedValue({ matched: false } as never);

      const res = await jsonRequest(buildApp({ allowedSiteIds: [SITE_A] }), 'POST', `/${MONITOR_ID}/test`, {
        deviceId: DEVICE_IN_A,
      });

      expect(res.status).toBe(200);
      expect(evaluateConditionsMock).toHaveBeenCalledTimes(1);
      expect(vi.mocked(evaluateConditionsMock).mock.calls[0]?.[1]).toBe(DEVICE_IN_A);
    });

    it('evaluates any org device for an unrestricted caller', async () => {
      getMonitorDefinitionMock.mockResolvedValue(monitorRow());
      selectMock.mockReturnValueOnce(selectChain([{ id: DEVICE_IN_B, siteId: SITE_B }]));
      vi.mocked(evaluateConditionsMock).mockResolvedValue({ matched: false } as never);

      const res = await jsonRequest(buildApp(), 'POST', `/${MONITOR_ID}/test`, { deviceId: DEVICE_IN_B });

      expect(res.status).toBe(200);
      expect(evaluateConditionsMock).toHaveBeenCalledTimes(1);
    });
  });
});

/**
 * Site-ceiling write gate (bind monitor-definition writes to a caller's
 * site ceiling like every sibling org-wide governance object). A
 * site-restricted org caller (`auth.allowedSiteIds` set, including `[]`)
 * must be refused before any write, on every writer: create, update,
 * delete, attach and detach — a monitor's compiled responses run as SYSTEM
 * on every device the attaching policy reaches, with no site axis of its
 * own to narrow that reach.
 */
describe('site-ceiling write gate on monitor-definition writers', () => {
  const SITE_A = '88888888-8888-4888-8888-888888888888';
  const ATTACHMENT_ID = '66666666-6666-4666-8666-666666666666';

  it.each([
    ['restricted to one site', [SITE_A]],
    ['restricted to zero sites', []],
  ])('POST /monitor-definitions denied 403, no create (%s)', async (_label, allowedSiteIds) => {
    const res = await jsonRequest(
      buildApp({ allowedSiteIds }),
      'POST',
      '',
      validCreateBody(),
    );

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: SITE_CEILING_WRITE_DENIED_MESSAGE });
    expect(createMonitorDefinitionMock).not.toHaveBeenCalled();
  });

  it('PATCH /monitor-definitions/:id denied 403, no update', async () => {
    getMonitorDefinitionMock.mockResolvedValue(monitorRow());

    const res = await jsonRequest(
      buildApp({ allowedSiteIds: [SITE_A] }),
      'PATCH',
      `/${MONITOR_ID}`,
      { name: 'Renamed' },
    );

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: SITE_CEILING_WRITE_DENIED_MESSAGE });
    expect(updateMonitorDefinitionMock).not.toHaveBeenCalled();
  });

  it('DELETE /monitor-definitions/:id denied 403, no delete', async () => {
    getMonitorDefinitionMock.mockResolvedValue(monitorRow());

    const res = await jsonRequest(buildApp({ allowedSiteIds: [SITE_A] }), 'DELETE', `/${MONITOR_ID}`);

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: SITE_CEILING_WRITE_DENIED_MESSAGE });
    expect(deleteMonitorDefinitionMock).not.toHaveBeenCalled();
  });

  it('POST /monitor-definitions/:id/attachments denied 403, no attach', async () => {
    getMonitorDefinitionMock.mockResolvedValue(monitorRow());

    const res = await jsonRequest(
      buildApp({ allowedSiteIds: [SITE_A] }),
      'POST',
      `/${MONITOR_ID}/attachments`,
      { configPolicyId: POLICY_ID },
    );

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: SITE_CEILING_WRITE_DENIED_MESSAGE });
    expect(addFeatureLinkMock).not.toHaveBeenCalled();
    expect(updateFeatureLinkMock).not.toHaveBeenCalled();
    expect(getConfigPolicyMock).not.toHaveBeenCalled();
  });

  it('POST /monitor-definitions/:id/attachments createPolicyFor branch denied 403 too', async () => {
    getMonitorDefinitionMock.mockResolvedValue(monitorRow());

    const res = await jsonRequest(
      buildApp({ allowedSiteIds: [SITE_A] }),
      'POST',
      `/${MONITOR_ID}/attachments`,
      { createPolicyFor: { level: 'site', targetId: SITE_A } },
    );

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: SITE_CEILING_WRITE_DENIED_MESSAGE });
    expect(createConfigPolicyMock).not.toHaveBeenCalled();
    expect(assignPolicyMock).not.toHaveBeenCalled();
  });

  it('DELETE /monitor-definitions/:id/attachments/:attachmentId denied 403, no detach', async () => {
    getMonitorDefinitionMock.mockResolvedValue(monitorRow());

    const res = await jsonRequest(
      buildApp({ allowedSiteIds: [SITE_A] }),
      'DELETE',
      `/${MONITOR_ID}/attachments/${ATTACHMENT_ID}`,
    );

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: SITE_CEILING_WRITE_DENIED_MESSAGE });
    expect(removeFeatureLinkMock).not.toHaveBeenCalled();
    expect(updateFeatureLinkMock).not.toHaveBeenCalled();
    expect(getConfigPolicyMock).not.toHaveBeenCalled();
  });

  it('an unrestricted org caller still succeeds (control)', async () => {
    const created = monitorRow();
    createMonitorDefinitionMock.mockResolvedValue(created);

    const res = await jsonRequest(buildApp(), 'POST', '', validCreateBody());

    expect(res.status).toBe(201);
    expect(createMonitorDefinitionMock).toHaveBeenCalledTimes(1);
  });
});

vi.mock('./monitorDefinitions.conversion', async () => {
  const { Hono } = await import('hono');
  return { monitorConversionRoutes: new Hono().get('/pending', (c) => c.json({ data: { policies: 0, rows: 0 } })) };
});
it('mounts the literal conversion resource before monitor ids', async () => {
  const response = await jsonRequest(buildApp(), 'GET', '/conversion/pending');
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ data: { policies: 0, rows: 0 } });
  expect(getMonitorDefinitionMock).not.toHaveBeenCalled();
});

// #7206: a built-in system anchor rule ("Reboot pending too long", "Patch job
// failure") is refused with a specific, readable outcome — never the old
// misleading "Alert template not found" 404.
describe('POST /monitor-definitions/convert-from-rule/:ruleId', () => {
  it('maps system_managed to 409 RULE_SYSTEM_MANAGED with a readable message', async () => {
    const { convertRuleToMonitor } = await import('../services/monitors/ruleConversionService');
    vi.mocked(convertRuleToMonitor).mockResolvedValueOnce({ ok: false, failure: { kind: 'system_managed' } });

    const res = await jsonRequest(buildApp(), 'POST', `/convert-from-rule/${RULE_ID}`);

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: 'System-managed rule — it keeps alerting on its own and needs no conversion',
      code: 'RULE_SYSTEM_MANAGED',
    });
    expect(writeRouteAuditMock).not.toHaveBeenCalled();
  });

  it('maps governance_denied (site-restricted caller) to 403', async () => {
    const { convertRuleToMonitor } = await import('../services/monitors/ruleConversionService');
    vi.mocked(convertRuleToMonitor).mockResolvedValueOnce({ ok: false, failure: { kind: 'governance_denied' } });

    const res = await jsonRequest(buildApp(), 'POST', `/convert-from-rule/${RULE_ID}`);

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: expect.stringMatching(/Site-restricted/) });
  });

  it('maps a conversion refusal raised inside the group transaction to its status, not a 500', async () => {
    const { convertRuleToMonitor } = await import('../services/monitors/ruleConversionService');
    const { ConversionError } = await import('../services/monitors/conversion/errors');
    vi.mocked(convertRuleToMonitor).mockRejectedValueOnce(new ConversionError('preview_stale', 'Template group changed'));

    const res = await jsonRequest(buildApp(), 'POST', `/convert-from-rule/${RULE_ID}`);

    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: 'preview_stale' });
    expect(writeRouteAuditMock).not.toHaveBeenCalled();
  });

  it('still maps template_not_found to 404', async () => {
    const { convertRuleToMonitor } = await import('../services/monitors/ruleConversionService');
    vi.mocked(convertRuleToMonitor).mockResolvedValueOnce({ ok: false, failure: { kind: 'template_not_found' } });

    const res = await jsonRequest(buildApp(), 'POST', `/convert-from-rule/${RULE_ID}`);

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Alert template not found' });
  });
});
