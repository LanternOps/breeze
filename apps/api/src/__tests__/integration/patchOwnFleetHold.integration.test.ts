/**
 * Automatic hold from a partner's own outcomes (#14133, plan W3a Task 2, spec §8.3) against real
 * PostgreSQL, as `breeze_app` in system scope (the evaluation runs after the result commits). Outcome
 * rows are inserted as the stored result left them; the evaluation reads them back.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../services/eventBus', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../services/eventBus')>();
  return { ...original, publishEvent: vi.fn().mockResolvedValue('event-1') };
});

import { withSystemDbAccessContext } from '../../db';
import { organizations, patchInstallOutcomes, patchVersionHolds, userNotifications } from '../../db/schema';
import { publishEvent } from '../../services/eventBus';
import { CUSTOM_EXECUTORS } from '../../services/orgMergeCustomExecutors';
import { loadHeldVersions } from '../../services/patchHolds/resolver';
import {
  OWN_FLEET_HOLD,
  applyOwnFleetHold,
  holdFromOwnFleetOutcomes,
} from '../../services/patchHolds/ownFleet';
import type { StoredOutcome } from '../../services/patchOutcomes/ingest';
import {
  assignUserToPartner,
  createOrganization,
  createPartner,
  createRole,
  createUser,
  grantRolePermissions,
} from './db-utils';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);
const DAY = 24 * 60 * 60 * 1000;
const PKG = 'Zoom.Zoom';
const VERSION = '6.4.1';

type Row = typeof patchInstallOutcomes.$inferInsert;

async function seedPartner() {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  return { partnerId: partner.id, orgId: org.id };
}

/** One stored install row, as ingestion would have left it. */
async function outcomeRow(orgId: string, fields: Partial<Row> = {}): Promise<StoredOutcome> {
  const commandId = randomUUID();
  const [r] = await getTestDb().insert(patchInstallOutcomes).values({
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
  }).returning();
  return {
    id: r!.id, kind: r!.kind, key: { provider: r!.source, packageId: r!.packageId }, outcome: r!.outcome, bound: r!.bound,
    fromVersion: r!.fromVersion, expectedVersion: r!.expectedVersion, actedVersion: r!.actedVersion, toVersion: r!.toVersion,
    failureClass: r!.failureClass, commandId: r!.commandId, patchJobId: null, patchId: null, interrupted: false,
    rebootPending: false, restore: null, reportedStatus: 'installed',
  };
}

const missing = (orgId: string, fields: Partial<Row> = {}) =>
  outcomeRow(orgId, { outcome: 'missing', toVersion: null, ...fields });
const failed = (orgId: string, fields: Partial<Row> = {}) =>
  outcomeRow(orgId, { outcome: 'unchanged', toVersion: '6.3.9', failureClass: 'installer_failed', ...fields });

async function apply(partnerId: string, trigger: StoredOutcome, now?: Date) {
  const [row] = await getTestDb().select({ orgId: patchInstallOutcomes.orgId }).from(patchInstallOutcomes).where(eq(patchInstallOutcomes.id, trigger.id));
  return applyOwnFleetHold({ partnerId, orgId: row!.orgId, key: trigger.key, version: trigger.actedVersion!, trigger, now });
}

const holdsOf = (partnerId: string) =>
  getTestDb().select().from(patchVersionHolds).where(eq(patchVersionHolds.partnerId, partnerId));

function expectExpiresIn(row: { expiresAt: Date | null }, days: number, from = Date.now()) {
  expect(row.expiresAt).toBeInstanceOf(Date);
  expect(Math.abs(row.expiresAt!.getTime() - (from + days * DAY))).toBeLessThan(60_000);
}

describe('own-fleet automatic hold (#14133 W3a Task 2)', () => {
  beforeEach(() => {
    vi.mocked(publishEvent).mockClear();
    vi.mocked(publishEvent).mockResolvedValue('event-1');
  });

  runDb('one missing holds the version for 7 days; a second device extends it to 30', async () => {
    const { partnerId, orgId } = await seedPartner();
    expect(await apply(partnerId, await missing(orgId))).toBe('held');
    let [hold] = await holdsOf(partnerId);
    expect(hold).toMatchObject({
      state: 'held', origin: 'auto', reasonCode: 'removes_app', source: 'winget', packageId: PKG, version: VERSION,
      damagedDevices: 1, failedDevices: 0, createdBy: null, note: null,
    });
    expectExpiresIn(hold!, OWN_FLEET_HOLD.oneDeviceDays);

    expect(await apply(partnerId, await missing(orgId))).toBe('extended');
    const all = await holdsOf(partnerId);
    expect(all).toHaveLength(1);
    [hold] = all;
    expect(hold).toMatchObject({ reasonCode: 'removes_app', damagedDevices: 2 });
    expectExpiresIn(hold!, OWN_FLEET_HOLD.manyDevicesDays);
  });

  describe('whose devices the hold applies to', () => {
    const heldFor = async (orgId: string) =>
      [...(await withSystemDbAccessContext(() => loadHeldVersions(orgId, [{ provider: 'winget', packageId: PKG }]))).values()].flat().map((h) => h.version);

    runDb('one org\'s devices hold the version for that org only, until a second org reports it', async () => {
      const { partnerId, orgId } = await seedPartner();
      const sibling = await createOrganization({ partnerId });
      const third = await createOrganization({ partnerId });
      expect(await apply(partnerId, await missing(orgId))).toBe('held');
      expect(await apply(partnerId, await missing(orgId))).toBe('extended');
      let [hold] = await holdsOf(partnerId);
      expect(hold).toMatchObject({ limitedToOrgId: orgId, damagedDevices: 2 });
      expect(await heldFor(orgId)).toEqual([VERSION]);
      expect(await heldFor(sibling.id)).toEqual([]);

      vi.mocked(publishEvent).mockClear();
      expect(await apply(partnerId, await missing(sibling.id))).toBe('opened');
      [hold] = await holdsOf(partnerId);
      expect(hold).toMatchObject({ limitedToOrgId: null, damagedDevices: 3 });
      expect(await heldFor(third.id)).toEqual([VERSION]);
      expect(publishEvent).toHaveBeenCalledTimes(1);
      // It does not narrow again while it is active.
      expect(await apply(partnerId, await missing(orgId))).toBe('extended');
      expect((await holdsOf(partnerId))[0]).toMatchObject({ limitedToOrgId: null });
    });

    runDb('failures of one org\'s devices hold it for that org only', async () => {
      const { partnerId, orgId } = await seedPartner();
      const sibling = await createOrganization({ partnerId });
      for (let i = 0; i < 4; i++) await failed(orgId);
      expect(await apply(partnerId, await failed(orgId))).toBe('held');
      expect((await holdsOf(partnerId))[0]).toMatchObject({ reasonCode: 'fails_to_install', limitedToOrgId: orgId });
      expect(await heldFor(sibling.id)).toEqual([]);
    });

    runDb('an active hold opens when another org\'s evidence stands alone', async () => {
      const { partnerId, orgId } = await seedPartner();
      const sibling = await createOrganization({ partnerId });
      await getTestDb().insert(patchVersionHolds).values({
        partnerId, source: 'winget', packageId: PKG, version: VERSION, state: 'held', origin: 'auto', reasonCode: 'removes_app',
        expiresAt: new Date(Date.now() + DAY), limitedToOrgId: orgId,
      });
      expect(await apply(partnerId, await missing(sibling.id))).toBe('opened');
      expect((await holdsOf(partnerId))[0]).toMatchObject({ limitedToOrgId: null });
    });

    runDb('one org alone does not keep a hold going that applies to every org; new damage after it ends is that org\'s own', async () => {
      const { partnerId, orgId } = await seedPartner();
      const sibling = await createOrganization({ partnerId });
      const long = new Date(Date.now() - 40 * DAY);
      await missing(sibling.id, { createdAt: long });
      const ends = new Date(Date.now() + DAY);
      await getTestDb().insert(patchVersionHolds).values({
        partnerId, source: 'winget', packageId: PKG, version: VERSION, state: 'held', origin: 'auto', reasonCode: 'removes_app', expiresAt: ends,
      });
      expect(await apply(partnerId, await missing(orgId))).toBe('none');
      expect((await holdsOf(partnerId))[0]).toMatchObject({ expiresAt: ends, limitedToOrgId: null });
      expect(await apply(partnerId, await missing(orgId), new Date(Date.now() + 2 * DAY))).toBe('held');
      expect((await holdsOf(partnerId))[0]).toMatchObject({ limitedToOrgId: orgId });
    });

    runDb('one device that moved between orgs takes the hold with it and does not open it', async () => {
      const { partnerId, orgId } = await seedPartner();
      const sibling = await createOrganization({ partnerId });
      const deviceId = randomUUID();
      expect(await apply(partnerId, await missing(orgId, { deviceId }))).toBe('held');
      expect(await apply(partnerId, await missing(sibling.id, { deviceId }))).toBe('extended');
      expect((await holdsOf(partnerId))[0]).toMatchObject({ limitedToOrgId: sibling.id, damagedDevices: 1 });
    });

    runDb('an org merge moves the limited hold with its evidence, and the next report of the same device keeps it limited', async () => {
      const { partnerId, orgId } = await seedPartner();
      const [survivor, bystander] = [await createOrganization({ partnerId }), await createOrganization({ partnerId })];
      const deviceId = randomUUID();
      expect(await apply(partnerId, await missing(orgId, { deviceId }))).toBe('held');
      await getTestDb().insert(patchVersionHolds).values({
        partnerId, source: 'winget', packageId: 'Other.App', version: '1', origin: 'auto', reasonCode: 'removes_app',
        expiresAt: new Date(Date.now() + DAY), limitedToOrgId: bystander.id,
      });
      const out = await withSystemDbAccessContext(() => CUSTOM_EXECUTORS.patch_install_outcomes!(orgId, survivor.id));
      expect(out).toEqual({ moved: 1, dropped: 0, notes: [] });
      const reach = new Map((await holdsOf(partnerId)).map((h) => [h.packageId, h.limitedToOrgId]));
      expect([reach.get(PKG), reach.get('Other.App')]).toEqual([survivor.id, bystander.id]);
      expect(await apply(partnerId, await missing(survivor.id, { deviceId }))).toBe('extended');
      expect((await holdsOf(partnerId)).find((h) => h.packageId === PKG)).toMatchObject({ limitedToOrgId: survivor.id });
    });

    runDb('one device raises at most ten versions a day', async () => {
      const { partnerId, orgId } = await seedPartner();
      const deviceId = randomUUID();
      const report = async (n: number) => {
        const row = await missing(orgId, { deviceId, packageId: `Vendor.App${n}` });
        return holdFromOwnFleetOutcomes({ orgId, deviceId, outcomes: [row] });
      };
      for (let n = 1; n <= OWN_FLEET_HOLD.maxVersionsPerDevicePerDay; n++) expect(await report(n)).toEqual(['held']);
      expect(await report(99)).toEqual([]);
      expect(await holdsOf(partnerId)).toHaveLength(OWN_FLEET_HOLD.maxVersionsPerDevicePerDay);
    });

    runDb('deleting the org deletes its hold instead of opening it', async () => {
      const { partnerId } = await seedPartner();
      const gone = await createOrganization({ partnerId });
      await getTestDb().insert(patchVersionHolds).values({
        partnerId, source: 'winget', packageId: PKG, version: VERSION, state: 'held', origin: 'auto', reasonCode: 'removes_app',
        expiresAt: new Date(Date.now() + DAY), limitedToOrgId: gone.id,
      });
      await getTestDb().delete(organizations).where(eq(organizations.id, gone.id));
      expect(await holdsOf(partnerId)).toHaveLength(0);
    });
  });

  runDb('4 failing devices of 4 hold nothing', async () => {
    const { partnerId, orgId } = await seedPartner();
    for (let i = 0; i < 3; i++) await failed(orgId);
    expect(await apply(partnerId, await failed(orgId))).toBe('none');
    expect(await holdsOf(partnerId)).toHaveLength(0);
  });

  runDb('5 failing devices of 12 (42%) hold nothing', async () => {
    const { partnerId, orgId } = await seedPartner();
    for (let i = 0; i < 7; i++) await outcomeRow(orgId);
    for (let i = 0; i < 4; i++) await failed(orgId);
    expect(await apply(partnerId, await failed(orgId))).toBe('none');
    expect(await holdsOf(partnerId)).toHaveLength(0);
  });

  runDb('5 failing devices of 10 hold the version for 7 days as fails_to_install', async () => {
    const { partnerId, orgId } = await seedPartner();
    for (let i = 0; i < 5; i++) await outcomeRow(orgId);
    for (let i = 0; i < 4; i++) await failed(orgId, { failureClass: i % 2 ? 'hash_mismatch' : 'download_failed' });
    expect(await apply(partnerId, await failed(orgId, { failureClass: 'no_applicable_installer' }))).toBe('held');
    const [hold] = await holdsOf(partnerId);
    expect(hold).toMatchObject({ reasonCode: 'fails_to_install', origin: 'auto', damagedDevices: 0, failedDevices: 5 });
    expectExpiresIn(hold!, OWN_FLEET_HOLD.failureHoldDays);
  });

  runDb('failures older than 7 days do not count', async () => {
    const { partnerId, orgId } = await seedPartner();
    const old = new Date(Date.now() - 8 * DAY);
    for (let i = 0; i < 4; i++) await failed(orgId, { createdAt: old });
    for (let i = 0; i < 3; i++) await failed(orgId);
    expect(await apply(partnerId, await failed(orgId))).toBe('none');
  });

  runDb("a machine's-fault failure class never counts", async () => {
    const { partnerId, orgId } = await seedPartner();
    // 3 version's-fault devices, 5 machine's-fault devices; the trigger makes 4 of 9. Counting the
    // machine's-fault rows would make 9 of 9 and hold.
    for (let i = 0; i < 3; i++) await failed(orgId);
    for (const failureClass of ['disk_full', 'network', 'app_in_use', 'pending_reboot', 'timed_out'] as const) {
      await failed(orgId, { failureClass });
    }
    expect(await apply(partnerId, await failed(orgId))).toBe('none');
    // A machine's-fault row does not even start an evaluation.
    expect(await holdFromOwnFleetOutcomes({ orgId, deviceId: randomUUID(), outcomes: [await failed(orgId, { failureClass: 'disk_full' })] }))
      .toEqual([]);
    expect(await holdsOf(partnerId)).toHaveLength(0);
  });

  runDb('an unbound failed row never counts', async () => {
    const { partnerId, orgId } = await seedPartner();
    for (let i = 0; i < 5; i++) await failed(orgId, { bound: false });
    for (let i = 0; i < 3; i++) await failed(orgId);
    expect(await apply(partnerId, await failed(orgId))).toBe('none');
    expect(await holdsOf(partnerId)).toHaveLength(0);
  });

  runDb('a failure never downgrades an active removes_app hold', async () => {
    const { partnerId, orgId } = await seedPartner();
    expect(await apply(partnerId, await missing(orgId))).toBe('held');
    for (let i = 0; i < 4; i++) await failed(orgId);
    expect(await apply(partnerId, await failed(orgId))).toBe('extended');
    const [hold] = await holdsOf(partnerId);
    expect(hold).toMatchObject({ reasonCode: 'removes_app', damagedDevices: 1, failedDevices: 5 });
    expectExpiresIn(hold!, OWN_FLEET_HOLD.oneDeviceDays);
  });

  runDb('an unbound row never counts and never triggers', async () => {
    const { partnerId, orgId } = await seedPartner();
    const unbound = await missing(orgId, { bound: false });
    expect(await holdFromOwnFleetOutcomes({ orgId, deviceId: randomUUID(), outcomes: [unbound] })).toEqual([]);
    expect(await holdsOf(partnerId)).toHaveLength(0);
    // The unbound device is not a second damaged device.
    expect(await apply(partnerId, await missing(orgId))).toBe('held');
    const [hold] = await holdsOf(partnerId);
    expect(hold).toMatchObject({ damagedDevices: 1 });
    expectExpiresIn(hold!, OWN_FLEET_HOLD.oneDeviceDays);
  });

  runDb('a row without an acted version never triggers', async () => {
    const { partnerId, orgId } = await seedPartner();
    expect(await holdFromOwnFleetOutcomes({ orgId, deviceId: randomUUID(), outcomes: [await missing(orgId, { actedVersion: null })] })).toEqual([]);
    expect(await holdsOf(partnerId)).toHaveLength(0);
  });

  runDb('a released row is left alone', async () => {
    const { partnerId, orgId } = await seedPartner();
    const releasedAt = new Date(Date.now() - DAY);
    await getTestDb().insert(patchVersionHolds).values({
      partnerId, source: 'winget', packageId: PKG, version: VERSION, state: 'released', origin: 'manual',
      reasonCode: 'manual', releasedAt,
    });
    expect(await apply(partnerId, await missing(orgId))).toBe('none');
    expect(await apply(partnerId, await missing(orgId))).toBe('none');
    const [hold] = await holdsOf(partnerId);
    expect(hold).toMatchObject({ state: 'released', origin: 'manual', reasonCode: 'manual', expiresAt: null, damagedDevices: 0 });
    expect(hold!.releasedAt!.getTime()).toBe(releasedAt.getTime());
    expect(publishEvent).not.toHaveBeenCalled();
  });

  runDb('a manual hold is left alone (never shortened to an expiry)', async () => {
    const { partnerId, orgId } = await seedPartner();
    await getTestDb().insert(patchVersionHolds).values({
      partnerId, source: 'winget', packageId: PKG, version: VERSION, state: 'held', origin: 'manual',
      reasonCode: 'manual', note: 'pinned by a tech',
    });
    expect(await apply(partnerId, await missing(orgId))).toBe('none');
    const [hold] = await holdsOf(partnerId);
    expect(hold).toMatchObject({ state: 'held', origin: 'manual', reasonCode: 'manual', expiresAt: null, note: 'pinned by a tech' });
  });

  runDb('after expiry an updated row does not re-hold, and a new missing does', async () => {
    const { partnerId, orgId } = await seedPartner();
    // Damage 10 days ago, held for 7 days, expired 3 days ago.
    const tenDaysAgo = new Date(Date.now() - 10 * DAY);
    const old = await missing(orgId, { createdAt: tenDaysAgo });
    expect(await apply(partnerId, old, tenDaysAgo)).toBe('held');
    const [expired] = await holdsOf(partnerId);
    expect(expired!.expiresAt!.getTime()).toBeLessThan(Date.now());

    expect(await holdFromOwnFleetOutcomes({ orgId, deviceId: randomUUID(), outcomes: [await outcomeRow(orgId)] })).toEqual([]);
    expect((await holdsOf(partnerId))[0]!.expiresAt!.getTime()).toBe(expired!.expiresAt!.getTime());

    const results = await holdFromOwnFleetOutcomes({ orgId, deviceId: randomUUID(), outcomes: [await missing(orgId)] });
    expect(results).toEqual(['held']);
    const [again] = await holdsOf(partnerId);
    // Two distinct damaged devices in 30 days.
    expect(again).toMatchObject({ state: 'held', origin: 'auto', reasonCode: 'removes_app', damagedDevices: 2 });
    expectExpiresIn(again!, OWN_FLEET_HOLD.manyDevicesDays);
  });

  runDb("another partner's outcomes do not count, and its damage creates no hold for the first", async () => {
    const a = await seedPartner();
    const b = await seedPartner();
    for (let i = 0; i < 3; i++) await missing(b.orgId);
    expect(await apply(b.partnerId, await missing(b.orgId))).toBe('held');
    expect(await holdsOf(a.partnerId)).toHaveLength(0);

    expect(await apply(a.partnerId, await missing(a.orgId))).toBe('held');
    const [hold] = await holdsOf(a.partnerId);
    expect(hold).toMatchObject({ damagedDevices: 1 });
    expectExpiresIn(hold!, OWN_FLEET_HOLD.oneDeviceDays);
  });

  runDb('outcomes from every org under the partner count', async () => {
    const { partnerId, orgId } = await seedPartner();
    const other = await createOrganization({ partnerId });
    await missing(other.id);
    expect(await apply(partnerId, await missing(orgId))).toBe('held');
    expect((await holdsOf(partnerId))[0]).toMatchObject({ damagedDevices: 2 });
  });

  runDb('a different-case package id or version extends the same hold', async () => {
    const { partnerId, orgId } = await seedPartner();
    expect(await apply(partnerId, await missing(orgId, { packageId: 'Zoom.Zoom', actedVersion: '6.4.1-Beta' }))).toBe('held');
    const trigger = await missing(orgId, { packageId: 'zoom.zoom', actedVersion: '6.4.1-BETA' });
    expect(await apply(partnerId, trigger)).toBe('extended');
    const all = await holdsOf(partnerId);
    expect(all).toHaveLength(1);
    // The row keeps the casing it was created with.
    expect(all[0]).toMatchObject({ packageId: 'Zoom.Zoom', version: '6.4.1-Beta', damagedDevices: 2 });
    expectExpiresIn(all[0]!, OWN_FLEET_HOLD.manyDevicesDays);
  });

  runDb('the hold row is written for every ring; a ring with the switch off just does not follow it', async () => {
    const { partnerId, orgId } = await seedPartner();
    await apply(partnerId, await missing(orgId));
    const key = { provider: 'winget' as const, packageId: PKG };
    const followed = await withSystemDbAccessContext(() => loadHeldVersions(orgId, [key], { includeAutomatic: true }));
    const ignored = await withSystemDbAccessContext(() => loadHeldVersions(orgId, [key], { includeAutomatic: false }));
    expect(followed.get('winget:zoom.zoom')).toMatchObject([{ version: VERSION, origin: 'partner_auto', reasonCode: 'removes_app' }]);
    expect(ignored.size).toBe(0);
  });

  runDb('a new hold publishes patch.version_held once and notifies partner-wide users once; an extension does neither', async () => {
    const { partnerId, orgId } = await seedPartner();
    const writer = await createRole({ scope: 'partner', partnerId, name: `writers-${randomUUID()}` });
    await grantRolePermissions(writer.id, [{ resource: 'devices', action: 'write' }]);
    const reader = await createRole({ scope: 'partner', partnerId, name: `readers-${randomUUID()}` });
    await grantRolePermissions(reader.id, [{ resource: 'devices', action: 'read' }]);
    const tech = (await createUser({ partnerId, email: `tech-${randomUUID()}@example.test` })).id;
    await assignUserToPartner(tech, partnerId, writer.id, 'all');
    const viewer = (await createUser({ partnerId, email: `viewer-${randomUUID()}@example.test` })).id;
    await assignUserToPartner(viewer, partnerId, reader.id, 'all');
    const narrow = (await createUser({ partnerId, email: `narrow-${randomUUID()}@example.test` })).id;
    await assignUserToPartner(narrow, partnerId, writer.id, 'selected');

    expect(await apply(partnerId, await missing(orgId))).toBe('held');
    expect(publishEvent).toHaveBeenCalledTimes(1);
    expect(publishEvent).toHaveBeenCalledWith('patch.version_held', partnerId, expect.objectContaining({
      partnerId, provider: 'winget', packageId: PKG, version: VERSION, origin: 'auto', reasonCode: 'removes_app',
      actorUserId: null,
    }), 'patchHolds', expect.anything());

    const notices = await getTestDb().select().from(userNotifications)
      .where(eq(userNotifications.priority, 'high'));
    const mine = notices.filter((n) => [tech, viewer, narrow].includes(n.userId));
    expect(mine.map((n) => n.userId)).toEqual([tech]);
    expect(mine[0]).toMatchObject({ orgId: null, type: 'system', link: '/patches#held-versions' });
    expect(mine[0]!.dedupeKey).toContain(`${partnerId}:winget:zoom.zoom:${VERSION}`);

    expect(await apply(partnerId, await missing(orgId))).toBe('extended');
    expect(publishEvent).toHaveBeenCalledTimes(1);
    const after = await getTestDb().select().from(userNotifications).where(and(eq(userNotifications.userId, tech)));
    expect(after).toHaveLength(1);
  });

  runDb('the same version held again after it expired is a new notice', async () => {
    const { partnerId, orgId } = await seedPartner();
    const writer = await createRole({ scope: 'partner', partnerId, name: `writers-${randomUUID()}` });
    await grantRolePermissions(writer.id, [{ resource: 'devices', action: 'write' }]);
    const tech = (await createUser({ partnerId, email: `tech-${randomUUID()}@example.test` })).id;
    await assignUserToPartner(tech, partnerId, writer.id, 'all');

    const tenDaysAgo = new Date(Date.now() - 10 * DAY);
    expect(await apply(partnerId, await missing(orgId, { createdAt: tenDaysAgo }), tenDaysAgo)).toBe('held');
    expect(await apply(partnerId, await missing(orgId))).toBe('held');
    expect(publishEvent).toHaveBeenCalledTimes(2);
    const notices = await getTestDb().select().from(userNotifications).where(eq(userNotifications.userId, tech));
    expect(notices).toHaveLength(2);
    expect(new Set(notices.map((n) => n.dedupeKey)).size).toBe(2);
  });

  runDb('a failing publish or notification never fails the hold', async () => {
    const { partnerId, orgId } = await seedPartner();
    vi.mocked(publishEvent).mockRejectedValue(new Error('redis down'));
    expect(await apply(partnerId, await missing(orgId))).toBe('held');
    expect(await holdsOf(partnerId)).toHaveLength(1);
  });
});
