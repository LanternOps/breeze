import { describe, expect, it, vi } from 'vitest';

vi.mock('../../db', () => ({ db: {}, runAfterDbContextCommit: vi.fn() }));
vi.mock('../commandQueue', () => ({
  CommandTypes: { SOFTWARE_UNINSTALL: 'software_uninstall' },
  queueCommandForExecution: vi.fn(),
}));

import { queueRemovalCommands, REMOVAL_QUEUE_BATCH_SIZE, type RemovalCommandPlan } from './run';

const RUN = '44444444-4444-4444-8444-444444444441';

function plan(n: number, versions: string[] = ['1.0']): RemovalCommandPlan {
  return { runId: RUN, orgId: 'org-1', deviceId: `device-${n}`, hostname: `host-${n}`, versions };
}

describe('queueRemovalCommands', () => {
  it('queues one software_uninstall per device and installed version with the C3 payload', async () => {
    const queue = vi.fn(async () => ({ command: { id: `cmd-${queue.mock.calls.length}`, status: 'pending' } }));
    const out = await queueRemovalCommands([plan(1, ['1.0', '2.0']), plan(2, [])], { name: 'Example App', userId: 'user-1' }, queue as never);

    expect(queue.mock.calls).toEqual([
      ['device-1', 'software_uninstall', { name: 'Example App', version: '1.0', source: 'software_inventory', removalRunId: RUN }, { userId: 'user-1', preferHeartbeat: false, deferDelivery: true }],
      ['device-1', 'software_uninstall', { name: 'Example App', version: '2.0', source: 'software_inventory', removalRunId: RUN }, { userId: 'user-1', preferHeartbeat: false, deferDelivery: true }],
      // No reported version: one command without a version.
      ['device-2', 'software_uninstall', { name: 'Example App', source: 'software_inventory', removalRunId: RUN }, { userId: 'user-1', preferHeartbeat: false, deferDelivery: true }],
    ]);
    expect(out.map((r) => [r.deviceId, r.commandIds.length, r.error ?? null])).toEqual([['device-1', 2, null], ['device-2', 1, null]]);
  });

  it('with keep removing, stamps the Default Blocklist policyId on each command (#8959 W4a)', async () => {
    const queue = vi.fn(async () => ({ command: { id: 'cmd', status: 'pending' } }));
    await queueRemovalCommands([plan(1, ['1.0', '2.0'])], { name: 'Example App', userId: 'user-1', policyId: 'policy-1' }, queue as never);
    expect(queue.mock.calls.map((call) => (call as unknown[])[2])).toEqual([
      { name: 'Example App', version: '1.0', source: 'software_inventory', removalRunId: RUN, policyId: 'policy-1' },
      { name: 'Example App', version: '2.0', source: 'software_inventory', removalRunId: RUN, policyId: 'policy-1' },
    ]);
  });

  it('uses queueCommandForExecution with preferHeartbeat false', async () => {
    const queue = vi.fn(async () => ({ command: { id: 'cmd', status: 'pending' } }));
    await queueRemovalCommands([plan(1)], { name: 'Example App', userId: 'user-1' }, queue as never);
    expect(queue).toHaveBeenCalledWith('device-1', 'software_uninstall', expect.any(Object), expect.objectContaining({ preferHeartbeat: false }));
  });

  it('queues in batches of 50, in sequence', async () => {
    expect(REMOVAL_QUEUE_BATCH_SIZE).toBe(50);
    let inFlight = 0;
    let maxInFlight = 0;
    const queue = vi.fn(async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 0));
      inFlight -= 1;
      return { command: { id: 'cmd', status: 'pending' } };
    });
    const batches: number[] = [];
    await queueRemovalCommands(
      Array.from({ length: 120 }, (_, i) => plan(i)),
      { name: 'Example App', userId: 'user-1', onBatch: (size) => batches.push(size) },
      queue as never,
    );
    expect(queue).toHaveBeenCalledTimes(120);
    expect(maxInFlight).toBe(1);
    expect(batches).toEqual([50, 50, 20]);
  });

  it('defers every push and hands it back, a held automatic uninstall or not (#14841)', async () => {
    const deliver = vi.fn(async () => undefined);
    const queue = vi.fn(async () => ({ command: { id: 'cmd', status: 'pending' }, deliver }));
    const out = await queueRemovalCommands(
      [plan(1), plan(2)], { name: 'Example App', userId: 'user-1' }, queue as never,
    );
    expect(queue.mock.calls.map((call) => (call as unknown[])[3])).toEqual([
      { userId: 'user-1', preferHeartbeat: false, deferDelivery: true },
      { userId: 'user-1', preferHeartbeat: false, deferDelivery: true },
    ]);
    // Not pushed here: the caller runs them once its transaction has committed.
    expect(deliver).not.toHaveBeenCalled();
    expect(out.map((o) => o.deliveries)).toEqual([[deliver], [deliver]]);
  });

  it('a device whose command could not be queued is reported with the refusal and the rest still queue', async () => {
    const queue = vi.fn(async (deviceId: string) => (deviceId === 'device-1'
      ? { error: 'Device is offline and the command cannot wait' }
      : { command: { id: 'cmd-2', status: 'pending' } }));
    const out = await queueRemovalCommands([plan(1), plan(2)], { name: 'Example App', userId: 'user-1' }, queue as never);
    expect(out).toEqual([
      expect.objectContaining({ deviceId: 'device-1', commandIds: [], error: 'Device is offline and the command cannot wait' }),
      expect.objectContaining({ deviceId: 'device-2', commandIds: ['cmd-2'] }),
    ]);
  });

  it('a command the dispatch seam cancelled at once counts as refused, and every refused version is kept', async () => {
    const queue = vi.fn(async (_deviceId: string, _type: string, payload: Record<string, unknown>) => (payload.version === '1.0'
      ? { command: { id: 'cmd-1', status: 'cancelled' }, error: 'Cancelled: device is waiting to be assigned', refusal: 'cancelled' }
      : payload.version === '2.0'
        ? { error: 'Agent too old', refusal: 'bitlocker_agent_too_old' }
        : { command: { id: 'cmd-3', status: 'pending' } }));
    const [out] = await queueRemovalCommands([plan(1, ['1.0', '2.0', '3.0'])], { name: 'Example App', userId: 'user-1' }, queue as never);
    expect(out!.commandIds).toEqual(['cmd-3']);
    expect(out!.refused).toEqual([
      { version: '1.0', refusal: 'cancelled', error: 'Cancelled: device is waiting to be assigned', commandId: 'cmd-1' },
      { version: '2.0', refusal: 'bitlocker_agent_too_old', error: 'Agent too old', commandId: null },
    ]);
    expect(out!.error).toBe('1.0: Cancelled: device is waiting to be assigned; 2.0: Agent too old');
  });
});
