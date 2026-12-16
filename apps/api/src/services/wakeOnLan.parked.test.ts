import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./wakeAttempts', () => ({
  openOrJoinWakeAttempt: vi.fn(async () => ({ attemptId: '11111111-1111-4111-8111-111111111111', joined: false })),
  recordWakeRefusal: vi.fn(async () => {}),
  applyWakeRelayResult: vi.fn(async () => {}),
}));

// Devices parked in a holding org, by id. The helper's query is proven against
// Postgres in parkedCommandDelivery.integration.test.ts.
const parkedDeviceIds = vi.hoisted(() => new Set<string>());
vi.mock('./unassignedPool/deliveryEligibility', async () => ({
  ...(await vi.importActual<typeof import('./unassignedPool/deliveryEligibility')>(
    './unassignedPool/deliveryEligibility',
  )),
  isParkedDevice: vi.fn(async (_reader: unknown, deviceId: string) => parkedDeviceIds.has(deviceId)),
}));

const { selectMock, insertMock } = vi.hoisted(() => ({ selectMock: vi.fn(), insertMock: vi.fn() }));
vi.mock('../db', () => ({
  withSystemDbAccessContext: (fn: () => unknown) => fn(),
  db: {
    select: (...a: unknown[]) => selectMock(...(a as [])),
    insert: (...a: unknown[]) => insertMock(...(a as [])),
    update: () => ({ set: () => ({ where: async () => {} }) }),
  },
}));
vi.mock('./commandDispatch', () => ({
  claimPendingCommandForDelivery: vi.fn(),
  releaseClaimedCommandDelivery: vi.fn(),
}));
vi.mock('./agentRouting', async () => ({
  isConnectedHere: vi.fn(() => true),
  isOnline: vi.fn(async () => true),
  dispatch: vi.fn(async () => ({ status: 'sent', via: 'local' })),
  // The real mapping, so a change to it reaches this suite (#13656 W2c).
  dispatchDisposition: (await vi.importActual<typeof import('./agentCommandRelay')>('./agentCommandRelay')).dispatchDisposition,
}));
vi.mock('./commandQueue', () => ({ CommandTypes: { WAKE_ON_LAN: 'wake_on_lan' } }));
// No Wake-on-LAN policy applies: the gate is covered in wakeOnLan.test.ts.
vi.mock('./wakeAvailability', async () => ({
  ...(await vi.importActual<typeof import('./wakeAvailability')>('./wakeAvailability')),
  resolveWakeAvailability: vi.fn(async (ids: readonly string[]) => new Map(ids.map(id => [id, {
    show: true, mode: 'none', state: 'no_data', testWakeAllowed: false, flaggedTimeouts: false,
  }]))),
}));

import { dispatchWake } from './wakeOnLan';
import { dispatch as sendCommandToAgent } from './agentRouting';
import { tenantStateByDevice } from '../__tests__/tenantWorkFixture';

const TARGET = '11111111-1111-4111-8111-111111111111';

describe('dispatchWake for a device parked in a holding org', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    parkedDeviceIds.clear();
    selectMock.mockReturnValue({
      from: () => ({
        where: () => ({
          limit: async () => [{ id: TARGET, orgId: 'pool-org', siteId: 'pool-site', hostname: 'h' }],
        }),
      }),
    });
  });

  it('refuses before resolving a relay or writing a command', async () => {
    parkedDeviceIds.add(TARGET);

    const result = await dispatchWake(TARGET, 'user-1');

    expect(result).toMatchObject({ ok: false, code: 'DEVICE_PENDING_ASSIGNMENT' });
    // Only the target lookup ran: no MAC, subnet or relay reads.
    expect(selectMock).toHaveBeenCalledTimes(1);
    expect(insertMock).not.toHaveBeenCalled();
    expect(sendCommandToAgent).not.toHaveBeenCalled();
  });
  it('refuses when the chosen relay is parked, before the relay row is written', async () => {
    const RELAY = '22222222-2222-4222-8222-222222222222';
    /** One select chain answering `rows` however it is terminated. */
    const chain = (rows: unknown[]) => {
      const where = () => Object.assign(Promise.resolve(rows), {
        limit: async () => rows,
        groupBy: () => ({ orderBy: () => ({ limit: async () => rows }) }),
        orderBy: () => Object.assign(Promise.resolve(rows), { limit: async () => rows }),
      });
      return { from: () => ({ where }) };
    };
    selectMock
      .mockReturnValueOnce(chain([{ id: TARGET, orgId: 'org-1', siteId: 'site-1', hostname: 'target' }]))
      .mockReturnValueOnce(chain([{ mac: 'aa:bb:cc:dd:ee:ff', isPrimary: true, updatedAt: new Date() }]))
      .mockReturnValueOnce(chain([])) // Recent MAC history.
      .mockReturnValueOnce(chain([{ ip: '192.168.1.20', mask: '255.255.255.0', lastSeen: new Date() }]))
      .mockReturnValueOnce(chain([{ id: RELAY, agentId: 'relay-agent', hostname: 'relay', siteId: 'site-1', status: 'online' }]));
    parkedDeviceIds.add(RELAY);

    const prepared = await dispatchWake(TARGET, 'user-1', { relayDeviceIdOverride: RELAY });
    const result = prepared.ok ? await prepared.deliver() : prepared;

    expect(result).toMatchObject({ ok: false, code: 'DEVICE_PENDING_ASSIGNMENT' });
    expect(insertMock).not.toHaveBeenCalled();
    expect(sendCommandToAgent).not.toHaveBeenCalled();
  });
});

describe('dispatchWake for a device whose organization or partner is not active', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    parkedDeviceIds.clear();
    tenantStateByDevice.clear();
    selectMock.mockReturnValue({
      from: () => ({
        where: () => ({
          limit: async () => [{ id: TARGET, orgId: 'org-off', siteId: 'site-1', hostname: 'h' }],
        }),
      }),
    });
  });

  it('refuses with TENANT_INACTIVE before resolving a relay or writing a command', async () => {
    tenantStateByDevice.set(TARGET, null);

    const result = await dispatchWake(TARGET, 'user-1');

    expect(result).toMatchObject({ ok: false, code: 'TENANT_INACTIVE' });
    expect(selectMock).toHaveBeenCalledTimes(1);
    expect(insertMock).not.toHaveBeenCalled();
    expect(sendCommandToAgent).not.toHaveBeenCalled();
  });
});

describe('dispatchWake when the push claim cancels the wake command', () => {
  it('reports COMMAND_CANCELLED with the reason and sends nothing', async () => {
    const { claimPendingCommandForDelivery, releaseClaimedCommandDelivery } = await import('./commandDispatch');
    vi.clearAllMocks();
    parkedDeviceIds.clear();
    const RELAY = '22222222-2222-4222-8222-222222222222';
    const chain = (rows: unknown[]) => {
      const where = () => Object.assign(Promise.resolve(rows), {
        limit: async () => rows,
        groupBy: () => ({ orderBy: () => ({ limit: async () => rows }) }),
        orderBy: () => Object.assign(Promise.resolve(rows), { limit: async () => rows }),
      });
      return { from: () => ({ where }) };
    };
    selectMock
      .mockReturnValueOnce(chain([{ id: TARGET, orgId: 'org-1', siteId: 'site-1', hostname: 'target' }]))
      .mockReturnValueOnce(chain([{ mac: 'aa:bb:cc:dd:ee:ff', isPrimary: true, updatedAt: new Date() }]))
      .mockReturnValueOnce(chain([])) // Recent MAC history.
      .mockReturnValueOnce(chain([{ ip: '192.168.1.20', mask: '255.255.255.0', lastSeen: new Date() }]))
      .mockReturnValueOnce(chain([{ id: RELAY, agentId: 'relay-agent', hostname: 'relay', siteId: 'site-1', status: 'online' }]));
    insertMock.mockReturnValue({
      values: () => Object.assign(Promise.resolve(undefined), {
        returning: async () => [{ id: 'wake-cmd' }],
      }),
    });
    vi.mocked(claimPendingCommandForDelivery).mockResolvedValue({
      status: 'cancelled', id: 'wake-cmd', reason: 'requester_inactive',
    });

    const prepared = await dispatchWake(TARGET, 'user-1', { relayDeviceIdOverride: RELAY });
    const result = prepared.ok ? await prepared.deliver() : prepared;

    expect(result).toMatchObject({
      ok: false,
      code: 'COMMAND_CANCELLED',
      message: expect.stringContaining('requester_inactive'),
    });
    expect(sendCommandToAgent).not.toHaveBeenCalled();
    expect(releaseClaimedCommandDelivery).not.toHaveBeenCalled();
  });
});

describe('dispatchWake pushes to the relay agent id read in the claim (#8318 §6.4)', () => {
  it('sends to the claim agent id, not the one the relay selection read before it', async () => {
    const { claimPendingCommandForDelivery, releaseClaimedCommandDelivery } = await import('./commandDispatch');
    vi.clearAllMocks();
    parkedDeviceIds.clear();
    const RELAY = '22222222-2222-4222-8222-222222222222';
    const chain = (rows: unknown[]) => {
      const where = () => Object.assign(Promise.resolve(rows), {
        limit: async () => rows,
        groupBy: () => ({ orderBy: () => ({ limit: async () => rows }) }),
        orderBy: () => Object.assign(Promise.resolve(rows), { limit: async () => rows }),
      });
      return { from: () => ({ where }) };
    };
    selectMock
      .mockReturnValueOnce(chain([{ id: TARGET, orgId: 'org-1', siteId: 'site-1', hostname: 'target' }]))
      .mockReturnValueOnce(chain([{ mac: 'aa:bb:cc:dd:ee:ff', isPrimary: true, updatedAt: new Date() }]))
      .mockReturnValueOnce(chain([])) // Recent MAC history.
      .mockReturnValueOnce(chain([{ ip: '192.168.1.20', mask: '255.255.255.0', lastSeen: new Date() }]))
      // The relay as read before the claim.
      .mockReturnValueOnce(chain([{ id: RELAY, agentId: 'relay-agent', hostname: 'relay', siteId: 'site-1', status: 'online' }]));
    insertMock.mockReturnValue({
      values: () => Object.assign(Promise.resolve(undefined), {
        returning: async () => [{ id: 'wake-cmd' }],
      }),
    });
    // A reattach / re-enroll of the relay committed between that read and the claim.
    vi.mocked(claimPendingCommandForDelivery).mockResolvedValue({
      status: 'claimed', id: 'wake-cmd', executedAt: new Date(), agentId: 'relay-agent-after-reattach',
    });
    vi.mocked(sendCommandToAgent).mockResolvedValue({ status: 'sent', via: 'local' });

    const prepared = await dispatchWake(TARGET, 'user-1', { relayDeviceIdOverride: RELAY });
    const result = prepared.ok ? await prepared.deliver() : prepared;

    expect(result).toMatchObject({ ok: true, commandId: 'wake-cmd' });
    expect(sendCommandToAgent).toHaveBeenCalledTimes(1);
    expect(vi.mocked(sendCommandToAgent).mock.calls[0]![0]).toBe('relay-agent-after-reattach');
    expect(releaseClaimedCommandDelivery).not.toHaveBeenCalled();
  });
});
