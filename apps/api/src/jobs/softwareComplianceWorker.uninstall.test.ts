/**
 * The uninstall verb of the compliance pass (#14640 W1, bug #14672).
 *
 * The pass decides whether a device with an armed `unauthorized` violation is
 * queued for remediation. It no longer stamps the cooldown at enqueue (the
 * remediation worker stamps it when a command is dispatched), and it stops
 * after the consecutive-attempt limit with `gave_up`.
 *
 * Same harness shape as softwareComplianceWorker.install.test.ts: db.select is
 * a FIFO (policy reload, device org map, compliance state), every `.set()` of
 * an UPDATE is captured, and the upsert is captured whole.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const {
  dbSelectMock,
  dbUpdateSetMock,
  auditMock,
  resolveDeviceIdsMock,
  upsertMock,
  inventoryMock,
  scheduleUninstallMock,
  settleForceMock,
  managedMock,
} = vi.hoisted(() => ({
  dbSelectMock: vi.fn(() => {
    const joined: Record<string, unknown> = {
      where: () => Object.assign(Promise.resolve([]), { limit: () => Promise.resolve([]), groupBy: () => ({ having: () => Promise.resolve([]) }) }),
      limit: () => Promise.resolve([]),
    };
    joined.innerJoin = () => joined;
    return { from: () => joined };
  }),
  dbUpdateSetMock: vi.fn((_values: Record<string, unknown>) => ({ where: async () => undefined })),
  resolveDeviceIdsMock: vi.fn(async () => ['device-1']),
  auditMock: vi.fn(async (_input: Record<string, unknown>) => undefined),
  upsertMock: vi.fn(async (_inputs: Array<Record<string, unknown>>) => undefined),
  inventoryMock: vi.fn(async () => new Map<string, unknown[]>()),
  settleForceMock: vi.fn(async (_input: Record<string, unknown>) => undefined),
  scheduleUninstallMock: vi.fn(async (_policyId: string, deviceIds: string[]) => deviceIds.length),
  managedMock: vi.fn(async (_candidates: ReadonlyArray<{ deviceId: string }>) => new Map<string, (title: { name?: string } | null | undefined) => boolean>()),
}));
vi.mock('../services/softwareManagedTitles', () => ({ managedSoftwareOnDevices: managedMock }));

vi.mock('bullmq', () => ({
  Queue: class { add = vi.fn(); addBulk = vi.fn(); getRepeatableJobs = vi.fn(async () => []); },
  Worker: class { on = vi.fn(); close = vi.fn(); },
  Job: class {},
}));
vi.mock('../services/redis', () => ({ getBullMQConnection: vi.fn(() => ({})) }));
vi.mock('../db', () => ({
  db: { select: dbSelectMock, update: () => ({ set: dbUpdateSetMock }) },
  runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  withDbTransactionIfHeld: vi.fn(async (fn: () => Promise<unknown>) => fn()),
}));
vi.mock('../services/featureConfigResolver', () => ({
  resolveDeviceIdsForSoftwarePolicy: resolveDeviceIdsMock,
}));
vi.mock('../services/securityAgents/managedPolicyGenerator', () => ({
  repairManagedSoftwarePolicies: vi.fn(async () => ({ links: 0, changed: 0, failed: 0 })),
}));
vi.mock('./softwareRemediationWorker', () => ({
  isSoftwareRemediationQueued: vi.fn(async () => true),
  scheduleSoftwareRemediation: scheduleUninstallMock,
  scheduleSoftwareInstallRemediation: vi.fn(async () => []),
}));
vi.mock('../services/softwarePolicyInstallRemediation', () => ({
  readLatestPolicyOwnedInstallByDevice: vi.fn(async () => new Map()),
}));
vi.mock('../services/softwarePolicyService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/softwarePolicyService')>();
  return {
    ...actual,
    upsertSoftwareComplianceStatuses: upsertMock,
    settlePolicyForce: settleForceMock,
    getSoftwareInventoryByDeviceIds: inventoryMock,
    recordSoftwarePolicyAudit: auditMock,
  };
});

import { SOFTWARE_POLICY_UNSET_GRACE_PERIOD_HOURS } from '@breeze/shared';
import { LOST_UNINSTALL_MESSAGE } from '../services/softwareUninstallRecovery';
import { processCheckPolicy } from './softwareComplianceWorker';

const POLICY_ID = 'policy-1';

/** Armed for uninstall by the REAL arming helper: blocklist, enforced, autoUninstall. */
const ARMED_BLOCKLIST = {
  id: POLICY_ID,
  orgId: 'org-1',
  partnerId: null,
  name: 'No games',
  isActive: true,
  approvalGeneration: 1,
  mode: 'blocklist',
  enforceMode: true,
  remediationOptions: { autoUninstall: true, cooldownMinutes: 120 },
  rules: { software: [{ name: 'Unwanted Game' }] },
  managedByLinkId: null,
};

const UNWANTED = { name: 'Unwanted Game', version: '2.0', vendor: 'Acme', catalogId: null };

function primeSelects(rows: unknown[][]) {
  for (const result of rows) {
    const terminal = () => Object.assign(Promise.resolve(result), { limit: () => Promise.resolve(result), groupBy: () => ({ having: () => Promise.resolve(result) }) });
    dbSelectMock.mockReturnValueOnce({ from: () => ({ where: terminal, innerJoin: () => ({ where: terminal }), limit: () => Promise.resolve(result) }) });
  }
}

type ExistingRow = {
  remediationStatus?: string | null;
  lastRemediationAttempt?: Date | null;
  uninstallRemediationAttempts?: number;
  remediationErrors?: unknown;
  violations?: unknown;
  inForceSince?: Date | null;
  outOfForceAt?: Date | null;
};

/** One pass over one device, with `existing` as its stored compliance row (none when omitted). */
function primePass(opts: { policy?: Record<string, unknown>; existing?: ExistingRow; inventory?: unknown[]; sentAt?: Date } = {}) {
  primeSelects([
    [opts.policy ?? ARMED_BLOCKLIST],
    [{ id: 'device-1', orgId: 'org-1', osType: 'windows', agentVersion: '2.0.0' }],
    opts.existing
      ? [{
          deviceId: 'device-1',
          status: 'violation',
          violations: opts.existing.violations ?? null,
          remediationStatus: opts.existing.remediationStatus ?? 'none',
          lastRemediationAttempt: opts.existing.lastRemediationAttempt ?? null,
          installRemediationStatus: 'none',
          lastInstallRemediationAttempt: null,
          installRemediationAttempts: 0,
          uninstallRemediationAttempts: opts.existing.uninstallRemediationAttempts ?? 0,
          remediationErrors: opts.existing.remediationErrors ?? null,
          inForceSince: opts.existing.inForceSince ?? null,
          outOfForceAt: opts.existing.outOfForceAt ?? null,
        }]
      : [],
    // When the last command was sent, for a row whose stamp is the time of its result.
    ...(opts.sentAt ? [[{ deviceId: 'device-1', sentAt: opts.sentAt }]] : []),
  ]);
  inventoryMock.mockResolvedValueOnce(new Map([['device-1', opts.inventory ?? [UNWANTED]]]));
}

function runPass() {
  return processCheckPolicy({ type: 'check-policy', policyId: POLICY_ID, generation: 1 });
}

function upserted(): Record<string, unknown> {
  const inputs = upsertMock.mock.calls[0]![0];
  return inputs[0]!;
}

function setWrites(): Array<Record<string, unknown>> {
  return dbUpdateSetMock.mock.calls.map((call) => call[0]);
}

beforeEach(() => {
  vi.clearAllMocks();
  resolveDeviceIdsMock.mockResolvedValue(['device-1']);
  scheduleUninstallMock.mockImplementation(async (_policyId: string, deviceIds: string[]) => deviceIds.length);
});

describe('processCheckPolicy: the cooldown stamp is written at dispatch, not at enqueue (#14640 W1)', () => {
  it('enqueuing a remediation job sets remediation_status pending without touching last_remediation_attempt', async () => {
    primePass();

    const result = await runPass();

    expect(result.remediationQueued).toBe(1);
    expect(scheduleUninstallMock).toHaveBeenCalledWith(POLICY_ID, ['device-1']);
    const pendingWrites = setWrites().filter((write) => write.remediationStatus === 'pending');
    expect(pendingWrites).toHaveLength(1);
    expect(pendingWrites[0]).not.toHaveProperty('lastRemediationAttempt');
  });
});

// The policy editor shows this wait, read from the same constant (#14840).
describe('processCheckPolicy: the grace period of an automatic uninstall (#14840)', () => {
  const FLAGGED_RULES = { software: [{ name: 'Unwanted Game', autoRemove: true }] };

  it.each([
    ['no remediation options, as Deny creates the Default Blocklist', null],
    ['options without a grace period', { cooldownMinutes: 120 }],
  ])('waits the shared default on a new detection for a policy with %s', async (_what, remediationOptions) => {
    expect(SOFTWARE_POLICY_UNSET_GRACE_PERIOD_HOURS).toBe(0);
    primePass({ policy: { ...ARMED_BLOCKLIST, remediationOptions, rules: FLAGGED_RULES } });
    expect((await runPass()).remediationQueued).toBe(1);
  });

  it('a stored grace period holds a new detection back', async () => {
    primePass({ policy: { ...ARMED_BLOCKLIST, remediationOptions: { gracePeriod: 24 }, rules: FLAGGED_RULES } });
    expect((await runPass()).remediationQueued).toBe(0);
    expect(scheduleUninstallMock).not.toHaveBeenCalled();
  });
});

describe('processCheckPolicy: the pass writes a finding with its rule, and queues only for an armed one', () => {
  const OLD_FINDING = [{ type: 'unauthorized', severity: 'critical', detectedAt: '2026-01-01T00:00:00.000Z', software: { name: 'Unwanted Game', version: '2.0', vendor: 'Acme' }, rule: { name: 'Unwanted Game' } }];

  it('writes a finding from before this version again, with its time, and queues it', async () => {
    primePass({ existing: { violations: OLD_FINDING } });
    expect((await runPass()).remediationQueued).toBe(1);
    expect(upserted().violations).toEqual([expect.objectContaining({
      detectedAt: OLD_FINDING[0]!.detectedAt,
      software: UNWANTED,
      rule: expect.objectContaining({ list: 'software', name: 'Unwanted Game' }),
    })]);
  });

  it('stores the armed rule beside an unarmed one that comes first', async () => {
    primePass({ policy: { ...ARMED_BLOCKLIST, remediationOptions: null, rules: { software: [{ name: 'Unwanted*' }, { name: 'Unwanted Game', autoRemove: true }] } } });
    expect((await runPass()).remediationQueued).toBe(1);
    expect(upserted().violations).toEqual([expect.objectContaining({ rule: expect.objectContaining({ name: 'Unwanted Game' }) })]);
  });

  it('on an open allowlist queues a denied title with keep removing, and no other', async () => {
    const policy = { ...ARMED_BLOCKLIST, mode: 'allowlist', remediationOptions: null, rules: { software: [], denied: [{ name: 'Unwanted Game', autoRemove: true }], allowUnknown: true } };
    primePass({ policy, inventory: [{ ...UNWANTED, name: 'Unnamed' }] });
    expect((await runPass()).remediationQueued).toBe(0);
    primePass({ policy });
    expect((await runPass()).remediationQueued).toBe(1);
  });
});

describe('processCheckPolicy: uninstall attempt limit and gave_up (#14640 W1, OD-7)', () => {
  const LONG_AGO = new Date(Date.now() - 24 * 60 * 60 * 1000);

  it('queues below the limit', async () => {
    primePass({ existing: { remediationStatus: 'failed', lastRemediationAttempt: LONG_AGO, uninstallRemediationAttempts: 4 } });

    const result = await runPass();

    expect(result.remediationQueued).toBe(1);
    expect(upserted().remediationStatus).toBeUndefined();
  });

  it('at 5 sets remediation_status gave_up and stops queueing', async () => {
    primePass({ existing: { remediationStatus: 'failed', lastRemediationAttempt: LONG_AGO, uninstallRemediationAttempts: 5 } });

    const result = await runPass();

    expect(result.remediationQueued).toBe(0);
    expect(scheduleUninstallMock).not.toHaveBeenCalled();
    expect(upserted().remediationStatus).toBe('gave_up');
  });

  it('waits for the fifth attempt still in flight before giving up', async () => {
    primePass({ existing: { remediationStatus: 'pending', lastRemediationAttempt: LONG_AGO, uninstallRemediationAttempts: 5 } });

    await runPass();

    expect(scheduleUninstallMock).not.toHaveBeenCalled();
    expect(upserted().remediationStatus).toBeUndefined();
    expect(auditMock.mock.calls.map((call) => call[0].action)).not.toContain('remediation_gave_up');
  });

  it('writes remediation_gave_up once on the transition', async () => {
    primePass({ existing: { remediationStatus: 'failed', lastRemediationAttempt: LONG_AGO, uninstallRemediationAttempts: 5 } });
    await runPass();
    const gaveUp = auditMock.mock.calls.map((call) => call[0]).filter((input) => input.action === 'remediation_gave_up');
    expect(gaveUp).toHaveLength(1);
    expect(gaveUp[0]).toMatchObject({
      policyId: POLICY_ID,
      deviceId: 'device-1',
      actor: 'system',
      details: expect.objectContaining({ attempts: 5, maxAttempts: 5 }),
    });

    vi.clearAllMocks();
    resolveDeviceIdsMock.mockResolvedValue(['device-1']);
    primePass({ existing: { remediationStatus: 'gave_up', lastRemediationAttempt: LONG_AGO, uninstallRemediationAttempts: 5 } });
    await runPass();
    expect(auditMock.mock.calls.map((call) => call[0].action)).not.toContain('remediation_gave_up');
  });

  it('a gave_up row is not re-queued by the cooldown', async () => {
    primePass({ existing: { remediationStatus: 'gave_up', lastRemediationAttempt: LONG_AGO, uninstallRemediationAttempts: 5 } });

    const result = await runPass();

    expect(result.remediationQueued).toBe(0);
    expect(scheduleUninstallMock).not.toHaveBeenCalled();
    expect(upserted().remediationStatus).toBe('gave_up');
  });

  it('resets to 0 when no armed unauthorized violation is left', async () => {
    primePass({
      existing: { remediationStatus: 'gave_up', lastRemediationAttempt: LONG_AGO, uninstallRemediationAttempts: 5 },
      inventory: [],
    });

    await runPass();

    expect(upserted().uninstallRemediationAttempts).toBe(0);
    // Compliant again: the give-up is over.
    expect(upserted().remediationStatus).toBe('completed');
  });

  it('a gave_up device that is compliant again settles to completed with the counter reset', async () => {
    primePass({
      existing: { remediationStatus: 'gave_up', lastRemediationAttempt: LONG_AGO, uninstallRemediationAttempts: 5 },
      inventory: [{ name: 'Some Allowed Tool', version: '1.0', vendor: 'Acme', catalogId: null }],
    });

    const result = await runPass();

    expect(result.violations).toBe(0);
    expect(upserted().status).toBe('compliant');
    expect(upserted().remediationStatus).toBe('completed');
    expect(upserted().uninstallRemediationAttempts).toBe(0);
  });

  it('resets to 0 and clears gave_up when the policy is disarmed', async () => {
    primePass({
      policy: { ...ARMED_BLOCKLIST, enforceMode: false },
      existing: { remediationStatus: 'gave_up', lastRemediationAttempt: LONG_AGO, uninstallRemediationAttempts: 5 },
    });

    await runPass();

    expect(scheduleUninstallMock).not.toHaveBeenCalled();
    expect(upserted().uninstallRemediationAttempts).toBe(0);
    expect(upserted().remediationStatus).toBe('none');
  });

  it('leaves the counter alone while the device is still armed and below the limit', async () => {
    primePass({ existing: { remediationStatus: 'failed', lastRemediationAttempt: new Date(), uninstallRemediationAttempts: 2 } });

    await runPass();

    expect(upserted().uninstallRemediationAttempts).toBeUndefined();
  });

  it('reads the limit per pass from SOFTWARE_UNINSTALL_REMEDIATION_MAX_ATTEMPTS', async () => {
    const previous = process.env.SOFTWARE_UNINSTALL_REMEDIATION_MAX_ATTEMPTS;
    process.env.SOFTWARE_UNINSTALL_REMEDIATION_MAX_ATTEMPTS = '2';
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      primePass({ existing: { remediationStatus: 'failed', lastRemediationAttempt: LONG_AGO, uninstallRemediationAttempts: 2 } });
      await runPass();
      expect(upserted().remediationStatus).toBe('gave_up');
    } finally {
      warn.mockRestore();
      if (previous === undefined) delete process.env.SOFTWARE_UNINSTALL_REMEDIATION_MAX_ATTEMPTS;
      else process.env.SOFTWARE_UNINSTALL_REMEDIATION_MAX_ATTEMPTS = previous;
    }
  });
});

describe('processCheckPolicy: per-rule arming with autoRemove (#8959 W4a)', () => {
  const KEEP_REMOVING = {
    ...ARMED_BLOCKLIST,
    remediationOptions: { cooldownMinutes: 120 },
    rules: { software: [{ name: 'Unwanted Game', autoRemove: true }, { name: 'Other Tool' }] },
  };
  const OTHER = { name: 'Other Tool', version: '1.0', vendor: 'Acme', catalogId: null };

  it('queues a device when only a flagged rule\'s title is present on a policy with autoUninstall off', async () => {
    primePass({ policy: KEEP_REMOVING, inventory: [UNWANTED] });
    const result = await runPass();
    expect(result.remediationQueued).toBe(1);
    expect(scheduleUninstallMock).toHaveBeenCalledWith(POLICY_ID, ['device-1']);
  });

  it('does not queue for an unflagged denied title', async () => {
    primePass({ policy: KEEP_REMOVING, inventory: [OTHER] });
    const result = await runPass();
    expect(result.violations).toBe(1);
    expect(result.remediationQueued).toBe(0);
    expect(scheduleUninstallMock).not.toHaveBeenCalled();
  });

  it('enforceMode off stops flagged titles', async () => {
    primePass({ policy: { ...KEEP_REMOVING, enforceMode: false }, inventory: [UNWANTED] });
    const result = await runPass();
    expect(result.remediationQueued).toBe(0);
    expect(scheduleUninstallMock).not.toHaveBeenCalled();
  });

  it('a flagged rule on an audit policy queues nothing', async () => {
    primePass({ policy: { ...KEEP_REMOVING, mode: 'audit' }, inventory: [UNWANTED] });
    const result = await runPass();
    expect(result.remediationQueued).toBe(0);
  });

  it('a protected title never queues, even with autoUninstall on', async () => {
    primePass({
      policy: { ...ARMED_BLOCKLIST, rules: { software: [{ name: 'Breeze*' }] } },
      inventory: [{ name: 'Breeze Agent', version: '2.0.0', vendor: 'Breeze', catalogId: null }],
    });
    const result = await runPass();
    expect(result.violations).toBe(1);
    expect(result.remediationQueued).toBe(0);
    expect(scheduleUninstallMock).not.toHaveBeenCalled();
  });

  it('a protected title never counts toward the attempt limit or gives up', async () => {
    primePass({
      policy: { ...ARMED_BLOCKLIST, rules: { software: [{ name: 'Breeze*' }] } },
      inventory: [{ name: 'Breeze Agent', version: '2.0.0', vendor: 'Breeze', catalogId: null }],
      existing: { remediationStatus: 'failed', uninstallRemediationAttempts: 5 },
    });
    await runPass();
    expect(upserted().remediationStatus).not.toBe('gave_up');
    expect(upserted().uninstallRemediationAttempts).toBe(0);
  });
});

describe('processCheckPolicy: each title waits for itself (#15435)', () => {
  const HOUR = 3_600_000;
  const ago = (hours: number) => new Date(Date.now() - hours * HOUR).toISOString();
  const GAME = { name: 'New Game', version: '1.0', vendor: 'Acme', catalogId: null };
  const stored = (software: typeof UNWANTED, detectedAt: string, since?: string) => ({
    type: 'unauthorized', severity: 'critical', detectedAt, software, rule: { name: software.name, list: 'software', since },
  });
  const policy = (gameSince: string, gracePeriod = 24) => ({
    ...ARMED_BLOCKLIST,
    remediationOptions: { autoUninstall: true, cooldownMinutes: 120, gracePeriod },
    rules: { software: [{ name: 'Unwanted Game', since: ago(100) }, { name: 'New Game', since: gameSince }] },
  });
  const BOTH_FOUND_LONG_AGO = [stored(UNWANTED, ago(90), ago(100)), stored(GAME, ago(90), ago(100))];

  it('a device with one due and one waiting title is queued', async () => {
    primePass({ policy: policy(ago(1)), inventory: [GAME, UNWANTED], existing: { violations: BOTH_FOUND_LONG_AGO } });
    expect((await runPass()).remediationQueued).toBe(1);
  });

  it('with none due it is not', async () => {
    primePass({ policy: policy(ago(1)), inventory: [GAME], existing: { violations: BOTH_FOUND_LONG_AGO } });
    expect((await runPass()).remediationQueued).toBe(0);
    primePass({ policy: policy(ago(100)), inventory: [GAME], existing: { violations: BOTH_FOUND_LONG_AGO, inForceSince: new Date(ago(2)) } });
    expect((await runPass()).remediationQueued).toBe(0);
  });

  it('a policy that was out of force on the device starts now', async () => {
    primePass({ policy: policy(ago(100)), inventory: [GAME], existing: { violations: BOTH_FOUND_LONG_AGO, inForceSince: new Date(ago(200)), outOfForceAt: new Date(ago(1)) } });
    expect((await runPass()).remediationQueued).toBe(0);
  });

  it('a policy that went out of force after this pass read its devices removes nothing, also without a waiting time', async () => {
    primePass({ policy: policy(ago(100), 0), inventory: [GAME], existing: { violations: BOTH_FOUND_LONG_AGO, outOfForceAt: new Date(Date.now() + HOUR) } });
    expect((await runPass()).remediationQueued).toBe(0);
  });

  it.each([['failed', 4], ['completed', 4], ['gave_up', 5]])('a title that came due after the last attempt has all its attempts, on a device that is %s', async (remediationStatus, attempts) => {
    // The other title was tried 10 hours ago; this one came due an hour ago.
    primePass({
      policy: policy(ago(25)), inventory: [GAME, UNWANTED],
      existing: { violations: BOTH_FOUND_LONG_AGO, remediationStatus, uninstallRemediationAttempts: attempts, lastRemediationAttempt: new Date(ago(10)) },
    });
    expect((await runPass()).remediationQueued).toBe(1);
    expect(upserted().uninstallRemediationAttempts).toBe(0);
    expect(upserted().remediationStatus).not.toBe('gave_up');
  });

  it('the last attempt is the moment it was sent, where the stamp is that of its result', async () => {
    primePass({
      policy: policy(ago(25)), inventory: [GAME, UNWANTED], sentAt: new Date(ago(10)),
      existing: { violations: BOTH_FOUND_LONG_AGO, remediationStatus: 'failed', uninstallRemediationAttempts: 5, lastRemediationAttempt: new Date(ago(0.1)) },
    });
    expect((await runPass()).remediationQueued, 'the cooldown runs from the stamp').toBe(0);
    expect(upserted().uninstallRemediationAttempts).toBe(0);
    expect(upserted().remediationStatus).not.toBe('gave_up');
  });

  it('attempts that left no command count from their stamp, so they end too', async () => {
    primePass({
      policy: policy(ago(25)), inventory: [GAME],
      existing: { violations: BOTH_FOUND_LONG_AGO, remediationStatus: 'failed', uninstallRemediationAttempts: 5, lastRemediationAttempt: new Date(ago(0.5)) },
    });
    expect((await runPass()).remediationQueued).toBe(0);
    expect(upserted().remediationStatus).toBe('gave_up');
  });

  it.each([[60, 'gave_up', 0], [25, 'none', 1]])('on a device whose uninstall was reported as lost, a title denied %i hours ago leaves it %s', async (denied, status, queued) => {
    primePass({
      policy: policy(ago(denied)), inventory: [GAME],
      existing: { violations: BOTH_FOUND_LONG_AGO, remediationStatus: 'gave_up', uninstallRemediationAttempts: 5, remediationErrors: [{ message: LOST_UNINSTALL_MESSAGE }] },
    });
    expect((await runPass()).remediationQueued).toBe(queued);
    expect(upserted().remediationStatus).toBe(status);
  });

  it('a title that was due at the last attempt has no new ones', async () => {
    primePass({
      policy: policy(ago(40)), inventory: [GAME],
      existing: { violations: BOTH_FOUND_LONG_AGO, remediationStatus: 'failed', uninstallRemediationAttempts: 5, lastRemediationAttempt: new Date(ago(10)) },
    });
    expect((await runPass()).remediationQueued).toBe(0);
    expect(upserted().remediationStatus).toBe('gave_up');
  });

  it.each([
    ['a due one is left', [GAME, UNWANTED], 'failed', 4],
    ['the last uninstall is on its way', [GAME], 'pending', 4],
    ['the device was given up', [GAME], 'gave_up', 5],
  ])('a title that still waits leaves the counter alone while %s', async (_what, inventory, remediationStatus, attempts) => {
    primePass({ policy: policy(ago(1)), inventory, existing: { violations: BOTH_FOUND_LONG_AGO, remediationStatus, uninstallRemediationAttempts: attempts } });
    await runPass();
    expect(upserted().uninstallRemediationAttempts).toBeUndefined();
  });

  it('a full pass settles the force of every row with the devices it decides; a pass over some marks no others', async () => {
    primePass();
    await runPass();
    expect(settleForceMock).toHaveBeenCalledWith({ policyId: POLICY_ID, decidedDeviceIds: ['device-1'], decidedAt: expect.any(Date), markOthers: true });
    expect(settleForceMock.mock.invocationCallOrder[0]!).toBeLessThan(upsertMock.mock.invocationCallOrder[0]!);
    expect(upserted().decidedAt).toEqual(settleForceMock.mock.calls[0]![0].decidedAt);

    settleForceMock.mockClear();
    primePass();
    await processCheckPolicy({ type: 'check-policy', policyId: POLICY_ID, generation: 1, deviceIds: ['device-1'] });
    expect(settleForceMock).toHaveBeenCalledWith(expect.objectContaining({ markOthers: false }));
  });

  it('a full pass that decides no device settles too; a pass over some that decides none does not', async () => {
    resolveDeviceIdsMock.mockResolvedValue([]);
    primeSelects([[ARMED_BLOCKLIST]]);
    await runPass();
    expect(settleForceMock).toHaveBeenCalledWith(expect.objectContaining({ decidedDeviceIds: [], markOthers: true }));
    settleForceMock.mockClear();
    primeSelects([[ARMED_BLOCKLIST]]);
    await processCheckPolicy({ type: 'check-policy', policyId: POLICY_ID, generation: 1, deviceIds: ['device-1'] });
    expect(settleForceMock).not.toHaveBeenCalled();
  });
});

describe('processCheckPolicy: software that a Security agents setting installs (#15438)', () => {
  const GAME_POLICY = { ...ARMED_BLOCKLIST, rules: { software: [{ name: 'Unwanted*' }] } };
  const OTHER = { ...UNWANTED, name: 'Unwanted Toolbar' };
  const gameIsManaged = () => managedMock.mockResolvedValue(new Map([['device-1', (title) => title?.name === UNWANTED.name]]));
  const actions = () => auditMock.mock.calls.map(([entry]) => entry.action);
  beforeEach(() => { managedMock.mockReset().mockResolvedValue(new Map()); });

  it('a device whose only armed findings are managed is not queued, and the findings stay', async () => {
    gameIsManaged();
    primePass({ policy: GAME_POLICY });
    expect((await runPass()).remediationQueued).toBe(0);
    expect(scheduleUninstallMock).not.toHaveBeenCalled();
    expect(actions()).not.toContain('remediation_scheduled');
    expect(upserted()).toMatchObject({ status: 'violation', violations: [expect.objectContaining({ software: expect.objectContaining({ name: UNWANTED.name }) })] });
  });

  it('it does not give up at the attempt limit, and the counter starts again', async () => {
    gameIsManaged();
    primePass({ policy: GAME_POLICY, existing: { uninstallRemediationAttempts: 5 } });
    await runPass();
    expect(upserted()).toMatchObject({ uninstallRemediationAttempts: 0 });
    expect(upserted().remediationStatus).not.toBe('gave_up');
    expect(actions()).not.toContain('uninstall_remediation_gave_up');
  });

  it('one that is given up only for a managed title leaves that state', async () => {
    gameIsManaged();
    primePass({ policy: GAME_POLICY, existing: { remediationStatus: 'gave_up', uninstallRemediationAttempts: 5 } });
    await runPass();
    expect(upserted()).toMatchObject({ remediationStatus: 'none', uninstallRemediationAttempts: 0 });
  });

  it('beside another title the device is queued', async () => {
    gameIsManaged();
    primePass({ policy: GAME_POLICY, inventory: [UNWANTED, OTHER] });
    expect((await runPass()).remediationQueued).toBe(1);
  });

  it('asks once for all devices of the pass', async () => {
    resolveDeviceIdsMock.mockResolvedValue(['device-1', 'device-2', 'device-3']);
    primeSelects([[GAME_POLICY], ['device-1', 'device-2', 'device-3'].map((id) => ({ id, orgId: 'org-1', osType: 'windows', agentVersion: '2.0.0' })), []]);
    inventoryMock.mockResolvedValueOnce(new Map(['device-1', 'device-2', 'device-3'].map((id) => [id, [UNWANTED]])));
    await runPass();
    expect(managedMock).toHaveBeenCalledTimes(1);
    expect(managedMock.mock.calls[0]![0].map((candidate) => candidate.deviceId)).toEqual(['device-1', 'device-2', 'device-3']);
  });

  it('asks nothing for a policy that uninstalls nothing by itself', async () => {
    primePass({ policy: { ...GAME_POLICY, enforceMode: false } });
    await runPass();
    expect(upserted()).toMatchObject({ status: 'violation' });
    expect(managedMock).not.toHaveBeenCalled();
  });

  it.each([
    ['a new finding', undefined],
    ['the attempt limit', { uninstallRemediationAttempts: 5 }],
    ['a device that gave up', { remediationStatus: 'gave_up', uninstallRemediationAttempts: 5 }],
  ])('when the settings cannot be read, nothing is removed and nothing about it changes: %s', async (_what, existing) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    managedMock.mockRejectedValue(new Error('no answer'));
    primePass({ policy: GAME_POLICY, existing });
    expect((await runPass()).remediationQueued).toBe(0);
    expect(scheduleUninstallMock).not.toHaveBeenCalled();
    expect(upserted()).toMatchObject({ status: 'violation' });
    expect(upserted().remediationStatus).toBeUndefined();
    expect(upserted().uninstallRemediationAttempts).toBeUndefined();
  });
});
