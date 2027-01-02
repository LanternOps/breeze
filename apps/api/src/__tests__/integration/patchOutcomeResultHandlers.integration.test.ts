/**
 * One handler for every transport (#14129, plan W2a Task 4): an `install_patches` result submitted over
 * the HTTP route finalizes the patch job device AND stores its outcomes, and the finalizer applies the
 * spec §7.3 status rule (`missing` fails a patch winget called installed; `updated` completes one
 * winget called failed). Real PostgreSQL, real agent auth, `breeze_app` under RLS.
 */
import './setup';

import { createHash, randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { and, eq } from 'drizzle-orm';
import { deviceCommands, devices, patchInstallOutcomes, patchJobResults, patchJobs, patches } from '../../db/schema';
import { agentRoutes } from '../../routes/agents';
import { createDevice, createOrganization, createPartner, createSite } from './db-utils';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);

const app = new Hono();
app.route('/api/v1/agents', agentRoutes);

async function seed() {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const site = await createSite({ orgId: org.id });
  const { id: deviceId } = await createDevice({ orgId: org.id, siteId: site.id });
  const token = `brz_${randomUUID().replaceAll('-', '')}`;
  const [device] = await getTestDb().update(devices)
    .set({ agentTokenHash: createHash('sha256').update(token).digest('hex'), status: 'online' })
    .where(eq(devices.id, deviceId))
    .returning({ agentId: devices.agentId });
  return { orgId: org.id, deviceId, agentId: device!.agentId!, token };
}

async function wingetPatch(name: string) {
  const [patch] = await getTestDb().insert(patches).values({
    source: 'third_party', externalId: `winget:${name}.${randomUUID().slice(0, 6)}`, title: name,
  }).returning();
  return patch!;
}

async function queuedJob(orgId: string, deviceId: string, patchIds: string[]) {
  const [job] = await getTestDb().insert(patchJobs).values({
    orgId, name: 'outcome job', patches: { patchIds }, targets: { deviceIds: [deviceId] },
    status: 'running', startedAt: new Date(), devicesTotal: 1, devicesPending: 0, devicesQueued: 1,
  }).returning();
  await getTestDb().insert(patchJobResults).values(
    patchIds.map((patchId) => ({ jobId: job!.id, deviceId, patchId, status: 'queued' as const })),
  );
  return job!;
}

async function sentCommand(deviceId: string, payload: Record<string, unknown>) {
  const [row] = await getTestDb().insert(deviceCommands).values({
    deviceId, type: 'install_patches', payload, status: 'sent', executedAt: new Date(),
  }).returning();
  return row!;
}

const post = (s: { agentId: string; token: string }, commandId: string, body: unknown) => app.request(
  `/api/v1/agents/${s.agentId}/commands/${commandId}/result`,
  { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${s.token}` }, body: JSON.stringify(body) },
);

function entry(p: { id: string; externalId: string }, status: string, outcome: string) {
  return {
    id: p.id, source: 'third_party', externalId: p.externalId, status, provider: 'winget', outcome,
    fromVersion: '1.0.0', expectedVersion: '2.0.0', actedVersion: '2.0.0', toVersion: outcome === 'missing' ? '' : '2.0.0',
    timedOut: false, ...(status === 'failed' ? { error: 'winget exited 0x8A150115', wingetCode: '0x8A150115' } : { wingetCode: '0x00000000' }),
  };
}

describe('install_patches results over HTTP (#14129 W2a Task 4)', () => {
  runDb('finalizes the job device with the §7.3 status rule and stores the outcomes', async () => {
    const s = await seed();
    const installedButMissing = await wingetPatch('Zoom');
    const failedButUpdated = await wingetPatch('SevenZip');
    const job = await queuedJob(s.orgId, s.deviceId, [installedButMissing.id, failedButUpdated.id]);
    const cmd = await sentCommand(s.deviceId, {
      patchJobId: job.id, outcomeVerification: 1,
      patches: [installedButMissing, failedButUpdated].map((p) => ({ id: p.id, source: 'third_party', externalId: p.externalId, title: p.title })),
    });

    const res = await post(s, cmd.id, {
      status: 'completed', exitCode: 0,
      stdout: JSON.stringify({
        success: false, outcomeVerification: 1, installedCount: 1, failedCount: 1,
        results: [entry(installedButMissing, 'installed', 'missing'), entry(failedButUpdated, 'failed', 'updated')],
      }),
    });
    expect(res.status).toBe(200);

    const rows = await getTestDb().select().from(patchJobResults).where(eq(patchJobResults.jobId, job.id));
    const statusOf = (patchId: string) => rows.find((r) => r.patchId === patchId)?.status;
    expect(statusOf(installedButMissing.id)).toBe('failed');
    expect(statusOf(failedButUpdated.id)).toBe('completed');
    const [after] = await getTestDb().select().from(patchJobs).where(eq(patchJobs.id, job.id));
    expect(after).toMatchObject({ devicesQueued: 0, devicesFailed: 1 });

    const outcomes = await getTestDb().select().from(patchInstallOutcomes).where(eq(patchInstallOutcomes.deviceId, s.deviceId));
    expect(outcomes.map((o) => [o.patchId, o.outcome, o.patchJobId]).sort()).toEqual([
      [installedButMissing.id, 'missing', job.id],
      [failedButUpdated.id, 'updated', job.id],
    ].sort());
  });

  runDb('a jobless install still stores its outcomes (P6)', async () => {
    const s = await seed();
    const p = await wingetPatch('Notepad');
    const cmd = await sentCommand(s.deviceId, {
      outcomeVerification: 1, patches: [{ id: p.id, source: 'third_party', externalId: p.externalId, title: p.title }],
    });
    const res = await post(s, cmd.id, {
      status: 'completed', exitCode: 0,
      stdout: JSON.stringify({ success: true, outcomeVerification: 1, results: [entry(p, 'installed', 'updated')] }),
    });
    expect(res.status).toBe(200);
    const outcomes = await getTestDb().select().from(patchInstallOutcomes).where(eq(patchInstallOutcomes.deviceId, s.deviceId));
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toMatchObject({ kind: 'install', outcome: 'updated', patchJobId: null, commandId: cmd.id });
  });

  runDb('an interrupted install commits one verify_packages with the result, for the agent to settle (§6.2)', async () => {
    const s = await seed();
    const p = await wingetPatch('Teams');
    const cmd = await sentCommand(s.deviceId, {
      outcomeVerification: 1, patches: [{ id: p.id, source: 'third_party', externalId: p.externalId, title: p.title }],
    });
    const res = await post(s, cmd.id, {
      status: 'failed', exitCode: 1,
      stdout: JSON.stringify({ success: false, outcomeVerification: 1, results: [
        { ...entry(p, 'failed', 'unverified'), interrupted: true },
      ] }),
    });
    expect(res.status).toBe(200);
    const verifies = await getTestDb().select().from(deviceCommands)
      .where(and(eq(deviceCommands.deviceId, s.deviceId), eq(deviceCommands.type, 'verify_packages')));
    expect(verifies).toHaveLength(1);
    expect(verifies[0]).toMatchObject({
      createdBy: null,
      payload: { outcomeVerification: 1, packages: [{ provider: 'winget', packageId: p.externalId.slice('winget:'.length) }] },
    });
  });
});

