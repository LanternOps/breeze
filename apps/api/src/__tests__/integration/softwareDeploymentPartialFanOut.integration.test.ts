/**
 * The fan-out of a software deployment for a part of its devices, for a caller
 * that keeps one transaction open around it: an error at one device undoes the
 * command, the restore point and the row of that device and nothing else, and
 * the caller is told which device it was.
 *
 * Real Postgres and Redis. The errors are real errors of the database, raised
 * in the transaction of the device.
 *
 * Run (needs `pnpm test-stack up`):
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts \
 *     src/__tests__/integration/softwareDeploymentPartialFanOut.integration.test.ts
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** Where a test can fail a device: each one runs after the real work of that step. */
type Step = 'the decision on a restore point' | 'the command' | 'the restore point';
const hooks = vi.hoisted(() => ({
  after: undefined as ((step: string, deviceId: string) => Promise<void>) | undefined,
}));
vi.mock('../../services/dispatchDeviceCommand', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/dispatchDeviceCommand')>();
  return {
    ...actual,
    dispatchDeviceCommand: async (...args: Parameters<typeof actual.dispatchDeviceCommand>) => {
      const answer = await actual.dispatchDeviceCommand(...args);
      await hooks.after?.('the command', args[0].deviceId);
      return answer;
    },
  };
});
vi.mock('../../services/restorePointRequest', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/restorePointRequest')>();
  return {
    ...actual,
    resolveRestorePointRequest: async (...args: Parameters<typeof actual.resolveRestorePointRequest>) => {
      const answer = await actual.resolveRestorePointRequest(...args);
      await hooks.after?.('the decision on a restore point', args[0].deviceId);
      return answer;
    },
    recordRestorePointRequest: async (...args: Parameters<typeof actual.recordRestorePointRequest>) => {
      await actual.recordRestorePointRequest(...args);
      await hooks.after?.('the restore point', args[1].deviceId);
    },
  };
});
vi.mock('../../services/softwareDownloadPolicy', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/softwareDownloadPolicy')>();
  return {
    ...actual,
    getEffectiveSoftwareDownloadPolicy: async (...args: Parameters<typeof actual.getEffectiveSoftwareDownloadPolicy>) => {
      await hooks.after?.('the download policy', args[1]!);
      return actual.getEffectiveSoftwareDownloadPolicy(...args);
    },
  };
});
/** The last step of the dispatch before it calls the queue. */
vi.mock('../../services/restartBitLocker', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/restartBitLocker')>();
  return {
    ...actual,
    decideRestartBitLocker: async (...args: Parameters<typeof actual.decideRestartBitLocker>) => {
      await hooks.after?.('the checks of the dispatch', args[0].id);
      return actual.decideRestartBitLocker(...args);
    },
  };
});
const storage = vi.hoisted(() => ({ fault: undefined as Error | undefined }));
vi.mock('../../services/s3Storage', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/s3Storage')>()),
  isS3Configured: () => true,
  getPresignedUrl: async (key: string) => {
    if (storage.fault) throw storage.fault;
    return `https://storage.example.test/${key}?signed`;
  },
}));

import { db, withSystemDbAccessContext } from '../../db';
import {
  auditLogs, configPolicyAssignments, configPolicyFeatureLinks, configurationPolicies, deploymentResults, deviceCommands, devices, organizations,
} from '../../db/schema';
import { deviceRestorePointAttempts } from '../../db/schema/deviceRestorePointAttempts';
import {
  buildAndDispatchSoftwareInstalls, type BuildAndDispatchSoftwareInstallsInput,
} from '../../services/softwareDeployment';
import { TrustDeniedError } from '../../services/partnerTrust.commands';
import { TenantInactiveCommandRefusedError } from '../../services/tenantWorkEligibility';
import { ParkedDeviceCommandRefusedError } from '../../services/unassignedPool/deliveryEligibility';
import {
  createPolicyWindowDeployment, seedWindowOrganizations, type PolicyWindowRow, type WindowOrganization,
} from './policyWindowDeployment.fixtures';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);
const MINUTE = 60_000;

const METHODS = {
  'package manager': {
    installMethod: { id: randomUUID(), catalogId: randomUUID(), platform: 'windows', kind: 'winget', packageId: 'Vendor.App' },
  },
  installer: {
    versionRecord: {
      downloadUrl: 'https://downloads.example.test/package.exe', s3Key: null, checksum: 'a'.repeat(64),
      originalFileName: 'package.exe', fileType: 'exe', silentInstallArgs: '/S', version: '1.0.0',
    },
  },
} satisfies Record<string, Partial<BuildAndDispatchSoftwareInstallsInput>>;
type MethodName = keyof typeof METHODS;
const METHOD_NAMES = Object.keys(METHODS) as MethodName[];

let org: WindowOrganization;
let errors: ReturnType<typeof vi.spyOn>;

beforeEach(async () => {
  if (!process.env.DATABASE_URL) return;
  ({ first: org } = await seedWindowOrganizations());
  // Every install of this organization asks for a restore point.
  const pg = getTestDb();
  const [policy] = await pg.insert(configurationPolicies)
    .values({ orgId: org.orgId, name: 'System Protection', status: 'active' }).returning();
  await pg.insert(configPolicyFeatureLinks).values({
    configPolicyId: policy!.id, featureType: 'system_protection',
    inlineSettings: { beforePatching: true, beforeScripts: true, beforeSoftwareInstall: true, labelPrefix: 'Breeze' },
  });
  await pg.insert(configPolicyAssignments)
    .values({ configPolicyId: policy!.id, level: 'organization', targetId: org.orgId, priority: 0 });
  errors = vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  hooks.after = undefined;
  storage.fault = undefined;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

type Deployment = { deploymentId: string; rows: PolicyWindowRow[]; ids: string[] };
async function waiting(count: number): Promise<Deployment> {
  const { deploymentId, rows } = await createPolicyWindowDeployment({ org, rows: Array.from({ length: count }, () => 'waiting' as const) });
  return { deploymentId, rows, ids: rows.map((row) => row.deviceId) };
}

const deadlines = (ids: string[]) => Object.fromEntries(ids.map((id, i) => [id, new Date(Date.now() + (30 + i) * MINUTE)]));

function input(method: MethodName, { deploymentId, ids }: Pick<Deployment, 'deploymentId' | 'ids'>): BuildAndDispatchSoftwareInstallsInput {
  return {
    ...METHODS[method], deploymentId, orgId: org.orgId, catalogItem: { name: 'window fixture', integrationProvider: null },
    deviceIds: ids, scopeToDeviceIds: ids, deliverByForDevice: deadlines(ids), createdBy: null, markDispatched: false,
    deferDelivery: true, onDeviceError: 'return_to_caller',
  };
}
/** The fan-out in the transaction of its caller, which ends with `then`. */
const fanOut = (given: BuildAndDispatchSoftwareInstallsInput, then?: () => Promise<unknown>) =>
  withSystemDbAccessContext(async () => {
    const result = await buildAndDispatchSoftwareInstalls(given);
    await then?.();
    return result;
  });

const rowOf = async (resultId: string) =>
  (await getTestDb().select().from(deploymentResults).where(eq(deploymentResults.id, resultId)))[0]!;
const commandsOf = (deviceId: string) => getTestDb().select().from(deviceCommands).where(eq(deviceCommands.deviceId, deviceId));
const restorePointsOf = (deviceId: string) =>
  getTestDb().select().from(deviceRestorePointAttempts).where(eq(deviceRestorePointAttempts.deviceId, deviceId));

/** One command with its own deadline, linked to the row, and one restore point that names it. */
async function expectQueued(deployment: Deployment, i: number, given: BuildAndDispatchSoftwareInstallsInput) {
  const deviceId = deployment.ids[i]!;
  const [command, ...more] = await commandsOf(deviceId);
  expect(more).toEqual([]);
  const points = await restorePointsOf(deviceId);
  expect(command).toMatchObject({
    status: 'pending', deliverBy: given.deliverByForDevice![deviceId],
    payload: { deploymentId: deployment.deploymentId, retryCount: 0, restorePoint: { enabled: true, requestId: points[0]!.requestId } },
  });
  expect(points).toEqual([expect.objectContaining({
    deviceCommandId: command!.id, softwareDeploymentId: deployment.deploymentId, orgId: org.orgId, status: 'requested', trigger: 'software_install',
  })]);
  expect(await rowOf(deployment.rows[i]!.resultId)).toMatchObject({ status: 'pending', deviceCommandId: command!.id, errorMessage: null });
}
async function expectNothingQueued(deviceId: string) {
  expect(await commandsOf(deviceId)).toEqual([]);
  expect(await restorePointsOf(deviceId)).toEqual([]);
}
/** A statement that the database refuses, with a value in its error text. */
const failInDatabase = () => db.execute(sql`SELECT ${'value-from-the-database'}::int`);

// ── An error of one device ──────────────────────────────────────────────────

describe('an error of one device', () => {
  const STEPS: Step[] = ['the decision on a restore point', 'the command', 'the restore point'];
  for (const method of METHOD_NAMES) {
    for (const step of STEPS) {
      runDb(`one device whose command cannot be queued does not stop the others, and leaves no command and no restore point (${method}, after ${step})`, async () => {
        const deployment = await waiting(3);
        const [, second] = deployment.ids as [string, string, string];
        const before = await rowOf(deployment.rows[1]!.resultId);
        let reached = 0;
        hooks.after = async (at, deviceId) => {
          if (at !== step || deviceId !== second) return;
          // What is undone below did exist.
          if (step !== 'the decision on a restore point') {
            expect(await db.select().from(deviceCommands).where(eq(deviceCommands.deviceId, second))).toHaveLength(1);
          }
          if (step === 'the restore point') {
            expect(await db.select().from(deviceRestorePointAttempts).where(eq(deviceRestorePointAttempts.deviceId, second))).toHaveLength(1);
          }
          reached += 1;
          await failInDatabase();
        };
        const given = input(method, deployment);
        const resultIds = new Map(deployment.rows.map((row) => [row.deviceId, row.resultId]));
        const result = await fanOut({ ...given, deploymentResultIdsByDevice: resultIds });

        expect(reached).toBe(1);
        expect(result.deviceFailures).toEqual([{ deviceId: second, kind: 'error' }]);
        expect(result.status).toBe('pending');
        expect([...result.dispatchedDeviceIds].sort()).toEqual([deployment.ids[0], deployment.ids[2]].sort());
        expect(result.deviceResults.map((row) => row.deviceId).sort()).toEqual([deployment.ids[0], deployment.ids[2]].sort());
        await expectQueued(deployment, 0, given);
        await expectQueued(deployment, 2, given);
        await expectNothingQueued(second);
        expect(await rowOf(deployment.rows[1]!.resultId)).toEqual(before);
        expect(JSON.stringify(result)).not.toContain('value-from-the-database');
        expect(errors).toHaveBeenCalledWith(expect.stringContaining(second), expect.anything());
      });
    }

    runDb(`the caller can put the device back in the same transaction (${method})`, async () => {
      const deployment = await waiting(3);
      const [, second] = deployment.ids;
      const nextCheck = new Date(Date.now() + 5 * MINUTE);
      hooks.after = async (at, deviceId) => { if (at === 'the command' && deviceId === second) await failInDatabase(); };
      const given = input(method, deployment);
      await fanOut(given, () => db.update(deploymentResults).set({ windowNextCheckAt: nextCheck })
        .where(eq(deploymentResults.id, deployment.rows[1]!.resultId)));
      expect(await rowOf(deployment.rows[1]!.resultId)).toMatchObject({ status: 'pending', windowNextCheckAt: nextCheck, deviceCommandId: null });
      await expectQueued(deployment, 0, given);
      await expectQueued(deployment, 2, given);
    });

    runDb(`when every device fails, none is written and the deployment has not failed (${method})`, async () => {
      const deployment = await waiting(3);
      const before = await Promise.all(deployment.rows.map((row) => rowOf(row.resultId)));
      hooks.after = async (at) => { if (at === 'the command') await failInDatabase(); };
      const result = await fanOut(input(method, deployment));
      expect(result).toEqual({
        status: 'pending', dispatchedDeviceIds: [], deviceResults: [],
        deviceFailures: deployment.ids.map((deviceId) => ({ deviceId, kind: 'error' })),
      });
      expect(await Promise.all(deployment.rows.map((row) => rowOf(row.resultId)))).toEqual(before);
      for (const id of deployment.ids) await expectNothingQueued(id);
    });

    runDb(`a device without a deadline is returned and not written (${method})`, async () => {
      const deployment = await waiting(3);
      const [first, second, third] = deployment.ids as [string, string, string];
      const before = await rowOf(deployment.rows[1]!.resultId);
      const result = await fanOut({ ...input(method, deployment), deliverByForDevice: deadlines([first, third]) });
      expect(result.deviceFailures).toEqual([{ deviceId: second, kind: 'error' }]);
      expect(await rowOf(deployment.rows[1]!.resultId)).toEqual(before);
      await expectNothingQueued(second);
    });

    runDb(`without the field the device is failed with its message, as today (${method})`, async () => {
      const deployment = await waiting(3);
      const [, second] = deployment.ids;
      hooks.after = async (at, deviceId) => { if (at === 'the command' && deviceId === second) throw new Error('not queued'); };
      const { onDeviceError: _absent, ...given } = input(method, deployment);
      const result = await fanOut(given);
      expect(result).not.toHaveProperty('deviceFailures');
      expect(await rowOf(deployment.rows[1]!.resultId)).toMatchObject({ status: 'failed', errorMessage: 'not queued' });
      await expectQueued(deployment, 0, given);
      await expectQueued(deployment, 2, given);
    });
  }

  runDb('a download policy that cannot be read returns the device, and is read again for the next one', async () => {
    const deployment = await waiting(3);
    let reads = 0;
    hooks.after = async (at) => { if (at === 'the download policy' && (reads += 1) === 1) await failInDatabase(); };
    const result = await fanOut(input('installer', deployment));
    expect(reads).toBe(2);
    expect(result.deviceFailures).toEqual([{ deviceId: expect.any(String), kind: 'error' }]);
    const returned = result.deviceFailures![0]!.deviceId;
    await expectNothingQueued(returned);
    expect(result.dispatchedDeviceIds.sort()).toEqual(deployment.ids.filter((id) => id !== returned).sort());
  });
});

// ── A refusal ───────────────────────────────────────────────────────────────

describe('a refusal is written, and the caller is told', () => {
  const noRestorePoint = async (deviceId: string) => expectNothingQueued(deviceId);

  for (const method of METHOD_NAMES) {
    runDb(`a refused device ends with its reason beside one with an error (${method})`, async () => {
      const deployment = await waiting(3);
      const [first, second, third] = deployment.ids as [string, string, string];
      await getTestDb().update(devices).set({ status: 'decommissioned' }).where(eq(devices.id, first));
      hooks.after = async (at, deviceId) => { if (at === 'the command' && deviceId === second) await failInDatabase(); };
      const given = input(method, deployment);
      const result = await fanOut(given);
      expect(result.deviceFailures).toEqual([{ deviceId: first, kind: 'refusal' }, { deviceId: second, kind: 'error' }]);
      expect(await rowOf(deployment.rows[0]!.resultId)).toMatchObject({
        status: 'failed', completedAt: expect.any(Date), deviceCommandId: null,
        errorMessage: `software_install dispatch refused for device ${first}: Device is decommissioned, cannot execute command`,
      });
      expect(await rowOf(deployment.rows[1]!.resultId)).toMatchObject({ status: 'pending', errorMessage: null });
      await noRestorePoint(first);
      await expectQueued(deployment, 2, given);
      expect(result.dispatchedDeviceIds).toEqual([third]);
    });

    runDb(`a device of another organization is refused, and its command is never made (${method})`, async () => {
      const deployment = await waiting(2);
      const { second: other } = await seedWindowOrganizations();
      await getTestDb().update(devices).set({ orgId: other.orgId, siteId: other.siteIds[0] }).where(eq(devices.id, deployment.ids[1]!));
      const result = await fanOut(input(method, deployment));
      expect(result.deviceFailures).toEqual([{ deviceId: deployment.ids[1], kind: 'refusal' }]);
      await expectNothingQueued(deployment.ids[1]!);
      expect(await rowOf(deployment.rows[1]!.resultId)).toMatchObject({ status: 'failed' });
    });
  }

  for (const method of METHOD_NAMES) {
    runDb(`when every device is refused the call has failed (${method})`, async () => {
      const deployment = await waiting(2);
      await getTestDb().update(devices).set({ status: 'decommissioned' }).where(eq(devices.orgId, org.orgId));
      const given = input(method, deployment);
      const result = await fanOut(given);
      expect(result).toMatchObject({
        status: 'failed', message: 'Every target device was refused (see each device)', dispatchedDeviceIds: [],
        deviceFailures: deployment.ids.map((deviceId) => ({ deviceId, kind: 'refusal' })),
      });
      expect(result).not.toHaveProperty('deliver');
      // Without the field the status stays as it is today.
      const again = await waiting(1);
      await getTestDb().update(devices).set({ status: 'decommissioned' }).where(eq(devices.id, again.ids[0]!));
      const { onDeviceError: _absent, ...today } = input(method, again);
      expect((await fanOut(today)).status).toBe('pending');
    });

    runDb(`with an error among the refusals the call is still pending (${method})`, async () => {
      const deployment = await waiting(2);
      await getTestDb().update(devices).set({ status: 'decommissioned' }).where(eq(devices.id, deployment.ids[0]!));
      hooks.after = async (at, deviceId) => { if (at === 'the command' && deviceId === deployment.ids[1]) await failInDatabase(); };
      expect(await fanOut(input(method, deployment))).toMatchObject({ status: 'pending', dispatchedDeviceIds: [] });
    });

    runDb(`the queue itself refuses a tenant that became inactive after the checks of the dispatch (${method})`, async () => {
      const deployment = await waiting(1);
      hooks.after = async (at) => {
        if (at === 'the checks of the dispatch') {
          await getTestDb().update(organizations).set({ status: 'suspended' }).where(eq(organizations.id, org.orgId));
        }
      };
      const result = await fanOut(input(method, deployment));
      expect(result.deviceFailures).toEqual([{ deviceId: deployment.ids[0], kind: 'refusal' }]);
      // The text of the queue, not the one of the dispatch, which names the device.
      expect(await rowOf(deployment.rows[0]!.resultId)).toMatchObject({
        status: 'failed', errorMessage: new TenantInactiveCommandRefusedError('', 'software_install').message,
      });
      await expectNothingQueued(deployment.ids[0]!);
    });
  }

  // The queue asks the rules again and throws; the answer can have changed since the seam asked.
  for (const [name, refuse] of [
    ['a tenant that is not active', (id: string) => new TenantInactiveCommandRefusedError(id, 'software_install')],
    ['a device that waits to be assigned', (id: string) => new ParkedDeviceCommandRefusedError(id, 'software_install')],
    ['a partner without trust', (id: string) => new TrustDeniedError('TRUST_PROBATION', 'fixture', id, 'software_install')],
  ] as const) {
    for (const method of METHOD_NAMES) {
      runDb(`a refusal that the queue throws: ${name} (${method})`, async () => {
        const deployment = await waiting(2);
        const refused = deployment.ids[0]!;
        hooks.after = async (at, deviceId) => {
          if (at === 'the decision on a restore point' && deviceId === refused) throw refuse(refused);
        };
        const result = await fanOut(input(method, deployment));
        expect(result.deviceFailures).toEqual([{ deviceId: refused, kind: 'refusal' }]);
        expect(await rowOf(deployment.rows[0]!.resultId)).toMatchObject({ status: 'failed', errorMessage: refuse(refused).message });
        await expectNothingQueued(refused);
      });
    }
  }

  runDb('a device with another system than the package', async () => {
    const deployment = await waiting(2);
    await getTestDb().update(devices).set({ osType: 'macos' }).where(eq(devices.id, deployment.ids[0]!));
    const result = await fanOut(input('package manager', deployment));
    expect(result.deviceFailures).toEqual([{ deviceId: deployment.ids[0], kind: 'refusal' }]);
    expect(await rowOf(deployment.rows[0]!.resultId)).toMatchObject({ status: 'failed', errorMessage: expect.stringContaining('macos') });
  });

  runDb('a device whose agent is too old for the package', async () => {
    const deployment = await waiting(2);
    await getTestDb().update(devices).set({ agentVersion: '0.1.0' }).where(eq(devices.id, deployment.ids[0]!));
    const given = input('installer', deployment);
    const result = await fanOut({ ...given, versionRecord: { ...given.versionRecord!, fileType: 'zip', originalFileName: 'package.zip' } });
    expect(result.deviceFailures).toEqual([{ deviceId: deployment.ids[0], kind: 'refusal' }]);
    expect(await rowOf(deployment.rows[0]!.resultId)).toMatchObject({ status: 'failed', errorMessage: expect.stringContaining('agent_update_required') });
  });

  // One device is refused by the package or its policy, the other one is queued.
  for (const [name, version, device, message] of [
    ['a variable without a value', { silentInstallArgs: '/K={{device.customField.key}}' }, { customFields: {} }, 'Could not resolve installer variable(s)'],
    ['a script for another system', {
      installScriptsEnabled: true, postInstallScript: 'exit 0', supportedOs: ['windows'],
    }, { osType: 'macos' }, 'Install scripts on this version target windows'],
    ['a download that the policy denies', {}, { outboundNetworkPolicyVersion: 0 }, 'agent_'],
  ] as const) {
    runDb(`a device that is refused for ${name}`, async () => {
      vi.stubEnv('MANAGED_SOFTWARE_POLICY_MODE', 'enforce');
      const deployment = await waiting(2);
      await getTestDb().update(devices).set({ outboundNetworkPolicyVersion: 1, customFields: { key: 'value' } }).where(eq(devices.orgId, org.orgId));
      await getTestDb().update(devices).set(device).where(eq(devices.id, deployment.ids[0]!));
      const given = input('installer', deployment);
      const result = await fanOut({ ...given, versionRecord: { ...given.versionRecord!, ...version } });
      expect(result.deviceFailures).toEqual([{ deviceId: deployment.ids[0], kind: 'refusal' }]);
      expect(await rowOf(deployment.rows[0]!.resultId)).toMatchObject({ status: 'failed', errorMessage: expect.stringContaining(message) });
      await expectNothingQueued(deployment.ids[0]!);
      await expectQueued(deployment, 1, given);
    });
  }

  runDb('an organization that is not active', async () => {
    const deployment = await waiting(1);
    await getTestDb().update(organizations).set({ status: 'suspended' }).where(eq(organizations.id, org.orgId));
    const result = await fanOut(input('package manager', deployment));
    expect(result.deviceFailures).toEqual([{ deviceId: deployment.ids[0], kind: 'refusal' }]);
    expect((await rowOf(deployment.rows[0]!.resultId)).status).toBe('failed');
    await expectNothingQueued(deployment.ids[0]!);
  });

  runDb('a refusal that cannot be written is an error', async () => {
    const deployment = await waiting(2);
    await getTestDb().update(devices).set({ agentVersion: '0.1.0' }).where(eq(devices.id, deployment.ids[0]!));
    const given = input('installer', deployment);
    // This connection holds the row, and the transaction of the caller does not wait for it.
    let result!: Awaited<ReturnType<typeof fanOut>>;
    await getTestDb().transaction(async (tx) => {
      await tx.execute(sql`SELECT id FROM deployment_results WHERE id = ${deployment.rows[0]!.resultId}::uuid FOR UPDATE`);
      result = await withSystemDbAccessContext(async () => {
        await db.execute(sql`SELECT set_config('lock_timeout', '200ms', true)`);
        return buildAndDispatchSoftwareInstalls({
          ...given, versionRecord: { ...given.versionRecord!, fileType: 'zip', originalFileName: 'package.zip' },
        });
      });
    });
    expect(result.deviceFailures).toEqual([{ deviceId: deployment.ids[0], kind: 'error' }]);
    expect(await rowOf(deployment.rows[0]!.resultId)).toMatchObject({ status: 'pending', errorMessage: null });
    expect(result.dispatchedDeviceIds).toEqual([deployment.ids[1]]);
  });
});

// ── Every device by itself, also before the loop ────────────────────────────

describe('a refusal counts only when its row was written', () => {
  const moveAway = async (deviceId: string) => {
    const { second: other } = await seedWindowOrganizations();
    await getTestDb().update(devices).set({ orgId: other.orgId, siteId: other.siteIds[0] }).where(eq(devices.id, deviceId));
  };
  const retire = async (deviceId: string) => {
    await getTestDb().update(devices).set({ status: 'decommissioned' }).where(eq(devices.id, deviceId));
  };
  const otherSystem = async (deviceId: string) => {
    await getTestDb().update(devices).set({ osType: 'macos' }).where(eq(devices.id, deviceId));
  };
  const SCRIPT = { versionRecord: { ...METHODS.installer.versionRecord, installScriptsEnabled: true, postInstallScript: 'exit 0', supportedOs: ['windows'] } };
  const VARIABLE = { versionRecord: { ...METHODS.installer.versionRecord, silentInstallArgs: '/K={{device.customField.key}}' } };
  type Change = Partial<BuildAndDispatchSoftwareInstallsInput>;
  // Each way to refuse one device; the second device of the call is healthy.
  const WAYS: Array<[string, MethodName, (deviceId: string) => Promise<void>, Change]> = [
    ['a device that moved', 'package manager', moveAway, {}],
    ['a device that moved', 'installer', moveAway, {}],
    ['a device out of service', 'package manager', retire, {}],
    ['a device out of service', 'installer', retire, {}],
    ['another system', 'package manager', otherSystem, {}],
    ['a script for another system', 'installer', otherSystem, SCRIPT],
    ['a variable without a value', 'installer', async () => {}, VARIABLE],
    ['the download policy', 'installer', async (deviceId) => {
      await getTestDb().update(devices).set({ outboundNetworkPolicyVersion: 0 }).where(eq(devices.id, deviceId));
    }, {}],
  ];

  for (const [name, method, refuse, change] of WAYS) {
    async function start() {
      vi.stubEnv('MANAGED_SOFTWARE_POLICY_MODE', 'enforce');
      const deployment = await waiting(2);
      await getTestDb().update(devices).set({ outboundNetworkPolicyVersion: 1 }).where(eq(devices.orgId, org.orgId));
      await getTestDb().update(devices).set({ customFields: { key: 'value' } }).where(eq(devices.id, deployment.ids[1]!));
      await refuse(deployment.ids[0]!);
      const given = { ...input(method, deployment), ...change, deploymentResultIdsByDevice: new Map(deployment.rows.map((row) => [row.deviceId, row.resultId])) };
      return { deployment, given };
    }
    const expectOnlyTheSecond = async (deployment: Deployment, given: BuildAndDispatchSoftwareInstallsInput, result: Awaited<ReturnType<typeof fanOut>>) => {
      expect(result).toMatchObject({ status: 'pending', dispatchedDeviceIds: [deployment.ids[1]], deviceFailures: [{ deviceId: deployment.ids[0], kind: 'error' }] });
      expect(result.deviceResults.map((row) => row.deviceId)).toEqual([deployment.ids[1]]);
      await expectNothingQueued(deployment.ids[0]!);
      await expectQueued(deployment, 1, given);
    };

    runDb(`a row that is gone: ${name} (${method})`, async () => {
      const { deployment, given } = await start();
      await getTestDb().delete(deploymentResults).where(eq(deploymentResults.id, deployment.rows[0]!.resultId));
      await expectOnlyTheSecond(deployment, given, await fanOut(given));
    });

    runDb(`a row that another connection holds: ${name} (${method})`, async () => {
      const { deployment, given } = await start();
      const before = await rowOf(deployment.rows[0]!.resultId);
      await expectOnlyTheSecond(deployment, given, await whileRowIsHeld(deployment.rows[0]!.resultId, given));
      expect(await rowOf(deployment.rows[0]!.resultId)).toEqual(before);
    });
  }
});

/** The fan-out while another connection holds one row, for which it waits only a moment. */
async function whileRowIsHeld(resultId: string, given: BuildAndDispatchSoftwareInstallsInput) {
  let result!: Awaited<ReturnType<typeof fanOut>>;
  await getTestDb().transaction(async (tx) => {
    await tx.execute(sql`SELECT id FROM deployment_results WHERE id = ${resultId}::uuid FOR UPDATE`);
    result = await withSystemDbAccessContext(async () => {
      await db.execute(sql`SELECT set_config('lock_timeout', '200ms', true)`);
      return buildAndDispatchSoftwareInstalls(given);
    });
  });
  return result;
}

// ── Only the devices of the call ────────────────────────────────────────────

describe('a failure before the loop leaves the other devices of the deployment alone', () => {
  const NO_FILE = { versionRecord: { ...METHODS.installer.versionRecord, downloadUrl: null } };

  for (const [name, change] of [
    ['with scopeToDeviceIds', {}],
    ['with the devices alone', { scopeToDeviceIds: undefined }],
  ] as const) {
    runDb(`no installer, ${name}`, async () => {
      const deployment = await waiting(3);
      const part = deployment.ids.slice(0, 1);
      const before = await Promise.all(deployment.rows.slice(1).map((row) => rowOf(row.resultId)));
      const result = await fanOut({ ...input('installer', { ...deployment, ids: part }), ...NO_FILE, ...change });
      expect(result).toMatchObject({ status: 'failed', deviceFailures: [{ deviceId: part[0], kind: 'refusal' }] });
      expect(await rowOf(deployment.rows[0]!.resultId)).toMatchObject({ status: 'failed', errorMessage: expect.stringContaining('No installer available') });
      expect(await Promise.all(deployment.rows.slice(1).map((row) => rowOf(row.resultId)))).toEqual(before);
    });
  }

  for (const [name, change] of [
    ['no installer', NO_FILE],
    ['an EDR package that has no installer', { catalogItem: { name: 'window fixture', integrationProvider: 'not-a-provider' } }],
  ] as const) {
    runDb(`${name}: a row that cannot be written is an error, and the others are written`, async () => {
      const deployment = await waiting(3);
      const given = { ...input('installer', deployment), ...change };
      await getTestDb().delete(deploymentResults).where(eq(deploymentResults.id, deployment.rows[0]!.resultId));
      const before = await rowOf(deployment.rows[1]!.resultId);
      const result = await whileRowIsHeld(deployment.rows[1]!.resultId, given);
      expect(result).toEqual({
        status: 'pending', dispatchedDeviceIds: [], deviceResults: [],
        deviceFailures: [
          { deviceId: deployment.ids[0], kind: 'error' }, { deviceId: deployment.ids[1], kind: 'error' }, { deviceId: deployment.ids[2], kind: 'refusal' },
        ],
      });
      expect(await rowOf(deployment.rows[1]!.resultId)).toEqual(before);
      expect((await rowOf(deployment.rows[2]!.resultId)).status).toBe('failed');
    });
  }

  const UPLOADED = { versionRecord: { ...NO_FILE.versionRecord, s3Key: 'packages/package.exe' } };
  runDb('a storage that does not answer returns every device and writes nothing', async () => {
    const deployment = await waiting(2);
    const before = await Promise.all(deployment.rows.map((row) => rowOf(row.resultId)));
    storage.fault = Object.assign(new Error('connect ETIMEDOUT'), { name: 'TimeoutError' });
    expect(await fanOut({ ...input('installer', deployment), ...UPLOADED })).toEqual({
      status: 'pending', dispatchedDeviceIds: [], deviceResults: [],
      deviceFailures: deployment.ids.map((deviceId) => ({ deviceId, kind: 'error' })),
    });
    expect(await Promise.all(deployment.rows.map((row) => rowOf(row.resultId)))).toEqual(before);
  });

  runDb('a storage that does not answer, without the field, ends the rows as today', async () => {
    const deployment = await waiting(1);
    storage.fault = Object.assign(new Error('connect ETIMEDOUT'), { name: 'TimeoutError' });
    const { onDeviceError: _absent, ...given } = input('installer', deployment);
    expect(await fanOut({ ...given, ...UPLOADED })).toMatchObject({ status: 'failed', message: 'No installer available for this version' });
    expect((await rowOf(deployment.rows[0]!.resultId)).status).toBe('failed');
  });

  runDb('a file that is gone from the storage is a refusal', async () => {
    const deployment = await waiting(1);
    storage.fault = Object.assign(new Error('gone'), { name: 'NoSuchKey' });
    const result = await fanOut({ ...input('installer', deployment), ...UPLOADED });
    expect(result.deviceFailures).toEqual([{ deviceId: deployment.ids[0], kind: 'refusal' }]);
    expect((await rowOf(deployment.rows[0]!.resultId)).status).toBe('failed');
  });

  runDb('an EDR package that has no installer', async () => {
    const deployment = await waiting(3);
    const part = deployment.ids.slice(0, 2);
    const before = await rowOf(deployment.rows[2]!.resultId);
    const result = await fanOut({
      ...input('installer', { ...deployment, ids: part }), catalogItem: { name: 'window fixture', integrationProvider: 'not-a-provider' },
    });
    expect(result.deviceFailures).toEqual(part.map((deviceId) => ({ deviceId, kind: 'refusal' })));
    expect((await rowOf(deployment.rows[0]!.resultId)).status).toBe('failed');
    expect(await rowOf(deployment.rows[2]!.resultId)).toEqual(before);
  });
});

// ── The transaction of the caller ───────────────────────────────────────────

describe('the transaction of the caller', () => {
  for (const method of METHOD_NAMES) {
    runDb(`nothing waits for it on a second connection (${method})`, async () => {
      const deployment = await waiting(2);
      const given = input(method, deployment);
      const result = await withSystemDbAccessContext(async () => {
        // A row that another connection writes for this deployment or these devices would wait here for ever.
        await db.execute(sql`SELECT id FROM software_deployments WHERE id = ${deployment.deploymentId}::uuid FOR UPDATE`);
        await db.execute(sql`SELECT id FROM devices WHERE org_id = ${org.orgId}::uuid ORDER BY id FOR UPDATE`);
        return buildAndDispatchSoftwareInstalls(given);
      });
      expect(result.deviceFailures).toEqual([]);
      await expectQueued(deployment, 0, given);
      await expectQueued(deployment, 1, given);
    }, 15_000);

    runDb(`a device that came back leaves no audit entry, the others one each (${method})`, async () => {
      const deployment = await waiting(3);
      hooks.after = async (at, deviceId) => { if (at === 'the command' && deviceId === deployment.ids[1]) await failInDatabase(); };
      await fanOut(input(method, deployment));
      const audited = async () => (await getTestDb().select().from(auditLogs).where(eq(auditLogs.action, 'agent.command.software_install')))
        .map((entry) => entry.resourceId).sort();
      const wanted = [deployment.ids[0], deployment.ids[2]].sort();
      await expect.poll(async () => (await audited()).filter((id) => wanted.includes(id!)).length, { timeout: 5_000 }).toBe(2);
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(await audited()).toEqual(wanted);
    });

    runDb(`when it is rolled back, no command and no restore point is left (${method})`, async () => {
      const deployment = await waiting(2);
      const before = await Promise.all(deployment.rows.map((row) => rowOf(row.resultId)));
      await expect(fanOut(input(method, deployment), () => Promise.reject(new Error('rolled back')))).rejects.toThrow('rolled back');
      for (const id of deployment.ids) await expectNothingQueued(id);
      expect(await Promise.all(deployment.rows.map((row) => rowOf(row.resultId)))).toEqual(before);
    });

    runDb(`deliver() pushes only the devices that were queued (${method})`, async () => {
      const deployment = await waiting(3);
      await getTestDb().update(devices).set({ status: 'online' }).where(eq(devices.orgId, org.orgId));
      hooks.after = async (at, deviceId) => { if (at === 'the command' && deviceId === deployment.ids[1]) await failInDatabase(); };
      const result = await fanOut(input(method, deployment));
      // Nothing was tried before the commit: a tried push leaves a note.
      for (const i of [0, 2]) expect((await commandsOf(deployment.ids[i]!))[0]).toMatchObject({ status: 'pending', result: null });
      // No agent is connected, so each push finds nobody and gives its command back.
      expect(await result.deliver!()).toEqual({ deliveredDeviceIds: [] });
      for (const i of [0, 2]) expect((await commandsOf(deployment.ids[i]!))[0]).toMatchObject({ status: 'pending', result: { sentOnce: true } });
      await expectNothingQueued(deployment.ids[1]!);
    });

    runDb(`a push before the commit, or no transaction at all, is refused before anything is written (${method})`, async () => {
      const deployment = await waiting(1);
      const before = await rowOf(deployment.rows[0]!.resultId);
      await expect(fanOut({ ...input(method, deployment), deferDelivery: false })).rejects.toThrow('deferDelivery');
      await expect(buildAndDispatchSoftwareInstalls(input(method, deployment))).rejects.toThrow('must run inside');
      await expectNothingQueued(deployment.ids[0]!);
      expect(await rowOf(deployment.rows[0]!.resultId)).toEqual(before);
    });
  }
});
