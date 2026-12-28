/**
 * An SNMP poll is recorded the same whether its result comes back over the
 * agent's websocket or over HTTP, against real Postgres and Redis. The agent
 * parses its output into `result` only for the websocket; over HTTP the same
 * output comes alone.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterAll, expect, it } from 'vitest';

import { withDbAccessContext } from '../../db';
import { deviceCommands, devices, discoveredAssets, snmpDevices, snmpMetrics, snmpTemplates } from '../../db/schema';
import { __testables, getSnmpQueue, shutdownSnmpWorker } from '../../jobs/snmpWorker';
import { createAgentWsHandlers } from '../../routes/agentWs';
import { commandsRoutes } from '../../routes/agents/commands';
import { createOrganization, createPartner, createSite } from './db-utils';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);
const OID = '1.3.6.1.2.1.1.3.0';
type Output = { status: 'completed' | 'failed'; stdout?: string; error?: string };

async function poll(transport: 'websocket' | 'http', build: (snmpDeviceId: string) => Output) {
  const db = getTestDb();
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const site = await createSite({ orgId: org.id });
  const agentId = `agent-${randomUUID()}`;
  const [device] = await db.insert(devices).values({
    orgId: org.id, siteId: site.id, agentId, hostname: 'poller', osType: 'linux', osVersion: 'test', architecture: 'amd64',
    agentVersion: 'test', status: 'online', lastSeenAt: new Date(), enrolledAt: new Date(),
  }).returning({ id: devices.id });
  const [asset] = await db.insert(discoveredAssets).values({
    orgId: org.id, siteId: site.id, ipAddress: '192.0.2.50', hostname: 'switch', approvalStatus: 'approved',
  }).returning({ id: discoveredAssets.id });
  const [template] = await db.insert(snmpTemplates).values({ orgId: org.id, name: 'Uptime', oids: [{ oid: OID }] }).returning({ id: snmpTemplates.id });
  const [snmp] = await db.insert(snmpDevices).values({
    orgId: org.id, assetId: asset!.id, name: 'Switch', ipAddress: '192.0.2.50', snmpVersion: 'v2c', community: 'synthetic', templateId: template!.id, isActive: true,
  }).returning({ id: snmpDevices.id });
  const [command] = await db.insert(deviceCommands).values({
    deviceId: device!.id, type: 'snmp_poll', targetRole: 'agent', status: 'sent', payload: { deviceId: snmp!.id },
  }).returning({ id: deviceCommands.id });
  const commandId = command!.id;
  await db.update(snmpDevices).set({ pendingPollId: commandId }).where(eq(snmpDevices.id, snmp!.id));

  const output = build(snmp!.id);
  const identity = { installIncarnation: 1, deviceId: device!.id, agentId, orgId: org.id, partnerId: partner.id, siteId: site.id };
  if (transport === 'websocket') {
    const socket = { send: () => {} } as never;
    const handlers = createAgentWsHandlers(agentId, identity);
    await handlers.onOpen({}, socket);
    await handlers.onMessage({ data: JSON.stringify({
      type: 'command_result', commandId, ...output, ...(output.stdout && !output.error ? { result: JSON.parse(output.stdout) } : {}),
    }) } as MessageEvent, socket);
    await handlers.onClose({}, socket);
  } else {
    const app = new Hono();
    app.use('*', async (c, next) => {
      c.set('agent', { ...identity, role: 'agent' });
      await withDbAccessContext(
        { scope: 'organization', orgId: org.id, accessibleOrgIds: [org.id], accessiblePartnerIds: [], currentPartnerId: null },
        async () => { await next(); },
      );
    });
    app.route('/agents', commandsRoutes);
    const res = await app.request(`/agents/${agentId}/commands/${commandId}/result`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(output),
    });
    expect(res.status, await res.text()).toBe(200);
  }

  const queued = await getSnmpQueue().getJob(`snmp-result-${commandId}`);
  if (queued) await __testables.processPollResults(queued.data as never);
  const metrics = await db.select({ oid: snmpMetrics.oid, value: snmpMetrics.value }).from(snmpMetrics).where(eq(snmpMetrics.deviceId, snmp!.id));
  const [row] = await db.select({
    pending: snmpDevices.pendingPollId, status: snmpDevices.lastStatus, error: snmpDevices.lastError, failures: snmpDevices.consecutiveFailures,
  }).from(snmpDevices).where(eq(snmpDevices.id, snmp!.id));
  return { queued: !!queued, metrics, row };
}

const answer = (extra: Record<string, unknown>) => (deviceId: string): Output =>
  ({ status: 'completed', stdout: JSON.stringify({ deviceId, protocol: 2, ...extra }) });
const metric = { oid: OID, name: 'sysUpTime', value: 42, timestamp: '2026-12-04T10:00:00.000Z' };

afterAll(async () => { await shutdownSnmpWorker(); });

runDb('stores the metrics of a poll and clears it', async () => {
  const overHttp = await poll('http', answer({ success: true, metrics: [metric] }));
  expect(overHttp).toMatchObject({ queued: true, metrics: [{ oid: OID, value: '42' }], row: { pending: null, error: null } });
  expect(overHttp).toEqual(await poll('websocket', answer({ success: true, metrics: [metric] })));
});

runDb('records a poll the device could not make', async () => {
  const overHttp = await poll('http', answer({ success: false, metrics: [] }));
  expect(overHttp).toMatchObject({ queued: false, metrics: [], row: { pending: null, error: 'SNMP poll failed' } });
  expect(overHttp).toEqual(await poll('websocket', answer({ success: false, metrics: [] })));
});

runDb('keeps the error of a failed command', async () => {
  const failed = (): Output => ({ status: 'failed', error: 'request timeout' });
  const overHttp = await poll('http', failed);
  expect(overHttp).toMatchObject({ queued: false, metrics: [], row: { pending: null, error: 'request timeout' } });
  expect(overHttp).toEqual(await poll('websocket', failed));
});
