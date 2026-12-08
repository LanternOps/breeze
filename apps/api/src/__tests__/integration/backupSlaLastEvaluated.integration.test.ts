/**
 * #13573 — an SLA config that was never evaluated must not read as 100%
 * compliant.
 *
 * The SLA worker writes events only on a breach, so "no events" cannot tell
 * "checked, compliant" from "never checked". `backup_sla_configs.last_evaluated_at`
 * is stamped by the worker after a pass and cleared when the scope is edited;
 * the dashboard only measures configs that carry it.
 *
 * Drives the real worker pass (checkCompliance) and the real routes
 * (GET /backup/sla/dashboard, PATCH /backup/sla/configs/:id) against Postgres:
 *  1. never evaluated            -> not measured (compliance null)
 *  2. evaluated, compliant       -> 100
 *  3. evaluated, breached        -> < 100
 *  4. targets edited via PATCH   -> back to not measured
 *  5. targets edited DURING a pass -> the pass must not stamp the new scope as
 *     evaluated (it checked the old one)
 *
 * Run:
 *   pnpm test-stack up
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts src/__tests__/integration/backupSlaLastEvaluated.integration.test.ts
 */
import './setup';

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { Hono } from 'hono';
import { eq } from 'drizzle-orm';

// Seam for test 5: runs inside the worker pass, after it has read the configs
// and before it evaluates their devices.
const midPass: { hook: null | (() => Promise<void>) } = { hook: null };

vi.mock('../../services/featureConfigResolver', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/featureConfigResolver')>()),
  // No scheduled-backup coverage: the worker skips the missed-backup check and
  // judges each device on RPO alone.
  resolveAllBackupAssignedDevices: vi.fn(async () => {
    if (midPass.hook) await midPass.hook();
    return [];
  }),
}));

// PATCH is MFA-gated; the fixture token carries mfa:false. MFA is not under test.
vi.mock('../../middleware/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../middleware/auth')>()),
  requireMfa: () => (_c: unknown, next: () => Promise<void>) => next(),
}));

import { getTestDb } from './setup';
import { withSystemDbAccessContext } from '../../db';
import { backupConfigs, backupJobs, backupSlaConfigs } from '../../db/schema';
import { backupRoutes } from '../../routes/backup';
import { checkCompliance } from '../../jobs/backupSlaWorker';
import { createDevice, createIntegrationTestClient, type IntegrationTestClient } from './db-utils';

function buildApp(): Hono {
  const app = new Hono();
  app.route('/backup', backupRoutes);
  return app;
}

async function seedSuccessfulBackup(orgId: string, deviceId: string): Promise<void> {
  const tdb = getTestDb();
  const [cfg] = await tdb
    .insert(backupConfigs)
    .values({ orgId, name: 'sla-test-cfg', type: 'file', provider: 'local', providerConfig: {} })
    .returning({ id: backupConfigs.id });
  await tdb.insert(backupJobs).values({
    orgId,
    configId: cfg!.id,
    deviceId,
    status: 'completed',
    type: 'manual',
    completedAt: new Date(),
  });
}

async function seedSlaConfig(orgId: string, targetDevices: string[]): Promise<string> {
  const [row] = await getTestDb()
    .insert(backupSlaConfigs)
    .values({
      orgId,
      name: 'sla-test',
      rpoTargetMinutes: 24 * 60,
      rtoTargetMinutes: 24 * 60,
      targetDevices,
      targetGroups: [],
      // No event-bus publish on breach: alerting is not under test.
      alertOnBreach: false,
    })
    .returning({ id: backupSlaConfigs.id });
  return row!.id;
}

async function lastEvaluatedAt(id: string): Promise<Date | null> {
  const [row] = await getTestDb()
    .select({ lastEvaluatedAt: backupSlaConfigs.lastEvaluatedAt })
    .from(backupSlaConfigs)
    .where(eq(backupSlaConfigs.id, id));
  return row!.lastEvaluatedAt;
}

const runPass = () => withSystemDbAccessContext(() => checkCompliance());

describe('backup SLA last_evaluated_at (#13573)', () => {
  let client: IntegrationTestClient;
  let orgId: string;
  let backedUpDevice: string;
  let neverBackedUpDevice: string;

  async function dashboard() {
    const res = await client.get(`/backup/sla/dashboard?orgId=${orgId}`);
    expect(res.status).toBe(200);
    return (await res.json()).data;
  }

  beforeEach(async () => {
    midPass.hook = null;
    client = await createIntegrationTestClient(buildApp(), { scope: 'organization' });
    orgId = client.env.organization.id;
    const siteId = client.env.site.id;
    backedUpDevice = (await createDevice({ orgId, siteId, hostname: 'sla-backed-up' })).id;
    neverBackedUpDevice = (await createDevice({ orgId, siteId, hostname: 'sla-never-backed-up' })).id;
    await seedSuccessfulBackup(orgId, backedUpDevice);
  });

  it('a targeted config the worker has never evaluated is not measured, not 100%', async () => {
    const id = await seedSlaConfig(orgId, [backedUpDevice]);
    expect(await lastEvaluatedAt(id)).toBeNull();

    expect(await dashboard()).toMatchObject({
      activeConfigs: 1,
      measuredConfigs: 0,
      unevaluatedConfigs: 1,
      compliantConfigs: 0,
      compliancePercent: null,
    });
  });

  it('an evaluated config with no breach reads 100%', async () => {
    const id = await seedSlaConfig(orgId, [backedUpDevice]);
    const result = await runPass();
    expect(result).toEqual({ checked: 1, breaches: 0 });
    expect(await lastEvaluatedAt(id)).toBeInstanceOf(Date);

    expect(await dashboard()).toMatchObject({
      measuredConfigs: 1,
      unevaluatedConfigs: 0,
      compliantConfigs: 1,
      compliancePercent: 100,
    });
  });

  it('an evaluated config with a breach reads below 100%', async () => {
    await seedSlaConfig(orgId, [backedUpDevice]);
    await seedSlaConfig(orgId, [neverBackedUpDevice]);
    const result = await runPass();
    expect(result.breaches).toBeGreaterThan(0);

    const data = await dashboard();
    expect(data).toMatchObject({ measuredConfigs: 2, unevaluatedConfigs: 0, compliantConfigs: 1 });
    expect(data.compliancePercent).toBe(50);
  });

  it('editing the targets puts the config back to not measured until the next pass', async () => {
    const id = await seedSlaConfig(orgId, [backedUpDevice]);
    await runPass();
    expect((await dashboard()).compliancePercent).toBe(100);

    const res = await client.patch(`/backup/sla/configs/${id}?orgId=${orgId}`, {
      targetDevices: [backedUpDevice, neverBackedUpDevice],
    });
    expect(res.status).toBe(200);
    expect(await lastEvaluatedAt(id)).toBeNull();
    expect(await dashboard()).toMatchObject({ measuredConfigs: 0, unevaluatedConfigs: 1, compliancePercent: null });

    // A rename does not change what is measured, so it keeps the evaluation.
    await runPass();
    const renamed = await client.patch(`/backup/sla/configs/${id}?orgId=${orgId}`, { name: 'renamed' });
    expect(renamed.status).toBe(200);
    expect(await lastEvaluatedAt(id)).toBeInstanceOf(Date);
  });

  it('a pass does not stamp a scope that was edited while it ran', async () => {
    const id = await seedSlaConfig(orgId, [backedUpDevice]);
    // The edit commits on another connection after the pass has read the
    // config: exactly what PATCH writes (new targets, last_evaluated_at NULL).
    midPass.hook = async () => {
      midPass.hook = null;
      await getTestDb()
        .update(backupSlaConfigs)
        .set({ targetDevices: [neverBackedUpDevice], lastEvaluatedAt: null, updatedAt: new Date() })
        .where(eq(backupSlaConfigs.id, id));
    };

    const result = await runPass();
    // The pass checked the scope it read (the backed-up device).
    expect(result).toEqual({ checked: 1, breaches: 0 });
    // ...so it must not claim the new scope was evaluated.
    expect(await lastEvaluatedAt(id)).toBeNull();
    expect((await dashboard()).compliancePercent).toBeNull();

    // The next pass evaluates the new scope and records its breach.
    await runPass();
    expect(await lastEvaluatedAt(id)).toBeInstanceOf(Date);
    expect((await dashboard()).compliancePercent).toBe(0);
  });
});
