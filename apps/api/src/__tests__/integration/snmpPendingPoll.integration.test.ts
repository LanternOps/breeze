/**
 * Real-PostgreSQL proof that SNMP results are stored only against the poll the
 * server sent last for that device, once. Agent connectivity and dispatch are
 * synthetic; no command leaves this process.
 */
import './setup';

import { randomUUID } from 'crypto';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { relayMock, decryptMock } = vi.hoisted(() => ({
  relayMock: {
    isAgentConnectedAnywhere: vi.fn(async () => true),
    dispatchCommandToAgent: vi.fn(async (_agentId: string, _command: { id: string }) => ({ status: 'sent' as const, via: 'local' as const })),
  },
  decryptMock: vi.fn((value: string | null) => value),
}));

vi.mock('bullmq', () => ({
  Queue: class {},
  Worker: class { close = vi.fn(); on = vi.fn(); },
  Job: class {},
}));
vi.mock('../../services/agentCommandRelay', () => ({
  isAgentConnectedAnywhere: relayMock.isAgentConnectedAnywhere,
  dispatchCommandToAgent: relayMock.dispatchCommandToAgent,
}));
vi.mock('../../services/snmpSecrets', () => ({ decryptSnmpSecret: decryptMock }));
vi.mock('../../services/redis', () => ({
  getRedis: vi.fn(() => null),
  getBullMQConnection: vi.fn(() => ({ host: 'localhost', port: 6379 })),
}));
vi.mock('../../jobs/workerObservability', () => ({ attachWorkerObservability: vi.fn() }));

import { devices, discoveredAssets, snmpDevices, snmpMetrics, snmpTemplates } from '../../db/schema';
import { __testables, shutdownSnmpWorker, type SnmpMetricResult } from '../../jobs/snmpWorker';
import { createOrganization, createPartner, createSite } from './db-utils';
import { getTestDb } from './setup';

const { processPollDevice, processPollResults } = __testables;
const METRICS: SnmpMetricResult[] = [{ oid: '1.3.6.1.2.1.1.3.0', name: 'sysUpTime', value: 42, timestamp: '2026-12-04T10:00:00.000Z' }];

async function seedOrgWithSnmpDevice(partnerId?: string) {
  const adminDb = getTestDb() as any;
  const partner = partnerId ? { id: partnerId } : await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const site = await createSite({ orgId: org.id });
  const agentId = `snmp-pending-${randomUUID()}`;
  await adminDb.insert(devices).values({
    orgId: org.id, siteId: site.id, agentId, hostname: 'poller', osType: 'linux', osVersion: 'test',
    architecture: 'amd64', agentVersion: 'test', status: 'online', isEphemeral: false,
  });
  const [asset] = await adminDb.insert(discoveredAssets).values({
    orgId: org.id, siteId: site.id, ipAddress: '192.0.2.50', hostname: 'switch', approvalStatus: 'approved',
  }).returning();
  const [template] = await adminDb.insert(snmpTemplates).values({
    orgId: org.id, name: 'Synthetic uptime', oids: [{ oid: '1.3.6.1.2.1.1.3.0' }],
  }).returning();
  const [snmp] = await adminDb.insert(snmpDevices).values({
    orgId: org.id, assetId: asset.id, name: 'Synthetic switch', ipAddress: '192.0.2.50', snmpVersion: 'v2c',
    community: 'synthetic-encrypted-community', templateId: template.id, isActive: true,
  }).returning();
  return { adminDb, partnerId: partner.id, org, snmp };
}

async function sendPoll(deviceId: string, orgId: string): Promise<string> {
  relayMock.dispatchCommandToAgent.mockClear();
  const out = await processPollDevice({ type: 'poll-device', deviceId, orgId });
  expect(out.dispatched).toBe(true);
  return (relayMock.dispatchCommandToAgent.mock.calls[0] as unknown as [string, { id: string }])[1].id;
}

async function metricCount(adminDb: any, deviceId: string): Promise<number> {
  const rows = await adminDb.select({ id: snmpMetrics.id }).from(snmpMetrics).where(eq(snmpMetrics.deviceId, deviceId));
  return rows.length;
}

async function pendingOf(adminDb: any, deviceId: string): Promise<string | null> {
  const [row] = await adminDb.select({ pendingPollId: snmpDevices.pendingPollId }).from(snmpDevices).where(eq(snmpDevices.id, deviceId));
  return row?.pendingPollId ?? null;
}

let a: Awaited<ReturnType<typeof seedOrgWithSnmpDevice>>;

beforeEach(async () => {
  vi.clearAllMocks();
  relayMock.isAgentConnectedAnywhere.mockResolvedValue(true);
  relayMock.dispatchCommandToAgent.mockResolvedValue({ status: 'sent', via: 'local' });
  a = await seedOrgWithSnmpDevice();
});

afterEach(async () => {
  await shutdownSnmpWorker();
});

describe('SNMP results are stored only against the pending poll (real database)', () => {
  it('records the sent poll as pending, stores its result once, and clears it', async () => {
    const pollId = await sendPoll(a.snmp.id, a.org.id);
    expect(await pendingOf(a.adminDb, a.snmp.id)).toBe(pollId);

    expect(await processPollResults({ type: 'process-poll-results', deviceId: a.snmp.id, pollId, protocol: 2, metrics: METRICS }))
      .toEqual({ metricsWritten: 1 });
    expect(await pendingOf(a.adminDb, a.snmp.id)).toBeNull();

    // A retry of the same result is refused.
    expect(await processPollResults({ type: 'process-poll-results', deviceId: a.snmp.id, pollId, protocol: 2, metrics: METRICS }))
      .toEqual({ metricsWritten: 0 });
    expect(await metricCount(a.adminDb, a.snmp.id)).toBe(1);
  });

  it('two polls in flight: the earlier result, arriving after the next poll was sent, is refused; the later one is stored', async () => {
    const first = await sendPoll(a.snmp.id, a.org.id);
    const second = await sendPoll(a.snmp.id, a.org.id);
    expect(first).not.toBe(second);

    expect(await processPollResults({ type: 'process-poll-results', deviceId: a.snmp.id, pollId: first, protocol: 2, metrics: METRICS }))
      .toEqual({ metricsWritten: 0 });
    expect(await pendingOf(a.adminDb, a.snmp.id)).toBe(second);
    expect(await processPollResults({ type: 'process-poll-results', deviceId: a.snmp.id, pollId: second, protocol: 2, metrics: METRICS }))
      .toEqual({ metricsWritten: 1 });
    expect(await metricCount(a.adminDb, a.snmp.id)).toBe(1);
  });

  it('a result naming another organization\'s device with this device\'s pending id is refused and consumes neither', async () => {
    const b = await seedOrgWithSnmpDevice(a.partnerId);
    const pollA = await sendPoll(a.snmp.id, a.org.id);
    const pollB = await sendPoll(b.snmp.id, b.org.id);

    expect(await processPollResults({ type: 'process-poll-results', deviceId: b.snmp.id, pollId: pollA, protocol: 2, metrics: METRICS }))
      .toEqual({ metricsWritten: 0 });
    expect(await metricCount(a.adminDb, b.snmp.id)).toBe(0);
    expect(await pendingOf(a.adminDb, a.snmp.id)).toBe(pollA);
    expect(await pendingOf(a.adminDb, b.snmp.id)).toBe(pollB);
  });

  it('two copies of one result processed at once store it once', async () => {
    const pollId = await sendPoll(a.snmp.id, a.org.id);
    const job = { type: 'process-poll-results' as const, deviceId: a.snmp.id, pollId, protocol: 2, metrics: METRICS };

    const outcomes = await Promise.all([processPollResults(job), processPollResults(job)]);

    expect(outcomes.map((o) => o.metricsWritten).sort()).toEqual([0, 1]);
    expect(await metricCount(a.adminDb, a.snmp.id)).toBe(1);
  });
});
