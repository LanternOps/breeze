/**
 * #13202 Task 3b.5 against real Postgres: why a patch job's restart was held,
 * on the device's summary row, through the same entry points production uses
 * (the finalizer's helper with no context held, and the heartbeat's event
 * entry point under the agent's organization context).
 */
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import type { DbAccessContext } from '../db';
import { createOrganization, createPartner } from '../__tests__/integration/db-utils';
import { getTestDb } from '../__tests__/integration/setup';
import { requestLikeFromSnapshot } from './auditEvents';
import { recordPatchRestartNotSent } from './patchRestartHold';
import { recordRestartBitLockerEvents } from './restartBitLockerEvents';

type Fixture = { orgId: string; deviceId: string; otherDeviceId: string; jobId: string };

function agentContext(orgId: string): DbAccessContext {
  return { scope: 'organization', orgId, accessibleOrgIds: [orgId], accessiblePartnerIds: [], userId: null };
}

async function insertDevice(orgId: string, siteId: string): Promise<string> {
  const [row] = await getTestDb().execute(sql`
    INSERT INTO devices (org_id, site_id, agent_id, hostname, os_type, os_version, architecture, agent_version)
    VALUES (${orgId}, ${siteId}, ${`agent-${randomUUID()}`}, ${`host-${randomUUID()}`}, 'windows', '11', 'amd64', '0.140.0')
    RETURNING id
  `) as unknown as Array<{ id: string }>;
  return row!.id;
}

async function createFixture(): Promise<Fixture> {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const [site] = await getTestDb().execute(sql`
    INSERT INTO sites (org_id, name) VALUES (${org.id}, ${`Patch hold ${randomUUID()}`}) RETURNING id
  `) as unknown as Array<{ id: string }>;
  const deviceId = await insertDevice(org.id, site!.id);
  const otherDeviceId = await insertDevice(org.id, site!.id);
  const [job] = await getTestDb().execute(sql`
    INSERT INTO patch_jobs (org_id, name, status) VALUES (${org.id}, 'Patch Tuesday', 'completed') RETURNING id
  `) as unknown as Array<{ id: string }>;
  return { orgId: org.id, deviceId, otherDeviceId, jobId: job!.id };
}

async function insertCommand(deviceId: string, type: string, payload: Record<string, unknown>): Promise<string> {
  const [row] = await getTestDb().execute(sql`
    INSERT INTO device_commands (device_id, type, payload, status)
    VALUES (${deviceId}, ${type}, ${JSON.stringify(payload)}::jsonb, 'sent')
    RETURNING id
  `) as unknown as Array<{ id: string }>;
  return row!.id;
}

async function summaryRows(jobId: string, deviceId: string) {
  return await getTestDb().execute(sql`
    SELECT status, restart_hold_reason, reboot_required FROM patch_job_results
    WHERE job_id = ${jobId} AND device_id = ${deviceId} AND patch_id IS NULL
  `) as unknown as Array<{ status: string; restart_hold_reason: string | null; reboot_required: boolean }>;
}

async function tooOldAudits(deviceId: string) {
  return await getTestDb().execute(sql`
    SELECT actor_type, result, details FROM audit_logs
    WHERE resource_id = ${deviceId} AND action = 'device.reboot.bitlocker_agent_too_old'
  `) as unknown as Array<{ actor_type: string; result: string; details: Record<string, unknown> }>;
}

const hex = () => randomUUID().replaceAll('-', '');
const failedEvent = (owner: string) => ({ id: hex(), outcome: 'failed', atUnixMs: Date.now(), source: 'reboot', owner, error: 'access denied' });

describe('patch restart hold (real Postgres)', () => {
  const notSent = (f: Fixture) => recordPatchRestartNotSent({
    patchJobId: f.jobId, deviceId: f.deviceId, orgId: f.orgId, agentVersion: '0.130.0', minAgentVersion: '0.140.0',
  });

  it('creates the summary row with the reason and writes one audit entry; a second finalize writes none', async () => {
    const f = await createFixture();
    await expect(notSent(f)).resolves.toBe(true);
    await expect(notSent(f)).resolves.toBe(false);

    expect(await summaryRows(f.jobId, f.deviceId)).toEqual([
      { status: 'completed', restart_hold_reason: 'bitlocker_agent_too_old', reboot_required: false },
    ]);
    const audits = await tooOldAudits(f.deviceId);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ actor_type: 'system', result: 'failure' });
    expect(audits[0]!.details).toMatchObject({ patchJobId: f.jobId, agentVersion: '0.130.0', minAgentVersion: '0.140.0' });
  });

  it('sets the reason on the summary row the job already wrote, leaving its status', async () => {
    const f = await createFixture();
    await getTestDb().execute(sql`
      INSERT INTO patch_job_results (job_id, device_id, patch_id, status) VALUES (${f.jobId}, ${f.deviceId}, NULL, 'failed')
    `);
    await expect(notSent(f)).resolves.toBe(true);
    expect(await summaryRows(f.jobId, f.deviceId)).toEqual([
      { status: 'failed', restart_hold_reason: 'bitlocker_agent_too_old', reboot_required: false },
    ]);
    expect(await tooOldAudits(f.deviceId)).toHaveLength(1);
  });

  it('records a failed suspend on the patch job restart the event names (heartbeat entry point)', async () => {
    const f = await createFixture();
    const commandId = await insertCommand(f.deviceId, 'schedule_reboot', { delayMinutes: 15, patchJobId: f.jobId });
    const ev = failedEvent(commandId);
    const ctx = { deviceId: f.deviceId, orgId: f.orgId, agentId: `agent-${f.deviceId}`, c: requestLikeFromSnapshot({}) };
    await expect(recordRestartBitLockerEvents(agentContext(f.orgId), ctx, [ev])).resolves.toEqual([ev.id]);
    expect(await summaryRows(f.jobId, f.deviceId)).toEqual([
      { status: 'completed', restart_hold_reason: 'bitlocker_suspend_failed', reboot_required: false },
    ]);
  });

  it('keeps the first reason', async () => {
    const f = await createFixture();
    await notSent(f);
    const commandId = await insertCommand(f.deviceId, 'schedule_reboot', { patchJobId: f.jobId });
    const ctx = { deviceId: f.deviceId, orgId: f.orgId, agentId: `agent-${f.deviceId}`, c: requestLikeFromSnapshot({}) };
    await recordRestartBitLockerEvents(agentContext(f.orgId), ctx, [failedEvent(commandId)]);
    expect((await summaryRows(f.jobId, f.deviceId)).map((r) => r.restart_hold_reason)).toEqual(['bitlocker_agent_too_old']);
  });

  it.each([
    ['another device\'s restart', 'other', 'schedule_reboot'],
    ['a command of another type', 'own', 'reboot'],
  ])('ignores %s, and still acknowledges the event', async (_name, whose, type) => {
    const f = await createFixture();
    const commandId = await insertCommand(whose === 'own' ? f.deviceId : f.otherDeviceId, type, { patchJobId: f.jobId });
    const ev = failedEvent(commandId);
    const ctx = { deviceId: f.deviceId, orgId: f.orgId, agentId: `agent-${f.deviceId}`, c: requestLikeFromSnapshot({}) };
    await expect(recordRestartBitLockerEvents(agentContext(f.orgId), ctx, [ev])).resolves.toEqual([ev.id]);
    expect(await summaryRows(f.jobId, f.deviceId)).toEqual([]);
    expect(await summaryRows(f.jobId, f.otherDeviceId)).toEqual([]);
  });

  it('ignores a restart naming a patch job of another organization', async () => {
    const f = await createFixture();
    const other = await createFixture();
    const commandId = await insertCommand(f.deviceId, 'schedule_reboot', { patchJobId: other.jobId });
    const ev = failedEvent(commandId);
    const ctx = { deviceId: f.deviceId, orgId: f.orgId, agentId: `agent-${f.deviceId}`, c: requestLikeFromSnapshot({}) };
    await expect(recordRestartBitLockerEvents(agentContext(f.orgId), ctx, [ev])).resolves.toEqual([ev.id]);
    expect(await summaryRows(other.jobId, f.deviceId)).toEqual([]);
  });
});
