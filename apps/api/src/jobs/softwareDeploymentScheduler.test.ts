import { beforeEach, describe, expect, it, vi } from 'vitest';

const {
  selectMock,
  updateMock,
  buildAndDispatchMock,
  captureExceptionMock,
  noteFeatureSupportMock,
  runPolicyWindowStepMock,
  softwareDeploymentsTable,
  deploymentResultsTable,
  maintenanceWindowsTable,
  softwareVersionsTable,
  softwareCatalogTable,
  softwareInstallMethodsTable,
} = vi.hoisted(() => ({
  selectMock: vi.fn(),
  updateMock: vi.fn(),
  buildAndDispatchMock: vi.fn(),
  captureExceptionMock: vi.fn(),
  noteFeatureSupportMock: vi.fn(),
  runPolicyWindowStepMock: vi.fn(),
  softwareDeploymentsTable: {
    id: 'software_deployments.id',
    orgId: 'software_deployments.org_id',
    softwareVersionId: 'software_deployments.software_version_id',
    deploymentType: 'software_deployments.deployment_type',
    scheduleType: 'software_deployments.schedule_type',
    scheduledAt: 'software_deployments.scheduled_at',
    maintenanceWindowId: 'software_deployments.maintenance_window_id',
    options: 'software_deployments.options',
    dependencyFingerprint: 'software_deployments.dependency_fingerprint',
    createdBy: 'software_deployments.created_by',
    dispatchedAt: 'software_deployments.dispatched_at',
  },
  deploymentResultsTable: {
    id: 'deployment_results.id',
    deploymentId: 'deployment_results.deployment_id',
    deviceId: 'deployment_results.device_id',
    status: 'deployment_results.status',
    errorMessage: 'deployment_results.error_message',
    completedAt: 'deployment_results.completed_at',
  },
  maintenanceWindowsTable: {
    id: 'maintenance_windows.id',
    orgId: 'maintenance_windows.org_id',
    status: 'maintenance_windows.status',
    startTime: 'maintenance_windows.start_time',
    endTime: 'maintenance_windows.end_time',
  },
  softwareVersionsTable: {
    id: 'software_versions.id',
    catalogId: 'software_versions.catalog_id',
  },
  softwareCatalogTable: {
    id: 'software_catalog.id',
    name: 'software_catalog.name',
    integrationProvider: 'software_catalog.integration_provider',
  },
  softwareInstallMethodsTable: {
    id: 'software_install_methods.id',
    catalogId: 'software_install_methods.catalog_id',
    platform: 'software_install_methods.platform',
    kind: 'software_install_methods.kind',
    packageId: 'software_install_methods.package_id',
  },
}));

vi.mock('bullmq', () => ({
  Queue: class {},
  Worker: class {},
  Job: class {},
}));

// db mock: chainable select/update + a pass-through system context so the tick
// runs without a real Postgres RLS context (follows staleCommandReaper.test.ts).
vi.mock('../db', () => ({
  db: {
    select: (...args: unknown[]) => selectMock(...(args as [])),
    update: (...args: unknown[]) => updateMock(...(args as [])),
  },
  withSystemDbAccessContext: <T>(fn: () => Promise<T>) => fn(),
}));

vi.mock('../db/schema', () => ({
  softwareDeployments: softwareDeploymentsTable,
  deploymentResults: deploymentResultsTable,
  maintenanceWindows: maintenanceWindowsTable,
  softwareVersions: softwareVersionsTable,
  softwareCatalog: softwareCatalogTable,
  softwareInstallMethods: softwareInstallMethodsTable,
}));

// The step for policy windows has its own tests, on a real database.
vi.mock('./policyWindowStarts', () => ({ runPolicyWindowStep: (...args: unknown[]) => runPolicyWindowStepMock(...args) }));
vi.mock('../services/redis', () => ({
  getBullMQConnection: vi.fn(() => ({ host: 'localhost', port: 6379 })),
}));

vi.mock('../services/sentry', () => ({
  captureException: (...args: unknown[]) => captureExceptionMock(...(args as [])),
}));

// The payload-building fan-out (presign/EDR/variables/detection rules) is
// covered by services/softwareDeployment.test.ts — here we assert the
// scheduler hands it the right deployments and device ids.
vi.mock('../services/softwareDeployment', () => ({
  buildAndDispatchSoftwareInstalls: (...args: unknown[]) => buildAndDispatchMock(...(args as [])),
}));

vi.mock('../services/serverFeatures', () => ({
  noteFeatureSupport: (...args: unknown[]) => noteFeatureSupportMock(...(args as [])),
}));

import {
  isDeploymentDue,
  isMaintenanceWindowOpen,
  resetDueCursorForTests,
  runSoftwareDeploymentSchedulerTick,
  MAX_DEPLOYMENTS_PER_TICK,
  SCHEDULER_INTERVAL_MS,
  type DueDeploymentCandidate,
} from './softwareDeploymentScheduler';
import { MAINTENANCE_SCHEDULE_TYPES } from '../services/softwareDeploymentScheduleTypes';
import { fingerprintSoftwareVersionDependency } from '../services/softwareDependencyIdentity';

// ---------------------------------------------------------------------------
// Chain helpers (staleCommandReaper.test.ts pattern)
// ---------------------------------------------------------------------------

function selectChain(resolvedValue: unknown) {
  const chain: Record<string, any> = {};
  for (const method of ['from', 'innerJoin', 'leftJoin', 'where', 'orderBy', 'limit']) {
    chain[method] = vi.fn(() => Object.assign(Promise.resolve(resolvedValue), chain));
  }
  return Object.assign(Promise.resolve(resolvedValue), chain);
}

/**
 * Update chain supporting both terminal shapes used by the scheduler:
 *   .set().where()             → resolves undefined  (fail-pending-results)
 *   .set().where().returning() → resolves returningRows (conditional claim)
 * Captures .set() payloads into updateSetCalls.
 */
let updateSetCalls: Record<string, unknown>[] = [];
function updChain(returningRows: unknown[] = []) {
  return {
    set: vi.fn((values: Record<string, unknown>) => {
      updateSetCalls.push(values);
      return {
        where: vi.fn(() =>
          Object.assign(Promise.resolve(undefined), {
            returning: vi.fn().mockResolvedValue(returningRows),
          }),
        ),
      };
    }),
  };
}

const MINUTE = 60 * 1000;

function scheduledCandidate(overrides: Partial<DueDeploymentCandidate> = {}): DueDeploymentCandidate {
  return {
    id: 'dep-1',
    orgId: 'org-1',
    softwareVersionId: 'ver-1',
    scheduleType: 'scheduled',
    scheduledAt: new Date(Date.now() - 5 * MINUTE),
    options: null,
    dependencyFingerprint: fingerprintSoftwareVersionDependency(versionRecord, catalogItem),
    createdBy: 'user-1',
    windowStatus: null,
    windowStartTime: null,
    windowEndTime: null,
    ...overrides,
  };
}

function maintenanceCandidate(overrides: Partial<DueDeploymentCandidate> = {}): DueDeploymentCandidate {
  const now = Date.now();
  return {
    id: 'dep-mw',
    orgId: 'org-1',
    softwareVersionId: 'ver-1',
    scheduleType: 'maintenance_window',
    scheduledAt: null,
    options: null,
    dependencyFingerprint: fingerprintSoftwareVersionDependency(versionRecord, catalogItem),
    createdBy: null,
    windowStatus: 'scheduled',
    windowStartTime: new Date(now - 10 * MINUTE),
    windowEndTime: new Date(now + 50 * MINUTE),
    ...overrides,
  };
}

const versionRecord = {
  id: 'ver-1',
  catalogId: 'cat-1',
  version: '1.0.0',
  downloadUrl: 'https://downloads.example.test/app.exe',
  s3Key: null,
  checksum: null,
  originalFileName: 'app.exe',
  fileType: 'exe',
  silentInstallArgs: '/S',
  detectionRules: null,
};
const catalogItem = { id: 'cat-1', name: 'TestApp', integrationProvider: null };

/**
 * Queue the standard per-deployment select sequence AFTER the candidates
 * select: pending results → software version → catalog item.
 */
function queueHappyPathSelects(pendingDeviceIds: string[]) {
  selectMock
    .mockReturnValueOnce(selectChain(pendingDeviceIds.map((deviceId) => ({ deviceId }))))
    .mockReturnValueOnce(selectChain([versionRecord]))
    .mockReturnValueOnce(selectChain([catalogItem]));
}

beforeEach(() => {
  resetDueCursorForTests();
  selectMock.mockReset();
  updateMock.mockReset();
  buildAndDispatchMock.mockReset();
  captureExceptionMock.mockReset();
  noteFeatureSupportMock.mockReset();
  runPolicyWindowStepMock.mockReset();
  updateSetCalls = [];
  buildAndDispatchMock.mockResolvedValue({ status: 'pending', dispatchedDeviceIds: [] });
});

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

describe('scheduler constants', () => {
  it('ticks every 60s with a bounded per-tick claim count', () => {
    expect(SCHEDULER_INTERVAL_MS).toBe(60 * 1000);
    expect(MAX_DEPLOYMENTS_PER_TICK).toBeGreaterThan(0);
  });

  it('accepts both maintenance schedule-type vocabularies', () => {
    expect(MAINTENANCE_SCHEDULE_TYPES).toContain('maintenance_window');
    expect(MAINTENANCE_SCHEDULE_TYPES).toContain('maintenance');
  });
});

// ---------------------------------------------------------------------------
// Dueness / window evaluation (System B interpretation)
// ---------------------------------------------------------------------------

describe('isMaintenanceWindowOpen', () => {
  const now = new Date('2026-07-28T12:00:00Z');

  it('is open while status=scheduled and now is inside [start, end]', () => {
    expect(
      isMaintenanceWindowOpen(
        {
          windowStatus: 'scheduled',
          windowStartTime: new Date('2026-07-28T11:00:00Z'),
          windowEndTime: new Date('2026-07-28T13:00:00Z'),
        },
        now,
      ),
    ).toBe(true);
  });

  it('is closed before the window starts', () => {
    expect(
      isMaintenanceWindowOpen(
        {
          windowStatus: 'scheduled',
          windowStartTime: new Date('2026-07-28T13:00:00Z'),
          windowEndTime: new Date('2026-07-28T14:00:00Z'),
        },
        now,
      ),
    ).toBe(false);
  });

  it('is closed after the window ends', () => {
    expect(
      isMaintenanceWindowOpen(
        {
          windowStatus: 'scheduled',
          windowStartTime: new Date('2026-07-28T09:00:00Z'),
          windowEndTime: new Date('2026-07-28T10:00:00Z'),
        },
        now,
      ),
    ).toBe(false);
  });

  it('is closed for a cancelled/completed window even inside the time range', () => {
    for (const windowStatus of ['cancelled', 'completed', 'active']) {
      expect(
        isMaintenanceWindowOpen(
          {
            windowStatus,
            windowStartTime: new Date('2026-07-28T11:00:00Z'),
            windowEndTime: new Date('2026-07-28T13:00:00Z'),
          },
          now,
        ),
      ).toBe(false);
    }
  });

  it('is closed when the linked window is missing (left-join nulls)', () => {
    expect(
      isMaintenanceWindowOpen(
        { windowStatus: null, windowStartTime: null, windowEndTime: null },
        now,
      ),
    ).toBe(false);
  });
});

describe('isDeploymentDue', () => {
  const now = new Date();

  it('scheduled: due once scheduledAt has passed, not before', () => {
    expect(isDeploymentDue(scheduledCandidate(), now)).toBe(true);
    expect(
      isDeploymentDue(scheduledCandidate({ scheduledAt: new Date(now.getTime() + 5 * MINUTE) }), now),
    ).toBe(false);
    expect(isDeploymentDue(scheduledCandidate({ scheduledAt: null }), now)).toBe(false);
  });

  it('maintenance (both vocabularies): due only while the window is open', () => {
    expect(isDeploymentDue(maintenanceCandidate(), now)).toBe(true);
    expect(
      isDeploymentDue(maintenanceCandidate({ scheduleType: 'maintenance' }), now),
    ).toBe(true);
    expect(
      isDeploymentDue(
        maintenanceCandidate({
          windowStartTime: new Date(now.getTime() + 10 * MINUTE),
          windowEndTime: new Date(now.getTime() + 60 * MINUTE),
        }),
        now,
      ),
    ).toBe(false);
  });

  it('immediate/unknown schedule types are never due', () => {
    expect(isDeploymentDue(scheduledCandidate({ scheduleType: 'immediate' }), now)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Tick behavior
// ---------------------------------------------------------------------------

/** Every string a drizzle SQL fragment carries, in order. */
function sqlStrings(node: unknown, out: string[] = [], seen = new Set<unknown>()): string[] {
  if (typeof node === 'string') {
    out.push(node);
    return out;
  }
  if (node === null || typeof node !== 'object' || seen.has(node)) return out;
  seen.add(node);
  if (Array.isArray(node)) {
    for (const item of node) sqlStrings(item, out, seen);
    return out;
  }
  for (const key of ['queryChunks', 'value']) {
    const child = (node as Record<string, unknown>)[key];
    if (child !== undefined) sqlStrings(child, out, seen);
  }
  return out;
}

describe('the maintenance window a deployment waits for', () => {
  it('is joined only from the deployment\'s own org', async () => {
    const chain = selectChain([]);
    selectMock.mockReturnValueOnce(chain);

    await runSoftwareDeploymentSchedulerTick();

    expect(chain.leftJoin).toHaveBeenCalledTimes(1);
    const [table, on] = chain.leftJoin.mock.calls[0]!;
    expect(table).toBe(maintenanceWindowsTable);
    const parts = sqlStrings(on);
    expect(parts).toContain('maintenance_windows.org_id');
    expect(parts).toContain('software_deployments.org_id');
  });
});

// #13183: the per-tick limit applied before the due check let 200 future
// scheduled rows hide a due one forever. Dueness of a scheduled row is now in
// SQL, ahead of the limit.
describe('which scheduled rows the candidate read returns', () => {
  it('201 future scheduled rows and one due row: the due row is a candidate', async () => {
    const now = Date.now();
    const future = Array.from({ length: 201 }, (_, i) => scheduledCandidate({
      id: `future-${i}`,
      scheduledAt: new Date(now + (i + 1) * MINUTE),
    }));
    const due = scheduledCandidate({ id: 'due-1', scheduledAt: new Date(now - MINUTE) });
    // The fake database applies the scheduled-row predicates the query states
    // (a `scheduled_at <= $now` condition, when present), then the limit, in
    // table order, with the future rows first.
    let limitApplied: number | undefined;
    const chain: Record<string, any> = {};
    let rows: DueDeploymentCandidate[] = [...future, due];
    chain.from = vi.fn(() => chain);
    chain.leftJoin = vi.fn(() => chain);
    chain.where = vi.fn((condition: unknown) => {
      const parts = sqlStrings(condition);
      const at = parts.findIndex((part, i) => part === 'software_deployments.scheduled_at' && parts[i + 1] === ' <= ');
      if (at >= 0) rows = rows.filter((row) => row.scheduledAt !== null && row.scheduledAt.getTime() <= Date.now());
      return chain;
    });
    chain.orderBy = vi.fn(() => chain);
    chain.limit = vi.fn((n: number) => {
      limitApplied = n;
      return Promise.resolve(rows.slice(0, n));
    });
    selectMock.mockReturnValueOnce(chain);
    // The due row: claim, then the standard per-deployment selects.
    updateMock.mockReturnValueOnce(updChain([{ id: 'due-1' }]));
    queueHappyPathSelects(['dev-1']);

    await runSoftwareDeploymentSchedulerTick();

    expect(limitApplied).toBe(MAX_DEPLOYMENTS_PER_TICK);
    expect(buildAndDispatchMock).toHaveBeenCalledTimes(1);
    expect(buildAndDispatchMock.mock.calls[0]![0]).toMatchObject({ deploymentId: 'due-1' });
  });
});

// The window's status and times are conditions of the read too, not only of the
// JS check that runs on what the read returned.
describe('which maintenance rows the candidate read returns', () => {
  it.each<[string, (now: number) => Partial<DueDeploymentCandidate>]>([
    ['has ended', (now) => ({ windowStartTime: new Date(now - 120 * MINUTE), windowEndTime: new Date(now - 60 * MINUTE) })],
    ['is cancelled', () => ({ windowStatus: 'cancelled' })],
    ['has not started', (now) => ({ windowStartTime: new Date(now + 60 * MINUTE), windowEndTime: new Date(now + 120 * MINUTE) })],
    ['is not joined', () => ({ windowStatus: null, windowStartTime: null, windowEndTime: null })],
  ])('returns the due deployment and none whose window %s', async (_label, window) => {
    const now = Date.now();
    let rows: DueDeploymentCandidate[] = [
      ...Array.from({ length: MAX_DEPLOYMENTS_PER_TICK + 1 }, (_, i) =>
        maintenanceCandidate({ id: `not-open-${i}`, ...window(now) })),
      maintenanceCandidate({ id: 'dep-mw' }),
    ];
    // The fake database applies each window condition only when the query states it.
    const chain: Record<string, any> = {};
    for (const method of ['from', 'leftJoin', 'orderBy']) chain[method] = vi.fn(() => chain);
    chain.where = vi.fn((condition: unknown) => {
      const parts = sqlStrings(condition);
      const states = (column: string, operator: string) =>
        parts.some((part, i) => part === column && parts[i + 1] === operator);
      if (states('maintenance_windows.status', ' = ')) rows = rows.filter((row) => row.windowStatus === 'scheduled');
      if (states('maintenance_windows.start_time', ' <= ')) rows = rows.filter((row) => row.windowStartTime !== null && row.windowStartTime.getTime() <= now);
      if (states('maintenance_windows.end_time', ' >= ')) rows = rows.filter((row) => row.windowEndTime !== null && row.windowEndTime.getTime() >= now);
      return chain;
    });
    chain.limit = vi.fn((n: number) => Promise.resolve(rows.slice(0, n)));
    selectMock.mockReturnValueOnce(chain);
    updateMock.mockReturnValueOnce(updChain([{ id: 'dep-mw' }]));
    queueHappyPathSelects(['dev-1']);

    expect(await runSoftwareDeploymentSchedulerTick()).toEqual({ claimed: 1, skipped: 0, errors: 0 });
    expect(buildAndDispatchMock.mock.calls[0]![0]).toMatchObject({ deploymentId: 'dep-mw' });
  });
});

describe('where the next read starts', () => {
  const FULL = MAX_DEPLOYMENTS_PER_TICK;
  const dueAtOf = (i: number) => `2026-07-28 12:00:00.${String(i).padStart(6, '0')}`;

  /** One read of `length` rows. Each claim is lost, except that the first `failed` ones throw. */
  function queueRead(length: number, failed: number) {
    const chain = selectChain(Array.from({ length }, (_, i) => ({ ...scheduledCandidate({ id: `row-${i}` }), dueAt: dueAtOf(i) })));
    selectMock.mockReturnValueOnce(chain);
    for (let i = 0; i < length; i += 1) {
      if (i < failed) updateMock.mockImplementationOnce(() => { throw new Error('claim failed'); });
      else updateMock.mockReturnValueOnce(updChain([]));
    }
    return chain;
  }
  /** The row the read starts behind; null when it starts from the oldest due deployment. */
  const startsBehind = (chain: ReturnType<typeof selectChain>): number | null => {
    const parts = sqlStrings(chain.where.mock.calls[0]![0]);
    if (!parts.join('').includes('::timestamp')) return null;
    return Array.from({ length: FULL }, (_, i) => i).find((i) => parts.includes(dueAtOf(i)) && parts.includes(`row-${i}`)) ?? -1;
  };

  it.each([
    ['a full page with a failed claim: behind its last row', FULL, 1, FULL - 1],
    ['a full page without a failed claim: from the oldest', FULL, 0, null],
    ['a page that is not full, with a failed claim: from the oldest', FULL - 1, 1, null],
  ])('after %s', async (_label, length, failed, expected) => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const first = queueRead(length, failed);
    expect(await runSoftwareDeploymentSchedulerTick()).toEqual({ claimed: 0, skipped: length - failed, errors: failed });
    expect(startsBehind(first)).toBe(null);

    const next = queueRead(0, 0);
    await runSoftwareDeploymentSchedulerTick();
    expect(startsBehind(next)).toBe(expected);

    // The read behind a page returned nothing more, so the one after it starts over.
    const afterNext = queueRead(0, 0);
    await runSoftwareDeploymentSchedulerTick();
    expect(startsBehind(afterNext)).toBe(null);
  });
});

describe('runSoftwareDeploymentSchedulerTick', () => {
  it('notes the server features first, before it reads due deployments', async () => {
    noteFeatureSupportMock.mockImplementationOnce(async () => {
      await Promise.resolve();
      expect(selectMock).not.toHaveBeenCalled();
    });
    selectMock.mockReturnValueOnce(selectChain([]));
    await runSoftwareDeploymentSchedulerTick();
    expect(noteFeatureSupportMock).toHaveBeenCalledTimes(1);
    expect(selectMock).toHaveBeenCalledTimes(1);
  });

  it('a failed note does not stop due deployments', async () => {
    const failure = new Error('note failed');
    noteFeatureSupportMock.mockRejectedValueOnce(failure);
    selectMock.mockReturnValueOnce(selectChain([scheduledCandidate()]));
    updateMock.mockReturnValueOnce(updChain([{ id: 'dep-1' }]));
    queueHappyPathSelects(['dev-1']);
    buildAndDispatchMock.mockResolvedValueOnce({ status: 'pending', dispatchedDeviceIds: ['dev-1'] });
    expect(await runSoftwareDeploymentSchedulerTick()).toEqual({ claimed: 1, skipped: 0, errors: 0 });
    expect(captureExceptionMock).toHaveBeenCalledWith(failure);
  });

  it('an error of the old step does not stop the new one, nor the other way round', async () => {
    const old = new Error('old step');
    selectMock.mockImplementationOnce(() => { throw old; });
    await expect(runSoftwareDeploymentSchedulerTick()).rejects.toBe(old);
    expect(runPolicyWindowStepMock).toHaveBeenCalledTimes(1);

    const broken = new Error('new step');
    runPolicyWindowStepMock.mockRejectedValueOnce(broken);
    selectMock.mockReturnValueOnce(selectChain([scheduledCandidate()]));
    updateMock.mockReturnValueOnce(updChain([{ id: 'dep-1' }]));
    queueHappyPathSelects(['dev-1']);
    buildAndDispatchMock.mockResolvedValueOnce({ status: 'pending', dispatchedDeviceIds: ['dev-1'] });
    expect(await runSoftwareDeploymentSchedulerTick()).toEqual({ claimed: 1, skipped: 0, errors: 0 });
    expect(captureExceptionMock).toHaveBeenCalledWith(broken);
  });

  it('a long tick notes the server features again between two deployments and two starts, at most once a minute', async () => {
    let now = 1_000;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
    selectMock.mockReturnValueOnce(selectChain([scheduledCandidate()]));
    updateMock.mockImplementationOnce(() => { now += 61_000; return updChain([]); });
    runPolicyWindowStepMock.mockImplementationOnce(async ({ between }: { between: () => Promise<void> }) => {
      expect(noteFeatureSupportMock).toHaveBeenCalledTimes(2);
      now += 59_000;
      await between();
      expect(noteFeatureSupportMock).toHaveBeenCalledTimes(2);
      now += 1_000;
      await between();
    });
    await runSoftwareDeploymentSchedulerTick();
    expect(noteFeatureSupportMock).toHaveBeenCalledTimes(3);
    clock.mockRestore();
  });

  it('claims a due scheduled deployment and dispatches its pending result rows exactly once', async () => {
    selectMock.mockReturnValueOnce(selectChain([scheduledCandidate()]));
    updateMock.mockReturnValueOnce(updChain([{ id: 'dep-1' }])); // claim won
    queueHappyPathSelects(['dev-1', 'dev-2']);
    buildAndDispatchMock.mockResolvedValueOnce({
      status: 'pending',
      dispatchedDeviceIds: ['dev-1', 'dev-2'],
    });

    const result = await runSoftwareDeploymentSchedulerTick();

    expect(result).toEqual({ claimed: 1, skipped: 0, errors: 0 });
    // Claim is the conditional dispatched_at update.
    expect(updateSetCalls).toHaveLength(1);
    expect(updateSetCalls[0]!.dispatchedAt).toBeInstanceOf(Date);
    // Fan-out invoked once, with the pending devices, without re-stamping
    // dispatched_at (the claim already did).
    expect(buildAndDispatchMock).toHaveBeenCalledTimes(1);
    expect(buildAndDispatchMock).toHaveBeenCalledWith(
      expect.objectContaining({
        deploymentId: 'dep-1',
        orgId: 'org-1',
        versionRecord,
        catalogItem,
        deviceIds: ['dev-1', 'dev-2'],
        createdBy: 'user-1',
        markDispatched: false,
      }),
    );
  });

  it('fails closed when a scheduled version no longer matches its approved dependency', async () => {
    selectMock.mockReturnValueOnce(selectChain([
      scheduledCandidate({ dependencyFingerprint: 'approved-version-fingerprint' }),
    ]));
    updateMock
      .mockReturnValueOnce(updChain([{ id: 'dep-1' }]))
      .mockReturnValueOnce(updChain());
    selectMock
      .mockReturnValueOnce(selectChain([{ deviceId: 'dev-1' }]))
      .mockReturnValueOnce(selectChain([{
        ...versionRecord,
        dependencyFingerprint: 'changed-version-fingerprint',
      }]))
      .mockReturnValueOnce(selectChain([catalogItem]));

    const result = await runSoftwareDeploymentSchedulerTick();

    expect(result).toEqual({ claimed: 1, skipped: 0, errors: 0 });
    expect(buildAndDispatchMock).not.toHaveBeenCalled();
    expect(updateSetCalls).toEqual([
      expect.objectContaining({ dispatchedAt: expect.any(Date) }),
      expect.objectContaining({
        status: 'failed',
        errorMessage: expect.stringMatching(/dependency changed/i),
      }),
    ]);
  });

  it('fails closed when a scheduled install method no longer matches its approved package', async () => {
    selectMock.mockReturnValueOnce(selectChain([
      scheduledCandidate({
        softwareVersionId: null,
        installMethodId: 'method-1',
        dependencyFingerprint: 'approved-method-fingerprint',
      }),
    ]));
    updateMock
      .mockReturnValueOnce(updChain([{ id: 'dep-1' }]))
      .mockReturnValueOnce(updChain());
    selectMock
      .mockReturnValueOnce(selectChain([{ deviceId: 'dev-1' }]))
      .mockReturnValueOnce(selectChain([{
        id: 'method-1',
        catalogId: 'cat-1',
        platform: 'windows',
        kind: 'winget',
        packageId: 'Substituted.Package',
        dependencyFingerprint: 'changed-method-fingerprint',
      }]))
      .mockReturnValueOnce(selectChain([catalogItem]));

    const result = await runSoftwareDeploymentSchedulerTick();

    expect(result).toEqual({ claimed: 1, skipped: 0, errors: 0 });
    expect(buildAndDispatchMock).not.toHaveBeenCalled();
    expect(updateSetCalls).toEqual([
      expect.objectContaining({ dispatchedAt: expect.any(Date) }),
      expect.objectContaining({
        status: 'failed',
        errorMessage: expect.stringMatching(/dependency changed/i),
      }),
    ]);
  });

  it('fails a legacy scheduled deployment closed when it has no approved fingerprint', async () => {
    selectMock.mockReturnValueOnce(selectChain([
      scheduledCandidate({ dependencyFingerprint: null }),
    ]));
    updateMock
      .mockReturnValueOnce(updChain([{ id: 'dep-1' }]))
      .mockReturnValueOnce(updChain());
    queueHappyPathSelects(['dev-1']);

    const result = await runSoftwareDeploymentSchedulerTick();

    expect(result).toEqual({ claimed: 1, skipped: 0, errors: 0 });
    expect(buildAndDispatchMock).not.toHaveBeenCalled();
    expect(updateSetCalls[1]).toEqual(expect.objectContaining({
      status: 'failed',
      errorMessage: expect.stringMatching(/predates dependency pinning/i),
    }));
  });

  it('dispatches nothing when the claim race is lost (no row returned)', async () => {
    selectMock.mockReturnValueOnce(selectChain([scheduledCandidate()]));
    updateMock.mockReturnValueOnce(updChain([])); // another instance claimed first

    const result = await runSoftwareDeploymentSchedulerTick();

    expect(result).toEqual({ claimed: 0, skipped: 1, errors: 0 });
    expect(buildAndDispatchMock).not.toHaveBeenCalled();
    // Only the (lost) claim attempt — no result-row selects, no fan-out.
    expect(selectMock).toHaveBeenCalledTimes(1);
  });

  it('leaves a future scheduledAt deployment untouched', async () => {
    selectMock.mockReturnValueOnce(
      selectChain([scheduledCandidate({ scheduledAt: new Date(Date.now() + 30 * MINUTE) })]),
    );

    const result = await runSoftwareDeploymentSchedulerTick();

    expect(result).toEqual({ claimed: 0, skipped: 0, errors: 0 });
    expect(updateMock).not.toHaveBeenCalled();
    expect(buildAndDispatchMock).not.toHaveBeenCalled();
  });

  it('leaves an already-dispatched deployment untouched (conditional claim returns no row)', async () => {
    // The SQL filter (dispatched_at IS NULL) normally excludes such rows; if
    // one races in anyway, the guarded claim returns nothing and we skip.
    selectMock.mockReturnValueOnce(selectChain([scheduledCandidate({ id: 'dep-done' })]));
    updateMock.mockReturnValueOnce(updChain([]));

    const result = await runSoftwareDeploymentSchedulerTick();

    expect(result).toEqual({ claimed: 0, skipped: 1, errors: 0 });
    expect(buildAndDispatchMock).not.toHaveBeenCalled();
  });

  it('does not dispatch a maintenance-window deployment while the window is closed', async () => {
    selectMock.mockReturnValueOnce(
      selectChain([
        maintenanceCandidate({
          windowStartTime: new Date(Date.now() + 60 * MINUTE),
          windowEndTime: new Date(Date.now() + 120 * MINUTE),
        }),
      ]),
    );

    const result = await runSoftwareDeploymentSchedulerTick();

    expect(result).toEqual({ claimed: 0, skipped: 0, errors: 0 });
    expect(updateMock).not.toHaveBeenCalled();
    expect(buildAndDispatchMock).not.toHaveBeenCalled();
  });

  it('claims and dispatches a maintenance-window deployment while the window is open', async () => {
    selectMock.mockReturnValueOnce(selectChain([maintenanceCandidate()]));
    updateMock.mockReturnValueOnce(updChain([{ id: 'dep-mw' }]));
    queueHappyPathSelects(['dev-9']);

    const result = await runSoftwareDeploymentSchedulerTick();

    expect(result).toEqual({ claimed: 1, skipped: 0, errors: 0 });
    expect(buildAndDispatchMock).toHaveBeenCalledWith(
      expect.objectContaining({ deploymentId: 'dep-mw', deviceIds: ['dev-9'], markDispatched: false }),
    );
  });

  it('skips the fan-out (but keeps the claim) when a deployment has no pending result rows', async () => {
    selectMock.mockReturnValueOnce(selectChain([scheduledCandidate()]));
    updateMock.mockReturnValueOnce(updChain([{ id: 'dep-1' }]));
    selectMock.mockReturnValueOnce(selectChain([])); // no pending rows (e.g. all cancelled)

    const result = await runSoftwareDeploymentSchedulerTick();

    expect(result).toEqual({ claimed: 1, skipped: 0, errors: 0 });
    expect(buildAndDispatchMock).not.toHaveBeenCalled();
  });

  it('fails pending result rows instead of dispatching when the software version is gone', async () => {
    selectMock.mockReturnValueOnce(selectChain([scheduledCandidate()]));
    updateMock.mockReturnValueOnce(updChain([{ id: 'dep-1' }]));
    selectMock
      .mockReturnValueOnce(selectChain([{ deviceId: 'dev-1' }])) // pending rows
      .mockReturnValueOnce(selectChain([])); // version vanished
    updateMock.mockReturnValueOnce(updChain()); // fail-pending-results update

    const result = await runSoftwareDeploymentSchedulerTick();

    expect(result).toEqual({ claimed: 1, skipped: 0, errors: 0 });
    expect(buildAndDispatchMock).not.toHaveBeenCalled();
    const failWrite = updateSetCalls.find((v) => v.status === 'failed');
    expect(failWrite).toBeDefined();
    expect(failWrite!.errorMessage).toMatch(/version no longer exists/i);
  });

  it('processes each pending device of each due deployment, and one failing deployment does not block the next', async () => {
    const depA = scheduledCandidate({ id: 'dep-a' });
    const depB = scheduledCandidate({ id: 'dep-b', createdBy: null });
    selectMock.mockReturnValueOnce(selectChain([depA, depB]));

    // dep-a: claim ok, then the fan-out blows up.
    updateMock.mockReturnValueOnce(updChain([{ id: 'dep-a' }]));
    queueHappyPathSelects(['dev-a1']);
    buildAndDispatchMock.mockRejectedValueOnce(new Error('presign exploded'));

    // dep-b: claim ok, dispatches its two pending devices.
    updateMock.mockReturnValueOnce(updChain([{ id: 'dep-b' }]));
    queueHappyPathSelects(['dev-b1', 'dev-b2']);
    buildAndDispatchMock.mockResolvedValueOnce({
      status: 'pending',
      dispatchedDeviceIds: ['dev-b1', 'dev-b2'],
    });

    const result = await runSoftwareDeploymentSchedulerTick();

    expect(result).toEqual({ claimed: 1, skipped: 0, errors: 1 });
    expect(captureExceptionMock).toHaveBeenCalledTimes(1);
    expect(buildAndDispatchMock).toHaveBeenCalledTimes(2);
    expect(buildAndDispatchMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ deploymentId: 'dep-b', deviceIds: ['dev-b1', 'dev-b2'] }),
    );
  });
});
