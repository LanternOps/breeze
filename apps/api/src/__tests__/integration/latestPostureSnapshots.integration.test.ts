/**
 * The posture pages, the hourly posture job and the user risk job use each
 * device's newest posture snapshot. They read that one row per device, never
 * the organization's whole history.
 */
import './setup';
import { describe, expect, it, vi } from 'vitest';

const recorder = vi.hoisted(() => ({ statements: [] as string[] }));

vi.mock('postgres', async (importOriginal) => {
  const actual = await importOriginal<typeof import('postgres')>();
  const original = (actual as unknown as { default: (...args: unknown[]) => unknown }).default;
  const wrapped = (url: unknown, options?: { connection?: { application_name?: string } }) =>
    original(url, options?.connection?.application_name === 'breeze-api'
      ? { ...options, debug: (_connection: number, query: string) => { recorder.statements.push(query); } }
      : options);
  Object.assign(wrapped, original);
  return { ...actual, default: wrapped };
});
vi.mock('../../services/eventBus', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../services/eventBus')>(),
  publishEvent: vi.fn(async () => 'event-id'),
}));

import { eq, inArray, sql } from 'drizzle-orm';
import { withDbAccessContext, withSystemDbAccessContext } from '../../db';
import { devices, securityPostureSnapshots, userRiskScores } from '../../db/schema';
import { publishSecurityScoreChangedEvents } from '../../jobs/securityPostureWorker';
import { publishEvent } from '../../services/eventBus';
import {
  computeAndPersistOrgSecurityPosture,
  getSecurityPostureCounts,
  listLatestPostureScoresByOrgs,
  listLatestSecurityPosture,
} from '../../services/securityPosture';
import { computeAndPersistOrgUserRisk } from '../../services/userRiskScoring';
import { createDevice, createOrganization, createPartner, createSite, createUser } from './db-utils';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

type Scores = Omit<typeof securityPostureSnapshots.$inferInsert, 'orgId' | 'deviceId' | 'capturedAt'>;

function flatScores(score: number): Scores {
  return {
    overallScore: score, riskLevel: 'critical', patchComplianceScore: score, encryptionScore: score, avHealthScore: score,
    firewallScore: score, openPortsScore: score, passwordPolicyScore: score, osCurrencyScore: score, adminExposureScore: score,
  };
}

async function twoOrgs() {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id, name: 'Own', slug: `own-${crypto.randomUUID()}` });
  const other = await createOrganization({ partnerId: partner.id, name: 'Other', slug: `other-${crypto.randomUUID()}` });
  const site = await createSite({ orgId: org.id });
  return { partner, org, other, site };
}

async function snapshot(orgId: string, deviceId: string, ageMs: number, scores: Scores): Promise<void> {
  await getTestDb().insert(securityPostureSnapshots).values({ orgId, deviceId, capturedAt: new Date(Date.now() - ageMs), ...scores });
}

/** The statements that read snapshots while `run` was running. */
async function snapshotReads(run: () => Promise<unknown>): Promise<string[]> {
  recorder.statements = [];
  await run();
  return recorder.statements.filter((query) => /^\s*select/i.test(query) && query.includes('from "security_posture_snapshots"'));
}

function expectOneCorrelatedRowPerDevice(reads: string[], { withDetails = false } = {}): void {
  expect(reads).toHaveLength(1);
  expect(reads[0]).toMatch(/from "devices" inner join lateral \(select .* limit \$\d+\) "latest_posture_snapshot" on true/);
  expect(reads[0]).toContain('"security_posture_snapshots"."org_id" = "devices"."org_id"');
  expect(reads[0]).not.toMatch(/"security_posture_snapshots"\."org_id" = \$/);
  if (!withDetails) expect(reads[0]).not.toMatch(/factor_details|recommendations/);
}

describe('posture job: the previous snapshot of each device', () => {
  runDb('compares with the newest snapshot of this organization and publishes those changes', async () => {
    const { org, other, site } = await twoOrgs();
    const add = async (hostname: string) => (await createDevice({ orgId: org.id, siteId: site.id, hostname })).id;
    const changed = await add('changed');
    const steady = await add('steady');
    const fresh = await add('fresh');
    const moved = await add('moved');
    const movedWithHistory = await add('moved-with-history');

    // Learn what these bare devices score now, then replace the stored rows.
    await withSystemDbAccessContext(() => computeAndPersistOrgSecurityPosture(org.id));
    const [row] = await getTestDb().select().from(securityPostureSnapshots).where(eq(securityPostureSnapshots.deviceId, steady));
    const { id: _id, orgId: _orgId, deviceId: _deviceId, capturedAt: _capturedAt, ...current } = row!;
    await getTestDb().delete(securityPostureSnapshots);

    // Newest row is written between the older ones, so insertion order cannot pass for time order.
    await snapshot(org.id, changed, 3 * HOUR, current);
    await snapshot(org.id, changed, 1 * HOUR, flatScores(11));
    await snapshot(org.id, changed, 2 * HOUR, current);
    await snapshot(org.id, steady, 3 * HOUR, flatScores(11));
    await snapshot(org.id, steady, 1 * HOUR, current);
    await snapshot(org.id, steady, 2 * HOUR, flatScores(11));
    await snapshot(other.id, moved, 1 * HOUR, current);
    await snapshot(other.id, movedWithHistory, 1 * HOUR, current);
    await snapshot(org.id, movedWithHistory, 5 * HOUR, flatScores(33));

    const { changedDevices } = await withSystemDbAccessContext(() => computeAndPersistOrgSecurityPosture(org.id));

    const previous = Object.fromEntries(changedDevices.map((d) => [d.deviceId, [d.previousScore, d.previousRiskLevel, d.delta]]));
    const score = current.overallScore;
    expect(previous).toEqual({
      [changed]: [11, 'critical', score - 11],
      [fresh]: [null, null, score],
      [moved]: [null, null, score],
      [movedWithHistory]: [33, 'critical', score - 33],
    });

    await publishSecurityScoreChangedEvents(changedDevices, new Date().toISOString());
    const published = vi.mocked(publishEvent).mock.calls.filter(([type]) => type === 'security.score_changed');
    expect(published.map(([, orgId, payload]) => {
      const { deviceId, previousScore } = payload as { deviceId: string; previousScore: number | null };
      return [orgId, deviceId, previousScore];
    }).sort()).toEqual([
      [org.id, changed, 11], [org.id, fresh, null], [org.id, moved, null], [org.id, movedWithHistory, 33],
    ].sort());
  });

  runDb('reads one row per device, tied to the organization of the device', async () => {
    const { org, site } = await twoOrgs();
    await createDevice({ orgId: org.id, siteId: site.id });
    expectOneCorrelatedRowPerDevice(await snapshotReads(() =>
      withSystemDbAccessContext(() => computeAndPersistOrgSecurityPosture(org.id))));
  });
});

describe('user risk job: the posture score of each device', () => {
  runDb('uses the newest snapshot of this organization from the last 30 days', async () => {
    const { partner, org, other, site } = await twoOrgs();
    const userWithDevice = async (name: string) => {
      const email = `${name}-${crypto.randomUUID().slice(0, 8)}@example.test`;
      const user = await createUser({ partnerId: partner.id, orgId: org.id, email, name, withMembership: true });
      const device = await createDevice({ orgId: org.id, siteId: site.id, hostname: name });
      await getTestDb().update(devices).set({ lastUser: email, status: 'online' }).where(eq(devices.id, device.id));
      return { userId: user.id, deviceId: device.id };
    };
    const recent = await userWithDevice('recent');
    const old = await userWithDevice('old');
    const moved = await userWithDevice('moved');
    await snapshot(org.id, recent.deviceId, 3 * DAY, flatScores(90));
    await snapshot(org.id, recent.deviceId, 1 * DAY, flatScores(40));
    await snapshot(org.id, recent.deviceId, 2 * DAY, flatScores(90));
    await snapshot(org.id, old.deviceId, 31 * DAY, flatScores(10));
    await snapshot(other.id, moved.deviceId, 1 * DAY, flatScores(5));

    const reads = await snapshotReads(() => withSystemDbAccessContext(() => computeAndPersistOrgUserRisk(org.id)));

    const rows = await getTestDb().select().from(userRiskScores).where(eq(userRiskScores.orgId, org.id));
    const risk = Object.fromEntries(rows.map((r) => [r.userId, (r.factors as { deviceSecurityRisk: number }).deviceSecurityRisk]));
    // No posture score counts as 80, so a risk of 20.
    expect(risk).toEqual({ [recent.userId]: 60, [old.userId]: 20, [moved.userId]: 20 });
    expectOneCorrelatedRowPerDevice(reads);
  });
});

describe('posture pages: the newest snapshot of each device', () => {
  /** Two devices whose older rows would match filters that their newest rows do not. */
  async function fleet() {
    const { partner, org, other, site } = await twoOrgs();
    const secondSite = await createSite({ orgId: org.id });
    const good = (await createDevice({ orgId: org.id, siteId: site.id, hostname: 'good-pc' })).id;
    const bad = (await createDevice({ orgId: org.id, siteId: secondSite.id, hostname: 'bad-pc' })).id;
    // Newest row is written between the older ones, so insertion order cannot pass for time order.
    await snapshot(org.id, good, 3 * HOUR, flatScores(20));
    await snapshot(org.id, good, 1 * HOUR, { ...flatScores(90), riskLevel: 'low' });
    await snapshot(org.id, good, 2 * HOUR, flatScores(20));
    await snapshot(org.id, bad, 3 * HOUR, { ...flatScores(95), riskLevel: 'low' });
    await snapshot(org.id, bad, 1 * HOUR, flatScores(10));
    await snapshot(org.id, bad, 2 * HOUR, { ...flatScores(95), riskLevel: 'low' });
    const asPartner = <T>(run: () => Promise<T>) => withDbAccessContext({
      scope: 'partner', orgId: null, accessibleOrgIds: [org.id, other.id], accessiblePartnerIds: [partner.id], userId: null,
    }, run);
    return { org, other, site, secondSite, good, bad, asPartner };
  }

  runDb('lists, counts and scores by the newest row only', async () => {
    const { org, good, bad, asPartner } = await fleet();

    const list = await asPartner(() => listLatestSecurityPosture({ orgIds: [org.id] }));
    expect(list.map((r) => [r.deviceId, r.overallScore, r.riskLevel])).toEqual([[bad, 10, 'critical'], [good, 90, 'low']]);
    expect(await asPartner(() => getSecurityPostureCounts({ orgIds: [org.id] }))).toEqual({
      total: 2, averageScore: 50, lowRiskDevices: 1, mediumRiskDevices: 0, highRiskDevices: 0, criticalRiskDevices: 1,
    });
    const scores = await asPartner(() => listLatestPostureScoresByOrgs([org.id], [good, bad]));
    expect(Object.fromEntries(scores.map((r) => [r.deviceId, r.overallScore]))).toEqual({ [good]: 90, [bad]: 10 });
  });

  runDb('filters devices by their newest row, never by an older row that matches', async () => {
    const { org, other, site, secondSite, good, bad, asPartner } = await fleet();
    const cases: Array<[Parameters<typeof listLatestSecurityPosture>[0], string[]]> = [
      [{ minScore: 50 }, [good]],
      [{ maxScore: 50 }, [bad]],
      [{ riskLevel: 'low' }, [good]],
      [{ riskLevel: 'critical' }, [bad]],
      [{ search: 'GOOD' }, [good]],
      [{ siteIds: [secondSite.id] }, [bad]],
      [{ siteIds: [site.id], maxScore: 50 }, []],
      [{ deviceIds: [good] }, [good]],
      [{ orgId: org.id, orgIds: undefined }, [bad, good]],
      [{ orgIds: [other.id] }, []],
      // No organization list means no organization filter; RLS is the limit.
      [{ orgIds: [] }, [bad, good]],
      [{ orgIds: undefined }, [bad, good]],
      [{ limit: 1 }, [bad]],
    ];
    for (const [filter, expected] of cases) {
      const scoped = { orgIds: [org.id], ...filter };
      const label = JSON.stringify(filter);
      const list = await asPartner(() => listLatestSecurityPosture(scoped));
      expect(list.map((r) => r.deviceId), label).toEqual(expected);
      if (filter.limit) continue;
      expect((await asPartner(() => getSecurityPostureCounts(scoped))).total, label).toBe(expected.length);
    }
    expect(await asPartner(() => listLatestPostureScoresByOrgs([other.id], [good, bad]))).toEqual([]);
    expect(await asPartner(() => listLatestPostureScoresByOrgs([org.id], [good]))).toEqual([{ orgId: org.id, deviceId: good, overallScore: 90 }]);
  });

  runDb('a moved device shows only under its new organization, without a row left in the old one', async () => {
    const { org, other, good, bad, asPartner } = await fleet();
    const otherSite = await createSite({ orgId: other.id });
    // The device-org trigger restamps the stored history.
    await getTestDb().update(devices).set({ orgId: other.id, siteId: otherSite.id }).where(eq(devices.id, good));
    await snapshot(org.id, good, 0, flatScores(1));

    const both = [org.id, other.id];
    const read = (orgIds: string[]) => asPartner(async () => ({
      list: (await listLatestSecurityPosture({ orgIds })).map((r) => [r.orgId, r.deviceId, r.overallScore]),
      total: (await getSecurityPostureCounts({ orgIds })).total,
      scores: (await listLatestPostureScoresByOrgs(orgIds, [good, bad])).map((r) => [r.orgId, r.deviceId, r.overallScore]).sort(),
    }));
    const moved = [other.id, good, 90];
    const stayed = [org.id, bad, 10];
    expect(await read([org.id])).toEqual({ list: [stayed], total: 1, scores: [stayed] });
    expect(await read([other.id])).toEqual({ list: [moved], total: 1, scores: [moved] });
    expect(await read(both)).toEqual({ list: [stayed, moved], total: 2, scores: [stayed, moved].sort() });
  });

  runDb('keeps devices with equal scores in the same order after a heartbeat', async () => {
    const { org, site } = await twoOrgs();
    const capturedAt = new Date();
    const ids: string[] = [];
    for (let i = 0; i < 8; i++) ids.push((await createDevice({ orgId: org.id, siteId: site.id })).id);
    await getTestDb().insert(securityPostureSnapshots).values(ids.map((deviceId) => ({ orgId: org.id, deviceId, capturedAt, ...flatScores(50) })));
    const order = async (limit: number) =>
      (await withSystemDbAccessContext(() => listLatestSecurityPosture({ orgIds: [org.id], limit }))).map((r) => r.deviceId);

    // With statistics Postgres scans this small table in heap order, which a heartbeat changes.
    await getTestDb().execute(sql`analyze devices`);
    const byId = [...ids].sort();
    expect(await order(500)).toEqual(byId);
    await getTestDb().update(devices).set({ lastSeenAt: new Date() }).where(inArray(devices.id, [byId[0]!, byId[3]!]));
    expect(await order(500)).toEqual(byId);
    expect(await order(4)).toEqual(byId.slice(0, 4));
  });

  runDb.each([
    ['list', { withDetails: true }, (orgId: string, deviceId: string) => listLatestSecurityPosture({ orgIds: [orgId], deviceIds: [deviceId], minScore: 1 })],
    ['counts', {}, (orgId: string, deviceId: string) => getSecurityPostureCounts({ orgIds: [orgId], deviceIds: [deviceId], minScore: 1 })],
    ['scores', {}, (orgId: string, deviceId: string) => listLatestPostureScoresByOrgs([orgId], [deviceId])],
  ])('%s: reads one row per device and filters devices outside that read', async (_name, options, run) => {
    const { org, good } = await fleet();
    const reads = await snapshotReads(() => withSystemDbAccessContext<unknown>(() => run(org.id, good)));
    expectOneCorrelatedRowPerDevice(reads, options);
    expect(reads[0]).toMatch(/ on true where \(?"devices"\."org_id" in \(\$\d+\) and "devices"\."id" in \(\$\d+\)/);
  });
});
