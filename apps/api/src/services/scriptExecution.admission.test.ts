import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SQL, Param } from 'drizzle-orm';

// #13624 — the requester-authority gate reads the database in its own context.
// This suite covers the rest of the pipeline, so every requester holds authority
// (the gate has its own tests: scriptRequesterAuthority.test.ts).
vi.mock('./scriptRequesterAuthority', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./scriptRequesterAuthority')>()),
  findDevicesOutsideRequesterScriptAuthority: vi.fn(async () => new Set<string>()),
  devicesOutsideRequesterScriptAuthority: vi.fn(async () => new Set<string>()),
}));

vi.mock('../db', () => ({
  db: {
    select: vi.fn(),
    insert: vi.fn(),
    update: vi.fn(),
  },
}));

vi.mock('./featureConfigResolver', () => ({
  checkDeviceMaintenanceWindows: vi.fn().mockResolvedValue(new Map()),
}));

// #15416: the reads dispatch needs before the creation phase. Covered in
// scriptDispatchPreparation.test.ts; here only the hand-over matters.
vi.mock('./scriptDispatchPreparation', () => ({
  prepareScriptDispatches: vi.fn(async (_run: unknown, devices: ReadonlyArray<{ id: string }>) => (
    new Map(devices.map((device) => [device.id, { ok: true, facts: { device } }]))
  )),
}));
vi.mock('./scriptDispatch', () => ({
  dispatchScriptToDevice: vi.fn(),
}));

vi.mock('./sourcedParameterNames', () => ({
  loadBuiltinNameContext: vi.fn(async () => ({})),
}));

vi.mock('./tenantVariableResolution', () => ({
  loadTenantVariableScope: vi.fn().mockResolvedValue({ orgIds: new Set() }),
}));

import { db } from '../db';
import { checkDeviceMaintenanceWindows } from './featureConfigResolver';
import { dispatchScriptToDevice } from './scriptDispatch';
import { loadBuiltinNameContext } from './sourcedParameterNames';
import { executeScriptOnDevices } from './scriptExecution';

const scriptSelect = (rows: unknown[]) => ({
  from: vi.fn().mockReturnValue({
    where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue(rows) }),
  }),
});

const deviceSelect = (rows: unknown[]) => ({
  from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(rows) }),
});

const insertReturning = (rows: unknown[]) => ({
  values: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue(rows) }),
});

const updateChain = () => ({
  set: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(undefined) }),
});

const script = (overrides: Record<string, unknown> = {}) => ({
  id: 'script-1',
  orgId: null,
  partnerId: 'partner-a',
  isSystem: true,
  name: 'Admission test',
  osTypes: ['linux'],
  language: 'bash',
  content: 'echo hi',
  parameters: [],
  timeoutSeconds: 60,
  runAs: 'system',
  deletedAt: null,
  ...overrides,
});

const device = (id: string, overrides: Record<string, unknown> = {}) => ({
  id,
  orgId: 'org-a',
  siteId: 'site-a',
  osType: 'linux',
  status: 'online',
  agentId: null,
  ...overrides,
});

const auth = {
  user: { id: 'user-1' },
  orgId: null as string | null,
  canAccessOrg: (orgId: string) => orgId === 'org-a' || orgId === 'org-b',
};

const permissions = {
  permissions: [],
  partnerId: 'partner-a',
  orgId: null,
  roleId: 'role-1',
  scope: 'partner' as const,
  orgAccess: 'all' as const,
  allowedSiteIds: ['site-a'],
};

const dispatched = (id: string) => ({
  ok: true as const,
  commandId: `command-${id}`,
  executionId: `execution-${id}`,
  delivered: false,
  deliveryOutcome: 'no_agent' as const,
  // #5128: every ok dispatch now reports its delivery deadline.
  deliverBy: new Date('2026-09-13T00:00:00Z'),
  executedAt: null,
  ignoredParameters: [],
  runAs: 'system' as const,
  targetSessionId: null,
});

describe('executeScriptOnDevices admission contract', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(db.insert).mockReturnValue(insertReturning([{ id: 'batch-default' }]) as never);
    vi.mocked(db.update).mockReturnValue(updateChain() as never);
    vi.mocked(checkDeviceMaintenanceWindows).mockResolvedValue(new Map());
    vi.mocked(dispatchScriptToDevice).mockImplementation(async ({ device: target }) => dispatched(target.id));
  });

  it('returns one ordered target per first-occurrence ID and dispatches each admitted target once', async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce(scriptSelect([script()]) as never)
      .mockReturnValueOnce(deviceSelect([device('C'), device('A'), device('B')]) as never);

    const result = await executeScriptOnDevices({
      scriptId: 'script-1',
      deviceIds: ['A', 'B', 'A', 'C', 'B'],
      auth,
      permissions,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.admission).toEqual({
      requestId: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i),
      status: 'queued',
      targets: [
        { requestedDeviceId: 'A', admission: 'admitted', executionId: 'execution-A', commandId: 'command-A', batchId: 'batch-default', delivery: 'queued_offline' },
        { requestedDeviceId: 'B', admission: 'admitted', executionId: 'execution-B', commandId: 'command-B', batchId: 'batch-default', delivery: 'queued_offline' },
        { requestedDeviceId: 'C', admission: 'admitted', executionId: 'execution-C', commandId: 'command-C', batchId: 'batch-default', delivery: 'queued_offline' },
      ],
    });
    expect(vi.mocked(dispatchScriptToDevice).mock.calls.map(([call]) => call.device.id)).toEqual(['A', 'B', 'C']);
  });

  it('reports delivery per admitted target from the dispatch outcome (#5128 W2)', async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce(scriptSelect([script()]) as never)
      .mockReturnValueOnce(deviceSelect([device('online'), device('offline')]) as never);
    vi.mocked(dispatchScriptToDevice)
      .mockResolvedValueOnce({ ...dispatched('online'), delivered: true, deliveryOutcome: 'sent' })
      .mockResolvedValueOnce({ ...dispatched('offline'), delivered: false, deliveryOutcome: 'no_agent' });

    const result = await executeScriptOnDevices({
      scriptId: 'script-1',
      deviceIds: ['online', 'offline'],
      auth,
      permissions,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.admission.targets).toEqual([
      { requestedDeviceId: 'online', admission: 'admitted', executionId: 'execution-online', commandId: 'command-online', batchId: 'batch-default', delivery: 'delivered' },
      { requestedDeviceId: 'offline', admission: 'admitted', executionId: 'execution-offline', commandId: 'command-offline', batchId: 'batch-default', delivery: 'queued_offline' },
    ]);
  });

  it('keeps every distinct requested ID and applies oracle-safe gates without side effects', async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce(scriptSelect([script({ orgId: 'org-a', isSystem: false })]) as never)
      .mockReturnValueOnce(deviceSelect([
        device('foreign', { orgId: 'org-foreign', siteId: 'site-foreign' }),
        device('site-denied', { siteId: 'site-b' }),
        device('script-org', { orgId: 'org-b' }),
        device('os', { osType: 'windows' }),
        device('decommissioned', { status: 'decommissioned' }),
        device('maintenance'),
        device('ok'),
      ]) as never);
    vi.mocked(checkDeviceMaintenanceWindows).mockResolvedValue(new Map([['maintenance', {
      active: true,
      suppressScripts: true,
      suppressAlerts: false,
      suppressPatching: false,
      suppressAutomations: false,
      rebootIfPending: false,
      windowEndsAt: null,
    }]]));

    const result = await executeScriptOnDevices({
      scriptId: 'script-1',
      deviceIds: ['missing', 'foreign', 'site-denied', 'script-org', 'os', 'decommissioned', 'maintenance', 'ok'],
      auth,
      permissions,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.admission.status).toBe('partially_queued');
    expect(result.admission.targets).toEqual([
      { requestedDeviceId: 'missing', admission: 'denied', reasonCode: 'not_found_or_inaccessible' },
      { requestedDeviceId: 'foreign', admission: 'denied', reasonCode: 'not_found_or_inaccessible' },
      { requestedDeviceId: 'site-denied', admission: 'denied', reasonCode: 'site_access_denied' },
      { requestedDeviceId: 'script-org', admission: 'denied', reasonCode: 'script_org_mismatch' },
      { requestedDeviceId: 'os', admission: 'excluded', reasonCode: 'os_incompatible' },
      { requestedDeviceId: 'decommissioned', admission: 'excluded', reasonCode: 'device_decommissioned' },
      { requestedDeviceId: 'maintenance', admission: 'suppressed', reasonCode: 'maintenance_suppressed' },
      { requestedDeviceId: 'ok', admission: 'admitted', executionId: 'execution-ok', commandId: 'command-ok', delivery: 'queued_offline' },
    ]);
    expect(vi.mocked(dispatchScriptToDevice).mock.calls.map(([call]) => call.device.id)).toEqual(['ok']);
    expect(db.insert).not.toHaveBeenCalled();
    // The organization each device was read in at admission; none for a device
    // that was not found or sits in an organization the caller cannot access.
    expect(result.deviceOrgIds).toEqual({
      'site-denied': 'org-a',
      'script-org': 'org-b',
      os: 'org-a',
      decommissioned: 'org-a',
      maintenance: 'org-a',
      ok: 'org-a',
    });
  });

  /**
   * #4919 — the pre-check above and the dispatch seam BOTH gate on the
   * maintenance window now. A window that opens between the two is a real
   * race, and scriptExecution.ts documents where it lands: the generic
   * per-device failure branch, with the SAME `maintenance_suppressed` reason
   * token the pre-check emits (so the operator sees one reason either way) and
   * a failed execution row that keeps the batch counters balanced. Before this
   * PR `dispatchScriptToDevice` could never return that code, so this branch
   * was unreachable and untested.
   */
  it('records a window that opens mid-fan-out (pre-check passed, dispatch refused) with the same reason code', async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce(scriptSelect([script()]) as never)
      .mockReturnValueOnce(deviceSelect([device('raced'), device('ok')]) as never);
    // Pre-check clears both devices (default mock), then the seam refuses one.
    vi.mocked(dispatchScriptToDevice).mockImplementation(async ({ device: target }) =>
      target.id === 'raced'
        ? { ok: false, code: 'maintenance_suppressed', error: 'Device is in a maintenance window that suppresses script execution' }
        : dispatched(target.id));

    const result = await executeScriptOnDevices({
      scriptId: 'script-1',
      deviceIds: ['raced', 'ok'],
      auth,
      permissions,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.admission.targets).toContainEqual(
      expect.objectContaining({
        requestedDeviceId: 'raced',
        admission: 'excluded',
        reasonCode: 'maintenance_suppressed',
      }),
    );
    // The failure row the batch accounting depends on was actually written —
    // asserted on the inserted VALUES, not merely on db.insert having been
    // called (the per-org batch insert would satisfy that on its own).
    const insertChain = vi.mocked(db.insert).mock.results[0]!.value as {
      values: { mock: { calls: [Record<string, unknown>][] } };
    };
    const insertedRows = insertChain.values.mock.calls.map(([row]) => row);
    expect(insertedRows).toContainEqual(
      expect.objectContaining({
        deviceId: 'raced',
        status: 'failed',
        errorMessage: expect.stringContaining('maintenance window'),
      }),
    );
    expect(insertedRows).not.toContainEqual(
      expect.objectContaining({ deviceId: 'ok', status: 'failed' }),
    );
    // The other device was unaffected.
    expect(result.admission.targets).toContainEqual(
      expect.objectContaining({ requestedDeviceId: 'ok', admission: 'admitted' }),
    );
  });

  it('returns a valid typed rejection rather than an HTTP failure when no target is admitted', async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce(scriptSelect([script()]) as never)
      .mockReturnValueOnce(deviceSelect([]) as never);

    const result = await executeScriptOnDevices({
      scriptId: 'script-1',
      deviceIds: ['missing-a', 'missing-b'],
      auth,
      permissions,
    });

    expect(result).toMatchObject({
      ok: true,
      admission: {
        status: 'rejected',
        targets: [
          { requestedDeviceId: 'missing-a', admission: 'denied', reasonCode: 'not_found_or_inaccessible' },
          { requestedDeviceId: 'missing-b', admission: 'denied', reasonCode: 'not_found_or_inaccessible' },
        ],
      },
    });
    expect(dispatchScriptToDevice).not.toHaveBeenCalled();
    expect(db.insert).not.toHaveBeenCalled();
  });

  // #13624 — the delivery-time requester-authority rule, applied at admission.
  it('refuses the run outright (403, stable code) when the requester has no authority over any requested device', async () => {
    const authority = await import('./scriptRequesterAuthority');
    vi.mocked(db.select)
      .mockReturnValueOnce(scriptSelect([script()]) as never)
      .mockReturnValueOnce(deviceSelect([device('A'), device('B')]) as never);
    vi.mocked(authority.findDevicesOutsideRequesterScriptAuthority).mockResolvedValueOnce(new Set(['A', 'B']));

    const result = await executeScriptOnDevices({ scriptId: 'script-1', deviceIds: ['A', 'B'], auth, permissions });

    expect(result).toEqual({
      ok: false,
      status: 403,
      code: 'REQUESTER_NO_SCRIPT_AUTHORITY',
      error: authority.REQUESTER_NO_SCRIPT_AUTHORITY_MESSAGE,
    });
    expect(authority.findDevicesOutsideRequesterScriptAuthority).toHaveBeenCalledWith(
      'user-1',
      [expect.objectContaining({ id: 'A' }), expect.objectContaining({ id: 'B' })],
    );
    expect(dispatchScriptToDevice).not.toHaveBeenCalled();
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('denies only the devices outside the requester\'s authority and dispatches the rest', async () => {
    const authority = await import('./scriptRequesterAuthority');
    vi.mocked(db.select)
      .mockReturnValueOnce(scriptSelect([script()]) as never)
      .mockReturnValueOnce(deviceSelect([device('in'), device('out', { orgId: 'org-b' })]) as never);
    vi.mocked(authority.findDevicesOutsideRequesterScriptAuthority).mockResolvedValueOnce(new Set(['out']));

    const result = await executeScriptOnDevices({ scriptId: 'script-1', deviceIds: ['in', 'out'], auth, permissions });

    expect(result).toMatchObject({
      ok: true,
      admission: {
        status: 'partially_queued',
        targets: [
          { requestedDeviceId: 'in', admission: 'admitted' },
          { requestedDeviceId: 'out', admission: 'denied', reasonCode: 'requester_no_authority' },
        ],
      },
    });
    expect(vi.mocked(dispatchScriptToDevice).mock.calls.map(([call]) => call.device.id)).toEqual(['in']);
  });

  it('checks only devices the caller may address, so an existing denial keeps its own reason', async () => {
    const authority = await import('./scriptRequesterAuthority');
    vi.mocked(db.select)
      .mockReturnValueOnce(scriptSelect([script()]) as never)
      .mockReturnValueOnce(deviceSelect([device('ok'), device('elsewhere', { siteId: 'site-z' })]) as never);

    const result = await executeScriptOnDevices({ scriptId: 'script-1', deviceIds: ['ok', 'elsewhere', 'gone'], auth, permissions });

    expect(vi.mocked(authority.findDevicesOutsideRequesterScriptAuthority).mock.calls[0]![1].map((d) => d.id)).toEqual(['ok']);
    expect(result).toMatchObject({
      ok: true,
      admission: {
        targets: [
          { requestedDeviceId: 'ok', admission: 'admitted' },
          { requestedDeviceId: 'elsewhere', admission: 'denied', reasonCode: 'site_access_denied' },
          { requestedDeviceId: 'gone', admission: 'denied', reasonCode: 'not_found_or_inaccessible' },
        ],
      },
    });
  });

  it('maps dispatch refusals without truncating later targets or duplicating rows already owned by dispatch', async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce(scriptSelect([script()]) as never)
      .mockReturnValueOnce(deviceSelect([device('recorded'), device('race'), device('ok')]) as never);
    vi.mocked(db.insert).mockReturnValue(insertReturning([{ id: 'batch-1' }]) as never);
    vi.mocked(dispatchScriptToDevice)
      .mockResolvedValueOnce({ ok: false, code: 'agent_upgrade_required_recorded', error: 'upgrade' })
      .mockResolvedValueOnce({ ok: false, code: 'os_mismatch', error: 'changed' })
      .mockResolvedValueOnce(dispatched('ok'));

    const result = await executeScriptOnDevices({
      scriptId: 'script-1',
      deviceIds: ['recorded', 'race', 'ok'],
      auth,
      permissions,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.admission.targets).toEqual([
      { requestedDeviceId: 'recorded', admission: 'excluded', reasonCode: 'agent_upgrade_required_recorded', batchId: 'batch-1' },
      { requestedDeviceId: 'race', admission: 'excluded', reasonCode: 'os_incompatible', batchId: 'batch-1' },
      { requestedDeviceId: 'ok', admission: 'admitted', executionId: 'execution-ok', commandId: 'command-ok', batchId: 'batch-1', delivery: 'queued_offline' },
    ]);
    const insertChain = vi.mocked(db.insert).mock.results[0]!.value as ReturnType<typeof insertReturning>;
    expect(insertChain.values).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['device_offline', 'device_offline'],
    ['org_mismatch', 'script_org_mismatch'],
    ['os_mismatch', 'os_incompatible'],
    ['device_decommissioned', 'device_decommissioned'],
    ['unresolved_variables', 'unresolved_variables'],
    ['unresolved_parameters', 'unresolved_parameters'],
    ['secrets_unsupported_run_as', 'secrets_unsupported_run_as'],
    ['secret_delivery_unavailable', 'secret_delivery_unavailable'],
    ['agent_upgrade_required', 'agent_upgrade_required'],
    ['agent_upgrade_required_recorded', 'agent_upgrade_required_recorded'],
    ['secret_gate_unavailable', 'secret_gate_unavailable'],
  ] as const)('publishes dispatch refusal %s as stable reason %s', async (dispatchCode, reasonCode) => {
    vi.mocked(db.select)
      .mockReturnValueOnce(scriptSelect([script()]) as never)
      .mockReturnValueOnce(deviceSelect([device('target')]) as never);
    vi.mocked(dispatchScriptToDevice).mockResolvedValueOnce({
      ok: false,
      code: dispatchCode,
      error: 'refused',
    });

    const result = await executeScriptOnDevices({
      scriptId: 'script-1',
      deviceIds: ['target'],
      auth,
      permissions,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.admission).toMatchObject({
      status: 'rejected',
      targets: [{ requestedDeviceId: 'target', admission: 'excluded', reasonCode }],
    });
  });

  it('keeps insert_failed as an internal all-or-nothing failure', async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce(scriptSelect([script()]) as never)
      .mockReturnValueOnce(deviceSelect([device('target')]) as never);
    vi.mocked(dispatchScriptToDevice).mockResolvedValueOnce({
      ok: false,
      code: 'insert_failed',
      error: 'database unavailable',
    });

    await expect(executeScriptOnDevices({
      scriptId: 'script-1',
      deviceIds: ['target'],
      auth,
      permissions,
    })).rejects.toThrow('database unavailable');
  });

  it('assigns each admitted target its own organization batch and generates a fresh request ID', async () => {
    const setup = () => {
      vi.mocked(db.select)
        .mockReturnValueOnce(scriptSelect([script()]) as never)
        .mockReturnValueOnce(deviceSelect([
          device('org-a-1', { orgId: 'org-a' }),
          device('org-b-1', { orgId: 'org-b', siteId: 'site-a' }),
        ]) as never);
      vi.mocked(db.insert)
        .mockReturnValueOnce(insertReturning([{ id: 'batch-a' }]) as never)
        .mockReturnValueOnce(insertReturning([{ id: 'batch-b' }]) as never);
    };

    setup();
    const first = await executeScriptOnDevices({ scriptId: 'script-1', deviceIds: ['org-a-1', 'org-b-1'], auth, permissions });
    setup();
    const second = await executeScriptOnDevices({ scriptId: 'script-1', deviceIds: ['org-a-1', 'org-b-1'], auth, permissions });

    expect(first.ok && first.admission.targets.map((target) => target.batchId)).toEqual(['batch-a', 'batch-b']);
    expect(first.ok && first.deviceOrgIds).toEqual({ 'org-a-1': 'org-a', 'org-b-1': 'org-b' });
    expect(second.ok && second.admission.requestId).not.toBe(first.ok && first.admission.requestId);
  });
});

// Extracts the actually-BOUND query parameters (column name + literal value)
// from a drizzle SQL condition tree, e.g. `and(eq(id, 'execution-A'),
// eq(status, 'pending'))` -> [{ column: 'id', ... }, { column: 'status', ... }].
//
// Walks ONLY `SQL`/`Param` nodes. A broader walk reaches the real (unmocked)
// `scriptExecutions` table metadata, which itself contains the literal strings
// 'status' and 'pending' (column name + pg enum value) through the circular
// table<->column references — so a `toContain('pending')` style assertion
// passes even with the guard deleted from production code. Same helper, same
// rationale, as scriptDispatch.test.ts.
function collectBoundParams(node: unknown): { column: string; value: unknown }[] {
  const found: { column: string; value: unknown }[] = [];
  const seen = new WeakSet<object>();
  const visit = (value: unknown) => {
    if (value == null || typeof value !== 'object') return;
    if (seen.has(value as object)) return;
    seen.add(value as object);
    if (value instanceof Param) {
      const encoder = (value as { encoder?: { name?: string } }).encoder;
      found.push({ column: encoder?.name ?? '<unknown>', value: (value as { value: unknown }).value });
      return;
    }
    if (value instanceof SQL) {
      for (const chunk of (value as unknown as { queryChunks: unknown[] }).queryChunks) visit(chunk);
    }
  };
  visit(node);
  return found;
}

// #5128 — the offline-work-queue spec (docs/superpowers/specs/misc/
// 2026-09-06-offline-work-queue-design.md, "Per-feature semantics": "Manual
// runs whose command was `queued_offline` sit in `queued`") is what makes the
// web's "Queued — device offline" chip and its Queued history filter describe
// a state the product actually produces. W4 shipped that write for the
// automation caller (automationRuntime.executeRunScriptAction); the manual
// admission path reported `delivery: 'queued_offline'` on the response but
// left the row in `pending`, so the chip and filter were unreachable from the
// UI that dispatches the run.
describe('executeScriptOnDevices — queued status for undelivered admitted targets', () => {
  // A single device in a single org creates NO batch row (see the
  // `orgDevices.length <= 1 && !multiOrg` guard), so the execution status
  // write is the only UPDATE the call makes — which is what lets these
  // assertions read the set()/where() calls without filtering by table.
  const captureUpdates = () => {
    const setCalls: Record<string, unknown>[] = [];
    const whereArgs: unknown[] = [];
    vi.mocked(db.update).mockReturnValue({
      set: (values: Record<string, unknown>) => {
        setCalls.push(values);
        return {
          where: (condition: unknown) => {
            whereArgs.push(condition);
            return Promise.resolve(undefined);
          },
        };
      },
    } as never);
    return { setCalls, whereArgs };
  };

  it('advances an admitted-but-undelivered execution to queued', async () => {
    const { setCalls } = captureUpdates();
    vi.mocked(db.select)
      .mockReturnValueOnce(scriptSelect([script()]) as never)
      .mockReturnValueOnce(deviceSelect([device('A', { status: 'offline' })]) as never);

    const result = await executeScriptOnDevices({
      scriptId: 'script-1',
      deviceIds: ['A'],
      auth,
      permissions,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.admission.targets).toEqual([
      expect.objectContaining({ admission: 'admitted', delivery: 'queued_offline' }),
    ]);
    expect(setCalls).toEqual([{ status: 'queued' }]);
  });

  it('guards the queued write on the execution id and pending status', async () => {
    const { whereArgs } = captureUpdates();
    vi.mocked(db.select)
      .mockReturnValueOnce(scriptSelect([script()]) as never)
      .mockReturnValueOnce(deviceSelect([device('A', { status: 'offline' })]) as never);

    await executeScriptOnDevices({ scriptId: 'script-1', deviceIds: ['A'], auth, permissions });

    expect(whereArgs).toHaveLength(1);
    // Exactly two bound params: one pinning the execution id, one pinning
    // status='pending'. Drop the `status` conjunct in production code and this
    // falls to one, so the CAS cannot silently regress into a blind write that
    // would resurrect a row a fast agent already drove terminal.
    const bound = collectBoundParams(whereArgs[0]);
    expect(bound).toHaveLength(2);
    expect(bound).toEqual(
      expect.arrayContaining([
        { column: 'id', value: 'execution-A' },
        { column: 'status', value: 'pending' },
      ]),
    );
  });

  it('leaves a delivered execution alone — the dispatch core already wrote running', async () => {
    const { setCalls } = captureUpdates();
    vi.mocked(dispatchScriptToDevice).mockImplementation(async ({ device: target }) => ({
      ...dispatched(target.id),
      delivered: true,
      deliveryOutcome: 'sent' as const,
      executedAt: new Date('2026-09-08T00:00:00Z'),
    }));
    vi.mocked(db.select)
      .mockReturnValueOnce(scriptSelect([script()]) as never)
      .mockReturnValueOnce(deviceSelect([device('A')]) as never);

    const result = await executeScriptOnDevices({
      scriptId: 'script-1',
      deviceIds: ['A'],
      auth,
      permissions,
    });

    expect(result.ok && result.admission.targets[0]).toMatchObject({ delivery: 'delivered' });
    expect(setCalls).toEqual([]);
  });

  it('does not write queued for a device whose dispatch failed', async () => {
    const { setCalls } = captureUpdates();
    vi.mocked(dispatchScriptToDevice).mockResolvedValueOnce({
      ok: false,
      code: 'os_mismatch',
      error: 'Script does not support this OS',
    });
    vi.mocked(db.select)
      .mockReturnValueOnce(scriptSelect([script()]) as never)
      .mockReturnValueOnce(deviceSelect([device('A')]) as never);

    const result = await executeScriptOnDevices({
      scriptId: 'script-1',
      deviceIds: ['A'],
      auth,
      permissions,
    });

    expect(result.ok && result.admission.targets[0]).toMatchObject({ admission: 'excluded' });
    // The failure row is INSERTed as 'failed'; nothing is updated to 'queued'.
    expect(setCalls).toEqual([]);
  });
});

describe('executeScriptOnDevices beforeDispatch', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(db.insert).mockReturnValue(insertReturning([{ id: 'batch-default' }]) as never);
    vi.mocked(db.update).mockReturnValue(updateChain() as never);
    vi.mocked(dispatchScriptToDevice).mockImplementation(async ({ device: target }) => dispatched(target.id));
  });

  it('checks the same script row and variable scope that dispatch is given', async () => {
    const row = script();
    vi.mocked(db.select)
      .mockReturnValueOnce(scriptSelect([row]) as never)
      .mockReturnValueOnce(deviceSelect([device('A')]) as never);
    const beforeDispatch = vi.fn(() => null);

    const result = await executeScriptOnDevices({ scriptId: 'script-1', deviceIds: ['A'], auth, permissions, beforeDispatch });

    expect(result.ok).toBe(true);
    expect(beforeDispatch).toHaveBeenCalledTimes(1);
    const observed = (beforeDispatch.mock.calls[0] as unknown as [{ script: unknown; variableScope: unknown; devices: Array<{ id: string; orgId: string }> }])[0];
    const dispatchInput = vi.mocked(dispatchScriptToDevice).mock.calls[0]![0];
    expect(observed.script).toBe(row);
    expect((dispatchInput.source as { script: unknown }).script).toBe(row);
    expect(observed.variableScope).toBe(dispatchInput.variableScope);
    expect(observed.devices).toEqual([expect.objectContaining({ id: 'A', orgId: 'org-a' })]);
  });

  it('shows the check the device row and the org and site names that dispatch then uses, read once', async () => {
    const row = script({ parameters: [{ name: 'site', type: 'string', source: 'builtin', builtinKey: 'site.name' }] });
    const target = device('A', { customFields: { cleanup_target: 'C:\\Temp' }, hostname: 'FS-01' });
    vi.mocked(db.select)
      .mockReturnValueOnce(scriptSelect([row]) as never)
      .mockReturnValueOnce(deviceSelect([target]) as never);
    const names = { siteName: 'Head office' };
    vi.mocked(loadBuiltinNameContext).mockResolvedValueOnce(names);
    const beforeDispatch = vi.fn((_observed: unknown) => null);

    const result = await executeScriptOnDevices({ scriptId: 'script-1', deviceIds: ['A'], auth, permissions, beforeDispatch });

    expect(result.ok).toBe(true);
    const observed = beforeDispatch.mock.calls[0]![0] as {
      devices: unknown[];
      builtinNames: ReadonlyMap<string, unknown>;
    };
    const dispatchInput = vi.mocked(dispatchScriptToDevice).mock.calls[0]![0] as { device: unknown; builtinNames?: unknown };
    expect(observed.devices[0]).toBe(target);
    expect(dispatchInput.device).toBe(target);
    expect(observed.builtinNames.get('A')).toBe(names);
    expect(dispatchInput.builtinNames).toBe(names);
    expect(loadBuiltinNameContext).toHaveBeenCalledTimes(1);
  });

  it('reads the maintenance windows once for the run, and the names once per site', async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce(scriptSelect([script()]) as never)
      .mockReturnValueOnce(deviceSelect([device('A'), device('B'), device('C', { siteId: 'site-2' })]) as never);
    vi.mocked(loadBuiltinNameContext).mockImplementation(async (_definitions, { siteId }) => ({ siteName: String(siteId) }));

    const result = await executeScriptOnDevices({
      scriptId: 'script-1', deviceIds: ['A', 'B', 'C'], auth, permissions: { ...permissions, allowedSiteIds: ['site-a', 'site-2'] }, beforeDispatch: () => null,
    });

    expect(result.ok).toBe(true);
    expect(vi.mocked(checkDeviceMaintenanceWindows).mock.calls).toEqual([[['A', 'B', 'C']]]);
    expect(loadBuiltinNameContext).toHaveBeenCalledTimes(2);
    const names = vi.mocked(dispatchScriptToDevice).mock.calls.map(([input]) => (input as { builtinNames?: { siteName?: string } }).builtinNames?.siteName);
    expect(names[1]).toBe(names[0]);
    expect(names[2]).toBe('site-2');
  });

  it('leaves the name lookup to dispatch when no check is given (other callers unchanged)', async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce(scriptSelect([script()]) as never)
      .mockReturnValueOnce(deviceSelect([device('A')]) as never);

    const result = await executeScriptOnDevices({ scriptId: 'script-1', deviceIds: ['A'], auth, permissions });

    expect(result.ok).toBe(true);
    expect(loadBuiltinNameContext).not.toHaveBeenCalled();
    expect(vi.mocked(dispatchScriptToDevice).mock.calls[0]![0]).not.toHaveProperty('builtinNames');
  });

  it('refuses before any row is written or command dispatched when the check refuses', async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce(scriptSelect([script()]) as never)
      .mockReturnValueOnce(deviceSelect([device('A')]) as never);

    const result = await executeScriptOnDevices({
      scriptId: 'script-1', deviceIds: ['A'], auth, permissions,
      beforeDispatch: async () => 'The script changed after approval was requested; request approval again',
    });

    expect(result).toEqual({
      ok: false, status: 409, code: 'refused_before_dispatch',
      error: 'The script changed after approval was requested; request approval again',
    });
    expect(dispatchScriptToDevice).not.toHaveBeenCalled();
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('is not called when no target is admitted (nothing would run)', async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce(scriptSelect([script()]) as never)
      .mockReturnValueOnce(deviceSelect([device('A', { osType: 'windows' })]) as never);
    const beforeDispatch = vi.fn(() => 'refused');

    const result = await executeScriptOnDevices({ scriptId: 'script-1', deviceIds: ['A'], auth, permissions, beforeDispatch });

    expect(result.ok).toBe(true);
    expect(beforeDispatch).not.toHaveBeenCalled();
    expect(dispatchScriptToDevice).not.toHaveBeenCalled();
  });
});
