/**
 * AI Backup & DR Tool Input Schemas
 *
 * Zod schemas for validating backup, MSSQL, Hyper-V, Vault,
 * Cloud-to-Cloud, SLA, and DR plan tool inputs.
 * Extracted from aiToolSchemas.ts to keep file sizes manageable.
 */

import { z } from 'zod';
import { isVolumeRootRestoreTarget } from '@breeze/shared';
// Pool-free leaf (imports only zod) shared with the route schema.
import { hypervOptionsSchema, isAbsoluteRebuildPath } from './bareMetalRebuildSchemas';
// Pool-free leaf as well: where local vaults may live.
import { isSupportedLocalStorePath, LOCAL_STORE_PATH_UNSUPPORTED_MESSAGE, SMB_VAULT_UNSUPPORTED_MESSAGE } from './localStoreTargets';

/**
 * #12638: why restore_snapshot refuses a volume-root targetPath. A restore
 * there writes every file from that volume back over its original; only a
 * technician in the Restore wizard can confirm that.
 */
export const VOLUME_ROOT_TARGET_REFUSAL =
  'The target is the root of a drive or share; if the files came from it, restoring there writes each one back over its original. '
  + 'Choose a new, empty folder as the target (for example a new folder on that drive). Overwriting the originals must be confirmed by a technician in the Restore wizard.';

// Reusable validators (duplicated locally to avoid circular imports)
const uuid = z.string().guid();

// restore_as_vm's two engine arms. Named so the Agent SDK envelope below is
// built from the same objects the validator uses, never hand-mirrored.
const restoreAsVmHypervArm = z.object({
  engine: z.literal('hyperv'),
  snapshotId: uuid,
  targetDeviceId: uuid,
  // W03-D4 (#6757): the registry advertises only 'hyperv' and the handler
  // refuses anything else (aiToolsBackupVm.ts), so Zod no longer accepts
  // 'vmware' only for the handler to reject it.
  hypervisor: z.enum(['hyperv']),
  vmName: z.string().min(1).max(200),
  // W03-D4: advertised by the registry and stored by the handler in the
  // restore job's targetConfig, but missing here.
  switchName: z.string().min(1).max(200).optional(),
  vmSpecs: z.object({
    memoryMb: z.number().int().min(512).optional(),
    cpuCount: z.number().int().min(1).optional(),
    diskSizeGb: z.number().int().min(1).optional(),
  }).optional(),
});

const restoreAsVmRebuildArm = z.object({
  engine: z.literal('rebuild'),
  snapshotId: uuid,
  rebuildHostDeviceId: uuid,
  outputPath: z.string().min(1).max(1024).refine(
    (p) => isAbsoluteRebuildPath(p) && p.toLowerCase().endsWith('.vhdx') && !p.includes('..'),
    { message: 'absolute .vhdx path required (POSIX or a Windows drive letter, no UNC)' },
  ),
  imageSizeGb: z.number().int().min(1).optional(),
  hyperv: hypervOptionsSchema,
}).strict();

/**
 * W03-D4 (#6757). Agent SDK shapes for tools whose `toolInputSchemas` entry is
 * not a plain `z.object` (so `inputShape()` cannot read `.shape`). The SDK's
 * `tool()` wraps a ZodRawShape in `z.object` and STRIPS keys absent from it
 * (and the #11861 PreToolUse guard refuses them first), so the shape must
 * carry every key either arm accepts. Every key is optional
 * here: `validateToolInput` runs the full pipe afterwards and enforces each
 * arm's required fields and its strictness.
 */
export const TOOL_SDK_INPUT_SHAPES: Readonly<Record<string, z.ZodRawShape>> = {
  restore_as_vm: {
    ...restoreAsVmHypervArm.omit({ engine: true }).partial().shape,
    ...restoreAsVmRebuildArm.omit({ engine: true }).partial().shape,
    engine: z.enum(['hyperv', 'rebuild']).optional(),
  },
};

const backupPath = z.string().max(4096).refine(
  (path) => !path.includes('\0'),
  { message: 'Path contains null bytes' }
).refine(
  (path) => !path.includes('..'),
  { message: 'Path traversal (..) not allowed' }
);

export const backupToolSchemas: Record<string, z.ZodType> = {
  // Backup & DR tool modules
  query_backups: z.object({
    orgId: uuid.optional(),
    seriesId: uuid.optional(),
    action: z.enum(['list_configs', 'list_jobs', 'list_policies', 'list_seed_series', 'list_seed_outstanding']),
    status: z.enum(['pending', 'running', 'completed', 'completed_with_errors', 'failed', 'cancelled', 'partial']).optional(),
    deviceId: uuid.optional(),
    configId: uuid.optional(),
    limit: z.number().int().min(1).max(100).optional(),
  }).refine(input => input.action !== 'list_seed_outstanding' || !!input.seriesId,
    { message: 'seriesId is required for list_seed_outstanding', path: ['seriesId'] }),

  get_backup_status: z.object({
    deviceId: uuid.optional(),
  }),

  browse_snapshots: z.object({
    deviceId: uuid,
    limit: z.number().int().min(1).max(100).optional(),
  }),

  trigger_backup: z.object({
    deviceId: uuid,
    configId: uuid,
  }),

  restore_snapshot: z.object({
    snapshotId: uuid,
    deviceId: uuid,
    // #12638: refused here, before an approval is asked for. The device is not
    // known here: what only macOS reads as a root is left to the handler (#12747).
    targetPath: backupPath.refine((path) => !isVolumeRootRestoreTarget(path, 'linux'), { message: VOLUME_ROOT_TARGET_REFUSAL }).optional(),
    selectedPaths: z.array(backupPath).max(1000).optional(),
  }),

  // Two engines (bare-metal W05a). `hyperv` keeps the pre-existing shape;
  // `rebuild` is strict and carries no `identity` — the server forces
  // `identity: 'new'` for engine-produced images (spec §9).
  restore_as_vm: z.preprocess(
    (value) =>
      value && typeof value === 'object' && !Array.isArray(value) && !('engine' in value)
        ? { ...(value as Record<string, unknown>), engine: 'hyperv' }
        : value,
    z.discriminatedUnion('engine', [restoreAsVmHypervArm, restoreAsVmRebuildArm]),
  ),

  instant_boot_vm: z.object({
    snapshotId: uuid,
    targetDeviceId: uuid,
    vmName: z.string().min(1).max(200),
    vmSpecs: z.object({
      memoryMb: z.number().int().min(512).optional(),
      cpuCount: z.number().int().min(1).optional(),
      diskSizeGb: z.number().int().min(1).optional(),
    }).optional(),
  }),

  get_vm_restore_estimate: z.object({
    snapshotId: uuid,
  }),

  query_mssql_instances: z.object({
    deviceId: uuid.optional(),
    status: z.string().max(50).optional(),
    limit: z.number().int().min(1).max(100).optional(),
  }),

  get_mssql_backup_status: z.object({
    deviceId: uuid.optional(),
    database: z.string().max(256).optional(),
    limit: z.number().int().min(1).max(100).optional(),
  }),

  trigger_mssql_backup: z.object({
    deviceId: uuid,
    instance: z.string().min(1).max(256).regex(/^[a-zA-Z0-9_\-. ]+$/),
    database: z.string().min(1).max(256).regex(/^[a-zA-Z0-9_\-. ]+$/),
    backupType: z.enum(['full', 'differential', 'log']).optional(),
  }),

  restore_mssql_database: z.object({
    deviceId: uuid,
    snapshotId: uuid,
    instance: z.string().min(1).max(256).regex(/^[a-zA-Z0-9_\-. ]+$/).optional(),
    targetDatabase: z.string().min(1).max(256).regex(/^[a-zA-Z0-9_\-. ]+$/),
    noRecovery: z.boolean().optional(),
  }),

  verify_mssql_backup: z.object({
    snapshotId: uuid,
    instance: z.string().min(1).max(256).regex(/^[a-zA-Z0-9_\-. ]+$/).optional(),
  }),

  query_hyperv_vms: z.object({
    deviceId: uuid.optional(),
    state: z.string().max(30).optional(),
    limit: z.number().int().min(1).max(100).optional(),
  }),

  get_hyperv_vm_details: z.object({
    vmId: uuid,
  }),

  manage_hyperv_vm: z.object({
    vmId: uuid,
    action: z.enum(['start', 'stop', 'force_stop', 'pause', 'resume', 'save']),
  }),

  trigger_hyperv_backup: z.object({
    vmId: uuid,
    consistencyType: z.enum(['application', 'crash']).optional(),
  }),

  restore_hyperv_vm: z.object({
    deviceId: uuid,
    snapshotId: uuid,
    vmName: z.string().min(1).max(256).optional(),
    generateNewId: z.boolean().optional(),
  }),

  manage_hyperv_checkpoints: z.object({
    vmId: uuid,
    action: z.enum(['create', 'delete', 'apply']),
    checkpointName: z.string().max(256).optional(),
  }),

  query_vaults: z.object({
    deviceId: uuid.optional(),
    isActive: z.boolean().optional(),
    lastSyncStatus: z.string().max(50).optional(),
    limit: z.number().int().min(1).max(100).optional(),
  }),

  get_vault_status: z.object({
    deviceId: uuid,
  }),

  trigger_vault_sync: z.object({
    vaultId: uuid,
    snapshotId: z.string().min(1).max(200).optional(),
  }),

  configure_vault: z.object({
    action: z.enum(['create', 'update']),
    vaultId: uuid.optional(),
    deviceId: uuid.optional(),
    vaultPath: backupPath
      .refine((path) => isSupportedLocalStorePath(path), { message: LOCAL_STORE_PATH_UNSUPPORTED_MESSAGE })
      .optional(),
    // SMB share vaults are not supported; the stored type still reads back.
    vaultType: z.enum(['local', 'usb'], {
      error: (issue) => (issue.input === 'smb' ? SMB_VAULT_UNSUPPORTED_MESSAGE : undefined),
    }).optional(),
    retentionCount: z.number().int().min(1).max(100).optional(),
    isActive: z.boolean().optional(),
  }).superRefine((data, ctx) => {
    if (data.action === 'create') {
      if (!data.deviceId) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['deviceId'], message: 'deviceId is required for create' });
      }
      if (!data.vaultPath) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['vaultPath'], message: 'vaultPath is required for create' });
      }
    }
    if (data.action === 'update' && !data.vaultId) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['vaultId'], message: 'vaultId is required for update' });
    }
  }),

  query_c2c_connections: z.object({
    provider: z.string().max(30).optional(),
    status: z.string().max(30).optional(),
    limit: z.number().int().min(1).max(100).optional(),
  }),

  query_c2c_jobs: z.object({
    configId: uuid.optional(),
    status: z.enum(['pending', 'running', 'completed', 'failed', 'cancelled']).optional(),
    from: z.string().datetime({ offset: true }).optional(),
    to: z.string().datetime({ offset: true }).optional(),
    limit: z.number().int().min(1).max(100).optional(),
  }),

  search_c2c_items: z.object({
    configId: uuid.optional(),
    userEmail: z.string().email().optional(),
    itemType: z.string().max(50).optional(),
    keyword: z.string().max(500).optional(),
    includeDeleted: z.boolean().optional(),
    limit: z.number().int().min(1).max(100).optional(),
    offset: z.number().int().min(0).max(100000).optional(),
  }),

  trigger_c2c_sync: z.object({
    configId: uuid,
  }),

  restore_c2c_items: z.object({
    itemIds: z.array(uuid).min(1).max(1000),
    targetConnectionId: uuid.optional(),
  }),

  query_backup_sla: z.object({
    isActive: z.boolean().optional(),
    limit: z.number().int().min(1).max(100).optional(),
  }),

  get_sla_breaches: z.object({
    configId: uuid.optional(),
    deviceId: uuid.optional(),
    eventType: z.string().max(50).optional(),
    unresolvedOnly: z.boolean().optional(),
    from: z.string().datetime({ offset: true }).optional(),
    to: z.string().datetime({ offset: true }).optional(),
    limit: z.number().int().min(1).max(100).optional(),
  }),

  get_sla_compliance_report: z.object({
    daysBack: z.number().int().min(1).max(365).optional(),
  }),

  configure_backup_sla: z.object({
    action: z.enum(['create', 'update']),
    configId: uuid.optional(),
    name: z.string().min(1).max(200).optional(),
    rpoTargetMinutes: z.number().int().min(1).optional(),
    rtoTargetMinutes: z.number().int().min(1).optional(),
    targetDevices: z.array(uuid).max(5000).optional(),
    targetGroups: z.array(uuid).max(5000).optional(),
    alertOnBreach: z.boolean().optional(),
    isActive: z.boolean().optional(),
    orgId: uuid.optional(),
  }).superRefine((data, ctx) => {
    if (data.action === 'create') {
      if (!data.name) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['name'], message: 'name is required for create' });
      }
      if (!data.rpoTargetMinutes) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['rpoTargetMinutes'], message: 'rpoTargetMinutes is required for create' });
      }
      if (!data.rtoTargetMinutes) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['rtoTargetMinutes'], message: 'rtoTargetMinutes is required for create' });
      }
    }
    if (data.action === 'update' && !data.configId) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['configId'], message: 'configId is required for update' });
    }
  }),

  query_dr_plans: z.object({
    status: z.enum(['draft', 'active', 'archived']).optional(),
    limit: z.number().int().min(1).max(100).optional(),
  }),

  get_dr_plan_details: z.object({
    planId: uuid,
  }),

  get_dr_execution_status: z.object({
    executionId: uuid.optional(),
    planId: uuid.optional(),
    status: z.string().max(30).optional(),
    limit: z.number().int().min(1).max(100).optional(),
  }),

  execute_dr_plan: z.object({
    planId: uuid,
    executionType: z.enum(['rehearsal', 'failover', 'failback']),
  }),

  manage_dr_plan: z.object({
    action: z.enum(['create_plan', 'update_plan', 'add_group', 'update_group', 'delete_group']),
    planId: uuid.optional(),
    groupId: uuid.optional(),
    name: z.string().min(1).max(200).optional(),
    description: z.string().max(2000).optional(),
    status: z.enum(['draft', 'active', 'archived']).optional(),
    rpoTargetMinutes: z.number().int().min(1).optional(),
    rtoTargetMinutes: z.number().int().min(1).optional(),
    sequence: z.number().int().min(0).optional(),
    dependsOnGroupId: uuid.optional(),
    devices: z.array(uuid).max(5000).optional(),
    restoreConfig: z.record(z.string(), z.unknown()).optional(),
    estimatedDurationMinutes: z.number().int().min(0).optional(),
    orgId: uuid.optional(),
  }).superRefine((data, ctx) => {
    if ((data.action === 'update_plan' || data.action === 'add_group' || data.action === 'update_group' || data.action === 'delete_group') && !data.planId) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['planId'], message: 'planId is required for this action' });
    }
    if ((data.action === 'update_group' || data.action === 'delete_group') && !data.groupId) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['groupId'], message: 'groupId is required for this action' });
    }
    if (data.action === 'create_plan' && !data.name) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['name'], message: 'name is required for create_plan' });
    }
    if (data.action === 'add_group' && !data.name) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['name'], message: 'name is required for add_group' });
    }
  }),
};
