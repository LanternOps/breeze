import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const actorGate = vi.hoisted(() => ({ refusal: vi.fn(async (): Promise<unknown> => null) }));
vi.mock('./backupRestoreActorGate', () => ({
  restoreIntegrityRefusalForActor: (...args: unknown[]) => actorGate.refusal(...(args as [])),
}));
vi.mock('../db', () => ({
  runOutsideDbContext: vi.fn((fn) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  db: {
    select: vi.fn(),
    insert: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
  },
}));

vi.mock('./commandQueue', () => ({
  CommandTypes: {
    HYPERV_VM_STATE: 'hyperv_vm_state',
    HYPERV_BACKUP: 'hyperv_backup',
    HYPERV_RESTORE: 'hyperv_restore',
    HYPERV_CHECKPOINT: 'hyperv_checkpoint',
  },
}));

// The org/cross-site restore authorization is covered by
// aiToolsRestoreAuthorization.test.ts and aiToolsRestoreScope.integration.test.ts;
// here it is stubbed so the select sequences below stay the handler's own.
vi.mock('./aiToolsRestoreAuthorization', () => ({
  authorizeAiRestore: vi.fn(async () => ({ ok: true })),
}));
vi.mock('./aiDispatch', () => ({
  aiQueueCommandForExecution: vi.fn(),
}));

const resolveBackupConfigForDeviceMock = vi.fn();
vi.mock('./featureConfigResolver', () => ({
  // Pass-through of the real helper (unit-tested in featureConfigResolver.backupSelectionSpecs.test.ts).
  hypervStagingDirFromSettings: (s: { targets?: { stagingDir?: string } } | null | undefined) => s?.targets?.stagingDir,
  resolveBackupConfigForDevice: (...args: unknown[]) =>
    resolveBackupConfigForDeviceMock(...(args as [])),
}));

import { db } from '../db';
import type { AuthContext } from '../middleware/auth';
import type { AiTool } from './aiTools';
import { validateToolInput } from './aiToolSchemas';
import { aiQueueCommandForExecution } from './aiDispatch';
import { registerHypervTools } from './aiToolsHyperv';
import { HYPERV_CHECKPOINT_HELPER_UPDATE_REQUIRED_MESSAGE } from './backupWriteHelperGate';

const ORG_ID = '11111111-1111-1111-1111-111111111111';
const DEVICE_ID = '22222222-2222-2222-2222-222222222222';
const VM_ID = '33333333-3333-3333-3333-333333333333';
const CONFIG_ID = '44444444-4444-4444-8444-444444444444';

// D20b follow-up: resolveBackupWriteCommandDestination/resolveBackupProviderConfig
// (services/backupProviderConfig.ts) run for real against the mocked db, so
// dispatch-and-restore tests need a backup_configs row queued for the
// destination-resolution select.
const DESTINATION_CONFIG_ROW = { provider: 'local', providerConfig: { path: '/tmp/backups' }, encryption: false };

const EXPECTED_TOOLS = [
  'query_hyperv_vms',
  'get_hyperv_vm_details',
  'manage_hyperv_vm',
  'trigger_hyperv_backup',
  'restore_hyperv_vm',
  'manage_hyperv_checkpoints',
] as const;

const EXPECTED_TIERS: Record<(typeof EXPECTED_TOOLS)[number], number> = {
  query_hyperv_vms: 1,
  get_hyperv_vm_details: 1,
  manage_hyperv_vm: 3,
  trigger_hyperv_backup: 3,
  restore_hyperv_vm: 3,
  manage_hyperv_checkpoints: 2,
};

function createQueryChain(rows: any[] = []) {
  const chain: any = {};
  chain.from = vi.fn(() => chain);
  chain.leftJoin = vi.fn(() => chain);
  chain.where = vi.fn(() => chain);
  chain.groupBy = vi.fn(() => chain);
  chain.orderBy = vi.fn(() => chain);
  chain.limit = vi.fn(() => chain);
  chain.offset = vi.fn(() => chain);
  chain.then = (resolve: (value: any[]) => unknown, reject?: (error: unknown) => unknown) =>
    Promise.resolve(rows).then(resolve, reject);
  return chain;
}

function createInsertChain(rows: any[] = []) {
  const chain: any = {};
  chain.values = vi.fn(() => chain);
  chain.returning = vi.fn(() => Promise.resolve(rows));
  chain.onConflictDoNothing = vi.fn(() => Promise.resolve());
  return chain;
}

function createUpdateChain(rows: any[] = []) {
  const chain: any = {};
  chain.set = vi.fn(() => chain);
  chain.where = vi.fn(() => chain);
  chain.returning = vi.fn(() => Promise.resolve(rows));
  chain.then = (resolve: (value: any[]) => unknown, reject?: (error: unknown) => unknown) =>
    Promise.resolve(rows).then(resolve, reject);
  return chain;
}

function createDeleteChain(rows: any[] = []) {
  const chain: any = {};
  chain.where = vi.fn(() => chain);
  chain.then = (resolve: (value: any[]) => unknown, reject?: (error: unknown) => unknown) =>
    Promise.resolve(rows).then(resolve, reject);
  return chain;
}

function setDefaultDbMocks() {
  vi.mocked(db.select).mockImplementation(() => createQueryChain([]) as any);
  vi.mocked(db.insert).mockImplementation(() => createInsertChain([]) as any);
  vi.mocked(db.update).mockImplementation(() => createUpdateChain([]) as any);
  vi.mocked(db.delete).mockImplementation(() => createDeleteChain([]) as any);
  resolveBackupConfigForDeviceMock.mockResolvedValue({
    configId: '44444444-4444-4444-8444-444444444444',
    featureLinkId: '55555555-5555-4555-8555-555555555555',
  });
  vi.mocked(aiQueueCommandForExecution).mockResolvedValue({
    command: { id: 'cmd-1', status: 'queued' },
    error: null,
  } as any);
}

function mockSelectSequence(rowsList: any[][]) {
  let index = 0;
  vi.mocked(db.select).mockImplementation(() => createQueryChain(rowsList[index++] ?? []) as any);
}

function makeAuth(): AuthContext {
  return {
    user: { id: 'user-1', email: 'test@example.com', name: 'Test User' },
    token: {} as any,
    partnerId: null,
    orgId: ORG_ID,
    scope: 'organization',
    accessibleOrgIds: [ORG_ID],
    canAccessOrg: (orgId: string) => orgId === ORG_ID,
    orgCondition: vi.fn(() => undefined),
    aiOrigin: { kind: 'ai_assistant', sessionId: 'test-session' },
  } as any;
}

function buildToolMap(): Map<string, AiTool> {
  const toolMap = new Map<string, AiTool>();
  registerHypervTools(toolMap);
  return toolMap;
}

function prepareHandlerMocks(toolName: string) {
  const vmRow = {
    id: VM_ID,
    orgId: ORG_ID,
    deviceId: DEVICE_ID,
    vmId: 'hyperv-vm-1',
    vmName: 'Accounting VM',
    state: 'running',
    generation: 2,
    memoryMb: 4096,
    processorCount: 4,
    rctEnabled: true,
    hasPassthroughDisks: false,
    checkpoints: ['daily'],
    vhdPaths: ['C:/VMs/accounting.vhdx'],
    notes: 'primary',
    hostname: 'hyperv-01',
    deviceStatus: 'online',
    lastDiscoveredAt: new Date('2026-03-01T00:00:00Z'),
    createdAt: new Date('2026-03-01T00:00:00Z'),
    updatedAt: new Date('2026-03-02T00:00:00Z'),
  };

  switch (toolName) {
    case 'query_hyperv_vms':
      mockSelectSequence([[vmRow]]);
      break;
    case 'get_hyperv_vm_details':
      mockSelectSequence([[vmRow]]);
      break;
    case 'manage_hyperv_vm':
      mockSelectSequence([[vmRow]]);
      break;
    case 'trigger_hyperv_backup':
      // D20b follow-up: resolveBackupWriteCommandDestination issues its own
      // db.select for the backup_configs row (2nd select, after the VM
      // lookup) — same builder the REST /hyperv/backup route now uses.
      mockSelectSequence([
        [vmRow],
        [DESTINATION_CONFIG_ROW],
      ]);
      vi.mocked(db.insert).mockImplementationOnce(() =>
        createInsertChain([{ id: 'backup-job-1' }]) as any
      );
      break;
    case 'manage_hyperv_checkpoints':
      mockSelectSequence([[vmRow]]);
      break;
    case 'restore_hyperv_vm':
      // D20b follow-up: resolveBackupProviderConfig issues a 3rd db.select
      // for the backup_configs row the snapshot's configId points at.
      mockSelectSequence([
        [{ id: DEVICE_ID }],
        [{
          id: '66666666-6666-4666-8666-666666666666',
          orgId: ORG_ID,
          providerSnapshotId: 'hyperv-accounting-1',
          configId: CONFIG_ID,
          metadata: { backupKind: 'hyperv_export' },
        }],
        [DESTINATION_CONFIG_ROW],
      ]);
      break;
    default:
      mockSelectSequence([[]]);
  }
}

describe('registerHypervTools', () => {
  let toolMap: Map<string, AiTool>;

  beforeEach(() => {
    vi.clearAllMocks();
    setDefaultDbMocks();
    toolMap = buildToolMap();
  });

  it('registers all expected Hyper-V tools', () => {
    expect(toolMap.size).toBe(EXPECTED_TOOLS.length);
    expect(Array.from(toolMap.keys()).sort()).toEqual([...EXPECTED_TOOLS].sort());
  });

  it.each(Object.entries(EXPECTED_TIERS))('assigns tier %s -> %s', (toolName, tier) => {
    expect(toolMap.get(toolName)!.tier).toBe(tier);
  });

  it.each([
    ['query_hyperv_vms', { deviceId: DEVICE_ID, state: 'running', limit: 10 }],
    ['get_hyperv_vm_details', { vmId: VM_ID }],
    ['manage_hyperv_vm', { vmId: VM_ID, action: 'start' }],
    ['trigger_hyperv_backup', { vmId: VM_ID, consistencyType: 'application' }],
    ['restore_hyperv_vm', { deviceId: DEVICE_ID, snapshotId: '66666666-6666-4666-8666-666666666666', vmName: 'Recovered VM' }],
    ['manage_hyperv_checkpoints', { vmId: VM_ID, action: 'create', checkpointName: 'prepatch' }],
  ])('accepts valid input for %s', (toolName, input) => {
    expect(validateToolInput(toolName, input as Record<string, unknown>)).toEqual({ success: true });
  });

  it.each([
    ['query_hyperv_vms', { deviceId: 'not-a-uuid' }],
    ['get_hyperv_vm_details', {}],
    ['manage_hyperv_vm', { vmId: VM_ID }],
    ['trigger_hyperv_backup', {}],
    ['restore_hyperv_vm', { deviceId: DEVICE_ID }],
    ['manage_hyperv_checkpoints', { vmId: VM_ID }],
  ])('rejects invalid input for %s', (toolName, input) => {
    const result = validateToolInput(toolName, input as Record<string, unknown>);
    expect(result.success).toBe(false);
  });
});

describe('aiToolsHyperv handlers', () => {
  let toolMap: Map<string, AiTool>;

  beforeEach(() => {
    vi.clearAllMocks();
    setDefaultDbMocks();
    toolMap = buildToolMap();
  });

  it.each([
    ['query_hyperv_vms', {}],
    ['get_hyperv_vm_details', { vmId: VM_ID }],
    ['manage_hyperv_vm', { vmId: VM_ID, action: 'start' }],
    ['trigger_hyperv_backup', { vmId: VM_ID }],
    ['restore_hyperv_vm', { deviceId: DEVICE_ID, snapshotId: '66666666-6666-4666-8666-666666666666' }],
    ['manage_hyperv_checkpoints', { vmId: VM_ID, action: 'create', checkpointName: 'prepatch' }],
  ])('%s handler returns a JSON string', async (toolName, input) => {
    prepareHandlerMocks(toolName);
    const result = await toolMap.get(toolName)!.handler(input as Record<string, unknown>, makeAuth());
    expect(typeof result).toBe('string');
    expect(() => JSON.parse(result)).not.toThrow();
  });

  it('uses orgCondition for org-scoped Hyper-V queries', async () => {
    prepareHandlerMocks('query_hyperv_vms');
    const auth = makeAuth();

    await toolMap.get('query_hyperv_vms')!.handler({}, auth);

    expect(auth.orgCondition).toHaveBeenCalled();
  });

  it('safeHandler returns error JSON when the handler throws', async () => {
    vi.mocked(db.select).mockImplementation(() => {
      throw new Error('boom');
    });

    const result = await toolMap.get('query_hyperv_vms')!.handler({}, makeAuth());
    const parsed = JSON.parse(result);

    expect(parsed).toEqual({ error: 'Operation failed. Check server logs for details.' });
  });

  it('queues VM state commands with targetState for the agent', async () => {
    prepareHandlerMocks('manage_hyperv_vm');

    await toolMap.get('manage_hyperv_vm')!.handler({ vmId: VM_ID, action: 'start' }, makeAuth());

    expect(aiQueueCommandForExecution).toHaveBeenCalledWith(
      expect.anything(),
      'manage_hyperv_vm',
      DEVICE_ID,
      'hyperv_vm_state',
      { vmName: 'Accounting VM', targetState: 'start' },
      expect.objectContaining({ userId: 'user-1' })
    );
  });

  it('queues Hyper-V backups without a local export path', async () => {
    prepareHandlerMocks('trigger_hyperv_backup');

    await toolMap.get('trigger_hyperv_backup')!.handler({ vmId: VM_ID, consistencyType: 'crash' }, makeAuth());

    expect(aiQueueCommandForExecution).toHaveBeenCalledWith(
      expect.anything(),
      'trigger_hyperv_backup',
      DEVICE_ID,
      'hyperv_backup',
      {
        // #13229: the agent attests only a payload carrying jobId.
        jobId: 'backup-job-1',
        backupJobId: 'backup-job-1',
        // D20b follow-up: same provider/providerConfig/storageEncryption
        // shape the REST /hyperv/backup route now attaches — the helper only
        // builds a manager from THIS payload when it has no agent.yaml
        // backup config, the normal state for every policy-managed device.
        configId: CONFIG_ID,
        provider: 'local',
        providerConfigRef: { configId: CONFIG_ID, orgId: ORG_ID },
        storageEncryption: { required: false, mode: 'disabled' },
        vmName: 'Accounting VM',
        consistencyType: 'crash',
      },
      expect.objectContaining({ userId: 'user-1' })
    );
  });

  it('records the destination storage identity on the backup job it creates', async () => {
    prepareHandlerMocks('trigger_hyperv_backup');
    // Swap the destination row (the second select) for an S3 destination.
    const baseSelect = vi.mocked(db.select).getMockImplementation()!;
    let selectCall = 0;
    vi.mocked(db.select).mockImplementation(((...args: unknown[]) => (++selectCall === 2
      ? createQueryChain([{
        provider: 's3',
        providerConfig: { endpoint: 'https://Storage.Example.com:9443', bucket: 'Backups', accessKeyId: 'AKIA', secretAccessKey: 'secret' },
        encryption: false,
      }])
      : (baseSelect as (...a: unknown[]) => unknown)(...args))) as any);
    const jobInsert = createInsertChain([{ id: 'job-1' }]);
    vi.mocked(db.insert).mockReset().mockImplementation(() => jobInsert as any);

    await toolMap.get('trigger_hyperv_backup')!.handler({ vmId: VM_ID, consistencyType: 'application' }, makeAuth());

    expect(jobInsert.values).toHaveBeenCalledWith(expect.objectContaining({
      backupType: 'application',
      storageIdentity: 's3::storage.example.com:9443::Backups',
    }));
  });

  // D20b follow-up: a resolved config id whose backup_configs row has since
  // been deleted must fail clearly and never dispatch a command the helper
  // can't act on.
  it('fails the AI-dispatched Hyper-V backup when the destination config no longer resolves', async () => {
    const vmRow = {
      id: VM_ID,
      orgId: ORG_ID,
      deviceId: DEVICE_ID,
      vmName: 'Accounting VM',
    };
    mockSelectSequence([
      [vmRow],
      [], // backup_configs row missing
    ]);

    const result = await toolMap.get('trigger_hyperv_backup')!.handler(
      { vmId: VM_ID, consistencyType: 'crash' },
      makeAuth()
    );

    expect(JSON.parse(result)).toEqual({ error: 'Backup destination configuration not found for this snapshot' });
    expect(aiQueueCommandForExecution).not.toHaveBeenCalled();
  });

  it('queues Hyper-V restore commands using snapshotId', async () => {
    prepareHandlerMocks('restore_hyperv_vm');

    await toolMap.get('restore_hyperv_vm')!.handler(
      { deviceId: DEVICE_ID, snapshotId: '66666666-6666-4666-8666-666666666666', vmName: 'Recovered VM' },
      makeAuth()
    );

    expect(aiQueueCommandForExecution).toHaveBeenCalledWith(
      expect.anything(),
      'restore_hyperv_vm',
      DEVICE_ID,
      'hyperv_restore',
      {
        snapshotId: 'hyperv-accounting-1',
        vmName: 'Recovered VM',
        generateNewId: true,
        // D20b follow-up: the helper builds its read provider from THIS
        // command's own payload the same way REST /hyperv/restore does.
        provider: 'local',
        providerConfigRef: { configId: CONFIG_ID, orgId: ORG_ID },
      },
      expect.objectContaining({ userId: 'user-1' })
    );
  });

  describe('trigger_hyperv_backup backup method and job id (#13229)', () => {
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it('trigger_hyperv_backup sends jobId', async () => {
      prepareHandlerMocks('trigger_hyperv_backup');
      await toolMap.get('trigger_hyperv_backup')!.handler({ vmId: VM_ID }, makeAuth());
      const sent = vi.mocked(aiQueueCommandForExecution).mock.lastCall?.[4] as Record<string, unknown>;
      // The agent attests the snapshot only when the payload carries jobId;
      // backupJobId stays for the stale-command reaper.
      expect(sent.jobId).toBe('backup-job-1');
      expect(sent.backupJobId).toBe('backup-job-1');
    });

    it("trigger_hyperv_backup uses the profile hyperv selection's method", async () => {
      vi.stubEnv('BACKUP_HYPERV_CHECKPOINT', 'on');
      prepareHandlerMocks('trigger_hyperv_backup');
      resolveBackupConfigForDeviceMock.mockResolvedValue({
        configId: CONFIG_ID,
        featureLinkId: '55555555-5555-4555-8555-555555555555',
        settings: { featureLinkId: '55555555-5555-4555-8555-555555555555', backupProfileId: 'profile-1', targets: {} },
        selectionSpecs: [
          { backupMode: 'hyperv', targets: { consistencyType: 'application', method: 'checkpoint', crashConsistentFallback: true } },
        ],
      });
      await toolMap.get('trigger_hyperv_backup')!.handler({ vmId: VM_ID }, makeAuth());
      expect(vi.mocked(aiQueueCommandForExecution).mock.lastCall?.[4]).toMatchObject({
        jobId: 'backup-job-1',
        backupMethod: 'checkpoint',
        allowCrashConsistent: true,
      });
    });

    it('trigger_hyperv_backup sends the export method for a checkpoint policy while the flag is off', async () => {
      vi.stubEnv('BACKUP_HYPERV_CHECKPOINT', 'off');
      prepareHandlerMocks('trigger_hyperv_backup');
      resolveBackupConfigForDeviceMock.mockResolvedValue({
        configId: CONFIG_ID,
        featureLinkId: '55555555-5555-4555-8555-555555555555',
        settings: { featureLinkId: '55555555-5555-4555-8555-555555555555', backupProfileId: null, targets: { method: 'checkpoint' } },
        selectionSpecs: null,
      });
      await toolMap.get('trigger_hyperv_backup')!.handler({ vmId: VM_ID }, makeAuth());
      const sent = vi.mocked(aiQueueCommandForExecution).mock.lastCall?.[4];
      expect(sent).not.toHaveProperty('backupMethod');
      expect(sent).not.toHaveProperty('allowCrashConsistent');
    });

    it('trigger_hyperv_backup sends the export method for an org outside the canary list', async () => {
      vi.stubEnv('BACKUP_HYPERV_CHECKPOINT', 'canary');
      vi.stubEnv('BACKUP_HYPERV_CHECKPOINT_ORG_IDS', '99999999-9999-4999-8999-999999999999');
      prepareHandlerMocks('trigger_hyperv_backup');
      resolveBackupConfigForDeviceMock.mockResolvedValue({
        configId: CONFIG_ID,
        featureLinkId: '55555555-5555-4555-8555-555555555555',
        settings: { featureLinkId: '55555555-5555-4555-8555-555555555555', backupProfileId: 'profile-1', targets: {} },
        selectionSpecs: [{ backupMode: 'hyperv', targets: { method: 'checkpoint', crashConsistentFallback: true } }],
      });
      await toolMap.get('trigger_hyperv_backup')!.handler({ vmId: VM_ID }, makeAuth());
      const sent = vi.mocked(aiQueueCommandForExecution).mock.lastCall?.[4];
      expect(sent).toMatchObject({ jobId: 'backup-job-1' });
      expect(sent).not.toHaveProperty('backupMethod');
      expect(sent).not.toHaveProperty('allowCrashConsistent');
    });

    it('trigger_hyperv_backup ignores a method in the tool input', async () => {
      vi.stubEnv('BACKUP_HYPERV_CHECKPOINT', 'on');
      prepareHandlerMocks('trigger_hyperv_backup');
      await toolMap.get('trigger_hyperv_backup')!.handler({ vmId: VM_ID, method: 'checkpoint' }, makeAuth());
      expect(vi.mocked(aiQueueCommandForExecution).mock.lastCall?.[4]).not.toHaveProperty('backupMethod');
    });

    it('returns the update-the-agent message when the gate refuses', async () => {
      vi.stubEnv('BACKUP_HYPERV_CHECKPOINT', 'on');
      prepareHandlerMocks('trigger_hyperv_backup');
      resolveBackupConfigForDeviceMock.mockResolvedValue({
        configId: CONFIG_ID,
        featureLinkId: '55555555-5555-4555-8555-555555555555',
        settings: { featureLinkId: '55555555-5555-4555-8555-555555555555', targets: { method: 'checkpoint' } },
        selectionSpecs: null,
      });
      vi.mocked(aiQueueCommandForExecution).mockResolvedValueOnce({
        command: null,
        error: HYPERV_CHECKPOINT_HELPER_UPDATE_REQUIRED_MESSAGE,
      } as never);
      const update = createUpdateChain();
      vi.mocked(db.update).mockReset().mockImplementation(() => update as any);

      const result = await toolMap.get('trigger_hyperv_backup')!.handler({ vmId: VM_ID }, makeAuth());

      expect(JSON.parse(result)).toEqual({ error: HYPERV_CHECKPOINT_HELPER_UPDATE_REQUIRED_MESSAGE });
      expect(update.set).toHaveBeenCalledWith(expect.objectContaining({
        status: 'failed',
        errorLog: HYPERV_CHECKPOINT_HELPER_UPDATE_REQUIRED_MESSAGE,
      }));
    });
  });

  describe('Hyper-V staging location (#13128)', () => {
    function withPolicyStagingDir(stagingDir: string) {
      resolveBackupConfigForDeviceMock.mockResolvedValue({
        configId: CONFIG_ID,
        featureLinkId: '55555555-5555-4555-8555-555555555555',
        settings: { featureLinkId: '55555555-5555-4555-8555-555555555555', targets: { stagingDir } },
      });
    }

    it('trigger_hyperv_backup forwards stagingDir', async () => {
      prepareHandlerMocks('trigger_hyperv_backup');
      withPolicyStagingDir('D:\\S');
      await toolMap.get('trigger_hyperv_backup')!.handler({ vmId: VM_ID }, makeAuth());
      expect(vi.mocked(aiQueueCommandForExecution).mock.lastCall?.[4]).toMatchObject({ stagingDir: 'D:\\S' });
    });

    it('restore_hyperv_vm forwards the target device stagingDir', async () => {
      prepareHandlerMocks('restore_hyperv_vm');
      withPolicyStagingDir('E:\\Stage');
      await toolMap.get('restore_hyperv_vm')!.handler(
        { deviceId: DEVICE_ID, snapshotId: '66666666-6666-4666-8666-666666666666' },
        makeAuth()
      );
      expect(resolveBackupConfigForDeviceMock).toHaveBeenCalledWith(DEVICE_ID);
      expect(vi.mocked(aiQueueCommandForExecution).mock.lastCall?.[4]).toMatchObject({ stagingDir: 'E:\\Stage' });
    });

    it('restore_hyperv_vm sends none for a device with no backup policy', async () => {
      prepareHandlerMocks('restore_hyperv_vm');
      resolveBackupConfigForDeviceMock.mockResolvedValue(null);
      await toolMap.get('restore_hyperv_vm')!.handler(
        { deviceId: DEVICE_ID, snapshotId: '66666666-6666-4666-8666-666666666666' },
        makeAuth()
      );
      expect(vi.mocked(aiQueueCommandForExecution).mock.lastCall?.[4]).not.toHaveProperty('stagingDir');
    });
  });

  describe('restore_hyperv_vm routing by kind (#13229)', () => {
    const SNAPSHOT_ID = '66666666-6666-4666-8666-666666666666';
    const SOURCE_DEVICE_ID = '77777777-7777-4777-8777-777777777777';
    function withSnapshot(metadata: Record<string, unknown>, deviceId: string | null = DEVICE_ID) {
      mockSelectSequence([
        [{ id: DEVICE_ID }],
        [{ id: SNAPSHOT_ID, orgId: ORG_ID, providerSnapshotId: 'hyperv-accounting-1', deviceId, configId: CONFIG_ID, metadata }],
        [DESTINATION_CONFIG_ROW],
      ]);
      vi.mocked(aiQueueCommandForExecution).mockResolvedValue({ command: { id: 'cmd-1', status: 'pending' }, error: undefined } as never);
    }
    async function restore() {
      return JSON.parse(
        await toolMap.get('restore_hyperv_vm')!.handler({ deviceId: DEVICE_ID, snapshotId: SNAPSHOT_ID }, makeAuth()),
      );
    }
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it('refuses a seed checkpoint before Hyper-V restore', async () => {
      mockSelectSequence([
        [{ id: DEVICE_ID }],
        [{ id: SNAPSHOT_ID, orgId: ORG_ID, coverageKind: 'seed_checkpoint' }],
      ]);
      expect(await restore()).toMatchObject({ code: 'checkpoint_selective_only' });
      expect(aiQueueCommandForExecution).not.toHaveBeenCalled();
    });

    it('restores a hyperv_checkpoint snapshot with backupKind in the payload, with the flag off', async () => {
      vi.stubEnv('BACKUP_HYPERV_CHECKPOINT', 'off');
      withSnapshot({ backupKind: 'hyperv_checkpoint', vmName: 'APP01' });
      const result = await restore();
      expect(result.success).toBe(true);
      expect(result).not.toHaveProperty('warnings');
      expect(vi.mocked(aiQueueCommandForExecution).mock.lastCall?.[4]).toMatchObject({ backupKind: 'hyperv_checkpoint' });
    });

    it('still restores hyperv_export with no backupKind in the payload', async () => {
      withSnapshot({ backupKind: 'hyperv_export', vmName: 'APP01' });
      expect((await restore()).success).toBe(true);
      expect(vi.mocked(aiQueueCommandForExecution).mock.lastCall?.[4]).not.toHaveProperty('backupKind');
    });

    it('rejects an mssql snapshot', async () => {
      withSnapshot({ backupKind: 'mssql_database' });
      expect(await restore()).toEqual({ error: 'Snapshot is not a Hyper-V backup' });
      expect(aiQueueCommandForExecution).not.toHaveBeenCalled();
    });

    it('returns the update-the-agent message for a checkpoint restore to a helper without the capability', async () => {
      withSnapshot({ backupKind: 'hyperv_checkpoint', vmName: 'APP01' });
      vi.mocked(aiQueueCommandForExecution).mockResolvedValueOnce({
        command: null,
        error: HYPERV_CHECKPOINT_HELPER_UPDATE_REQUIRED_MESSAGE,
      } as never);
      expect(await restore()).toEqual({ error: HYPERV_CHECKPOINT_HELPER_UPDATE_REQUIRED_MESSAGE });
    });

    it('warns when a vTPM checkpoint snapshot is restored to another device', async () => {
      withSnapshot({ backupKind: 'hyperv_checkpoint', vmName: 'APP01', vtpm: true }, SOURCE_DEVICE_ID);
      const result = await restore();
      expect(result.success).toBe(true);
      expect(result.warnings).toEqual([
        "This VM has a virtual TPM and is being restored to a different Hyper-V host. It starts only if that host trusts the source host's guardian key; this is not yet certified.",
      ]);
    });

    it('warns for a vTPM snapshot adopted by reconciliation', async () => {
      withSnapshot({
        backupKind: 'hyperv_checkpoint',
        vmName: 'APP01',
        vtpm: true,
        checkpointSchemaVersion: 1,
        reconciledFromStorage: true,
      }, null);
      expect((await restore()).warnings).toHaveLength(1);
    });

    it('does not warn for a vTPM checkpoint snapshot restored to its own host', async () => {
      withSnapshot({ backupKind: 'hyperv_checkpoint', vmName: 'APP01', vtpm: true });
      expect(await restore()).not.toHaveProperty('warnings');
    });
  });

  it('refuses an AI Hyper-V restore of a snapshot without an integrity attestation, before queueing anything', async () => {
    prepareHandlerMocks('restore_hyperv_vm');
    actorGate.refusal.mockResolvedValueOnce({
      code: 'snapshot_integrity_unavailable',
      message: 'This backup has no integrity attestation. A technician must restore it from the Breeze console with two-factor confirmation.',
    });

    const result = await toolMap.get('restore_hyperv_vm')!.handler(
      { deviceId: DEVICE_ID, snapshotId: '66666666-6666-4666-8666-666666666666', vmName: 'Recovered VM' },
      makeAuth()
    );

    expect(JSON.parse(result)).toEqual({
      error: 'This backup has no integrity attestation. A technician must restore it from the Breeze console with two-factor confirmation.',
      code: 'snapshot_integrity_unavailable',
    });
    expect(actorGate.refusal).toHaveBeenCalledWith({
      snapshotDbId: '66666666-6666-4666-8666-666666666666',
      targetDeviceId: DEVICE_ID,
      commandType: 'hyperv_restore',
      actor: 'ai_agent',
    });
    expect(aiQueueCommandForExecution).not.toHaveBeenCalled();
  });

  // D20b follow-up: a snapshot that predates destination tracking (configId
  // NULL) must fail with a clear error rather than silently dispatching a
  // restore the helper can't act on.
  it('fails AI-dispatched Hyper-V restore for a snapshot that predates destination tracking', async () => {
    mockSelectSequence([
      [{ id: DEVICE_ID }],
      [{
        id: '66666666-6666-4666-8666-666666666666',
        orgId: ORG_ID,
        providerSnapshotId: 'hyperv-accounting-1',
        configId: null,
        metadata: { backupKind: 'hyperv_export' },
      }],
    ]);

    const result = await toolMap.get('restore_hyperv_vm')!.handler(
      { deviceId: DEVICE_ID, snapshotId: '66666666-6666-4666-8666-666666666666', vmName: 'Recovered VM' },
      makeAuth()
    );

    expect(JSON.parse(result).error).toMatch(/predates backup destination tracking/);
    expect(aiQueueCommandForExecution).not.toHaveBeenCalled();
  });
});
