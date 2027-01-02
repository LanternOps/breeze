import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { DispatchOutcome } from '../services/agentCommandRelay';
import { BACKUP_APP_CACHE_EXCLUSIONS } from '@breeze/shared';

// Mock db module — backupWorker uses `import * as dbModule from '../db'`
// then destructures: `const { db } = dbModule;`
const mockDb = {
  select: vi.fn().mockReturnThis(),
  from: vi.fn().mockReturnThis(),
  where: vi.fn().mockReturnThis(),
  limit: vi.fn().mockResolvedValue([]),
  selectDistinct: vi.fn(),
  update: vi.fn(),
  // D18 W01: stampDispatchPinAndIdentity opens `db.transaction(async (tx) =>
  // ...)` — the mock transaction simply invokes the callback with mockDb
  // itself as `tx`, so every existing select/update wiring in this file
  // transparently covers the transactional path too.
  transaction: vi.fn((cb: (tx: unknown) => unknown) => cb(mockDb)),
};

vi.mock('../db', () => ({
  withDbTransactionIfHeld: async (fn: () => Promise<unknown>) => fn(),
  db: mockDb,
  withSystemDbAccessContext: undefined,
  runOutsideDbContext: <T>(fn: () => T): T => fn(),
  SYSTEM_DB_ACCESS_CONTEXT: { scope: 'system', orgId: null, partnerId: null },
}));

const seedDispatch = vi.hoisted(() => ({
  prepareSeedDispatch: vi.fn(),
  stampSeedDispatch: vi.fn(),
  checkSeedDelivery: vi.fn(),
}));
vi.mock('../services/backupSeedBlock', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/backupSeedBlock')>()), ...seedDispatch,
}));
const seedCatchUpDue = vi.hoisted(() => vi.fn());
vi.mock('../services/backupJobCreation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/backupJobCreation')>()), seedCatchUpDue,
}));
vi.mock('../services/backupProgressiveSeedingFlag', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/backupProgressiveSeedingFlag')>()),
  checkSeedDelivery: seedDispatch.checkSeedDelivery,
}));

const cleanupExpiredSnapshotsMock = vi.fn();
const sweepUnreferencedBackupObjectsMock = vi.fn();

vi.mock('./backupRetention', () => ({
  cleanupExpiredSnapshots: cleanupExpiredSnapshotsMock,
  sweepUnreferencedBackupObjects: sweepUnreferencedBackupObjectsMock,
  // D18 W01: real (not mocked) identity logic — a test double here would
  // hide identity-scoping bugs stampDispatchPinAndIdentity depends on.
  normalizeStorageIdentity: (provider: string, providerConfig: Record<string, unknown>): string => {
    if (provider === 'local') {
      const rawPath = typeof providerConfig.path === 'string' ? providerConfig.path : '';
      return `local::${rawPath}`;
    }
    const endpoint = typeof providerConfig.endpoint === 'string' ? providerConfig.endpoint : '';
    const bucket = typeof providerConfig.bucket === 'string' ? providerConfig.bucket : '';
    return `${provider}::${endpoint}::${bucket}`;
  },
}));

const captureExceptionMock = vi.fn();
vi.mock('../services/sentry', () => ({ captureException: captureExceptionMock }));

// #11013: a catch-up dispatch re-resolves the device's backup policy.
const resolveBackupConfigForDeviceMock = vi.hoisted(() => vi.fn());
vi.mock('../services/featureConfigResolver', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/featureConfigResolver')>()),
  resolveBackupConfigForDevice: resolveBackupConfigForDeviceMock,
}));

const applyBackupCommandResultToJobMock = vi.fn(async () => ({
  applied: true,
  snapshotDbId: null,
  providerSnapshotId: null,
}));
const markBackupJobFailedIfInFlightMock = vi.fn();
vi.mock('../services/backupResultPersistence', () => ({
  applyBackupCommandResultToJob: applyBackupCommandResultToJobMock,
  markBackupJobFailedIfInFlight: markBackupJobFailedIfInFlightMock,
}));

const receivedResultMock = vi.hoisted(() => ({
  receivedResultWasRecorded: vi.fn(async () => false),
  clearReceivedResult: vi.fn(async () => undefined),
}));
vi.mock('../services/backupReceivedResult', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/backupReceivedResult')>()),
  ...receivedResultMock,
}));

const recordDispatchedExpectationMock = vi.fn(async () => undefined);
vi.mock('../services/agentWorkExpectation', () => ({
  recordDispatchedExpectation: recordDispatchedExpectationMock,
}));

const agentRelayMock = {
  isAgentConnectedAnywhere: vi.fn(async () => true),
  dispatchCommandToAgent: vi.fn(async (): Promise<DispatchOutcome> => ({ status: 'sent', via: 'local' })),
};
// Brokered write delivery is covered by backupStorageWriteDelivery.test.ts and
// the write-session integration suites; here the helper never reports it
// unless a test says otherwise.
const writeDeliveryMock = vi.hoisted(() => ({
  broker: vi.fn(async (input: { provider: string; payload: Record<string, unknown> }) => ({
    mode: input.provider === 'local' ? 'local' : 'legacy',
    reason: input.provider === 'local' ? 'no_credential' : 'helper_unsupported',
    payload: input.payload,
  })),
}));
vi.mock('../services/backupStorageWriteDelivery', () => ({
  brokerWorkerBackupPayload: writeDeliveryMock.broker,
  backupWriteRefusalMessage: (reason: string) => (reason === 'mint_failed'
    ? 'The backup was not started: a secure storage session could not be issued for it. Run the backup again.'
    : reason),
}));

vi.mock('../services/agentCommandRelay', () => ({
  isAgentConnectedAnywhere: agentRelayMock.isAgentConnectedAnywhere,
  dispatchCommandToAgent: agentRelayMock.dispatchCommandToAgent,
}));

vi.mock('../services/auditService', () => ({ createAuditLogAsync: vi.fn() }));

const isParkedDeviceMock = vi.fn(async (_reader: unknown, _deviceId: string) => false);
vi.mock('../services/unassignedPool/deliveryEligibility', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/unassignedPool/deliveryEligibility')>()),
  isParkedDevice: isParkedDeviceMock,
}));

// The capability-wait re-enqueue is the one queue write the dispatch makes;
// every other export of the module stays real.
const enqueueCapabilityWaitMock = vi.hoisted(() => vi.fn(async () => 'backup-dispatch-wait'));
vi.mock('./backupEnqueue', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./backupEnqueue')>()),
  enqueueBackupDispatchCapabilityWait: enqueueCapabilityWaitMock,
}));

/** Helper protocols as a device with an older backup helper reports them. */
const REPORTED_OLD_HELPER = { backupWriteProtocolVersion: 0, backupIntegrityProtocolVersion: 0 };
/** A device that has not reported its helper protocols yet (just enrolled). */
const UNREPORTED_HELPER = { backupWriteProtocolVersion: null, backupIntegrityProtocolVersion: null };

// Must import AFTER mock so the module-level destructure picks up our mock
const {
  resolveBackupTargets,
  processCleanupExpiredSnapshots,
  EmptyBackupPathsError,
  __testOnly,
  BACKUP_CAPABILITY_WAIT_POLL_MS,
} = await import('./backupWorker');
const { BACKUP_CAPABILITY_WAIT_MAX_ATTEMPTS } = await import('./backupEnqueue');
const { BACKUP_HELPER_UNREPORTED_MESSAGE } = await import('../services/backupHelperProtocols');

describe('resolveBackupTargets', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Reset chainable defaults
    mockDb.select.mockReturnThis();
    mockDb.from.mockReturnThis();
    mockDb.where.mockReturnThis();
    mockDb.limit.mockResolvedValue([]);
  });

  it('returns file targets unchanged, omitting excludes when not configured', async () => {
    // No excludes key at all — the agent treats a missing field as "fall back
    // to locally-configured excludes", so the worker must not invent one
    // (with application caches skipped, the built-in list is the one it sends).
    const result = await resolveBackupTargets(
      'file',
      { paths: ['/data', '/etc'], skipAppCaches: false },
      'device-id'
    );
    expect(result).toEqual([
      {
        commandType: 'backup_run',
        payload: { paths: ['/data', '/etc'] },
      },
    ]);
    expect(result[0]!.payload).not.toHaveProperty('excludes');
  });

  it('forwards an explicit empty excludes list for file mode', async () => {
    // Explicit [] means "no exclusions for this run" on the agent side.
    const result = await resolveBackupTargets(
      'file',
      { paths: ['/data'], excludes: [], skipAppCaches: false },
      'device-id'
    );
    expect(result).toEqual([
      { commandType: 'backup_run', payload: { paths: ['/data'], excludes: [] } },
    ]);
  });

  it('forwards exclusion patterns for file mode (#2418)', async () => {
    const result = await resolveBackupTargets(
      'file',
      {
        paths: ['C:\\Users'],
        excludes: ['*.tmp', 'node_modules/**', '**/AppData/Local/Temp/**'],
        skipAppCaches: false,
      },
      'device-id'
    );
    expect(result).toEqual([
      {
        commandType: 'backup_run',
        payload: {
          paths: ['C:\\Users'],
          excludes: ['*.tmp', 'node_modules/**', '**/AppData/Local/Temp/**'],
        },
      },
    ]);
  });

  describe('application caches (#14580)', () => {
    it('appends the built-in cache patterns when the setting is absent (a policy saved before #14580)', async () => {
      const result = await resolveBackupTargets(
        'file',
        { paths: ['C:\\Users'], excludes: ['*.log'] },
        'device-id'
      );
      expect(result).toEqual([
        {
          commandType: 'backup_run',
          payload: { paths: ['C:\\Users'], excludes: ['*.log', ...BACKUP_APP_CACHE_EXCLUSIONS] },
        },
      ]);
    });

    it('appends them when the setting is on', async () => {
      const result = await resolveBackupTargets(
        'file',
        { paths: ['C:\\Users'], excludes: ['*.log'], skipAppCaches: true },
        'device-id'
      );
      expect(result[0]!.payload.excludes).toEqual(['*.log', ...BACKUP_APP_CACHE_EXCLUSIONS]);
    });

    it('sends the built-in list alone when the policy has no exclusions of its own', async () => {
      const omitted = await resolveBackupTargets('file', { paths: ['/home'] }, 'device-id');
      expect(omitted[0]!.payload.excludes).toEqual([...BACKUP_APP_CACHE_EXCLUSIONS]);
      const empty = await resolveBackupTargets('file', { paths: ['/home'], excludes: [] }, 'device-id');
      expect(empty[0]!.payload.excludes).toEqual([...BACKUP_APP_CACHE_EXCLUSIONS]);
    });

    it('does not repeat a built-in pattern the policy already lists', async () => {
      const result = await resolveBackupTargets(
        'file',
        { paths: ['C:\\Users'], excludes: ['**/AppData/Local/Temp/**', 'AppData/Local/Microsoft/Olk/EBWebView/**'] },
        'device-id'
      );
      const excludes = result[0]!.payload.excludes as string[];
      expect(excludes.slice(0, 2)).toEqual(['**/AppData/Local/Temp/**', 'AppData/Local/Microsoft/Olk/EBWebView/**']);
      expect(excludes.filter((p) => p === '**/AppData/Local/Temp/**')).toHaveLength(1);
      expect(excludes).not.toContain('**/AppData/Local/Microsoft/Olk/EBWebView/**');
      expect(excludes).toHaveLength(2 + BACKUP_APP_CACHE_EXCLUSIONS.length - 2);
    });

    it("sends only the policy's own patterns when the setting is off", async () => {
      const result = await resolveBackupTargets(
        'file',
        { paths: ['C:\\Users'], excludes: ['*.log'], skipAppCaches: false },
        'device-id'
      );
      expect(result[0]!.payload).toEqual({ paths: ['C:\\Users'], excludes: ['*.log'] });
    });

    it('never adds them to a whole-machine system image backup', async () => {
      mockDb.select.mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([{ osType: 'windows' }]),
        }),
      });
      const result = await resolveBackupTargets(
        'system_image',
        { includeSystemState: true, wholeMachine: true, excludes: ['/pagefile.sys'] },
        'device-id'
      );
      expect(result[0]!.payload.excludes).toEqual(['/pagefile.sys']);
    });
  });

  it('returns system_image target', async () => {
    const result = await resolveBackupTargets(
      'system_image',
      { includeSystemState: true },
      'device-id'
    );
    expect(result).toEqual([
      { commandType: 'backup_run', payload: { systemImage: true } },
    ]);
  });

  // #5493: wholeMachine=true fans out ONE snapshot carrying files + layout +
  // system state instead of a files-less system_image snapshot alongside a
  // files-only file snapshot. Root path is chosen server-side from the
  // device's osType, never trusted from the caller.
  it('returns a wholeMachine system_image target with OS root and excludes for linux', async () => {
    mockDb.select.mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue([{ osType: 'linux' }]),
      }),
    });

    const result = await resolveBackupTargets(
      'system_image',
      { includeSystemState: true, wholeMachine: true, excludes: ['/proc/**', '/sys/**'] },
      'device-id'
    );

    expect(result).toEqual([
      {
        commandType: 'backup_run',
        payload: {
          systemImage: true,
          wholeMachine: true,
          paths: ['/'],
          excludes: ['/proc/**', '/sys/**'],
        },
      },
    ]);
  });

  it('returns a wholeMachine system_image target with C:\\ root for windows', async () => {
    mockDb.select.mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue([{ osType: 'windows' }]),
      }),
    });

    const result = await resolveBackupTargets(
      'system_image',
      { includeSystemState: true, wholeMachine: true, excludes: [] },
      'device-id'
    );

    expect(result).toEqual([
      {
        commandType: 'backup_run',
        payload: {
          systemImage: true,
          wholeMachine: true,
          paths: ['C:\\'],
          excludes: [],
        },
      },
    ]);
  });

  it('returns the byte-identical legacy payload when wholeMachine is false', async () => {
    const result = await resolveBackupTargets(
      'system_image',
      { includeSystemState: true, wholeMachine: false, excludes: [] },
      'device-id'
    );
    expect(result).toEqual([
      { commandType: 'backup_run', payload: { systemImage: true } },
    ]);
  });

  // Review finding on #5572: osType is windows|macos|linux, but the original
  // `device?.osType === 'windows' ? 'C:\\' : '/'` silently sent EVERY
  // non-windows device — including macos, which is explicitly out of scope
  // (spec §12), and a device whose row couldn't be found at all — a
  // whole-machine job with paths:['/'] and the Linux exclude list. Both must
  // refuse loudly instead of walking the wrong filesystem or dispatching
  // nothing silently.
  it('refuses a wholeMachine target for a macOS device instead of defaulting to "/"', async () => {
    mockDb.select.mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue([{ osType: 'macos' }]),
      }),
    });

    await expect(
      resolveBackupTargets(
        'system_image',
        { includeSystemState: true, wholeMachine: true, excludes: [] },
        'device-id'
      )
    ).rejects.toThrow('whole-machine backup is not supported on macos');
  });

  it('refuses a wholeMachine target when the device row cannot be found', async () => {
    mockDb.select.mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue([]),
      }),
    });

    await expect(
      resolveBackupTargets(
        'system_image',
        { includeSystemState: true, wholeMachine: true, excludes: [] },
        'device-id'
      )
    ).rejects.toThrow('whole-machine backup is not supported on unknown');
  });

  it('returns one entry per discovered VM for hyperv minus excludes', async () => {
    // Chain: db.select({vmName}).from(hypervVms).where(eq(deviceId))
    mockDb.select.mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue([
          { vmName: 'DC-01' },
          { vmName: 'SQL-01' },
          { vmName: 'DevVM' },
        ]),
      }),
    });

    const result = await resolveBackupTargets(
      'hyperv',
      {
        exportPath: 'D:\\Backups',
        consistencyType: 'application',
        excludeVms: ['DevVM'],
      },
      'device-id'
    );

    expect(result).toHaveLength(2);
    expect(result[0]!).toEqual({
      commandType: 'hyperv_backup',
      payload: {
        vmName: 'DC-01',
        consistencyType: 'application',
      },
    });
    expect(result[1]!).toEqual({
      commandType: 'hyperv_backup',
      payload: {
        vmName: 'SQL-01',
        consistencyType: 'application',
      },
    });
  });

  describe('Hyper-V staging location (#13128)', () => {
    function mockVms(names: string[]) {
      mockDb.select.mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue(names.map((vmName) => ({ vmName }))),
        }),
      });
    }

    it('forwards targets.stagingDir on every hyperv_backup payload', async () => {
      mockVms(['DC-01', 'SQL-01']);
      const result = await resolveBackupTargets('hyperv', { stagingDir: 'D:\\S' }, 'device-id');
      expect(result.map((r) => r.payload)).toEqual([
        { vmName: 'DC-01', consistencyType: 'application', stagingDir: 'D:\\S' },
        { vmName: 'SQL-01', consistencyType: 'application', stagingDir: 'D:\\S' },
      ]);
    });

    it('omits it when unset', async () => {
      mockVms(['DC-01']);
      const result = await resolveBackupTargets('hyperv', {}, 'device-id');
      expect(result[0]!.payload).not.toHaveProperty('stagingDir');
    });

    it('drops an invalid stored value', async () => {
      mockVms(['DC-01']);
      const result = await resolveBackupTargets('hyperv', { stagingDir: '\\\\evil\\share' }, 'device-id');
      expect(result[0]!.payload).not.toHaveProperty('stagingDir');
    });
  });

  describe('Hyper-V backup method (#13229)', () => {
    const ORG_LISTED = '11111111-1111-4111-8111-111111111111';
    const ORG_OTHER = '22222222-2222-4222-8222-222222222222';

    function mockVms(names: string[]) {
      mockDb.select.mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue(names.map((vmName) => ({ vmName }))),
        }),
      });
    }

    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it('forwards backupMethod checkpoint on every hyperv_backup payload when the flag is on', async () => {
      vi.stubEnv('BACKUP_HYPERV_CHECKPOINT', 'on');
      mockVms(['DC-01', 'SQL-01']);
      const result = await resolveBackupTargets('hyperv', { method: 'checkpoint' }, 'device-id', ORG_LISTED);
      expect(result.map((r) => r.payload)).toEqual([
        { vmName: 'DC-01', consistencyType: 'application', backupMethod: 'checkpoint' },
        { vmName: 'SQL-01', consistencyType: 'application', backupMethod: 'checkpoint' },
      ]);
    });

    it('dispatches export while the flag is off', async () => {
      vi.stubEnv('BACKUP_HYPERV_CHECKPOINT', undefined);
      mockVms(['DC-01']);
      const result = await resolveBackupTargets(
        'hyperv',
        { consistencyType: 'crash', method: 'checkpoint', crashConsistentFallback: true, stagingDir: 'D:\\S' },
        'device-id',
        ORG_LISTED,
      );
      // Byte-for-byte today's export payload.
      expect(result[0]!.payload).toStrictEqual({ vmName: 'DC-01', consistencyType: 'crash', stagingDir: 'D:\\S' });
    });

    it('canary: only the listed org gets the checkpoint method', async () => {
      vi.stubEnv('BACKUP_HYPERV_CHECKPOINT', 'canary');
      vi.stubEnv('BACKUP_HYPERV_CHECKPOINT_ORG_IDS', ORG_LISTED);
      mockVms(['DC-01']);
      const listed = await resolveBackupTargets('hyperv', { method: 'checkpoint' }, 'device-id', ORG_LISTED);
      expect(listed[0]!.payload).toMatchObject({ backupMethod: 'checkpoint' });
      const other = await resolveBackupTargets('hyperv', { method: 'checkpoint' }, 'device-id', ORG_OTHER);
      expect(other[0]!.payload).toStrictEqual({ vmName: 'DC-01', consistencyType: 'application' });
      // No org at all (a caller that did not pass one) never gets a canary method.
      const none = await resolveBackupTargets('hyperv', { method: 'checkpoint' }, 'device-id');
      expect(none[0]!.payload).not.toHaveProperty('backupMethod');
    });

    it('forwards allowCrashConsistent only with method checkpoint', async () => {
      vi.stubEnv('BACKUP_HYPERV_CHECKPOINT', 'on');
      mockVms(['DC-01']);
      const checkpoint = await resolveBackupTargets(
        'hyperv', { method: 'checkpoint', crashConsistentFallback: true }, 'device-id', ORG_LISTED,
      );
      expect(checkpoint[0]!.payload).toMatchObject({ backupMethod: 'checkpoint', allowCrashConsistent: true });
      const exportMethod = await resolveBackupTargets(
        'hyperv', { method: 'export', crashConsistentFallback: true }, 'device-id', ORG_LISTED,
      );
      expect(exportMethod[0]!.payload).toStrictEqual({ vmName: 'DC-01', consistencyType: 'application' });
    });

    it('sends today\'s export payload for targets written before the method existed, flag on', async () => {
      vi.stubEnv('BACKUP_HYPERV_CHECKPOINT', 'on');
      mockVms(['DC-01']);
      const result = await resolveBackupTargets('hyperv', { consistencyType: 'application' }, 'device-id', ORG_LISTED);
      expect(result[0]!.payload).toStrictEqual({ vmName: 'DC-01', consistencyType: 'application' });
    });
  });

  it('returns empty array when all VMs excluded', async () => {
    mockDb.select.mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue([{ vmName: 'DevVM' }]),
      }),
    });

    const result = await resolveBackupTargets(
      'hyperv',
      { exportPath: 'D:\\Backups', excludeVms: ['DevVM'] },
      'device-id'
    );

    expect(result).toEqual([]);
  });

  it('returns one entry per database for mssql minus excludes', async () => {
    mockDb.select.mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue([
          {
            instanceName: 'SQLEXPRESS',
            databases: ['AppDB', 'AuthDB', 'tempdb'],
          },
        ]),
      }),
    });

    const result = await resolveBackupTargets(
      'mssql',
      {
        outputPath: 'D:\\SQLBackups',
        backupType: 'full',
        excludeDatabases: ['tempdb'],
      },
      'device-id'
    );

    expect(result).toHaveLength(2);
    expect(result[0]!.payload).toEqual({
      instance: 'SQLEXPRESS',
      database: 'AppDB',
      backupType: 'full',
    });
    expect(result[1]!.payload).toEqual({
      instance: 'SQLEXPRESS',
      database: 'AuthDB',
      backupType: 'full',
    });
  });

  it('handles multiple SQL instances', async () => {
    mockDb.select.mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue([
          { instanceName: 'MSSQLSERVER', databases: ['master', 'AppDB'] },
          { instanceName: 'SQLEXPRESS', databases: ['DevDB'] },
        ]),
      }),
    });

    const result = await resolveBackupTargets(
      'mssql',
      { outputPath: 'D:\\SQLBackups', backupType: 'differential' },
      'device-id'
    );

    expect(result).toHaveLength(3);
    expect(result[0]!.payload).toMatchObject({
      instance: 'MSSQLSERVER',
      database: 'master',
    });
    expect(result[1]!.payload).toMatchObject({
      instance: 'MSSQLSERVER',
      database: 'AppDB',
    });
    expect(result[2]!.payload).toMatchObject({
      instance: 'SQLEXPRESS',
      database: 'DevDB',
    });
  });

  it('extracts database names from discovered MSSQL database objects', async () => {
    mockDb.select.mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue([
          {
            instanceName: 'MSSQLSERVER',
            databases: [
              { name: 'master' },
              { name: 'AppDB' },
            ],
          },
        ]),
      }),
    });

    const result = await resolveBackupTargets(
      'mssql',
      { backupType: 'full' },
      'device-id'
    );

    expect(result).toHaveLength(2);
    expect(result[0]!.payload).toMatchObject({
      instance: 'MSSQLSERVER',
      database: 'master',
    });
    expect(result[1]!.payload).toMatchObject({
      instance: 'MSSQLSERVER',
      database: 'AppDB',
    });
  });

  it('defaults backupType to full for mssql when not specified', async () => {
    mockDb.select.mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue([
          { instanceName: 'SQL01', databases: ['TestDB'] },
        ]),
      }),
    });

    const result = await resolveBackupTargets(
      'mssql',
      { outputPath: 'D:\\Backups' },
      'device-id'
    );

    expect(result).toHaveLength(1);
    expect(result[0]!.payload).toMatchObject({ backupType: 'full' });
  });

  it('defaults consistencyType to application for hyperv', async () => {
    mockDb.select.mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue([{ vmName: 'VM-01' }]),
      }),
    });

    const result = await resolveBackupTargets(
      'hyperv',
      { exportPath: 'D:\\Backups' },
      'device-id'
    );

    expect(result[0]!.payload).toMatchObject({
      consistencyType: 'application',
    });
  });

  it('returns empty array for unknown mode', async () => {
    const result = await resolveBackupTargets(
      'unknown' as any,
      {},
      'device-id'
    );
    expect(result).toEqual([]);
  });

  // #6001: this case used to assert `{ paths: [] }` was emitted. That payload
  // could only ever produce the agent's "backup_run payload has no paths"
  // bounce at 0s, so file mode now refuses at the server instead — the job is
  // marked failed with an actionable reason before anything reaches a device.
  it('refuses file mode with no paths rather than dispatching an empty list', async () => {
    await expect(resolveBackupTargets('file', {}, 'device-id')).rejects.toThrow(
      EmptyBackupPathsError
    );
    await expect(resolveBackupTargets('file', { paths: [] }, 'device-id')).rejects.toThrow(
      EmptyBackupPathsError
    );
  });

  it('refuses file mode whose paths are only blank strings', async () => {
    // A whitespace-only entry is not a path — admitting it would hand the agent
    // a list it discards, reproducing the same 0s failure the refusal exists to
    // prevent.
    await expect(
      resolveBackupTargets('file', { paths: ['', '   '] }, 'device-id')
    ).rejects.toThrow(EmptyBackupPathsError);
  });

  it('warns when normalization drops SOME path entries rather than dropping them silently', async () => {
    // A selection that lost entries is not the selection the tech configured.
    // The job still succeeds on what is left (refusing the whole run would be
    // worse), so the log line is the only trail explaining why one folder
    // stopped being backed up.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const result = await resolveBackupTargets(
        'file',
        { paths: ['C:\\Users', '', null as unknown as string, '   '], skipAppCaches: false },
        'device-id'
      );
      expect(result[0]!.payload).toEqual({ paths: ['C:\\Users'] });
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]![0]).toContain('Dropped 3 unusable path entries');
      expect(warn.mock.calls[0]![0]).toContain('device-id');
    } finally {
      warn.mockRestore();
    }
  });

  it('does not warn when every configured path is usable', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await resolveBackupTargets('file', { paths: ['/data', '/etc'] }, 'device-id');
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('trims surrounding whitespace off dispatched paths', async () => {
    const result = await resolveBackupTargets('file', { paths: ['  C:\\Users  '], skipAppCaches: false }, 'device-id');
    expect(result).toEqual([
      { commandType: 'backup_run', payload: { paths: ['C:\\Users'] } },
    ]);
  });
});

describe('processCleanupExpiredSnapshots — GC wiring', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockDb.selectDistinct.mockReset();
    cleanupExpiredSnapshotsMock.mockReset();
    sweepUnreferencedBackupObjectsMock.mockReset();
  });

  it('runs the GC sweep exactly once, after row-level retention has completed for every org', async () => {
    mockDb.selectDistinct.mockReturnValue({
      from: vi.fn().mockResolvedValue([{ orgId: 'org-a' }, { orgId: 'org-b' }]),
    });
    cleanupExpiredSnapshotsMock.mockResolvedValue({
      deleted: 1,
      skippedLegalHold: 0,
      skippedImmutable: 0,
      prunedByMaxVersions: 0,
      failed: 0,
    });
    sweepUnreferencedBackupObjectsMock.mockResolvedValue({
      deleted: 5, skippedIdentities: 2, blockedIdentities: 1,
      retiredSwept: 1, orphansSwept: 2, unrecordedKept: 0, deferredIdentities: 0, unreachableIdentities: 0,
    });

    const result = await processCleanupExpiredSnapshots();

    // Row-level retention for both orgs happens before the sweep is called.
    expect(cleanupExpiredSnapshotsMock).toHaveBeenCalledTimes(2);
    expect(cleanupExpiredSnapshotsMock).toHaveBeenNthCalledWith(1, 'org-a');
    expect(cleanupExpiredSnapshotsMock).toHaveBeenNthCalledWith(2, 'org-b');
    expect(sweepUnreferencedBackupObjectsMock).toHaveBeenCalledTimes(1);
    // Sweep is storage-identity-scoped, not org-scoped — called once total, not once per org.
    expect(result).toEqual({
      deleted: 2,
      skipped: 0,
      prunedByMaxVersions: 0,
      failed: 0,
      gcDeleted: 5,
      gcSkippedIdentities: 2,
      gcBlockedIdentities: 1,
      gcRetiredSwept: 1,
      gcOrphansSwept: 2,
      gcUnrecordedKept: 0,
      gcDeferredIdentities: 0,
      gcUnreachableIdentities: 0,
    });
  });

  it('does not fail the retention run when the GC sweep throws', async () => {
    mockDb.selectDistinct.mockReturnValue({
      from: vi.fn().mockResolvedValue([{ orgId: 'org-a' }]),
    });
    cleanupExpiredSnapshotsMock.mockResolvedValue({
      deleted: 3,
      skippedLegalHold: 1,
      skippedImmutable: 0,
      prunedByMaxVersions: 0,
      failed: 0,
    });
    sweepUnreferencedBackupObjectsMock.mockRejectedValue(new Error('S3 listing failed'));

    // Must resolve, not reject — a GC failure isn't a retention-run failure.
    const result = await processCleanupExpiredSnapshots();

    expect(result.deleted).toBe(3);
    expect(result.skipped).toBe(1);
    expect(result.gcDeleted).toBe(0);
    expect(result.gcSkippedIdentities).toBe(0);
    expect(result.gcBlockedIdentities).toBe(0);
    expect(result.gcRetiredSwept).toBe(0);
    expect(result.gcOrphansSwept).toBe(0);
    expect(result.gcDeferredIdentities).toBe(0);
    expect(result.gcUnreachableIdentities).toBe(0);
    // A thrown GC sweep is escalated to Sentry (retention run still succeeds).
    expect(captureExceptionMock).toHaveBeenCalledTimes(1);
  });

  it('still runs the sweep when there are no orgs with snapshots (row-level retention is a no-op)', async () => {
    mockDb.selectDistinct.mockReturnValue({
      from: vi.fn().mockResolvedValue([]),
    });
    sweepUnreferencedBackupObjectsMock.mockResolvedValue({
      deleted: 0, skippedIdentities: 0, blockedIdentities: 0,
      retiredSwept: 0, orphansSwept: 0, unrecordedKept: 0, deferredIdentities: 0, unreachableIdentities: 0,
    });

    const result = await processCleanupExpiredSnapshots();

    expect(cleanupExpiredSnapshotsMock).not.toHaveBeenCalled();
    expect(sweepUnreferencedBackupObjectsMock).toHaveBeenCalledTimes(1);
    expect(result).toEqual({
      deleted: 0,
      skipped: 0,
      prunedByMaxVersions: 0,
      failed: 0,
      gcDeleted: 0,
      gcSkippedIdentities: 0,
      gcBlockedIdentities: 0,
      gcRetiredSwept: 0,
      gcOrphansSwept: 0,
      gcUnrecordedKept: 0,
      gcDeferredIdentities: 0,
      gcUnreachableIdentities: 0,
    });
  });

  it('D17: a per-row cleanup failure does not prevent the GC sweep, but still fails the job at the end', async () => {
    // Before the fix, cleanupExpiredSnapshots threw straight out of
    // processCleanupExpiredSnapshots on a per-row FK violation, so the GC
    // sweep below (which runs AFTER row-level retention in the same job) was
    // never reached. Row-level isolation now lives inside
    // cleanupExpiredSnapshots itself (it resolves with a `failed` count
    // instead of throwing), but this job must still (a) always run the sweep
    // and (b) still end up as a FAILED BullMQ job so the failure is visible
    // — just only after the sweep has already run.
    mockDb.selectDistinct.mockReturnValue({
      from: vi.fn().mockResolvedValue([{ orgId: 'org-a' }]),
    });
    cleanupExpiredSnapshotsMock.mockResolvedValue({
      deleted: 1,
      skippedLegalHold: 0,
      skippedImmutable: 0,
      prunedByMaxVersions: 0,
      failed: 1,
    });
    sweepUnreferencedBackupObjectsMock.mockResolvedValue({
      deleted: 5, skippedIdentities: 0, blockedIdentities: 0,
      retiredSwept: 0, orphansSwept: 0, unrecordedKept: 0, deferredIdentities: 0, unreachableIdentities: 0,
    });

    await expect(processCleanupExpiredSnapshots()).rejects.toThrow(/1 snapshot row delete\(s\) failed/);

    // The sweep must have been called despite the row-level failure — this is
    // the assertion that would have failed before the fix, since the old code
    // threw straight out of cleanupExpiredSnapshots before the sweep line was
    // ever reached.
    expect(sweepUnreferencedBackupObjectsMock).toHaveBeenCalledTimes(1);
  });

  describe('time budget and resume cursors (#12061)', () => {
    const okRetention = {
      deleted: 0, skippedLegalHold: 0, skippedImmutable: 0, prunedByMaxVersions: 0, failed: 0,
    };
    const okSweep = {
      deleted: 0, skippedIdentities: 0, blockedIdentities: 0,
      retiredSwept: 0, orphansSwept: 0, unrecordedKept: 0, deferredIdentities: 0, unreachableIdentities: 0,
    };

    it('walks orgs in id order starting at the retention cursor, wrapping around to the ones before it', async () => {
      mockDb.selectDistinct.mockReturnValue({
        from: vi.fn().mockResolvedValue([{ orgId: 'org-c' }, { orgId: 'org-a' }, { orgId: 'org-b' }]),
      });
      cleanupExpiredSnapshotsMock.mockResolvedValue(okRetention);
      sweepUnreferencedBackupObjectsMock.mockResolvedValue(okSweep);
      const saveCursors = vi.fn();

      await processCleanupExpiredSnapshots({ retentionCursor: 'org-b', saveCursors });

      expect(cleanupExpiredSnapshotsMock.mock.calls.map(([orgId]) => orgId)).toEqual(['org-b', 'org-c', 'org-a']);
      // Every org ran: the next run starts from the beginning again.
      expect(saveCursors).toHaveBeenCalledWith({ retention: null, gc: null });
    });

    it('stops retention between orgs once its deadline passes, records where to resume, and still runs the sweep', async () => {
      mockDb.selectDistinct.mockReturnValue({
        from: vi.fn().mockResolvedValue([{ orgId: 'org-a' }, { orgId: 'org-b' }, { orgId: 'org-c' }]),
      });
      cleanupExpiredSnapshotsMock.mockResolvedValue(okRetention);
      sweepUnreferencedBackupObjectsMock.mockResolvedValue({ ...okSweep, resumeCursor: 'gc-next' });
      const saveCursors = vi.fn();
      const gcDeadlineMs = Date.now() + 60_000;

      const result = await processCleanupExpiredSnapshots({
        retentionDeadlineMs: Date.now() - 1,
        gcDeadlineMs,
        gcCursor: 'gc-prev',
        saveCursors,
      });

      // At least one org always runs, so retention makes progress however small the budget.
      expect(cleanupExpiredSnapshotsMock.mock.calls.map(([orgId]) => orgId)).toEqual(['org-a']);
      expect(result.retentionDeferredOrgs).toBe(2);
      expect(sweepUnreferencedBackupObjectsMock).toHaveBeenCalledWith({ deadlineMs: gcDeadlineMs, resumeCursor: 'gc-prev' });
      expect(saveCursors).toHaveBeenCalledWith({ retention: 'org-b', gc: 'gc-next' });
    });

    it('an org whose retention pass throws does not hold back the orgs after it or the sweep, and fails the run at the end', async () => {
      mockDb.selectDistinct.mockReturnValue({
        from: vi.fn().mockResolvedValue([{ orgId: 'org-a' }, { orgId: 'org-b' }]),
      });
      cleanupExpiredSnapshotsMock
        .mockRejectedValueOnce(new Error('candidate query failed'))
        .mockResolvedValueOnce(okRetention);
      sweepUnreferencedBackupObjectsMock.mockResolvedValue(okSweep);
      const saveCursors = vi.fn();

      await expect(processCleanupExpiredSnapshots({ saveCursors })).rejects.toThrow(/retention failed for 1 org/);

      expect(cleanupExpiredSnapshotsMock.mock.calls.map(([orgId]) => orgId)).toEqual(['org-a', 'org-b']);
      expect(sweepUnreferencedBackupObjectsMock).toHaveBeenCalledTimes(1);
      expect(saveCursors).toHaveBeenCalledWith({ retention: null, gc: null });
    });

    it('keeps the previous sweep cursor when the sweep throws', async () => {
      mockDb.selectDistinct.mockReturnValue({ from: vi.fn().mockResolvedValue([]) });
      sweepUnreferencedBackupObjectsMock.mockRejectedValue(new Error('listing failed'));
      const saveCursors = vi.fn();

      await processCleanupExpiredSnapshots({ gcCursor: 'gc-prev', saveCursors });

      expect(saveCursors).toHaveBeenCalledWith({ retention: null, gc: 'gc-prev' });
    });

    it('saves cursors before failing the job for a per-row delete failure', async () => {
      mockDb.selectDistinct.mockReturnValue({ from: vi.fn().mockResolvedValue([{ orgId: 'org-a' }]) });
      cleanupExpiredSnapshotsMock.mockResolvedValue({ ...okRetention, failed: 1 });
      sweepUnreferencedBackupObjectsMock.mockResolvedValue({ ...okSweep, resumeCursor: 'gc-next' });
      const saveCursors = vi.fn();

      await expect(processCleanupExpiredSnapshots({ saveCursors })).rejects.toThrow(/1 snapshot row delete/);
      expect(saveCursors).toHaveBeenCalledWith({ retention: null, gc: 'gc-next' });
    });
  });

  it('#12061: a cleanup job left on the shared backup queue completes without running cleanup there', async () => {
    const result = await __testOnly.processBackupQueueJob({
      name: 'cleanup-expired-snapshots',
      data: { type: 'cleanup-expired-snapshots' },
    } as never);

    expect(result).toEqual({ skipped: 'moved-to-backup-snapshot-cleanup-queue' });
    expect(mockDb.selectDistinct).not.toHaveBeenCalled();
    expect(cleanupExpiredSnapshotsMock).not.toHaveBeenCalled();
    expect(sweepUnreferencedBackupObjectsMock).not.toHaveBeenCalled();
  });

  it('handles cleanup-expired-snapshots OUTSIDE the blanket runWithSystemDbAccess wrap (D18 W01 §3.7)', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const source = fs.readFileSync(path.resolve(__dirname, './backupWorker.ts'), 'utf-8');

    const cleanupBranchIndex = source.indexOf("data.type === 'cleanup-expired-snapshots'");
    const blanketWrapIndex = source.indexOf('return runWithSystemDbAccess(async () => {');
    const switchCleanupCaseIndex = source.indexOf("case 'cleanup-expired-snapshots':");

    expect(cleanupBranchIndex).toBeGreaterThan(-1);
    expect(blanketWrapIndex).toBeGreaterThan(-1);
    // The special-cased branch must appear BEFORE the blanket wrap.
    expect(cleanupBranchIndex).toBeLessThan(blanketWrapIndex);
    // The switch inside the blanket wrap must no longer have its own
    // 'cleanup-expired-snapshots' case.
    expect(switchCleanupCaseIndex).toBe(-1);
  });
});

// #3000: `processResults` is the queue-side hop that carries the agent's own
// terminal status into persistence. `data.result.status` here is the OUTER
// completed/failed status, so the agent's `partial` can only travel on the
// separate `agentStatus` key — this pins that it is actually forwarded.
describe('processResults — agent terminal status hop (#3000)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('forwards agentStatus to persistence alongside the outer result status', async () => {
    await __testOnly.processResults({
      jobId: 'job-1',
      orgId: 'org-1',
      deviceId: 'device-1',
      result: {
        status: 'completed',
        agentStatus: 'partial',
        snapshotId: 'snap-1',
        filesBackedUp: 1,
        errorCount: 21,
      },
    } as any);

    expect(applyBackupCommandResultToJobMock).toHaveBeenCalledWith(
      expect.objectContaining({
        jobId: 'job-1',
        resultStatus: 'completed',
        agentStatus: 'partial',
      })
    );
  });

  it('clears the stored copy with the record, and leaves a result that was recorded before alone', async () => {
    const data = { jobId: 'job-1', orgId: 'org-1', deviceId: 'device-1', result: { status: 'completed', snapshotId: 'snap-1' } } as any;
    expect(await __testOnly.processResults(data)).toEqual({ processed: true });
    expect(receivedResultMock.clearReceivedResult).toHaveBeenCalledExactlyOnceWith('job-1');

    receivedResultMock.receivedResultWasRecorded.mockResolvedValueOnce(true);
    expect(await __testOnly.processResults(data)).toEqual({ processed: false });
    expect(applyBackupCommandResultToJobMock).toHaveBeenCalledTimes(1);
  });

  it('leaves agentStatus undefined for a legacy agent that sends none', async () => {
    await __testOnly.processResults({
      jobId: 'job-1',
      orgId: 'org-1',
      deviceId: 'device-1',
      result: { status: 'completed', snapshotId: 'snap-1' },
    } as any);

    expect(applyBackupCommandResultToJobMock).toHaveBeenCalledWith(
      expect.objectContaining({ resultStatus: 'completed', agentStatus: undefined })
    );
  });
});

// #3260: a malformed `result` payload used to report
// `Malformed backup result payload: expected object, received null` with no
// indication of WHICH field was wrong, because the old message only joined
// `issue.message` and dropped `issue.path` — indistinguishable from "some
// named field inside the payload is null". describeZodIssues fixes this by
// rendering an issue's empty path as the literal `<root>` instead of
// silently omitting it.
//
// NOTE: a literal top-level `result: null` cannot be driven through this
// function as a regression case — `data.result.status` (evaluated one line
// above the schema parse, to capture the outer command status) dereferences
// `data.result` before `backupCommandResultSchema.safeParse` ever runs, so a
// null `result` throws a TypeError instead of reaching the malformed-payload
// branch this test targets. An array reproduces the same root-level
// "expected object" Zod failure (empty `issue.path`) without that crash, so
// it exercises the same describeZodIssues code path #3260 was about.
describe('processResults — malformed payload path rendering (#3260)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('labels a root-level schema failure as <root> instead of dropping the path', async () => {
    await __testOnly.processResults({
      jobId: 'job-1',
      orgId: 'org-1',
      deviceId: 'device-1',
      result: [],
    } as any);

    expect(markBackupJobFailedIfInFlightMock).toHaveBeenCalledWith(
      'job-1',
      expect.stringMatching(/^Malformed backup result payload:.*<root>/)
    );
  });

  it('labels a malformed named field with its own path, not <root>', async () => {
    await __testOnly.processResults({
      jobId: 'job-1',
      orgId: 'org-1',
      deviceId: 'device-1',
      // filesBackedUp must be a nonnegative int — a negative number fails
      // validation at a named path, which must NOT collapse to <root>.
      result: { status: 'completed', filesBackedUp: -1 },
    } as any);

    const [, message] = markBackupJobFailedIfInFlightMock.mock.calls[0]!;
    expect(message).toMatch(/^Malformed backup result payload:/);
    expect(message).toContain('filesBackedUp');
    expect(message).not.toContain('<root>');
  });
});

describe('processDispatchBackup (wave 3.5b #4084 — dispatch via facade)', () => {
  const DATA = { type: 'dispatch-backup' as const, jobId: 'job-1', configId: 'config-1', orgId: 'org-1', deviceId: 'device-1' };
  const CONFIG_ROW = { id: 'config-1', orgId: 'org-1', provider: 'local', providerConfig: {}, encryption: false };
  const S3_CONFIG_ROW = {
    id: 'config-1',
    orgId: 'org-1',
    provider: 's3',
    providerConfig: { endpoint: 'https://storage.example.com', bucket: 'backups', region: 'us-east-1', accessKey: 'AK', secretKey: 'SK' },
    encryption: false,
  };
  let configRow: Record<string, unknown> = CONFIG_ROW;
  let manifestVersion: number | null = null;
  let seedVersion: number | null = null;
  let seedSeriesRows: unknown[] = [];
  let stampedOrdinal: number | null = null;
  let boundSeries: string | null = null;
  let attestedRows: unknown[] = [];
  let ordinaryRows: {id: string; snapshotId: string; manifestSha256: string; manifestKey: string; manifestSize: number}[] = [];
  const updateLog: Array<{ table: unknown; payload: Record<string, unknown>; where?: unknown }> = [];
  let helperProtocols: { backupWriteProtocolVersion: number | null; backupIntegrityProtocolVersion: number | null } = REPORTED_OLD_HELPER;
  let jobStatusRows: Array<{ status: string }> = [];
  let catchUpJobRows: Array<Record<string, unknown>> = [];
  let catchUpClaimRows: Array<{ id: string }> = [{ id: 'job-1' }];
  /** The row of a dispatch that no worker has taken yet. */
  let dispatchClaimRows: Array<{ id: string }> = [{ id: 'job-1' }];
  // The suites below pin exact payload bytes, so the default job runs with
  // application caches NOT skipped (#14580); the #14580 case overrides it.
  const DEFAULT_MODE_TARGETS = { paths: ['/data'], skipAppCaches: false };
  let jobModeTargets: Record<string, unknown> = DEFAULT_MODE_TARGETS;
  const selectWhereLog: Array<{ keys: string[]; where: unknown }> = [];

  // Route every db.select() call by the shape of its column-selector argument
  // (all these queries hit different tables/columns, real schema refs — not
  // stringly-typed, so we key off which fields were requested).
  function wireSelects(currentOrgId = 'org-1', jobRowVisible = true) {
    mockDb.select.mockImplementation(((cols?: Record<string, unknown>) => {
      const keys = cols ? Object.keys(cols) : [];
      let rows: unknown[];
      if (keys.length === 0) {
        rows = [configRow]; // config load: db.select() with no arg
      } else if (keys.length === 1 && keys[0] === 'status') {
        rows = jobStatusRows; // job status reads: never cancelled by default
      } else if (keys.length === 1 && keys[0] === 'orgId') {
        rows = [{ orgId: currentOrgId }];
      } else if (keys[0] === 'agentId') {
        rows = [{ agentId: 'agent-1', ...helperProtocols }]; // device -> agent lookup + reported helper protocols
      } else if (keys.includes('catchUpUntil')) {
        rows = catchUpJobRows; // #11013: the row a catch-up dispatch re-validates
      } else if (keys.includes('featureLinkId')) {
        // job mode lookup
        rows = jobRowVisible ? [{ featureLinkId: null, backupMode: 'file', modeTargets: jobModeTargets,
          ...(keys.includes('seedOrdinal') ? {seedOrdinal: stampedOrdinal} : {}) }] : [];
      } else if (keys.length === 2 && keys.includes('id') && keys.includes('snapshotId')) {
        rows = []; // D18 W01: stampDispatchPinAndIdentity's base-candidate lookup — no eligible base by default
      } else if (keys.includes('retirementId')) {
        // #6351: stampDispatchPinAndIdentity's fallback-reason probe — runs
        // only when no base was selected, and only feeds the log line.
        rows = [];
      } else if (keys[0] === 'seedSeriesId' && (keys.length === 1 || (keys.length === 2 && keys[1] === 'seedOrdinal'))) {
        rows = [{ seedSeriesId: boundSeries, ...(keys.includes('seedOrdinal') ? {seedOrdinal: stampedOrdinal} : {}) }];
      } else if (keys.includes('integrityVersion') && keys.includes('incarnationStartedAt')) {
        rows = seedVersion === null ? [] : [{ manifestVersion, seedVersion, integrityVersion: 1, incarnationStartedAt: null }];
      } else if (keys.includes('manifestSha256')) {
        rows = updateLog.some(u => u.payload.closeReason === 'base_lost') ? ordinaryRows : attestedRows;
      } else if (keys.includes('ordinal') && keys.includes('base')) {
        rows = seedSeriesRows;
      } else if (keys.length === 1 && keys[0] === 'id' && seedVersion === 2) {
        rows = []; // no retirement
      } else if (keys.length === 1 && keys[0] === 'id' && updateLog.some(u => u.payload.closeReason === 'base_lost')) {
        // The following run sees the ordinary full backup from the preceding dispatch.
        rows = ordinaryRows.length ? [] : [{id: 'prior-complete'}];
      } else {
        throw new Error(`unexpected select shape: ${JSON.stringify(keys)}`);
      }
      return {
        from: vi.fn().mockReturnValue({
          innerJoin: vi.fn().mockReturnValue({
            innerJoin: vi.fn().mockReturnThis(),
            where: vi.fn().mockReturnValue({limit: vi.fn().mockResolvedValue(rows)}),
            leftJoin: vi.fn().mockReturnValue({
              where: vi.fn((where: unknown) => {
                selectWhereLog.push({ keys, where });
                return { orderBy: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue(rows) }) };
              }),
            }),
          }),
          leftJoin: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue(rows),
            }),
          }),
          where: vi.fn((where: unknown) => {
            selectWhereLog.push({ keys, where });
            return {
              limit: vi.fn().mockResolvedValue(rows),
              for: vi.fn().mockResolvedValue(keys[0] === 'id' && ordinaryRows.length ? ordinaryRows : rows),
            };
          }),
        }),
      };
    }) as never);
  }

  function wireUpdates() {
    mockDb.update.mockImplementation(((table: unknown) => ({
      set: (payload: Record<string, unknown>) => ({
        where: (where?: unknown) => {
          updateLog.push({ table, payload, where });
          // Awaitable as-is, and `.returning()`-able for the conditional writes.
          const settled = Promise.resolve([]) as Promise<unknown[]> & { returning?: () => Promise<unknown[]> };
          const waited = payload.catchUpUntil === null || !('dispatchClaimedAt' in payload);
          settled.returning = async () => (waited ? catchUpClaimRows : dispatchClaimRows);
          return settled;
        },
      }),
    })) as never);
  }

  beforeEach(() => {
    vi.clearAllMocks();
    updateLog.length = 0;
    selectWhereLog.length = 0;
    helperProtocols = REPORTED_OLD_HELPER;
    configRow = CONFIG_ROW;
    manifestVersion = null;
    seedVersion = null;
    seedSeriesRows = [];
    stampedOrdinal = null;
    boundSeries = null;
    attestedRows = [];
    ordinaryRows = [];
    jobStatusRows = [];
    catchUpJobRows = [];
    catchUpClaimRows = [{ id: 'job-1' }];
    dispatchClaimRows = [{ id: 'job-1' }];
    jobModeTargets = DEFAULT_MODE_TARGETS;
    wireSelects();
    wireUpdates();
    agentRelayMock.isAgentConnectedAnywhere.mockReset();
    agentRelayMock.isAgentConnectedAnywhere.mockResolvedValue(true);
    agentRelayMock.dispatchCommandToAgent.mockResolvedValue({ status: 'sent', via: 'local' });
  });

  it('a dispatched file backup carries the built-in cache exclusions when its job does not turn them off (#14580)', async () => {
    jobModeTargets = { paths: ['/data'], excludes: ['*.log'] };
    expect(await __testOnly.processDispatchBackup(DATA as never)).toEqual({ dispatched: true });
    const [, command] = agentRelayMock.dispatchCommandToAgent.mock.calls[0] as unknown as [string, { type: string; payload: Record<string, unknown> }];
    expect(command.type).toBe('backup_run');
    expect(command.payload.excludes).toEqual(['*.log', ...BACKUP_APP_CACHE_EXCLUSIONS]);
  });

  it("a dispatched file backup carries only the policy's own exclusions when they are turned off (#14580)", async () => {
    jobModeTargets = { paths: ['/data'], excludes: ['*.log'], skipAppCaches: false };
    expect(await __testOnly.processDispatchBackup(DATA as never)).toEqual({ dispatched: true });
    const [, command] = agentRelayMock.dispatchCommandToAgent.mock.calls[0] as unknown as [string, { payload: Record<string, unknown> }];
    expect(command.payload.excludes).toEqual(['*.log']);
  });

  describe('writes address the job row the payload describes, not the id alone', () => {
    // Every string reachable from a drizzle condition (column names, bound values).
    function conditionStrings(node: unknown, seen = new Set<unknown>(), acc: string[] = []): string[] {
      if (typeof node === 'string') { acc.push(node); return acc; }
      if (node === null || typeof node !== 'object' || seen.has(node)) return acc;
      seen.add(node);
      for (const value of Array.isArray(node) ? node : Object.values(node as Record<string, unknown>)) {
        conditionStrings(value, seen, acc);
      }
      return acc;
    }

    it.each([null, 0, 1, 2])('filters v4 bases before sorting for manifest protocol %s', async (version) => {
      seedVersion = 0;
      manifestVersion = version;
      await __testOnly.processDispatchBackup(DATA as never);
      const query = selectWhereLog.find(entry => entry.keys.includes('manifestSha256'));
      expect(query).toBeDefined();
      expect(conditionStrings(query!.where).some(value => value.includes('manifestFormatVersion'))).toBe(version !== 1);
    });

    it('fails a job for a missing config only where the row has the queued org, device and configuration', async () => {
      configRow = undefined as unknown as Record<string, unknown>;

      await __testOnly.processDispatchBackup(DATA as any);

      const failed = updateLog.find((entry) => entry.payload.status === 'failed');
      expect(failed).toBeDefined();
      const strings = conditionStrings(failed!.where);
      expect(strings).toEqual(expect.arrayContaining(['job-1', 'org-1', 'device-1', 'config-1']));
    });

    it('fails a job whose command reached no agent only where the row has the queued org, device and configuration', async () => {
      agentRelayMock.dispatchCommandToAgent.mockResolvedValue({ status: 'offline' });
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

      await __testOnly.processDispatchBackup(DATA as any);

      const failed = updateLog.filter((entry) => entry.payload.status === 'failed');
      expect(failed.length).toBeGreaterThan(0);
      for (const entry of failed) {
        expect(conditionStrings(entry.where)).toEqual(expect.arrayContaining(['job-1', 'org-1', 'device-1', 'config-1']));
      }
      warn.mockRestore();
    });

    it('fails a job that could not be queued again while waiting only where the row has the queued org, device and configuration', async () => {
      helperProtocols = UNREPORTED_HELPER;
      enqueueCapabilityWaitMock.mockRejectedValueOnce(new Error('queue unavailable'));

      await expect(__testOnly.processDispatchBackup(DATA as any)).rejects.toThrow('queue unavailable');

      const failed = updateLog.filter((entry) => entry.payload.status === 'failed');
      expect(failed).toHaveLength(1);
      expect(conditionStrings(failed[0]!.where)).toEqual(expect.arrayContaining(['job-1', 'org-1', 'device-1', 'config-1']));
    });
  });

  describe('missed-schedule catch-up (#11013)', () => {
    const hoursFromNow = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString();
    const pendingCatchUpRow = (overrides: Record<string, unknown> = {}) => ({
      status: 'pending',
      catchUpUntil: new Date(Date.now() + 3_600_000),
      featureLinkId: 'link-1',
      configId: 'config-1',
      deviceId: 'device-1',
      ...overrides,
    });
    const currentPolicy = (overrides: Record<string, unknown> = {}) => ({
      settings: { schedule: { frequency: 'daily', time: '05:00' } },
      featureLinkId: 'link-1',
      configId: 'config-1',
      ...overrides,
    });

    beforeEach(() => {
      resolveBackupConfigForDeviceMock.mockReset();
      resolveBackupConfigForDeviceMock.mockResolvedValue(currentPolicy());
    });

    describe('a scheduled dispatch that finds the device offline', () => {
      it('leaves the job pending with catch_up_until instead of failing it', async () => {
        agentRelayMock.isAgentConnectedAnywhere.mockResolvedValue(false);
        const catchUpUntil = hoursFromNow(20);

        const result = await __testOnly.processDispatchBackup({ ...DATA, catchUpUntil } as any);

        expect(result).toEqual({ dispatched: false });
        expect(agentRelayMock.dispatchCommandToAgent).not.toHaveBeenCalled();
        expect(updateLog.some((u) => u.payload.status === 'failed')).toBe(false);
        expect(updateLog).toEqual([
          expect.objectContaining({ payload: expect.objectContaining({ catchUpUntil: new Date(catchUpUntil) }) }),
        ]);
      });

      it('stamps the config generation it was queued against, so an edit while waiting still fails closed', async () => {
        agentRelayMock.isAgentConnectedAnywhere.mockResolvedValue(false);
        configRow = { ...CONFIG_ROW, approvalGeneration: 7 };

        await __testOnly.processDispatchBackup({ ...DATA, configGeneration: 7, catchUpUntil: hoursFromNow(20) } as any);

        expect(updateLog[0]?.payload.catchUpConfigGeneration).toBe(7);
      });

      it('defers the same way when the device has no agent id at all', async () => {
        mockDb.select.mockImplementation(((cols?: Record<string, unknown>) => {
          const keys = cols ? Object.keys(cols) : [];
          const rows = keys.length === 0 ? [configRow]
            : keys[0] === 'agentId' ? [{ agentId: null, ...helperProtocols }]
            : [];
          return { from: () => ({ where: () => ({ limit: async () => rows }) }) };
        }) as never);
        const catchUpUntil = hoursFromNow(20);

        const result = await __testOnly.processDispatchBackup({ ...DATA, catchUpUntil } as any);

        expect(result).toEqual({ dispatched: false });
        expect(updateLog.some((u) => u.payload.status === 'failed')).toBe(false);
        expect(updateLog[0]?.payload.catchUpUntil).toEqual(new Date(catchUpUntil));
      });

      it('fails with the Missed reason when the window has already closed', async () => {
        agentRelayMock.isAgentConnectedAnywhere.mockResolvedValue(false);

        await __testOnly.processDispatchBackup({ ...DATA, catchUpUntil: hoursFromNow(-1) } as any);

        expect(updateLog.some((u) => u.payload.status === 'failed'
          && u.payload.errorLog === 'Missed: device was offline for the whole catch-up window')).toBe(true);
      });

      it('keeps failing immediately when the job carries no window (toggle off, manual)', async () => {
        agentRelayMock.isAgentConnectedAnywhere.mockResolvedValue(false);

        await __testOnly.processDispatchBackup(DATA as any);

        expect(updateLog.some((u) => u.payload.status === 'failed' && u.payload.errorLog === 'Agent not connected')).toBe(true);
        expect(updateLog.some((u) => 'catchUpUntil' in u.payload)).toBe(false);
      });

      it('checks a seed hold even on an immediate reconnect before claiming the job', async () => {
        vi.stubEnv('BACKUP_PROGRESSIVE_SEEDING', 'on');
        try {
          agentRelayMock.isAgentConnectedAnywhere.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
          seedCatchUpDue.mockResolvedValueOnce(false);
          const result = await __testOnly.processDispatchBackup({...DATA, catchUpUntil: hoursFromNow(20)} as never);
          expect(result).toEqual({dispatched: false});
          expect(seedCatchUpDue).toHaveBeenCalledWith(expect.objectContaining({catchUpDispatch: true}));
          expect(updateLog.some(u => u.payload.catchUpUntil === null)).toBe(false);
        } finally {
          vi.unstubAllEnvs();
        }
      });

      it('dispatches at once when the agent connected while the row was being stamped', async () => {
        // A connect whose sweep ran before the stamp committed saw nothing to run.
        agentRelayMock.isAgentConnectedAnywhere
          .mockResolvedValueOnce(false)
          .mockResolvedValueOnce(true);

        const result = await __testOnly.processDispatchBackup({ ...DATA, catchUpUntil: hoursFromNow(20) } as any);

        expect(result).toEqual({ dispatched: true });
        expect(agentRelayMock.dispatchCommandToAgent).toHaveBeenCalledTimes(1);
        // Claimed like any catch-up run, so neither reaper nor sweep can act on it.
        expect(updateLog.some((u) => u.payload.catchUpUntil === null)).toBe(true);
      });
    });

    describe('a catch-up dispatch queued by the reconnect sweep', () => {
      const CATCH_UP = { ...DATA, catchUpDispatch: true as const, catchUpUntil: hoursFromNow(3) };

      it('leaves the catch-up pending if the locked series check refuses it', async () => {
        vi.stubEnv('BACKUP_PROGRESSIVE_SEEDING', 'on');
        try {
          catchUpJobRows = [pendingCatchUpRow()];
          seedCatchUpDue.mockResolvedValueOnce(false);
          expect(await __testOnly.processDispatchBackup(CATCH_UP as never)).toEqual({dispatched: false});
          expect(seedCatchUpDue).toHaveBeenCalledWith(CATCH_UP);
          expect(updateLog.some(u => u.payload.catchUpUntil === null)).toBe(false);
          expect(agentRelayMock.dispatchCommandToAgent).not.toHaveBeenCalled();
        } finally {
          vi.unstubAllEnvs();
        }
      });

      it('claims the row and sends the backup once the agent is connected', async () => {
        catchUpJobRows = [pendingCatchUpRow()];

        const result = await __testOnly.processDispatchBackup(CATCH_UP as any);

        expect(result).toEqual({ dispatched: true });
        expect(agentRelayMock.dispatchCommandToAgent).toHaveBeenCalledTimes(1);
        const claim = updateLog.find((u) => u.payload.catchUpUntil === null);
        expect(claim?.payload.startedAt).toBeInstanceOf(Date);
      });

      it('stays deferred when the agent dropped again before the delayed dispatch ran', async () => {
        catchUpJobRows = [pendingCatchUpRow()];
        agentRelayMock.isAgentConnectedAnywhere.mockResolvedValue(false);

        const result = await __testOnly.processDispatchBackup(CATCH_UP as any);

        expect(result).toEqual({ dispatched: false });
        expect(agentRelayMock.dispatchCommandToAgent).not.toHaveBeenCalled();
        expect(updateLog.some((u) => u.payload.status === 'failed')).toBe(false);
        expect(updateLog.some((u) => u.payload.catchUpUntil === null)).toBe(false);
      });

      it('does not send when a second dispatch lost the claim', async () => {
        catchUpJobRows = [pendingCatchUpRow()];
        catchUpClaimRows = [];

        const result = await __testOnly.processDispatchBackup(CATCH_UP as any);

        expect(result).toEqual({ dispatched: false });
        expect(agentRelayMock.dispatchCommandToAgent).not.toHaveBeenCalled();
      });

      it.each([
        ['already settled', pendingCatchUpRow({ status: 'failed' })],
        ['no longer deferred', pendingCatchUpRow({ catchUpUntil: null })],
      ])('does nothing when the row is %s', async (_label, row) => {
        catchUpJobRows = [row];

        const result = await __testOnly.processDispatchBackup(CATCH_UP as any);

        expect(result).toEqual({ dispatched: false });
        expect(agentRelayMock.dispatchCommandToAgent).not.toHaveBeenCalled();
        expect(updateLog).toEqual([]);
      });

      it('honours the toggle being switched off while the job waited', async () => {
        catchUpJobRows = [pendingCatchUpRow()];
        resolveBackupConfigForDeviceMock.mockResolvedValue(currentPolicy({
          settings: { schedule: { frequency: 'daily', time: '05:00', runMissedBackupsOnConnect: false } },
        }));

        const result = await __testOnly.processDispatchBackup(CATCH_UP as any);

        expect(result).toEqual({ dispatched: false });
        expect(agentRelayMock.dispatchCommandToAgent).not.toHaveBeenCalled();
        expect(updateLog.some((u) => u.payload.status === 'failed'
          && String(u.payload.errorLog).startsWith('Catch-up cancelled:'))).toBe(true);
      });

      it.each([
        ['the link was removed', { featureLinkId: null }, currentPolicy()],
        ['no policy covers the device any more (deactivated, unassigned)', {}, null],
        ['another policy now wins for the device', {}, currentPolicy({ featureLinkId: 'link-2' })],
        ['the policy now points at another destination', {}, currentPolicy({ configId: 'config-2' })],
        ['the settings row is gone', {}, currentPolicy({ settings: null })],
      ])('never runs a job whose policy no longer applies: %s', async (_label, rowOverrides, policy) => {
        catchUpJobRows = [pendingCatchUpRow(rowOverrides)];
        resolveBackupConfigForDeviceMock.mockResolvedValue(policy);

        await __testOnly.processDispatchBackup(CATCH_UP as any);

        expect(agentRelayMock.dispatchCommandToAgent).not.toHaveBeenCalled();
        expect(updateLog.some((u) => u.payload.status === 'failed'
          && String(u.payload.errorLog).startsWith('Catch-up cancelled:'))).toBe(true);
      });

      // Every string reachable from a drizzle condition (column names, bound values).
      function whereStrings(node: unknown, seen = new Set<unknown>(), acc: string[] = []): string[] {
        if (typeof node === 'string') { acc.push(node); return acc; }
        if (node === null || typeof node !== 'object' || seen.has(node)) return acc;
        seen.add(node);
        for (const value of Array.isArray(node) ? node : Object.values(node as Record<string, unknown>)) {
          whereStrings(value, seen, acc);
        }
        return acc;
      }

      it('reads the row it re-checks by the queued org, device and configuration, not the id alone', async () => {
        catchUpJobRows = [pendingCatchUpRow()];

        await __testOnly.processDispatchBackup(CATCH_UP as any);

        const read = selectWhereLog.find((entry) => entry.keys.includes('catchUpUntil'));
        expect(read).toBeDefined();
        expect(whereStrings(read!.where)).toEqual(expect.arrayContaining(['job-1', 'org-1', 'device-1', 'config-1']));
      });

      it('cancels a job whose policy no longer applies only where the row has the queued org, device and configuration', async () => {
        catchUpJobRows = [pendingCatchUpRow()];
        resolveBackupConfigForDeviceMock.mockResolvedValue(null);

        await __testOnly.processDispatchBackup(CATCH_UP as any);

        const failed = updateLog.filter((u) => u.payload.status === 'failed');
        expect(failed).toHaveLength(1);
        expect(whereStrings(failed[0]!.where)).toEqual(expect.arrayContaining(['job-1', 'org-1', 'device-1', 'config-1']));
      });

      it('cancels a job whose catch-up was switched off only where the row has the queued org, device and configuration', async () => {
        catchUpJobRows = [pendingCatchUpRow()];
        resolveBackupConfigForDeviceMock.mockResolvedValue(currentPolicy({
          settings: { schedule: { frequency: 'daily', time: '05:00', runMissedBackupsOnConnect: false } },
        }));

        await __testOnly.processDispatchBackup(CATCH_UP as any);

        const failed = updateLog.filter((u) => u.payload.status === 'failed');
        expect(failed).toHaveLength(1);
        expect(whereStrings(failed[0]!.where)).toEqual(expect.arrayContaining(['job-1', 'org-1', 'device-1', 'config-1']));
      });

      it('waits for the next sweep, not a second queue, while the helper has not reported', async () => {
        catchUpJobRows = [pendingCatchUpRow()];
        helperProtocols = UNREPORTED_HELPER;

        const result = await __testOnly.processDispatchBackup(CATCH_UP as any);

        expect(result).toEqual({ dispatched: false });
        expect(enqueueCapabilityWaitMock).not.toHaveBeenCalled();
        expect(updateLog).toEqual([]);
      });
    });
  });

  describe('a device that has not reported its backup helper protocols yet', () => {
    const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString();

    it('sends nothing, leaves the job pending and checks again shortly', async () => {
      helperProtocols = UNREPORTED_HELPER;
      const before = Date.now();

      const result = await __testOnly.processDispatchBackup(DATA as any);

      expect(result).toEqual({ dispatched: false });
      expect(writeDeliveryMock.broker).not.toHaveBeenCalled();
      expect(recordDispatchedExpectationMock).not.toHaveBeenCalled();
      expect(agentRelayMock.dispatchCommandToAgent).not.toHaveBeenCalled();
      expect(updateLog).toEqual([]);
      expect(enqueueCapabilityWaitMock).toHaveBeenCalledTimes(1);
      const [data, wait, delay] = enqueueCapabilityWaitMock.mock.calls[0] as unknown as [
        typeof DATA, { attempt: number; since: string }, number,
      ];
      expect(data).toEqual(DATA);
      expect(wait.attempt).toBe(1);
      expect(Date.parse(wait.since)).toBeGreaterThanOrEqual(before);
      expect(delay).toBe(BACKUP_CAPABILITY_WAIT_POLL_MS);
    });

    it('keeps the original wait start on every later check', async () => {
      helperProtocols = UNREPORTED_HELPER;
      jobStatusRows = [{ status: 'pending' }];
      const since = minutesAgo(2);

      await __testOnly.processDispatchBackup({ ...DATA, capabilityWaitAttempt: 3, capabilityWaitSince: since } as any);

      expect(enqueueCapabilityWaitMock).toHaveBeenCalledWith(
        expect.objectContaining({ jobId: DATA.jobId }),
        { attempt: 4, since },
        BACKUP_CAPABILITY_WAIT_POLL_MS,
      );
      expect(agentRelayMock.dispatchCommandToAgent).not.toHaveBeenCalled();
    });

    it('fails the job with an actionable reason once the wait window has passed', async () => {
      helperProtocols = UNREPORTED_HELPER;
      jobStatusRows = [{ status: 'pending' }];

      const result = await __testOnly.processDispatchBackup(
        { ...DATA, capabilityWaitAttempt: 5, capabilityWaitSince: minutesAgo(11) } as any,
      );

      expect(result).toEqual({ dispatched: false });
      expect(enqueueCapabilityWaitMock).not.toHaveBeenCalled();
      expect(agentRelayMock.dispatchCommandToAgent).not.toHaveBeenCalled();
      expect(updateLog.some((u) => u.payload.status === 'failed' && u.payload.errorLog === BACKUP_HELPER_UNREPORTED_MESSAGE)).toBe(true);
    });

    it('also stops at the attempt ceiling, whatever the clock says', async () => {
      helperProtocols = UNREPORTED_HELPER;
      jobStatusRows = [{ status: 'pending' }];

      await __testOnly.processDispatchBackup(
        { ...DATA, capabilityWaitAttempt: BACKUP_CAPABILITY_WAIT_MAX_ATTEMPTS, capabilityWaitSince: minutesAgo(0) } as any,
      );

      expect(enqueueCapabilityWaitMock).not.toHaveBeenCalled();
      expect(updateLog.some((u) => u.payload.errorLog === BACKUP_HELPER_UNREPORTED_MESSAGE)).toBe(true);
    });

    it('does nothing when a later check finds the job no longer pending (cancelled, reaped or failed)', async () => {
      helperProtocols = REPORTED_OLD_HELPER;
      jobStatusRows = [{ status: 'failed' }];

      const result = await __testOnly.processDispatchBackup(
        { ...DATA, capabilityWaitAttempt: 2, capabilityWaitSince: minutesAgo(1) } as any,
      );

      expect(result).toEqual({ dispatched: false });
      expect(writeDeliveryMock.broker).not.toHaveBeenCalled();
      expect(agentRelayMock.dispatchCommandToAgent).not.toHaveBeenCalled();
      expect(enqueueCapabilityWaitMock).not.toHaveBeenCalled();
      expect(updateLog).toEqual([]);
    });

    it('dispatches once the report has arrived', async () => {
      helperProtocols = REPORTED_OLD_HELPER;
      jobStatusRows = [{ status: 'pending' }];

      const result = await __testOnly.processDispatchBackup(
        { ...DATA, capabilityWaitAttempt: 2, capabilityWaitSince: minutesAgo(1) } as any,
      );

      expect(result).toEqual({ dispatched: true });
      expect(agentRelayMock.dispatchCommandToAgent).toHaveBeenCalledTimes(1);
      expect(enqueueCapabilityWaitMock).not.toHaveBeenCalled();
    });

    it('checks connectivity first, as before', async () => {
      helperProtocols = UNREPORTED_HELPER;
      agentRelayMock.isAgentConnectedAnywhere.mockResolvedValue(false);

      await __testOnly.processDispatchBackup(DATA as any);

      expect(enqueueCapabilityWaitMock).not.toHaveBeenCalled();
      expect(updateLog.some((u) => u.payload.errorLog === 'Agent not connected')).toBe(true);
    });

    it('fails a target, never sending it, when the report is withdrawn between the check and the payload', async () => {
      writeDeliveryMock.broker.mockResolvedValueOnce({ mode: 'held', reason: 'helper_unreported' } as never);

      const result = await __testOnly.processDispatchBackup(DATA as any);

      expect(result).toEqual({ dispatched: false });
      expect(recordDispatchedExpectationMock).not.toHaveBeenCalled();
      expect(agentRelayMock.dispatchCommandToAgent).not.toHaveBeenCalled();
      expect(updateLog.some((u) => u.payload.status === 'failed' && u.payload.errorLog === BACKUP_HELPER_UNREPORTED_MESSAGE)).toBe(true);
    });
  });

  describe('backups to S3 storage require a helper that writes through a storage session', () => {
    const UPDATE_REQUIRED =
      'Update the Breeze agent on this device, then try again. Backups now require secure storage access, '
      + 'and the backup component on this device has not reported support for it.';
    const CAPABLE_HELPER = { backupWriteProtocolVersion: 1, backupIntegrityProtocolVersion: 1 };

    it('fails the job with the update message and builds nothing for an older helper', async () => {
      configRow = S3_CONFIG_ROW;
      helperProtocols = REPORTED_OLD_HELPER;

      const result = await __testOnly.processDispatchBackup(DATA as any);

      expect(result).toEqual({ dispatched: false });
      expect(writeDeliveryMock.broker).not.toHaveBeenCalled();
      expect(recordDispatchedExpectationMock).not.toHaveBeenCalled();
      expect(agentRelayMock.dispatchCommandToAgent).not.toHaveBeenCalled();
      expect(enqueueCapabilityWaitMock).not.toHaveBeenCalled();
      expect(updateLog.some((u) => u.payload.status === 'failed' && u.payload.errorLog === UPDATE_REQUIRED)).toBe(true);
    });

    it('still waits for a device that has not reported its helper yet', async () => {
      configRow = S3_CONFIG_ROW;
      helperProtocols = UNREPORTED_HELPER;

      await __testOnly.processDispatchBackup(DATA as any);

      expect(enqueueCapabilityWaitMock).toHaveBeenCalledTimes(1);
      expect(updateLog.some((u) => u.payload.errorLog === UPDATE_REQUIRED)).toBe(false);
    });

    it('keeps a stamped file job waiting across another unknown report', async () => {
      const {CommandDeliveryDeferredError} = await import('../services/commandDeliveryRefusal');
      configRow = S3_CONFIG_ROW;
      helperProtocols = CAPABLE_HELPER;
      stampedOrdinal = 1;
      jobStatusRows = [{status: 'pending'}];
      seedDispatch.checkSeedDelivery.mockRejectedValueOnce(new CommandDeliveryDeferredError('waiting'));
      try {
        expect(await __testOnly.processDispatchBackup({...DATA, capabilityWaitAttempt: 1} as never))
          .toEqual({dispatched: false});
        expect(seedDispatch.checkSeedDelivery).toHaveBeenCalledWith(DATA.jobId, DATA.deviceId);
        expect(enqueueCapabilityWaitMock).toHaveBeenCalledOnce();
        expect(agentRelayMock.dispatchCommandToAgent).not.toHaveBeenCalled();
      } finally {
        seedDispatch.checkSeedDelivery.mockReset();
      }
    });

    it('waits for a fresh helper report if seed capability becomes unknown before relay', async () => {
      const {CommandDeliveryDeferredError} = await import('../services/commandDeliveryRefusal');
      vi.stubEnv('BACKUP_PROGRESSIVE_SEEDING', 'on');
      try {
        configRow = S3_CONFIG_ROW;
        helperProtocols = CAPABLE_HELPER;
        seedVersion = 1;
        seedDispatch.prepareSeedDispatch.mockResolvedValueOnce({seriesId: null, featureLinkId: null, backupMode: 'file'});
        seedDispatch.stampSeedDispatch.mockResolvedValueOnce({protocolVersion: 1, seriesId: 'series', ordinal: 1});
        seedDispatch.checkSeedDelivery.mockRejectedValueOnce(new CommandDeliveryDeferredError('waiting'));
        writeDeliveryMock.broker.mockImplementationOnce((async ({payload}: {payload: Record<string, unknown>}) =>
          ({mode: 'brokered', reason: 'ok', payload})) as never);
        expect(await __testOnly.processDispatchBackup(DATA as never)).toEqual({dispatched: false});
        expect(enqueueCapabilityWaitMock).toHaveBeenCalledOnce();
        expect(agentRelayMock.dispatchCommandToAgent).not.toHaveBeenCalled();
        expect(updateLog.some(u => ['cancelled', 'failed'].includes(String(u.payload.status)))).toBe(false);
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it.each([null, 'helper_downgraded'])('rechecks seed delivery before relay (refusal %s)', async (refusal) => {
      vi.stubEnv('BACKUP_PROGRESSIVE_SEEDING', 'on');
      try {
        configRow = S3_CONFIG_ROW;
        helperProtocols = CAPABLE_HELPER;
        seedVersion = 1;
        const plan = { seriesId: null, featureLinkId: null, backupMode: 'file' };
        const block = { protocolVersion: 1, seriesId: 'series', ordinal: 1 };
        seedDispatch.prepareSeedDispatch.mockResolvedValueOnce(plan);
        seedDispatch.stampSeedDispatch.mockResolvedValueOnce(block);
        seedDispatch.checkSeedDelivery.mockResolvedValueOnce(refusal);
        writeDeliveryMock.broker.mockImplementationOnce((async ({ payload }: { payload: Record<string, unknown> }) => ({
          mode: 'brokered', reason: 'ok', payload: { ...payload, storageSession: { version: 1 } },
        })) as never);

        const result = await __testOnly.processDispatchBackup(DATA as never);
        expect(seedDispatch.prepareSeedDispatch).toHaveBeenCalledWith(mockDb, expect.objectContaining({
          jobId: DATA.jobId, deviceId: DATA.deviceId, configId: DATA.configId, orgId: DATA.orgId,
          payload: { paths: ['/data'] },
        }));
        expect(seedDispatch.stampSeedDispatch).toHaveBeenCalledWith(mockDb, plan, null);
        expect(seedDispatch.checkSeedDelivery).toHaveBeenCalledWith(DATA.jobId, DATA.deviceId);
        expect(result).toEqual({ dispatched: !refusal });
        if (refusal) expect(agentRelayMock.dispatchCommandToAgent).not.toHaveBeenCalled();
        else expect(agentRelayMock.dispatchCommandToAgent).toHaveBeenCalledWith('agent-1', expect.objectContaining({
          payload: expect.objectContaining({ seed: block }),
        }));
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it('accepts capability two but keeps new trials off until retention is ready and handles an in-flight downgrade', async () => {
      vi.stubEnv('BACKUP_PROGRESSIVE_SEEDING', 'on');
      try {
        configRow = S3_CONFIG_ROW;
        helperProtocols = CAPABLE_HELPER;
        seedVersion = 2;
        ordinaryRows = [{id: 'base', snapshotId: 'prior', manifestSha256: 'a'.repeat(64), manifestKey: 'key', manifestSize: 1}];
        attestedRows = ordinaryRows;
        seedDispatch.prepareSeedDispatch.mockResolvedValueOnce({seriesId: null, featureLinkId: null, backupMode: 'file'});
        seedDispatch.stampSeedDispatch.mockResolvedValueOnce({autoSlice: true, seriesId: null, ordinal: 1});
        seedDispatch.checkSeedDelivery.mockResolvedValueOnce('ordinary');
        writeDeliveryMock.broker.mockImplementationOnce((async ({payload}: {payload: Record<string, unknown>}) => ({
          mode: 'brokered', reason: 'ok', payload: {...payload, storageSession: {version: 1}},
        })) as never);
        expect(await __testOnly.processDispatchBackup(DATA as never)).toEqual({dispatched: true});
        expect(seedDispatch.prepareSeedDispatch).toHaveBeenCalledWith(mockDb, expect.objectContaining({autoSlice: false}));
        const [, command] = agentRelayMock.dispatchCommandToAgent.mock.calls.at(-1) as unknown as [string, {payload: unknown}];
        expect(command.payload).toMatchObject({baseSnapshotId: 'prior'});
        expect(command.payload).not.toHaveProperty('seed');
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it.each([
      {name: 'capability zero', capability: 0, base: null, ordinal: 1},
      {name: 'expired epoch-zero base', capability: 1, base: 'ordinary', ordinal: 1},
      {name: 'deleted promoted checkpoint', capability: 1, base: null, ordinal: 2},
      {name: 'different candidate', capability: 1, base: 'checkpoint', ordinal: 2},
    ])('dispatches ordinary bytes for $name', async ({capability, base, ordinal}) => {
      vi.stubEnv('BACKUP_PROGRESSIVE_SEEDING', 'on');
      vi.stubEnv('BACKUP_BASE_LEASE_MS', '604800000');
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-12-14T12:00:00Z'));
      try {
        configRow = S3_CONFIG_ROW;
        helperProtocols = CAPABLE_HELPER;
        seedVersion = capability;
        seedSeriesRows = [{base, ordinal}];
        if (base === 'checkpoint') attestedRows = [{id: 'other', snapshotId: 'other', manifestSha256: 'a'.repeat(64)}];
        const plan = {seriesId: 'series', ordinal, baseEpoch: ordinal - 1,
          priorCompleteBase: ordinal === 1 ? base : null, featureLinkId: null, backupMode: 'file'};
        const real = await vi.importActual<typeof import('../services/backupSeedBlock')>('../services/backupSeedBlock');
        seedDispatch.prepareSeedDispatch.mockImplementation(() => {
          if (!capability) throw new Error('seed planning bypassed the capability gate');
          return updateLog.some(u => u.payload.closeReason === 'base_lost') ? {...plan, seriesId: null,
            ordinal: 1, baseEpoch: 0, priorCompleteBase: null} : plan;
        });
        seedDispatch.stampSeedDispatch.mockImplementation(real.stampSeedDispatch);
        for (const jobId of capability ? ['job-1', 'job-2'] : ['job-1']) {
          writeDeliveryMock.broker.mockImplementationOnce((async (input: { payload: Record<string, unknown> }) => {
            const { providerConfig: _omit, ...rest } = input.payload;
            return { mode: 'brokered', reason: 'ok', payload: { ...rest, storageSession: { version: 1, scope: 'snapshot_write' } } };
          }) as never);
          expect(await __testOnly.processDispatchBackup({...DATA, jobId} as never)).toEqual({dispatched: true});
          const [, command] = agentRelayMock.dispatchCommandToAgent.mock.calls.at(-1) as unknown as [string, {payload: unknown}];
          expect(JSON.stringify(command.payload)).toBe(
            '{"jobId":"job-1","configId":"config-1","provider":"s3","storageEncryption":{"required":false,"mode":"disabled"},"paths":["/data"],"baseSnapshotId":"","publishLeaseExpiresAt":"2026-12-21T12:00:00.000Z","storageSession":{"version":1,"scope":"snapshot_write"}}'.replace('job-1', jobId),
          );
          expect(updateLog.some(u => 'seedOrdinal' in u.payload || u.payload.status === 'failed')).toBe(false);
          expect(updateLog.some(u => u.payload.baseSnapshotId != null)).toBe(false);
          expect(updateLog.filter(u => u.payload.closeReason === 'base_lost')).toEqual(capability
            ? [expect.objectContaining({payload: expect.objectContaining({closedAt: expect.any(Date), phase: 'superseded'})})]
            : []);
          attestedRows = [];
        }
        expect(agentRelayMock.dispatchCommandToAgent).toHaveBeenCalledTimes(capability ? 2 : 1);
        if (capability) {
          expect(updateLog.filter(u => u.payload.notificationHeld === false)).toHaveLength(1);
        }
        if (capability) expect(seedDispatch.prepareSeedDispatch).toHaveBeenCalledTimes(2);
        else expect(seedDispatch.prepareSeedDispatch).not.toHaveBeenCalled();
      } finally {
        seedDispatch.prepareSeedDispatch.mockReset();
        seedDispatch.stampSeedDispatch.mockReset();
        vi.useRealTimers();
        vi.unstubAllEnvs();
      }
    });

    it.each([
      ['on', 'helper_downgraded', 'helper_downgraded'],
      ['off', 'seeding_disabled', 'paused'],
    ])('cancels a joined job on a gate change before its dispatch stamp (%s)', async (flag, reason, hold) => {
      vi.stubEnv('BACKUP_PROGRESSIVE_SEEDING', flag);
      try {
        configRow = S3_CONFIG_ROW;
        helperProtocols = CAPABLE_HELPER;
        boundSeries = 'series';
        seedVersion = 0;
        expect(await __testOnly.processDispatchBackup(DATA as never)).toEqual({dispatched: false});
        expect(agentRelayMock.dispatchCommandToAgent).not.toHaveBeenCalled();
        expect(updateLog.map(u => u.payload)).toContainEqual(expect.objectContaining({status: 'cancelled', errorLog: reason}));
        expect(updateLog.map(u => u.payload)).toContainEqual(expect.objectContaining({hold, holdReason: reason}));
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it('reselects a verified ordinary base and clears even a series-less ordinal after base loss', async () => {
      vi.stubEnv('BACKUP_PROGRESSIVE_SEEDING', 'on');
      try {
        seedVersion = 1;
        stampedOrdinal = 1;
        seedSeriesRows = [{base: null, ordinal: 2}];
        const digest = 'a'.repeat(64);
        ordinaryRows = [{id: 'prior', snapshotId: 'ordinary', manifestSha256: digest, manifestKey: 'key', manifestSize: 1}];
        seedDispatch.prepareSeedDispatch.mockResolvedValueOnce({seriesId: 'series', ordinal: 2});
        const pin = await __testOnly.stampDispatchPinAndIdentity({
          ...DATA, mode: 'file', provider: 's3', providerConfig: S3_CONFIG_ROW.providerConfig,
          dispatch: {orgId: DATA.orgId, payload: {paths: ['/data']}},
        });
        expect(pin).toMatchObject({baseSnapshotId: 'ordinary', baseAttestation: {manifestSha256: digest}});
        expect(pin.seed).toBeUndefined();
        expect(updateLog.map(u => u.payload)).toContainEqual(expect.objectContaining({
          seedSeriesId: null, seedOrdinal: null, seedBaseEpoch: null, seedSliceKind: null, seedResult: null,
        }));
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it.each(['off', 'on'])('ordinary backup bytes without seed capability (flag %s)', async (flag) => {
      vi.stubEnv('BACKUP_PROGRESSIVE_SEEDING', flag);
      vi.stubEnv('BACKUP_BASE_LEASE_MS', '604800000');
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-12-14T12:00:00Z'));
      try {
        configRow = S3_CONFIG_ROW;
        helperProtocols = CAPABLE_HELPER;
        writeDeliveryMock.broker.mockImplementationOnce((async (input: { payload: Record<string, unknown> }) => {
          const { providerConfig: _omit, ...rest } = input.payload;
          return { mode: 'brokered', reason: 'ok', payload: { ...rest, storageSession: { version: 1, scope: 'snapshot_write' } } };
        }) as never);

        const result = await __testOnly.processDispatchBackup(DATA as any);

        expect(result).toEqual({ dispatched: true });
        const [, command] = agentRelayMock.dispatchCommandToAgent.mock.calls[0] as unknown as [string, { payload: Record<string, unknown> }];
        expect(JSON.stringify(command.payload)).toBe(
          '{"jobId":"job-1","configId":"config-1","provider":"s3","storageEncryption":{"required":false,"mode":"disabled"},"paths":["/data"],"baseSnapshotId":"","publishLeaseExpiresAt":"2026-12-21T12:00:00.000Z","storageSession":{"version":1,"scope":"snapshot_write"}}',
        );
      } finally {
        vi.useRealTimers();
        vi.unstubAllEnvs();
      }
    });

    it('sends a brokered payload with no storage destination to a capable helper', async () => {
      configRow = S3_CONFIG_ROW;
      helperProtocols = CAPABLE_HELPER;
      writeDeliveryMock.broker.mockImplementationOnce((async (input: { payload: Record<string, unknown> }) => {
        const { providerConfig: _omit, ...rest } = input.payload;
        return { mode: 'brokered', reason: 'ok', payload: { ...rest, storageSession: { version: 1, scope: 'snapshot_write' } } };
      }) as never);

      const result = await __testOnly.processDispatchBackup(DATA as any);

      expect(result).toEqual({ dispatched: true });
      const [, command] = agentRelayMock.dispatchCommandToAgent.mock.calls[0] as unknown as [string, { payload: Record<string, unknown> }];
      expect(command.payload.providerConfig).toBeUndefined();
      expect(command.payload.storageSession).toBeDefined();
    });

    it('tries the whole dispatch again later, sending nothing and failing nothing, when issuing a session fails transiently', async () => {
      configRow = S3_CONFIG_ROW;
      helperProtocols = CAPABLE_HELPER;
      writeDeliveryMock.broker.mockResolvedValueOnce({ mode: 'retry', reason: 'mint_failed' } as never);

      const result = await __testOnly.processDispatchBackup(DATA as any);

      expect(result).toEqual({ dispatched: false });
      expect(agentRelayMock.dispatchCommandToAgent).not.toHaveBeenCalled();
      expect(enqueueCapabilityWaitMock).toHaveBeenCalledTimes(1);
      expect(updateLog.some((u) => u.payload.status === 'failed')).toBe(false);
    });

    it('leaves a catch-up waiting for the sweep, not a second queue, when issuing a session fails transiently (#11013)', async () => {
      configRow = S3_CONFIG_ROW;
      helperProtocols = CAPABLE_HELPER;
      catchUpJobRows = [{
        status: 'pending',
        catchUpUntil: new Date(Date.now() + 3_600_000),
        featureLinkId: 'link-1',
        configId: 'config-1',
        deviceId: 'device-1',
      }];
      resolveBackupConfigForDeviceMock.mockResolvedValue({
        settings: { schedule: { frequency: 'daily', time: '05:00' } },
        featureLinkId: 'link-1',
        configId: 'config-1',
      });
      writeDeliveryMock.broker.mockResolvedValueOnce({ mode: 'retry', reason: 'mint_failed' } as never);

      const result = await __testOnly.processDispatchBackup({
        ...DATA, catchUpDispatch: true, catchUpUntil: new Date(Date.now() + 3_600_000).toISOString(),
      } as any);

      expect(result).toEqual({ dispatched: false });
      expect(agentRelayMock.dispatchCommandToAgent).not.toHaveBeenCalled();
      // A queued wait beside the sweep could dispatch the job twice.
      expect(enqueueCapabilityWaitMock).not.toHaveBeenCalled();
      expect(updateLog.some((u) => u.payload.status === 'failed')).toBe(false);
    });

    it('fails the job once transient session failures outlast the retry window', async () => {
      configRow = S3_CONFIG_ROW;
      helperProtocols = CAPABLE_HELPER;
      jobStatusRows = [{ status: 'pending' }];
      writeDeliveryMock.broker.mockResolvedValueOnce({ mode: 'retry', reason: 'mint_failed' } as never);

      await __testOnly.processDispatchBackup({
        ...DATA, capabilityWaitAttempt: 5, capabilityWaitSince: new Date(Date.now() - 11 * 60_000).toISOString(),
      } as any);

      expect(enqueueCapabilityWaitMock).not.toHaveBeenCalled();
      expect(updateLog.some((u) => u.payload.status === 'failed'
        && u.payload.errorLog === 'The backup was not started: a secure storage session could not be issued for it. Run the backup again.')).toBe(true);
    });

    it('fails a target and never sends it when a write session cannot be issued', async () => {
      configRow = S3_CONFIG_ROW;
      helperProtocols = CAPABLE_HELPER;
      writeDeliveryMock.broker.mockResolvedValueOnce({
        mode: 'refused',
        reason: 'insecure_endpoint',
        message: 'Backups to S3 storage require the storage endpoint to use HTTPS.',
      } as never);

      const result = await __testOnly.processDispatchBackup(DATA as any);

      expect(result).toEqual({ dispatched: false });
      expect(recordDispatchedExpectationMock).not.toHaveBeenCalled();
      expect(agentRelayMock.dispatchCommandToAgent).not.toHaveBeenCalled();
      expect(updateLog.some((u) => u.payload.status === 'failed'
        && u.payload.errorLog === 'Backups to S3 storage require the storage endpoint to use HTTPS.')).toBe(true);
    });
  });

  it('marks the job failed with "Agent not connected" (byte-identical to today) when no agent is connected anywhere, without calling dispatch', async () => {
    agentRelayMock.isAgentConnectedAnywhere.mockResolvedValue(false);

    const result = await __testOnly.processDispatchBackup(DATA as any);

    expect(result).toEqual({ dispatched: false });
    expect(agentRelayMock.dispatchCommandToAgent).not.toHaveBeenCalled();
    expect(updateLog.some((u) => u.payload.errorLog === 'Agent not connected')).toBe(true);
  });

  it('fails a job for a device parked in a holding org before building any payload', async () => {
    isParkedDeviceMock.mockResolvedValueOnce(true);
    const result = await __testOnly.processDispatchBackup(DATA as any);
    expect(result).toEqual({ dispatched: false });
    expect(isParkedDeviceMock).toHaveBeenCalledWith(expect.anything(), DATA.deviceId);
    expect(agentRelayMock.isAgentConnectedAnywhere).not.toHaveBeenCalled();
    expect(recordDispatchedExpectationMock).not.toHaveBeenCalled();
    expect(agentRelayMock.dispatchCommandToAgent).not.toHaveBeenCalled();
    expect(updateLog.some((u) => u.payload.status === 'failed' && u.payload.errorLog === 'device_pending_assignment')).toBe(true);
  });

  it('refuses at the final pre-send recheck when the device is parked by then', async () => {
    isParkedDeviceMock.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const result = await __testOnly.processDispatchBackup(DATA as any);
    expect(result).toEqual({ dispatched: false });
    expect(agentRelayMock.dispatchCommandToAgent).not.toHaveBeenCalled();
    expect(updateLog.some((u) => u.payload.status === 'failed' && u.payload.errorLog === 'device_pending_assignment')).toBe(true);
  });

  it('refuses dispatch after a device moves org and records the failure reason', async () => {
    wireSelects('org-2');
    const result = await __testOnly.processDispatchBackup(DATA as any);
    expect(agentRelayMock.dispatchCommandToAgent).not.toHaveBeenCalled();
    expect(result).toEqual({ dispatched: false });
    expect(updateLog.some((u) => u.payload.status === 'failed' && u.payload.errorLog === 'device_org_changed')).toBe(true);
  });

  it('dispatches normally (sentCount incremented) when the outcome is sent', async () => {
    const result = await __testOnly.processDispatchBackup(DATA as any);

    expect(result).toEqual({ dispatched: true });
    // Final status flip to 'running' proves sentCount > 0 took the happy path.
    expect(updateLog.some((u) => u.payload.status === 'running')).toBe(true);
    expect(updateLog.some((u) => typeof u.payload.errorLog === 'string' && u.payload.errorLog.includes('Failed to send'))).toBe(false);
  });

  it('marks the target failed with "Failed to send ... command to agent" (today\'s message) when the outcome is offline', async () => {
    agentRelayMock.dispatchCommandToAgent.mockResolvedValue({ status: 'offline' });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const result = await __testOnly.processDispatchBackup(DATA as any);

    expect(result).toEqual({ dispatched: false });
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/^\[BackupWorker\] Failed to send backup_run command to agent for job/));
    // Single target reuses the original jobId, so no per-target failed-row
    // UPDATE fires (that branch only runs when commandJobId !== data.jobId);
    // the only observable failure signal is the final markJobFailed.
    expect(updateLog.some((u) => u.payload.errorLog === 'Failed to send command to agent')).toBe(true);
    warn.mockRestore();
  });

  it('marks the job failed naming the outcome when indeterminate (still may have been sent)', async () => {
    agentRelayMock.dispatchCommandToAgent.mockResolvedValue({ status: 'indeterminate' });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const result = await __testOnly.processDispatchBackup(DATA as any);

    expect(result).toEqual({ dispatched: false });
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/dispatch outcome indeterminate/i));
    // The persisted job errorLog (not just the console.warn) must name the
    // outcome so ops/dashboards can distinguish "maybe sent" (indeterminate)
    // from a genuine "offline" — same distinct-message contract as
    // discoveryWorker. Single target reuses the original jobId, so the only
    // observable failure signal is the final markJobFailed UPDATE.
    expect(
      updateLog.some((u) => u.payload.errorLog === 'Failed to send command to agent (dispatch outcome indeterminate)')
    ).toBe(true);
    expect(updateLog.some((u) => u.payload.errorLog === 'Failed to send command to agent')).toBe(false);
    warn.mockRestore();
  });

  // #6597: a dispatch whose job row is not visible (enqueued before the
  // creating transaction committed) used to be resolved as a pathless FILE
  // backup — whatever the job's real mode — and "failed" with a 0-row UPDATE
  // the committed row never saw, stranding it `pending` for the stale reaper
  // with no trace of why. It must refuse loudly and name the condition.
  it('refuses loudly, without resolving a default file backup, when the job row is not visible', async () => {
    wireSelects('org-1', false);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const result = await __testOnly.processDispatchBackup(DATA as any);

    expect(result).toEqual({ dispatched: false });
    expect(agentRelayMock.dispatchCommandToAgent).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalledWith(expect.stringMatching(/Backup job job-1 .*not visible/));
    expect(captureExceptionMock).toHaveBeenCalledWith(
      expect.any(Error),
      undefined,
      { backup_dispatch_issue: 'job-row-not-visible' },
    );
    // Never the misleading "no paths configured" resolution of a job whose
    // mode was never read.
    expect(warnSpy).not.toHaveBeenCalledWith(expect.stringMatching(/target resolution refused/));
    expect(updateLog.some((u) => String(u.payload.errorLog ?? '').includes('no paths'))).toBe(false);
    errorSpy.mockRestore();
    warnSpy.mockRestore();
  });

  it('calls recordDispatchedExpectation BEFORE dispatchCommandToAgent (expectation-first, backupWorker.ts:645-651)', async () => {
    await __testOnly.processDispatchBackup(DATA as any);

    expect(recordDispatchedExpectationMock).toHaveBeenCalledWith('backup', 'device-1', 'job-1');
    const expectationOrder = recordDispatchedExpectationMock.mock.invocationCallOrder[0] as number;
    const dispatchOrder = agentRelayMock.dispatchCommandToAgent.mock.invocationCallOrder[0] as number;
    expect(expectationOrder).toBeLessThan(dispatchOrder);
  });
});

describe('prepareBackupDispatchTargets — base pin + storage identity (D18 W01)', () => {
  const DATA = { type: 'dispatch-backup' as const, jobId: 'job-1', configId: 'config-1', orgId: 'org-1', deviceId: 'device-1' };
  const CONFIG_ROW = { id: 'config-1', orgId: 'org-1', provider: 'local', providerConfig: { path: '/tmp/gc-test' }, encryption: false };
  const updateLog: Array<{ table: unknown; payload: Record<string, unknown> }> = [];

  function wireUpdates() {
    mockDb.update.mockImplementation(((table: unknown) => ({
      set: (payload: Record<string, unknown>) => ({
        where: () => {
          updateLog.push({ table, payload });
          // Awaitable as-is; `.returning()` is the claim of the dispatch.
          return Object.assign(Promise.resolve([]), { returning: async () => [{ id: 'job-1' }] });
        },
      }),
    })) as never);
  }

  // Common shape router for this describe block's dispatch flow: (1) config
  // load (no arg), (2) isBackupJobCancelled (`status`), (3) device->agent
  // lookup (`agentId`), (4) job mode lookup (`featureLinkId`), (5) the
  // base-candidate lookup (`id`+`snapshotId`, ends in `.limit()`), (6) the
  // FOR SHARE lock on backup_snapshots ALONE (`id`, ends in `.for()`), (7)
  // the retirement-existence check (`id`, ends in `.limit()`).
  function wireSelectsWithCandidate(candidateRows: unknown[], retirementRows: unknown[] = [], jobRows: unknown[] = [{ seedSeriesId: null }]) {
    mockDb.select.mockImplementation(((cols?: Record<string, unknown>) => {
      const keys = cols ? Object.keys(cols) : [];
      if (keys.length === 1 && keys[0] === 'orgId') return { from: () => ({ where: () => ({ limit: async () => [{ orgId: 'org-1' }] }) }) };
      let rows: unknown[] = [];
      if (keys.length === 0) rows = [CONFIG_ROW];
      else if (keys.length === 1 && keys[0] === 'status') rows = [];
      else if (keys[0] === 'agentId') rows = [{ agentId: 'agent-1', ...REPORTED_OLD_HELPER }];
      else if (keys.includes('featureLinkId')) rows = [{ featureLinkId: null, backupMode: 'file', modeTargets: { paths: ['/data'] } }];
      else if (keys.length === 2 && keys.includes('id') && keys.includes('snapshotId')) rows = candidateRows;
      else if (keys.length === 1 && keys[0] === 'seedSeriesId') rows = jobRows;
      else if (keys.length === 1 && keys[0] === 'id') rows = candidateRows; // locked row mirrors the candidate (same row, just re-selected under FOR SHARE)
      return {
        from: vi.fn().mockReturnValue({
          innerJoin: vi.fn().mockReturnValue({
            leftJoin: vi.fn().mockReturnValue({
              where: vi.fn().mockReturnValue({
                orderBy: vi.fn().mockReturnValue({
                  limit: vi.fn().mockResolvedValue(rows),
                }),
              }),
            }),
          }),
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue(keys.length === 1 && keys[0] === 'id' ? retirementRows : rows),
            for: vi.fn().mockResolvedValue(rows),
          }),
        }),
      };
    }) as never);
  }

  beforeEach(() => {
    vi.clearAllMocks();
    updateLog.length = 0;
    wireUpdates();
    agentRelayMock.isAgentConnectedAnywhere.mockResolvedValue(true);
  });

  it('pins a base snapshot and includes baseSnapshotId/publishLeaseExpiresAt in the backup_run payload', async () => {
    let capturedCommand: { payload?: Record<string, unknown> } | undefined;
    agentRelayMock.dispatchCommandToAgent.mockImplementation((async (_agentId: string, command: any) => {
      capturedCommand = command;
      return { status: 'sent', via: 'local' };
    }) as any);

    wireSelectsWithCandidate([{ id: 'base-row-id', snapshotId: 'base-snap-1' }], []);

    await __testOnly.processDispatchBackup(DATA as any);

    expect(capturedCommand?.payload?.baseSnapshotId).toBe('base-snap-1');
    expect(typeof capturedCommand?.payload?.publishLeaseExpiresAt).toBe('string');
  });

  it('sends baseSnapshotId "" and still sets publishLeaseExpiresAt when no eligible base exists', async () => {
    let capturedCommand: { payload?: Record<string, unknown> } | undefined;
    agentRelayMock.dispatchCommandToAgent.mockImplementation((async (_agentId: string, command: any) => {
      capturedCommand = command;
      return { status: 'sent', via: 'local' };
    }) as any);

    wireSelectsWithCandidate([]);

    await __testOnly.processDispatchBackup(DATA as any);

    expect(capturedCommand?.payload?.baseSnapshotId).toBe('');
    expect(typeof capturedCommand?.payload?.publishLeaseExpiresAt).toBe('string');
  });

  it('settles only the unreadable job as base_unavailable and never dispatches a guessed base', async () => {
    wireSelectsWithCandidate([], [], []);
    expect(await __testOnly.processDispatchBackup(DATA as never)).toEqual({ dispatched: false });
    expect(agentRelayMock.dispatchCommandToAgent).not.toHaveBeenCalled();
    expect(updateLog.map(row => row.payload)).toContainEqual(expect.objectContaining({
      status: 'failed', errorCount: 1, errorLog: 'base_unavailable', completedAt: expect.any(Date),
    }));
  });

  it.each([[], [{ seedSeriesId: 'series' }]].map(jobRows => ({ jobRows })))(
    'fails closed without a readable job or series when the device read is empty ($jobRows)', async ({ jobRows }) => {
      wireSelectsWithCandidate([], [], jobRows);
      await expect(__testOnly.stampDispatchPinAndIdentity({
        deviceId: 'device-1', configId: 'config-1', jobId: 'job-1', mode: 'file',
        provider: 'local', providerConfig: { path: '/tmp/gc-test' },
      })).rejects.toThrow('base_unavailable');
      expect(updateLog).toEqual([]);
    },
  );

  // These had no lease until a policy's own SQL Server and Hyper-V backups ran
  // past the reaper's limits: a success that arrived after it was refused.
  it.each(['database', 'application'] as const)('stamps identity, lease and backup type, but no base pin, on a %s backup (mssql/hyperv)', async (mode) => {
    const pin = await __testOnly.stampDispatchPinAndIdentity({
      deviceId: 'device-1',
      configId: 'config-1',
      jobId: 'job-hv-1',
      mode,
      provider: 'local',
      providerConfig: { path: '/tmp/gc-test' },
    });

    const entry = updateLog.find((u) => u.payload.storageIdentity !== undefined);
    expect(entry).toBeDefined();
    expect(entry?.payload.storageIdentity).toBe('local::/tmp/gc-test');
    expect(entry?.payload.backupType).toBe(mode);
    expect((entry?.payload.publishLeaseExpiresAt as Date).getTime()).toBeGreaterThan(Date.now());
    expect(pin.publishLeaseExpiresAt).toEqual(entry?.payload.publishLeaseExpiresAt);
    expect(entry?.payload.baseSnapshotId).toBeUndefined();
  });

  // Interface contract confirmed against the merged agent implementation
  // (W03, exec_backup.go): a backup_run payload is REJECTED by the helper if
  // baseSnapshotId is present without publishLeaseExpiresAt, or vice versa --
  // presence of the baseSnapshotId KEY (even "") is the server-owned-mode
  // switch. Every backup_run dispatch must therefore always send BOTH keys
  // together, and hyperv/mssql (never backup_run) must send NEITHER.
  it('sends baseSnapshotId+publishLeaseExpiresAt together for backup_run, and neither for a hyperv_backup dispatch', async () => {
    let capturedCommand: { type?: string; payload?: Record<string, unknown> } | undefined;
    agentRelayMock.dispatchCommandToAgent.mockImplementation((async (_agentId: string, command: any) => {
      capturedCommand = command;
      return { status: 'sent', via: 'local' };
    }) as any);

    // Route the job-mode lookup to 'hyperv' and the hypervVms discovery
    // select (`{vmName}`) to one VM, on top of this describe's existing
    // shape router.
    mockDb.select.mockImplementation(((cols?: Record<string, unknown>) => {
      const keys = cols ? Object.keys(cols) : [];
      if (keys.length === 1 && keys[0] === 'orgId') return { from: () => ({ where: () => ({ limit: async () => [{ orgId: 'org-1' }] }) }) };
      if (keys.length === 0) return { from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([CONFIG_ROW]) }) }) };
      if (keys.length === 1 && keys[0] === 'status') return { from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) }) }) };
      if (keys[0] === 'agentId') return { from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ agentId: 'agent-1', ...REPORTED_OLD_HELPER }]) }) }) };
      if (keys.includes('featureLinkId')) return { from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ featureLinkId: null, backupMode: 'hyperv', modeTargets: {} }]) }) }) };
      if (keys.length === 1 && keys[0] === 'vmName') return { from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([{ vmName: 'DC-01' }]) }) };
      throw new Error(`unexpected select shape: ${JSON.stringify(keys)}`);
    }) as never);

    await __testOnly.processDispatchBackup(DATA as any);

    expect(capturedCommand?.type).toBe('hyperv_backup');
    expect(capturedCommand?.payload).not.toHaveProperty('baseSnapshotId');
    expect(capturedCommand?.payload).not.toHaveProperty('publishLeaseExpiresAt');
    // storage_identity is still stamped on the job row for a hyperv target.
    const entry = updateLog.find((u) => u.payload.storageIdentity !== undefined);
    expect(entry?.payload.storageIdentity).toBe('local::/tmp/gc-test');
  });

  describe('Hyper-V checkpoint method through the whole dispatch (#13229)', () => {
    function wireCheckpointPolicy(helper: Record<string, unknown>, orgId = 'org-1') {
      mockDb.select.mockImplementation(((cols?: Record<string, unknown>) => {
        const keys = cols ? Object.keys(cols) : [];
        if (keys.length === 1 && keys[0] === 'orgId') return { from: () => ({ where: () => ({ limit: async () => [{ orgId }] }) }) };
        if (keys.length === 0) return { from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ ...CONFIG_ROW, orgId }]) }) }) };
        if (keys.length === 1 && keys[0] === 'status') return { from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) }) }) };
        if (keys[0] === 'agentId') return { from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ agentId: 'agent-1', ...helper }]) }) }) };
        if (keys.includes('featureLinkId')) return { from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ featureLinkId: null, backupMode: 'hyperv', modeTargets: { consistencyType: 'application', method: 'checkpoint', crashConsistentFallback: true } }]) }) }) };
        if (keys.length === 1 && keys[0] === 'vmName') return { from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([{ vmName: 'DC-01' }]) }) };
        throw new Error(`unexpected select shape: ${JSON.stringify(keys)}`);
      }) as never);
    }

    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it('dispatches export while the flag is off, with no job failed for it', async () => {
      vi.stubEnv('BACKUP_HYPERV_CHECKPOINT', 'off');
      let captured: { type?: string; payload?: Record<string, unknown> } | undefined;
      agentRelayMock.dispatchCommandToAgent.mockImplementation((async (_agentId: string, command: any) => {
        captured = command;
        return { status: 'sent', via: 'local' };
      }) as any);
      wireCheckpointPolicy(REPORTED_OLD_HELPER);

      const result = await __testOnly.processDispatchBackup(DATA as any);

      expect(result).toEqual({ dispatched: true });
      expect(captured?.type).toBe('hyperv_backup');
      expect(captured?.payload).toMatchObject({ vmName: 'DC-01', consistencyType: 'application', jobId: 'job-1' });
      expect(captured?.payload).not.toHaveProperty('backupMethod');
      expect(captured?.payload).not.toHaveProperty('allowCrashConsistent');
      expect(updateLog.some((u) => u.payload.status === 'failed')).toBe(false);
    });

    it('with the flag on, sends backupMethod to the capability gate, which refuses an old helper', async () => {
      vi.stubEnv('BACKUP_HYPERV_CHECKPOINT', 'on');
      agentRelayMock.dispatchCommandToAgent.mockClear();
      agentRelayMock.dispatchCommandToAgent.mockResolvedValue({ status: 'sent', via: 'local' } as never);
      updateLog.length = 0;
      // A helper that reported no checkpoint capability (0). A stored NULL
      // ("not reported yet") is left to the delivery-time gate instead.
      wireCheckpointPolicy({ ...REPORTED_OLD_HELPER, backupHypervCheckpointProtocolVersion: 0 });

      await __testOnly.processDispatchBackup(DATA as any);

      // Nothing reaches the agent; the job fails with the update-the-agent message.
      expect(agentRelayMock.dispatchCommandToAgent).not.toHaveBeenCalled();
      const failed = updateLog.find((u) => u.payload.status === 'failed');
      expect(String(failed?.payload.errorLog)).toContain('checkpoint method');
    });

    it.each([
      ['listed', true],
      ['not listed', false],
    ])('canary: a profile-created job for an org %s reaches the agent with the right method', async (_label, listed) => {
      const ORG = '11111111-1111-4111-8111-111111111111';
      vi.stubEnv('BACKUP_HYPERV_CHECKPOINT', 'canary');
      vi.stubEnv('BACKUP_HYPERV_CHECKPOINT_ORG_IDS', listed ? ORG : '22222222-2222-4222-8222-222222222222');
      let captured: { payload?: Record<string, unknown> } | undefined;
      agentRelayMock.dispatchCommandToAgent.mockImplementation((async (_agentId: string, command: any) => {
        captured = command;
        return { status: 'sent', via: 'local' };
      }) as any);
      wireCheckpointPolicy({ ...REPORTED_OLD_HELPER, backupHypervCheckpointProtocolVersion: 1 }, ORG);

      // The job row a profile fan-out creates carries backupMode + modeTargets (the hyperv selection spec).
      await __testOnly.processDispatchBackup({ ...DATA, orgId: ORG } as any);

      if (listed) {
        expect(captured?.payload).toMatchObject({ backupMethod: 'checkpoint', allowCrashConsistent: true });
      } else {
        expect(captured?.payload).toBeDefined();
        expect(captured?.payload).not.toHaveProperty('backupMethod');
      }
    });

    it('with the flag on, dispatches backupMethod checkpoint and jobId to a capable helper', async () => {
      vi.stubEnv('BACKUP_HYPERV_CHECKPOINT', 'on');
      let captured: { type?: string; payload?: Record<string, unknown> } | undefined;
      agentRelayMock.dispatchCommandToAgent.mockImplementation((async (_agentId: string, command: any) => {
        captured = command;
        return { status: 'sent', via: 'local' };
      }) as any);
      wireCheckpointPolicy({ ...REPORTED_OLD_HELPER, backupHypervCheckpointProtocolVersion: 1 });

      await __testOnly.processDispatchBackup(DATA as any);

      expect(captured?.payload).toMatchObject({
        vmName: 'DC-01',
        jobId: 'job-1',
        backupMethod: 'checkpoint',
        allowCrashConsistent: true,
      });
    });
  });
});

describe('processDispatchBackup — approval_generation mismatch (site-ceiling gate contract §3)', () => {
  const CONFIG_ROW_GEN3 = { id: 'config-1', orgId: 'org-1', provider: 'local', providerConfig: {}, encryption: false, approvalGeneration: 3 };
  const updateLog: Array<{ table: unknown; payload: Record<string, unknown> }> = [];

  function wireSelects(configRow: Record<string, unknown> = CONFIG_ROW_GEN3) {
    mockDb.select.mockImplementation(((cols?: Record<string, unknown>) => {
      const keys = cols ? Object.keys(cols) : [];
      if (keys.length === 1 && keys[0] === 'orgId') return { from: () => ({ where: () => ({ limit: async () => [{ orgId: 'org-1' }] }) }) };
      let rows: unknown[];
      if (keys.length === 0) {
        rows = [configRow];
      } else if (keys.length === 1 && keys[0] === 'approvalGeneration') {
        // The same generation re-read immediately before each send.
        rows = [{ approvalGeneration: configRow.approvalGeneration }];
      } else if (keys.length === 1 && keys[0] === 'status') {
        rows = [];
      } else if (keys[0] === 'agentId') {
        rows = [{ agentId: 'agent-1', ...REPORTED_OLD_HELPER }];
      } else if (keys.includes('featureLinkId')) {
        rows = [{ featureLinkId: null, backupMode: 'file', modeTargets: { paths: ['/data'] } }];
      } else if (keys.length === 2 && keys.includes('id') && keys.includes('snapshotId')) {
        // D18 W01: stampDispatchPinAndIdentity's base-candidate lookup —
        // no eligible base for these generation-gate tests (irrelevant to
        // what this describe block asserts).
        rows = [];
      } else if (keys.includes('retirementId')) {
        // #6351: stampDispatchPinAndIdentity's fallback-reason probe — runs
        // only when no base was selected, and only feeds the log line.
        rows = [];
      } else if (keys.length === 1 && keys[0] === 'id') {
        rows = [];
      } else if (keys.length === 1 && keys[0] === 'seedSeriesId') {
        rows = [{ seedSeriesId: null }];
      } else if (keys.length === 3 && keys[0] === 'integrityVersion' && keys[1] === 'manifestVersion' && keys[2] === 'incarnationStartedAt') {
        rows = []; // helper-capability read: an older helper (legacy base selection)
      } else {
        throw new Error(`unexpected select shape: ${JSON.stringify(keys)}`);
      }
      const limitFn = vi.fn().mockResolvedValue(rows);
      return {
        from: vi.fn().mockReturnValue({
          innerJoin: vi.fn().mockReturnValue({
            leftJoin: vi.fn().mockReturnValue({
              where: vi.fn().mockReturnValue({ orderBy: vi.fn().mockReturnValue({ limit: limitFn }) }),
            }),
          }),
          where: vi.fn().mockReturnValue({ limit: limitFn, for: limitFn }),
        }),
      };
    }) as never);
  }

  function wireUpdates() {
    mockDb.update.mockImplementation(((table: unknown) => ({
      set: (payload: Record<string, unknown>) => ({
        where: () => {
          updateLog.push({ table, payload });
          // Awaitable as-is; `.returning()` is the claim of the dispatch.
          return Object.assign(Promise.resolve([]), { returning: async () => [{ id: 'job-1' }] });
        },
      }),
    })) as never);
  }

  beforeEach(() => {
    vi.clearAllMocks();
    updateLog.length = 0;
    wireSelects();
    wireUpdates();
    agentRelayMock.isAgentConnectedAnywhere.mockResolvedValue(true);
    agentRelayMock.dispatchCommandToAgent.mockResolvedValue({ status: 'sent', via: 'local' });
  });

  it('fails the job closed with backup_config_changed when the job generation does not match the reloaded config', async () => {
    const DATA = { type: 'dispatch-backup' as const, jobId: 'job-1', configId: 'config-1', orgId: 'org-1', deviceId: 'device-1', configGeneration: 2 };

    const result = await __testOnly.processDispatchBackup(DATA as any);

    expect(result).toEqual({ dispatched: false });
    expect(agentRelayMock.dispatchCommandToAgent).not.toHaveBeenCalled();
    expect(updateLog.some((u) => u.payload.errorLog === 'backup_config_changed')).toBe(true);
  });

  it('dispatches normally when the job generation matches the reloaded config', async () => {
    const DATA = { type: 'dispatch-backup' as const, jobId: 'job-1', configId: 'config-1', orgId: 'org-1', deviceId: 'device-1', configGeneration: 3 };

    const result = await __testOnly.processDispatchBackup(DATA as any);

    expect(result).toEqual({ dispatched: true });
  });

  it('fails the job when the loaded config belongs to a different org than the job', async () => {
    wireSelects({ ...CONFIG_ROW_GEN3, orgId: 'org-2' });
    const DATA = { type: 'dispatch-backup' as const, jobId: 'job-1', configId: 'config-1', orgId: 'org-1', deviceId: 'device-1', configGeneration: 3 };

    const result = await __testOnly.processDispatchBackup(DATA as any);

    expect(result).toEqual({ dispatched: false });
    expect(agentRelayMock.dispatchCommandToAgent).not.toHaveBeenCalled();
    expect(updateLog.some((u) => u.payload.status === 'failed' && u.payload.errorLog === 'backup_config_org_mismatch')).toBe(true);
  });

  it('dispatches normally when the job carries no generation (legacy payload, opt-in only)', async () => {
    const DATA = { type: 'dispatch-backup' as const, jobId: 'job-1', configId: 'config-1', orgId: 'org-1', deviceId: 'device-1' };

    const result = await __testOnly.processDispatchBackup(DATA as any);

    expect(result).toEqual({ dispatched: true });
  });
});
