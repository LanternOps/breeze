/**
 * What a software deployment sends today, for every kind of package and every
 * way to schedule it: the payload, who queued it, how long it waits, and what
 * is written on the device's row. None of these callers passes an optional
 * field of the fan-out, so nothing here may change when one is added.
 *
 * Real Postgres and Redis; the devices are offline, so every command stays in
 * the table. Only the storage and the EDR resolver are stubs.
 *
 * Run (needs `pnpm test-stack up`):
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts \
 *     src/__tests__/integration/softwareDeploymentFanOutBaseline.integration.test.ts
 */
import './setup';
import { asc, eq } from 'drizzle-orm';
import { PostgresJsSession } from 'drizzle-orm/postgres-js';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../services/s3Storage', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/s3Storage')>()),
  isS3Configured: () => true,
  getPresignedUrl: async (key: string) => `https://storage.example.test/${key}?signed`,
}));
vi.mock('../../services/edrInstallerResolver', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/edrInstallerResolver')>()),
  resolveEdrInstaller: async () => ({ downloadUrl: 'https://edr.example.test/agent.exe', silentInstallArgs: '/KEY=fixture' }),
}));

import { withSystemDbAccessContext } from '../../db';
import {
  configPolicyAssignments, configPolicyFeatureLinks, configurationPolicies, deploymentResults, deviceCommands, devices, maintenanceWindows, softwareCatalog, softwareDeployments,
  softwareInstallMethods, softwareVersions,
} from '../../db/schema';
import { resetDueCursorForTests, runSoftwareDeploymentSchedulerTick } from '../../jobs/softwareDeploymentScheduler';
import { deliveryTtlMs } from '../../services/commandOfflinePolicy';
import {
  buildAndDispatchSoftwareInstalls, createSoftwareDeployment, type SoftwareInstallFanoutResult,
} from '../../services/softwareDeployment';
import { createDevice, createOrganization, createPartner, createSite, createUser } from './db-utils';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);
const MINUTE = 60_000;

type Version = Partial<typeof softwareVersions.$inferInsert>;
type Method = { platform: string; kind: string; packageId: string };
interface Package {
  name: string;
  version?: Version;
  method?: Method;
  versionMode?: 'latest' | 'exact';
  requestedVersion?: string;
  integrationProvider?: string;
  options?: Record<string, unknown>;
  device?: Partial<typeof devices.$inferInsert>;
  /** The payload without the deployment and the attempt. */
  sends: Record<string, unknown>;
}

const CHECKSUM = 'a'.repeat(64);
const POLICY = { downloadPolicy: { version: 1, approvedPrivateOrigins: [] } };
const installer = { checksum: CHECKSUM, silentInstallArgs: '/S', version: '1.2.3' };

const PACKAGES: Package[] = [
  {
    name: 'an installer with a link',
    version: { ...installer, downloadUrl: 'https://downloads.example.test/app.exe', fileType: 'exe', originalFileName: 'app.exe' },
    sends: {
      ...POLICY, downloadUrl: 'https://downloads.example.test/app.exe', checksum: CHECKSUM, fileName: 'app.exe', fileType: 'exe',
      silentInstallArgs: '/S', softwareName: 'Package', version: '1.2.3', forceReinstall: false,
    },
  },
  {
    name: 'an uploaded installer, with rules, exit codes and a forced install',
    version: {
      ...installer, s3Key: 'packages/app.msi', fileType: 'msi', successExitCodes: [3010],
      detectionRules: [{ type: 'file_exists', path: 'C:\\App\\app.exe' }],
    },
    options: { forceReinstall: true },
    sends: {
      ...POLICY, downloadUrl: 'https://storage.example.test/packages/app.msi?signed', s3Key: 'packages/app.msi', checksum: CHECKSUM,
      fileName: 'package.msi', fileType: 'msi', silentInstallArgs: '/S', softwareName: 'Package', version: '1.2.3',
      detectionRules: [{ type: 'file_exists', path: 'C:\\App\\app.exe' }], successExitCodes: [3010], forceReinstall: true,
    },
  },
  {
    name: 'an installer with variables',
    version: {
      ...installer, downloadUrl: 'https://downloads.example.test/app.exe?host={{device.hostname}}', fileType: 'exe',
      originalFileName: 'app.exe', silentInstallArgs: '/S /HOST={{device.hostname}}',
    },
    device: { hostname: 'baseline-host' },
    sends: {
      ...POLICY, downloadUrl: 'https://downloads.example.test/app.exe?host=baseline-host', checksum: CHECKSUM, fileName: 'app.exe',
      fileType: 'exe', silentInstallArgs: '/S /HOST=baseline-host', softwareName: 'Package', version: '1.2.3', forceReinstall: false,
    },
  },
  {
    name: 'an archive with a script',
    version: {
      ...installer, downloadUrl: 'https://downloads.example.test/app.zip', fileType: 'zip', originalFileName: 'app.zip',
      installScriptsEnabled: true, postInstallScript: 'Write-Output "{{install.dir}}"', supportedOs: ['windows'],
    },
    sends: {
      ...POLICY, downloadUrl: 'https://downloads.example.test/app.zip', checksum: CHECKSUM, fileName: 'app.zip', fileType: 'zip',
      silentInstallArgs: '/S', softwareName: 'Package', version: '1.2.3', forceReinstall: false,
      postInstallScript: { language: 'powershell', content: 'Write-Output "{{install_dir}}"', parameters: {}, timeoutSeconds: 600 },
    },
  },
  {
    name: 'a built-in EDR package',
    version: { ...installer, downloadUrl: 'https://edr.example.test/template', fileType: 'exe', originalFileName: 'agent.exe' },
    integrationProvider: 'huntress',
    sends: {
      ...POLICY, downloadUrl: 'https://edr.example.test/agent.exe', checksum: CHECKSUM, fileName: 'agent.exe', fileType: 'exe',
      silentInstallArgs: '/KEY=fixture', softwareName: 'Package', version: '1.2.3', forceReinstall: false,
    },
  },
  {
    name: 'winget, the latest version',
    method: { platform: 'windows', kind: 'winget', packageId: 'Vendor.App' },
    sends: { installMethod: { kind: 'winget', packageId: 'Vendor.App' }, versionMode: 'latest', softwareName: 'Package', forceReinstall: false },
  },
  {
    name: 'winget, one version',
    method: { platform: 'windows', kind: 'winget', packageId: 'Vendor.App' },
    versionMode: 'exact',
    requestedVersion: '4.5.6',
    options: { forceReinstall: true },
    sends: {
      installMethod: { kind: 'winget', packageId: 'Vendor.App' }, versionMode: 'exact', requestedVersion: '4.5.6',
      softwareName: 'Package', forceReinstall: true,
    },
  },
  {
    name: 'Homebrew',
    method: { platform: 'macos', kind: 'homebrew_cask', packageId: 'app' },
    device: { osType: 'macos' },
    sends: { installMethod: { kind: 'homebrew_cask', packageId: 'app' }, versionMode: 'latest', softwareName: 'Package', forceReinstall: false },
  },
];

let orgId: string;
let userId: string;
let deviceIds: string[];

beforeEach(async () => {
  if (!process.env.DATABASE_URL) return;
  resetDueCursorForTests();
  const partner = await createPartner();
  orgId = (await createOrganization({ partnerId: partner.id })).id;
  const site = await createSite({ orgId });
  userId = (await createUser({ partnerId: partner.id, orgId })).id;
  deviceIds = [(await createDevice({ orgId, siteId: site.id })).id, (await createDevice({ orgId, siteId: site.id })).id];
});

async function seedPackage(pkg: Package) {
  const pg = getTestDb();
  if (pkg.device) await pg.update(devices).set(pkg.device).where(eq(devices.orgId, orgId));
  const [catalogItem] = await pg.insert(softwareCatalog)
    .values({ orgId, name: 'Package', integrationProvider: pkg.integrationProvider ?? null }).returning();
  const [versionRecord] = pkg.version
    ? await pg.insert(softwareVersions).values({ version: '1.2.3', ...pkg.version, catalogId: catalogItem!.id }).returning() : [];
  const [installMethod] = pkg.method
    ? await pg.insert(softwareInstallMethods).values({ ...pkg.method, catalogId: catalogItem!.id }).returning() : [];
  return { catalogItem: catalogItem!, versionRecord, installMethod };
}
type Seeded = Awaited<ReturnType<typeof seedPackage>>;

const create = (pkg: Package, seeded: Seeded, schedule: {
  scheduleType: 'immediate' | 'scheduled' | 'maintenance'; scheduledAt?: Date; maintenanceWindowId?: string;
}) => withSystemDbAccessContext(() => createSoftwareDeployment({
  orgId, deploymentType: 'install', deviceIds, createdBy: userId, options: pkg.options,
  ...(seeded.installMethod ? { installMethodId: seeded.installMethod.id } : { softwareVersionId: seeded.versionRecord!.id }),
  versionMode: pkg.versionMode, requestedVersion: pkg.requestedVersion, ...schedule,
}));

const openWindow = async () => (await getTestDb().insert(maintenanceWindows).values({
  orgId, name: 'Window', startTime: new Date(Date.now() - MINUTE), endTime: new Date(Date.now() + 60 * MINUTE),
  targetType: 'all', status: 'scheduled',
}).returning({ id: maintenanceWindows.id }))[0]!.id;

/** Each way to start a deployment. The answer is the deployment and the attempt that it sends. */
const SCHEDULES: Record<string, (pkg: Package, seeded: Seeded) => Promise<{ deploymentId: string; attempt: number; result?: SoftwareInstallFanoutResult }>> = {
  immediate: async (pkg, seeded) => {
    const result = await create(pkg, seeded, { scheduleType: 'immediate' });
    return { deploymentId: result.deploymentId, attempt: 0 };
  },
  scheduled: async (pkg, seeded) => {
    const { deploymentId } = await create(pkg, seeded, { scheduleType: 'scheduled', scheduledAt: new Date(Date.now() - MINUTE) });
    expect(await runSoftwareDeploymentSchedulerTick()).toMatchObject({ claimed: 1, errors: 0 });
    return { deploymentId, attempt: 0 };
  },
  maintenance: async (pkg, seeded) => {
    const { deploymentId } = await create(pkg, seeded, { scheduleType: 'maintenance', maintenanceWindowId: await openWindow() });
    expect(await runSoftwareDeploymentSchedulerTick()).toMatchObject({ claimed: 1, errors: 0 });
    return { deploymentId, attempt: 0 };
  },
  maintenance_window: async (pkg, seeded) => {
    const { deploymentId } = await create(pkg, seeded, { scheduleType: 'maintenance', maintenanceWindowId: await openWindow() });
    await getTestDb().update(softwareDeployments).set({ scheduleType: 'maintenance_window' }).where(eq(softwareDeployments.id, deploymentId));
    expect(await runSoftwareDeploymentSchedulerTick()).toMatchObject({ claimed: 1, errors: 0 });
    return { deploymentId, attempt: 0 };
  },
  // As `softwareDeploymentLifecycle.ts` calls it.
  'a retry': async (pkg, seeded) => {
    const { deploymentId } = await create(pkg, seeded, { scheduleType: 'scheduled', scheduledAt: new Date(Date.now() + 60 * MINUTE) });
    const result = await withSystemDbAccessContext(() => buildAndDispatchSoftwareInstalls({
      deploymentId, orgId, versionRecord: seeded.versionRecord, installMethod: seeded.installMethod, catalogItem: seeded.catalogItem,
      versionMode: pkg.versionMode, requestedVersion: pkg.requestedVersion, deviceIds, scopeToDeviceIds: deviceIds,
      options: pkg.options ?? null, createdBy: userId, markDispatched: false, deferDelivery: true,
      deviceRetryCounts: Object.fromEntries(deviceIds.map((id) => [id, 2])),
    }));
    return { deploymentId, attempt: 2, result };
  },
};

describe('what a software deployment sends today', () => {
  for (const pkg of PACKAGES) {
    for (const [schedule, start] of Object.entries(SCHEDULES)) {
      runDb(`${pkg.name}: ${schedule}`, async () => {
        const seeded = await seedPackage(pkg);
        const from = Date.now();
        const { deploymentId, attempt, result } = await start(pkg, seeded);
        const until = Date.now();

        const commands = await getTestDb().select().from(deviceCommands).orderBy(asc(deviceCommands.deviceId));
        expect(commands.map((command) => command.deviceId)).toEqual([...deviceIds].sort());
        for (const command of commands) {
          expect(command.payload).toEqual({ deploymentId, retryCount: attempt, ...pkg.sends });
          expect(command).toMatchObject({
            type: 'software_install', status: 'pending', createdBy: userId, submittedOrgId: orgId, executedAt: null, result: null,
          });
          expect(command.deliverBy!.getTime() - deliveryTtlMs('standard')).toBeGreaterThanOrEqual(from);
          expect(command.deliverBy!.getTime() - deliveryTtlMs('standard')).toBeLessThanOrEqual(until);
        }

        const rows = await getTestDb().select().from(deploymentResults)
          .where(eq(deploymentResults.deploymentId, deploymentId)).orderBy(asc(deploymentResults.deviceId));
        expect(rows).toHaveLength(2);
        rows.forEach((row, i) => expect(row).toMatchObject({
          deviceCommandId: commands[i]!.id, status: 'pending', errorMessage: null, completedAt: null, dispatchedAt: null, windowNextCheckAt: null,
        }));
        if (result) expect(result).toEqual({ status: 'pending', dispatchedDeviceIds: expect.arrayContaining(deviceIds), deviceResults: [] });
      });
    }
  }
});

describe('the order of the writes for one device today', () => {
  const WITH_COMMAND = [
    'insert device_restore_point_attempts', 'insert device_commands', 'update deployment_results', 'update device_restore_point_attempts',
  ];
  const CREATED = ['insert software_deployments', 'insert deployment_results'];
  for (const pkg of [PACKAGES[0]!, PACKAGES[5]!]) {
    for (const [schedule, writes] of [
      ['immediate', [...CREATED, 'update software_deployments', ...WITH_COMMAND]],
      ['scheduled', [...CREATED, 'update software_deployments', ...WITH_COMMAND]],
      // The attempt was raised by the caller; the fan-out marks nothing on the deployment.
      ['a retry', [...CREATED, ...WITH_COMMAND]],
    ] as const) {
      runDb(`${pkg.name}: ${schedule}`, async () => {
        deviceIds = deviceIds.slice(0, 1);
        const pg = getTestDb();
        const [policy] = await pg.insert(configurationPolicies).values({ orgId, name: 'System Protection', status: 'active' }).returning();
        await pg.insert(configPolicyFeatureLinks).values({
          configPolicyId: policy!.id, featureType: 'system_protection',
          inlineSettings: { beforePatching: true, beforeScripts: true, beforeSoftwareInstall: true, labelPrefix: 'Breeze' },
        });
        await pg.insert(configPolicyAssignments).values({ configPolicyId: policy!.id, level: 'organization', targetId: orgId, priority: 0 });
        const seeded = await seedPackage(pkg);

        // Every statement of every connection of this process passes here just before it is sent.
        const seen: string[] = [];
        const original = PostgresJsSession.prototype.prepareQuery;
        vi.spyOn(PostgresJsSession.prototype, 'prepareQuery').mockImplementation(function (this: unknown, ...args: unknown[]) {
          const write = /^\s*(insert into|update|delete from) "(\w+)"/i.exec((args[0] as { sql: string }).sql);
          // The audit entry is written beside the others, at no fixed moment.
          if (write && write[2] !== 'audit_logs') seen.push(`${write[1]!.split(' ')[0]!.toLowerCase()} ${write[2]}`);
          return (original as (...given: unknown[]) => unknown).apply(this, args) as never;
        });
        try {
          await SCHEDULES[schedule]!(pkg, seeded);
        } finally {
          vi.restoreAllMocks();
        }
        expect(seen).toEqual(writes);
      });
    }
  }
});

describe('a device that gets no command today', () => {
  runDb('fails with its reason, and the others go on', async () => {
    const pkg = PACKAGES[0]!;
    const seeded = await seedPackage(pkg);
    const [retired, other] = deviceIds as [string, string];
    await getTestDb().update(devices).set({ status: 'decommissioned' }).where(eq(devices.id, retired));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const result = await create(pkg, seeded, { scheduleType: 'immediate' });
    vi.restoreAllMocks();

    const message = `software_install dispatch refused for device ${retired}: Device is decommissioned, cannot execute command`;
    const rows = new Map((await getTestDb().select().from(deploymentResults)).map((row) => [row.deviceId, row]));
    expect(rows.get(retired)).toMatchObject({ status: 'failed', errorMessage: message, deviceCommandId: null });
    expect(rows.get(other)).toMatchObject({ status: 'pending', errorMessage: null });
    expect(Object.keys(result).sort()).toEqual(['deployment', 'deploymentId', 'deviceResults', 'dispatchedDeviceIds', 'status']);
    expect(result.dispatchedDeviceIds).toEqual([other]);
    expect(result.deviceResults).toEqual(expect.arrayContaining([
      { deviceId: retired, deploymentResultId: rows.get(retired)!.id, status: 'failed', deviceCommandId: null, message, refusalCode: 'device_decommissioned' },
      { deviceId: other, deploymentResultId: rows.get(other)!.id, status: 'queued', deviceCommandId: rows.get(other)!.deviceCommandId },
    ]));
  });

  runDb('a failure before the devices ends every row of the deployment', async () => {
    const pkg: Package = { ...PACKAGES[0]!, version: { version: '1.2.3', downloadUrl: null, s3Key: null } };
    const result = await create(pkg, await seedPackage(pkg), { scheduleType: 'immediate' });
    expect(result).toMatchObject({ status: 'failed', message: 'No installer available for this version', dispatchedDeviceIds: [] });
    const rows = await getTestDb().select().from(deploymentResults);
    expect(rows.map((row) => row.status)).toEqual(['failed', 'failed']);
  });
});
