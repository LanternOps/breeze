/**
 * The automatic software uninstall path, on real Postgres as `breeze_app`
 * (#14640 W1, bug #14672).
 *
 * An armed blocklist policy finds an unauthorized title on a device; the
 * compliance pass enqueues a remediation job, the remediation worker queues one
 * `software_uninstall`, and the outcome has to reach the device's compliance
 * row whichever way it ends:
 *
 *  - the job must not defer itself on a cooldown stamp written by the pass that
 *    enqueued it (the stamp is written when a command is dispatched);
 *  - a result that arrives over the agent WebSocket updates the row, as the
 *    HTTP result route already did;
 *  - a command cancelled before delivery takes the row out of `pending` to
 *    `none` with its attempt given back (#14794), so a pass after the cooldown
 *    can queue it again.
 *
 * Only the BullMQ enqueue of the remediation job is replaced (it records the
 * targets); the compliance pass, the remediation worker, `queueCommand`, the
 * socket result handler and the cancel are the real ones.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { uninstallTargets } = vi.hoisted(() => ({ uninstallTargets: [] as string[] }));
vi.mock('../../jobs/softwareRemediationWorker', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../jobs/softwareRemediationWorker')>()),
  scheduleSoftwareRemediation: vi.fn(async (_policyId: string, deviceIds: string[]) => {
    uninstallTargets.push(...deviceIds);
    return deviceIds.length;
  }),
}));

import { db, runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import {
  configPolicyAssignments,
  configPolicyFeatureLinks,
  configurationPolicies,
  deviceCommands,
  softwareComplianceStatus,
  softwareInventory,
  softwarePolicies,
  softwarePolicyAudit,
} from '../../db/schema';
import { processCheckPolicy } from '../../jobs/softwareComplianceWorker';
import { processRemediateDevice } from '../../jobs/softwareRemediationWorker';
import { propagateTimedOutDeviceCommand } from '../../jobs/staleCommandReaper';
import { createAgentWsHandlers } from '../../routes/agentWs';
import { cancelDeviceCommands } from '../../services/commandCancelPropagation';
import { claimPendingCommandsForDevice } from '../../services/commandDispatch';
import '../../services/deviceActionCommandRevalidation';
import { createDevice, createOrganization, createPartner, createSite, deviceAgentId } from './db-utils';
import { getTestDb } from './setup';

const asSystem = <T>(fn: () => Promise<T>) => runOutsideDbContext(() => withSystemDbAccessContext(fn));

const TITLE = 'Unwanted Game Launcher';
const VERSION = '3.1';

type Fixture = {
  partnerId: string;
  orgId: string;
  siteId: string;
  deviceId: string;
  agentId: string;
  policyId: string;
};

async function seed(): Promise<Fixture> {
  const testDb = getTestDb();
  const partnerId = (await createPartner()).id;
  const orgId = (await createOrganization({ partnerId }))!.id;
  const siteId = (await createSite({ orgId }))!.id;
  const deviceId = (await createDevice({ orgId, siteId })).id;
  const agentId = await deviceAgentId(deviceId);

  await testDb.insert(softwareInventory).values({
    deviceId, orgId, name: TITLE, version: VERSION, vendor: 'Example Vendor', lastSeen: new Date(),
  });

  const [policy] = await testDb.insert(softwarePolicies).values({
    orgId,
    name: `blocklist-${randomUUID().slice(0, 8)}`,
    mode: 'blocklist',
    rules: { software: [{ name: TITLE }] },
    enforceMode: true,
    remediationOptions: { autoUninstall: true, cooldownMinutes: 120 },
  }).returning({ id: softwarePolicies.id });
  const [configPolicy] = await testDb.insert(configurationPolicies)
    .values({ orgId, name: `cp-${randomUUID().slice(0, 8)}`, status: 'active' })
    .returning({ id: configurationPolicies.id });
  await testDb.insert(configPolicyFeatureLinks).values({
    configPolicyId: configPolicy!.id, featureType: 'software_policy', featurePolicyId: policy!.id,
  });
  await testDb.insert(configPolicyAssignments).values({
    configPolicyId: configPolicy!.id, level: 'organization', targetId: orgId,
  });

  return { partnerId, orgId, siteId, deviceId, agentId, policyId: policy!.id };
}

async function checkPolicy(policyId: string) {
  const [row] = await asSystem(() => db.select({ generation: softwarePolicies.approvalGeneration })
    .from(softwarePolicies).where(eq(softwarePolicies.id, policyId)).limit(1));
  return asSystem(() => processCheckPolicy({ type: 'check-policy', policyId, generation: row?.generation }));
}

/**
 * The job reached the worker before the pass's own stamp (if any) committed.
 * Isolates the result-path cases from the stamp-order case above them; with the
 * stamp written at dispatch there is no stamp to clear and this is a no-op.
 */
async function jobRunsBeforeThePassStamp(f: Fixture) {
  await getTestDb().execute(sql`
    UPDATE software_compliance_status SET last_remediation_attempt = NULL
     WHERE policy_id = ${f.policyId}::uuid AND device_id = ${f.deviceId}::uuid
  `);
}

function runAutoJob(f: Fixture) {
  return asSystem(() => processRemediateDevice({
    type: 'remediate-device', policyId: f.policyId, deviceId: f.deviceId, trigger: 'auto',
  }));
}

async function complianceRow(f: Fixture) {
  const [row] = await getTestDb().select({
    remediationStatus: softwareComplianceStatus.remediationStatus,
    remediationErrors: softwareComplianceStatus.remediationErrors,
    lastRemediationAttempt: softwareComplianceStatus.lastRemediationAttempt,
    uninstallRemediationAttempts: softwareComplianceStatus.uninstallRemediationAttempts,
  }).from(softwareComplianceStatus).where(and(
    eq(softwareComplianceStatus.policyId, f.policyId),
    eq(softwareComplianceStatus.deviceId, f.deviceId),
  ));
  if (!row) throw new Error('no compliance row');
  return row;
}

function uninstallCommands(f: Fixture) {
  return getTestDb().select({ id: deviceCommands.id, status: deviceCommands.status, payload: deviceCommands.payload })
    .from(deviceCommands)
    .where(and(eq(deviceCommands.deviceId, f.deviceId), eq(deviceCommands.type, 'software_uninstall')));
}

/** Audit rows are written fire-and-forget; give the writes a moment to land. */
async function auditActions(f: Fixture): Promise<string[]> {
  await new Promise((resolve) => setTimeout(resolve, 250));
  const rows = await getTestDb().select({ action: softwarePolicyAudit.action })
    .from(softwarePolicyAudit)
    .where(and(eq(softwarePolicyAudit.policyId, f.policyId), eq(softwarePolicyAudit.deviceId, f.deviceId)));
  return rows.map((row) => row.action);
}

/** Drive the real agent-socket handler with one command_result frame. */
async function sendWsResult(f: Fixture, commandId: string, body: Record<string, unknown>): Promise<void> {
  const ws = { send: () => {} } as unknown as Parameters<ReturnType<typeof createAgentWsHandlers>['onMessage']>[1];
  const handlers = createAgentWsHandlers(f.agentId, {
    agentId: f.agentId,
    siteId: f.siteId,
    installIncarnation: 1,
    deviceId: f.deviceId,
    orgId: f.orgId,
    partnerId: f.partnerId,
  });
  await handlers.onOpen({}, ws);
  await handlers.onMessage({ data: JSON.stringify({ type: 'command_result', commandId, ...body }) } as MessageEvent, ws);
  await handlers.onClose({}, ws);
}

let f: Fixture;

beforeEach(async () => {
  uninstallTargets.length = 0;
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  f = await seed();
});

describe('the automatic uninstall path settles its compliance row (#14672)', () => {
  it('an auto job enqueued by the compliance pass queues its uninstall and does not defer on its own stamp', async () => {
    await checkPolicy(f.policyId);
    expect(uninstallTargets).toEqual([f.deviceId]);

    const result = await runAutoJob(f);

    expect(result.commandsQueued).toBe(1);
    const commands = await uninstallCommands(f);
    expect(commands).toHaveLength(1);
    expect(commands[0]!.payload).toMatchObject({ name: TITLE, version: VERSION, policyId: f.policyId, source: 'software_policy' });
    const row = await complianceRow(f);
    expect(JSON.stringify(row.remediationErrors ?? [])).not.toContain('cooldown');
    expect(await auditActions(f)).not.toContain('remediation_deferred');
  });

  it('a finding from before findings named their rule removes nothing until the next pass has written it again', async () => {
    const detectedAt = '2026-01-01T00:00:00.000Z';
    await getTestDb().insert(softwareComplianceStatus).values({
      policyId: f.policyId, deviceId: f.deviceId, status: 'violation', lastChecked: new Date(), remediationStatus: 'pending',
      violations: [{ type: 'unauthorized', severity: 'critical', detectedAt, software: { name: TITLE, version: VERSION, vendor: 'Example Vendor' }, rule: { name: TITLE } }],
    });
    expect((await runAutoJob(f)).commandsQueued).toBe(0);
    expect(await uninstallCommands(f)).toEqual([]);
    expect(await complianceRow(f)).toMatchObject({ remediationStatus: 'none', uninstallRemediationAttempts: 0, lastRemediationAttempt: null });

    await checkPolicy(f.policyId);
    expect(uninstallTargets).toEqual([f.deviceId]);
    expect((await runAutoJob(f)).commandsQueued).toBe(1);
    const [command] = await uninstallCommands(f);
    expect(command!.payload).toMatchObject({
      name: TITLE, version: VERSION, vendor: 'Example Vendor', catalogId: null,
      rule: { list: 'software', name: TITLE },
    });
    const [row] = await getTestDb().select({ violations: softwareComplianceStatus.violations }).from(softwareComplianceStatus)
      .where(eq(softwareComplianceStatus.policyId, f.policyId));
    expect(row!.violations).toEqual([expect.objectContaining({ detectedAt })]);
  });

  it('a failed uninstall result over the socket sets the compliance row failed with the reason in remediation_errors', async () => {
    await checkPolicy(f.policyId);
    await jobRunsBeforeThePassStamp(f);
    await runAutoJob(f);
    const [command] = await uninstallCommands(f);
    // The agent has claimed it: the row is `sent`, as a delivered command is.
    await getTestDb().update(deviceCommands).set({ status: 'sent', executedAt: new Date() })
      .where(eq(deviceCommands.id, command!.id));

    await sendWsResult(f, command!.id, {
      status: 'failed', exitCode: 1603, error: 'uninstaller exited with 1603',
    });

    const row = await complianceRow(f);
    expect(row.remediationStatus).toBe('failed');
    expect(row.remediationErrors).toEqual(expect.arrayContaining([
      expect.objectContaining({ commandId: command!.id, softwareName: TITLE, message: 'uninstaller exited with 1603' }),
    ]));
  });

  it('a cancelled undelivered policy uninstall settles the row to none with its attempt given back, and is queued again only after the cooldown (#14794)', async () => {
    await checkPolicy(f.policyId);
    await jobRunsBeforeThePassStamp(f);
    await runAutoJob(f);
    const [command] = await uninstallCommands(f);
    expect(command!.status).toBe('pending');
    const dispatched = await complianceRow(f);
    expect(['pending', 'in_progress']).toContain(dispatched.remediationStatus);
    expect(dispatched.uninstallRemediationAttempts).toBe(1);
    expect(dispatched.lastRemediationAttempt).toBeInstanceOf(Date);

    await asSystem(() => cancelDeviceCommands({
      where: and(eq(deviceCommands.id, command!.id), eq(deviceCommands.status, 'pending'))!,
      result: { status: 'cancelled', error: 'cancelled by test' },
    }));

    // Nothing was tried on the device: no failure, no attempt, no new reason.
    // The dispatch stamp stays, because the cooldown is measured from it.
    expect(await complianceRow(f)).toEqual({
      ...dispatched, remediationStatus: 'none', uninstallRemediationAttempts: 0,
    });

    // Inside the cooldown the policy still calls for it, and the pass waits.
    uninstallTargets.length = 0;
    await checkPolicy(f.policyId);
    expect(uninstallTargets).toEqual([]);
    expect((await complianceRow(f)).remediationStatus).toBe('none');

    // The cooldown runs from the dispatch; move it into the past.
    await getTestDb().execute(sql`
      UPDATE software_compliance_status
         SET last_remediation_attempt = now() - interval '3 hours'
       WHERE policy_id = ${f.policyId}::uuid AND device_id = ${f.deviceId}::uuid
    `);
    await checkPolicy(f.policyId);
    expect(uninstallTargets).toEqual([f.deviceId]);

    // And the job it enqueues really sends the uninstall again.
    expect((await runAutoJob(f)).commandsQueued).toBe(1);
    const commands = await uninstallCommands(f);
    expect(commands.map((row) => row.status).sort()).toEqual(['cancelled', 'pending']);
    expect(commands.find((row) => row.status === 'pending')!.payload).toMatchObject({ name: TITLE, policyId: f.policyId });
    expect((await complianceRow(f)).uninstallRemediationAttempts).toBe(1);
  });

  it('of two waiting uninstalls, the one cancelled at delivery because its copy changed is queued again after the other one succeeded', async () => {
    const OTHER = 'Unwanted Toolbar';
    const testDb = getTestDb();
    const copy = (name: string) => and(eq(softwareInventory.deviceId, f.deviceId), eq(softwareInventory.name, name));
    await testDb.insert(softwareInventory).values({
      deviceId: f.deviceId, orgId: f.orgId, name: OTHER, version: '1.0', vendor: 'Example Vendor', lastSeen: new Date(),
    });
    await testDb.update(softwarePolicies).set({ rules: { software: [{ name: TITLE }, { name: OTHER }] } }).where(eq(softwarePolicies.id, f.policyId));
    await checkPolicy(f.policyId);
    expect((await runAutoJob(f)).commandsQueued).toBe(2);
    const waiting = await uninstallCommands(f);
    const commandFor = (name: string) => waiting.find((row) => (row.payload as { name: string }).name === name)!.id;

    // The device reports the first title under another publisher, then checks in.
    await testDb.update(softwareInventory).set({ vendor: 'Example Vendor Ltd' }).where(copy(TITLE));
    const claimed = await asSystem(() => claimPendingCommandsForDevice(
      { deviceId: f.deviceId, agentId: f.agentId, installIncarnation: 1 }, 10, 'agent', undefined,
      { peripheralPolicyProtocolVersion: 2, rollbackProtocolVersion: 1, pamLifetimeProtocolVersion: 2 },
    ));
    expect(claimed.map((row) => row.id)).toEqual([commandFor(OTHER)]);
    expect((await uninstallCommands(f)).find((row) => row.id === commandFor(TITLE))!.status).toBe('cancelled');

    await sendWsResult(f, commandFor(OTHER), { status: 'completed', exitCode: 0, stdout: 'removed' });
    expect((await uninstallCommands(f)).find((row) => row.id === commandFor(OTHER))!.status).toBe('completed');
    await testDb.delete(softwareInventory).where(copy(OTHER));

    // The cooldown runs from the dispatch; move it into the past.
    await testDb.execute(sql`
      UPDATE software_compliance_status
         SET last_remediation_attempt = now() - interval '3 hours'
       WHERE policy_id = ${f.policyId}::uuid AND device_id = ${f.deviceId}::uuid
    `);
    uninstallTargets.length = 0;
    await checkPolicy(f.policyId);
    expect(uninstallTargets).toEqual([f.deviceId]);
    expect((await runAutoJob(f)).commandsQueued).toBe(1);
    const again = (await uninstallCommands(f)).filter((row) => row.status === 'pending');
    expect(again.map((row) => row.payload)).toEqual([expect.objectContaining({ name: TITLE, vendor: 'Example Vendor Ltd' })]);
  });

  it('a timed-out uninstall settles the row failed, and its late real result still completes it', async () => {
    await checkPolicy(f.policyId);
    await jobRunsBeforeThePassStamp(f);
    await runAutoJob(f);
    const [command] = await uninstallCommands(f);
    // Delivered, then the server stopped waiting: the reaper's terminal shape,
    // which still accepts one late agent result.
    const timedOutAt = new Date();
    await getTestDb().update(deviceCommands).set({
      status: 'failed',
      executedAt: timedOutAt,
      completedAt: timedOutAt,
      result: { status: 'timeout', error: 'Server-side timeout', timedOutBy: 'server' },
    }).where(eq(deviceCommands.id, command!.id));
    await asSystem(() => propagateTimedOutDeviceCommand({
      commandId: command!.id,
      payload: command!.payload as Record<string, unknown>,
      errorMsg: 'Server-side timeout',
      completedAt: timedOutAt,
      kind: 'timeout',
      endKind: 'no_answer',
      commandType: 'software_uninstall',
      deviceId: f.deviceId,
    }));

    const settled = await complianceRow(f);
    expect(settled.remediationStatus).toBe('failed');
    expect(JSON.stringify(settled.remediationErrors)).toContain('Timed out');

    await sendWsResult(f, command!.id, { status: 'completed', exitCode: 0, stdout: 'removed' });

    expect((await complianceRow(f)).remediationStatus).toBe('completed');
  });
});
