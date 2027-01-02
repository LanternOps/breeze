/** The reaper on generic deployment rows: the agent was never asked, so it must not be blamed. */
import { expect, it, vi } from 'vitest';

const { sets, update, select } = vi.hoisted(() => ({
  sets: [] as Array<Record<string, any>>, update: vi.fn(), select: vi.fn(),
}));
vi.mock('bullmq', () => ({ Queue: class {}, Worker: class {}, Job: class {} }));
vi.mock('../db', async (importOriginal) => ({ ...await importOriginal<typeof import('../db')>(), db: { select, update } }));

import { DEPLOYMENT_NOT_SENT_TO_DEVICE_ERROR } from '../services/deploymentSending';
import { reapStaleDeploymentDevices } from './staleCommandReaper';

it('records that the deployment was not sent, and keeps the other fields and the statuses', async () => {
  select
    .mockReturnValueOnce({ from: () => ({ innerJoin: () => ({ where: () => ({ limit: async () => [{ id: 'dd-1', deploymentId: 'dep-1' }] }) }) }) })
    .mockReturnValueOnce({ from: () => ({ where: () => ({ limit: async () => [] }) }) })
    .mockReturnValueOnce({ from: () => ({ where: async () => [{ failedCount: 1, totalCount: 1 }] }) });
  update.mockImplementation(() => ({
    set: (values: Record<string, any>) => {
      sets.push(values);
      return { where: () => Object.assign(Promise.resolve(), { returning: async () => [{ id: 'dd-1' }] }) };
    },
  }));

  expect(await reapStaleDeploymentDevices()).toBe(1);
  expect(sets[0]).toEqual({
    status: 'failed', completedAt: expect.any(Date),
    result: { error: DEPLOYMENT_NOT_SENT_TO_DEVICE_ERROR, timedOutBy: 'server' },
  });
  expect(sets[0]!.result.error).toMatch(/not sent to the device/);
  expect(sets[0]!.result.error).not.toMatch(/agent|respon|timeout/i);
  expect(sets[1]).toEqual({ status: 'failed', completedAt: expect.any(Date) });
});
