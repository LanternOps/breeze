import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { ERROR_CODES } from '@breeze/shared';

vi.mock('../../db', () => ({
  db: {
    select: vi.fn(),
    insert: vi.fn(),
    transaction: vi.fn(),
  },
  runOutsideDbContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  runAfterDbContextCommit: vi.fn(),
}));

vi.mock('../../services/reinstallCandidates', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/reinstallCandidates')>();
  return { ...actual, detectReinstallCandidates: vi.fn().mockResolvedValue({ written: false, why: 'test' }) };
});

// Use the real schema (cheap table-definition objects) so the transitive
// service import graph (warranty -> configuration/discovery policies) resolves
// without enumerating every export. The db client itself is fully mocked above.
vi.mock('../../db/schema', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../db/schema')>();
  return { ...actual };
});

describe('agent software inventory observation route', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('passes authenticated device identity and a validated v2 report to the acceptance service', async () => {
    mockDeviceLookup({ id: 'device-1', orgId: 'org-1', agentVersion: '0.105.1' });
    vi.mocked(ingestSoftwareInventoryReport).mockResolvedValue({
      observationId: V2_REPORT.observationId,
      acceptedForInventory: true,
      absenceResolutionEligible: true,
      reasonCode: 'accepted_complete',
      visibleItemCount: 1,
    });

    const res = await makeApp().request('/agents/agent-1/software', {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(V2_REPORT),
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      success: true,
      observationId: V2_REPORT.observationId,
      acceptedForInventory: true,
      absenceResolutionEligible: true,
      reasonCode: 'accepted_complete',
      visibleItemCount: 1,
    });
    expect(ingestSoftwareInventoryReport).toHaveBeenCalledWith(expect.objectContaining({
      device: { id: 'device-1', orgId: 'org-1', agentVersion: '0.105.1' },
      report: V2_REPORT,
    }));
  });

  it('returns 400 for malformed source accounting without calling the service', async () => {
    const res = await makeApp().request('/agents/agent-1/software', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...V2_REPORT, expectedSources: ['a', 'b'], succeededSources: ['a'] }),
    });
    expect(res.status).toBe(400);
    expect(ingestSoftwareInventoryReport).not.toHaveBeenCalled();
  });

  it('returns 404 and does not retain evidence when authenticated agent identity is unknown', async () => {
    mockDeviceLookup(null);
    const res = await makeApp().request('/agents/agent-1/software', {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(V2_REPORT),
    });
    expect(res.status).toBe(404);
    expect(ingestSoftwareInventoryReport).not.toHaveBeenCalled();
  });

  it('maps an observation identity collision to a stable 409', async () => {
    mockDeviceLookup({ id: 'device-1', orgId: 'org-1', agentVersion: '0.105.1' });
    vi.mocked(ingestSoftwareInventoryReport).mockRejectedValue(
      new SoftwareInventoryObservationConflictError(),
    );
    const res = await makeApp().request('/agents/agent-1/software', {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(V2_REPORT),
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'Software inventory observation conflict' });
  });

  // #5181 / BREEZE-2F: the ingest gave up on lock contention, nothing was
  // written, and the agent's next push re-sends the same report. A 500 both
  // mislabelled that as a fault and buried it in error-level Sentry noise.
  it('maps an exhausted lock_timeout give-up to a retryable 503', async () => {
    mockDeviceLookup({ id: 'device-1', orgId: 'org-1', agentVersion: '0.105.1' });
    vi.mocked(ingestSoftwareInventoryReport).mockRejectedValue(
      new SoftwareInventoryLockTimeoutError(),
    );
    const res = await makeApp().request('/agents/agent-1/software', {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(V2_REPORT),
    });
    expect(res.status).toBe(503);
    // Assert the header is PRESENT and its value, not just a numeric range:
    // `Number(null)` is 0, so a range check alone passes when the header is
    // missing entirely — and the header is the whole point of the fix.
    const retryAfter = res.headers.get('Retry-After');
    expect(retryAfter).toBe('5');
    // Must stay well inside the agent's 30s request context, which this ingest
    // has already eaten ~15s of — see the route comment. A large value is
    // swallowed by the deadline and costs the agent every in-process retry.
    expect(Number(retryAfter)).toBeLessThanOrEqual(10);
    expect(await res.json()).toEqual({
      error: 'Software inventory ingest is contended; retry this report later',
      code: ERROR_CODES.SOFTWARE_INVENTORY_LOCK_TIMEOUT,
    });
  });

  it('still lets an unrecognised ingest failure reach the global 500 handler', async () => {
    mockDeviceLookup({ id: 'device-1', orgId: 'org-1', agentVersion: '0.105.1' });
    vi.mocked(ingestSoftwareInventoryReport).mockRejectedValue(new Error('unexpected'));
    // Hono's default onError renders it as a 500 — the pre-existing path, and
    // specifically NOT the 503 the lock-timeout branch produces.
    const res = await makeApp().request('/agents/agent-1/software', {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(V2_REPORT),
    });
    expect(res.status).toBe(500);
    expect(res.headers.get('Retry-After')).toBeNull();
  });
});

vi.mock('../../services/warrantySync', () => ({
  upsertAgentWarranty: vi.fn(),
}));

vi.mock('../../services/warrantyWorker', () => ({
  queueWarrantySyncForDevice: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../services/inventoryChildSync', () => ({
  writeHardwareReport: vi.fn().mockResolvedValue(undefined),
  syncDeviceDisks: vi.fn(),
  syncDeviceNetwork: vi.fn(),
}));

vi.mock('../../services/softwareInventoryObservations', () => ({
  ingestSoftwareInventoryReport: vi.fn(),
  SoftwareInventoryObservationConflictError: class SoftwareInventoryObservationConflictError extends Error {},
  SoftwareInventoryLockTimeoutError: class SoftwareInventoryLockTimeoutError extends Error {},
}));

import { db, runAfterDbContextCommit } from '../../db';
import { detectReinstallCandidates } from '../../services/reinstallCandidates';
import { queueWarrantySyncForDevice } from '../../services/warrantyWorker';
import { writeHardwareReport } from '../../services/inventoryChildSync';
import {
  ingestSoftwareInventoryReport,
  SoftwareInventoryLockTimeoutError,
  SoftwareInventoryObservationConflictError,
} from '../../services/softwareInventoryObservations';
import { inventoryRoutes } from './inventory';

const V2_REPORT = {
  schemaVersion: 2,
  observationId: '11111111-1111-4111-8111-111111111111',
  collectorVersion: '0.105.1',
  observedAt: '2026-08-24T12:00:00.000Z',
  completeness: 'complete',
  expectedSources: ['windows:registry:hklm64'],
  succeededSources: ['windows:registry:hklm64'],
  failedSources: [],
  truncated: false,
  itemCount: 1,
  items: [{ name: 'Breeze Agent', version: '0.105.1' }],
} as const;

function mockDeviceLookup(device: { id: string; orgId: string; agentVersion?: string | null; possibleReplacementReason?: string | null; enrolledAt?: Date } | null) {
  vi.mocked(db.select).mockReturnValueOnce({
    from: vi.fn().mockReturnValue({
      where: vi.fn().mockReturnValue({
        limit: vi.fn().mockResolvedValue(device ? [device] : []),
      }),
    }),
  } as any);
}

function mockPriorHardware(row: { manufacturer?: string | null; serialNumber?: string | null } | null) {
  vi.mocked(db.select).mockReturnValueOnce({
    from: vi.fn().mockReturnValue({
      where: vi.fn().mockReturnValue({
        limit: vi.fn().mockResolvedValue(row ? [row] : []),
      }),
    }),
  } as any);
}

// The hardware write (device_hardware upsert + memory module sync) lives in
// services/inventoryChildSync.ts (mocked above) and runs in one transaction;
// the transaction mock hands the callback a sentinel tx so assertions can
// prove the write went through it.
const TX = { tx: true };
function mockHardwareUpsert() {
  vi.mocked(db.transaction).mockImplementation(async (fn: any) => fn(TX));
}

function makeApp() {
  const app = new Hono();
  app.use('*', async (c: any, next: any) => {
    c.set('agent', { orgId: 'org-1', agentId: 'agent-1', role: 'agent' });
    await next();
  });
  app.route('/agents', inventoryRoutes);
  return app;
}

async function postHardware(app: Hono, body: Record<string, unknown>) {
  return app.request('/agents/agent-1/hardware', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

const DELL = { manufacturer: 'Dell Inc.', serialNumber: '3S0HXB4', model: 'Dell Pro Slim QCS1250' };

describe('agent hardware inventory — warranty sync re-trigger (#1732)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('enqueues warranty sync when identity transitions empty -> populated (no prior row)', async () => {
    mockDeviceLookup({ id: 'device-1', orgId: 'org-1' });
    mockPriorHardware(null); // first hardware report — no existing row
    mockHardwareUpsert();

    const res = await postHardware(makeApp(), DELL);

    expect(res.status).toBe(200);
    expect(queueWarrantySyncForDevice).toHaveBeenCalledTimes(1);
    expect(queueWarrantySyncForDevice).toHaveBeenCalledWith('device-1');
  });

  it('enqueues warranty sync when prior row lacked manufacturer/serial', async () => {
    mockDeviceLookup({ id: 'device-1', orgId: 'org-1' });
    mockPriorHardware({ manufacturer: null, serialNumber: null });
    mockHardwareUpsert();

    const res = await postHardware(makeApp(), DELL);

    expect(res.status).toBe(200);
    expect(queueWarrantySyncForDevice).toHaveBeenCalledTimes(1);
  });

  it('enqueues when prior row had manufacturer but no serial (partial -> full)', async () => {
    mockDeviceLookup({ id: 'device-1', orgId: 'org-1' });
    mockPriorHardware({ manufacturer: 'Dell Inc.', serialNumber: null });
    mockHardwareUpsert();

    const res = await postHardware(makeApp(), DELL);

    expect(res.status).toBe(200);
    expect(queueWarrantySyncForDevice).toHaveBeenCalledTimes(1);
  });

  it('enqueues when prior row had serial but no manufacturer (partial -> full)', async () => {
    mockDeviceLookup({ id: 'device-1', orgId: 'org-1' });
    mockPriorHardware({ manufacturer: null, serialNumber: '3S0HXB4' });
    mockHardwareUpsert();

    const res = await postHardware(makeApp(), DELL);

    expect(res.status).toBe(200);
    expect(queueWarrantySyncForDevice).toHaveBeenCalledTimes(1);
  });

  it('does NOT enqueue on a routine re-report when identity was already known', async () => {
    mockDeviceLookup({ id: 'device-1', orgId: 'org-1' });
    mockPriorHardware({ manufacturer: 'Dell Inc.', serialNumber: '3S0HXB4' });
    mockHardwareUpsert();

    const res = await postHardware(makeApp(), DELL);

    expect(res.status).toBe(200);
    expect(queueWarrantySyncForDevice).not.toHaveBeenCalled();
  });

  it('does NOT enqueue when the new report has manufacturer but no serial', async () => {
    mockDeviceLookup({ id: 'device-1', orgId: 'org-1' });
    mockPriorHardware(null);
    mockHardwareUpsert();

    const res = await postHardware(makeApp(), { manufacturer: 'Dell Inc.', model: 'X' });

    expect(res.status).toBe(200);
    expect(queueWarrantySyncForDevice).not.toHaveBeenCalled();
  });

  it('does NOT enqueue when the new report has serial but no manufacturer', async () => {
    mockDeviceLookup({ id: 'device-1', orgId: 'org-1' });
    mockPriorHardware(null);
    mockHardwareUpsert();

    const res = await postHardware(makeApp(), { serialNumber: '3S0HXB4', model: 'X' });

    expect(res.status).toBe(200);
    expect(queueWarrantySyncForDevice).not.toHaveBeenCalled();
  });

  it('returns 404 and does not enqueue when device is not found', async () => {
    mockDeviceLookup(null);

    const res = await postHardware(makeApp(), DELL);

    expect(res.status).toBe(404);
    expect(writeHardwareReport).not.toHaveBeenCalled();
    expect(queueWarrantySyncForDevice).not.toHaveBeenCalled();
  });

  it('still returns 200 when warranty enqueue rejects (fire-and-forget)', async () => {
    mockDeviceLookup({ id: 'device-1', orgId: 'org-1' });
    mockPriorHardware(null);
    mockHardwareUpsert();
    vi.mocked(queueWarrantySyncForDevice).mockRejectedValueOnce(new Error('redis down'));

    const res = await postHardware(makeApp(), DELL);

    expect(res.status).toBe(200);
    expect(queueWarrantySyncForDevice).toHaveBeenCalledTimes(1);
  });
});

// #5351 — per-slot memory inventory rides the hardware report as an optional
// `memory` block. It is validated SEPARATELY: an invalid block is logged and
// ignored while the base hardware still saves; an absent block leaves stored
// memory untouched (older agents, failed collection).
describe('agent hardware inventory — memory modules (#5351)', () => {
  const MODULE = {
    slotKey: 'smbios:0x1100', locator: 'DIMM_A1', populated: true, capacityMb: 16384,
    memoryType: 'DDR4', speedMts: 3200,
  };
  const EMPTY_SLOT = { slotKey: 'smbios:0x1101', locator: 'DIMM_A2', populated: false };
  const MEMORY = { slotsTotal: 2, maxCapacityMb: 65536, soldered: false, modules: [MODULE, EMPTY_SLOT] };

  beforeEach(() => {
    vi.clearAllMocks();
    mockDeviceLookup({ id: 'device-1', orgId: 'org-1' });
    mockPriorHardware({ manufacturer: 'Dell Inc.', serialNumber: '3S0HXB4' });
    mockHardwareUpsert();
  });

  it('writes base hardware and the validated memory snapshot in one transaction', async () => {
    const res = await postHardware(makeApp(), { ...DELL, cpuModel: 'Xeon', memory: MEMORY });

    expect(res.status).toBe(200);
    expect(db.transaction).toHaveBeenCalledTimes(1);
    expect(writeHardwareReport).toHaveBeenCalledTimes(1);
    const [tx, device, hardware, memory, now] = vi.mocked(writeHardwareReport).mock.calls[0]!;
    expect(tx).toBe(TX);
    expect(device).toMatchObject({ id: 'device-1', orgId: 'org-1' });
    expect(hardware).toEqual({ ...DELL, cpuModel: 'Xeon' });
    expect(hardware).not.toHaveProperty('memory');
    expect(memory).toEqual(MEMORY);
    expect(now).toBeInstanceOf(Date);
  });

  it('passes null memory (leave stored memory untouched) when the block is absent', async () => {
    const res = await postHardware(makeApp(), DELL);

    expect(res.status).toBe(200);
    const [, , hardware, memory] = vi.mocked(writeHardwareReport).mock.calls[0]!;
    expect(hardware).toEqual(DELL);
    expect(memory).toBeNull();
  });

  it.each([
    ['modules missing', { slotsTotal: 4 }],
    ['over the 256-slot limit', { modules: Array.from({ length: 257 }, (_, i) => ({ ...MODULE, slotKey: `k${i}` })) }],
    ['duplicate slotKey', { modules: [MODULE, { ...MODULE, locator: 'DIMM_B1' }] }],
    ['bad types', { modules: [{ ...MODULE, capacityMb: 'lots' }] }],
    ['not an object', 'DDR4'],
  ])('ignores an invalid memory block (%s) but still saves base hardware', async (_label, badMemory) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const res = await postHardware(makeApp(), { ...DELL, memory: badMemory });

      expect(res.status).toBe(200);
      expect(writeHardwareReport).toHaveBeenCalledTimes(1);
      const [, , hardware, memory] = vi.mocked(writeHardwareReport).mock.calls[0]!;
      expect(hardware).toEqual(DELL);
      expect(memory).toBeNull();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('invalid memory block'));
    } finally {
      warn.mockRestore();
    }
  });

  it('passes productSku through to the hardware write (#9593)', async () => {
    const res = await postHardware(makeApp(), { ...DELL, productSku: '5S3F8EA#ABB' });

    expect(res.status).toBe(200);
    const [, , hardware] = vi.mocked(writeHardwareReport).mock.calls[0]!;
    expect(hardware).toEqual({ ...DELL, productSku: '5S3F8EA#ABB' });
  });

  it('never truncates an over-limit block into a partial snapshot', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const modules = Array.from({ length: 300 }, (_, i) => ({ ...MODULE, slotKey: `k${i}` }));
    await postHardware(makeApp(), { ...DELL, memory: { modules } });
    const [, , , memory] = vi.mocked(writeHardwareReport).mock.calls[0]!;
    expect(memory).toBeNull();
  });

  it('still rejects an invalid BASE hardware body with 400 and writes nothing', async () => {
    const res = await postHardware(makeApp(), { cpuCores: 'eight', memory: MEMORY });
    expect(res.status).toBe(400);
    expect(writeHardwareReport).not.toHaveBeenCalled();
  });
});

// Only the reinstall search: the same report may also defer a dynamic group
// re-evaluation (#13916), which inventoryHardwareGroupReevaluation.test.ts covers.
function reinstallDeferrals() {
  return vi.mocked(runAfterDbContextCommit).mock.calls.filter(([label]) => label === 'reinstall-candidates');
}

describe('agent hardware inventory — reinstall hints (#8318 §7.3)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Drop any once-queued lookups an earlier describe left unconsumed.
    vi.mocked(db.select).mockReset();
  });

  it('defers the candidate search until the request commits when the report carries a system UUID', async () => {
    mockDeviceLookup({ id: 'device-1', orgId: 'org-1', enrolledAt: new Date() });
    mockPriorHardware(null);
    mockHardwareUpsert();

    const res = await postHardware(makeApp(), { ...DELL, systemUuid: '4C4C4544-0042-3510-8051-B4C04F4D3132' });

    expect(res.status).toBe(200);
    const [, , hardware] = vi.mocked(writeHardwareReport).mock.calls[0]!;
    expect(hardware).toMatchObject({ systemUuid: '4c4c4544-0042-3510-8051-b4c04f4d3132' });
    expect(reinstallDeferrals()).toHaveLength(1);
    expect(detectReinstallCandidates).not.toHaveBeenCalled();
    const [, work] = reinstallDeferrals()[0]!;
    await (work as () => Promise<unknown>)();
    expect(detectReinstallCandidates).toHaveBeenCalledWith({ sourceDeviceId: 'device-1', trigger: 'hardware_report' });
  });

  it('runs no search without hardware evidence', async () => {
    mockDeviceLookup({ id: 'device-1', orgId: 'org-1', enrolledAt: new Date() });
    mockPriorHardware(null);
    mockHardwareUpsert();

    const res = await postHardware(makeApp(), { cpuModel: 'x', systemUuid: 'garbage' });

    expect(res.status).toBe(200);
    expect(reinstallDeferrals()).toEqual([]);
  });

  it('runs no search on a source already flagged with hardware evidence', async () => {
    mockDeviceLookup({ id: 'device-1', orgId: 'org-1', possibleReplacementReason: 'hardware', enrolledAt: new Date() });
    mockPriorHardware(null);
    mockHardwareUpsert();

    const res = await postHardware(makeApp(), DELL);

    expect(res.status).toBe(200);
    expect(reinstallDeferrals()).toEqual([]);
  });

  it('runs no search for a device enrolled long ago (no retroactive fleet sweep)', async () => {
    mockDeviceLookup({ id: 'device-1', orgId: 'org-1', enrolledAt: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000) });
    mockPriorHardware(null);
    mockHardwareUpsert();

    const res = await postHardware(makeApp(), { ...DELL, systemUuid: '4c4c4544-0042-3510-8051-b4c04f4d3132' });

    expect(res.status).toBe(200);
    expect(reinstallDeferrals()).toEqual([]);
  });
});
