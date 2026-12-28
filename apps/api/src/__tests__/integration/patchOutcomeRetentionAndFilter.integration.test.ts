/**
 * Integration test — `patch_install_outcomes` / `device_broken_installs` retention targets and the
 * `hasBrokenInstall` device filter against real Postgres (#14129, plan W2a Task 10).
 *
 * The unit tests pin the rendered SQL. This file proves it runs against the real tables and keeps
 * what it must: an outcome row a broken-install record still names is never eligible (that FK is
 * NO ACTION, so a delete would fail the batch), an open record is never eligible, and the filter
 * matches only a device with an open record.
 *
 * Run:
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts \
 *     src/__tests__/integration/patchOutcomeRetentionAndFilter.integration.test.ts
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { inArray, sql, type SQL } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';

import { getTestDb } from './setup';
import { createOrganization, createPartner, createSite } from './db-utils';
import { db, withSystemDbAccessContext } from '../../db';
import { deviceBrokenInstalls, devices, patchInstallOutcomes } from '../../db/schema';
import { evaluateFilter } from '../../services/filterEngine';
import {
  DEVICE_BROKEN_INSTALL_RETENTION_TARGET,
  PATCH_INSTALL_OUTCOME_RETENTION_TARGET,
} from '../../jobs/historyRetention/patchAndPosture';

const DAY = 24 * 60 * 60 * 1000;
const OLD = new Date(Date.now() - 400 * DAY);
const CUTOFF = new Date(Date.now() - 180 * DAY).toISOString();
const NOW = new Date().toISOString();

async function seedDevice(orgId: string, siteId: string, i: number) {
  const [row] = await getTestDb()
    .insert(devices)
    .values({
      orgId,
      siteId,
      agentId: `agent-${orgId}-${i}`,
      hostname: `pio-${orgId.slice(0, 8)}-${i}`,
      osType: 'windows',
      osVersion: '10.0',
      architecture: 'amd64',
      agentVersion: '1.0.0',
      status: 'online',
    })
    .returning({ id: devices.id });
  if (!row) throw new Error('seed: device insert returned no row');
  return row.id;
}

async function seedOutcome(orgId: string, deviceId: string, createdAt: Date) {
  const commandId = randomUUID();
  const [row] = await getTestDb()
    .insert(patchInstallOutcomes)
    .values({
      orgId,
      deviceId,
      kind: 'install',
      commandId,
      reportedByCommandId: commandId,
      source: 'winget',
      packageId: 'Zoom.Zoom',
      outcome: 'missing',
      bound: true,
      createdAt,
    })
    .returning({ id: patchInstallOutcomes.id });
  if (!row) throw new Error('seed: outcome insert returned no row');
  return row.id;
}

async function seedBroken(
  orgId: string,
  deviceId: string,
  openedOutcomeId: string,
  status: 'open' | 'recovered',
  closedAt: Date | null,
) {
  const [row] = await getTestDb()
    .insert(deviceBrokenInstalls)
    .values({
      orgId,
      deviceId,
      source: 'winget',
      packageId: 'Zoom.Zoom',
      status,
      openedOutcomeId,
      openedAt: OLD,
      closedAt,
    })
    .returning({ id: deviceBrokenInstalls.id });
  if (!row) throw new Error('seed: broken-install insert returned no row');
  return row.id;
}

/** Ids of `table` rows the target's `where` makes eligible, narrowed to this test's rows. */
async function eligible(table: 'patch_install_outcomes' | 'device_broken_installs', where: SQL, ids: string[]) {
  const rows = await withSystemDbAccessContext(() =>
    db.execute(sql`SELECT id FROM ${sql.identifier(table)} WHERE (${where}) AND id IN ${ids}`),
  );
  return (rows as unknown as Array<{ id: string }>).map((r) => r.id).sort();
}

describe('install outcome retention and hasBrokenInstall — real Postgres (#14129)', () => {
  it('keeps outcome rows a broken-install record names, open records, and recent rows', async () => {
    const partner = await createPartner();
    const org = await createOrganization({ partnerId: partner.id });
    const site = await createSite({ orgId: org.id });
    const device = await seedDevice(org.id, site.id, 0);

    const oldFree = await seedOutcome(org.id, device, OLD);
    const oldPinnedOpen = await seedOutcome(org.id, device, OLD);
    const oldPinnedClosed = await seedOutcome(org.id, device, OLD);
    const recent = await seedOutcome(org.id, device, new Date());
    const outcomeIds = [oldFree, oldPinnedOpen, oldPinnedClosed, recent];

    const openRecord = await seedBroken(org.id, device, oldPinnedOpen, 'open', null);
    const closedOld = await seedBroken(org.id, device, oldPinnedClosed, 'recovered', OLD);
    const brokenIds = [openRecord, closedOld];

    // Only the unreferenced old outcome is eligible.
    expect(await eligible('patch_install_outcomes', PATCH_INSTALL_OUTCOME_RETENTION_TARGET.where(CUTOFF, NOW), outcomeIds))
      .toEqual([oldFree]);
    // Only the record closed before the window is eligible; the open one never is.
    expect(await eligible('device_broken_installs', DEVICE_BROKEN_INSTALL_RETENTION_TARGET.where(CUTOFF, NOW), brokenIds))
      .toEqual([closedOld]);

    // Once the closed record is gone (deleted after the outcomes target in a run), the outcome it
    // pinned becomes eligible on the next run.
    await getTestDb().delete(deviceBrokenInstalls).where(inArray(deviceBrokenInstalls.id, [closedOld]));
    expect(await eligible('patch_install_outcomes', PATCH_INSTALL_OUTCOME_RETENTION_TARGET.where(CUTOFF, NOW), outcomeIds))
      .toEqual([oldFree, oldPinnedClosed].sort());
  });

  it('hasBrokenInstall matches only a device with an open record', async () => {
    const partner = await createPartner();
    const org = await createOrganization({ partnerId: partner.id });
    const site = await createSite({ orgId: org.id });
    const withOpen = await seedDevice(org.id, site.id, 0);
    const withClosed = await seedDevice(org.id, site.id, 1);
    const withNone = await seedDevice(org.id, site.id, 2);

    await seedBroken(org.id, withOpen, await seedOutcome(org.id, withOpen, new Date()), 'open', null);
    await seedBroken(org.id, withClosed, await seedOutcome(org.id, withClosed, new Date()), 'recovered', new Date());

    const run = (value: 'yes' | 'no', operator: 'equals' | 'notEquals' = 'equals') =>
      withSystemDbAccessContext(() =>
        evaluateFilter(
          { operator: 'AND', conditions: [{ field: 'hasBrokenInstall', operator, value }] },
          { orgId: org.id },
        ),
      ).then((r) => [...r.deviceIds].sort());

    expect(await run('yes')).toEqual([withOpen]);
    expect(await run('no')).toEqual([withClosed, withNone].sort());
    expect(await run('yes', 'notEquals')).toEqual([withClosed, withNone].sort());
  });
});
