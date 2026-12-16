/**
 * #13916: a hardware report that changes a value a dynamic group rule can read
 * (`hardware.ramTotalMb`, `hardware.cpuModel`, ...) requests a re-evaluation
 * of the device for exactly those fields, after the request commits.
 *
 * Runs the real route and the real `jobs/deviceGroupJobs` request helpers
 * against a mocked database and a mocked BullMQ queue, so it proves:
 *   - the request goes through the same after-commit helper the other
 *     inventory writers use, carrying only the changed `hardware.*` fields;
 *   - an unchanged report requests nothing, and neither kind of report sends
 *     an extra database statement (the stored values come from the prior-row
 *     read the route already made);
 *   - a failed enqueue is logged and reported, never surfaced to the agent.
 * The real-database half (RLS, filter engine, membership rows) is
 * hardwareReportGroupReevaluation.integration.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

const h = vi.hoisted(() => ({
  queueAdd: vi.fn(),
  queueGetJob: vi.fn(),
  afterCommit: [] as Array<{ label: string; work: () => unknown }>,
}));

vi.mock('bullmq', () => ({
  Queue: class {
    add = h.queueAdd;
    getJob = h.queueGetJob;
    close = vi.fn().mockResolvedValue(undefined);
    // The pending record (#14248): accepts every write, holds nothing. The real
    // one is covered by deviceGroupReevaluationMerge.integration.test.ts.
    client = Promise.resolve({
      multi: () => ({ hset: () => ({ pexpire: () => ({ exec: async () => [[null, 1], [null, 1]] }) }) }),
      eval: async () => [],
    });
  },
  Worker: class {
    on = vi.fn();
    close = vi.fn().mockResolvedValue(undefined);
  },
  Job: class {},
}));

vi.mock('../../services/redis', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/redis')>();
  return { ...actual, getBullMQConnection: vi.fn(() => ({})) };
});

vi.mock('../../services/sentry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/sentry')>();
  return { ...actual, captureException: vi.fn() };
});

vi.mock('../../db', () => ({
  db: {
    select: vi.fn(),
    insert: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    execute: vi.fn(),
    transaction: vi.fn(),
  },
  runOutsideDbContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  // Held until the test "commits" the request, as the real request context does.
  runAfterDbContextCommit: vi.fn((label: string, work: () => unknown) => {
    h.afterCommit.push({ label, work });
  }),
  runAfterDbContextExit: vi.fn(),
}));

vi.mock('../../db/schema', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../db/schema')>();
  return { ...actual };
});

vi.mock('../../services/inventoryChildSync', () => ({
  writeHardwareReport: vi.fn().mockResolvedValue(undefined),
  syncDeviceDisks: vi.fn(),
  syncDeviceNetwork: vi.fn(),
}));

vi.mock('../../services/reinstallCandidates', () => ({
  detectReinstallCandidates: vi.fn(),
  shouldDetectAfterHardwareReport: vi.fn(() => false),
}));

vi.mock('../../services/warrantySync', () => ({ upsertAgentWarranty: vi.fn() }));
vi.mock('../../services/warrantyWorker', () => ({ queueWarrantySyncForDevice: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../services/softwareInventoryObservations', () => ({
  ingestSoftwareInventoryReport: vi.fn(),
  SoftwareInventoryObservationConflictError: class extends Error {},
  SoftwareInventoryLockTimeoutError: class extends Error {},
}));

import { db } from '../../db';
import { deviceHardware } from '../../db/schema';
import { captureException } from '../../services/sentry';
import { writeHardwareReport } from '../../services/inventoryChildSync';
import { HARDWARE_GROUP_FILTER_COLUMNS } from '../../services/hardwareGroupFilterFields';
import { inventoryRoutes } from './inventory';

const DEVICE = { id: '11111111-1111-4111-8111-111111111111', orgId: '22222222-2222-4222-8222-222222222222' };
const STORED = {
  manufacturer: 'Dell Inc.', model: 'OptiPlex 7060', serialNumber: 'ABC123', cpuModel: 'Intel i7-8700',
  cpuCores: 6, ramTotalMb: 16384, diskTotalGb: 512, gpuModel: 'Intel UHD 630',
};
const GROUP_LABEL = 'deviceGroupReevaluation.hardware_inventory_change';

/** Every `db.select(...)` projection the route asked for, in order. */
let selectProjections: unknown[] = [];

function rigReads(device: unknown, prior: unknown) {
  const rows = [device ? [device] : [], prior ? [prior] : []];
  vi.mocked(db.select).mockImplementation(((projection?: unknown) => {
    selectProjections.push(projection);
    const result = rows.shift() ?? [];
    return { from: () => ({ where: () => ({ limit: () => Promise.resolve(result) }) }) };
  }) as never);
  vi.mocked(db.transaction).mockImplementation((async (fn: (tx: unknown) => unknown) => fn({ tx: true })) as never);
}

function makeApp() {
  const app = new Hono();
  app.use('*', async (c: any, next: any) => {
    c.set('agent', { orgId: DEVICE.orgId, agentId: 'agent-1', role: 'agent' });
    await next();
  });
  app.route('/agents', inventoryRoutes);
  return app;
}

function putHardware(body: Record<string, unknown>) {
  return makeApp().request('/agents/agent-1/hardware', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

/** Database calls the request made, by kind (each is one statement or one transaction). */
function dbCalls() {
  return {
    select: vi.mocked(db.select).mock.calls.length,
    insert: vi.mocked(db.insert).mock.calls.length,
    update: vi.mocked(db.update).mock.calls.length,
    delete: vi.mocked(db.delete).mock.calls.length,
    execute: vi.mocked(db.execute).mock.calls.length,
    transaction: vi.mocked(db.transaction).mock.calls.length,
  };
}

/** Run what the request deferred until its transaction committed, and let it settle. */
async function commitRequest() {
  const pending = h.afterCommit.splice(0);
  await Promise.all(pending.map(({ work }) => work()));
  await new Promise((resolve) => setImmediate(resolve));
}

describe('hardware report re-evaluates dynamic groups on hardware fields (#13916)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.afterCommit.length = 0;
    selectProjections = [];
    h.queueGetJob.mockResolvedValue(undefined);
    h.queueAdd.mockImplementation(async (_name: string, _data: unknown, opts: { jobId: string }) => ({ id: opts.jobId }));
  });

  it('requests a device.updated re-evaluation for the changed hardware fields after the request commits', async () => {
    rigReads(DEVICE, STORED);

    const res = await putHardware({ ...STORED, ramTotalMb: 32768, biosVersion: '1.20.0' });

    expect(res.status).toBe(200);
    // Nothing reaches Redis while the request's transaction is open.
    expect(h.queueGetJob).not.toHaveBeenCalled();
    expect(h.queueAdd).not.toHaveBeenCalled();
    expect(h.afterCommit.map((task) => task.label)).toEqual([GROUP_LABEL]);

    await commitRequest();

    expect(h.queueAdd).toHaveBeenCalledTimes(1);
    const [name, data, opts] = h.queueAdd.mock.calls[0]!;
    expect(name).toBe('group-reevaluation');
    expect(data).toMatchObject({
      type: 'group-reevaluation',
      deviceId: DEVICE.id,
      orgId: DEVICE.orgId,
      eventType: 'device.updated',
      changedFields: ['hardware.ramTotalMb'],
      reason: 'hardware_inventory_change',
    });
    expect(opts).toMatchObject({ jobId: `group-reeval-${DEVICE.id}` });
  });

  it('names every reported filterable field on the first report for a device with no hardware row', async () => {
    rigReads(DEVICE, null);

    const res = await putHardware({ manufacturer: 'Dell Inc.', ramTotalMb: 8192, cpuThreads: 12 });

    expect(res.status).toBe(200);
    await commitRequest();
    expect(h.queueAdd).toHaveBeenCalledTimes(1);
    expect(h.queueAdd.mock.calls[0]![1].changedFields).toEqual(['hardware.manufacturer', 'hardware.ramTotalMb']);
  });

  it('requests nothing when no filterable hardware value changed', async () => {
    rigReads(DEVICE, STORED);

    const res = await putHardware({ ...STORED, biosVersion: '1.21.0', cpuThreads: 12, tpmAvailable: true });

    expect(res.status).toBe(200);
    expect(writeHardwareReport).toHaveBeenCalledTimes(1);
    expect(h.afterCommit).toEqual([]);
    await commitRequest();
    expect(h.queueGetJob).not.toHaveBeenCalled();
    expect(h.queueAdd).not.toHaveBeenCalled();
  });

  it('adds no database statement: changed and unchanged reports both make the device read, the prior-row read and one transaction', async () => {
    rigReads(DEVICE, STORED);
    await putHardware(STORED);
    await commitRequest();
    const unchanged = dbCalls();

    vi.clearAllMocks();
    rigReads(DEVICE, STORED);
    await putHardware({ ...STORED, cpuCores: 8 });
    await commitRequest();
    const changed = dbCalls();

    expect(unchanged).toEqual({ select: 2, insert: 0, update: 0, delete: 0, execute: 0, transaction: 1 });
    expect(changed).toEqual(unchanged);
    expect(h.queueAdd).toHaveBeenCalledTimes(1);
  });

  it('reads every filterable hardware column in the prior-row read it already made', async () => {
    rigReads(DEVICE, STORED);

    await putHardware(STORED);

    expect(selectProjections).toHaveLength(2);
    const prior = selectProjections[1] as Record<string, unknown>;
    for (const column of HARDWARE_GROUP_FILTER_COLUMNS) {
      expect(prior[column], column).toBe(deviceHardware[column]);
    }
  });

  it('a failed enqueue is logged and reported but does not fail the report', async () => {
    rigReads(DEVICE, STORED);
    const error = new Error('redis down');
    h.queueGetJob.mockRejectedValueOnce(error);
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const res = await putHardware({ ...STORED, ramTotalMb: 8192 });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ success: true });

      await commitRequest();

      expect(h.queueAdd).not.toHaveBeenCalled();
      expect(consoleError).toHaveBeenCalledWith(
        expect.stringContaining(`Failed to enqueue group re-evaluation for device ${DEVICE.id}`),
        error,
      );
      expect(captureException).toHaveBeenCalledWith(
        error,
        undefined,
        { org_id: DEVICE.orgId },
        { fingerprint: ['device-group-reevaluation-enqueue-failed'] },
      );
    } finally {
      consoleError.mockRestore();
    }
  });

  it('requests nothing when the hardware write fails', async () => {
    rigReads(DEVICE, STORED);
    vi.mocked(writeHardwareReport).mockRejectedValueOnce(new Error('write failed'));

    const res = await putHardware({ ...STORED, ramTotalMb: 8192 });

    expect(res.status).toBe(500);
    expect(h.afterCommit).toEqual([]);
  });
});
