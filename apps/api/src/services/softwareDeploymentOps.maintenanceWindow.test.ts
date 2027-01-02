/**
 * Which maintenance window a new deployment may name. The window has to be one
 * of the organization's own for every request; that it is scheduled and has not
 * ended is asked only of a maintenance deployment, the one that waits for it.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { selectQueue, createSoftwareDeploymentMock } = vi.hoisted(() => ({
  selectQueue: [] as unknown[][],
  createSoftwareDeploymentMock: vi.fn(),
}));

function chain(rows: unknown[]): any {
  const p: any = Promise.resolve(rows);
  for (const m of ['from', 'where', 'limit', 'innerJoin', 'leftJoin', 'orderBy']) p[m] = () => p;
  return p;
}

vi.mock('../db', () => ({
  db: { select: vi.fn(() => chain(selectQueue.shift() ?? [])) },
}));
vi.mock('../middleware/auth', () => ({
  withAuthDbAccessContext: vi.fn(async (_auth: unknown, fn: () => Promise<unknown>) => fn()),
}));
vi.mock('./softwareDeployment', () => ({ createSoftwareDeployment: createSoftwareDeploymentMock }));
vi.mock('./deploymentTargetResolver', () => ({
  resolveDeploymentTargets: vi.fn(async () => ['dddddddd-dddd-4ddd-8ddd-000000000001']),
}));

import { createSoftwareDeploymentFromRequest, type CreateDeploymentPayload } from './softwareDeploymentOps';

const WINDOW = '44444444-4444-4444-8444-444444444444';
const VERSION = '22222222-2222-4222-8222-222222222222';
const CATALOG = '11111111-1111-4111-8111-111111111111';
const HOUR = 3_600_000;

function run(scheduleType: string, window: Record<string, unknown> | null) {
  selectQueue.push(
    window ? [{ id: WINDOW, ...window }] : [],
    [{ id: VERSION, catalogId: CATALOG }],
    [{ id: CATALOG, orgId: null, name: 'App', integrationProvider: null }],
  );
  return createSoftwareDeploymentFromRequest({
    auth: {} as never,
    permissions: undefined,
    orgId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    payload: {
      name: 'App',
      softwareVersionId: VERSION,
      deploymentType: 'install',
      targetType: 'devices',
      targetIds: ['dddddddd-dddd-4ddd-8ddd-000000000001'],
      // Requests say 'maintenance'; stored rows also carry 'maintenance_window'.
      scheduleType: scheduleType as CreateDeploymentPayload['scheduleType'],
      ...(scheduleType === 'scheduled' ? { scheduledAt: new Date(Date.now() + HOUR).toISOString() } : {}),
      maintenanceWindowId: WINDOW,
    },
    createdBy: 'user-1',
    deliveries: [],
    audit: vi.fn(),
  });
}

beforeEach(() => {
  selectQueue.length = 0;
  createSoftwareDeploymentMock.mockReset().mockResolvedValue({ deploymentId: 'dep', deployment: { id: 'dep' }, status: 'pending' });
});

describe('createSoftwareDeploymentFromRequest: maintenance window', () => {
  const ended = () => ({ status: 'scheduled', endTime: new Date(Date.now() - 60_000) });
  const cancelled = () => ({ status: 'cancelled', endTime: new Date(Date.now() + HOUR) });
  const usable = () => ({ status: 'scheduled', endTime: new Date(Date.now() + HOUR) });

  it.each(['maintenance', 'maintenance_window'])('schedule type %s: a window that ended or is not scheduled is refused', async (type) => {
    for (const [window, message] of [[ended(), /already ended/i], [cancelled(), /is cancelled/i]] as const) {
      selectQueue.length = 0;
      expect(await run(type, window)).toEqual({ status: 400, body: { error: expect.stringMatching(message) } });
    }
    expect(createSoftwareDeploymentMock).not.toHaveBeenCalled();
    selectQueue.length = 0;
    expect(await run(type, usable())).toMatchObject({ status: 201 });
  });

  it.each(['immediate', 'scheduled'])('schedule type %s: the state of the window is not asked', async (type) => {
    for (const window of [ended(), cancelled()]) {
      selectQueue.length = 0;
      expect(await run(type, window)).toMatchObject({ status: 201 });
    }
    expect(createSoftwareDeploymentMock).toHaveBeenCalledTimes(2);
  });

  it.each(['maintenance', 'maintenance_window', 'immediate', 'scheduled'])(
    'schedule type %s: a window that is not one of the organization is refused', async (type) => {
      expect(await run(type, null)).toEqual({ status: 400, body: { error: 'Maintenance window not found in this organization' } });
      expect(createSoftwareDeploymentMock).not.toHaveBeenCalled();
    },
  );
});
