/**
 * The timezone decides when a backup runs. The sweep reads the timezones of all
 * its devices in one statement (`resolveDeviceTimezones`); a manual run reads one
 * device at a time (`resolveDeviceTimezone`). Both must give the same answer, in
 * every database context, and the sweep must not go back to one read per device.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const probe = vi.hoisted(() => ({ recording: false, statements: [] as string[], failTimezoneReads: 0 }));

// Count what the request pool (`breeze-api`) sends; fixtures use another client.
// The driver's own pg_type lookup runs once per new connection and is left out.
vi.mock('postgres', async (importOriginal) => {
  const actual = await importOriginal<typeof import('postgres')>();
  const original = (actual as unknown as { default: (...args: unknown[]) => unknown }).default;
  const wrapped = (url: unknown, options?: { connection?: { application_name?: string } }) =>
    original(url, options?.connection?.application_name === 'breeze-api'
      ? { ...options, debug: (_connection: number, query: string) => { if (probe.recording && !query.includes('pg_catalog.pg_type')) probe.statements.push(query); } }
      : options);
  return { ...actual, default: Object.assign(wrapped, original) };
});

// Makes the next N timezone reads fail in Postgres, inside the caller's own transaction.
vi.mock('../../db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../db')>();
  const select = (fields?: Record<string, unknown>) => {
    if (fields && 'siteTimezone' in fields && probe.failTimezoneReads > 0) {
      probe.failTimezoneReads -= 1;
      return actual.db.select({ ...fields, siteTimezone: sql<string>`(1 / 0)::text` } as never);
    }
    return fields ? actual.db.select(fields as never) : actual.db.select();
  };
  return {
    ...actual,
    db: new Proxy(actual.db, { get: (target, key) => (key === 'select' ? select : Reflect.get(target, key)) }),
  };
});

const queue = vi.hoisted(() => ({ enqueue: vi.fn(async (_jobId: string) => undefined as unknown) }));
vi.mock('../../jobs/backupEnqueue', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../jobs/backupEnqueue')>()),
  enqueueBackupDispatch: queue.enqueue,
}));

import { withDbAccessContext, withSystemDbAccessContext, type DbAccessContext } from '../../db';
import {
  backupConfigs,
  backupJobs,
  configPolicyAssignments,
  configPolicyBackupSettings,
  configPolicyFeatureLinks,
  configurationPolicies,
  organizations,
  partners,
  sites,
} from '../../db/schema';
import { __testOnly } from '../../jobs/backupWorker';
import { buildDbAccessContext } from '../../middleware/auth';
import { getBackupHealthSummary } from '../../routes/backup/readinessCalculator';
import {
  resolveAllBackupAssignedDevices,
  resolveDeviceTimezone,
  resolveDeviceTimezones,
} from '../../services/featureConfigResolver';
import { createDevice, createOrganization, createPartner, createSite } from './db-utils';
import { getTestDb } from './setup';

let partnerId: string;
let orgId: string;

async function deviceInZone(org: string, timezone: string): Promise<string> {
  const site = (await createSite({ orgId: org }))!;
  await getTestDb().update(sites).set({ timezone }).where(eq(sites.id, site.id));
  return (await createDevice({ orgId: org, siteId: site.id })).id;
}

/** An organization-wide daily backup that is due now in `timezone`. */
async function assignBackupDueNow(org: string, timezone: string): Promise<void> {
  const tdb = getTestDb();
  const [config] = await tdb.insert(backupConfigs)
    .values({ orgId: org, name: 'Primary', type: 'file', provider: 'local', providerConfig: {} }).returning();
  const [policy] = await tdb.insert(configurationPolicies).values({ orgId: org, name: 'Backup', status: 'active' }).returning();
  const [link] = await tdb.insert(configPolicyFeatureLinks).values({ configPolicyId: policy!.id, featureType: 'backup' }).returning();
  const time = new Date().toLocaleTimeString('en-GB', { timeZone: timezone, hour: '2-digit', minute: '2-digit' });
  await tdb.insert(configPolicyBackupSettings).values({
    featureLinkId: link!.id, orgId: org, schedule: { frequency: 'daily', time }, retention: {},
    paths: ['/data'], backupMode: 'file', targets: { paths: ['/data'] }, destinationConfigId: config!.id,
  });
  await tdb.insert(configPolicyAssignments).values({ configPolicyId: policy!.id, level: 'organization', targetId: org, priority: 0 });
}

const SYSTEM: DbAccessContext = { scope: 'system', orgId: null, accessibleOrgIds: null, accessiblePartnerIds: null, userId: null };
const contexts = (): Array<[string, DbAccessContext]> => [
  ['system', SYSTEM],
  ['partner', buildDbAccessContext({ scope: 'partner', orgId: null, accessibleOrgIds: [orgId], partnerId, userId: null })],
  ['organization', buildDbAccessContext({ scope: 'organization', orgId, accessibleOrgIds: [orgId], partnerId, userId: null })],
];

beforeEach(async () => {
  probe.recording = false;
  probe.statements.length = 0;
  probe.failTimezoneReads = 0;
  queue.enqueue.mockClear();
  partnerId = (await createPartner())!.id;
  await getTestDb().update(partners).set({ timezone: 'Asia/Bangkok' }).where(eq(partners.id, partnerId));
  orgId = (await createOrganization({ partnerId }))!.id;
});

describe('resolveDeviceTimezones', () => {
  it('answers like resolveDeviceTimezone for every zone, org setting and context', async () => {
    const valid = await deviceInZone(orgId, 'America/New_York');
    const blank = await deviceInZone(orgId, '');
    const foreign = await deviceInZone((await createOrganization({ partnerId: (await createPartner())!.id }))!.id, 'Africa/Cairo');
    const sibling = await deviceInZone((await createOrganization({ partnerId }))!.id, 'America/Lima');
    const unknown = randomUUID();
    // No device without a site: devices.site_id is NOT NULL. The unit test covers a null site zone.
    const ids = [
      valid, blank, foreign, sibling, unknown,
      await deviceInZone(orgId, '  '),
      await deviceInZone(orgId, 'Not/AZone'),
      await deviceInZone(orgId, 'utc'),
    ];

    for (const settings of [{}, { timezone: 'Europe/Paris' }, { timezone: '' }, { timezone: 'Bad/Zone' }, { timezone: 5 }, { timezone: null }, { timezone: ['UTC'] }]) {
      await getTestDb().update(organizations).set({ settings }).where(eq(organizations.id, orgId));
      for (const [scope, context] of contexts()) {
        for (const partnerTz of ['Asia/Bangkok', null]) {
          const label = JSON.stringify({ settings, scope, partnerTz });
          await withDbAccessContext(context, async () => {
            const single: Array<[string, string]> = [];
            for (const id of ids) single.push([id, await resolveDeviceTimezone(id, { partnerTz })]);
            const bulk = await resolveDeviceTimezones(ids, partnerTz);
            expect([...bulk], label).toEqual(single);

            // Fixed answers too, so that both being wrong together is caught.
            const fallback = partnerTz ?? 'UTC';
            expect(bulk.get(valid), label).toBe('America/New_York');
            expect(bulk.get(blank), label).toBe(settings.timezone === 'Europe/Paris' ? 'Europe/Paris' : fallback);
            expect(bulk.get(unknown), label).toBe(fallback);
            expect(bulk.get(foreign), label).toBe(scope === 'system' ? 'Africa/Cairo' : fallback);
            expect(bulk.get(sibling), label).toBe(scope === 'system' ? 'America/Lima' : fallback);
          });
        }
      }
    }
  });

  it('runs no query for an empty list', async () => {
    await withSystemDbAccessContext(async () => {
      probe.recording = true;
      expect(await resolveDeviceTimezones([], 'Asia/Bangkok')).toEqual(new Map());
      probe.recording = false;
    });
    expect(probe.statements).toEqual([]);
  });
});

describe('resolveAllBackupAssignedDevices', () => {
  it('sends the same number of statements for 2 and for 12 devices', async () => {
    await assignBackupDueNow(orgId, 'UTC');
    const counts: Record<string, number[]> = {};
    let have = 0;
    for (const size of [2, 12]) {
      for (; have < size; have++) await deviceInZone(orgId, 'America/Toronto');
      for (const [scope, context] of contexts()) {
        probe.statements.length = 0;
        probe.recording = true;
        const assigned = await withDbAccessContext(context, () => resolveAllBackupAssignedDevices(orgId));
        probe.recording = false;
        expect(assigned.map((entry) => entry.resolvedTimezone)).toEqual(Array(size).fill('America/Toronto'));
        expect(probe.statements.length).toBeGreaterThan(0);
        (counts[scope] ??= []).push(probe.statements.length);
      }
    }
    for (const [small, large] of Object.values(counts)) expect(large).toBe(small);
  });

  it('reads no timezone when no device is assigned', async () => {
    await assignBackupDueNow(orgId, 'UTC');
    probe.recording = true;
    expect(await withSystemDbAccessContext(() => resolveAllBackupAssignedDevices(orgId))).toEqual([]);
    probe.recording = false;
    expect(probe.statements.length).toBeGreaterThan(0);
    expect(probe.statements.filter((statement) => /"sites"/.test(statement))).toEqual([]);
  });
});

describe('a failed timezone read', () => {
  beforeEach(async () => {
    await assignBackupDueNow(orgId, 'America/Toronto');
    await deviceInZone(orgId, 'America/Toronto');
  });

  it('rejects the resolver', async () => {
    probe.failTimezoneReads = 1;
    await expect(withSystemDbAccessContext(() => resolveAllBackupAssignedDevices(orgId)))
      .rejects.toMatchObject({ cause: { code: '22012' } });
    expect(probe.failTimezoneReads).toBe(0);
  });

  it('is reported as readFailed by the backup health summary', async () => {
    const [, organization] = contexts()[2]!;
    const read = () => withDbAccessContext(organization, () => getBackupHealthSummary(orgId));
    expect((await read()).readFailed).toBe(false);
    probe.failTimezoneReads = 1;
    expect((await read()).readFailed).toBe(true);
    expect(probe.failTimezoneReads).toBe(0);
  });

  it('enqueues nothing for that organization and goes on to the next', async () => {
    const other = (await createOrganization({ partnerId }))!.id;
    await assignBackupDueNow(other, 'America/Toronto');
    await deviceInZone(other, 'America/Toronto');

    probe.failTimezoneReads = 1; // whichever organization the scheduler takes first
    expect(await __testOnly.processCheckSchedules()).toEqual({ enqueued: 1 });
    expect(queue.enqueue).toHaveBeenCalledTimes(1);
    expect(await getTestDb().select().from(backupJobs)).toHaveLength(1);

    // The next tick makes up the failed one.
    expect(await __testOnly.processCheckSchedules()).toEqual({ enqueued: 1 });
    const jobs = await getTestDb().select({ orgId: backupJobs.orgId }).from(backupJobs);
    expect(jobs.map((job) => job.orgId).sort()).toEqual([orgId, other].sort());
  });
});
