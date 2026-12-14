import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';
import { scriptRoutes } from './scripts';

// POST /scripts/:id/execute — which audit rows a run writes, and under which
// organization. A run whose devices or groups sit in more than one
// organization is recorded once per organization; a single-organization run
// writes exactly the rows it always did. Mock setup mirrors
// scripts.execute.groupTarget.test.ts.

const SCRIPT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ORG_A = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const ORG_B = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const REQUEST_ID = 'abababab-abab-4bab-8bab-abababababab';
const G_A = '99999999-9999-4999-8999-999999999991';
const G_B = '99999999-9999-4999-8999-999999999992';
const PG = '99999999-9999-4999-8999-999999999993';
const D1 = '11111111-1111-4111-8111-111111111111';
const D2 = '22222222-2222-4222-8222-222222222222';
const D3 = '33333333-3333-4333-8333-333333333333';
const D9 = '99999999-1111-4111-8111-111111111119';

vi.mock('../services', () => ({}));

const { executeScriptOnDevicesMock, resolveScriptRunTargetsMock } = vi.hoisted(() => ({
  executeScriptOnDevicesMock: vi.fn(),
  resolveScriptRunTargetsMock: vi.fn(),
}));

vi.mock('../services/scriptExecution', () => ({
  executeScriptOnDevices: executeScriptOnDevicesMock,
}));

vi.mock('../services/scriptRunTargets', async (importOriginal) => ({
  scriptRunPartnerGroupAccess: (await importOriginal<typeof import('../services/scriptRunTargets')>()).scriptRunPartnerGroupAccess,
  resolveScriptRunTargets: resolveScriptRunTargetsMock,
}));

vi.mock('../services/automationActionResults', () => ({
  applyAutomationActionTerminal: vi.fn().mockResolvedValue(true),
}));

vi.mock('../services/scriptCancellation', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/scriptCancellation')>();
  return {
    MAX_GRACE_SECONDS: actual.MAX_GRACE_SECONDS,
    clampGraceSeconds: actual.clampGraceSeconds,
    cancelScriptExecution: vi.fn(),
    deliverCancelCommand: vi.fn(),
  };
});

vi.mock('../services/scriptVersions', () => ({
  cutScriptVersion: vi.fn(),
}));

vi.mock('../services/auditEvents', () => ({
  requestLikeFromSnapshot: vi.fn(() => ({ req: { header: () => undefined } })),
  writeRouteAudit: vi.fn(),
}));

vi.mock('../db', () => {
  const db: any = {
    select: vi.fn(() => ({ from: vi.fn(() => ({ where: vi.fn(() => ({ limit: vi.fn(() => Promise.resolve([])) })) })) })),
    insert: vi.fn(() => ({ values: vi.fn(() => ({ returning: vi.fn(() => Promise.resolve([])) })) })),
    update: vi.fn(() => ({ set: vi.fn(() => ({ where: vi.fn(() => ({ returning: vi.fn(() => Promise.resolve([])) })) })) })),
    delete: vi.fn(() => ({ where: vi.fn(() => Promise.resolve()) })),
    transaction: vi.fn((fn: (tx: any) => unknown) => fn(db)),
  };
  return {
    db,
    runOutsideDbContext: vi.fn((fn: () => any) => fn()),
    withSystemDbAccessContext: vi.fn(async (fn: () => any) => fn()),
  };
});

vi.mock('../db/schema', () => ({
  scripts: { id: 'scripts.id', updatedAt: 'scripts.updatedAt', orgId: 'scripts.orgId', partnerId: 'scripts.partnerId', name: 'scripts.name', deletedAt: 'scripts.deletedAt' },
  scriptTags: { id: 'stg.id', name: 'stg.name', orgId: 'stg.orgId', partnerId: 'stg.partnerId' },
  scriptToTags: { scriptId: 'stt.scriptId', tagId: 'stt.tagId' },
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
  tenantVariables: {
    id: 'tv.id', key: 'tv.key', value: 'tv.value', isSecret: 'tv.isSecret', version: 'tv.version', orgId: 'tv.orgId', partnerId: 'tv.partnerId',
  },
  discoveredAssetTypeEnum: { enumValues: ['workstation', 'server', 'printer', 'unknown'] },
}));

vi.mock('../middleware/auth', () => ({
  authMiddleware: vi.fn((c: any, next: any) => {
    // `x-test-auth`: `partner-all`, a partner user with access to every
    // organization; `partner-with-org`, the same with an organization on the
    // token; `system`, system scope. Default: an organization user of ORG_A.
    const testAuth = c.req.header('x-test-auth');
    if (testAuth === 'partner-all' || testAuth === 'partner-with-org' || testAuth === 'system') {
      c.set('auth', {
        user: { id: 'user-123', email: 'test@example.com', name: 'Test User' },
        scope: testAuth === 'system' ? 'system' : 'partner',
        partnerId: testAuth === 'system' ? null : 'ffffffff-ffff-4fff-8fff-ffffffffffff',
        partnerOrgAccess: testAuth === 'system' ? null : 'all',
        orgId: testAuth === 'partner-with-org' ? ORG_A : null,
        accessibleOrgIds: testAuth === 'system' ? null : [ORG_A, ORG_B],
        canAccessOrg: () => true,
      });
      return next();
    }
    c.set('auth', {
      user: { id: 'user-123', email: 'test@example.com', name: 'Test User' },
      scope: 'organization',
      partnerId: null,
      orgId: ORG_A,
      accessibleOrgIds: [ORG_A],
      canAccessOrg: (orgId: string) => orgId === ORG_A,
    });
    return next();
  }),
  requireScope: vi.fn(() => async (_c: any, next: any) => next()),
  requirePermission: vi.fn(() => async (_c: any, next: any) => next()),
  requireMfa: vi.fn(() => async (_c: any, next: any) => next()),
  withAuthDbAccessContext: vi.fn((_auth: unknown, fn: () => Promise<unknown>) => fn()),
}));

import { writeRouteAudit } from '../services/auditEvents';

type Target = {
  requestedDeviceId: string;
  admission: 'admitted' | 'denied' | 'excluded' | 'suppressed';
  reasonCode?: string;
  executionId?: string;
  commandId?: string;
  batchId?: string;
};

const ok = (target: string, batchId?: string): Target => ({
  requestedDeviceId: target,
  admission: 'admitted',
  executionId: `exec-${target.slice(0, 4)}`,
  commandId: `cmd-${target.slice(0, 4)}`,
  ...(batchId ? { batchId } : {}),
});
const denied = (target: string, reasonCode: string): Target => ({ requestedDeviceId: target, admission: 'denied', reasonCode });
const excluded = (target: string, reasonCode: string): Target => ({ requestedDeviceId: target, admission: 'excluded', reasonCode });

function execution(input: {
  targets: Target[];
  deviceOrgIds: Record<string, string>;
  scriptOrgId?: string | null;
  auditOrgId: string | null;
}) {
  const admittedCount = input.targets.filter((t) => t.admission === 'admitted').length;
  return {
    ok: true,
    admission: {
      requestId: REQUEST_ID,
      status: admittedCount === 0 ? 'rejected' : admittedCount === input.targets.length ? 'queued' : 'partially_queued',
      targets: input.targets,
    },
    script: { id: SCRIPT_ID, name: 'Collect logs', orgId: input.scriptOrgId ?? null },
    auditOrgId: input.auditOrgId,
    deviceOrgIds: input.deviceOrgIds,
    triggerType: 'manual',
    runAs: 'system',
    ignoredParameters: [],
  };
}

const group = (id: string, orgId: string | null, memberCount: number) => ({ id, orgId, memberCount, refused: false });
/** The organization the resolver read each device in: D1, D2 in ORG_A; D3 in ORG_B. */
const resolvedIn = (deviceIds: string[]) =>
  Object.fromEntries(deviceIds.map((id) => [id, id === D3 ? ORG_B : ORG_A])) as Record<string, string>;

const post = (body: unknown, headers: Record<string, string> = {}) => ({
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token', ...headers },
  body: JSON.stringify(body),
});

const events = () => vi.mocked(writeRouteAudit).mock.calls.map(([, event]) => event);
const rowsOf = (action: string) => events().filter((event) => event.action === action);
const targetIds = (event: { details?: Record<string, unknown> }) =>
  (event.details?.targets as Target[]).map((t) => t.requestedDeviceId);

/** Every id that names a device or group of `orgId` must appear only in rows under `orgId` or no organization. */
function expectNoRowUnderOrgNames(orgId: string, foreignIds: string[]) {
  for (const event of events().filter((e) => e.orgId === orgId)) {
    const serialized = JSON.stringify(event.details ?? {});
    for (const foreign of foreignIds) expect(serialized).not.toContain(foreign);
  }
}

describe('POST /scripts/:id/execute — audit rows per organization', () => {
  let app: Hono;

  beforeEach(() => {
    vi.clearAllMocks();
    resolveScriptRunTargetsMock.mockReset();
    executeScriptOnDevicesMock.mockReset();
    app = new Hono();
    app.route('/scripts', scriptRoutes);
  });

  // #13624 — a requester the delivery check would refuse for every device.
  describe('a run refused for the requester\'s authority', () => {
    it('answers 403 with the stable code and writes no script.execute row', async () => {
      executeScriptOnDevicesMock.mockResolvedValueOnce({
        ok: false,
        status: 403,
        code: 'REQUESTER_NO_SCRIPT_AUTHORITY',
        error: 'Your account has no partner or organization membership that lets it run scripts on this device.',
      });

      const res = await app.request(`/scripts/${SCRIPT_ID}/execute`, post({ deviceIds: [D1] }));

      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({
        code: 'REQUESTER_NO_SCRIPT_AUTHORITY',
        error: 'Your account has no partner or organization membership that lets it run scripts on this device.',
      });
      expect(rowsOf('script.execute')).toEqual([]);
    });

    it('records a group-target run\'s rejection under that code', async () => {
      resolveScriptRunTargetsMock.mockResolvedValueOnce({
        ok: true,
        deviceIds: [D1],
        resolvedDeviceOrgIds: resolvedIn([D1]),
        warnings: [],
        resolvedGroups: [group(G_A, ORG_A, 1)],
      });
      executeScriptOnDevicesMock.mockResolvedValueOnce({
        ok: false,
        status: 403,
        code: 'REQUESTER_NO_SCRIPT_AUTHORITY',
        error: 'no authority',
      });

      const res = await app.request(`/scripts/${SCRIPT_ID}/execute`, post({ target: { type: 'groups', groupIds: [G_A] } }));

      expect(res.status).toBe(403);
      expect(events().map((e) => [e.action, e.details?.outcome, e.details?.code]))
        .toEqual([['script.execute_group_target', 'rejected', 'REQUESTER_NO_SCRIPT_AUTHORITY']]);
    });
  });

  describe('single-organization runs write the rows they always did', () => {
    it('a device-id run: one script.execute row under the organization, exact details', async () => {
      executeScriptOnDevicesMock.mockResolvedValueOnce(execution({
        targets: [ok(D1, 'batch-a'), ok(D2, 'batch-a')],
        deviceOrgIds: { [D1]: ORG_A, [D2]: ORG_A },
        auditOrgId: ORG_A,
      }));

      const res = await app.request(`/scripts/${SCRIPT_ID}/execute`, post({ deviceIds: [D1, D2] }));

      expect(res.status).toBe(201);
      expect(events()).toEqual([{
        orgId: ORG_A,
        action: 'script.execute',
        resourceType: 'script',
        resourceId: SCRIPT_ID,
        resourceName: 'Collect logs',
        details: {
          requestId: REQUEST_ID,
          admissionStatus: 'queued',
          targets: [ok(D1, 'batch-a'), ok(D2, 'batch-a')],
          batchIds: ['batch-a'],
          triggerType: 'manual',
          runAs: 'system',
          ignoredParameterKeys: [],
        },
      }]);
    });

    it('a device-id run keeps an id admission did not find on its one row', async () => {
      executeScriptOnDevicesMock.mockResolvedValueOnce(execution({
        targets: [ok(D1), denied(D9, 'not_found_or_inaccessible')],
        deviceOrgIds: { [D1]: ORG_A },
        auditOrgId: ORG_A,
      }));

      await app.request(`/scripts/${SCRIPT_ID}/execute`, post({ deviceIds: [D1, D9] }));

      expect(events().map((e) => [e.action, e.orgId, targetIds(e), e.details?.admissionStatus]))
        .toEqual([['script.execute', ORG_A, [D1, D9], 'partially_queued']]);
    });

    it('a partner-owned script on one organization with nothing executable keeps its row against no organization', async () => {
      resolveScriptRunTargetsMock.mockResolvedValueOnce({
        ok: true,
        deviceIds: [D1],
        resolvedDeviceOrgIds: resolvedIn([D1]),
        warnings: [],
        resolvedGroups: [group(G_A, ORG_A, 1)],
      });
      executeScriptOnDevicesMock.mockResolvedValueOnce(execution({
        targets: [excluded(D1, 'os_incompatible')],
        deviceOrgIds: { [D1]: ORG_A },
        auditOrgId: null,
      }));

      await app.request(
        `/scripts/${SCRIPT_ID}/execute`,
        post({ target: { type: 'groups', groupIds: [G_A] } }, { 'x-test-auth': 'partner-all' }),
      );

      expect(events().map((e) => [e.action, e.orgId, e.details?.deviceIds, e.details?.outcome]))
        .toEqual([['script.execute_group_target', null, [D1], 'none_admitted']]);
    });

    it('an organization-group run with a device admission did not find: one group-target row and one script.execute row, exact details', async () => {
      resolveScriptRunTargetsMock.mockResolvedValueOnce({
        ok: true,
        deviceIds: [D1, D2],
        resolvedDeviceOrgIds: resolvedIn([D1, D2]),
        warnings: [],
        resolvedGroups: [group(G_A, ORG_A, 2)],
      });
      executeScriptOnDevicesMock.mockResolvedValueOnce(execution({
        targets: [ok(D1, 'batch-a'), denied(D2, 'not_found_or_inaccessible')],
        deviceOrgIds: { [D1]: ORG_A },
        auditOrgId: ORG_A,
      }));

      await app.request(`/scripts/${SCRIPT_ID}/execute`, post({ target: { type: 'groups', groupIds: [G_A] } }));

      expect(events()).toEqual([
        {
          orgId: ORG_A,
          action: 'script.execute_group_target',
          resourceType: 'script',
          resourceId: SCRIPT_ID,
          resourceName: 'Collect logs',
          result: 'success',
          details: {
            target: { type: 'groups', groupIds: [G_A] },
            resolvedGroups: [group(G_A, ORG_A, 2)],
            deviceIds: [D1, D2],
            count: 2,
            outcome: 'admitted',
            requestId: REQUEST_ID,
          },
        },
        {
          orgId: ORG_A,
          action: 'script.execute',
          resourceType: 'script',
          resourceId: SCRIPT_ID,
          resourceName: 'Collect logs',
          details: {
            requestId: REQUEST_ID,
            admissionStatus: 'partially_queued',
            targets: [ok(D1, 'batch-a'), denied(D2, 'not_found_or_inaccessible')],
            batchIds: ['batch-a'],
            triggerType: 'manual',
            runAs: 'system',
            ignoredParameterKeys: [],
            target: { type: 'groups', groupIds: [G_A] },
            resolvedGroups: [group(G_A, ORG_A, 2)],
          },
        },
      ]);
    });

    it('an organization-group run: one group-target row and one script.execute row, exact details', async () => {
      resolveScriptRunTargetsMock.mockResolvedValueOnce({
        ok: true,
        deviceIds: [D1, D2],
        resolvedDeviceOrgIds: resolvedIn([D1, D2]),
        warnings: [],
        resolvedGroups: [group(G_A, ORG_A, 2)],
      });
      executeScriptOnDevicesMock.mockResolvedValueOnce(execution({
        targets: [ok(D1, 'batch-a'), excluded(D2, 'os_incompatible')],
        deviceOrgIds: { [D1]: ORG_A, [D2]: ORG_A },
        auditOrgId: ORG_A,
      }));

      await app.request(`/scripts/${SCRIPT_ID}/execute`, post({ target: { type: 'groups', groupIds: [G_A] } }));

      expect(events()).toEqual([
        {
          orgId: ORG_A,
          action: 'script.execute_group_target',
          resourceType: 'script',
          resourceId: SCRIPT_ID,
          resourceName: 'Collect logs',
          result: 'success',
          details: {
            target: { type: 'groups', groupIds: [G_A] },
            resolvedGroups: [group(G_A, ORG_A, 2)],
            deviceIds: [D1, D2],
            count: 2,
            outcome: 'admitted',
            requestId: REQUEST_ID,
          },
        },
        {
          orgId: ORG_A,
          action: 'script.execute',
          resourceType: 'script',
          resourceId: SCRIPT_ID,
          resourceName: 'Collect logs',
          details: {
            requestId: REQUEST_ID,
            admissionStatus: 'partially_queued',
            targets: [ok(D1, 'batch-a'), excluded(D2, 'os_incompatible')],
            batchIds: ['batch-a'],
            triggerType: 'manual',
            runAs: 'system',
            ignoredParameterKeys: [],
            target: { type: 'groups', groupIds: [G_A] },
            resolvedGroups: [group(G_A, ORG_A, 2)],
          },
        },
      ]);
    });
  });

  describe('runs across organizations are recorded per organization', () => {
    it('a device-id run with a partner-owned script: one script.execute row per organization, each with only its targets', async () => {
      executeScriptOnDevicesMock.mockResolvedValueOnce(execution({
        targets: [ok(D1, 'batch-a'), ok(D3, 'batch-b'), ok(D2, 'batch-a')],
        deviceOrgIds: { [D1]: ORG_A, [D2]: ORG_A, [D3]: ORG_B },
        auditOrgId: ORG_A,
      }));

      const res = await app.request(
        `/scripts/${SCRIPT_ID}/execute`,
        post({ deviceIds: [D1, D3, D2] }, { 'x-test-auth': 'partner-all' }),
      );

      expect(res.status).toBe(201);
      // The response is the whole run, unchanged.
      expect(await res.json()).toEqual(execution({
        targets: [ok(D1, 'batch-a'), ok(D3, 'batch-b'), ok(D2, 'batch-a')],
        deviceOrgIds: {},
        auditOrgId: null,
      }).admission);
      expect(rowsOf('script.execute').map((e) => [e.orgId, targetIds(e), e.details?.batchIds, e.details?.admissionStatus, e.details?.requestId]))
        .toEqual([
          [ORG_A, [D1, D2], ['batch-a'], 'queued', REQUEST_ID],
          [ORG_B, [D3], ['batch-b'], 'queued', REQUEST_ID],
        ]);
      expect(rowsOf('script.execute_group_target')).toHaveLength(0);
      expect(rowsOf('script.execute')[0]!.details).not.toHaveProperty('target');
      expectNoRowUnderOrgNames(ORG_A, [D3, 'batch-b']);
      expectNoRowUnderOrgNames(ORG_B, [D1, D2, 'batch-a']);
    });

    it('a device-id run where one organization had nothing admitted still records that organization under itself', async () => {
      executeScriptOnDevicesMock.mockResolvedValueOnce(execution({
        targets: [ok(D1, 'batch-a'), excluded(D3, 'os_incompatible')],
        deviceOrgIds: { [D1]: ORG_A, [D3]: ORG_B },
        auditOrgId: ORG_A,
      }));

      await app.request(`/scripts/${SCRIPT_ID}/execute`, post({ deviceIds: [D1, D3] }, { 'x-test-auth': 'partner-all' }));

      expect(rowsOf('script.execute').map((e) => [e.orgId, targetIds(e), e.details?.batchIds, e.details?.admissionStatus]))
        .toEqual([
          [ORG_A, [D1], ['batch-a'], 'queued'],
          [ORG_B, [D3], [], 'rejected'],
        ]);
      expectNoRowUnderOrgNames(ORG_A, [D3]);
    });

    it('a device-id run that admitted nothing writes no row, as before', async () => {
      executeScriptOnDevicesMock.mockResolvedValueOnce(execution({
        targets: [excluded(D1, 'os_incompatible'), excluded(D3, 'os_incompatible')],
        deviceOrgIds: { [D1]: ORG_A, [D3]: ORG_B },
        auditOrgId: null,
      }));

      await app.request(`/scripts/${SCRIPT_ID}/execute`, post({ deviceIds: [D1, D3] }, { 'x-test-auth': 'partner-all' }));

      expect(events()).toEqual([]);
    });

    it('an organization-group run: group-target and script.execute rows per organization, each with its own groups and counts', async () => {
      resolveScriptRunTargetsMock.mockResolvedValueOnce({
        ok: true,
        deviceIds: [D1, D2, D3],
        resolvedDeviceOrgIds: resolvedIn([D1, D2, D3]),
        warnings: [],
        resolvedGroups: [group(G_A, ORG_A, 2), group(G_B, ORG_B, 1)],
      });
      executeScriptOnDevicesMock.mockResolvedValueOnce(execution({
        targets: [ok(D1, 'batch-a'), ok(D2, 'batch-a'), ok(D3, 'batch-b')],
        deviceOrgIds: { [D1]: ORG_A, [D2]: ORG_A, [D3]: ORG_B },
        auditOrgId: ORG_A,
      }));

      await app.request(
        `/scripts/${SCRIPT_ID}/execute`,
        post({ target: { type: 'groups', groupIds: [G_A, G_B] } }, { 'x-test-auth': 'partner-all' }),
      );

      expect(rowsOf('script.execute_group_target').map((e) => [
        e.orgId, e.details?.target, e.details?.resolvedGroups, e.details?.deviceIds, e.details?.count, e.details?.requestId,
      ])).toEqual([
        [ORG_A, { type: 'groups', groupIds: [G_A] }, [group(G_A, ORG_A, 2)], [D1, D2], 2, REQUEST_ID],
        [ORG_B, { type: 'groups', groupIds: [G_B] }, [group(G_B, ORG_B, 1)], [D3], 1, REQUEST_ID],
      ]);
      expect(rowsOf('script.execute').map((e) => [
        e.orgId, e.details?.target, e.details?.resolvedGroups, targetIds(e), e.details?.batchIds,
      ])).toEqual([
        [ORG_A, { type: 'groups', groupIds: [G_A] }, [group(G_A, ORG_A, 2)], [D1, D2], ['batch-a']],
        [ORG_B, { type: 'groups', groupIds: [G_B] }, [group(G_B, ORG_B, 1)], [D3], ['batch-b']],
      ]);
      expectNoRowUnderOrgNames(ORG_A, [D3, G_B, ORG_B]);
      expectNoRowUnderOrgNames(ORG_B, [D1, D2, G_A, ORG_A]);
    });

    it('an organization group with no device in the run is named on the row against no organization, not under another organization', async () => {
      resolveScriptRunTargetsMock.mockResolvedValueOnce({
        ok: true,
        deviceIds: [D1],
        resolvedDeviceOrgIds: resolvedIn([D1]),
        warnings: [],
        resolvedGroups: [group(G_A, ORG_A, 1), group(G_B, ORG_B, 0)],
      });
      executeScriptOnDevicesMock.mockResolvedValueOnce(execution({
        targets: [ok(D1, 'batch-a')],
        deviceOrgIds: { [D1]: ORG_A },
        auditOrgId: ORG_A,
      }));

      await app.request(
        `/scripts/${SCRIPT_ID}/execute`,
        post({ target: { type: 'groups', groupIds: [G_A, G_B] } }, { 'x-test-auth': 'partner-all' }),
      );

      expect(rowsOf('script.execute_group_target').map((e) => [e.orgId, e.details?.resolvedGroups, e.details?.deviceIds]))
        .toEqual([
          [ORG_A, [group(G_A, ORG_A, 1)], [D1]],
          [null, [group(G_B, ORG_B, 0)], []],
        ]);
      expect(rowsOf('script.execute').map((e) => e.orgId)).toEqual([ORG_A]);
      expectNoRowUnderOrgNames(ORG_A, [G_B, ORG_B]);
    });

    it('ids admission did not find on a multi-organization run go to the row against no organization', async () => {
      executeScriptOnDevicesMock.mockResolvedValueOnce(execution({
        targets: [ok(D1, 'batch-a'), denied(D9, 'not_found_or_inaccessible'), ok(D3, 'batch-b')],
        deviceOrgIds: { [D1]: ORG_A, [D3]: ORG_B },
        auditOrgId: ORG_A,
      }));

      await app.request(`/scripts/${SCRIPT_ID}/execute`, post({ deviceIds: [D1, D9, D3] }, { 'x-test-auth': 'partner-all' }));

      expect(rowsOf('script.execute').map((e) => [e.orgId, targetIds(e), e.details?.admissionStatus, e.details?.requestId]))
        .toEqual([
          [ORG_A, [D1], 'queued', REQUEST_ID],
          [ORG_B, [D3], 'queued', REQUEST_ID],
          [null, [D9], 'rejected', REQUEST_ID],
        ]);
      expectNoRowUnderOrgNames(ORG_A, [D9]);
      expectNoRowUnderOrgNames(ORG_B, [D9]);
    });
  });

  describe("an organization-owned script: only the script's organization gets rows", () => {
    it("device-id run: the other organization's denied devices are one script.execute row against no organization", async () => {
      executeScriptOnDevicesMock.mockResolvedValueOnce(execution({
        targets: [ok(D1, 'batch-a'), denied(D3, 'script_org_mismatch')],
        deviceOrgIds: { [D1]: ORG_A, [D3]: ORG_B },
        scriptOrgId: ORG_A,
        auditOrgId: ORG_A,
      }));

      await app.request(`/scripts/${SCRIPT_ID}/execute`, post({ deviceIds: [D1, D3] }, { 'x-test-auth': 'partner-all' }));

      expect(rowsOf('script.execute').map((e) => [e.orgId, targetIds(e), e.details?.admissionStatus, e.details?.batchIds]))
        .toEqual([
          [ORG_A, [D1], 'queued', ['batch-a']],
          [null, [D3], 'rejected', []],
        ]);
      expect(events().some((e) => e.orgId === ORG_B)).toBe(false);
      expectNoRowUnderOrgNames(ORG_A, [D3]);
    });

    it("group run: the other organization's groups and devices are one group-target row against no organization", async () => {
      resolveScriptRunTargetsMock.mockResolvedValueOnce({
        ok: true,
        deviceIds: [D1, D3],
        resolvedDeviceOrgIds: resolvedIn([D1, D3]),
        warnings: [],
        resolvedGroups: [group(G_A, ORG_A, 1), group(G_B, ORG_B, 1)],
      });
      executeScriptOnDevicesMock.mockResolvedValueOnce(execution({
        targets: [ok(D1, 'batch-a'), denied(D3, 'script_org_mismatch')],
        deviceOrgIds: { [D1]: ORG_A, [D3]: ORG_B },
        scriptOrgId: ORG_A,
        auditOrgId: ORG_A,
      }));

      await app.request(
        `/scripts/${SCRIPT_ID}/execute`,
        post({ target: { type: 'groups', groupIds: [G_A, G_B] } }, { 'x-test-auth': 'partner-all' }),
      );

      expect(rowsOf('script.execute_group_target').map((e) => [e.orgId, e.details?.resolvedGroups, e.details?.deviceIds, e.details?.outcome]))
        .toEqual([
          [ORG_A, [group(G_A, ORG_A, 1)], [D1], 'admitted'],
          [null, [group(G_B, ORG_B, 1)], [D3], 'none_admitted'],
        ]);
      expect(rowsOf('script.execute_group_target')[1]!.details).toMatchObject({
        admissionStatus: 'rejected',
        targets: [denied(D3, 'script_org_mismatch')],
      });
      expect(rowsOf('script.execute').map((e) => [e.orgId, targetIds(e)])).toEqual([[ORG_A, [D1]]]);
      expect(events().some((e) => e.orgId === ORG_B)).toBe(false);
      expectNoRowUnderOrgNames(ORG_A, [D3, G_B, ORG_B]);
    });

    it("group run: a device of the other organization that admission did not find is on the row against no organization only", async () => {
      resolveScriptRunTargetsMock.mockResolvedValueOnce({
        ok: true,
        deviceIds: [D1, D3],
        resolvedDeviceOrgIds: resolvedIn([D1, D3]),
        warnings: [],
        resolvedGroups: [group(G_A, ORG_A, 1), group(G_B, ORG_B, 1)],
      });
      executeScriptOnDevicesMock.mockResolvedValueOnce(execution({
        targets: [ok(D1, 'batch-a'), denied(D3, 'not_found_or_inaccessible')],
        deviceOrgIds: { [D1]: ORG_A },
        scriptOrgId: ORG_A,
        auditOrgId: ORG_A,
      }));

      await app.request(
        `/scripts/${SCRIPT_ID}/execute`,
        post({ target: { type: 'groups', groupIds: [G_A, G_B] } }, { 'x-test-auth': 'partner-all' }),
      );

      const naming = (id: string) => events().filter((e) => JSON.stringify(e.details ?? {}).includes(id)).map((e) => [e.action, e.orgId]);
      expect(naming(D3)).toEqual([['script.execute_group_target', null]]);
      expect(rowsOf('script.execute_group_target')[1]!.details).toMatchObject({
        deviceIds: [D3],
        targets: [denied(D3, 'not_found_or_inaccessible')],
      });
      expect(events().some((e) => e.orgId === ORG_B)).toBe(false);
      expectNoRowUnderOrgNames(ORG_A, [D3, G_B]);
    });

    it('a run only on another organization writes nothing under that organization', async () => {
      resolveScriptRunTargetsMock.mockResolvedValueOnce({
        ok: true,
        deviceIds: [D3],
        resolvedDeviceOrgIds: resolvedIn([D3]),
        warnings: [],
        resolvedGroups: [group(G_B, ORG_B, 1)],
      });
      executeScriptOnDevicesMock.mockResolvedValueOnce(execution({
        targets: [denied(D3, 'script_org_mismatch')],
        deviceOrgIds: { [D3]: ORG_B },
        scriptOrgId: ORG_A,
        auditOrgId: ORG_A,
      }));

      await app.request(
        `/scripts/${SCRIPT_ID}/execute`,
        post({ target: { type: 'groups', groupIds: [G_B] } }, { 'x-test-auth': 'partner-all' }),
      );

      expect(events().map((e) => [e.action, e.orgId, e.details?.deviceIds])).toEqual([
        ['script.execute_group_target', null, [D3]],
      ]);
    });
  });

  describe('rejected requests', () => {
    it('a rejection whose groups span organizations is one row against no organization', async () => {
      resolveScriptRunTargetsMock.mockResolvedValueOnce({
        ok: false, status: 400, code: 'TOO_MANY_TARGETS', error: 'too many', count: 501,
        perGroupCounts: [{ id: G_A, memberCount: 300 }, { id: G_B, memberCount: 201 }],
        resolvedGroups: [group(G_A, ORG_A, 300), group(G_B, ORG_B, 201)],
      });

      await app.request(
        `/scripts/${SCRIPT_ID}/execute`,
        post({ target: { type: 'groups', groupIds: [G_A, G_B] } }, { 'x-test-auth': 'partner-all' }),
      );

      expect(events().map((e) => [e.action, e.orgId, e.details?.code])).toEqual([
        ['script.execute_group_target', null, 'TOO_MANY_TARGETS'],
      ]);
    });

    it('a script-not-found on groups spanning organizations is one row against no organization', async () => {
      resolveScriptRunTargetsMock.mockResolvedValueOnce({
        ok: true,
        deviceIds: [D1, D3],
        resolvedDeviceOrgIds: resolvedIn([D1, D3]),
        warnings: [],
        resolvedGroups: [group(G_A, ORG_A, 1), group(G_B, ORG_B, 1)],
      });
      executeScriptOnDevicesMock.mockResolvedValueOnce({ ok: false, status: 404, error: 'Script not found' });

      await app.request(
        `/scripts/${SCRIPT_ID}/execute`,
        post({ target: { type: 'groups', groupIds: [G_A, G_B] } }, { 'x-test-auth': 'partner-all' }),
      );

      expect(events().map((e) => [e.action, e.orgId, e.details?.code, e.details?.deviceIds])).toEqual([
        ['script.execute_group_target', null, 'SCRIPT_NOT_FOUND', [D1, D3]],
      ]);
    });

    it('a rejection on one organization stays under that organization', async () => {
      resolveScriptRunTargetsMock.mockResolvedValueOnce({
        ok: false, status: 400, code: 'NO_TARGETS', error: 'no members', count: 0, warnings: [],
        resolvedGroups: [group(G_A, ORG_A, 0)],
      });

      await app.request(`/scripts/${SCRIPT_ID}/execute`, post({ target: { type: 'groups', groupIds: [G_A] } }));

      expect(events().map((e) => [e.action, e.orgId, e.details?.code])).toEqual([
        ['script.execute_group_target', ORG_A, 'NO_TARGETS'],
      ]);
    });
  });

  it('a partner-group run on one organization is still split by organization (unchanged)', async () => {
    resolveScriptRunTargetsMock.mockResolvedValueOnce({
      ok: true,
      deviceIds: [D1],
      resolvedDeviceOrgIds: resolvedIn([D1]),
      warnings: [],
      resolvedGroups: [group(PG, null, 1)],
      byOrg: { [ORG_A]: { deviceIds: [D1], resolvedGroups: [group(PG, null, 1)] } },
    });
    executeScriptOnDevicesMock.mockResolvedValueOnce(execution({
      targets: [excluded(D1, 'os_incompatible')],
      deviceOrgIds: { [D1]: ORG_A },
      auditOrgId: null,
    }));

    await app.request(
      `/scripts/${SCRIPT_ID}/execute`,
      post({ target: { type: 'groups', groupIds: [PG] } }, { 'x-test-auth': 'partner-all' }),
    );

    expect(events().map((e) => [e.action, e.orgId, e.details?.target, e.details?.deviceIds, e.details?.outcome])).toEqual([
      ['script.execute_group_target', ORG_A, { type: 'groups', groupIds: [PG] }, [D1], 'none_admitted'],
    ]);
  });

  describe('every organization of a split run keeps its own per-device results', () => {
    it("an organization-group run: an organization with nothing admitted gets its own script.execute row with its results", async () => {
      resolveScriptRunTargetsMock.mockResolvedValueOnce({
        ok: true,
        deviceIds: [D1, D3],
        resolvedDeviceOrgIds: resolvedIn([D1, D3]),
        warnings: [],
        resolvedGroups: [group(G_A, ORG_A, 1), group(G_B, ORG_B, 1)],
      });
      executeScriptOnDevicesMock.mockResolvedValueOnce(execution({
        targets: [ok(D1, 'batch-a'), { ...excluded(D3, 'send_failed'), batchId: 'batch-b' }],
        deviceOrgIds: { [D1]: ORG_A, [D3]: ORG_B },
        auditOrgId: ORG_A,
      }));

      await app.request(
        `/scripts/${SCRIPT_ID}/execute`,
        post({ target: { type: 'groups', groupIds: [G_A, G_B] } }, { 'x-test-auth': 'partner-all' }),
      );

      expect(rowsOf('script.execute').map((e) => [e.orgId, e.details?.targets, e.details?.batchIds, e.details?.admissionStatus]))
        .toEqual([
          [ORG_A, [ok(D1, 'batch-a')], ['batch-a'], 'queued'],
          [ORG_B, [{ ...excluded(D3, 'send_failed'), batchId: 'batch-b' }], ['batch-b'], 'rejected'],
        ]);
      expectNoRowUnderOrgNames(ORG_A, [D3, 'send_failed', 'batch-b']);
    });

    it('a group run: a device admission did not find stays under the organization it was resolved in, never under another', async () => {
      resolveScriptRunTargetsMock.mockResolvedValueOnce({
        ok: true,
        deviceIds: [D1, D3],
        resolvedDeviceOrgIds: resolvedIn([D1, D3]),
        warnings: [],
        resolvedGroups: [group(G_A, ORG_A, 1), group(G_B, ORG_B, 1)],
      });
      executeScriptOnDevicesMock.mockResolvedValueOnce(execution({
        targets: [ok(D1, 'batch-a'), denied(D3, 'not_found_or_inaccessible')],
        deviceOrgIds: { [D1]: ORG_A },
        auditOrgId: ORG_A,
      }));

      await app.request(
        `/scripts/${SCRIPT_ID}/execute`,
        post({ target: { type: 'groups', groupIds: [G_A, G_B] } }, { 'x-test-auth': 'partner-all' }),
      );

      expectNoRowUnderOrgNames(ORG_A, [D3, G_B]);
      expect(rowsOf('script.execute_group_target').map((e) => [e.orgId, e.details?.deviceIds]))
        .toEqual([[ORG_A, [D1]], [ORG_B, [D3]]]);
      expect(rowsOf('script.execute').map((e) => [e.orgId, targetIds(e)]))
        .toEqual([[ORG_A, [D1]], [ORG_B, [D3]]]);
    });

    it('a partner-group run: a device admitted in another organization than it was resolved in is named only under the organization it was admitted in', async () => {
      resolveScriptRunTargetsMock.mockResolvedValueOnce({
        ok: true,
        deviceIds: [D1, D2],
        resolvedDeviceOrgIds: { [D1]: ORG_A, [D2]: ORG_A },
        warnings: [],
        resolvedGroups: [group(PG, null, 2)],
        byOrg: { [ORG_A]: { deviceIds: [D1, D2], resolvedGroups: [group(PG, null, 2)] } },
      });
      executeScriptOnDevicesMock.mockResolvedValueOnce(execution({
        targets: [ok(D1, 'batch-a'), ok(D2, 'batch-b')],
        deviceOrgIds: { [D1]: ORG_A, [D2]: ORG_B },
        auditOrgId: ORG_A,
      }));

      await app.request(
        `/scripts/${SCRIPT_ID}/execute`,
        post({ target: { type: 'groups', groupIds: [PG] } }, { 'x-test-auth': 'partner-all' }),
      );

      expect(rowsOf('script.execute').map((e) => [e.orgId, targetIds(e)])).toEqual([[ORG_A, [D1]], [ORG_B, [D2]]]);
      expectNoRowUnderOrgNames(ORG_A, [D2, 'batch-b']);
      expectNoRowUnderOrgNames(ORG_B, [D1, 'batch-a']);
    });
  });

  describe('callers', () => {
    it("a caller whose token carries another organization: the run's organization gets the rows, the caller's gets none", async () => {
      resolveScriptRunTargetsMock.mockResolvedValueOnce({
        ok: true,
        deviceIds: [D3],
        resolvedDeviceOrgIds: resolvedIn([D3]),
        warnings: [],
        resolvedGroups: [group(G_B, ORG_B, 1)],
      });
      executeScriptOnDevicesMock.mockResolvedValueOnce(execution({
        targets: [excluded(D3, 'os_incompatible')],
        deviceOrgIds: { [D3]: ORG_B },
        auditOrgId: ORG_A,
      }));

      await app.request(
        `/scripts/${SCRIPT_ID}/execute`,
        post({ target: { type: 'groups', groupIds: [G_B] } }, { 'x-test-auth': 'partner-with-org' }),
      );

      expect(events().map((e) => [e.action, e.orgId, e.details?.deviceIds])).toEqual([
        ['script.execute_group_target', ORG_B, [D3]],
      ]);
      expect(events().some((e) => e.orgId === ORG_A)).toBe(false);
    });

    it('a system-scope caller: the row against no organization carries no partner either', async () => {
      executeScriptOnDevicesMock.mockResolvedValueOnce(execution({
        targets: [ok(D1, 'batch-a'), denied(D3, 'script_org_mismatch')],
        deviceOrgIds: { [D1]: ORG_A, [D3]: ORG_B },
        scriptOrgId: ORG_A,
        auditOrgId: ORG_A,
      }));

      await app.request(`/scripts/${SCRIPT_ID}/execute`, post({ deviceIds: [D1, D3] }, { 'x-test-auth': 'system' }));

      const remainder = rowsOf('script.execute').find((e) => e.orgId === null)!;
      expect(targetIds(remainder)).toEqual([D3]);
      expect(remainder).not.toHaveProperty('partnerId');
      const { derivePartnerAttribution } = await vi.importActual<typeof import('../services/auditEvents')>('../services/auditEvents');
      const [context] = vi.mocked(writeRouteAudit).mock.calls.find(([, event]) => event === remainder)!;
      expect(derivePartnerAttribution(context as never, remainder)).toBeNull();
    });

    it("a refused partner-group request (no group resolved) from an organization user is recorded under the caller's organization", async () => {
      resolveScriptRunTargetsMock.mockResolvedValueOnce({
        ok: false, status: 400, code: 'PARTNER_GROUP_TARGET_UNSUPPORTED', error: 'refused', groupIds: [PG],
      });

      await app.request(`/scripts/${SCRIPT_ID}/execute`, post({ target: { type: 'groups', groupIds: [PG] } }));

      expect(events().map((e) => [e.action, e.orgId, e.details?.code, e.details?.resolvedGroups])).toEqual([
        ['script.execute_group_target', ORG_A, 'PARTNER_GROUP_TARGET_UNSUPPORTED', []],
      ]);
    });

    it('a refused partner-group request (no group resolved) from a partner user is recorded against no organization', async () => {
      resolveScriptRunTargetsMock.mockResolvedValueOnce({
        ok: false, status: 404, code: 'GROUP_NOT_FOUND', error: 'not found', groupIds: [PG],
      });

      await app.request(
        `/scripts/${SCRIPT_ID}/execute`,
        post({ target: { type: 'groups', groupIds: [PG] } }, { 'x-test-auth': 'partner-all' }),
      );

      expect(events().map((e) => [e.action, e.orgId, e.details?.code])).toEqual([
        ['script.execute_group_target', null, 'GROUP_NOT_FOUND'],
      ]);
    });
  });
});
