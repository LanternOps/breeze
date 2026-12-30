/**
 * The hourly posture job and the user risk job compare against each device's
 * newest posture snapshot. They read that one row per device, never the
 * organization's whole history.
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

import { eq } from 'drizzle-orm';
import { withSystemDbAccessContext } from '../../db';
import { devices, securityPostureSnapshots, userRiskScores } from '../../db/schema';
import { publishSecurityScoreChangedEvents } from '../../jobs/securityPostureWorker';
import { publishEvent } from '../../services/eventBus';
import { computeAndPersistOrgSecurityPosture } from '../../services/securityPosture';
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

function expectOneCorrelatedRowPerDevice(reads: string[]): void {
  expect(reads).toHaveLength(1);
  expect(reads[0]).toMatch(/from "devices" inner join lateral \(select .* limit \$\d+\) "latest_posture_snapshot" on true/);
  expect(reads[0]).toContain('"security_posture_snapshots"."org_id" = "devices"."org_id"');
  expect(reads[0]).not.toMatch(/"security_posture_snapshots"\."org_id" = \$/);
  expect(reads[0]).not.toMatch(/factor_details|recommendations/);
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
