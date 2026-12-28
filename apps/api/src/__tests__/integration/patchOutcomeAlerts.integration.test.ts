/**
 * "App missing after update" (#14129, plan W2a Task 6, spec §7.5) against real PostgreSQL: one alert
 * per device and package, deferred (never dropped) by a maintenance window that suppresses alerts,
 * raised by the sweep once the window ends, resolved when the record closes.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { db, withDbAccessContext, type DbAccessContext } from '../../db';
import { alerts, deviceBrokenInstalls, deviceCommands, devices } from '../../db/schema';
import { ingestPatchOutcomes } from '../../services/patchOutcomes/ingest';
import { applyOutcomesToBrokenInstalls, dismissBrokenInstall } from '../../services/patchOutcomes/brokenInstalls';
import {
  APP_MISSING_TEMPLATE_NAME,
  emitAppMissingAlert,
  raiseDeferredAppMissingAlerts,
  resolveAppMissingAlert,
  resolveStaleAppMissingAlerts,
} from '../../services/patchOutcomes/alerts';
import { createDevice, createOrganization, createPartner, createSite, createUser } from './db-utils';
import { getTestDb } from './setup';

const maintenance = vi.hoisted(() => ({
  window: null as null | { suppressAlerts: boolean; windowEndsAt: Date | null },
}));
vi.mock('../../services/featureConfigResolver', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../services/featureConfigResolver')>();
  return {
    ...original,
    checkDeviceMaintenanceWindow: vi.fn(async () => ({
      active: maintenance.window !== null,
      suppressAlerts: maintenance.window?.suppressAlerts ?? false,
      suppressPatching: false, suppressAutomations: false, suppressScripts: false, rebootIfPending: false,
      windowEndsAt: maintenance.window?.windowEndsAt ?? null,
    })),
  };
});

const runDb = it.runIf(!!process.env.DATABASE_URL);
const HOUR = 60 * 60 * 1000;

const orgContext = (orgId: string): DbAccessContext => ({
  scope: 'organization', orgId, accessibleOrgIds: [orgId], accessiblePartnerIds: [], userId: null,
});

/** Only enrollment admission may create a device in a holding org (`breeze_guard_device_unassigned_pool_membership`). */
async function createParkedDevice(orgId: string, siteId: string): Promise<{ id: string }> {
  return getTestDb().transaction(async (tx) => {
    await tx.execute(sql`SELECT set_config('breeze.parked_device_admission', 'enrollment', true)`);
    const [row] = await tx.insert(devices).values({
      orgId, siteId, agentId: `parked-${randomUUID()}`, hostname: `parked-${randomUUID().slice(0, 8)}`,
      osType: 'windows', osVersion: '11', architecture: 'amd64', agentVersion: '2.0.0',
    }).returning({ id: devices.id });
    return row!;
  });
}

async function seedRecord(restore?: 'restored', orgType?: 'unassigned_pool') {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id, ...(orgType ? { type: orgType } : {}) });
  const site = await createSite({ orgId: org.id });
  const { id: deviceId } = orgType
    ? await createParkedDevice(org.id, site.id)
    : await createDevice({ orgId: org.id, siteId: site.id });
  const ref = { id: randomUUID(), source: 'third_party', externalId: 'winget:Zoom.Zoom', title: 'Zoom' };
  const [command] = await getTestDb().insert(deviceCommands).values({
    deviceId, type: 'install_patches', status: 'sent', payload: { outcomeVerification: 1, patches: [ref] },
  }).returning();
  const stdout = JSON.stringify({ outcomeVerification: 1, results: [{
    id: ref.id, externalId: ref.externalId, status: 'installed', provider: 'winget', outcome: 'missing',
    fromVersion: '6.3.9', expectedVersion: '6.4.1', actedVersion: '6.4.1', toVersion: '',
    restore: { attempted: true, version: '6.3.9', result: restore ?? 'failed' },
  }] });
  const changes = await withDbAccessContext(orgContext(org.id), async () => {
    const stored = await ingestPatchOutcomes({ command: command!, orgId: org.id, deviceId, stdout, executor: db });
    return applyOutcomesToBrokenInstalls(stored, { orgId: org.id, deviceId }, db);
  });
  return { orgId: org.id, partnerId: partner.id, deviceId, recordId: changes[0]!.recordId };
}

const record = async (id: string) =>
  (await getTestDb().select().from(deviceBrokenInstalls).where(eq(deviceBrokenInstalls.id, id)))[0]!;
const alertsFor = (deviceId: string) => getTestDb().select().from(alerts).where(eq(alerts.deviceId, deviceId));

describe('App missing after update (#14129 W2a Task 6)', () => {
  afterEach(() => { maintenance.window = null; });

  runDb('is raised once for two calls, one per device and package, and linked to the record', async () => {
    const s = await seedRecord();
    expect(await emitAppMissingAlert({ recordId: s.recordId })).toBe('raised');
    expect(await emitAppMissingAlert({ recordId: s.recordId })).toBe('skipped');
    const raised = await alertsFor(s.deviceId);
    expect(raised).toHaveLength(1);
    expect(raised[0]).toMatchObject({ severity: 'high', subjectKey: 'winget:zoom.zoom', status: 'active' });
    expect(raised[0]!.title).toContain('Zoom.Zoom');
    expect((raised[0]!.context as Record<string, unknown>).source).toBe('patch-outcome');
    expect((await record(s.recordId)).alertId).toBe(raised[0]!.id);
    const [rule] = await getTestDb().execute<{ name: string }>(
      // the built-in rule the alert fired from
      (await import('drizzle-orm')).sql`SELECT r.name FROM alert_rules r WHERE r.id = ${raised[0]!.ruleId}::uuid`,
    );
    expect(rule!.name).toBe(APP_MISSING_TEMPLATE_NAME);
  });

  runDb('is deferred inside a window that suppresses alerts, then raised by the sweep after it', async () => {
    const s = await seedRecord();
    const windowEndsAt = new Date(Date.now() + 2 * HOUR);
    maintenance.window = { suppressAlerts: true, windowEndsAt };
    expect(await emitAppMissingAlert({ recordId: s.recordId })).toBe('deferred');
    expect((await record(s.recordId)).alertDeferredUntil?.getTime()).toBe(windowEndsAt.getTime());
    expect(await alertsFor(s.deviceId)).toHaveLength(0);

    // Before the deferral time nothing is raised.
    expect(await raiseDeferredAppMissingAlerts(new Date())).toBe(0);
    maintenance.window = null;
    expect(await raiseDeferredAppMissingAlerts(new Date(windowEndsAt.getTime() + 1000))).toBeGreaterThanOrEqual(1);
    expect(await alertsFor(s.deviceId)).toHaveLength(1);
    expect((await record(s.recordId)).alertDeferredUntil).toBeNull();
  });

  runDb('a window with no end defers by an hour', async () => {
    const s = await seedRecord();
    maintenance.window = { suppressAlerts: true, windowEndsAt: null };
    const before = Date.now();
    expect(await emitAppMissingAlert({ recordId: s.recordId })).toBe('deferred');
    const until = (await record(s.recordId)).alertDeferredUntil!.getTime();
    expect(until).toBeGreaterThanOrEqual(before + HOUR - 5_000);
    expect(until).toBeLessThanOrEqual(Date.now() + HOUR + 5_000);
  });

  runDb('is not raised when the record closed while deferred', async () => {
    const s = await seedRecord();
    maintenance.window = { suppressAlerts: true, windowEndsAt: new Date(Date.now() + HOUR) };
    await emitAppMissingAlert({ recordId: s.recordId });
    const user = await createUser({ partnerId: s.partnerId, orgId: s.orgId });
    await withDbAccessContext(orgContext(s.orgId), () => dismissBrokenInstall(s.recordId, s.deviceId, user.id));
    maintenance.window = null;
    await raiseDeferredAppMissingAlerts(new Date(Date.now() + 2 * HOUR));
    expect(await alertsFor(s.deviceId)).toHaveLength(0);
  });

  runDb('is resolved when the record closes', async () => {
    const s = await seedRecord();
    await emitAppMissingAlert({ recordId: s.recordId });
    await resolveAppMissingAlert({ recordId: s.recordId, note: 'The app is back.' });
    const [alert] = await alertsFor(s.deviceId);
    expect(alert).toMatchObject({ status: 'resolved' });
  });

  runDb('a record opened already restored raises nothing', async () => {
    const s = await seedRecord('restored');
    expect((await record(s.recordId)).status).toBe('restored');
    expect(await emitAppMissingAlert({ recordId: s.recordId })).toBe('skipped');
    expect(await alertsFor(s.deviceId)).toHaveLength(0);
  });

  runDb('a new record opens with a retry time, so the sweep raises it if the after-commit raise never ran', async () => {
    const s = await seedRecord();
    const rec = await record(s.recordId);
    expect(rec.alertDeferredUntil).not.toBeNull();
    expect(await raiseDeferredAppMissingAlerts(new Date())).toBe(0);
    expect(await raiseDeferredAppMissingAlerts(new Date(Date.now() + HOUR))).toBe(1);
    expect((await record(s.recordId)).alertId).toBe((await alertsFor(s.deviceId))[0]!.id);
  });

  runDb('an alert already open for the package is linked to the new record, not left unowned', async () => {
    const s = await seedRecord();
    await emitAppMissingAlert({ recordId: s.recordId });
    const [first] = await alertsFor(s.deviceId);
    // The first record closes without its alert resolving (a failed resolve), then the app breaks again.
    await getTestDb().update(deviceBrokenInstalls)
      .set({ status: 'recovered', closedAt: new Date(), nextVerifyAt: null })
      .where(eq(deviceBrokenInstalls.id, s.recordId));
    const [again] = await getTestDb().insert(deviceBrokenInstalls).values({
      orgId: s.orgId, deviceId: s.deviceId, source: 'winget', packageId: 'Zoom.Zoom', status: 'open',
      openedOutcomeId: (await record(s.recordId)).openedOutcomeId, restoreResult: 'failed',
    }).returning();
    expect(await emitAppMissingAlert({ recordId: again!.id })).toBe('raised');
    expect(await alertsFor(s.deviceId)).toHaveLength(1);
    expect((await record(again!.id)).alertId).toBe(first!.id);
    expect((await record(again!.id)).alertDeferredUntil).toBeNull();
  });

  runDb('the sweep resolves the alert of a record that closed while its resolve failed', async () => {
    const s = await seedRecord();
    await emitAppMissingAlert({ recordId: s.recordId });
    await getTestDb().update(deviceBrokenInstalls)
      .set({ status: 'recovered', closedAt: new Date(), nextVerifyAt: null })
      .where(eq(deviceBrokenInstalls.id, s.recordId));
    expect((await alertsFor(s.deviceId))[0]).toMatchObject({ status: 'active' });
    expect(await resolveStaleAppMissingAlerts()).toBe(1);
    expect((await alertsFor(s.deviceId))[0]).toMatchObject({ status: 'resolved' });
    expect(await resolveStaleAppMissingAlerts()).toBe(0);
  });

  runDb('a device parked in its partner\'s holding org raises no alert, now or from the sweep', async () => {
    const s = await seedRecord(undefined, 'unassigned_pool');
    expect(await emitAppMissingAlert({ recordId: s.recordId })).toBe('skipped');
    expect(await raiseDeferredAppMissingAlerts(new Date(Date.now() + 3 * HOUR))).toBe(0);
    expect(await alertsFor(s.deviceId)).toHaveLength(0);
    expect((await record(s.recordId)).status).toBe('open');
  });
});

