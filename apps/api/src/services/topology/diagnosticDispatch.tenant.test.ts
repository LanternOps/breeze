import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  run: null as Record<string, unknown> | null,
  sets: [] as Array<Record<string, unknown>>,
  insert: vi.fn(),
  transaction: vi.fn(),
}));

function chain(rows: unknown[]): any {
  const p: any = Promise.resolve(rows);
  for (const m of ['from', 'where', 'limit', 'returning']) p[m] = () => p;
  return p;
}

vi.mock('../../db', () => ({
  db: {
    select: vi.fn(() => chain(h.run ? [h.run] : [])),
    update: vi.fn(() => ({
      set: (values: Record<string, unknown>) => {
        h.sets.push(values);
        return chain([]);
      },
    })),
    transaction: h.transaction,
  },
  runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
  withSystemDbAccessContext: vi.fn((fn: () => unknown) => fn()),
}));
vi.mock('../commandQueueInsert', () => ({ insertQueuedCommandInTransaction: h.insert }));

import { tenantReads, tenantStateByDevice } from '../../__tests__/tenantWorkFixture';
import { dispatchTopologyDiagnosticRun } from './diagnosticDispatch';

const NOW = new Date('2026-12-01T00:00:00.000Z');
const SCOPE = { orgId: 'org-1', siteId: 'site-1' };

describe('dispatchTopologyDiagnosticRun: device of a tenant that is not active', () => {
  beforeEach(() => {
    h.sets.length = 0;
    h.insert.mockReset();
    h.transaction.mockReset();
    h.run = {
      id: 'run-1',
      orgId: SCOPE.orgId,
      siteId: SCOPE.siteId,
      state: 'queued',
      recipeId: 'gateway_reachability',
      policyId: null,
      requesterAuthority: null,
      requesterId: 'user-1',
      commandId: null,
      cancelRequestedAt: null,
      deadline: new Date(NOW.getTime() + 600_000),
      queueDeadline: new Date(NOW.getTime() + 300_000),
      plan: { steps: [{ kind: 'ping' }], reasons: [] },
      originSnapshot: { deviceId: 'device-off', agentId: 'agent-1' },
    };
  });

  it('settles the run as cancelled with the reason, mints no command and delivers nothing', async () => {
    tenantStateByDevice.set('device-off', null);
    const deliver = vi.fn();

    await expect(dispatchTopologyDiagnosticRun(SCOPE, 'run-1', { now: NOW, deliver })).resolves.toBeUndefined();

    expect(tenantReads).toEqual([{ deviceId: 'device-off', commandType: 'network_diagnostic' }]);
    expect(h.sets[0]).toEqual({ state: 'cancelled', failureReason: 'tenant_inactive', finishedAt: NOW, updatedAt: NOW });
    expect(h.sets[1]).toMatchObject({ nextAttemptAt: null });
    expect(h.transaction).not.toHaveBeenCalled();
    expect(h.insert).not.toHaveBeenCalled();
    expect(deliver).not.toHaveBeenCalled();
  });
});
