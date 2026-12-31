import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';
import { scriptRoutes } from './scripts';

// #8598 — POST /scripts/:id/execute with a device-group `target`. Mock setup
// mirrors scripts.test.ts; the resolver itself is covered by
// services/scriptRunTargets.test.ts.

// Valid UUID constants for tests
const SCRIPT_ID_1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SCRIPT_ID_2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const ORG_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const ORG_ID_2 = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const PARTNER_ID = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
const OTHER_PARTNER_ID = 'abababab-abab-4bab-8bab-abababababab';
const EXECUTION_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

// Mock all services
vi.mock('../services', () => ({}));

const { executeScriptOnDevicesMock, withAuthDbAccessContextMock } = vi.hoisted(() => ({
  executeScriptOnDevicesMock: vi.fn(),
  withAuthDbAccessContextMock: vi.fn((_auth: unknown, fn: () => Promise<unknown>) => fn()),
}));

const { applyAutomationActionTerminalMock } = vi.hoisted(() => ({
  applyAutomationActionTerminalMock: vi.fn().mockResolvedValue(true),
}));

vi.mock('../services/scriptExecution', () => ({
  executeScriptOnDevices: executeScriptOnDevicesMock,
}));

const { resolveScriptRunTargetsMock } = vi.hoisted(() => ({
  resolveScriptRunTargetsMock: vi.fn(),
}));

vi.mock('../services/scriptRunTargets', async (importOriginal) => ({
  // The caller-class decision is pure: keep the real one, so the route is
  // tested with what it actually hands the resolver.
  scriptRunPartnerGroupAccess: (await importOriginal<typeof import('../services/scriptRunTargets')>()).scriptRunPartnerGroupAccess,
  resolveScriptRunTargets: resolveScriptRunTargetsMock,
}));

const { scriptRunConfirmationChangeMock } = vi.hoisted(() => ({
  scriptRunConfirmationChangeMock: vi.fn(),
}));

vi.mock('../services/scriptRunGroupPreview', () => ({
  isCountedResolution: (resolution: { ok: boolean; code?: string }) =>
    resolution.ok || resolution.code === 'NO_TARGETS' || resolution.code === 'TOO_MANY_TARGETS',
  scriptRunConfirmationChange: scriptRunConfirmationChangeMock,
  previewScriptRunGroups: vi.fn(),
}));

vi.mock('../services/automationActionResults', () => ({
  applyAutomationActionTerminal: (...args: unknown[]) =>
    applyAutomationActionTerminalMock(...(args as [])),
}));

// #3525 W02b — the cancel route is a thin delegation to this service, so the
// route tests assert what it is HANDED and what is done with the outcome; the
// state machine itself is covered by scriptCancellation.request.test.ts.
const { cancelScriptExecutionMock, deliverCancelCommandMock } = vi.hoisted(() => ({
  cancelScriptExecutionMock: vi.fn(),
  deliverCancelCommandMock: vi.fn(),
}));

vi.mock('../services/scriptCancellation', async (importOriginal) => {
  // The clamp and the bound are pure and are the contract the OpenAPI body
  // schema is derived from — keep the real ones so a drift there is caught
  // here rather than only in the service's own suite.
  const actual = await importOriginal<typeof import('../services/scriptCancellation')>();
  return {
    MAX_GRACE_SECONDS: actual.MAX_GRACE_SECONDS,
    clampGraceSeconds: actual.clampGraceSeconds,
    cancelScriptExecution: (...args: unknown[]) => cancelScriptExecutionMock(...(args as [])),
    deliverCancelCommand: (...args: unknown[]) => deliverCancelCommandMock(...(args as [])),
  };
});

// services/scriptVersions.ts is the sole writer of script_versions; the routes
// only have to hand it the right scriptId and provenance, which is what these
// recorded calls assert. The helper's own behaviour (FOR UPDATE, digest,
// version arithmetic) is covered by services/scriptVersions.test.ts.
const scriptVersionsH = vi.hoisted(() => ({
  cuts: [] as Array<{ scriptId: string; provenance: Record<string, unknown> }>,
  nextVersion: 2,
}));

vi.mock('../services/scriptVersions', () => ({
  cutScriptVersion: vi.fn((_tx: unknown, args: { scriptId: string; provenance: Record<string, unknown> }) => {
    scriptVersionsH.cuts.push(args);
    return Promise.resolve({ id: 'version-row', scriptId: args.scriptId, version: scriptVersionsH.nextVersion });
  }),
}));

vi.mock('../services/auditEvents', () => ({
  requestLikeFromSnapshot: vi.fn(() => ({ req: { header: () => undefined } })),
  writeRouteAudit: vi.fn()
}));

vi.mock('../db', () => {
  const db: any = {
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
    // POST /scripts/:id/clone (#4887) runs its insert + tag copy inside
    // db.transaction — the mock `tx` handed to the callback is just `db`
    // itself, so every existing db.select/db.insert mockReturnValueOnce
    // queue works unchanged whether a given call goes through `db` or `tx`.
    transaction: vi.fn((fn: (tx: any) => unknown) => fn(db))
  };
  return {
    db,
    runOutsideDbContext: vi.fn((fn: () => any) => fn()),
    withSystemDbAccessContext: vi.fn(async (fn: () => any) => fn())
  };
});

vi.mock('../db/schema', () => ({
  scripts: { id: 'scripts.id', updatedAt: 'scripts.updatedAt', orgId: 'scripts.orgId', partnerId: 'scripts.partnerId', name: 'scripts.name', deletedAt: 'scripts.deletedAt' },
  // POST /scripts/:id/clone (#4887) reads/writes tags via scriptBundle's
  // ensureTagIds/linkTags helpers, which key off these two column refs.
  scriptTags: { id: 'stg.id', name: 'stg.name', orgId: 'stg.orgId', partnerId: 'stg.partnerId' },
  scriptToTags: { scriptId: 'stt.scriptId', tagId: 'stt.tagId' },
  // Column sentinels the #5040 projection assertions key off; the rest of this
  // file only needs the object to exist.
  scriptExecutions: { cancelState: 'se.cancelState' },
  scriptExecutionBatches: {},
  devices: {},
  deviceCommands: {},
  organizations: { id: 'o.id', partnerId: 'o.partnerId' },
  patchPolicies: {},
  configPolicyComplianceRules: {},
  configPolicyFeatureLinks: {},
  configurationPolicies: {},
  alertRules: {},
  backupConfigs: {},
  securityPolicies: {},
  automationPolicies: {},
  maintenanceWindows: {},
  softwarePolicies: {},
  sensitiveDataPolicies: {},
  peripheralPolicies: {},
  // tenantVariableResolution.ts's scope query (#3409 PR2, via
  // findSecretVariableReferences) joins these two.
  tenantVariables: {
    id: 'tv.id',
    key: 'tv.key',
    value: 'tv.value',
    isSecret: 'tv.isSecret',
    version: 'tv.version',
    orgId: 'tv.orgId',
    partnerId: 'tv.partnerId'
  },
  discoveredAssetTypeEnum: { enumValues: ['workstation', 'server', 'printer', 'unknown'] }
}));

// Spy on `desc` while keeping the real implementation, so the pagination
// tiebreaker test can assert exactly which columns were passed to it without
// changing behavior for the rest of the file's tests.
vi.mock('drizzle-orm', async (importOriginal) => {
  const actual = await importOriginal<typeof import('drizzle-orm')>();
  return { ...actual, desc: vi.fn(actual.desc) };
});

vi.mock('../middleware/auth', () => ({
  authMiddleware: vi.fn((c: any, next: any) => {
    // `x-test-auth`: a partner user with access to every organization
    // (`partner-all`), with selected access (`partner-selected`), or system scope.
    const testAuth = c.req.header('x-test-auth');
    if (testAuth === 'partner-all' || testAuth === 'partner-selected' || testAuth === 'system') {
      const partner = testAuth !== 'system';
      c.set('auth', {
        user: { id: 'user-123', email: 'test@example.com', name: 'Test User' },
        scope: partner ? 'partner' : 'system',
        partnerId: partner ? 'ffffffff-ffff-4fff-8fff-ffffffffffff' : null,
        partnerOrgAccess: testAuth === 'partner-all' ? 'all' : testAuth === 'partner-selected' ? 'selected' : null,
        orgId: null,
        accessibleOrgIds: null,
        canAccessOrg: () => true,
      });
      return next();
    }
    c.set('auth', {
      user: { id: 'user-123', email: 'test@example.com', name: 'Test User' },
      scope: 'organization',
      partnerId: null,
      orgId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      token: {
        sub: 'user-123',
        email: 'test@example.com',
        roleId: 'role-123',
        orgId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
        partnerId: null,
        scope: 'organization',
        type: 'access',
        mfa: true,
      },
      accessibleOrgIds: ['cccccccc-cccc-4ccc-8ccc-cccccccccccc'],
      canAccessOrg: (orgId: string) => orgId === 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
    });
    return next();
  }),
  requireScope: vi.fn(() => async (_c: any, next: any) => next()),
  requirePermission: vi.fn((resource: string, action: string) => async (c: any, next: any) => {
    if (c.req.header('x-site-restricted') === 'true') {
      c.set('permissions', {
        permissions: [{ resource, action }],
        partnerId: c.get('auth')?.partnerId ?? null,
        orgId: ORG_ID,
        roleId: 'role-123',
        scope: 'organization',
        allowedSiteIds: ['site-allowed']
      });
    }
    return next();
  }),
  requireMfa: vi.fn(() => async (_c: any, next: any) => next()),
  withAuthDbAccessContext: withAuthDbAccessContextMock,
}));

import { writeRouteAudit } from '../services/auditEvents';

const G1 = '99999999-9999-4999-8999-999999999991';
const G2 = '99999999-9999-4999-8999-999999999992';
const D1 = '11111111-1111-4111-8111-111111111111';
const D2 = '22222222-2222-4222-8222-222222222222';
const REQUEST_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

const post = (body: unknown, headers: Record<string, string> = {}) => ({
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token', ...headers },
  body: JSON.stringify(body),
});

const admitted = (deviceIds: string[]) => ({
  ok: true,
  admission: {
    requestId: REQUEST_ID,
    status: 'accepted',
    targets: deviceIds.map((id) => ({ requestedDeviceId: id, admission: 'admitted', executionId: `exec-${id}`, batchId: 'batch-1' })),
  },
  script: { id: SCRIPT_ID_1, name: 'Script One' },
  triggerType: 'manual',
  runAs: 'system',
  ignoredParameters: [],
  auditOrgId: ORG_ID,
  deviceOrgIds: Object.fromEntries(deviceIds.map((id) => [id, ORG_ID])) as Record<string, string>,
});

const resolvedOk = (deviceIds: string[], warnings: string[] = []) => ({
  ok: true,
  deviceIds,
  warnings,
  resolvedDeviceOrgIds: Object.fromEntries(deviceIds.map((id) => [id, ORG_ID])) as Record<string, string>,
  resolvedGroups: [{ id: G1, orgId: ORG_ID, memberCount: deviceIds.length, refused: false }],
});

const auditCalls = (action: string) => vi.mocked(writeRouteAudit).mock.calls
  .map(([, event]) => event)
  .filter((event) => event.action === action);

describe('POST /scripts/:id/execute — group target (#8598)', () => {
  let app: Hono;

  beforeEach(() => {
    vi.clearAllMocks();
    app = new Hono();
    app.route('/scripts', scriptRoutes);
  });

  it('dispatches exactly the resolved ids and audits target + resolvedGroups', async () => {
    resolveScriptRunTargetsMock.mockResolvedValueOnce(resolvedOk([D1, D2]));
    executeScriptOnDevicesMock.mockResolvedValueOnce(admitted([D1, D2]));

    const res = await app.request(`/scripts/${SCRIPT_ID_1}/execute`, post({ target: { type: 'groups', groupIds: [G1] } }));

    expect(res.status).toBe(201);
    expect(executeScriptOnDevicesMock).toHaveBeenCalledWith(expect.objectContaining({ deviceIds: [D1, D2] }));
    const [execute] = auditCalls('script.execute');
    expect(execute?.details).toMatchObject({
      target: { type: 'groups', groupIds: [G1] },
      resolvedGroups: [{ id: G1, orgId: ORG_ID, memberCount: 2, refused: false }],
    });
    const [groupTarget] = auditCalls('script.execute_group_target');
    expect(groupTarget).toMatchObject({
      resourceType: 'script',
      resourceId: SCRIPT_ID_1,
      details: expect.objectContaining({
        target: { type: 'groups', groupIds: [G1] },
        count: 2,
        outcome: 'admitted',
      }),
    });
  });

  it("resolves inside the caller's own short DB context, before dispatch", async () => {
    const order: string[] = [];
    withAuthDbAccessContextMock.mockImplementationOnce(async (_auth: unknown, fn: () => Promise<unknown>) => {
      order.push('context-open');
      const out = await fn();
      order.push('context-closed');
      return out;
    });
    resolveScriptRunTargetsMock.mockImplementationOnce(async () => {
      order.push('resolve');
      return resolvedOk([D1]);
    });
    executeScriptOnDevicesMock.mockImplementationOnce(async () => {
      order.push('execute');
      return admitted([D1]);
    });

    await app.request(`/scripts/${SCRIPT_ID_1}/execute`, post({ target: { type: 'groups', groupIds: [G1] } }));

    expect(order).toEqual(['context-open', 'resolve', 'context-closed', 'execute']);
    expect(resolveScriptRunTargetsMock).toHaveBeenCalledWith(expect.objectContaining({
      target: { type: 'groups', groupIds: [G1] },
      auth: expect.objectContaining({ orgId: ORG_ID }),
    }));
  });

  it('still writes script.execute_group_target when no device is admitted', async () => {
    resolveScriptRunTargetsMock.mockResolvedValueOnce(resolvedOk([D1]));
    executeScriptOnDevicesMock.mockResolvedValueOnce({
      ...admitted([]),
      admission: {
        requestId: REQUEST_ID,
        status: 'rejected',
        targets: [{ requestedDeviceId: D1, admission: 'excluded', reasonCode: 'os_mismatch' }],
      },
    });

    const res = await app.request(`/scripts/${SCRIPT_ID_1}/execute`, post({ target: { type: 'groups', groupIds: [G1] } }));

    expect(res.status).toBe(201);
    expect(auditCalls('script.execute')).toHaveLength(0);
    expect(auditCalls('script.execute_group_target')).toEqual([
      expect.objectContaining({ details: expect.objectContaining({ outcome: 'none_admitted', count: 1 }) }),
    ]);
  });

  it('audits a script-not-found 404 on a group target as rejected', async () => {
    resolveScriptRunTargetsMock.mockResolvedValueOnce(resolvedOk([D1]));
    executeScriptOnDevicesMock.mockResolvedValueOnce({ ok: false, status: 404, error: 'Script not found' });

    const res = await app.request(`/scripts/${SCRIPT_ID_1}/execute`, post({ target: { type: 'groups', groupIds: [G1] } }));

    expect(res.status).toBe(404);
    expect(auditCalls('script.execute_group_target')).toEqual([
      expect.objectContaining({
        result: 'failure',
        details: expect.objectContaining({ outcome: 'rejected', code: 'SCRIPT_NOT_FOUND' }),
      }),
    ]);
  });

  it('returns 400 PARTNER_GROUP_TARGET_UNSUPPORTED without dispatching', async () => {
    resolveScriptRunTargetsMock.mockResolvedValueOnce({
      ok: false, status: 400, code: 'PARTNER_GROUP_TARGET_UNSUPPORTED',
      error: 'Partner-wide device groups cannot be used as a target here', groupIds: [G1],
    });
    const res = await app.request(`/scripts/${SCRIPT_ID_1}/execute`, post({ target: { type: 'groups', groupIds: [G1] } }));
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'PARTNER_GROUP_TARGET_UNSUPPORTED', groupIds: [G1] });
    expect(executeScriptOnDevicesMock).not.toHaveBeenCalled();
  });

  it('returns 400 with the count and per-group counts, never dispatching, when over the cap', async () => {
    resolveScriptRunTargetsMock.mockResolvedValueOnce({
      ok: false,
      status: 400,
      code: 'TOO_MANY_TARGETS',
      error: 'The selected device group(s) resolve to 501 devices',
      count: 501,
      perGroupCounts: [{ id: G1, memberCount: 501 }],
    });

    const res = await app.request(`/scripts/${SCRIPT_ID_1}/execute`, post({ target: { type: 'groups', groupIds: [G1] } }));

    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      code: 'TOO_MANY_TARGETS',
      count: 501,
      perGroupCounts: [{ id: G1, memberCount: 501 }],
    });
    expect(executeScriptOnDevicesMock).not.toHaveBeenCalled();
    expect(auditCalls('script.execute_group_target')).toEqual([
      expect.objectContaining({
        result: 'failure',
        details: expect.objectContaining({ outcome: 'rejected', code: 'TOO_MANY_TARGETS', count: 501 }),
      }),
    ]);
  });

  it('returns 404 naming the unusable group ids', async () => {
    resolveScriptRunTargetsMock.mockResolvedValueOnce({
      ok: false,
      status: 404,
      code: 'GROUP_NOT_FOUND',
      error: 'Device group(s) not found or not accessible',
      groupIds: [G2],
    });

    const res = await app.request(`/scripts/${SCRIPT_ID_1}/execute`, post({ target: { type: 'groups', groupIds: [G1, G2] } }));

    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ code: 'GROUP_NOT_FOUND', groupIds: [G2] });
    expect(executeScriptOnDevicesMock).not.toHaveBeenCalled();
    expect(auditCalls('script.execute_group_target')).toEqual([
      expect.objectContaining({ details: expect.objectContaining({ outcome: 'rejected', code: 'GROUP_NOT_FOUND' }) }),
    ]);
  });

  it('returns 400 NO_TARGETS with its warnings', async () => {
    resolveScriptRunTargetsMock.mockResolvedValueOnce({
      ok: false,
      status: 400,
      code: 'NO_TARGETS',
      error: 'Every requested device group was refused',
      count: 0,
      warnings: ['refused G1'],
    });

    const res = await app.request(`/scripts/${SCRIPT_ID_1}/execute`, post({ target: { type: 'groups', groupIds: [G1] } }));

    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'NO_TARGETS', count: 0, warnings: ['refused G1'] });
    expect(executeScriptOnDevicesMock).not.toHaveBeenCalled();
  });

  it('carries refusal warnings in the 201 body', async () => {
    resolveScriptRunTargetsMock.mockResolvedValueOnce(resolvedOk([D1], ['Device group G2 was excluded']));
    executeScriptOnDevicesMock.mockResolvedValueOnce(admitted([D1]));

    const res = await app.request(`/scripts/${SCRIPT_ID_1}/execute`, post({ target: { type: 'groups', groupIds: [G1, G2] } }));

    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.warnings).toEqual(['Device group G2 was excluded']);
    expect(body.requestId).toBe(REQUEST_ID);
  });

  it("passes the site-restricted caller's permissions to the resolver", async () => {
    resolveScriptRunTargetsMock.mockResolvedValueOnce(resolvedOk([D1]));
    executeScriptOnDevicesMock.mockResolvedValueOnce(admitted([D1]));

    await app.request(
      `/scripts/${SCRIPT_ID_1}/execute`,
      post({ target: { type: 'groups', groupIds: [G1] } }, { 'x-site-restricted': 'true' }),
    );

    expect(resolveScriptRunTargetsMock).toHaveBeenCalledWith(expect.objectContaining({
      permissions: expect.objectContaining({ allowedSiteIds: ['site-allowed'] }),
    }));
  });

  it('audits the set actually resolved for this run, not a later membership', async () => {
    // A membership change after resolution must not leak into this run's
    // record: the dispatched and audited set is the one resolved here, once.
    resolveScriptRunTargetsMock
      .mockResolvedValueOnce(resolvedOk([D1]))
      .mockResolvedValueOnce(resolvedOk([D1, D2]));
    executeScriptOnDevicesMock.mockResolvedValueOnce(admitted([D1]));

    await app.request(`/scripts/${SCRIPT_ID_1}/execute`, post({ target: { type: 'groups', groupIds: [G1] } }));

    expect(resolveScriptRunTargetsMock).toHaveBeenCalledTimes(1);
    expect(executeScriptOnDevicesMock).toHaveBeenCalledWith(expect.objectContaining({ deviceIds: [D1] }));
    expect(auditCalls('script.execute')[0]?.details).toMatchObject({
      targets: [expect.objectContaining({ requestedDeviceId: D1 })],
    });
    expect(auditCalls('script.execute_group_target')[0]?.details).toMatchObject({ deviceIds: [D1] });
  });

  it('leaves a deviceIds request unchanged (no resolver, no warnings, no group fields)', async () => {
    executeScriptOnDevicesMock.mockResolvedValueOnce(admitted([D1]));

    const res = await app.request(`/scripts/${SCRIPT_ID_1}/execute`, post({ deviceIds: [D1] }));

    expect(res.status).toBe(201);
    expect(resolveScriptRunTargetsMock).not.toHaveBeenCalled();
    expect(executeScriptOnDevicesMock).toHaveBeenCalledWith(expect.objectContaining({ deviceIds: [D1] }));
    const body = await res.json();
    expect(body).toEqual(admitted([D1]).admission);
    const [execute] = auditCalls('script.execute');
    expect(execute?.details).not.toHaveProperty('target');
    expect(execute?.details).not.toHaveProperty('resolvedGroups');
    expect(auditCalls('script.execute_group_target')).toHaveLength(0);
  });

  it('rejects a group target with targetSessionId before resolving anything', async () => {
    const res = await app.request(
      `/scripts/${SCRIPT_ID_1}/execute`,
      post({ target: { type: 'groups', groupIds: [G1] }, runAs: 'user', targetSessionId: 2 }),
    );

    expect(res.status).toBe(400);
    expect(resolveScriptRunTargetsMock).not.toHaveBeenCalled();
    expect(executeScriptOnDevicesMock).not.toHaveBeenCalled();
  });
});

describe('POST /scripts/:id/execute — the number a person confirmed', () => {
  let app: Hono;
  const DIGEST = 'a'.repeat(64);
  const body = { target: { type: 'groups', groupIds: [G1] }, confirmedCount: 2, previewDigest: DIGEST };
  const preview = (count: number) => ({
    count, previewDigest: 'b'.repeat(64), maxTargets: 500, outsideSites: 0, osTypes: ['windows'],
    groups: [{ groupId: G1, count, refused: false, execution: { source: 'members', memberCount: count } }],
    organizations: [{ orgId: ORG_ID, count }],
  });

  beforeEach(() => {
    vi.clearAllMocks();
    resolveScriptRunTargetsMock.mockReset();
    app = new Hono();
    app.route('/scripts', scriptRoutes);
  });

  it('runs the resolved devices when they are the confirmed ones, compared in the context that resolved them', async () => {
    const order: string[] = [];
    withAuthDbAccessContextMock.mockImplementationOnce(async (_auth: unknown, fn: () => Promise<unknown>) => {
      order.push('context-open');
      const out = await fn();
      order.push('context-closed');
      return out;
    });
    resolveScriptRunTargetsMock.mockResolvedValueOnce(resolvedOk([D1, D2]));
    scriptRunConfirmationChangeMock.mockImplementationOnce(async () => { order.push('compare'); return null; });
    executeScriptOnDevicesMock.mockResolvedValueOnce(admitted([D1, D2]));

    const res = await app.request(`/scripts/${SCRIPT_ID_1}/execute`, post(body));

    expect(res.status).toBe(201);
    expect(order).toEqual(['context-open', 'compare', 'context-closed']);
    expect(scriptRunConfirmationChangeMock).toHaveBeenCalledWith(expect.objectContaining({
      resolution: expect.objectContaining({ deviceIds: [D1, D2] }),
      confirmation: { confirmedCount: 2, previewDigest: DIGEST },
    }));
    expect(executeScriptOnDevicesMock).toHaveBeenCalledWith(expect.objectContaining({ deviceIds: [D1, D2] }));
  });

  it('answers 409 GROUP_TARGET_CHANGED with the present numbers, runs nothing and records the refusal', async () => {
    resolveScriptRunTargetsMock.mockResolvedValueOnce(resolvedOk([D1, D2, SCRIPT_ID_2]));
    scriptRunConfirmationChangeMock.mockResolvedValueOnce(preview(3));

    const res = await app.request(`/scripts/${SCRIPT_ID_1}/execute`, post(body));

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: expect.any(String), code: 'GROUP_TARGET_CHANGED', count: 3, preview: preview(3),
    });
    expect(executeScriptOnDevicesMock).not.toHaveBeenCalled();
    expect(auditCalls('script.execute')).toHaveLength(0);
    expect(auditCalls('script.execute_group_target')).toEqual([
      expect.objectContaining({
        result: 'failure',
        details: {
          target: body.target, resolvedGroups: resolvedOk([D1, D2, SCRIPT_ID_2]).resolvedGroups, deviceIds: [D1, D2, SCRIPT_ID_2],
          count: 3, outcome: 'rejected', code: 'GROUP_TARGET_CHANGED',
        },
      }),
    ]);
  });

  it.each([
    ['the number', { confirmedCount: 2 }],
    ['the digest', { previewDigest: DIGEST }],
  ])('compares %s when it comes alone', async (_what, confirmation) => {
    resolveScriptRunTargetsMock.mockResolvedValueOnce(resolvedOk([D1]));
    scriptRunConfirmationChangeMock.mockResolvedValueOnce(preview(1));

    const res = await app.request(`/scripts/${SCRIPT_ID_1}/execute`, post({ target: body.target, ...confirmation }));

    expect(res.status).toBe(409);
    expect(scriptRunConfirmationChangeMock).toHaveBeenCalledWith(expect.objectContaining({ confirmation }));
    expect(executeScriptOnDevicesMock).not.toHaveBeenCalled();
  });

  it('answers 409 as well when the groups hold no device any more or more than a run takes', async () => {
    for (const [code, count] of [['NO_TARGETS', 0], ['TOO_MANY_TARGETS', 501]] as const) {
      vi.clearAllMocks();
      resolveScriptRunTargetsMock.mockResolvedValueOnce({
        ok: false, status: 400, code, error: 'resolver text', count, resolvedGroups: [], outsideSites: 0,
      });
      scriptRunConfirmationChangeMock.mockResolvedValueOnce(preview(count));

      const res = await app.request(`/scripts/${SCRIPT_ID_1}/execute`, post(body));

      expect(res.status, code).toBe(409);
      expect(await res.json(), code).toMatchObject({ code: 'GROUP_TARGET_CHANGED', count });
      expect(executeScriptOnDevicesMock).not.toHaveBeenCalled();
    }
  });

  it('keeps the answers for a missing group and a partner-wide group, whatever was confirmed', async () => {
    resolveScriptRunTargetsMock.mockResolvedValueOnce({
      ok: false, status: 404, code: 'GROUP_NOT_FOUND', error: 'not found', groupIds: [G1],
    });
    const missing = await app.request(`/scripts/${SCRIPT_ID_1}/execute`, post(body));
    expect(missing.status).toBe(404);
    expect(await missing.json()).toMatchObject({ code: 'GROUP_NOT_FOUND', groupIds: [G1] });
    expect(scriptRunConfirmationChangeMock).not.toHaveBeenCalled();
  });

  it('compares nothing when the request carries no confirmed number', async () => {
    resolveScriptRunTargetsMock.mockResolvedValueOnce(resolvedOk([D1]));
    executeScriptOnDevicesMock.mockResolvedValueOnce(admitted([D1]));

    const res = await app.request(`/scripts/${SCRIPT_ID_1}/execute`, post({ target: { type: 'groups', groupIds: [G1] } }));

    expect(res.status).toBe(201);
    expect(scriptRunConfirmationChangeMock).not.toHaveBeenCalled();
  });
});

describe('POST /scripts/:id/execute — partner groups (#13193)', () => {
  let app: Hono;
  const PG = '99999999-9999-4999-8999-999999999993';
  const D3 = '33333333-3333-4333-8333-333333333333';
  const REJECTED_PARTNER_REFUSAL = {
    ok: false, status: 403, code: 'PARTNER_GROUP_TARGET_UNSUPPORTED', error: 'needs all organizations', groupIds: [PG],
  };

  /** Admitted in two organizations, one batch each. */
  const admittedTwoOrgs = () => ({
    ...admitted([]),
    auditOrgId: null,
    deviceOrgIds: { [D1]: ORG_ID, [D2]: ORG_ID, [D3]: ORG_ID_2 } as Record<string, string>,
    admission: {
      requestId: REQUEST_ID,
      status: 'queued',
      targets: [
        { requestedDeviceId: D1, admission: 'admitted', executionId: 'exec-1', batchId: 'batch-a' },
        { requestedDeviceId: D2, admission: 'admitted', executionId: 'exec-2', batchId: 'batch-a' },
        { requestedDeviceId: D3, admission: 'admitted', executionId: 'exec-3', batchId: 'batch-b' },
      ],
    },
  });

  /** An organization group of ORG_ID (D1, D2) beside a partner group (D2, D3). */
  const resolvedTwoOrgs = () => ({
    ok: true,
    deviceIds: [D1, D2, D3],
    warnings: [],
    resolvedDeviceOrgIds: { [D1]: ORG_ID, [D2]: ORG_ID, [D3]: ORG_ID_2 } as Record<string, string>,
    resolvedGroups: [
      { id: G1, orgId: ORG_ID, memberCount: 2, refused: false },
      { id: PG, orgId: null, memberCount: 2, refused: false },
    ],
    byOrg: {
      [ORG_ID]: {
        deviceIds: [D1, D2],
        resolvedGroups: [
          { id: G1, orgId: ORG_ID, memberCount: 2, refused: false },
          { id: PG, orgId: null, memberCount: 1, refused: false },
        ],
      },
      [ORG_ID_2]: { deviceIds: [D3], resolvedGroups: [{ id: PG, orgId: null, memberCount: 1, refused: false }] },
    },
  });

  beforeEach(() => {
    vi.clearAllMocks();
    // An earlier test leaves a queued resolution unconsumed on purpose.
    resolveScriptRunTargetsMock.mockReset();
    executeScriptOnDevicesMock.mockReset();
    app = new Hono();
    app.route('/scripts', scriptRoutes);
  });

  it('a partner user with access to every organization resolves with the partner-group option', async () => {
    resolveScriptRunTargetsMock.mockResolvedValueOnce(resolvedTwoOrgs());
    executeScriptOnDevicesMock.mockResolvedValueOnce(admittedTwoOrgs());

    const res = await app.request(
      `/scripts/${SCRIPT_ID_1}/execute`,
      post({ target: { type: 'groups', groupIds: [PG] } }, { 'x-test-auth': 'partner-all' }),
    );

    expect(res.status).toBe(201);
    expect(resolveScriptRunTargetsMock).toHaveBeenCalledWith(expect.objectContaining({
      partnerGroups: { kind: 'allowed', partnerId: PARTNER_ID },
    }));
    expect(executeScriptOnDevicesMock).toHaveBeenCalledWith(expect.objectContaining({ deviceIds: [D1, D2, D3] }));
  });

  it('writes script.execute_group_target and script.execute once per organization, each with the request id', async () => {
    resolveScriptRunTargetsMock.mockResolvedValueOnce(resolvedTwoOrgs());
    executeScriptOnDevicesMock.mockResolvedValueOnce(admittedTwoOrgs());

    await app.request(
      `/scripts/${SCRIPT_ID_1}/execute`,
      post({ target: { type: 'groups', groupIds: [PG] } }, { 'x-test-auth': 'partner-all' }),
    );

    const groupRows = auditCalls('script.execute_group_target');
    expect(groupRows).toHaveLength(2);
    expect(groupRows.map((row) => [row.orgId, row.details?.deviceIds, row.details?.count, row.details?.requestId, row.details?.outcome]))
      .toEqual([
        [ORG_ID, [D1, D2], 2, REQUEST_ID, 'admitted'],
        [ORG_ID_2, [D3], 1, REQUEST_ID, 'admitted'],
      ]);
    const executeRows = auditCalls('script.execute');
    expect(executeRows).toHaveLength(2);
    expect(executeRows.map((row) => [
      row.orgId,
      (row.details?.targets as { requestedDeviceId: string }[]).map((t) => t.requestedDeviceId),
      row.details?.batchIds,
      row.details?.requestId,
    ])).toEqual([
      [ORG_ID, [D1, D2], ['batch-a'], REQUEST_ID],
      [ORG_ID_2, [D3], ['batch-b'], REQUEST_ID],
    ]);
  });

  it("each organization's rows name only its own groups and the partner's, with its own counts and status", async () => {
    resolveScriptRunTargetsMock.mockResolvedValueOnce(resolvedTwoOrgs());
    const result = admittedTwoOrgs();
    result.admission.status = 'partially_queued';
    result.admission.targets[1] = { requestedDeviceId: D2, admission: 'excluded', reasonCode: 'os_incompatible' } as never;
    executeScriptOnDevicesMock.mockResolvedValueOnce(result);

    await app.request(
      `/scripts/${SCRIPT_ID_1}/execute`,
      post({ target: { type: 'groups', groupIds: [G1, PG] } }, { 'x-test-auth': 'partner-all' }),
    );

    const rows = [...auditCalls('script.execute_group_target'), ...auditCalls('script.execute')];
    const scopeOf = (row: (typeof rows)[number]) => [
      row.action,
      row.orgId,
      row.details?.target,
      row.details?.resolvedGroups,
      row.action === 'script.execute'
        ? (row.details?.targets as { requestedDeviceId: string }[]).map((t) => t.requestedDeviceId)
        : row.details?.deviceIds,
    ];
    expect(rows.map(scopeOf)).toEqual([
      ['script.execute_group_target', ORG_ID, { type: 'groups', groupIds: [G1, PG] },
        [{ id: G1, orgId: ORG_ID, memberCount: 2, refused: false }, { id: PG, orgId: null, memberCount: 1, refused: false }], [D1, D2]],
      ['script.execute_group_target', ORG_ID_2, { type: 'groups', groupIds: [PG] },
        [{ id: PG, orgId: null, memberCount: 1, refused: false }], [D3]],
      ['script.execute', ORG_ID, { type: 'groups', groupIds: [G1, PG] },
        [{ id: G1, orgId: ORG_ID, memberCount: 2, refused: false }, { id: PG, orgId: null, memberCount: 1, refused: false }], [D1, D2]],
      ['script.execute', ORG_ID_2, { type: 'groups', groupIds: [PG] },
        [{ id: PG, orgId: null, memberCount: 1, refused: false }], [D3]],
    ]);
    const executeStatus = auditCalls('script.execute').map((row) => [row.orgId, row.details?.admissionStatus]);
    expect(executeStatus).toEqual([[ORG_ID, 'partially_queued'], [ORG_ID_2, 'queued']]);
  });

  it('a partner-owned script: an organization none of whose devices was admitted gets its group-target row and its own script.execute row', async () => {
    resolveScriptRunTargetsMock.mockResolvedValueOnce(resolvedTwoOrgs());
    const result = admittedTwoOrgs();
    result.script = { id: SCRIPT_ID_1, name: 'Script One', orgId: null } as never;
    result.admission.status = 'partially_queued';
    result.admission.targets[2] = { requestedDeviceId: D3, admission: 'excluded', reasonCode: 'os_incompatible' } as never;
    executeScriptOnDevicesMock.mockResolvedValueOnce(result);

    await app.request(
      `/scripts/${SCRIPT_ID_1}/execute`,
      post({ target: { type: 'groups', groupIds: [PG] } }, { 'x-test-auth': 'partner-all' }),
    );

    expect(auditCalls('script.execute_group_target').map((row) => [row.orgId, row.details?.deviceIds, row.details?.outcome]))
      .toEqual([[ORG_ID, [D1, D2], 'admitted'], [ORG_ID_2, [D3], 'none_admitted']]);
    expect(auditCalls('script.execute').map((row) => [
      row.orgId,
      (row.details?.targets as { requestedDeviceId: string }[]).map((t) => t.requestedDeviceId),
      row.details?.admissionStatus,
    ])).toEqual([[ORG_ID, [D1, D2], 'queued'], [ORG_ID_2, [D3], 'rejected']]);
  });

  it("an organization-owned script: only its organization gets organization rows; the other organization's denied devices are one partner-level row", async () => {
    resolveScriptRunTargetsMock.mockResolvedValueOnce(resolvedTwoOrgs());
    const result = admittedTwoOrgs();
    result.script = { id: SCRIPT_ID_1, name: 'Script One', orgId: ORG_ID } as never;
    result.admission.status = 'partially_queued';
    result.admission.targets[2] = { requestedDeviceId: D3, admission: 'denied', reasonCode: 'script_org_mismatch' } as never;
    executeScriptOnDevicesMock.mockResolvedValueOnce(result);

    await app.request(
      `/scripts/${SCRIPT_ID_1}/execute`,
      post({ target: { type: 'groups', groupIds: [PG] } }, { 'x-test-auth': 'partner-all' }),
    );

    const groupRows = auditCalls('script.execute_group_target');
    expect(groupRows.map((row) => [row.orgId, row.details?.deviceIds, row.details?.target, row.details?.resolvedGroups, row.details?.outcome]))
      .toEqual([
        [ORG_ID, [D1, D2], { type: 'groups', groupIds: [G1, PG] },
          [{ id: G1, orgId: ORG_ID, memberCount: 2, refused: false }, { id: PG, orgId: null, memberCount: 1, refused: false }], 'admitted'],
        [null, [D3], { type: 'groups', groupIds: [PG] }, [{ id: PG, orgId: null, memberCount: 1, refused: false }], 'none_admitted'],
      ]);
    // The partner-level row carries the remainder's status, per-device refusals and count.
    expect(groupRows[1]!.details).toMatchObject({
      count: 1,
      admissionStatus: 'rejected',
      targets: [{ requestedDeviceId: D3, admission: 'denied', reasonCode: 'script_org_mismatch' }],
      requestId: REQUEST_ID,
    });
    expect(auditCalls('script.execute').map((row) => [
      row.orgId,
      (row.details?.targets as { requestedDeviceId: string }[]).map((t) => t.requestedDeviceId),
    ])).toEqual([[ORG_ID, [D1, D2]]]);
    expect(vi.mocked(writeRouteAudit).mock.calls.some(([, event]) => event.orgId === ORG_ID_2)).toBe(false);
  });

  it('records each device under the organization it was admitted in, not the one it was resolved in', async () => {
    // Resolved in ORG_ID, then moved: admission read D2 in ORG_ID_2 and dispatched it in batch-b.
    resolveScriptRunTargetsMock.mockResolvedValueOnce(resolvedTwoOrgs());
    const result = admittedTwoOrgs();
    result.deviceOrgIds = { [D1]: ORG_ID, [D2]: ORG_ID_2, [D3]: ORG_ID_2 };
    result.admission.targets[1] = { requestedDeviceId: D2, admission: 'admitted', executionId: 'exec-2', batchId: 'batch-b' };
    executeScriptOnDevicesMock.mockResolvedValueOnce(result);

    await app.request(
      `/scripts/${SCRIPT_ID_1}/execute`,
      post({ target: { type: 'groups', groupIds: [PG] } }, { 'x-test-auth': 'partner-all' }),
    );

    expect(auditCalls('script.execute_group_target').map((row) => [row.orgId, row.details?.deviceIds]))
      .toEqual([[ORG_ID, [D1]], [ORG_ID_2, [D2, D3]]]);
    expect(auditCalls('script.execute').map((row) => [
      row.orgId,
      (row.details?.targets as { requestedDeviceId: string }[]).map((t) => t.requestedDeviceId),
      row.details?.batchIds,
    ])).toEqual([[ORG_ID, [D1], ['batch-a']], [ORG_ID_2, [D2, D3], ['batch-b']]]);
  });

  it('a partner user with selected organization access gets 403 PARTNER_GROUP_TARGET_UNSUPPORTED naming the requirement', async () => {
    resolveScriptRunTargetsMock.mockResolvedValueOnce(REJECTED_PARTNER_REFUSAL);

    const res = await app.request(
      `/scripts/${SCRIPT_ID_1}/execute`,
      post({ target: { type: 'groups', groupIds: [PG] } }, { 'x-test-auth': 'partner-selected' }),
    );

    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'PARTNER_GROUP_TARGET_UNSUPPORTED', groupIds: [PG] });
    expect(resolveScriptRunTargetsMock).toHaveBeenCalledWith(expect.objectContaining({
      partnerGroups: { kind: 'denied', error: expect.stringContaining('access to all organizations') },
    }));
    expect(executeScriptOnDevicesMock).not.toHaveBeenCalled();
    // The rejected request's own row: no organization; the writer attributes it to the caller's partner.
    expect(auditCalls('script.execute_group_target')).toEqual([
      expect.objectContaining({ orgId: null, result: 'failure', details: expect.objectContaining({ code: 'PARTNER_GROUP_TARGET_UNSUPPORTED' }) }),
    ]);
  });

  it('a partner user with access to every organization but a site list is denied the partner-group option', async () => {
    resolveScriptRunTargetsMock.mockResolvedValueOnce(REJECTED_PARTNER_REFUSAL);

    const res = await app.request(
      `/scripts/${SCRIPT_ID_1}/execute`,
      post({ target: { type: 'groups', groupIds: [PG] } }, { 'x-test-auth': 'partner-all', 'x-site-restricted': 'true' }),
    );

    expect(res.status).toBe(403);
    expect(resolveScriptRunTargetsMock).toHaveBeenCalledWith(expect.objectContaining({
      partnerGroups: { kind: 'denied', error: expect.stringContaining('sites') },
    }));
  });

  it('an organization user and a system caller get no partner-group option (today\'s refusal)', async () => {
    for (const headers of [{}, { 'x-test-auth': 'system' }] as Record<string, string>[]) {
      resolveScriptRunTargetsMock.mockResolvedValueOnce({
        ok: false, status: 400, code: 'PARTNER_GROUP_TARGET_UNSUPPORTED', error: 'refused', groupIds: [PG],
      });
      const res = await app.request(`/scripts/${SCRIPT_ID_1}/execute`, post({ target: { type: 'groups', groupIds: [PG] } }, headers));
      expect(res.status).toBe(400);
    }
    expect(resolveScriptRunTargetsMock).toHaveBeenCalledTimes(2);
    for (const [input] of resolveScriptRunTargetsMock.mock.calls) {
      expect(input.partnerGroups).toBeUndefined();
    }
  });

  it('a rejected partner-group request (over the cap) is one row against no organization', async () => {
    resolveScriptRunTargetsMock.mockResolvedValueOnce({
      ok: false, status: 400, code: 'TOO_MANY_TARGETS', error: 'too many', count: 501,
      perGroupCounts: [{ id: PG, memberCount: 501 }],
      resolvedGroups: [{ id: PG, orgId: null, memberCount: 501, refused: false }],
    });

    const res = await app.request(
      `/scripts/${SCRIPT_ID_1}/execute`,
      post({ target: { type: 'groups', groupIds: [PG] } }, { 'x-test-auth': 'partner-all' }),
    );

    expect(res.status).toBe(400);
    expect(auditCalls('script.execute_group_target')).toEqual([
      expect.objectContaining({ orgId: null, details: expect.objectContaining({ code: 'TOO_MANY_TARGETS', count: 501 }) }),
    ]);
  });
});
