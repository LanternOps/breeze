/**
 * #14135 (W4a Tasks 2 and 3): the instance-advisory aggregator against real PostgreSQL.
 *
 * Outcome rows are inserted as ingestion leaves them (patch_install_outcomes has no FK to devices or
 * commands), across several partners. Proves:
 *   - removes_app: 2 partners produce no candidate and 3 do; ten devices under one partner count as
 *     one partner; an unbound row, a non-install row and an ineligible partner are not counted;
 *   - each eligibility condition (status, deleted, restricted, age, and payment facts only when
 *     billing is configured) excludes a partner;
 *   - a package outside winget_package_index gets nothing;
 *   - fails_to_install at 4 / 5 partners, 49 / 50 devices, 29 % / 30 %; removes_app wins;
 *   - new candidates are `candidate` (shadow) unless auto-activation is on;
 *   - renewal pushes expiry only with fresh evidence; expiry flips state;
 *   - a withdrawn advisory is not revived by evidence older than its withdrawal, and comes back
 *     only as a candidate (never auto-activated) on newer evidence;
 *   - erasing an org (cascade delete) drops the key below the threshold;
 *   - a failed run leaves existing rows untouched.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { eq, inArray, sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { db, withSystemDbAccessContext } from '../../db';
import { partners, patchAdvisories, patchInstallOutcomes, wingetPackageIndex } from '../../db/schema';
import { runAdvisoryAggregation } from '../../services/patchAdvisories/aggregate';
import { eligiblePartnerPredicate } from '../../services/patchAdvisories/eligibility';
import { DEFAULT_ADVISORY_THRESHOLDS } from '../../services/patchAdvisories/thresholds';
import { cascadeDeleteOrg } from '../../services/tenantCascade';
import { createOrganization, createPartner, createUser } from './db-utils';
import { getTestDb } from './setup';

const DAY = 24 * 60 * 60 * 1000;
const PKG = 'Zoom.Zoom';
const VERSION = '6.4.1';

type Row = typeof patchInstallOutcomes.$inferInsert;

// setup.ts does not truncate winget_package_index (global reference data): clear this file's ids.
const INDEXED = ['Zoom.Zoom', 'Private.Tool', 'Other.Pkg'];
beforeEach(async () => {
  await getTestDb().delete(wingetPackageIndex).where(inArray(wingetPackageIndex.packageId, INDEXED));
});

afterEach(() => {
  delete process.env.PATCH_ADVISORY_AUTO_ACTIVATE;
  delete process.env.PATCH_ADVISORY_THRESHOLDS;
  delete process.env.BREEZE_BILLING_URL;
  vi.restoreAllMocks();
});

async function indexPackage(packageId = PKG) {
  await getTestDb().insert(wingetPackageIndex).values({
    packageId,
    vendorSegment: packageId.split('.')[0]!,
    nameSegment: packageId.split('.').slice(1).join('.') || packageId,
    syncedCommitSha: 'test',
  }).onConflictDoNothing();
}

/** An eligible partner (60 days old) with one org. */
async function eligiblePartner(fields: Partial<typeof partners.$inferInsert> = {}) {
  const partner = await createPartner();
  await getTestDb().update(partners)
    .set({ createdAt: new Date(Date.now() - 60 * DAY), ...fields })
    .where(eq(partners.id, partner.id));
  const org = await createOrganization({ partnerId: partner.id });
  return { partnerId: partner.id, orgId: org.id };
}

async function outcome(orgId: string, fields: Partial<Row> = {}) {
  const commandId = randomUUID();
  await getTestDb().insert(patchInstallOutcomes).values({
    orgId,
    deviceId: randomUUID(),
    kind: 'install',
    commandId,
    reportedByCommandId: commandId,
    source: 'winget',
    packageId: PKG,
    fromVersion: '6.3.9',
    expectedVersion: VERSION,
    actedVersion: VERSION,
    toVersion: VERSION,
    outcome: 'updated',
    bound: true,
    ...fields,
  });
}

const missing = (orgId: string, fields: Partial<Row> = {}) =>
  outcome(orgId, { outcome: 'missing', toVersion: null, ...fields });
const failed = (orgId: string, fields: Partial<Row> = {}) =>
  outcome(orgId, { outcome: 'unchanged', toVersion: '6.3.9', failureClass: 'installer_failed', ...fields });

/** `failedCount` failing and `okCount` updated devices in the org. */
async function attempts(orgId: string, failedCount: number, okCount: number) {
  for (let i = 0; i < failedCount; i++) await failed(orgId);
  for (let i = 0; i < okCount; i++) await outcome(orgId);
}

async function advisories() {
  return withSystemDbAccessContext(() => db.select().from(patchAdvisories).orderBy(patchAdvisories.version));
}

describe('runAdvisoryAggregation: removes_app (#14135)', () => {
  it('2 partners produce no candidate and 3 do; the candidate is shadow-only', async () => {
    await indexPackage();
    const a = await eligiblePartner();
    const b = await eligiblePartner();
    const c = await eligiblePartner();
    await missing(a.orgId);
    await missing(b.orgId);

    expect(await runAdvisoryAggregation()).toMatchObject({ created: 0 });
    expect(await advisories()).toHaveLength(0);

    await missing(c.orgId);
    const now = new Date();
    expect(await runAdvisoryAggregation(now)).toEqual({ created: 1, renewed: 0, activated: 0, expired: 0 });
    const [row] = await advisories();
    expect(row).toMatchObject({
      origin: 'instance', source: 'winget', packageId: PKG, version: VERSION, severity: 'removes_app',
      state: 'candidate', activatedAt: null, failureClass: null, publishState: 'none',
    });
    expect(row!.expiresAt.getTime()).toBe(now.getTime() + 30 * DAY);
  });

  it('ten devices under one partner count as one partner', async () => {
    await indexPackage();
    const a = await eligiblePartner();
    const b = await eligiblePartner();
    for (let i = 0; i < 10; i++) await missing(a.orgId);
    // A second org under the same partner is still the same partner.
    const a2 = await createOrganization({ partnerId: a.partnerId });
    await missing(a2.id);
    await missing(b.orgId);
    expect(await runAdvisoryAggregation()).toMatchObject({ created: 0 });
  });

  it('an unbound row, a non-install row, a row outside the window and a row with no acted version are not counted', async () => {
    await indexPackage();
    const [a, b, c] = [await eligiblePartner(), await eligiblePartner(), await eligiblePartner()];
    await missing(a.orgId);
    await missing(b.orgId);
    await missing(c.orgId, { bound: false });
    await missing(c.orgId, { kind: 'verify' });
    await missing(c.orgId, { createdAt: new Date(Date.now() - 15 * DAY) });
    await missing(c.orgId, { actedVersion: null });
    expect(await runAdvisoryAggregation()).toMatchObject({ created: 0 });
    // CONTROL: one bound install row from the third partner crosses it.
    await missing(c.orgId);
    expect(await runAdvisoryAggregation()).toMatchObject({ created: 1 });
  });

  it('matches package and version case-insensitively and stores the public index casing', async () => {
    await indexPackage('Zoom.Zoom');
    const [a, b, c] = [await eligiblePartner(), await eligiblePartner(), await eligiblePartner()];
    await missing(a.orgId, { packageId: 'zoom.zoom' });
    await missing(b.orgId, { packageId: 'ZOOM.ZOOM', actedVersion: '6.4.1' });
    await missing(c.orgId, { packageId: 'Zoom.Zoom' });
    expect(await runAdvisoryAggregation()).toMatchObject({ created: 1 });
    expect((await advisories())[0]).toMatchObject({ packageId: 'Zoom.Zoom' });
  });

  it('a package outside winget_package_index gets nothing', async () => {
    // Not indexed.
    const [a, b, c] = [await eligiblePartner(), await eligiblePartner(), await eligiblePartner()];
    for (const p of [a, b, c]) await missing(p.orgId, { packageId: 'Private.Tool' });
    expect(await runAdvisoryAggregation()).toMatchObject({ created: 0 });
    // CONTROL: once it is in the public index, the same evidence is enough.
    await indexPackage('Private.Tool');
    expect(await runAdvisoryAggregation()).toMatchObject({ created: 1 });
  });
});

describe('partner eligibility (#14135, spec §9)', () => {
  const cases: Array<[string, Partial<typeof partners.$inferInsert>]> = [
    ['suspended', { status: 'suspended' }],
    ['pending', { status: 'pending' }],
    ['deleted', { deletedAt: new Date() }],
    ['restricted', { trustState: 'restricted' }],
    ['younger than 30 days', { createdAt: new Date(Date.now() - 29 * DAY) }],
  ];
  it.each(cases)('a %s partner is not counted', async (_label, fields) => {
    await indexPackage();
    const [a, b] = [await eligiblePartner(), await eligiblePartner()];
    const c = await eligiblePartner(fields);
    for (const p of [a, b, c]) await missing(p.orgId);
    expect(await runAdvisoryAggregation()).toMatchObject({ created: 0 });
  });

  it('a probation partner is counted (only restricted is excluded)', async () => {
    await indexPackage();
    const [a, b] = [await eligiblePartner(), await eligiblePartner()];
    const c = await eligiblePartner({ trustState: 'probation' });
    for (const p of [a, b, c]) await missing(p.orgId);
    expect(await runAdvisoryAggregation()).toMatchObject({ created: 1 });
  });

  it('payment facts apply only when billing is configured', async () => {
    const paid = await eligiblePartner({ paymentMethodAttachedAt: new Date(), billingSubscriptionStatus: 'active' });
    const noCard = await eligiblePartner({ paymentMethodAttachedAt: null });
    const vetoed = await eligiblePartner({ paymentMethodAttachedAt: new Date(), billingSubscriptionStatus: 'canceled' });
    const noStatus = await eligiblePartner({ paymentMethodAttachedAt: new Date(), billingSubscriptionStatus: null });
    const eligibleIds = async (billingConfigured: boolean) => {
      const rows = await withSystemDbAccessContext(() => db.execute<{ id: string }>(sql`
        SELECT p.id FROM partners p
        WHERE ${eligiblePartnerPredicate(new Date(), { minPartnerAgeDays: 30, billingConfigured })}`));
      return new Set([...rows].map((r) => r.id));
    };
    const off = await eligibleIds(false);
    for (const p of [paid, noCard, vetoed, noStatus]) expect(off.has(p.partnerId)).toBe(true);
    const on = await eligibleIds(true);
    expect(on.has(paid.partnerId)).toBe(true);
    expect(on.has(noStatus.partnerId)).toBe(true);
    expect(on.has(noCard.partnerId)).toBe(false);
    expect(on.has(vetoed.partnerId)).toBe(false);
  });

  it('the aggregator reads billing from BREEZE_BILLING_URL', async () => {
    await indexPackage();
    const [a, b] = [
      await eligiblePartner({ paymentMethodAttachedAt: new Date() }),
      await eligiblePartner({ paymentMethodAttachedAt: new Date() }),
    ];
    const c = await eligiblePartner({ paymentMethodAttachedAt: null });
    for (const p of [a, b, c]) await missing(p.orgId);
    process.env.BREEZE_BILLING_URL = 'https://billing.invalid';
    expect(await runAdvisoryAggregation()).toMatchObject({ created: 0 });
    delete process.env.BREEZE_BILLING_URL;
    expect(await runAdvisoryAggregation()).toMatchObject({ created: 1 });
  });
});

describe('runAdvisoryAggregation: fails_to_install (#14135)', () => {
  async function partnersWith(n: number, failedEach: number, okEach: number) {
    const out = [];
    for (let i = 0; i < n; i++) {
      const p = await eligiblePartner();
      await attempts(p.orgId, failedEach, okEach);
      out.push(p);
    }
    return out;
  }

  it('4 failing partners produce nothing and 5 do', async () => {
    await indexPackage();
    // 4 partners × 13 failing of 20 = 52 devices at 65 %.
    await partnersWith(4, 13, 7);
    expect(await runAdvisoryAggregation()).toMatchObject({ created: 0 });
    await partnersWith(1, 13, 7);
    expect(await runAdvisoryAggregation()).toMatchObject({ created: 1 });
    expect((await advisories())[0]).toMatchObject({ severity: 'fails_to_install', failureClass: 'installer_failed' });
  });

  it('49 failing devices produce nothing and 50 do', async () => {
    await indexPackage();
    // 5 partners: four with 10 failing of 20, one with 9 of 20 → 49 devices.
    const ps = await partnersWith(4, 10, 10);
    const last = await eligiblePartner();
    await attempts(last.orgId, 9, 11);
    expect(await runAdvisoryAggregation()).toMatchObject({ created: 0 });
    await failed(last.orgId);
    expect(await runAdvisoryAggregation()).toMatchObject({ created: 1 });
    expect(ps).toHaveLength(4);
  });

  it('29 % in every partner produces nothing and 30 % in three does', async () => {
    await indexPackage();
    // 5 partners, each 29 failing of 100 → 145 devices, 29 %.
    const ps = await partnersWith(5, 29, 71);
    expect(await runAdvisoryAggregation()).toMatchObject({ created: 0 });
    // Raise three partners to 30 of 100 by turning one updated device into a failing one each:
    // a new failing device and one fewer updated device keeps 100 attempting devices.
    for (const p of ps.slice(0, 3)) {
      await withSystemDbAccessContext(() => db.execute(sql`
        UPDATE patch_install_outcomes SET outcome = 'unchanged', failure_class = 'hash_mismatch'
        WHERE id = (SELECT id FROM patch_install_outcomes WHERE org_id = ${p.orgId}::uuid AND outcome = 'updated' LIMIT 1)`));
    }
    expect(await runAdvisoryAggregation()).toMatchObject({ created: 1 });
  });

  it('a device is counted once, however many rows it reports', async () => {
    await indexPackage();
    // 5 partners × 5 devices, each device failing twice and then succeeding: 75 rows, 25 devices.
    for (let i = 0; i < 5; i++) {
      const p = await eligiblePartner();
      for (let d = 0; d < 5; d++) {
        const deviceId = randomUUID();
        await failed(p.orgId, { deviceId });
        await failed(p.orgId, { deviceId });
        await outcome(p.orgId, { deviceId });
      }
    }
    expect(await runAdvisoryAggregation()).toMatchObject({ created: 0 });
    // CONTROL: with the device floor at the 25 distinct devices (each partner 5 of 5 = 100 %), it crosses.
    const t = { ...DEFAULT_ADVISORY_THRESHOLDS, failsMinDevices: 25 };
    expect(await runAdvisoryAggregation(new Date(), { thresholds: t })).toMatchObject({ created: 1 });
  });

  it('a failure that does not blame the version is not counted', async () => {
    await indexPackage();
    for (let i = 0; i < 5; i++) {
      const p = await eligiblePartner();
      for (let j = 0; j < 12; j++) await failed(p.orgId, { failureClass: 'network' });
    }
    expect(await runAdvisoryAggregation()).toMatchObject({ created: 0 });
  });

  it('removes_app wins when both hold', async () => {
    await indexPackage();
    const ps = await partnersWith(5, 13, 7);
    for (const p of ps.slice(0, 3)) await missing(p.orgId);
    expect(await runAdvisoryAggregation()).toMatchObject({ created: 1 });
    expect((await advisories())[0]).toMatchObject({ severity: 'removes_app', failureClass: null });
  });
});

describe('runAdvisoryAggregation: lifecycle (#14135)', () => {
  async function threePartnerDamage(fields: Partial<Row> = {}) {
    const ps = [await eligiblePartner(), await eligiblePartner(), await eligiblePartner()];
    for (const p of ps) await missing(p.orgId, fields);
    return ps;
  }

  it('auto-activation only with the flag', async () => {
    await indexPackage();
    await threePartnerDamage();
    expect(await runAdvisoryAggregation()).toMatchObject({ created: 1, activated: 0 });
    expect((await advisories())[0]).toMatchObject({ state: 'candidate' });

    process.env.PATCH_ADVISORY_AUTO_ACTIVATE = 'true';
    const now = new Date();
    expect(await runAdvisoryAggregation(now)).toMatchObject({ created: 0, activated: 1 });
    const [row] = await advisories();
    expect(row).toMatchObject({ state: 'active', reviewedBy: null });
    expect(row!.activatedAt?.getTime()).toBe(now.getTime());
  });

  it('a new key is created active when auto-activation is on', async () => {
    await indexPackage();
    await threePartnerDamage();
    process.env.PATCH_ADVISORY_AUTO_ACTIVATE = '1';
    expect(await runAdvisoryAggregation()).toMatchObject({ created: 1, activated: 1 });
    expect((await advisories())[0]).toMatchObject({ state: 'active' });
  });

  it('renewal pushes expiry only on fresh evidence', async () => {
    await indexPackage();
    const ps = await threePartnerDamage({ createdAt: new Date(Date.now() - 2 * DAY) });
    const t0 = new Date();
    await runAdvisoryAggregation(t0);
    const first = (await advisories())[0]!.expiresAt.getTime();
    expect(first).toBe(t0.getTime() + 30 * DAY);

    // Same evidence, later run: nothing to renew.
    expect(await runAdvisoryAggregation(new Date(t0.getTime() + 60_000))).toMatchObject({ renewed: 0 });
    expect((await advisories())[0]!.expiresAt.getTime()).toBe(first);

    // Fresh damage a day from now: expiry moves to 30 days after it.
    const fresh = new Date(t0.getTime() + DAY);
    await missing(ps[0]!.orgId, { createdAt: fresh });
    expect(await runAdvisoryAggregation(new Date(fresh.getTime() + 60_000))).toMatchObject({ renewed: 1, created: 0 });
    expect((await advisories())[0]!.expiresAt.getTime()).toBe(fresh.getTime() + 30 * DAY);
  });

  it('expiry flips state; an expired key comes back only on new evidence', async () => {
    await indexPackage();
    const ps = await threePartnerDamage();
    const t0 = new Date();
    await runAdvisoryAggregation(t0);
    const later = new Date(t0.getTime() + 31 * DAY);
    expect(await runAdvisoryAggregation(later)).toMatchObject({ expired: 1, created: 0 });
    expect((await advisories())[0]).toMatchObject({ state: 'expired' });
    // Run again: still expired, nothing re-created from evidence that has left the window.
    expect(await runAdvisoryAggregation(new Date(later.getTime() + 60_000))).toEqual({ created: 0, renewed: 0, activated: 0, expired: 0 });

    for (const p of ps) await missing(p.orgId, { createdAt: new Date(later.getTime() + 120_000) });
    expect(await runAdvisoryAggregation(new Date(later.getTime() + 180_000))).toMatchObject({ created: 1 });
    expect((await advisories())[0]).toMatchObject({ state: 'candidate' });
  });

  it('a publication approval ends with its evidence cycle: an expired or withdrawn row comes back unapproved (#14138)', async () => {
    await indexPackage();
    const ps = await threePartnerDamage();
    const t0 = new Date();
    await runAdvisoryAggregation(t0);
    await withSystemDbAccessContext(() => db.update(patchAdvisories).set({ state: 'active', activatedAt: t0, publishState: 'approved' }));

    // Renewal and a severity change inside an active cycle keep the approval.
    for (const p of ps) await missing(p.orgId, { createdAt: new Date(t0.getTime() + 60_000) });
    await runAdvisoryAggregation(new Date(t0.getTime() + 120_000));
    expect((await advisories())[0]).toMatchObject({ state: 'active', publishState: 'approved' });

    const later = new Date(t0.getTime() + 31 * DAY);
    await runAdvisoryAggregation(later);
    expect((await advisories())[0]).toMatchObject({ state: 'expired', publishState: 'approved' });
    for (const p of ps) await missing(p.orgId, { createdAt: new Date(later.getTime() + 120_000) });
    await runAdvisoryAggregation(new Date(later.getTime() + 180_000));
    expect((await advisories())[0]).toMatchObject({ state: 'candidate', publishState: 'none' });

    // Withdrawn and approved, then new damage: back as a candidate, unapproved.
    const withdrawnAt = new Date(later.getTime() + 200_000);
    await withSystemDbAccessContext(() => db.update(patchAdvisories)
      .set({ state: 'withdrawn', withdrawnAt, withdrawalReason: 'false positive', publishState: 'approved' }));
    for (const p of ps) await missing(p.orgId, { createdAt: new Date(withdrawnAt.getTime() + 1000) });
    await runAdvisoryAggregation(new Date(withdrawnAt.getTime() + 60_000));
    expect((await advisories())[0]).toMatchObject({ state: 'candidate', publishState: 'none' });
  });

  it('a withdrawn advisory is not revived by evidence older than its withdrawal', async () => {
    await indexPackage();
    const ps = await threePartnerDamage();
    await runAdvisoryAggregation();
    const withdrawnAt = new Date(Date.now() + 1000);
    await withSystemDbAccessContext(() => db.update(patchAdvisories)
      .set({ state: 'withdrawn', withdrawnAt, withdrawalReason: 'false positive' }));

    process.env.PATCH_ADVISORY_AUTO_ACTIVATE = 'true';
    const after = new Date(withdrawnAt.getTime() + 60_000);
    expect(await runAdvisoryAggregation(after)).toEqual({ created: 0, renewed: 0, activated: 0, expired: 0 });
    expect((await advisories())[0]).toMatchObject({ state: 'withdrawn' });

    // Two partners' damage after the withdrawal is still under the threshold.
    for (const p of ps.slice(0, 2)) await missing(p.orgId, { createdAt: new Date(withdrawnAt.getTime() + 1000) });
    expect(await runAdvisoryAggregation(after)).toMatchObject({ created: 0 });
    expect((await advisories())[0]).toMatchObject({ state: 'withdrawn' });

    // A third: it comes back, as a candidate, even with auto-activation on, and stays one.
    await missing(ps[2]!.orgId, { createdAt: new Date(withdrawnAt.getTime() + 1000) });
    expect(await runAdvisoryAggregation(after)).toMatchObject({ created: 1, activated: 0 });
    expect((await advisories())[0]).toMatchObject({ state: 'candidate', withdrawalReason: 'false positive' });
    expect(await runAdvisoryAggregation(new Date(after.getTime() + 60_000))).toMatchObject({ activated: 0 });
    expect((await advisories())[0]).toMatchObject({ state: 'candidate' });
  });

  it('erasing an org (cascade delete) drops the key below the threshold', async () => {
    await indexPackage();
    const ps = await threePartnerDamage();
    const user = await createUser({ partnerId: ps[0]!.partnerId, orgId: ps[0]!.orgId });
    await cascadeDeleteOrg(ps[0]!.orgId, user.id);
    const left = await getTestDb().select({ id: patchInstallOutcomes.id }).from(patchInstallOutcomes)
      .where(eq(patchInstallOutcomes.orgId, ps[0]!.orgId));
    expect(left).toHaveLength(0);
    expect(await runAdvisoryAggregation()).toMatchObject({ created: 0 });
    expect(await advisories()).toHaveLength(0);
  });

  it('a failed run leaves existing rows untouched', async () => {
    await indexPackage();
    await threePartnerDamage();
    const t0 = new Date();
    await runAdvisoryAggregation(t0);
    const before = await advisories();

    // Expiry is due and new evidence would renew; force the run to fail after its writes started.
    await indexPackage('Other.Pkg');
    for (let i = 0; i < 3; i++) await missing((await eligiblePartner()).orgId, { packageId: 'Other.Pkg' });
    const boom = new Error('boom after writes');
    await expect(runAdvisoryAggregation(new Date(t0.getTime() + 31 * DAY), {
      afterWrites: async (written) => {
        // Non-vacuous: the run did write (the expiry) before it failed.
        expect(written.expired).toBe(1);
        throw boom;
      },
    })).rejects.toBe(boom);
    expect(await advisories()).toEqual(before);
  });

  it('a live removes_app is never downgraded; a fails_to_install is raised to removes_app', async () => {
    await indexPackage();
    const T = DEFAULT_ADVISORY_THRESHOLDS;
    const ps = [];
    for (let i = 0; i < 5; i++) {
      const p = await eligiblePartner();
      await attempts(p.orgId, 13, 7);
      ps.push(p);
    }
    await runAdvisoryAggregation();
    expect((await advisories())[0]).toMatchObject({ severity: 'fails_to_install', failureClass: 'installer_failed' });

    for (const p of ps.slice(0, 3)) await missing(p.orgId);
    expect(await runAdvisoryAggregation()).toMatchObject({ created: 0 });
    expect((await advisories())[0]).toMatchObject({ severity: 'removes_app', failureClass: null });

    // Raise the removes_app floor so only fails_to_install still qualifies: it stays removes_app.
    expect(await runAdvisoryAggregation(new Date(), { thresholds: { ...T, removesAppMinPartners: 4 } })).toMatchObject({ created: 0 });
    expect((await advisories())[0]).toMatchObject({ severity: 'removes_app' });
  });

  it('a row withdrawn once and later expired comes back as a candidate even with auto-activation on', async () => {
    await indexPackage();
    const ps = await threePartnerDamage();
    await runAdvisoryAggregation();
    await withSystemDbAccessContext(() => db.update(patchAdvisories)
      .set({ state: 'expired', withdrawnAt: new Date(Date.now() - DAY), withdrawalReason: 'false positive' }));
    process.env.PATCH_ADVISORY_AUTO_ACTIVATE = 'true';
    for (const p of ps) await missing(p.orgId);
    expect(await runAdvisoryAggregation()).toMatchObject({ created: 1, activated: 0 });
    expect((await advisories())[0]).toMatchObject({ state: 'candidate' });
  });

  it('an expired row that was never withdrawn comes back active with auto-activation on', async () => {
    await indexPackage();
    const ps = await threePartnerDamage();
    await runAdvisoryAggregation();
    await withSystemDbAccessContext(() => db.update(patchAdvisories).set({ state: 'expired' }));
    process.env.PATCH_ADVISORY_AUTO_ACTIVATE = 'true';
    for (const p of ps) await missing(p.orgId);
    expect(await runAdvisoryAggregation()).toMatchObject({ created: 1, activated: 1 });
    expect((await advisories())[0]).toMatchObject({ state: 'active' });
  });

  it('an invalid threshold override turns automatic activation off for the run', async () => {
    await indexPackage();
    await threePartnerDamage();
    process.env.PATCH_ADVISORY_AUTO_ACTIVATE = 'true';
    process.env.PATCH_ADVISORY_THRESHOLDS = '{not json';
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await runAdvisoryAggregation()).toMatchObject({ created: 1, activated: 0 });
    expect((await advisories())[0]).toMatchObject({ state: 'candidate' });
  });

  it('thresholds come from PATCH_ADVISORY_THRESHOLDS', async () => {
    await indexPackage();
    await threePartnerDamage();
    process.env.PATCH_ADVISORY_THRESHOLDS = JSON.stringify({ removesAppMinPartners: 4 });
    expect(await runAdvisoryAggregation()).toMatchObject({ created: 0 });
    expect(DEFAULT_ADVISORY_THRESHOLDS.removesAppMinPartners).toBe(3);
  });
});
