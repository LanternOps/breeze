/**
 * Fixtures for `policy_window` software deployments: organizations with two
 * sites and a maintenance window from a Configuration Policy, deployments with
 * device rows in every state, and the lock-order check for the paths that
 * touch a row and its command.
 *
 * Rows are written over the superuser connection.
 */
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import {
  configPolicyAssignments, configPolicyFeatureLinks, configPolicyMaintenanceSettings, configurationPolicies,
  deploymentResults, deviceCommands, softwareCatalog, softwareDeployments, softwareVersions,
} from '../../db/schema';
import { POLICY_WINDOW_SCHEDULE_TYPE } from '../../services/softwareDeploymentScheduleTypes';
import { pgErrorCode } from '../../utils/pgErrors';
import { createDevice, createOrganization, createPartner, createSite } from './db-utils';
import { waitForLockWaiter } from './helpers/lockWaiters';
import { getTestDb } from './setup';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** How long a device waits for a window. */
export const POLICY_WINDOW_WAIT_DAYS = 35;

export interface WindowOrganization {
  orgId: string;
  /** Two sites; a row names one by its index. */
  siteIds: [string, string];
  versionId: string;
  /** The Configuration Policy that gives the whole organization its window. */
  policyId: string;
}

type WindowSettings = Partial<Omit<typeof configPolicyMaintenanceSettings.$inferInsert, 'id' | 'featureLinkId'>>;

/** A window that opened an hour ago and stays open for three more. */
export const openWindowSettings = (): WindowSettings => ({
  recurrence: 'once',
  durationHours: 4,
  timezone: 'UTC',
  windowStart: new Date(Date.now() - HOUR).toISOString().slice(0, 19),
});

/** An active Configuration Policy with a maintenance window, assigned to `target`. */
export async function createWindowPolicy(input: {
  owner: { orgId: string } | { partnerId: string };
  target: { level: 'partner' | 'organization' | 'site' | 'device_group' | 'device'; id: string };
  settings?: WindowSettings;
}): Promise<string> {
  const pg = getTestDb();
  const [policy] = await pg.insert(configurationPolicies)
    .values({ ...input.owner, name: `Window ${randomUUID().slice(0, 8)}`, status: 'active' })
    .returning({ id: configurationPolicies.id });
  const [link] = await pg.insert(configPolicyFeatureLinks)
    .values({ configPolicyId: policy!.id, featureType: 'maintenance' })
    .returning({ id: configPolicyFeatureLinks.id });
  await pg.insert(configPolicyMaintenanceSettings)
    .values({ featureLinkId: link!.id, ...(input.settings ?? openWindowSettings()) });
  await pg.insert(configPolicyAssignments)
    .values({ configPolicyId: policy!.id, level: input.target.level, targetId: input.target.id, priority: 0 });
  return policy!.id;
}

export async function createWindowOrganization(partnerId: string, settings?: WindowSettings): Promise<WindowOrganization> {
  const orgId = (await createOrganization({ partnerId })).id;
  const siteIds: [string, string] = [(await createSite({ orgId })).id, (await createSite({ orgId })).id];
  const [catalog] = await getTestDb().insert(softwareCatalog)
    .values({ orgId, name: 'window fixture' }).returning({ id: softwareCatalog.id });
  const [version] = await getTestDb().insert(softwareVersions)
    .values({ catalogId: catalog!.id, version: '1.0.0', downloadUrl: 'https://example.invalid/package.exe' })
    .returning({ id: softwareVersions.id });
  const policyId = await createWindowPolicy({ owner: { orgId }, target: { level: 'organization', id: orgId }, settings });
  return { orgId, siteIds, versionId: version!.id, policyId };
}

/** Two organizations of one partner, each with two sites and a window of its own. */
export async function seedWindowOrganizations(): Promise<{ partnerId: string; first: WindowOrganization; second: WindowOrganization }> {
  const partnerId = (await createPartner()).id;
  return {
    partnerId,
    first: await createWindowOrganization(partnerId),
    second: await createWindowOrganization(partnerId),
  };
}

export type PolicyWindowRowState =
  /** Pending with a next check; no command. */
  | 'waiting'
  /** Its command is queued and was never sent. */
  | 'queued'
  /** Its command is with the agent. */
  | 'handed_over'
  /** Its command was sent once, given back and is queued again, with the note `result.sentOnce`. */
  | 'sent_once'
  | 'completed'
  | 'failed'
  | 'cancelled';

export interface PolicyWindowRow {
  state: PolicyWindowRowState;
  resultId: string;
  deviceId: string;
  /** Null for `waiting`, and for `cancelled`: that device was still waiting. */
  commandId: string | null;
}

/** What each state holds in its command; null when it has none. */
const COMMAND: Record<PolicyWindowRowState, { status: string; sent: boolean; ended: boolean; result?: Record<string, unknown> } | null> = {
  waiting: null,
  queued: { status: 'pending', sent: false, ended: false },
  handed_over: { status: 'sent', sent: true, ended: false },
  sent_once: { status: 'pending', sent: false, ended: false, result: { sentOnce: true } },
  completed: { status: 'completed', sent: true, ended: true, result: { status: 'completed', exitCode: 0 } },
  failed: { status: 'failed', sent: true, ended: true, result: { status: 'failed', exitCode: 1 } },
  cancelled: null,
};

async function createPolicyWindowRow(
  org: WindowOrganization,
  deploymentId: string,
  state: PolicyWindowRowState,
  siteId: string,
): Promise<PolicyWindowRow> {
  const now = Date.now();
  const deviceId = (await createDevice({ orgId: org.orgId, siteId })).id;
  const ended = state === 'completed' || state === 'failed' || state === 'cancelled';
  const command = COMMAND[state];
  // A waiting device looks at tomorrow's window; every other one at the open one.
  const opensAt = new Date(state === 'waiting' ? now + DAY : now - HOUR);
  const closesAt = new Date(opensAt.getTime() + 4 * HOUR);

  let commandId: string | null = null;
  if (command) {
    const [row] = await getTestDb().insert(deviceCommands).values({
      deviceId,
      type: 'software_install',
      status: command.status,
      submittedOrgId: org.orgId,
      payload: { deploymentId, retryCount: 0, softwareName: 'window fixture' },
      deliverBy: new Date(closesAt.getTime() - 5 * MINUTE),
      ...(command.sent ? { executedAt: new Date(now - 2 * MINUTE) } : {}),
      ...(command.ended ? { completedAt: new Date(now - MINUTE) } : {}),
      ...(command.result ? { result: command.result } : {}),
    }).returning({ id: deviceCommands.id });
    commandId = row!.id;
  }

  const [result] = await getTestDb().insert(deploymentResults).values({
    deploymentId,
    deviceId,
    status: ended ? state : 'pending',
    deviceCommandId: commandId,
    windowNextCheckAt: state === 'waiting' ? new Date(now) : null,
    windowOpensAt: opensAt,
    windowClosesAt: closesAt,
    windowWaitUntil: new Date(now + POLICY_WINDOW_WAIT_DAYS * DAY),
    dispatchedAt: command ? new Date(now - 3 * MINUTE) : null,
    ...(ended ? { completedAt: new Date(now - MINUTE) } : {}),
    // The answer of an agent sets both times.
    ...(command?.ended ? { startedAt: new Date(now - 2 * MINUTE) } : {}),
    ...(state === 'failed' ? { exitCode: 1, errorMessage: 'installer failed' } : {}),
    ...(state === 'completed' ? { exitCode: 0 } : {}),
  }).returning({ id: deploymentResults.id });
  return { state, resultId: result!.id, deviceId, commandId };
}

/**
 * A `policy_window` deployment with one new device per entry of `rows`. It has
 * started when one of its rows has a command, unless `started` says otherwise.
 */
export async function createPolicyWindowDeployment(input: {
  org: WindowOrganization;
  rows: Array<PolicyWindowRowState | { state: PolicyWindowRowState; site: 0 | 1 }>;
  name?: string;
  started?: boolean;
  requestId?: string;
}): Promise<{ deploymentId: string; rows: PolicyWindowRow[] }> {
  const { org } = input;
  const wanted = input.rows.map((row) => (typeof row === 'string' ? { state: row, site: 0 as const } : row));
  const started = input.started ?? wanted.some(({ state }) => COMMAND[state] !== null);
  const [deployment] = await getTestDb().insert(softwareDeployments).values({
    orgId: org.orgId,
    name: input.name ?? 'policy window fixture',
    softwareVersionId: org.versionId,
    deploymentType: 'install',
    targetType: 'devices',
    scheduleType: POLICY_WINDOW_SCHEDULE_TYPE,
    dispatchedAt: started ? new Date(Date.now() - 3 * MINUTE) : null,
    ...(input.requestId ? { requestId: input.requestId } : {}),
  }).returning({ id: softwareDeployments.id });

  const rows: PolicyWindowRow[] = [];
  for (const { state, site } of wanted) {
    rows.push(await createPolicyWindowRow(org, deployment!.id, state, org.siteIds[site]));
  }
  await getTestDb().update(softwareDeployments)
    .set({ targetIds: rows.map((row) => row.deviceId) })
    .where(sql`${softwareDeployments.id} = ${deployment!.id}::uuid`);
  return { deploymentId: deployment!.id, rows };
}

/**
 * Proves the order "row before command" for one path, without a guessed sleep:
 * this connection holds the row, `path` runs on another one and must come to
 * wait for the row, and while it waits every command must still be free.
 * `commandIds` names all commands that the path touches, also those of other
 * rows: a loop over rows can hold the command of the one before.
 *
 * Throws when the path ends without waiting for the row, when it waits for
 * another lock, or when it holds one of the commands while it waits. The path
 * is always finished when this returns.
 *
 * It looks once, at the first wait for a lock. It does not show:
 * - a path that locks the row first and then the device or the deployment;
 * - a later transaction of the same path that takes the command first.
 */
export async function expectRowLockedBeforeCommand(
  { resultId, commandIds }: { resultId: string; commandIds: string[] },
  path: () => Promise<unknown>,
): Promise<void> {
  if (commandIds.length === 0) throw new Error('no command to check');
  const stop = new AbortController();
  let running: Promise<unknown> | undefined;
  let waiting: Promise<'waiting'> | undefined;
  try {
    await getTestDb().transaction(async (tx) => {
      const held = await tx.execute(sql`SELECT id FROM deployment_results WHERE id = ${resultId}::uuid FOR UPDATE`);
      if (held.length !== 1) throw new Error(`no deployment result ${resultId}`);

      running = path();
      waiting = waitForLockWaiter('the path', stop.signal).then(() => 'waiting' as const);
      const ended = running.then(() => 'ended' as const);
      if (await Promise.race([waiting, ended]) === 'ended') {
        throw new Error('the path ended without waiting for the result row');
      }
      // This transaction holds nothing but the row, so a backend that it blocks waits for the row.
      const blocked = await tx.execute(sql`
        SELECT 1 FROM pg_catalog.pg_stat_activity WHERE pg_backend_pid() = ANY (pg_blocking_pids(pid)) LIMIT 1
      `);
      if (blocked.length === 0) throw new Error('the path waits for another lock than the result row');

      for (const commandId of commandIds) {
        let command;
        try {
          command = await tx.execute(sql`SELECT id FROM device_commands WHERE id = ${commandId}::uuid FOR UPDATE NOWAIT`);
        } catch (err) {
          if (pgErrorCode(err) !== '55P03') throw err;
          throw new Error(`the path holds command ${commandId} while it waits for the result row`, { cause: err });
        }
        if (command.length !== 1) throw new Error(`no command ${commandId}`);
      }
    });
  } catch (err) {
    // The row is free again: let the path finish, then report what went wrong.
    await running?.catch(() => undefined);
    throw err;
  } finally {
    stop.abort();
    await waiting?.catch(() => undefined);
  }
  await running;
}
