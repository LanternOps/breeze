import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { supersedeSeed } from '../services/backupSeedBlock';
import { summarizeSlaCompliance } from '../services/backupSlaSummary';

const capture = vi.hoisted(() => vi.fn());
vi.mock('../services/sentry', () => ({ captureException: capture }));
const transaction = vi.fn(async (run: () => Promise<void>) => run());
const executeMock = vi.fn(async (_query: SQL): Promise<unknown[]> => []);
const publishMock = vi.fn();
const selectMock = vi.fn();
const insertMock = vi.fn();
const setMock = vi.fn(() => ({ where: vi.fn(() => Promise.resolve()) }));
const updateMock = vi.fn(() => ({ set: setMock }));

vi.mock('../db', () => ({
  db: {
    execute: (query: SQL) => executeMock(query),
    select: (...args: unknown[]) => selectMock(...(args as [])),
    insert: (...args: unknown[]) => insertMock(...(args as [])),
    update: (...args: unknown[]) => updateMock(...(args as [])),
  },
  withSystemDbAccessContext: vi.fn(async (fn: () => any) => fn()),
  withDbTransaction: (run: () => Promise<void>) => transaction(run),
  withDbTransactionIfHeld: vi.fn(async (fn: () => any) => fn()),
}));

vi.mock('../db/schema', () => ({
  // Real value, not a placeholder: the worker passes it to drizzle's inArray,
  // which throws on undefined and would fail every case with checked: 0.
  RESTORABLE_BACKUP_JOB_STATUSES: ['completed', 'completed_with_errors', 'partial'],
  DEGRADED_BACKUP_JOB_STATUSES: ['completed_with_errors', 'partial'] as const,
  backupProviderDevices: {},
  backupSlaConfigs: {
    id: 'backup_sla_configs.id',
    orgId: 'backup_sla_configs.org_id',
    isActive: 'backup_sla_configs.is_active',
    rpoTargetMinutes: 'backup_sla_configs.rpo_target_minutes',
    name: 'backup_sla_configs.name',
    lastEvaluatedAt: 'backup_sla_configs.last_evaluated_at',
  },
  backupSeedSeries: { id: 'series.id', orgId: 'series.org_id', deviceId: 'series.device_id', closedAt: 'series.closed_at' },
  backupSlaEvents: {
    notificationHeld: 'backup_sla_events.notification_held',
    id: 'backup_sla_events.id',
    slaConfigId: 'backup_sla_events.sla_config_id',
    deviceId: 'backup_sla_events.device_id',
    eventType: 'backup_sla_events.event_type',
    resolvedAt: 'backup_sla_events.resolved_at',
  },
  backupJobs: {
    id: 'backup_jobs.id',
    orgId: 'backup_jobs.org_id',
    deviceId: 'backup_jobs.device_id',
    status: 'backup_jobs.status',
    completedAt: 'backup_jobs.completed_at',
  },
  recoveryReadiness: {
    orgId: 'recovery_readiness.org_id',
    deviceId: 'recovery_readiness.device_id',
    estimatedRtoMinutes: 'recovery_readiness.estimated_rto_minutes',
  },
  deviceGroupMemberships: {
    groupId: 'device_group_memberships.group_id',
    deviceId: 'device_group_memberships.device_id',
    orgId: 'device_group_memberships.org_id',
  },
  deviceGroups: {
    id: 'device_groups.id',
    orgId: 'device_groups.org_id',
  },
  devices: {
    id: 'devices.id',
    orgId: 'devices.org_id',
  },
}));

vi.mock('../services/eventBus', () => ({
  getEventBus: vi.fn(() => ({
    publish: (...args: unknown[]) => publishMock(...args),
  })),
}));

vi.mock('../services/featureConfigResolver', () => ({
  resolveAllBackupAssignedDevices: vi.fn(),
  backupTargetableDeviceCondition: () => undefined,
}));

import { resolveAllBackupAssignedDevices } from '../services/featureConfigResolver';
import { deviceGroups, devices } from '../db/schema';
import { checkCompliance, resolveEvents, deliverClosedSeedBreaches, releaseHeldSeedBreaches, seedGraceDays } from './backupSlaWorker';

// Drizzle's `eq`/`and` build a real SQL AST (queryChunks tree), even though our
// mocked schema columns are plain strings rather than real Column objects —
// `sql\`${left} = ${right}\`` inserts both raw operands directly into
// queryChunks (they don't satisfy isDriverValueEncoder, so neither side gets
// wrapped in a Param). That means the exact identifiers passed to eq()/and()
// are recoverable by walking the tree, which lets a test assert on the ACTUAL
// filter values a `.where(...)`/`.innerJoin(...)` call was built with, instead
// of trusting a mock that returns a fixed row regardless of what was asked for.
function collectSqlLeafStrings(node: unknown, seen = new Set<unknown>(), acc: string[] = []): string[] {
  if (typeof node === 'string') {
    acc.push(node);
    return acc;
  }
  if (node === null || typeof node !== 'object' || seen.has(node)) return acc;
  seen.add(node);
  if (Array.isArray(node)) {
    for (const item of node) collectSqlLeafStrings(item, seen, acc);
    return acc;
  }
  const queryChunks = (node as { queryChunks?: unknown[] }).queryChunks;
  if (Array.isArray(queryChunks)) {
    for (const item of queryChunks) collectSqlLeafStrings(item, seen, acc);
  }
  return acc;
}

const ORG_ID = '11111111-1111-1111-1111-111111111111';
const CONFIG_ID = '22222222-2222-2222-2222-222222222222';
const GROUP_ID = '33333333-3333-3333-3333-333333333333';
const DEVICE_ID = '44444444-4444-4444-4444-444444444444';

function createQueryChain(rows: any[] = []) {
  const chain: any = {};
  chain.from = vi.fn(() => chain);
  chain.innerJoin = vi.fn(() => chain);
  chain.where = vi.fn(() => chain);
  chain.orderBy = vi.fn(() => chain);
  chain.limit = vi.fn(() => chain);
  chain.then = (resolve: (value: any[]) => unknown, reject?: (error: unknown) => unknown) =>
    Promise.resolve(rows).then(resolve, reject);
  return chain;
}

function createInsertChain() {
  const chain: any = {};
  chain.values = vi.fn(() => Promise.resolve());
  return chain;
}

describe('backupSlaWorker.checkCompliance', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    selectMock.mockReset();
  });

  it('checks missed backups against the same bound time as RPO, without rescanning jobs', async () => {
    const config = {id: CONFIG_ID, orgId: ORG_ID, targetDevices: [DEVICE_ID], rpoTargetMinutes: 15};
    for (const rows of [[config], [{id: DEVICE_ID}], [{completedAt: new Date(0)}], [], [], []]) {
      selectMock.mockReturnValueOnce(createQueryChain(rows));
    }
    const values = vi.fn();
    insertMock.mockReturnValue({values});
    vi.mocked(resolveAllBackupAssignedDevices).mockResolvedValueOnce([{
      deviceId: DEVICE_ID, featureLinkId: GROUP_ID, configId: CONFIG_ID,
      settings: {schedule: {frequency: 'daily', time: '01:00'}}, resolvedTimezone: 'UTC',
    }] as Awaited<ReturnType<typeof resolveAllBackupAssignedDevices>>);
    expect(await checkCompliance()).toEqual({checked: 1, breaches: 2});
    expect(values).toHaveBeenCalledWith(expect.objectContaining({eventType: 'missed_backup'}));
    expect(selectMock).toHaveBeenCalledTimes(6);
    expect(selectMock.mock.calls[2]![0].completedAt).toBe('backup_jobs.completed_at');
    const time = new PgDialect().sqlToQuery(selectMock.mock.results[2]!.value.where.mock.calls[0][0]);
    expect(time.params).toEqual(expect.arrayContaining([ORG_ID, DEVICE_ID]));
    expect(time.sql).toContain('seed_promoted_at is null');
    expect(time.sql).not.toContain('file_index_status');
  });

  it.each(['rpo_breach', 'missed_backup'])('resolves %s only after the job completion enters the window', async eventType => {
    for (const recent of [false, true]) {
      const event = {id: GROUP_ID, slaConfigId: CONFIG_ID, orgId: ORG_ID, deviceId: DEVICE_ID, eventType};
      selectMock.mockReturnValueOnce(createQueryChain([event]))
        .mockReturnValueOnce(createQueryChain([{rpoTargetMinutes: 15}]))
        .mockReturnValueOnce(createQueryChain([{completedAt: recent ? new Date() : new Date(0)}]));
      expect(await resolveEvents()).toEqual({resolved: recent ? 1 : 0});
      expect(selectMock.mock.calls.at(-1)![0].completedAt).toBe('backup_jobs.completed_at');
      const time = new PgDialect().sqlToQuery(selectMock.mock.results.at(-1)!.value.where.mock.calls[0][0]);
      expect(time.params).toEqual(expect.arrayContaining([ORG_ID, DEVICE_ID]));
      expect(time.sql).toContain('seed_promoted_at is null');
      expect(time.sql).not.toContain('verified');
    }
  });

  it('keeps the ordinary first RPO query sequence with the flag off and no seed series', async ({ onTestFinished }) => {
    vi.stubEnv('BACKUP_PROGRESSIVE_SEEDING', 'off');
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const config = { id: CONFIG_ID, orgId: ORG_ID, name: 'Daily', targetDevices: [DEVICE_ID], alertOnBreach: true, rpoTargetMinutes: 15 };
    for (const rows of [[config], [{ id: DEVICE_ID }], [], [], []]) selectMock.mockReturnValueOnce(createQueryChain(rows));
    executeMock.mockResolvedValueOnce([{ seed: null }]);
    const values = vi.fn();
    insertMock.mockReturnValueOnce({ values });
    vi.mocked(resolveAllBackupAssignedDevices).mockResolvedValueOnce([]);
    expect(await checkCompliance()).toEqual({ checked: 1, breaches: 1 });
    const details = { rpoTargetMinutes: 15, actualMinutes: null, lastBackupAt: null };
    expect(values).toHaveBeenCalledWith({
      orgId: ORG_ID, slaConfigId: CONFIG_ID, deviceId: DEVICE_ID, eventType: 'rpo_breach',
      details: { ...details, alertPending: true }, notificationHeld: false, detectedAt: expect.any(Date),
    });
    expect(publishMock).toHaveBeenCalledWith('backup.sla_breach', ORG_ID, {
      slaConfigId: CONFIG_ID, slaConfigName: 'Daily', deviceId: DEVICE_ID, eventType: 'rpo_breach', details,
    }, 'backup-sla-worker', { priority: 'high' });
    expect(selectMock).toHaveBeenCalledTimes(5);
    expect(executeMock).toHaveBeenCalledTimes(1);
    expect(new PgDialect().sqlToQuery(executeMock.mock.calls[0]![0]).sql).toMatch(/closed_at is null[\s\S]*as seed$/);
    expect(insertMock).toHaveBeenCalledTimes(1);
    expect(updateMock).toHaveBeenCalledTimes(1);
  });

  it('reconciles a held insert committed after the closing transaction swept visible events', async () => {
    const config = { id: CONFIG_ID, orgId: ORG_ID, targetDevices: [DEVICE_ID], alertOnBreach: true, rpoTargetMinutes: 15 };
    for (const rows of [[config], [{ id: DEVICE_ID }], [], [], []]) selectMock.mockReturnValueOnce(createQueryChain(rows));
    vi.mocked(resolveAllBackupAssignedDevices).mockResolvedValueOnce([]);
    let closed = false;
    const events: {notificationHeld: boolean}[] = [];
    insertMock.mockReturnValueOnce({ values: (event: typeof events[number]) => events.push(event) });
    const closing = { update: () => ({ set: (patch: { notificationHeld?: boolean }) => ({
      where: () => {
        if (patch.notificationHeld === false) for (const event of events) event.notificationHeld = false;
      },
    }) }) };
    // Closing transaction sweeps before the SLA insert, but keeps its close
    // uncommitted so the other transaction still reads an open series.
    executeMock.mockImplementation(async query => {
      const { sql } = new PgDialect().sqlToQuery(query);
      if (sql.includes('as seed')) return [{ seed: closed ? null : { stalled: false, overdue: false } }];
      if (!sql.includes('backup_sla_events')) return closed ? [{ id: CONFIG_ID }] : [];
      if (!events[0]?.notificationHeld || !sql.includes('notification_held') || !sql.includes('not exists')) return [];
      const row = { id: GROUP_ID, orgId: ORG_ID, deviceId: DEVICE_ID, slaConfigId: CONFIG_ID, alertOnBreach: true };
      if (sql.includes('update backup_sla_events')) events[0].notificationHeld = false;
      return [row];
    });
    await transaction(async () => {
      await supersedeSeed(closing as unknown as Parameters<typeof supersedeSeed>[0],
        CONFIG_ID, ORG_ID, DEVICE_ID, new Date(), 'base_lost');
      await transaction(async () => { await checkCompliance(); });
      expect(events).toMatchObject([{ notificationHeld: true }]);
      expect(publishMock).not.toHaveBeenCalled();
    });
    closed = true;
    await deliverClosedSeedBreaches();
    await deliverClosedSeedBreaches();
    expect(events).toMatchObject([{ notificationHeld: false }]);
    expect(publishMock).toHaveBeenCalledTimes(1);
    executeMock.mockResolvedValue([]);
  });

  it.each([
    ['never protected', false, { stalled: false, overdue: false }, true],
    ['prior restore point', true, { stalled: false, overdue: false }, false],
    ['no series', false, null, false],
    ['stalled', false, { stalled: true, overdue: false }, false],
    ['overdue', false, { stalled: false, overdue: true }, false],
  ] as const)('records an unresolved RPO breach for %s', async (_, prior, seed, held) => {
    const config = { id: CONFIG_ID, orgId: ORG_ID, targetDevices: [DEVICE_ID], alertOnBreach: true, rpoTargetMinutes: 15 };
    for (const rows of [[config], [{ id: DEVICE_ID }], prior ? [{ completedAt: new Date(0) }] : [], [], []]) {
      selectMock.mockReturnValueOnce(createQueryChain(rows));
    }
    executeMock.mockResolvedValue([{ seed }]);
    const values = vi.fn();
    insertMock.mockReturnValue({ values });
    vi.mocked(resolveAllBackupAssignedDevices).mockResolvedValueOnce([]);
    expect(await checkCompliance()).toEqual({ checked: 1, breaches: 1 });
    const event = values.mock.calls[0]![0];
    expect(event.eventType).toBe('rpo_breach');
    expect(event.notificationHeld ?? false).toBe(held);
    expect(publishMock).toHaveBeenCalledTimes(held ? 0 : 1);
    expect(summarizeSlaCompliance([{ ...config, lastEvaluatedAt: new Date() }], [event.slaConfigId]).compliancePercent).toBe(0);
    executeMock.mockResolvedValue([]);
  });

  it('still records and publishes the breach if seed evidence cannot be read', async () => {
    const config = { id: CONFIG_ID, orgId: ORG_ID, targetDevices: [DEVICE_ID], alertOnBreach: true, rpoTargetMinutes: 15 };
    for (const rows of [[config], [{ id: DEVICE_ID }], [], [], []]) selectMock.mockReturnValueOnce(createQueryChain(rows));
    executeMock.mockRejectedValueOnce(new Error('seed lookup failed'));
    const values = vi.fn();
    insertMock.mockReturnValue({ values });
    vi.mocked(resolveAllBackupAssignedDevices).mockResolvedValueOnce([]);
    expect(await checkCompliance()).toEqual({ checked: 1, breaches: 1 });
    expect(values).toHaveBeenCalledWith(expect.objectContaining({ eventType: 'rpo_breach', notificationHeld: false }));
    expect(publishMock).toHaveBeenCalledTimes(1);
  });

  it('evaluates devices expanded from targetGroups', async () => {
    selectMock
      .mockImplementationOnce(() => createQueryChain([{
        id: CONFIG_ID,
        orgId: ORG_ID,
        name: 'Tier 1',
        rpoTargetMinutes: 15,
        rtoTargetMinutes: 60,
        targetDevices: [],
        targetGroups: [GROUP_ID],
        alertOnBreach: true,
      }]) as any)
      .mockImplementationOnce(() => createQueryChain([{ deviceId: DEVICE_ID }]) as any)
      .mockImplementationOnce(() => createQueryChain([{ completedAt: new Date() }]) as any)
      .mockImplementationOnce(() => createQueryChain([{ estimatedRtoMinutes: 30 }]) as any);
    insertMock.mockImplementation(() => createInsertChain() as any);
    vi.mocked(resolveAllBackupAssignedDevices).mockResolvedValueOnce([{
      deviceId: DEVICE_ID,
      featureLinkId: 'feature-1',
      configId: 'config-1',
      settings: { schedule: { frequency: 'daily', time: '01:00' } },
      resolvedTimezone: 'UTC',
    }] as any);

    const result = await checkCompliance();

    expect(result.checked).toBe(1);
    expect(result.breaches).toBe(0);
    expect(insertMock).not.toHaveBeenCalled();
    // A clean pass still stamps the config as evaluated, so the dashboard can
    // tell "checked, compliant" from "never checked".
    expect(setMock).toHaveBeenCalledWith({ lastEvaluatedAt: expect.any(Date) });
  });

  it('treats failed jobs as missed backups when no completed job exists in-window', async () => {
    selectMock
      .mockImplementationOnce(() => createQueryChain([{
        id: CONFIG_ID,
        orgId: ORG_ID,
        name: 'Tier 1',
        rpoTargetMinutes: 15,
        rtoTargetMinutes: 60,
        targetDevices: [DEVICE_ID],
        targetGroups: [],
        alertOnBreach: false,
      }]) as any)
      // #3182 — the direct-device clamp query: config.orgId's own device row
      // comes back (targetDevices is trusted no further than what this query
      // actually returns).
      .mockImplementationOnce(() => createQueryChain([{ id: DEVICE_ID }]) as any)
      .mockImplementationOnce(() => createQueryChain([]) as any)
      .mockImplementationOnce(() => createQueryChain([]) as any)
      .mockImplementationOnce(() => createQueryChain([{ estimatedRtoMinutes: 30 }]) as any)
      .mockImplementationOnce(() => createQueryChain([]) as any);
    const valuesMock = vi.fn(() => Promise.resolve());
    insertMock.mockImplementation(() => ({ values: valuesMock }) as any);
    vi.mocked(resolveAllBackupAssignedDevices).mockResolvedValueOnce([{
      deviceId: DEVICE_ID,
      featureLinkId: 'feature-1',
      configId: 'config-1',
      settings: { schedule: { frequency: 'daily', time: '01:00' } },
      resolvedTimezone: 'UTC',
    }] as any);

    const result = await checkCompliance();

    expect(result.checked).toBe(1);
    expect(result.breaches).toBe(2);
    expect(valuesMock).toHaveBeenCalledWith(expect.objectContaining({
      eventType: 'rpo_breach',
    }));
    expect(valuesMock).toHaveBeenCalledWith(expect.objectContaining({
      eventType: 'missed_backup',
    }));
  });

  it('#3182 — drops a targetDevices id belonging to another org from the direct-device clamp', async () => {
    const OTHER_ORG_DEVICE_ID = '55555555-5555-5555-5555-555555555555';
    let clampChain: any;
    selectMock
      .mockImplementationOnce(() => createQueryChain([{
        id: CONFIG_ID,
        orgId: ORG_ID,
        name: 'Tier 1',
        rpoTargetMinutes: 15,
        rtoTargetMinutes: 60,
        // targetDevices names a device from ANOTHER org alongside this
        // config's own device. Pre-#3182, this array was trusted as-is and
        // both ids would be checked.
        targetDevices: [DEVICE_ID, OTHER_ORG_DEVICE_ID],
        targetGroups: [],
        alertOnBreach: false,
      }]) as any)
      .mockImplementationOnce(() => {
        // Simulates what a real DB returns once `eq(devices.orgId,
        // config.orgId)` filters the clamp query: only the config's own-org
        // device row comes back, even though the request asked for both ids.
        clampChain = createQueryChain([{ id: DEVICE_ID }]);
        return clampChain;
      })
      .mockImplementationOnce(() => createQueryChain([{ completedAt: new Date() }]) as any) // RPO: recent, no breach
      .mockImplementationOnce(() => createQueryChain([{ estimatedRtoMinutes: 30 }]) as any); // RTO: under target, no breach
    vi.mocked(resolveAllBackupAssignedDevices).mockResolvedValueOnce([]); // no scheduled coverage -> skip missed-backup check

    const result = await checkCompliance();

    // Only ONE device gets checked/considered — proving the resolver used the
    // clamp query's result, not the raw two-entry targetDevices array. Before
    // #3182 this would be checked: 2 (both ids trusted directly).
    expect(result.checked).toBe(1);
    expect(result.breaches).toBe(0);
    expect(insertMock).not.toHaveBeenCalled();

    // The clamp query itself carries the org-equality condition alongside the
    // full id list — the filtering is a DB-level guarantee, not app-level
    // post-filtering of a fetched list.
    const whereArgs = collectSqlLeafStrings(clampChain.where.mock.calls[0][0]);
    expect(whereArgs).toContain(DEVICE_ID);
    expect(whereArgs).toContain(OTHER_ORG_DEVICE_ID);
    expect(whereArgs).toContain('devices.org_id');
    expect(whereArgs).toContain(ORG_ID);
  });

  it('#3182 — issues the group-expansion query with an org predicate on membership, group, and device', async () => {
    let groupChain: any;
    selectMock
      .mockImplementationOnce(() => createQueryChain([{
        id: CONFIG_ID,
        orgId: ORG_ID,
        name: 'Tier 1',
        rpoTargetMinutes: 15,
        rtoTargetMinutes: 60,
        targetDevices: [],
        targetGroups: [GROUP_ID],
        alertOnBreach: false,
      }]) as any)
      .mockImplementationOnce(() => {
        groupChain = createQueryChain([{ deviceId: DEVICE_ID }]);
        return groupChain;
      })
      .mockImplementationOnce(() => createQueryChain([{ completedAt: new Date() }]) as any) // RPO: recent, no breach
      .mockImplementationOnce(() => createQueryChain([{ estimatedRtoMinutes: 30 }]) as any); // RTO: under target, no breach
    vi.mocked(resolveAllBackupAssignedDevices).mockResolvedValueOnce([]); // no scheduled coverage -> skip missed-backup check

    const result = await checkCompliance();

    expect(result.checked).toBe(1);
    expect(result.breaches).toBe(0);

    // Two joins — deviceGroups and devices — each independently verifying its
    // own org_id against the membership row, not just a bare id match (#3182:
    // a membership row could otherwise name a group or device from a
    // different org than the membership itself).
    expect(groupChain.innerJoin).toHaveBeenCalledTimes(2);
    expect(groupChain.innerJoin.mock.calls[0][0]).toBe(deviceGroups);
    expect(groupChain.innerJoin.mock.calls[1][0]).toBe(devices);

    const whereArgs = collectSqlLeafStrings(groupChain.where.mock.calls[0][0]);
    expect(whereArgs).toContain(GROUP_ID);
    expect(whereArgs).toContain('device_group_memberships.org_id');
    expect(whereArgs).toContain('device_groups.org_id');
    expect(whereArgs).toContain('devices.org_id');
    expect(whereArgs).toContain(ORG_ID);
  });
});

describe('seed SLA notifications', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns the minimum targeting grace or the 30 day default', async () => {
    executeMock.mockResolvedValueOnce([{ days: 7 }]).mockResolvedValueOnce([{ days: null }]);
    expect(await seedGraceDays(ORG_ID, DEVICE_ID)).toBe(7);
    expect(await seedGraceDays(ORG_ID, DEVICE_ID)).toBe(30);
  });

  it('claims held events once and honors muted configurations', async () => {
    const breach = {
      id: CONFIG_ID, slaConfigId: CONFIG_ID, slaConfigName: 'Tier 1', deviceId: DEVICE_ID,
      eventType: 'rpo_breach', details: { actualMinutes: null }, alertOnBreach: true,
    };
    executeMock.mockResolvedValueOnce([breach, { ...breach, alertOnBreach: false }]).mockResolvedValueOnce([]);
    await releaseHeldSeedBreaches(ORG_ID, DEVICE_ID);
    await releaseHeldSeedBreaches(ORG_ID, DEVICE_ID);
    expect(publishMock).toHaveBeenCalledTimes(1);
    expect(publishMock).toHaveBeenCalledWith('backup.sla_breach', ORG_ID, {
      slaConfigId: CONFIG_ID, slaConfigName: 'Tier 1', deviceId: DEVICE_ID, eventType: 'rpo_breach', details: breach.details,
    }, 'backup-sla-worker', { priority: 'high', eventId: CONFIG_ID });
  });

  it('propagates a publish error so the monitor rolls back the claim', async () => {
    executeMock.mockResolvedValueOnce([{ alertOnBreach: true, id: CONFIG_ID }]);
    publishMock.mockRejectedValueOnce(new Error('Redis unavailable'));
    await expect(releaseHeldSeedBreaches(ORG_ID, DEVICE_ID)).rejects.toThrow('Redis unavailable');
  });

  it.each([false, true])('queries SLA events only with a closed seed series (closed=%s)', async closed => {
    const queries: string[] = [];
    executeMock.mockImplementation(async query => {
      const { sql } = new PgDialect().sqlToQuery(query);
      queries.push(sql);
      return closed && sql.includes('select id from backup_seed_series') ? [{ id: CONFIG_ID }] : [];
    });
    await deliverClosedSeedBreaches();
    expect(queries.filter(q => q.includes('backup_sla_events'))).toHaveLength(closed ? 1 : 0);
    expect(queries[0]).toMatch(/backup_seed_series\s+where closed_at is not null\s+order by id limit 1/i);
  });

  it('continues after a failed release and retries only that event next pass', async () => {
    const ids = [1, 2, 3].map(n => `00000000-0000-4000-8000-00000000000${n}`);
    let pending = new Set(ids);
    transaction.mockImplementation(async run => {
      const before = new Set(pending);
      try { await run(); } catch (error) {
        pending = before;
        throw error;
      }
    });
    executeMock.mockImplementation(async query => {
      const { sql, params } = new PgDialect().sqlToQuery(query);
      if (sql.includes('select id from backup_seed_series')) return [{ id: CONFIG_ID }];
      if (sql.includes('update backup_sla_events')) {
        const claimed = [...pending].filter(id => !sql.includes('e.id =') || params.includes(id));
        return claimed.map(id => {
          pending.delete(id);
          return { id, alertOnBreach: true };
        });
      }
      return [...pending].map(id => ({ id, orgId: ORG_ID, deviceId: DEVICE_ID }));
    });
    const failure = new Error('offline');
    publishMock.mockRejectedValueOnce(failure);
    await deliverClosedSeedBreaches();
    expect(capture).toHaveBeenCalledExactlyOnceWith(failure, undefined, { eventId: ids[0] });
    expect(publishMock.mock.calls.map(call => call[4].eventId)).toEqual(ids);
    expect([...pending]).toEqual([ids[0]]);
    await deliverClosedSeedBreaches();
    expect(publishMock.mock.calls.map(call => call[4].eventId)).toEqual([...ids, ids[0]]);
    expect(pending.size).toBe(0);
  });
});
