/**
 * #13183 — `GET /software/deployments` rows carry the fleet request id that
 * joins them (`requestId: string | null`).
 *
 * Also the status, the counts and the summary of a `policy_window` deployment,
 * and that the other schedules keep theirs.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { selectQueue } = vi.hoisted(() => ({ selectQueue: [] as unknown[][] }));

function chain(rows: unknown[]): any {
  const p: any = Promise.resolve(rows);
  for (const m of ['from', 'where', 'limit', 'offset', 'orderBy', 'groupBy', 'innerJoin', 'leftJoin']) p[m] = () => p;
  return p;
}

// Only the results read asks it, and it brings the whole fan-out with it.
vi.mock('./policyWindowStart', () => ({}));
vi.mock('../db', () => ({
  db: { select: vi.fn(() => chain(selectQueue.shift() ?? [])) },
}));

import {
  computeSoftwareDeploymentAggregateStatus,
  getDeploymentStatusMap,
  getSoftwareDeploymentSummary,
  listSoftwareDeployments,
} from './softwareDeploymentQueries';

const ORG = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

beforeEach(() => {
  selectQueue.length = 0;
});

describe('listSoftwareDeployments', () => {
  it('a row carries requestId, and null for a deployment no fleet request made', async () => {
    selectQueue.push(
      // the page: one fleet row, one row read as a driver without the column would return it
      [
        { id: 'dep-1', orgId: ORG, name: 'Fleet', requestId: 'req-1', createdAt: new Date() },
        { id: 'dep-2', orgId: ORG, name: 'Plain', createdAt: new Date() },
      ],
      [{ count: 2 }],
      // status rows
      [],
    );

    const result = await listSoftwareDeployments({
      auth: {} as never,
      permissions: undefined,
      orgId: ORG,
      page: 1,
      limit: 25,
    });

    expect(result.data.map((row) => [row.id, row.requestId])).toEqual([
      ['dep-1', 'req-1'],
      ['dep-2', null],
    ]);
  });
});

type Mix = Partial<Record<'pending' | 'running' | 'downloading' | 'installing' | 'completed' | 'failed' | 'cancelled', number>>;
const groupsOf = (mix: Mix) => Object.entries(mix).map(([status, count]) => ({ status, count: count! }));

describe('the status of a policy window deployment', () => {
  const status = (mix: Mix, started: boolean) =>
    computeSoftwareDeploymentAggregateStatus(groupsOf(mix), { scheduleType: 'policy_window', started });

  it.each<[name: string, mix: Mix, started: boolean, expected: string]>([
    ['with no rows it is cancelled', {}, false, 'cancelled'],
    ['with no rows it is cancelled, also after the start', {}, true, 'cancelled'],
    ['all pending and not started is pending', { pending: 3 }, false, 'pending'],
    ['all pending after the start is in progress', { pending: 3 }, true, 'in_progress'],
    ['a policy window deployment with a failed and a waiting device is in progress', { failed: 1, pending: 1 }, true, 'in_progress'],
    ['a device that ended before the first start leaves the rest in progress', { failed: 1, pending: 1 }, false, 'in_progress'],
    ['a completed and a waiting device are in progress', { completed: 1, pending: 1 }, true, 'in_progress'],
    ['a cancelled and a waiting device are in progress', { cancelled: 1, pending: 1 }, true, 'in_progress'],
    ['an install that runs is in progress', { installing: 1, failed: 1, completed: 1 }, true, 'in_progress'],
    ['all completed is completed', { completed: 2 }, true, 'completed'],
    ['all cancelled is cancelled', { cancelled: 2 }, true, 'cancelled'],
    ['completed and failed is completed with errors', { completed: 1, failed: 1 }, true, 'completed_with_errors'],
    ['completed and cancelled is completed with errors', { completed: 1, cancelled: 1 }, true, 'completed_with_errors'],
    ['all failed is failed, also when no device ever started', { failed: 2 }, false, 'failed'],
    ['failed and cancelled without a completed one is failed', { failed: 1, cancelled: 1 }, true, 'failed'],
  ])('%s', (_name, mix, started, expected) => {
    expect(status(mix, started)).toBe(expected);
  });

  it('the other schedules keep every result', () => {
    // One letter per mix of the five kinds of row, in the order of the mask;
    // written down from the rule as it was before policy_window existed.
    const kinds = ['pending', 'installing', 'completed', 'failed', 'cancelled'] as const;
    const letter = { pending: 'p', in_progress: 'i', completed: 'c', completed_with_errors: 'e', failed: 'f', cancelled: 'x' };
    const before = 'ppiiciiiffiieeiixiiiiiiiffiieeii';
    const run = (schedule?: { scheduleType: string; started: boolean }) => Array.from({ length: 2 ** kinds.length }, (_, mask) =>
      letter[computeSoftwareDeploymentAggregateStatus(
        kinds.filter((_kind, bit) => mask & (1 << bit)).map((kind) => ({ status: kind, count: 2 })),
        schedule,
      )]).join('');

    expect(run()).toBe(before);
    for (const scheduleType of ['immediate', 'scheduled', 'maintenance', 'maintenance_window']) {
      for (const started of [false, true]) {
        expect(run({ scheduleType, started }), `${scheduleType}, started ${started}`).toBe(before);
      }
    }
  });
});

describe('the counts of a policy window deployment', () => {
  const rows = [
    { deploymentId: 'dep-1', status: 'pending', count: 5, waiting: 3 },
    { deploymentId: 'dep-1', status: 'failed', count: 1, waiting: 0 },
  ];

  it('waiting is a part of pending', async () => {
    selectQueue.push(rows);
    const map = await getDeploymentStatusMap([{ id: 'dep-1', scheduleType: 'policy_window', dispatchedAt: new Date() }]);
    expect(map.get('dep-1')).toEqual({
      status: 'in_progress',
      counts: { pending: 5, waiting: 3, inProgress: 0, completed: 0, failed: 1, cancelled: 0, total: 6 },
    });
  });

  it('counts only pending rows as waiting', async () => {
    selectQueue.push([{ deploymentId: 'dep-1', status: 'cancelled', count: 2, waiting: 2 }]);
    const map = await getDeploymentStatusMap([{ id: 'dep-1', scheduleType: 'policy_window', dispatchedAt: null }]);
    expect(map.get('dep-1')!.counts).toMatchObject({ pending: 0, waiting: 0, cancelled: 2, total: 2 });
  });

  it('a deployment of another schedule has no waiting count', async () => {
    selectQueue.push(rows);
    const map = await getDeploymentStatusMap([{ id: 'dep-1', scheduleType: 'scheduled', dispatchedAt: new Date() }]);
    expect(map.get('dep-1')!.counts).not.toHaveProperty('waiting');
  });

  it('one that has not started is pending, and one without rows is cancelled', async () => {
    selectQueue.push([{ deploymentId: 'dep-1', status: 'pending', count: 2, waiting: 2 }]);
    const map = await getDeploymentStatusMap([
      { id: 'dep-1', scheduleType: 'policy_window', dispatchedAt: null },
      { id: 'dep-2', scheduleType: 'policy_window', dispatchedAt: null },
    ]);
    expect(map.get('dep-1')!.status).toBe('pending');
    expect(map.get('dep-2')).toEqual({
      status: 'cancelled',
      counts: { pending: 0, waiting: 0, inProgress: 0, completed: 0, failed: 0, cancelled: 0, total: 0 },
    });
  });
});

describe('getSoftwareDeploymentSummary', () => {
  const summary = (rows: Array<{ mix: Mix; dispatched: boolean; scheduleType: string }>) => {
    selectQueue.push(rows.flatMap(({ mix, dispatched, scheduleType }, i): unknown[] => {
      const base = {
        deploymentId: `dep-${i}`,
        scheduleType,
        dispatchedAt: dispatched ? new Date() : null,
        createdAt: new Date(),
        lastCompletedAt: null,
      };
      const groups = groupsOf(mix);
      return groups.length === 0
        ? [{ ...base, status: null, count: 0 }]
        : groups.map((group) => ({ ...base, ...group }));
    }));
    return getSoftwareDeploymentSummary({ auth: {} as never, permissions: undefined, orgId: ORG });
  };
  const none = { active: 0, scheduled: 0, completedLast7d: 0, failedLast7d: 0 };

  it.each<[name: string, mix: Mix, dispatched: boolean, expected: Partial<typeof none>]>([
    ['one that has not started is scheduled', { pending: 2 }, false, { scheduled: 1 }],
    ['a started one is active', { pending: 2 }, true, { active: 1 }],
    ['one with a device that ended before the first start is active', { pending: 1, cancelled: 1 }, false, { active: 1 }],
    ['a failed and a waiting device are active', { pending: 1, failed: 1 }, true, { active: 1 }],
    ['a finished one is completed', { completed: 2 }, true, { completedLast7d: 1 }],
    ['a finished one with a failed device is failed', { completed: 1, failed: 1 }, true, { failedLast7d: 1 }],
    ['one that failed is failed, also when no device ever started', { failed: 2 }, false, { failedLast7d: 1 }],
    ['one that is completed counts, also when the start was not noted', { completed: 2 }, false, { completedLast7d: 1 }],
    ['a cancelled one is nowhere', { cancelled: 2 }, false, {}],
    ['one without rows is nowhere', {}, false, {}],
  ])('policy window: %s', async (_name, mix, dispatched, expected) => {
    expect(await summary([{ mix, dispatched, scheduleType: 'policy_window' }])).toEqual({ ...none, ...expected });
  });

  it('the other schedules count as before', async () => {
    expect(await summary([
      { mix: { pending: 1 }, dispatched: false, scheduleType: 'scheduled' },
      { mix: {}, dispatched: false, scheduleType: 'maintenance' },
      { mix: { failed: 1 }, dispatched: false, scheduleType: 'scheduled' },
      { mix: { pending: 1 }, dispatched: true, scheduleType: 'immediate' },
      { mix: { completed: 1 }, dispatched: true, scheduleType: 'immediate' },
      { mix: { failed: 1 }, dispatched: true, scheduleType: 'immediate' },
    ])).toEqual({ active: 1, scheduled: 2, completedLast7d: 1, failedLast7d: 1 });
  });
});
