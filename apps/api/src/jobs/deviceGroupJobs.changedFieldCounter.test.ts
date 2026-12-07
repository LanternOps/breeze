/**
 * `breeze_device_group_reeval_changed_field_total{field}` (#13184 W1a): which
 * changed fields per-device group re-evaluation jobs carry, read by the
 * operator before the org-group benchmark (operator step O1).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ select: vi.fn(), emit: vi.fn() }));

vi.mock('bullmq', () => ({ Queue: class {}, Worker: class {}, Job: class {} }));
vi.mock('../services/redis', () => ({ getBullMQConnection: () => ({}) }));
vi.mock('./workerObservability', () => ({ attachWorkerObservability: vi.fn() }));
vi.mock('../db', () => ({
  db: { select: mocks.select },
  withSystemDbAccessContext: async (fn: () => Promise<unknown>) => fn(),
  runAfterDbContextCommit: vi.fn(),
}));
vi.mock('../db/schema', () => ({ devices: { id: 'id', orgId: 'orgId' } }));
vi.mock('../events/deviceEvents', () => ({
  createDeviceChangeEvent: (type: string, deviceId: string, orgId: string, changedFields: string[]) => ({ type, deviceId, orgId, changedFields }),
  emitDeviceChange: mocks.emit,
  initializeDeviceEventHandlers: vi.fn(),
}));

import { metricsRegistry } from '../services/metricsRegistry';
import {
  DEVICE_GROUP_REEVAL_CHANGED_FIELD_METRIC, processDeviceGroupReevaluation, type DeviceGroupReevaluationJobData,
} from './deviceGroupJobs';

const ORG = 'aaaa0000-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

function job(changedFields: string[], eventType: DeviceGroupReevaluationJobData['eventType'] = 'device.updated'): DeviceGroupReevaluationJobData {
  return {
    type: 'group-reevaluation', deviceId: 'dddd0001-dddd-4ddd-8ddd-dddddddddddd', orgId: ORG,
    eventType, changedFields, reason: 'test', queuedAt: '2026-12-06T10:00:00.000Z',
  };
}

function deviceFound(found: boolean) {
  mocks.select.mockReturnValue({ from: () => ({ where: () => ({ limit: () => Promise.resolve(found ? [{ orgId: ORG }] : []) }) }) });
}

async function counts(): Promise<Record<string, number>> {
  const metric = metricsRegistry.getSingleMetric(DEVICE_GROUP_REEVAL_CHANGED_FIELD_METRIC);
  expect(metric).toBeDefined();
  const { values } = await metric!.get();
  return Object.fromEntries(values.map((value) => [String(value.labels.field), value.value]));
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.emit.mockResolvedValue(undefined);
  metricsRegistry.getSingleMetric(DEVICE_GROUP_REEVAL_CHANGED_FIELD_METRIC)?.reset();
});

describe('changed-field counter', () => {
  it('is registered under its name', () => {
    expect(DEVICE_GROUP_REEVAL_CHANGED_FIELD_METRIC).toBe('breeze_device_group_reeval_changed_field_total');
  });

  it('counts each changed field once per processed job', async () => {
    deviceFound(true);
    await processDeviceGroupReevaluation(job(['status', 'hostname', 'status']));
    await processDeviceGroupReevaluation(job(['status']));
    expect(await counts()).toEqual({ status: 2, hostname: 1 });
  });

  it('counts every custom field under one label', async () => {
    deviceFound(true);
    await processDeviceGroupReevaluation(job(['custom.asset_tag', 'custom.owner']));
    expect(await counts()).toEqual({ custom: 1 });
  });

  it('counts a created device under its own label', async () => {
    deviceFound(true);
    await processDeviceGroupReevaluation(job([], 'device.created'));
    expect(await counts()).toEqual({ 'device.created': 1 });
  });

  it('counts nothing for a job whose device is gone', async () => {
    deviceFound(false);
    await processDeviceGroupReevaluation(job(['status']));
    expect(await counts()).toEqual({});
  });
});
