/**
 * #15690: a dynamic group whose rule reads a security fact follows the
 * device's security report and its escrowed recovery key. Real Postgres under
 * the agent's org-scoped RLS context, the real routes, the real queue and the
 * real job body (`runDeviceGroupReevaluationJob`, what the worker runs).
 *
 * The filter engine does not know the security facts while their family is not
 * ready. Until it does, a rule on them is evaluated here with the conditions
 * the device list compiles for the same fields (`deviceMatchesFilters` below).
 * Which groups are evaluated, for which device and when stays the real code.
 *
 * Run:
 *   pnpm test-stack up
 *   npx vitest run --config vitest.integration.config.ts src/__tests__/integration/securityFactReevaluation.integration.test.ts
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq, getTableColumns, sql, type SQL } from 'drizzle-orm';
import { Hono } from 'hono';
import { DEVICE_FACTS } from '@breeze/shared';
import type { FilterConditionGroup } from '../../services/filterEngine';

vi.mock('../../services/filterEngine', async (original) => {
  const engine = await original<typeof import('../../services/filterEngine')>();
  const onFacts = (filter: FilterConditionGroup) => engine.extractFieldsFromFilter(filter).every((name) => name.startsWith('securityStatus.'));
  const deviceMatchesFilters: typeof engine.deviceMatchesFilters = async (deviceId, filters, options) => {
    const result = await engine.deviceMatchesFilters(deviceId, filters.filter(({ filter }) => !onFacts(filter)), options);
    const { db } = await import('../../db');
    const { devices } = await import('../../db/schema');
    const { securityStatusProjection } = await import('../../services/deviceListQuery/projections/securityStatus');
    for (const { key, filter } of filters.filter((entry) => onFacts(entry.filter))) {
      const conditions = filter.conditions.map((condition) => {
        const { field, operator, value } = condition as { field: string; operator: string; value: unknown };
        return securityStatusProjection.filterFields![field]!.compile(operator, value, {}) as SQL;
      });
      const rows = await db.execute(sql`SELECT ${devices.id} FROM ${devices} ${securityStatusProjection.filterRead!({})} WHERE ${and(eq(devices.id, deviceId), ...conditions)}`);
      if (rows.length > 0) result.matched.add(key);
    }
    return result;
  };
  return { ...engine, deviceMatchesFilters };
});
// The real request, observed: two reports merge into one queued job, which no
// longer says what each of them announced.
vi.mock('../../jobs/deviceGroupJobs', async (original) => {
  const jobs = await original<typeof import('../../jobs/deviceGroupJobs')>();
  return { ...jobs, requestDeviceGroupReevaluationAfterCommit: vi.fn(jobs.requestDeviceGroupReevaluationAfterCommit) };
});

import { db, withDbAccessContext, withSystemDbAccessContext, type DbAccessContext } from '../../db';
import { deviceGroupMemberships, deviceGroups, devices, securityStatus } from '../../db/schema';
import {
  deviceGroupReevaluationJobId, getDeviceGroupReevaluationQueue, requestDeviceGroupReevaluationAfterCommit, runDeviceGroupReevaluationJob,
} from '../../jobs/deviceGroupJobs';
import { handleSecurityCommandResult, upsertSecurityStatusForDevice } from '../../routes/agents/helpers';
import type { SecurityStatusPayload } from '../../routes/agents/schemas';
import { agentSecurityRoutes } from '../../routes/agents/security';
import { changedFactFields, readFactValues } from '../../services/deviceFacts/changes';
import { SECURITY_FACT_COLUMNS, SECURITY_FACT_NAMES } from '../../services/deviceFacts/securityChanges';
import { securityStatusProjection } from '../../services/deviceListQuery/projections/securityStatus';
import { extractFieldsFromFilter } from '../../services/filterEngine';
import { escrowRecoveryKeys } from '../../services/recoveryKeyEscrow';
import { insertDevices, seedTwoPartners } from './deviceListQuery.fixtures';
import { awaitQueuedJob, backendPid, gate, waitForBlock, waitForStart } from './partnerDeviceGroupEvaluation.helpers';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);

const rule = (field: string, value: unknown) =>
  ({ operator: 'AND', conditions: [{ field: `securityStatus.${field}`, operator: 'equals', value }] }) as FilterConditionGroup;
const FIREWALL_OFF = rule('firewallEnabled', false);

const REPORT = {
  provider: 'bitdefender', realTimeProtection: true, firewallEnabled: true, threatCount: 0, encryptionStatus: 'encrypted',
  encryptionDetails: { source: 'bitlocker', volumes: [{ mount: 'C:', protected: true }] },
} as SecurityStatusPayload;
const OFF = { ...REPORT, firewallEnabled: false } as SecurityStatusPayload;

/** Reports with every value, with few and with none: a fact can depend on a column only beside certain others. */
const REPORTS = [
  {
    ...REPORT, provider: 'windows_defender', providerVersion: '4.18', definitionsVersion: '1.441', definitionsDate: '2026-12-01T00:00:00.000Z',
    lastScan: '2026-12-01T00:00:00.000Z', lastScanType: 'quick', gatekeeperEnabled: true,
    localAdminSummary: { adminCount: 2, localAccountCount: 3, accounts: [{ username: 'a', enabled: true }] },
    passwordPolicySummary: { source: 'netapi', minLength: 12, maxAgeDays: 90, historyCount: 24, lockoutThreshold: 5, complexityEnabled: true },
    avProducts: [{ displayName: 'Windows Defender', provider: 'windows_defender', realTimeProtection: true }],
  },
  { provider: 'other', firewallEnabled: true, encryptionStatus: 'encrypted', encryptionDetails: { source: 'lsblk', volumes: [{ mount: '/', method: 'luks', protected: true }] } },
  { provider: 'other' },
] as SecurityStatusPayload[];

/** For each column a report writes, values to change it to. A new column needs its own here. */
const OTHER_VALUES: Record<string, unknown[]> = {
  provider: ['sentinelone', 'other', 'unknown'],
  providerVersion: ['x', null],
  definitionsVersion: ['x', null],
  definitionsDate: [new Date('2001-01-01'), new Date('2035-01-01'), null],
  realTimeProtection: [true, false, null],
  lastScan: [new Date('2001-01-01'), new Date('2035-01-01'), null],
  lastScanType: ['full', null],
  threatCount: [0, 7],
  firewallEnabled: [false, null],
  encryptionStatus: ['unencrypted', 'partial', 'unknown', null],
  encryptionDetails: [{ source: 'bitlocker', volumes: [{ mount: 'C:', protected: false }] }, null],
  localAdminSummary: [{ adminCount: 8, localAccountCount: 9, accounts: [] }, null],
  passwordPolicySummary: [{ source: 'netapi', minLength: 0 }, null],
  avProducts: [[{ displayName: 'S1', provider: 'sentinelone', realTimeProtection: false }], [], null],
  gatekeeperEnabled: [true, false, null],
  updatedAt: [new Date('2001-01-01'), new Date('2035-01-01')],
};

/** Every fact a first report announces: all but the recovery key, which is not read from it. */
const REPORTED_KEYS = DEVICE_FACTS.security.fields.map((field) => field.key).filter((key) => key !== 'securityStatus.recoveryKeyEscrowed');

const agentContext = (orgId: string): DbAccessContext =>
  ({ scope: 'organization', orgId, accessibleOrgIds: [orgId], accessiblePartnerIds: [], userId: null });

const announced = () => vi.mocked(requestDeviceGroupReevaluationAfterCommit).mock.calls.map(([request]) => request.changedFields);

async function seedGroup(owner: { orgId: string } | { partnerId: string }, filter: FilterConditionGroup): Promise<string> {
  return withSystemDbAccessContext(async () => {
    const [row] = await db.insert(deviceGroups).values({
      orgId: null, partnerId: null, ...owner, name: `facts ${randomUUID().slice(0, 8)}`, type: 'dynamic',
      // Derived as a group save derives it.
      filterConditions: filter, filterFieldsUsed: extractFieldsFromFilter(filter),
    }).returning({ id: deviceGroups.id });
    return row!.id;
  });
}

const memberIds = async (groupId: string) => (await withSystemDbAccessContext(() => db.select({ id: deviceGroupMemberships.deviceId })
  .from(deviceGroupMemberships).where(eq(deviceGroupMemberships.groupId, groupId)))).map((row) => row.id);

/** Sends a report through the real route, which opens its own org context. */
async function report(orgId: string, deviceId: string, body: SecurityStatusPayload) {
  const app = new Hono();
  app.use('*', async (c: any, next: any) => {
    c.set('agent', { orgId, deviceId, agentId: deviceId, partnerId: null, role: 'agent' });
    await next();
  });
  app.route('/agents', agentSecurityRoutes);
  const res = await app.request(`/agents/${deviceId}/security/status`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  expect(res.status).toBe(200);
}

/** Takes the device's queued job, runs it as the worker does and gives its changed fields. */
async function runQueued(deviceId: string): Promise<string[]> {
  const job = await awaitQueuedJob(deviceId);
  await runDeviceGroupReevaluationJob(job.data);
  await job.remove();
  return job.data.changedFields;
}

async function expectNoQueuedJob(deviceId: string) {
  // The enqueue runs after the commit; give it time to have happened.
  await new Promise((resolve) => setTimeout(resolve, 500));
  expect(await getDeviceGroupReevaluationQueue().getJob(deviceGroupReevaluationJobId(deviceId))).toBeUndefined();
}

async function deviceInOrgA() {
  const f = await seedTwoPartners();
  const [deviceId] = await insertDevices([{ orgId: f.p1.orgA, siteId: f.p1.siteA1, osType: 'windows' }]);
  return { f, orgId: f.p1.orgA, deviceId: deviceId! };
}

/** Two reports in transactions of their own: `later` waits for `earlier`, which commits only then. */
async function overlapping(orgId: string, deviceId: string, earlier: SecurityStatusPayload, later: SecurityStatusPayload) {
  vi.mocked(requestDeviceGroupReevaluationAfterCommit).mockClear();
  const [written, started, commit] = [gate(), gate(), gate()];
  const pids = { earlier: 0, later: 0 };
  const first = withDbAccessContext(agentContext(orgId), async () => {
    pids.earlier = await backendPid();
    await upsertSecurityStatusForDevice(deviceId, orgId, earlier);
    written.release();
    await commit.promise;
  });
  try {
    await waitForStart(written.promise, first);
    const second = withDbAccessContext(agentContext(orgId), async () => {
      pids.later = await backendPid();
      started.release();
      await upsertSecurityStatusForDevice(deviceId, orgId, later);
    });
    await waitForStart(started.promise, second);
    await waitForBlock(pids.later, pids.earlier);
    commit.release();
    await Promise.all([first, second]);
  } finally {
    commit.release();
  }
}

describe('security reports re-evaluate the groups on security facts', () => {
  beforeEach(() => { vi.mocked(requestDeviceGroupReevaluationAfterCommit).mockClear(); });
  afterEach(async () => { await getDeviceGroupReevaluationQueue().obliterate({ force: true }).catch(() => {}); });

  runDb('a report moves a device into and out of a group', async () => {
    const { orgId, deviceId } = await deviceInOrgA();
    const firewallOff = await seedGroup({ orgId }, FIREWALL_OFF);
    const encrypted = await seedGroup({ orgId }, rule('encryptionStatus', 'encrypted'));

    await report(orgId, deviceId, REPORT);
    // The report only queues; membership changes when the job runs.
    expect(await memberIds(encrypted)).toEqual([]);
    expect([...await runQueued(deviceId)].sort()).toEqual([...REPORTED_KEYS].sort());
    expect(await memberIds(encrypted)).toEqual([deviceId]);
    expect(await memberIds(firewallOff)).toEqual([]);

    await report(orgId, deviceId, OFF);
    expect(await runQueued(deviceId)).toEqual(['securityStatus.firewallEnabled']);
    expect(await memberIds(firewallOff)).toEqual([deviceId]);

    // The same report again, then one that changes only what is no fact: nothing is queued.
    await report(orgId, deviceId, OFF);
    await report(orgId, deviceId, { ...OFF, definitionsVersion: '7.1', lastScan: '2026-12-01T00:00:00.000Z', lastScanType: 'quick' } as SecurityStatusPayload);
    await expectNoQueuedJob(deviceId);

    await report(orgId, deviceId, REPORT);
    expect(await runQueued(deviceId)).toEqual(['securityStatus.firewallEnabled']);
    expect(await memberIds(firewallOff)).toEqual([]);
    expect(await memberIds(encrypted)).toEqual([deviceId]);
  }, 30_000);

  runDb('the facts are read from the columns an unchanged report is recognized by, and from no other', async () => {
    const { orgId, deviceId } = await deviceInOrgA();
    // What names the row is not written by a report of a device that has one.
    const written = Object.keys(getTableColumns(securityStatus)).filter((column) => !['id', 'deviceId', 'orgId'].includes(column));
    expect(Object.keys(OTHER_VALUES).sort()).toEqual(written.sort());

    const setRow = (values: Record<string, unknown>) => getTestDb().update(securityStatus).set(values).where(eq(securityStatus.deviceId, deviceId));
    const readFacts = () => withDbAccessContext(agentContext(orgId), () => readFactValues(securityStatusProjection, SECURITY_FACT_NAMES, deviceId));
    const movesAFact = new Set<string>();
    for (const osType of ['windows', 'macos', 'linux'] as const) {
      await getTestDb().update(devices).set({ osType }).where(eq(devices.id, deviceId));
      for (const body of REPORTS) {
        await report(orgId, deviceId, body);
        const [row] = await getTestDb().select().from(securityStatus).where(eq(securityStatus.deviceId, deviceId));
        const before = await readFacts();
        for (const [column, values] of Object.entries(OTHER_VALUES)) {
          for (const value of values) {
            await setRow({ [column]: value });
            if (changedFactFields(before, await readFacts()).length > 0) movesAFact.add(column);
          }
          await setRow({ [column]: row![column as keyof typeof row] });
        }
        expect(await readFacts()).toEqual(before);
      }
    }
    expect([...movesAFact].sort()).toEqual(Object.keys(SECURITY_FACT_COLUMNS).sort());
  }, 60_000);

  runDb('the same facts with their keys in another order and newer definitions are stored and announce nothing', async () => {
    const { orgId, deviceId } = await deviceInOrgA();
    await report(orgId, deviceId, REPORT);
    await runQueued(deviceId);
    vi.mocked(requestDeviceGroupReevaluationAfterCommit).mockClear();

    await report(orgId, deviceId, {
      ...REPORT, encryptionDetails: { volumes: [{ protected: true, mount: 'C:' }], source: 'bitlocker' }, definitionsDate: '2026-12-02T00:00:00.000Z',
    } as SecurityStatusPayload);
    const [row] = await getTestDb().select().from(securityStatus).where(eq(securityStatus.deviceId, deviceId));
    expect(row).toMatchObject({ definitionsDate: new Date('2026-12-02T00:00:00.000Z'), encryptionDetails: REPORT.encryptionDetails });
    expect(announced()).toEqual([]);
    await expectNoQueuedJob(deviceId);
  }, 30_000);

  runDb('the result of a status command announces like a report', async () => {
    const { orgId, deviceId } = await deviceInOrgA();
    const firewallOff = await seedGroup({ orgId }, FIREWALL_OFF);
    await report(orgId, deviceId, REPORT);
    await runQueued(deviceId);

    const command = { id: randomUUID(), deviceId, type: 'security_collect_status', payload: {} } as Parameters<typeof handleSecurityCommandResult>[0];
    const result = { status: 'completed', stdout: JSON.stringify(OFF) } as Parameters<typeof handleSecurityCommandResult>[1];
    await withDbAccessContext(agentContext(orgId), () => handleSecurityCommandResult(command, result));
    expect(await runQueued(deviceId)).toEqual(['securityStatus.firewallEnabled']);
    expect(await memberIds(firewallOff)).toEqual([deviceId]);
  }, 30_000);

  runDb('an escrowed key moves a device into a group and the loss of the last moves it out', async () => {
    const { orgId, deviceId } = await deviceInOrgA();
    const escrowed = await seedGroup({ orgId }, rule('recoveryKeyEscrowed', true));
    const snapshot = (...keys: string[]) => withDbAccessContext(agentContext(orgId), () => escrowRecoveryKeys(deviceId, orgId, 'snapshot',
      keys.map((recoveryKey) => ({ keyType: 'bitlocker_recovery_password' as const, volumeMount: 'C:', recoveryKey }))));

    await snapshot('first');
    expect(await runQueued(deviceId)).toEqual(['securityStatus.recoveryKeyEscrowed']);
    expect(await memberIds(escrowed)).toEqual([deviceId]);
    // Another key in its place: the device still has one.
    await snapshot('second');
    await expectNoQueuedJob(deviceId);
    await snapshot();
    expect(await runQueued(deviceId)).toEqual(['securityStatus.recoveryKeyEscrowed']);
    expect(await memberIds(escrowed)).toEqual([]);
  }, 30_000);

  runDb('two reports of one device at once end in the last state', async () => {
    const { orgId, deviceId } = await deviceInOrgA();
    const firewallOff = await seedGroup({ orgId }, FIREWALL_OFF);
    await report(orgId, deviceId, REPORT);
    await runQueued(deviceId);

    // The later one sends what was stored before the earlier one: compared with that, it would look unchanged.
    await overlapping(orgId, deviceId, OFF, REPORT);
    expect(announced()).toEqual([['securityStatus.firewallEnabled'], ['securityStatus.firewallEnabled']]);
    await runQueued(deviceId);
    expect(await memberIds(firewallOff)).toEqual([]);
  }, 30_000);

  runDb('two first reports of one device at once end in the last state', async () => {
    const { orgId, deviceId } = await deviceInOrgA();
    const firewallOff = await seedGroup({ orgId }, FIREWALL_OFF);

    // There is no row to lock yet, so both announce what a first report brings.
    await overlapping(orgId, deviceId, REPORT, OFF);
    expect(announced()).toEqual([REPORTED_KEYS, REPORTED_KEYS]);
    await runQueued(deviceId);
    expect(await memberIds(firewallOff)).toEqual([deviceId]);
  }, 30_000);

  runDb('a rolled back report announces nothing', async () => {
    const { orgId, deviceId } = await deviceInOrgA();
    await expect(withDbAccessContext(agentContext(orgId), async () => {
      await upsertSecurityStatusForDevice(deviceId, orgId, REPORT);
      await escrowRecoveryKeys(deviceId, orgId, 'snapshot', [{ keyType: 'bitlocker_recovery_password', volumeMount: 'C:', recoveryKey: 'k' }]);
      throw new Error('rolled back');
    })).rejects.toThrow('rolled back');
    // Both were requested inside the transaction, and neither was queued.
    expect(announced()).toEqual([REPORTED_KEYS, ['securityStatus.recoveryKeyEscrowed']]);
    await expectNoQueuedJob(deviceId);
    // The same report, committed, is still a first report.
    await report(orgId, deviceId, REPORT);
    expect((await runQueued(deviceId)).length).toBe(REPORTED_KEYS.length);
  }, 30_000);

  runDb('a report changes groups of its own organization, and partner-wide groups of its own partner only', async () => {
    const { f, orgId, deviceId } = await deviceInOrgA();
    // Devices elsewhere that match the same rule: no report of this device puts them anywhere.
    const [inOrgB, inOrgC] = await insertDevices([{ orgId: f.p1.orgB, siteId: f.p1.siteB1 }, { orgId: f.p2.orgC, siteId: f.p2.siteC1 }]);
    await getTestDb().insert(securityStatus).values([
      { deviceId: inOrgB!, orgId: f.p1.orgB, provider: 'bitdefender', firewallEnabled: false },
      { deviceId: inOrgC!, orgId: f.p2.orgC, provider: 'bitdefender', firewallEnabled: false },
    ]);
    const own = await seedGroup({ orgId }, FIREWALL_OFF);
    const ownPartner = await seedGroup({ partnerId: f.p1.id }, FIREWALL_OFF);
    const others = [
      await seedGroup({ orgId: f.p1.orgB }, FIREWALL_OFF),
      await seedGroup({ orgId: f.p2.orgC }, FIREWALL_OFF),
      await seedGroup({ partnerId: f.p2.id }, FIREWALL_OFF),
    ];

    await report(orgId, deviceId, OFF);
    await runQueued(deviceId);
    expect(await memberIds(own)).toEqual([deviceId]);
    expect(await memberIds(ownPartner)).toEqual([deviceId]);
    for (const other of others) expect(await memberIds(other)).toEqual([]);
    await expectNoQueuedJob(inOrgB!);
    await expectNoQueuedJob(inOrgC!);
  }, 30_000);
});
