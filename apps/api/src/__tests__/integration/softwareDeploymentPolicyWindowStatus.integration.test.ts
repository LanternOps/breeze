/**
 * The status, the counts and the summary of `policy_window` deployments on
 * real Postgres. The status is stated twice, in JS and in SQL; only running
 * both over the same rows shows that they agree. Also what the reads count for
 * two organizations and two sites, and the fixture's own lock-order check.
 */
import './setup';
import { beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { db, withDbAccessContext, withSystemDbAccessContext } from '../../db';
import { deploymentResults, devices, softwareDeployments, type deploymentStatusEnum } from '../../db/schema';
import type { AuthContext } from '../../middleware/auth';
import { listFleetDeploymentRequests } from '../../services/fleetDeploymentRequests';
import { checkDeviceMaintenanceWindows } from '../../services/maintenanceWindowBatch';
import type { UserPermissions } from '../../services/permissions';
import {
  SOFTWARE_DEPLOYMENT_AGGREGATE_STATUSES,
  computeSoftwareDeploymentAggregateStatus,
  getSoftwareDeployment,
  getSoftwareDeploymentSummary,
  listSoftwareDeployments,
  softwareDeploymentStatusSql,
} from '../../services/softwareDeploymentQueries';
import {
  createPolicyWindowDeployment,
  expectRowLockedBeforeCommand,
  seedWindowOrganizations,
  type WindowOrganization,
} from './policyWindowDeployment.fixtures';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);

let first: WindowOrganization;
let second: WindowOrganization;

beforeEach(async () => {
  if (!process.env.DATABASE_URL) return;
  ({ first, second } = await seedWindowOrganizations());
});

/** The caller's own database context: one organization, under row security. */
const inOrg = <T>(orgId: string, fn: () => Promise<T>) =>
  withDbAccessContext({ scope: 'organization', orgId, accessibleOrgIds: [orgId] }, fn);

const scopeOf = (orgId: string, allowedSiteIds?: string[]) => ({
  auth: {} as AuthContext,
  permissions: (allowedSiteIds ? { allowedSiteIds } : undefined) as UserPermissions | undefined,
  orgId,
});

const list = (
  orgId: string,
  filters: Partial<Parameters<typeof listSoftwareDeployments>[0]> = {},
  allowedSiteIds?: string[],
) => inOrg(orgId, () => listSoftwareDeployments({ ...scopeOf(orgId, allowedSiteIds), page: 1, limit: 100, ...filters }));

const fleet = (filters: Partial<Parameters<typeof listFleetDeploymentRequests>[0]> = {}) => {
  const auth = {
    orgCondition: (column: typeof softwareDeployments.orgId) => sql`${column} IN (${first.orgId}::uuid, ${second.orgId}::uuid)`,
  } as unknown as AuthContext;
  return withSystemDbAccessContext(() => listFleetDeploymentRequests({ auth, page: 1, limit: 1000, ...filters }));
};

describe('the status of a policy window deployment in SQL', () => {
  runDb('JS and SQL agree for every mix of waiting, sent, failed, cancelled and completed rows, started and not started', async () => {
    type ResultStatus = (typeof deploymentStatusEnum.enumValues)[number];
    const kinds: Array<{ kind: string; status: ResultStatus; waiting?: true }> = [
      { kind: 'waiting', status: 'pending', waiting: true },
      { kind: 'sent', status: 'pending' },
      { kind: 'failed', status: 'failed' },
      { kind: 'cancelled', status: 'cancelled' },
      { kind: 'completed', status: 'completed' },
      { kind: 'installing', status: 'installing' },
      { kind: 'rollback', status: 'rollback' },
      { kind: 'draft', status: 'draft' },
    ];
    const cases = Array.from({ length: 2 ** kinds.length }, (_, mask) => [false, true].map((started) => {
      const mix = kinds.filter((_kind, bit) => mask & (1 << bit));
      return { mix, started, copies: mask % 3 === 0 ? 2 : 1, name: `${mix.map((k) => k.kind).join('+') || 'none'}, started ${started}` };
    })).flat();

    const deviceIds = (await getTestDb().insert(devices).values(Array.from({ length: kinds.length * 2 }, (_, i) => ({
      orgId: first.orgId, siteId: first.siteIds[0], agentId: `window-mix-${randomUUID()}`, hostname: `window-mix-${i}`,
      osType: 'windows' as const, osVersion: '11', architecture: 'amd64', agentVersion: 'test',
    }))).returning({ id: devices.id })).map((row) => row.id);
    const inserted = await getTestDb().insert(softwareDeployments).values(cases.map((entry) => ({
      orgId: first.orgId, name: entry.name, softwareVersionId: first.versionId, deploymentType: 'install',
      targetType: 'devices', scheduleType: 'policy_window', dispatchedAt: entry.started ? new Date() : null,
      // Each one is also a request of its own, for the other place that states the rule.
      requestId: randomUUID(),
    }))).returning({ id: softwareDeployments.id, name: softwareDeployments.name });
    const idByName = new Map(inserted.map((row) => [row.name, row.id]));
    expect(idByName.size).toBe(512);
    const rows = cases.flatMap(({ mix, copies, name }) => mix.flatMap(({ status, waiting }, i) =>
      Array.from({ length: copies }, (_, copy) => ({
        deploymentId: idByName.get(name)!, deviceId: deviceIds[i * 2 + copy]!, status,
        windowNextCheckAt: waiting ? new Date() : null,
      }))));
    for (let i = 0; i < rows.length; i += 2000) await getTestDb().insert(deploymentResults).values(rows.slice(i, i + 2000));

    const expected = Object.fromEntries(cases.map(({ mix, copies, started, name }) => {
      const counts = new Map<string, number>();
      for (const { status } of mix) counts.set(status, (counts.get(status) ?? 0) + copies);
      return [name, computeSoftwareDeploymentAggregateStatus(
        [...counts].map(([status, count]) => ({ status, count })),
        { scheduleType: 'policy_window', started },
      )];
    }));
    expect(new Set(Object.values(expected))).toEqual(new Set(SOFTWARE_DEPLOYMENT_AGGREGATE_STATUSES));

    const fromSql = await withSystemDbAccessContext(() => db
      .select({ name: softwareDeployments.name, status: softwareDeploymentStatusSql() })
      .from(softwareDeployments)
      .where(eq(softwareDeployments.orgId, first.orgId)));
    expect(Object.fromEntries(fromSql.map((row) => [row.name, row.status]))).toEqual(expected);

    // The filters (SQL) and the rows they return (JS), for deployments and for requests.
    expect(Object.fromEntries((await fleet()).data.map((row) => [row.name, row.status]))).toEqual(expected);
    for (const status of SOFTWARE_DEPLOYMENT_AGGREGATE_STATUSES) {
      const names = Object.keys(expected).filter((name) => expected[name] === status).sort();
      const page = await list(first.orgId, { status, limit: 1000 });
      expect(page.data.map((row) => row.name).sort(), status).toEqual(names);
      expect(page.pagination.total, status).toBe(names.length);
      expect(page.data.every((row) => row.status === status), status).toBe(true);
      const requests = await fleet({ status });
      expect(requests.data.map((row) => row.name).sort(), status).toEqual(names);
      expect(requests.pagination.total, status).toBe(names.length);
    }
  });
});

describe('the counts and the summary', () => {
  runDb('waiting is a part of pending, and holds the rows with a next check only', async () => {
    const { deploymentId } = await createPolicyWindowDeployment({
      org: first,
      rows: ['waiting', 'waiting', 'queued', 'handed_over', 'sent_once', 'completed', 'failed', 'cancelled'],
    });
    const counts = { pending: 5, waiting: 2, inProgress: 0, completed: 1, failed: 1, cancelled: 1, total: 8 };
    const [row] = (await list(first.orgId)).data;
    expect(row).toMatchObject({ id: deploymentId, status: 'in_progress', counts });
    expect(await inOrg(first.orgId, () => getSoftwareDeployment({ ...scopeOf(first.orgId), deploymentId })))
      .toMatchObject({ status: 'in_progress', counts });
  });

  runDb('waiting counts only devices of the caller\'s organization and sites', async () => {
    const own = await createPolicyWindowDeployment({ org: first, name: 'site 0', rows: ['waiting', 'waiting'] });
    await createPolicyWindowDeployment({ org: first, name: 'both sites', rows: ['waiting', { state: 'waiting', site: 1 }] });
    await createPolicyWindowDeployment({ org: second, name: 'other organization', rows: ['waiting', 'waiting', 'waiting'] });
    const seen = (page: Awaited<ReturnType<typeof list>>) =>
      Object.fromEntries(page.data.map((row) => [row.name, row.counts.waiting]));

    expect(seen(await list(first.orgId))).toEqual({ 'site 0': 2, 'both sites': 2 });
    expect(seen(await list(second.orgId))).toEqual({ 'other organization': 3 });
    // A person limited to one site sees neither the deployment nor its counts when it holds a device of another site.
    expect(seen(await list(first.orgId, {}, [first.siteIds[0]]))).toEqual({ 'site 0': 2 });
    expect(seen(await list(first.orgId, {}, [first.siteIds[1]]))).toEqual({});
    expect(await inOrg(first.orgId, () => getSoftwareDeploymentSummary(scopeOf(first.orgId, [first.siteIds[0]]))))
      .toEqual({ active: 0, scheduled: 1, completedLast7d: 0, failedLast7d: 0 });

    // A device that is in another organization now is not counted any more; without a device left it is cancelled.
    const [left, last] = own.rows as [typeof own.rows[0], typeof own.rows[0]];
    await getTestDb().update(devices).set({ orgId: second.orgId, siteId: second.siteIds[0] }).where(eq(devices.id, left.deviceId));
    expect(seen(await list(first.orgId))).toEqual({ 'site 0': 1, 'both sites': 2 });
    await getTestDb().update(devices).set({ orgId: second.orgId, siteId: second.siteIds[0] }).where(eq(devices.id, last.deviceId));
    const cancelled = await list(first.orgId, { status: 'cancelled' });
    expect(cancelled.data.map((row) => [row.name, row.status, row.counts.total])).toEqual([['site 0', 'cancelled', 0]]);
  });

  runDb('the summary counts a started policy window deployment as active and a finished one as completed or failed, also when no device ever started', async () => {
    const summary = () => inOrg(first.orgId, () => getSoftwareDeploymentSummary(scopeOf(first.orgId)));
    await createPolicyWindowDeployment({ org: first, rows: ['waiting', 'waiting'] });
    expect(await summary()).toEqual({ active: 0, scheduled: 1, completedLast7d: 0, failedLast7d: 0 });
    await createPolicyWindowDeployment({ org: first, rows: ['waiting', 'failed'] });
    await createPolicyWindowDeployment({ org: first, rows: ['waiting', 'cancelled'], started: false });
    expect(await summary()).toEqual({ active: 2, scheduled: 1, completedLast7d: 0, failedLast7d: 0 });
    await createPolicyWindowDeployment({ org: first, rows: ['completed'] });
    await createPolicyWindowDeployment({ org: first, rows: ['failed', 'cancelled'], started: false });
    await createPolicyWindowDeployment({ org: first, rows: ['cancelled'], started: false });
    await createPolicyWindowDeployment({ org: first, rows: [] });
    expect(await summary()).toEqual({ active: 2, scheduled: 1, completedLast7d: 1, failedLast7d: 1 });
  });
});

describe('a request over several organizations', () => {
  runDb('a request is in progress while one of its deployments waits', async () => {
    const statusOf = async (requestId: string) => {
      const listed = (await fleet()).data.find((row) => row.requestId === requestId)!.status;
      // The filter finds it under the status that the row shows.
      expect((await fleet({ status: listed })).data.map((row) => row.requestId)).toContain(requestId);
      return listed;
    };
    const request = async (a: Parameters<typeof createPolicyWindowDeployment>[0]['rows'], b: typeof a) => {
      const requestId = randomUUID();
      await createPolicyWindowDeployment({ org: first, requestId, rows: a });
      await createPolicyWindowDeployment({ org: second, requestId, rows: b });
      return requestId;
    };
    expect(await statusOf(await request(['waiting'], ['waiting']))).toBe('pending');
    expect(await statusOf(await request(['failed'], ['waiting']))).toBe('in_progress');
    expect(await statusOf(await request(['handed_over'], ['waiting']))).toBe('in_progress');
    expect(await statusOf(await request(['completed'], ['failed']))).toBe('completed_with_errors');
    expect(await statusOf(await request(['completed'], []))).toBe('completed');
    expect(await statusOf(await request([], []))).toBe('cancelled');
  });

  runDb('a request of another schedule keeps its status beside a deployment without rows', async () => {
    const immediate = async (org: WindowOrganization, requestId: string, status?: 'completed' | 'cancelled' | 'failed') => {
      // The fixture's rows, under another schedule.
      const { deploymentId } = await createPolicyWindowDeployment({ org, requestId, rows: status ? [status] : [], started: true });
      await getTestDb().update(softwareDeployments).set({ scheduleType: 'immediate' }).where(eq(softwareDeployments.id, deploymentId));
    };
    for (const status of ['completed', 'cancelled', 'failed'] as const) {
      const requestId = randomUUID();
      await immediate(first, requestId, status);
      await immediate(second, requestId);
      const filtered = await fleet({ status });
      expect(filtered.data.map((row) => [row.requestId, row.status, row.deviceCount]), status).toEqual([[requestId, status, 1]]);
    }
  });

  runDb('takes the policy window rule when one of its deployments has it', async () => {
    const requestId = randomUUID();
    await createPolicyWindowDeployment({ org: first, requestId, rows: ['waiting', 'failed'] });
    await getTestDb().insert(softwareDeployments).values({
      orgId: second.orgId, name: 'other schedule', softwareVersionId: second.versionId, deploymentType: 'install',
      targetType: 'devices', scheduleType: 'immediate', requestId, dispatchedAt: new Date(),
    });
    expect((await fleet()).data.map((row) => row.status)).toEqual(['in_progress']);
    expect((await fleet({ status: 'in_progress' })).pagination.total).toBe(1);
  });
});

describe('the policies of the fixture', () => {
  runDb('give the devices of both organizations an open window, in each site', async () => {
    const made = [
      ...(await createPolicyWindowDeployment({ org: first, rows: ['waiting', { state: 'waiting', site: 1 }] })).rows,
      ...(await createPolicyWindowDeployment({ org: second, rows: ['waiting'] })).rows,
    ].map((row) => row.deviceId);
    const windows = await withSystemDbAccessContext(() => checkDeviceMaintenanceWindows(made, new Date()));
    expect(made.map((id) => windows.get(id)?.active)).toEqual([true, true, true]);
  });
});

describe('expectRowLockedBeforeCommand', () => {
  const touchRow = (id: string) => sql`UPDATE deployment_results SET output = 'touched' WHERE id = ${id}::uuid`;
  const touchCommand = (id: string) => sql`UPDATE device_commands SET progress_stage = 'touched' WHERE id = ${id}::uuid`;
  const installed = async () => {
    const { rows: [row] } = await createPolicyWindowDeployment({ org: first, rows: ['handed_over'] });
    return { resultId: row!.resultId, commandIds: [row!.commandId!] };
  };

  runDb('accepts a path that takes the row first, and lets it finish', async () => {
    const row = await installed();
    await expectRowLockedBeforeCommand(row, () => getTestDb().transaction(async (tx) => {
      await tx.execute(touchRow(row.resultId));
      await tx.execute(touchCommand(row.commandIds[0]!));
    }));
    const [after] = await getTestDb().select({ output: deploymentResults.output }).from(deploymentResults)
      .where(eq(deploymentResults.id, row.resultId));
    expect(after!.output).toBe('touched');
  });

  runDb('refuses a path that takes the command first', async () => {
    const row = await installed();
    await expect(expectRowLockedBeforeCommand(row, () => getTestDb().transaction(async (tx) => {
      await tx.execute(touchCommand(row.commandIds[0]!));
      await tx.execute(touchRow(row.resultId));
    }))).rejects.toThrow(`the path holds command ${row.commandIds[0]} while it waits for the result row`);
  });

  runDb('refuses a path that never asks for the row', async () => {
    const row = await installed();
    await expect(expectRowLockedBeforeCommand(row, () => getTestDb().execute(touchCommand(row.commandIds[0]!))))
      .rejects.toThrow('the path ended without waiting for the result row');
  });

  runDb('refuses a loop that holds the command of one row while it waits for the next row', async () => {
    const { rows } = await createPolicyWindowDeployment({ org: first, rows: ['handed_over', 'handed_over'] });
    const loop = () => getTestDb().transaction(async (tx) => {
      for (const row of rows) {
        await tx.execute(touchRow(row.resultId));
        await tx.execute(touchCommand(row.commandId!));
      }
    });
    await expect(expectRowLockedBeforeCommand({
      resultId: rows[1]!.resultId, commandIds: rows.map((row) => row.commandId!),
    }, loop))
      .rejects.toThrow(`the path holds command ${rows[0]!.commandId} while it waits for the result row`);
  });

  runDb('refuses a path that waits for another lock than the row', async () => {
    const { rows: [row] } = await createPolicyWindowDeployment({ org: first, rows: ['handed_over'] });
    const touchDevice = sql`UPDATE devices SET display_name = 'touched' WHERE id = ${row!.deviceId}::uuid`;
    await getTestDb().transaction(async (holder) => {
      await holder.execute(touchDevice);
      // The holder keeps the device until the helper is done, so the path ends by its own lock timeout.
      await expect(expectRowLockedBeforeCommand({ resultId: row!.resultId, commandIds: [row!.commandId!] }, () =>
        getTestDb().transaction(async (tx) => {
          await tx.execute(sql`SET LOCAL lock_timeout = '3s'`);
          await tx.execute(touchDevice);
        }))).rejects.toThrow('the path waits for another lock than the result row');
    });
  });
});
