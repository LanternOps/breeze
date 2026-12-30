import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The agent-reported role rule through the heartbeat route itself: what the
// beat writes to the device row, and the audit rows it leaves behind.

const { createAuditLogAsyncMock } = vi.hoisted(() => ({
  createAuditLogAsyncMock: vi.fn(async (_params: unknown): Promise<void> => undefined),
}));
vi.mock('../../services/auditService', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/auditService')>()),
  createAuditLogAsync: createAuditLogAsyncMock,
}));

import { setupHeartbeatHarness, beat, resetSelects, deviceUpdateSets } from './heartbeatTestHarness';
import { __resetRefusalAuditAggregatorForTests, flushAggregatedRefusals } from '../../services/refusalAuditAggregator';
import { writeAuditEvent } from '../../services/auditEvents';

/** Audit rows for withheld role reports, whether written at once or by the refusal aggregator. */
const withheldRows = () => [
  ...vi.mocked(writeAuditEvent).mock.calls.map((call) => call[1] as unknown as Record<string, any>),
  ...createAuditLogAsyncMock.mock.calls.map((call) => (call as unknown[])[0] as Record<string, any>),
].filter((row) => row.action === 'device.role.self_reported_privileged_flip_blocked');

// A UUID for the device row and the agent's device, so the audit row keeps it as its resource.
const DEVICE_ID = '0d0d0d0d-0000-4000-8000-000000000001';

async function beatAs(stored: { deviceRole: string; deviceRoleSource: string }, reported: string) {
  resetSelects({ ...stored, id: DEVICE_ID });
  const resp = await beat({ deviceRole: reported }, { deviceId: DEVICE_ID });
  expect(resp.status).toBe(200);
}

describe('POST /agents/:id/heartbeat — agent-reported device role', () => {
  beforeEach(() => {
    setupHeartbeatHarness();
    __resetRefusalAuditAggregatorForTests();
    createAuditLogAsyncMock.mockClear();
  });

  afterEach(() => {
    __resetRefusalAuditAggregatorForTests();
  });

  it('a server whose agent reports another role keeps the server role', async () => {
    await beatAs({ deviceRole: 'server', deviceRoleSource: 'auto' }, 'workstation');
    expect(deviceUpdateSets().some((set) => 'deviceRole' in set)).toBe(false);
  });

  it('a change between roles outside the server role is written', async () => {
    await beatAs({ deviceRole: 'workstation', deviceRoleSource: 'auto' }, 'nas');
    expect(deviceUpdateSets().some((set) => set.deviceRole === 'nas')).toBe(true);
    await flushAggregatedRefusals();
    expect(withheldRows()).toHaveLength(0);
  });

  it.each(['workstation', 'server'])('a %s whose agent reports unknown keeps its role, and nothing is recorded', async (stored) => {
    await beatAs({ deviceRole: stored, deviceRoleSource: 'auto' }, 'unknown');
    expect(deviceUpdateSets().some((set) => 'deviceRole' in set)).toBe(false);
    await flushAggregatedRefusals();
    expect(withheldRows()).toHaveLength(0);
  });

  it('a device still on unknown takes the role its agent reports', async () => {
    await beatAs({ deviceRole: 'unknown', deviceRoleSource: 'auto' }, 'workstation');
    expect(deviceUpdateSets().some((set) => set.deviceRole === 'workstation')).toBe(true);
  });

  it('the same withheld report over many heartbeats leaves one audit row; a different one leaves a second', async () => {
    for (let interval = 0; interval < 4; interval++) {
      for (let i = 0; i < 3; i++) await beatAs({ deviceRole: 'server', deviceRoleSource: 'auto' }, 'workstation');
      await flushAggregatedRefusals();
    }
    expect(withheldRows()).toHaveLength(1);
    expect(withheldRows()[0]).toMatchObject({
      orgId: 'org-1',
      actorType: 'agent',
      resourceType: 'device',
      resourceId: DEVICE_ID,
      result: 'denied',
    });
    expect(withheldRows()[0]!.details).toMatchObject({ sample: { from: 'server', reported: 'workstation' } });

    await beatAs({ deviceRole: 'server', deviceRoleSource: 'auto' }, 'nas');
    await flushAggregatedRefusals();
    expect(withheldRows()).toHaveLength(2);
    expect(withheldRows()[1]!.details).toMatchObject({ sample: { from: 'server', reported: 'nas' } });
    expect(withheldRows()[1]).toMatchObject({ resourceId: DEVICE_ID });
  });

  it('two different withheld reports within one interval leave a row each, and their repeats none', async () => {
    await beatAs({ deviceRole: 'server', deviceRoleSource: 'auto' }, 'workstation');
    await beatAs({ deviceRole: 'server', deviceRoleSource: 'auto' }, 'nas');
    await flushAggregatedRefusals();
    expect(withheldRows().map((row) => [row.resourceId, row.details.sample])).toEqual([
      [DEVICE_ID, { from: 'server', reported: 'workstation' }],
      [DEVICE_ID, { from: 'server', reported: 'nas' }],
    ]);
    await beatAs({ deviceRole: 'server', deviceRoleSource: 'auto' }, 'workstation');
    await beatAs({ deviceRole: 'server', deviceRoleSource: 'auto' }, 'nas');
    await flushAggregatedRefusals();
    expect(withheldRows()).toHaveLength(2);
  });
});
