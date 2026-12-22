import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TOPOLOGY_INTERFACE_POLL_CAPABILITY } from '@breeze/shared';

const h = vi.hoisted(() => ({
  selects: [] as unknown[][],
  sets: [] as Array<Record<string, unknown>>,
  insert: vi.fn(),
  readProfile: vi.fn(),
}));

function chain(rows: unknown[]): any {
  const p: any = Promise.resolve(rows);
  for (const m of ['from', 'where', 'orderBy', 'limit', 'for', 'returning']) p[m] = () => p;
  return p;
}

vi.mock('../../db', () => ({
  db: {
    select: vi.fn(() => chain(h.selects.shift() ?? [])),
    update: vi.fn(() => ({
      set: (values: Record<string, unknown>) => {
        h.sets.push(values);
        return chain([]);
      },
    })),
    transaction: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  },
  runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
  withSystemDbAccessContext: vi.fn((fn: () => unknown) => fn()),
  withDbTransaction: vi.fn((fn: () => unknown) => fn()),
}));
vi.mock('../commandQueueInsert', () => ({ insertQueuedCommandInTransaction: h.insert }));
vi.mock('./collectionAuthority', () => ({ revokeTopologyTelemetrySources: vi.fn() }));
vi.mock('./monitoringAuthority', () => ({
  freezeTopologyArmAuthority: vi.fn(),
  requireHumanArmingSession: vi.fn(),
  topologyArmAuthorityRecordSchema: {},
  withTopologyArmAuthority: vi.fn(async (_record: unknown, scope: unknown, _flags: unknown, fn: (ctx: unknown, live: unknown) => Promise<unknown>) => ({
    ok: true,
    value: await fn({ scope }, { permissionVersion: 1 }),
  })),
}));
vi.mock('./telemetryArmFence', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./telemetryArmFence')>()),
  fenceTopologyTelemetryArm: vi.fn(async () => ({ ok: true, interfaces: [] })),
  readCollectorRoot: vi.fn(async () => ({
    currentBaseline: { capabilities: [{ ...TOPOLOGY_INTERFACE_POLL_CAPABILITY, supported: true }] },
  })),
  readTelemetryCredentialProfile: h.readProfile,
}));

import { tenantReads, tenantStateByDevice } from '../../__tests__/tenantWorkFixture';
import { dispatchDueTopologyTelemetryArms } from './telemetryArms';

const NOW = new Date('2026-12-01T00:00:00.000Z');

function arm(id: string, collectorDeviceId: string) {
  return {
    id,
    orgId: 'org-1',
    siteId: 'site-1',
    state: 'armed',
    generation: 1,
    collectorDeviceId,
    credentialProfileId: 'profile-1',
    intervalSeconds: 300,
    expiresAt: new Date(NOW.getTime() + 86_400_000),
    authorityActor: {},
    authorityKey: 'key-1',
  };
}

describe('dispatchDueTopologyTelemetryArms: collector of a tenant that is not active', () => {
  beforeEach(() => {
    h.selects.length = 0;
    h.sets.length = 0;
    h.insert.mockReset();
    h.readProfile.mockReset();
    h.readProfile.mockResolvedValue(null);
  });

  it('skips the arm and moves its next poll on, and still processes the next arm', async () => {
    const off = arm('arm-off', 'collector-off');
    const next = arm('arm-next', 'collector-on');
    tenantStateByDevice.set('collector-off', null);
    h.selects.push(
      [off, next], // due arms
      [off], // locked
      [], // in-flight poll
      [next], // locked
      [], // in-flight poll
    );

    const result = await dispatchDueTopologyTelemetryArms({ now: NOW });

    // The refused arm is skipped, not blocked; the next arm reaches its own
    // credential check (absent here, so it blocks on that, after the tenant read).
    expect(result).toEqual({ dispatched: 0, skipped: 1, blocked: 1 });
    expect(tenantReads.map((r) => r.deviceId)).toEqual(['collector-off', 'collector-on']);
    expect(h.sets[0]).toEqual({ nextPollAt: new Date(NOW.getTime() + 300_000), updatedAt: NOW });
    expect(h.readProfile).toHaveBeenCalledTimes(1);
    expect(h.insert).not.toHaveBeenCalled();
  });
});
