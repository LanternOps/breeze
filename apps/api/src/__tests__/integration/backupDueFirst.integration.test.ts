/**
 * The backup tick skips an organization when no schedule that could reach it is
 * due in any zone its devices could have. The skip may only save work: every
 * backup that the full path creates must still be created, in the same minute.
 */
import './setup';

import { eq, sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type ZoneRead = typeof probe.zoneRead;
const probe = vi.hoisted(() => ({
  recording: false, statements: 0, resolvedOrgs: [] as string[], zoneRead: 'real' as 'real' | 'fails' | 'ignores sites',
  dispatched: [] as string[],
}));

// Count what the request pool (`breeze-api`) sends; fixtures use another client.
vi.mock('postgres', async (importOriginal) => {
  const actual = await importOriginal<typeof import('postgres')>();
  const original = (actual as unknown as { default: (...args: unknown[]) => unknown }).default;
  const wrapped = (url: unknown, options?: { connection?: { application_name?: string } }) =>
    original(url, options?.connection?.application_name === 'breeze-api'
      ? { ...options, debug: (_connection: number, query: string) => { if (probe.recording && !query.includes('pg_catalog.pg_type')) probe.statements += 1; } }
      : options);
  return { ...actual, default: Object.assign(wrapped, original) };
});
vi.mock('../../services/featureConfigResolver', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/featureConfigResolver')>();
  return {
    ...actual,
    resolveAllBackupAssignedDevices: (orgId: string) => {
      probe.resolvedOrgs.push(orgId);
      return actual.resolveAllBackupAssignedDevices(orgId);
    },
  };
});
vi.mock('../../services/orgTimezones', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/orgTimezones')>();
  return {
    ...actual,
    loadOrgTimezones: async (orgIds: string[]) => {
      // Fails in Postgres, so the transaction it ran in is aborted as well.
      if (probe.zoneRead === 'fails') await db.execute(sql`SELECT 1 / 0`);
      const orgs = await actual.loadOrgTimezones(orgIds);
      if (probe.zoneRead === 'ignores sites') {
        for (const org of orgs.values()) for (const zone of SITE_ZONES) org.zones.delete(zone);
      }
      return orgs;
    },
  };
});
vi.mock('../../jobs/backupEnqueue', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../jobs/backupEnqueue')>()),
  enqueueBackupDispatch: async () => undefined,
  enqueueBackupCatchUpDispatch: async ({ jobId }: { jobId: string }) => { probe.dispatched.push(jobId); },
  offerBackupDispatch: async ({ jobId }: { jobId: string }) => { probe.dispatched.push(jobId); return true; },
}));
vi.mock('../../services/agentCommandRelay', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/agentCommandRelay')>()),
  isAgentConnectedAnywhere: async () => true,
}));

import { db } from '../../db';
import {
  backupConfigs, backupJobs, configPolicyBackupSettings, configPolicyFeatureLinks, devices, organizations, partners, sites,
} from '../../db/schema';
import { __testOnly } from '../../jobs/backupWorker';
import { alertPolicy, type AlertPolicyInput, type PolicyOwner } from './alertEvaluationFixtures';
import { createDevice, createOrganization, createPartner, createSite } from './db-utils';
import { atSlotTime } from './scheduleClock';
import { getTestDb } from './setup';

// Zones that only sites have, so that the control below can leave them out.
const SITE_ZONES = ['Asia/Kolkata', 'Asia/Kathmandu', 'Australia/Lord_Howe', 'America/Los_Angeles', 'Asia/Tokyo'];
const NOON = new Date('2027-03-03T12:00:10Z');
const tick = (at: Date) => atSlotTime(at, () => __testOnly.processCheckSchedules());
const daily = (time: string, more: object = {}) => ({ frequency: 'daily', time, ...more });

async function partnerIn(timezone: string): Promise<string> {
  const { id } = await createPartner();
  await getTestDb().update(partners).set({ timezone }).where(eq(partners.id, id));
  return id;
}

/** An organization with a default destination. `settings` is stored as given, valid or not. */
async function orgOf(partnerId: string, settings: Record<string, unknown> = {}): Promise<string> {
  const { id } = await createOrganization({ partnerId, settings });
  await getTestDb().insert(backupConfigs)
    .values({ orgId: id, name: 'Primary', type: 'file', provider: 'local', providerConfig: {}, isDefault: true });
  return id;
}

async function deviceIn(orgId: string, timezone: string, hostname: string): Promise<string> {
  const site = await createSite({ orgId });
  await getTestDb().update(sites).set({ timezone }).where(eq(sites.id, site!.id));
  return (await createDevice({ orgId, siteId: site!.id, hostname })).id;
}

async function backupPolicy(owner: { orgId: string } | { partnerId: string }, schedule: object, assignments?: AlertPolicyInput['assignments']): Promise<void> {
  const owned = { orgId: null, partnerId: null, ...owner } as PolicyOwner;
  const configPolicyId = await alertPolicy(owned, {
    assignments: assignments ?? [owned.orgId
      ? { level: 'organization', targetId: owned.orgId }
      : { level: 'partner', targetId: owned.partnerId! }],
  });
  const [link] = await getTestDb().insert(configPolicyFeatureLinks).values({ configPolicyId, featureType: 'backup' }).returning();
  await getTestDb().insert(configPolicyBackupSettings).values({
    ...owned, featureLinkId: link!.id, schedule, retention: {}, paths: ['/data'], backupMode: 'file', targets: { paths: ['/data'] },
  });
}

beforeEach(() => {
  Object.assign(probe, { recording: false, statements: 0, resolvedOrgs: [], zoneRead: 'real', dispatched: [] });
  for (const method of ['log', 'warn', 'error'] as const) vi.spyOn(console, method).mockImplementation(() => {});
});
afterEach(() => { vi.restoreAllMocks(); });

describe('the same backups as the full path', () => {
  /** Ticks around the quarter hours at which one of the fixtures' zones shows a scheduled time, or an hour to either side of it. */
  function ticksOn(day: string): Date[] {
    const zones = ['UTC', 'America/Toronto', 'Europe/Paris', 'America/St_Johns', ...SITE_ZONES];
    const ticks: Date[] = [];
    let found = 0;
    for (let at = Date.parse(`${day}T00:00:00Z`) - 14 * 3_600_000; at < Date.parse(`${day}T20:00:00Z`); at += 900_000) {
      const shown = zones.map((timeZone) => new Date(at).toLocaleTimeString('en-GB', { timeZone, hour: '2-digit', minute: '2-digit' }));
      if (!shown.some((time) => ['01:30', '02:00', '02:30', '03:30'].includes(time))) continue;
      // On time; late; a restart that leaves only the last minute of the look-back, or none of it.
      for (const minutes of [[-1, 0, 1], [3], [5, 6], [6]][found++ % 4]!) ticks.push(new Date(at + minutes * 60_000 + 7_000));
    }
    return ticks;
  }

  async function createdBackups(ticks: Date[], zoneRead: ZoneRead): Promise<string[]> {
    const tdb = getTestDb();
    await tdb.delete(backupJobs);
    probe.zoneRead = zoneRead;
    for (const at of ticks) {
      await tick(at);
      // A backup that never ends would keep the next one from being created.
      await tdb.update(backupJobs).set({ status: 'completed', completedAt: at }).where(eq(backupJobs.status, 'pending'));
    }
    const rows = await tdb.select({ host: devices.hostname, at: backupJobs.createdAt, status: backupJobs.status })
      .from(backupJobs).innerJoin(devices, eq(devices.id, backupJobs.deviceId));
    return rows.map((row) => `${row.host} ${row.at.toISOString()} ${row.status}`).sort();
  }

  it('over both clock changes, in every kind of zone, with late ticks and restarts', async () => {
    // One partner-wide schedule over organizations in different zones.
    const toronto = await partnerIn('America/Toronto');
    await backupPolicy({ partnerId: toronto }, daily('02:30'));
    await deviceIn(await orgOf(toronto), 'Asia/Kolkata', 'half-hour');
    await deviceIn(await orgOf(toronto), 'Asia/Kathmandu', 'quarter-hour');
    await deviceIn(await orgOf(toronto), 'Australia/Lord_Howe', 'half-hour-clock-change');
    await deviceIn(await orgOf(toronto, { timezone: 'Europe/Paris' }), '', 'org-zone');
    await deviceIn(await orgOf(toronto), '', 'partner-zone');
    await deviceIn(await orgOf(toronto, { timezone: 5 }), 'Not/AZone', 'invalid-zones');
    const two = await orgOf(toronto, { timezone: 'Europe/Paris' });
    await deviceIn(two, 'America/Los_Angeles', 'two-sites-west');
    await deviceIn(two, 'Asia/Kolkata', 'two-sites-east');

    const utc = await partnerIn('UTC');
    const own = async (schedule: object, timezone: string, hostname: string) => {
      const orgId = await orgOf(utc);
      await backupPolicy({ orgId }, schedule);
      return { orgId, deviceId: await deviceIn(orgId, timezone, hostname) };
    };
    await own(daily('02:00'), '', 'default-zone');
    await own(daily('02:30', { timezone: 'America/St_Johns' }), 'Asia/Tokyo', 'schedule-zone');
    await own(daily('02:30', { timezone: 'Bad/Zone' }), 'Asia/Tokyo', 'invalid-schedule-zone');
    await own({ frequency: 'weekly', dayOfWeek: 0, time: '02:00' }, 'America/Los_Angeles', 'weekly');
    await own({ frequency: 'monthly', dayOfMonth: 14, time: '02:30' }, 'America/Los_Angeles', 'monthly');
    const closer = await own(daily('02:00'), 'Asia/Tokyo', 'closer-policy');
    await backupPolicy({ orgId: closer.orgId }, daily('03:30'), [{ level: 'device', targetId: closer.deviceId }]);

    // North America forward; Lord Howe back by 30 minutes; North America back.
    const ticks = ['2027-03-14', '2027-04-04', '2027-11-07'].flatMap(ticksOn);
    const full = await createdBackups(ticks, 'fails');
    const fullPathOrgs = probe.resolvedOrgs.splice(0).length;
    const checked = await createdBackups(ticks, 'real');
    expect(checked).toEqual(full);
    // Every device had a backup, and the check did skip most of the work.
    expect(new Set(full.map((row) => row.split(' ')[0])).size).toBe(14);
    expect(probe.resolvedOrgs.length).toBeLessThan(fullPathOrgs / 2);

    // The comparison sees a check that misses a zone; the first clock change is enough for that.
    const withoutSites = await createdBackups(ticksOn('2027-03-14'), 'ignores sites');
    expect(withoutSites.length).toBeLessThan(full.filter((row) => row.includes(' 2027-03-')).length);
    expect(withoutSites.some((row) => row.startsWith('half-hour '))).toBe(false);
  }, 180_000);
});

describe('which organizations are resolved', () => {
  it('only the ones a partner-wide schedule is due in', async () => {
    const partnerId = await partnerIn('UTC');
    await backupPolicy({ partnerId }, daily('12:00'));
    const due = await orgOf(partnerId);
    await deviceIn(due, 'UTC', 'due');
    // Its device is in Tokyo, but one could also resolve to the organization's own zone.
    await deviceIn(await orgOf(partnerId, { timezone: 'Europe/Paris' }), 'Asia/Tokyo', 'not-due');

    expect(await tick(NOON)).toEqual({ enqueued: 1 });
    expect(probe.resolvedOrgs).toEqual([due]);
  });

  it('an organization without sites is checked in its own zone', async () => {
    const partnerId = await partnerIn('UTC');
    await backupPolicy({ partnerId }, daily('12:00'));
    const due = await orgOf(partnerId);
    await orgOf(partnerId, { timezone: 'Asia/Tokyo' });

    expect(await tick(NOON)).toEqual({ enqueued: 0 });
    expect(probe.resolvedOrgs).toEqual([due]);
  });

  it('a closer policy that is not due still blocks a farther one that is', async () => {
    const partnerId = await partnerIn('UTC');
    await backupPolicy({ partnerId }, daily('12:00'));
    const orgId = await orgOf(partnerId);
    await deviceIn(orgId, 'UTC', 'blocked');
    await backupPolicy({ orgId }, daily('20:00'));

    expect(await tick(NOON)).toEqual({ enqueued: 0 });
    expect(probe.resolvedOrgs).toEqual([orgId]);
    expect(await getTestDb().select().from(backupJobs)).toEqual([]);
  });

  it('an idle tick sends the same number of statements for 2 and for 8 organizations', async () => {
    const counts: number[] = [];
    let have = 0;
    const partnerId = await partnerIn('UTC');
    for (const size of [2, 8]) {
      for (; have < size; have++) {
        const orgId = await orgOf(partnerId);
        await backupPolicy({ orgId }, daily('02:00'));
        await deviceIn(orgId, 'UTC', `idle-${have}`);
      }
      Object.assign(probe, { statements: 0, recording: true });
      await tick(NOON);
      probe.recording = false;
      counts.push(probe.statements);
    }
    expect(probe.resolvedOrgs).toEqual([]);
    expect(counts[0]).toBeGreaterThan(0);
    expect(counts[1]).toBe(counts[0]);
  });
});

it('catch-ups and lost dispatches still go out when every organization is skipped', async () => {
  const orgId = await orgOf(await partnerIn('UTC'));
  const now = new Date();
  await backupPolicy({ orgId }, daily(new Date(now.getTime() + 12 * 3_600_000).toISOString().slice(11, 16)));
  const deviceId = await deviceIn(orgId, 'UTC', 'waiting');
  await getTestDb().update(devices).set({ status: 'online' }).where(eq(devices.id, deviceId));
  const minutesAgo = (minutes: number) => new Date(now.getTime() - minutes * 60_000);
  const [config] = await getTestDb().update(backupConfigs).set({ updatedAt: minutesAgo(60) })
    .where(eq(backupConfigs.orgId, orgId)).returning();
  const job = { orgId, deviceId, configId: config!.id, status: 'pending', backupMode: 'file', modeTargets: { paths: ['/data'] } } as const;
  const jobs = await getTestDb().insert(backupJobs).values([
    { ...job, type: 'scheduled', createdAt: minutesAgo(50), catchUpUntil: new Date(now.getTime() + 3_600_000) },
    { ...job, type: 'manual', createdAt: minutesAgo(3) },
  ]).returning({ id: backupJobs.id });

  await __testOnly.processCheckSchedules();
  expect(probe.resolvedOrgs).toEqual([]);
  expect(probe.dispatched.sort()).toEqual(jobs.map(({ id }) => id).sort());
});

describe('what cannot be evaluated takes the full path', () => {
  it('a malformed schedule, for the organizations it covers and no other', async () => {
    const broken = await orgOf(await partnerIn('UTC'));
    await backupPolicy({ orgId: broken }, { frequency: 'daily', time: 230 });
    await backupPolicy({ orgId: await orgOf(await partnerIn('UTC')) }, daily('02:00'));

    await tick(NOON);
    expect(probe.resolvedOrgs).toEqual([broken]);
  });

  it('an invalid stored zone', async () => {
    const partnerId = await partnerIn('UTC');
    await backupPolicy({ partnerId }, daily('02:00'));
    const broken = await orgOf(partnerId);
    await deviceIn(broken, 'Not/AZone', 'invalid');
    await deviceIn(await orgOf(partnerId), 'UTC', 'valid');

    await tick(NOON);
    expect(probe.resolvedOrgs).toEqual([broken]);
  });

  it('a failed zone read: every organization is resolved and the due backup is created', async () => {
    const partnerId = await partnerIn('UTC');
    const due = await orgOf(partnerId);
    await backupPolicy({ orgId: due }, daily('12:00'));
    await deviceIn(due, 'UTC', 'due');
    const idle = await orgOf(partnerId);
    await backupPolicy({ orgId: idle }, daily('02:00'));
    probe.zoneRead = 'fails';

    expect(await tick(NOON)).toEqual({ enqueued: 1 });
    expect([...probe.resolvedOrgs].sort()).toEqual([due, idle].sort());
  });
});
