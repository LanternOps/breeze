import { beforeEach, describe, expect, it, vi } from 'vitest';

const { updateMock } = vi.hoisted(() => ({ updateMock: vi.fn() }));

vi.mock('bullmq', () => ({ Queue: class {}, Worker: class {}, Job: class {} }));

vi.mock('../db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../db')>();
  return {
    ...actual,
    db: { ...actual.db, update: (...args: unknown[]) => updateMock(...(args as [])) },
  };
});

vi.mock('../services/redis', () => ({
  getRedisConnection: vi.fn(() => ({})),
  getBullMQConnection: vi.fn(() => ({ host: 'localhost', port: 6379 })),
  isBullMQAvailable: vi.fn(() => true),
}));

import { deploymentResults, restoreJobs } from '../db/schema';
import { propagateTimedOutDeviceCommand } from './staleCommandReaper';

const completedAt = new Date('2027-01-02T00:00:00Z');
const setMock = vi.fn();

/** The tables updated for one expired command of this type. */
async function tablesUpdated(commandType: string | undefined): Promise<unknown[]> {
  await propagateTimedOutDeviceCommand({
    commandId: '00000000-0000-4000-8000-0000000000aa',
    payload: null,
    errorMsg: 'expired',
    completedAt,
    kind: 'expired',
    commandType,
  });
  return updateMock.mock.calls.map(([table]) => table);
}

describe('staleCommandReaper deployment_results update', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    setMock.mockReturnValue({ where: () => Promise.resolve([]) });
    updateMock.mockReturnValue({ set: setMock });
  });

  it.each([['software_install'], [undefined]])('fails the deployment result when the command type is %s', async (commandType) => {
    expect(await tablesUpdated(commandType)).toEqual([deploymentResults, restoreJobs]);
    expect(setMock).toHaveBeenCalledWith({ status: 'failed', errorMessage: 'expired', completedAt });
  });

  it('issues no deployment_results update for another command type', async () => {
    expect(await tablesUpdated('reboot')).toEqual([restoreJobs]);
  });
});
