/**
 * The two reads around a write that say which facts it changed
 * (`services/deviceFacts/changes.ts`), against real Postgres as `breeze_app`:
 * the values are the ones the device list shows, a read inside the writer's
 * transaction sees the write, and a caller reads only devices it can see.
 *
 * Run:
 *   pnpm test-stack up
 *   npx vitest run --config vitest.integration.config.ts src/__tests__/integration/deviceFactValues.integration.test.ts
 */
import './setup';
import { describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { DEVICE_FACTS, type DeviceFactFamily } from '@breeze/shared';
import { db, withDbAccessContext, withDbTransaction, type DbAccessContext } from '../../db';
import { onedriveDeviceState } from '../../db/schema';
import { upsertSecurityStatusForDevice } from '../../routes/agents/helpers';
import { changedFactFields, readFactValues } from '../../services/deviceFacts/changes';
import { DEVICE_LIST_PROJECTIONS } from '../../services/deviceListQuery/projections';
import { insertDevices, listQuery, partnerCaller, seedTwoPartners } from './deviceListQuery.fixtures';

const runDb = it.runIf(!!process.env.DATABASE_URL);

const orgContext = (orgId: string): DbAccessContext =>
  ({ scope: 'organization', orgId, accessibleOrgIds: [orgId], accessiblePartnerIds: [], userId: null });

const keysOf = (family: DeviceFactFamily) => DEVICE_FACTS[family].fields.map((field) => field.key);

/** Every fact of the family, read the way a writer does. */
function readAll(family: DeviceFactFamily, deviceId: string) {
  const projection = DEVICE_LIST_PROJECTIONS[DEVICE_FACTS[family].projection]!;
  return readFactValues(projection, keysOf(family).map((key) => key.slice(projection.name.length + 1)), deviceId);
}

/** Runs `write` between two reads, all in one savepoint of the caller's transaction. */
const changedBy = (family: DeviceFactFamily, deviceId: string, write: () => Promise<unknown>) => withDbTransaction(async () => {
  const before = await readAll(family, deviceId);
  await write();
  return changedFactFields(before, await readAll(family, deviceId));
});

/** The device's facts as `POST /devices/query` answers them, by key. */
async function listed(partnerId: string, family: DeviceFactFamily, deviceId: string): Promise<Record<string, unknown>> {
  const caller = await partnerCaller(partnerId);
  const { projection } = DEVICE_FACTS[family];
  const res = await caller.post(listQuery({ include: [{ name: projection }] }));
  expect(res.status).toBe(200);
  const body = await res.json() as { data: Array<{ id: string; projections: Record<string, Record<string, unknown>> }> };
  const values = body.data.find((row) => row.id === deviceId)!.projections[projection]!;
  return Object.fromEntries(keysOf(family).map((key) => [key, values[key.slice(projection.length + 1)]]));
}

describe('device facts read around a write', () => {
  runDb('a security report: the first, an unchanged one and a changed one', async () => {
    const f = await seedTwoPartners();
    const [device] = await insertDevices([{ orgId: f.p1.orgA, siteId: f.p1.siteA1, osType: 'windows' }]);
    const report = {
      provider: 'bitdefender', realTimeProtection: true, encryptionStatus: 'encrypted',
      encryptionDetails: { source: 'bitlocker', volumes: [{ mount: 'C:', protected: true }] },
      localAdminSummary: { adminCount: 2, localAccountCount: 3 },
    } as Parameters<typeof upsertSecurityStatusForDevice>[2];
    const send = (payload: typeof report) => () => upsertSecurityStatusForDevice(device!, f.p1.orgA, payload);

    const changes = await withDbAccessContext(orgContext(f.p1.orgA), async () => ({
      first: await changedBy('security', device!, send(report)),
      same: await changedBy('security', device!, send(report)),
      firewall: await changedBy('security', device!, send({ ...report, firewallEnabled: false })),
      threats: await changedBy('security', device!, send({ ...report, firewallEnabled: false, threatCount: 2 })),
    }));
    // The firewall reading is missing and still named: the device now matches "is unknown".
    expect(changes.first).toEqual(keysOf('security').filter((key) => key !== 'securityStatus.recoveryKeyEscrowed'));
    expect(changes.same).toEqual([]);
    expect(changes.firewall).toEqual(['securityStatus.firewallEnabled']);
    // An unanswered threat is the antivirus status's business too.
    expect(changes.threats).toEqual(['securityStatus.antivirusStatus', 'securityStatus.threatsDetected']);

    const values = await withDbAccessContext(orgContext(f.p1.orgA), () => readAll('security', device!));
    expect(values).toMatchObject({ 'securityStatus.antivirusStatus': 'unprotected', 'securityStatus.threatsDetected': 2 });
    expect(values).toEqual(await listed(f.p1.id, 'security', device!));
  });

  runDb('a OneDrive state: the first, a later one with one change, a field stored as unknown, and its removal', async () => {
    const f = await seedTwoPartners();
    const [device] = await insertDevices([{ orgId: f.p1.orgA, siteId: f.p1.siteA1, osType: 'windows' }]);
    const write = (state: Partial<typeof onedriveDeviceState.$inferInsert>) => () => db.insert(onedriveDeviceState)
      .values({ deviceId: device!, orgId: f.p1.orgA, ...state })
      .onConflictDoUpdate({ target: onedriveDeviceState.deviceId, set: state });
    const at = new Date('2026-12-10T08:00:00.000Z');
    const state = { signedIn: true, kfmFolderStates: { Desktop: 'redirected' }, driftEntries: [], lastReportedAt: at };

    await withDbAccessContext(orgContext(f.p1.orgA), async () => {
      expect(await changedBy('onedrive', device!, write(state))).toEqual(keysOf('onedrive'));
      expect(await changedBy('onedrive', device!, write(state))).toEqual([]);
      expect(await changedBy('onedrive', device!, write({ ...state, driftEntries: [{ libraryId: 'a' }] }))).toEqual(['onedrive.driftCount']);
      expect(await changedBy('onedrive', device!, write({ lastReportedAt: new Date(at.getTime() + 1) }))).toEqual(['onedrive.lastReportedAt']);
    });
    const values = await withDbAccessContext(orgContext(f.p1.orgA), () => readAll('onedrive', device!));
    expect(values).toMatchObject({ 'onedrive.kfmProtected': true, 'onedrive.driftCount': 1, 'onedrive.lastReportedAt': '2026-12-10T08:00:00.001Z' });
    expect(values).toEqual(await listed(f.p1.id, 'onedrive', device!));

    // A folder map over its bound is stored as JSON null: unknown, on a device that did report.
    const unknown = await withDbAccessContext(orgContext(f.p1.orgA), () => changedBy('onedrive', device!, write({ kfmFolderStates: sql`'null'::jsonb` as never })));
    expect(unknown).toEqual(['onedrive.kfmProtected', 'onedrive.kfmFolders', 'onedrive.kfmRedirected']);

    const removed = await withDbAccessContext(orgContext(f.p1.orgA), () => changedBy('onedrive', device!,
      () => db.delete(onedriveDeviceState).where(eq(onedriveDeviceState.deviceId, device!))));
    expect(removed).toEqual(keysOf('onedrive'));
  });

  runDb('a device the caller cannot see has no value', async () => {
    const f = await seedTwoPartners();
    const [device] = await insertDevices([{ orgId: f.p1.orgA, siteId: f.p1.siteA1 }]);
    for (const orgId of [f.p1.orgB, f.p2.orgC]) {
      await withDbAccessContext(orgContext(orgId), async () => {
        expect(await readAll('security', device!)).toEqual({});
        expect(await readAll('onedrive', device!)).toEqual({});
      });
    }
  });
});
