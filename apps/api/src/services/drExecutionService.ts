import { and, eq, inArray, notInArray, or } from 'drizzle-orm';
import { db, runOutsideDbContext, withSystemDbAccessContext, type Database } from '../db';
import { drPlanDefinitionDigest, readDrPlanDefinition, type VerifiedDrPlan } from './drPlanDefinition';
import { DR_EXECUTION_ACTIVE_STATUSES } from './drPlanWrites';
import {
  BARE_METAL_RECOVERY_TERMINAL,
  backupConfigs,
  backupSnapshots,
  bareMetalRecoveries,
  deviceCommands,
  devices,
  drExecutions,
  drPlanGroups,
  type BareMetalRecoveryStatus,
} from '../db/schema';
import type { AuthContext } from '../middleware/auth';
import { createAuditLogAsync } from './auditService';
import {
  BareMetalRecoveryError,
  RecoveryIntegrityRefusedError,
  cancelBareMetalRecovery,
  createBareMetalRecovery,
  mintRecoveryTokenForRecovery,
} from './bareMetalRecoveryService';
import { queueBareMetalRebuildWithSystemPrecheck, type BareMetalRebuildPayload } from './bareMetalRebuildCommand';
import { rebuildPathMatchesHostOs } from './bareMetalRebuildSchemas';
import { CommandTypes, queueCommandForExecutionWithSystemPrecheck } from './commandQueue';
import {
  BACKUP_READ_CREDENTIAL_COMMAND_TYPES,
  backupReadCredentialPayload,
} from './backupCommandCredentials';
import { withoutCredentialShapedKeys } from './drStoredCredentialKeys';
import { restoreIntegrityRefusalForActor } from './backupRestoreActorGate';
import { resolveServerUrl } from './recoveryBootstrap';
import {
  authorizeQueuedRecoveryWork,
  captureRecoveryAuthorizationSubject,
  RecoveryAuthorizationDeniedError,
  RecoveryAuthorizationTransientError,
  type RecoveryAuthorizationIntent,
  type RecoveryAuthorizationSubjectRow,
} from './recoveryAuthorizationSubject';
import {
  ResilienceAuthorizationError,
  type ResilienceResourceRef,
} from './resilienceSiteAuthorization';
import { checkpointRestoreRefusal } from '@breeze/shared';
import {
  DR_STEP_TYPES,
  drGroupsWithoutRehearsal,
  hasDrRehearsalForm,
  normalizeDrStepType,
} from '@breeze/shared/constants';
import { drRecoveredDevices } from './drGroupDevices';
import { drGroupsReadable } from './drReadAuthorization';
import { cancelWaitingDrRecoveries } from './drRunStop';
import { NO_REHEARSAL_FORM_MESSAGE, REHEARSAL_NOT_SUPPORTED, wasRefusedAsRehearsal } from './drRehearsalDelivery';
import { isFeatureVisible } from './featureMaturity';
import { DR_STEP_FEATURE, DR_STEP_TYPE_UNAVAILABLE, isDrStepTypeHidden } from './drStepFeature';
import {
  DR_BARE_METAL_REBUILD_DEFAULT_OUTPUT_DIR,
  DR_STEP_BARE_METAL_REBUILD,
  defaultRebuildOutputDir,
  drBareMetalRebuildConfigSchema,
  isBareMetalRebuildConfig,
  joinRebuildOutputPath,
  resolveLatestRestorableSnapshot as resolveLatestRestorableSnapshotWithDb,
  resolveLatestRestorableSnapshotId as resolveLatestRestorableSnapshotIdWithDb,
  type DrBareMetalRebuildConfig,
} from './drBareMetalRebuildStep';

// Every DR step type the editor can save (shared with the web editor, #11856).
// BARE_METAL_REBUILD is not a device command for failover/failback — see
// dispatchBareMetalRebuildGroup.
const DR_ALLOWED_COMMAND_TYPES = new Set<string>(DR_STEP_TYPES);

export type DrPlanGroupRecord = typeof drPlanGroups.$inferSelect;
type DrExecutionRecord = typeof drExecutions.$inferSelect;
type DeviceCommandRecord = typeof deviceCommands.$inferSelect;
type BareMetalRecoveryRecord = typeof bareMetalRecoveries.$inferSelect;
type DbTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
type DrDb = typeof db | DbTransaction;

export const DR_RECOVERY_AUTHORIZATION_INTENT: RecoveryAuthorizationIntent = {
  operation: 'restore',
  requiredPermission: { resource: 'devices', action: 'execute' },
  requiredDelegatedScopesAny: ['ai:execute', 'devices:execute'],
  requiredAiTool: 'execute_dr_plan',
};

// #242 hardening: dispatchGroup/dispatchBareMetalRebuildGroup no longer call
// the agent-socket dispatch themselves. They run inside the reconcile tick's
// ambient system transaction and must only record what SHOULD be dispatched;
// the actual dispatch (and the DB write recording its outcome) happens after
// that transaction has committed — see dispatchDrPendingWork below. Doing the
// dispatch inside the ambient transaction, even via a "with system precheck"
// helper wrapped in `runOutsideDbContext`, held a SECOND pooled connection
// open concurrently with the tick's own connection — the exact shape behind
// two production pool-wedge incidents (#2417, #6671).
export type PendingCommandDispatch = {
  kind: 'command';
  groupId: string;
  groupName: string;
  deviceId: string;
  commandType: string;
  payload: Record<string, unknown>;
  userId?: string;
  expectedOrgId: string;
};

export type PendingBareMetalRebuildDispatch = {
  kind: 'bare_metal_rebuild';
  groupId: string;
  groupName: string;
  deviceId: string;
  recoveryId: string;
  hostDeviceId: string;
  orgId: string;
  userId: string | null;
  payload: BareMetalRebuildPayload;
  /** The already-committed recovery row's createdAt, threaded through for the eventual queuedRecoveries entry. */
  createdAt: string;
};

export type PendingDrDispatch = PendingCommandDispatch | PendingBareMetalRebuildDispatch;

export type DrReconcileOutcome = {
  execution: DrExecutionRecord | null;
  nextDelayMs: number | null;
  /** Dispatch work recorded this tick but not yet sent — dispatch after the caller's transaction commits. */
  pending: PendingDrDispatch[];
};

type PlannedGroup = {
  id: string;
  name: string;
  sequence: number;
  deviceCount: number;
  estimatedDurationMinutes: number | null;
  dependsOnGroupId: string | null;
  restoreConfig: Record<string, unknown>;
};

type QueuedDrCommand = {
  groupId: string;
  groupName: string;
  deviceId: string;
  commandId: string;
  commandType: string;
  status: string;
};

/**
 * W05b: one entry per (group, device) whose step created a `bare_metal_recoveries`
 * row instead of (failover/failback) or in addition to (rehearsal) a device
 * command. The dedupe key at dispatch is `(groupId, deviceId)`, so reconcile
 * can never mint a second recovery for a device. `commandId` is the
 * rehearsal's `bare_metal_rebuild` command on the HOST, or null.
 */
export type QueuedDrRecovery = {
  groupId: string;
  groupName: string;
  deviceId: string;
  recoveryId: string;
  executingDeviceId: string | null;
  commandId: string | null;
  createdAt: string;
};

type FailedDispatch = {
  groupId: string;
  groupName: string;
  deviceId?: string;
  commandType?: string;
  error: string;
};

export type GroupDeviceStatus = {
  id: string;
  status: 'pending' | 'running' | 'completed' | 'failed';
  commandId?: string;
  commandType?: string;
  error?: string;
  /** W05b — set when the device's status derives from a recovery row. */
  recoveryId?: string;
  recoveryStatus?: BareMetalRecoveryStatus | null;
  executingDeviceId?: string | null;
  /** `timeout` when `now - createdAt > waitTimeoutMinutes` while the recovery is still non-terminal. */
  reason?: 'timeout';
};

type GroupResult = {
  groupId: string;
  name: string;
  sequence: number;
  dependsOnGroupId: string | null;
  status: 'pending' | 'running' | 'completed' | 'failed';
  startedAt: string | null;
  completedAt: string | null;
  devices: GroupDeviceStatus[];
};

/**
 * The group definition an execution runs, captured once at creation (under the
 * plan row lock) and never re-read from the live plan. Internal: status views
 * strip it (drExecutionView.ts).
 */
export type DrExecutionDefinition = {
  version: 1;
  planId: string;
  orgId: string;
  groups: DrPlanGroupRecord[];
};

export type DrExecutionResults = {
  definition?: DrExecutionDefinition;
  dispatchStatus: 'queued' | 'running' | 'partial' | 'failed' | 'completed';
  queuedAt: string;
  groupCount: number;
  deviceCount: number;
  plannedGroups: PlannedGroup[];
  queuedCommands: QueuedDrCommand[];
  /** W05b. Missing on executions persisted before the field existed — normalised to []. */
  queuedRecoveries: QueuedDrRecovery[];
  failedDispatches: FailedDispatch[];
  groupResults: GroupResult[];
  activeGroupId?: string | null;
  haltReason?: string | null;
  /** Historical audit context only. Never authorization authority. */
  authorizedDeviceIds?: string[] | null;
};

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? { ...(value as Record<string, unknown>) }
    : {};
}

function normalizeQueuedCommands(value: unknown): QueuedDrCommand[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((entry): entry is Record<string, unknown> => !!entry && typeof entry === 'object' && !Array.isArray(entry))
    .map((entry) => ({
      groupId: String(entry.groupId ?? ''),
      groupName: String(entry.groupName ?? ''),
      deviceId: String(entry.deviceId ?? ''),
      commandId: String(entry.commandId ?? ''),
      commandType: String(entry.commandType ?? ''),
      status: String(entry.status ?? 'pending'),
    }))
    .filter((entry) => entry.groupId && entry.commandId && entry.deviceId);
}

function normalizeQueuedRecoveries(value: unknown): QueuedDrRecovery[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((entry): entry is Record<string, unknown> => !!entry && typeof entry === 'object' && !Array.isArray(entry))
    .map((entry) => ({
      groupId: String(entry.groupId ?? ''),
      groupName: String(entry.groupName ?? ''),
      deviceId: String(entry.deviceId ?? ''),
      recoveryId: String(entry.recoveryId ?? ''),
      executingDeviceId: typeof entry.executingDeviceId === 'string' ? entry.executingDeviceId : null,
      commandId: typeof entry.commandId === 'string' ? entry.commandId : null,
      createdAt: String(entry.createdAt ?? ''),
    }))
    .filter((entry) => entry.groupId && entry.recoveryId && entry.deviceId);
}

function normalizeFailedDispatches(value: unknown): FailedDispatch[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((entry): entry is Record<string, unknown> => !!entry && typeof entry === 'object' && !Array.isArray(entry))
    .map((entry) => ({
      groupId: String(entry.groupId ?? ''),
      groupName: String(entry.groupName ?? ''),
      deviceId: typeof entry.deviceId === 'string' ? entry.deviceId : undefined,
      commandType: typeof entry.commandType === 'string' ? entry.commandType : undefined,
      error: String(entry.error ?? 'Dispatch failed'),
    }))
    .filter((entry) => entry.groupId && entry.error);
}

function normalizePlannedGroups(groups: DrPlanGroupRecord[]): PlannedGroup[] {
  return groups.map((group) => ({
    id: group.id,
    name: group.name,
    sequence: group.sequence,
    deviceCount: Array.isArray(group.devices) ? group.devices.length : 0,
    estimatedDurationMinutes: group.estimatedDurationMinutes ?? null,
    dependsOnGroupId: group.dependsOnGroupId ?? null,
    restoreConfig: asRecord(group.restoreConfig),
  }));
}

function buildInitialResults(groups: DrPlanGroupRecord[], queuedAt: Date): DrExecutionResults {
  const plannedGroups = normalizePlannedGroups(groups);
  const groupResults: GroupResult[] = groups.map((group) => ({
    groupId: group.id,
    name: group.name,
    sequence: group.sequence,
    dependsOnGroupId: group.dependsOnGroupId ?? null,
    status: 'pending',
    startedAt: null,
    completedAt: null,
    devices: (Array.isArray(group.devices) ? group.devices : []).map((deviceId) => ({
      id: deviceId,
      status: 'pending',
    })),
  }));

  return {
    dispatchStatus: 'queued',
    queuedAt: queuedAt.toISOString(),
    groupCount: plannedGroups.length,
    deviceCount: plannedGroups.reduce((sum, group) => sum + group.deviceCount, 0),
    plannedGroups,
    queuedCommands: [],
    queuedRecoveries: [],
    failedDispatches: [],
    groupResults,
    activeGroupId: null,
    haltReason: null,
  };
}

function normalizeCommandStatus(command: DeviceCommandRecord | undefined): GroupDeviceStatus['status'] {
  if (!command) return 'running';
  if (command.status === 'completed') return 'completed';
  if (command.status === 'failed' || wasRefusedAsRehearsal(command)) return 'failed';
  return 'running';
}

function extractCommandError(command: DeviceCommandRecord | undefined): string | undefined {
  if (wasRefusedAsRehearsal(command)) return NO_REHEARSAL_FORM_MESSAGE;
  const result = asRecord(command?.result);
  if (typeof result.error === 'string' && result.error.trim()) return result.error;
  if (typeof result.stderr === 'string' && result.stderr.trim()) return result.stderr;
  return undefined;
}

/** The group's wait budget for a BARE_METAL_REBUILD step (schema default when unset/invalid). */
function bareMetalRebuildWaitTimeoutMs(group: Pick<DrPlanGroupRecord, 'restoreConfig'>): number {
  const parsed = drBareMetalRebuildConfigSchema.safeParse(asRecord(group.restoreConfig));
  const minutes = parsed.success
    ? parsed.data.waitTimeoutMinutes
    : drBareMetalRebuildConfigSchema.parse({ commandType: DR_STEP_BARE_METAL_REBUILD }).waitTimeoutMinutes;
  return minutes * 60_000;
}

function recoveryDeviceStatus(
  deviceId: string,
  queued: QueuedDrRecovery,
  row: BareMetalRecoveryRecord | undefined,
  waitTimeoutMs: number,
  now: Date,
): GroupDeviceStatus {
  const base: GroupDeviceStatus = {
    id: deviceId,
    status: 'running',
    commandType: DR_STEP_BARE_METAL_REBUILD,
    recoveryId: queued.recoveryId,
    recoveryStatus: row?.status ?? null,
    executingDeviceId: queued.executingDeviceId,
    ...(queued.commandId ? { commandId: queued.commandId } : {}),
  };
  const status = row?.status;
  if (status === 'checked_in' || status === 'completed') {
    return { ...base, status: 'completed' };
  }
  if (status === 'failed' || status === 'refused') {
    return { ...base, status: 'failed', ...(row?.failureReason ? { error: row.failureReason } : {}) };
  }
  const createdAt = row?.createdAt ?? new Date(queued.createdAt);
  if (!Number.isNaN(createdAt.getTime()) && now.getTime() - createdAt.getTime() > waitTimeoutMs) {
    return {
      ...base,
      status: 'failed',
      reason: 'timeout',
      error: `Recovery did not complete within ${Math.round(waitTimeoutMs / 60_000)} minutes`,
    };
  }
  return base;
}

function recoveryTerminalAt(row: BareMetalRecoveryRecord): Date {
  return row.completedAt ?? row.checkedInAt ?? row.updatedAt;
}

export function computeGroupResults(
  groups: DrPlanGroupRecord[],
  queuedCommands: QueuedDrCommand[],
  queuedRecoveries: QueuedDrRecovery[],
  failedDispatches: FailedDispatch[],
  commandMap: Map<string, DeviceCommandRecord>,
  recoveryMap: Map<string, BareMetalRecoveryRecord>,
  now: Date = new Date(),
): GroupResult[] {
  return groups.map((group) => {
    const devices = Array.isArray(group.devices) ? group.devices : [];
    const queuedForGroup = queuedCommands.filter((entry) => entry.groupId === group.id);
    const recoveriesForGroup = queuedRecoveries.filter((entry) => entry.groupId === group.id);
    const dispatchFailures = failedDispatches.filter((entry) => entry.groupId === group.id);
    const waitTimeoutMs = recoveriesForGroup.length > 0 ? bareMetalRebuildWaitTimeoutMs(group) : 0;

    const deviceStatuses: GroupDeviceStatus[] = devices.map((deviceId) => {
      const queued = queuedForGroup.find((entry) => entry.deviceId === deviceId);
      const queuedRecovery = recoveriesForGroup.find((entry) => entry.deviceId === deviceId);
      const dispatchFailure = dispatchFailures.find((entry) => entry.deviceId === deviceId);
      const command = queued ? commandMap.get(queued.commandId) : undefined;

      if (dispatchFailure) {
        return {
          id: deviceId,
          status: 'failed',
          commandId: queued?.commandId,
          commandType: queued?.commandType ?? dispatchFailure.commandType,
          error: dispatchFailure.error,
        };
      }

      if (queuedRecovery) {
        return recoveryDeviceStatus(deviceId, queuedRecovery, recoveryMap.get(queuedRecovery.recoveryId), waitTimeoutMs, now);
      }

      if (!queued) {
        return { id: deviceId, status: 'pending' };
      }

      return {
        id: deviceId,
        status: normalizeCommandStatus(command),
        commandId: queued.commandId,
        commandType: queued.commandType,
        error: extractCommandError(command),
      };
    });

    const commandRows = queuedForGroup
      .map((entry) => commandMap.get(entry.commandId))
      .filter((entry): entry is DeviceCommandRecord => !!entry);
    const recoveryRows = recoveriesForGroup
      .map((entry) => recoveryMap.get(entry.recoveryId))
      .filter((entry): entry is BareMetalRecoveryRecord => !!entry);
    const startedAt = [
      ...commandRows.map((entry) => entry.executedAt ?? entry.createdAt),
      ...recoveryRows.map((entry) => entry.createdAt),
    ]
      .filter((value): value is Date => value instanceof Date)
      .sort((a, b) => a.getTime() - b.getTime())[0] ?? null;
    const allCommandsDone = commandRows.length > 0 && commandRows.every((entry) => entry.completedAt instanceof Date);
    const allRecoveriesDone = recoveryRows.length > 0 && recoveryRows.every((entry) => BARE_METAL_RECOVERY_TERMINAL.has(entry.status));
    const completedAt = (commandRows.length === 0 || allCommandsDone)
      && (recoveryRows.length === 0 || allRecoveriesDone)
      && (commandRows.length > 0 || recoveryRows.length > 0)
      ? [
          ...commandRows.map((entry) => entry.completedAt as Date),
          ...recoveryRows.map(recoveryTerminalAt),
        ].sort((a, b) => b.getTime() - a.getTime())[0] ?? null
      : null;

    let status: GroupResult['status'] = 'pending';
    if (deviceStatuses.some((entry) => entry.status === 'failed')) {
      status = deviceStatuses.some((entry) => entry.status === 'running') ? 'running' : 'failed';
    } else if (deviceStatuses.length > 0 && deviceStatuses.every((entry) => entry.status === 'completed')) {
      status = 'completed';
    } else if (deviceStatuses.some((entry) => entry.status === 'running' || entry.status === 'completed')) {
      status = 'running';
    }

    if (dispatchFailures.length > 0 && !deviceStatuses.some((entry) => entry.status === 'running')) {
      status = 'failed';
    }

    return {
      groupId: group.id,
      name: group.name,
      sequence: group.sequence,
      dependsOnGroupId: group.dependsOnGroupId ?? null,
      status,
      startedAt: startedAt ? startedAt.toISOString() : null,
      completedAt: completedAt ? completedAt.toISOString() : null,
      devices: deviceStatuses,
    };
  });
}

export class DrRecoveryAuthorizationDeniedError extends Error {
  readonly retriable = false;

  constructor(readonly code: string) {
    super(code);
    this.name = 'DrRecoveryAuthorizationDeniedError';
  }
}

/**
 * Denial codes that mean "a prerequisite resource is missing", which the route
 * renders as 404. Every other `DrRecoveryAuthorizationDeniedError` code is a
 * malformed plan/step configuration — a 400.
 *
 * #6382: these codes reach the operator verbatim in the DR dashboard, so a
 * single overloaded `resource_not_found` was unactionable ("what is missing —
 * the snapshot? the host? the device?"). Each refusal now names its own
 * prerequisite so the console can print a sentence for it. `resource_not_found`
 * is retained only for a snapshot reference that resolves to nothing, which is
 * the one case where it is literally accurate.
 */
export const DR_MISSING_PREREQUISITE_DENIAL_CODES: ReadonlySet<string> = new Set([
  'resource_not_found',
  'no_restorable_snapshot',
  'no_recovery_source',
]);

/**
 * The plan definition captured for an execution cannot run for this request:
 * the plan is gone or archived, (for an approved execution) it no longer
 * matches the definition the approval covered, or a caller check on the
 * captured groups refused (`validateDefinition`).
 */
export type DrPlanDefinitionErrorCode =
  | 'plan_not_found'
  | 'plan_archived'
  | 'dr_plan_changed'
  | 'dr_plan_execution_in_progress'
  | 'backup_write_required'
  | 'step_type_unavailable'
  | typeof REHEARSAL_NOT_SUPPORTED;

const DR_PLAN_DEFINITION_ERROR_STATUS: Record<DrPlanDefinitionErrorCode, 400 | 403 | 404 | 409> = {
  plan_not_found: 404,
  plan_archived: 400,
  dr_plan_changed: 409,
  dr_plan_execution_in_progress: 409,
  backup_write_required: 403,
  step_type_unavailable: 400,
  rehearsal_not_supported: 400,
};

/** What a refusal says beyond its code: a sentence, and the names of the groups it is about. */
type DrRefusalDetail = { message: string; groups: string[] };

export class DrPlanDefinitionError extends Error {
  readonly retriable = false;

  constructor(readonly code: DrPlanDefinitionErrorCode, readonly detail?: DrRefusalDetail) {
    super(code);
    this.name = 'DrPlanDefinitionError';
  }
}

export type DrExecutionAuthorizationFailure = {
  status: 400 | 403 | 404 | 409 | 503;
  code: string;
} & Partial<DrRefusalDetail>;

/**
 * Translate an authorization failure raised while starting a DR execution into
 * the status the caller should see, or null when the error is not one.
 *
 * `createDrExecutionAndEnqueue` authorizes every group device against the
 * caller's site grant before an execution row exists, so a denial is a normal,
 * expected outcome for a site-restricted technician. Left uncaught it reaches
 * the global Hono handler, which renders anything that is not an HTTPException
 * as a 500 and reports it to Sentry — telling the caller the server broke and
 * burying a genuine authorization signal in fault noise (#3653).
 *
 * Returning null for an unrecognised error is deliberate: the caller must
 * rethrow it so real faults keep failing loudly.
 */
export function classifyDrExecutionAuthorizationError(
  error: unknown,
): DrExecutionAuthorizationFailure | null {
  if (error instanceof ResilienceAuthorizationError) {
    return { status: error.status, code: error.code };
  }
  if (error instanceof RecoveryAuthorizationTransientError) {
    // The subject could not be re-verified. Not a denial — a retryable outage.
    return { status: 503, code: error.code };
  }
  if (error instanceof RecoveryAuthorizationDeniedError) {
    return { status: 403, code: error.code };
  }
  if (error instanceof DrRecoveryAuthorizationDeniedError) {
    return {
      status: DR_MISSING_PREREQUISITE_DENIAL_CODES.has(error.code) ? 404 : 400,
      code: error.code,
    };
  }
  if (error instanceof DrPlanDefinitionError) {
    return { status: DR_PLAN_DEFINITION_ERROR_STATUS[error.code], code: error.code, ...error.detail };
  }
  return null;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type DrAuthorizationRefDependencies = {
  resolveProviderSnapshotId(orgId: string, snapshotId: string): Promise<string>;
  /**
   * W05b: a device's newest bare-metal-restorable snapshot, or null when it
   * has none. Optional so pre-W05b callers/tests keep their shape; the DB
   * resolver is the fallback.
   */
  resolveLatestRestorableSnapshotId?(orgId: string, deviceId: string): Promise<string | null>;
};

function defaultAuthorizationRefDependencies(tx?: DrDb) {
  // Resolve identity first. Never disclose coverage until every source and
  // target in the plan (or the current reconciliation group) is authorized.
  let checkpoint: { coverageKind: string } | undefined;
  return {
    async resolveProviderSnapshotId(ownerOrgId: string, snapshotId: string) {
      const row = await resolveProviderSnapshotWithDb(ownerOrgId, snapshotId, tx);
      if (row.coverageKind === 'seed_checkpoint') checkpoint = { coverageKind: row.coverageKind };
      return row.id;
    },
    assertRestorable() {
      if (checkpoint) throw new DrRecoveryAuthorizationDeniedError(checkpointRestoreRefusal(checkpoint, 'full').code);
    },
    resolveLatestRestorableSnapshotId: (ownerOrgId: string, deviceId: string) =>
      resolveLatestRestorableSnapshotIdWithDb(ownerOrgId, deviceId, tx),
  };
}

async function resolveProviderSnapshotWithDb(
  orgId: string,
  snapshotId: string,
  tx: DrDb = db,
) {
  const rows = await tx
    .select({ id: backupSnapshots.id, snapshotId: backupSnapshots.snapshotId, coverageKind: backupSnapshots.coverageKind })
    .from(backupSnapshots)
    .where(and(
      eq(backupSnapshots.orgId, orgId),
      UUID_PATTERN.test(snapshotId)
        ? or(eq(backupSnapshots.id, snapshotId), eq(backupSnapshots.snapshotId, snapshotId))
        : eq(backupSnapshots.snapshotId, snapshotId),
    ));

  const internal = rows.filter((row) => row.id === snapshotId);
  if (internal.length === 1) return internal[0]!;
  const external = rows.filter((row) => row.snapshotId === snapshotId);
  if (external.length !== 1) {
    throw new DrRecoveryAuthorizationDeniedError(
      external.length > 1 ? 'ambiguous_snapshot_reference' : 'resource_not_found',
    );
  }
  return external[0]!;
}

/**
 * The storage destination REFERENCE for a DR step whose agent handler reads
 * its destination from the command payload (Hyper-V / MSSQL restore). Derived
 * from the step's snapshot — the destination that snapshot was written to —
 * scoped to the execution's org, with the same internal-id-first precedence as
 * the authorization pass. Null when the step names no snapshot or the snapshot
 * has no tracked destination. The credential itself is resolved only when the
 * command is delivered (services/backupCommandCredentials.ts).
 */
async function resolveDrStepStorageReference(
  orgId: string,
  payload: Record<string, unknown>,
): Promise<{ reference: ReturnType<typeof backupReadCredentialPayload>; snapshotDbId: string } | { refusal: string } | null> {
  const snapshotRef =
    typeof payload.snapshotId === 'string' && payload.snapshotId.trim()
      ? payload.snapshotId
      : typeof payload.sourceSnapshotId === 'string' && payload.sourceSnapshotId.trim()
        ? payload.sourceSnapshotId
        : null;
  if (!snapshotRef) return null;

  const rows = await db
    .select({
      id: backupSnapshots.id,
      snapshotId: backupSnapshots.snapshotId,
      coverageKind: backupSnapshots.coverageKind,
      configId: backupSnapshots.configId,
      provider: backupConfigs.provider,
    })
    .from(backupSnapshots)
    .innerJoin(
      backupConfigs,
      and(eq(backupConfigs.id, backupSnapshots.configId), eq(backupConfigs.orgId, backupSnapshots.orgId)),
    )
    .where(and(
      eq(backupSnapshots.orgId, orgId),
      UUID_PATTERN.test(snapshotRef)
        ? or(eq(backupSnapshots.id, snapshotRef), eq(backupSnapshots.snapshotId, snapshotRef))
        : eq(backupSnapshots.snapshotId, snapshotRef),
    ));

  const internal = rows.filter((row) => row.id === snapshotRef);
  const matches = internal.length === 1 ? internal : rows.filter((row) => row.snapshotId === snapshotRef);
  if (matches.length !== 1 || !matches[0]!.configId) return null;
  if (matches[0]!.coverageKind === 'seed_checkpoint') {
    const refusal = checkpointRestoreRefusal(matches[0]!, 'full');
    return { refusal: `${refusal.code}: ${refusal.error}` };
  }
  return {
    reference: backupReadCredentialPayload(matches[0]!.configId, orgId, matches[0]!.provider),
    snapshotDbId: matches[0]!.id,
  };
}

/**
 * Integrity decision for a DR step (services/backupRestoreActorGate.ts): DR
 * runs as a system actor, which can never confirm a restore of a snapshot
 * without a usable attestation; such a step fails with the reason. Delivery
 * and recovery authentication enforce the same rules again.
 */
async function drIntegrityRefusal(snapshotDbId: string, targetDeviceId: string, commandType: string): Promise<string | null> {
  const refusal = await restoreIntegrityRefusalForActor({ snapshotDbId, targetDeviceId, commandType, actor: 'system' });
  return refusal ? refusal.message : null;
}

const DR_STORAGE_DESTINATION_COMMAND_TYPES = new Set(BACKUP_READ_CREDENTIAL_COMMAND_TYPES);

const EXPLICIT_SOURCE_FIELDS: ReadonlyArray<{
  field: string;
  kind: ResilienceResourceRef['kind'];
}> = [
  { field: 'sourceSnapshotId', kind: 'snapshot' },
  { field: 'restoreJobId', kind: 'restore_job' },
  { field: 'recoveryTokenId', kind: 'recovery_token' },
  { field: 'mediaArtifactId', kind: 'media_artifact' },
  { field: 'bootMediaArtifactId', kind: 'boot_media_artifact' },
];

/** Parse only identity fields; payload metadata and provider secrets stay unread. */
export async function resolveDrGroupAuthorizationRefs(
  group: Pick<DrPlanGroupRecord, 'devices' | 'restoreConfig'>,
  orgId: string,
  executionType: string,
  deps: DrAuthorizationRefDependencies = defaultAuthorizationRefDependencies(),
): Promise<ResilienceResourceRef[]> {
  const rawDeviceIds = Array.isArray(group.devices) ? group.devices : [];
  if (
    rawDeviceIds.length === 0
    || rawDeviceIds.some((value) => typeof value !== 'string' || !UUID_PATTERN.test(value))
  ) {
    throw new DrRecoveryAuthorizationDeniedError('group_has_no_valid_devices');
  }
  const deviceIds = [...new Set(rawDeviceIds as string[])];

  const restoreConfig = asRecord(group.restoreConfig);
  const payload = asRecord(restoreConfig.payload);
  const refs: ResilienceResourceRef[] = deviceIds.map((id) => ({ kind: 'device', id, role: 'target' }));
  const sourceKeys = new Set<string>();
  const addSource = (kind: ResilienceResourceRef['kind'], id: string) => {
    const key = `${kind}:${id}`;
    if (!sourceKeys.has(key)) {
      sourceKeys.add(key);
      refs.push({ kind, id, role: 'source' });
    }
  };

  // W05b BARE_METAL_REBUILD: the sources are each device's latest restorable
  // snapshot (a group holds N devices, so one pinned snapshot id cannot
  // describe N sources). A rehearsal writes N disk images onto the rebuild
  // host, so there the host is an authorized target too. No other execution
  // uses it: a failover starts also when the host was deleted or moved.
  if (isBareMetalRebuildConfig(restoreConfig)) {
    const parsed = drBareMetalRebuildConfigSchema.safeParse(restoreConfig);
    if (!parsed.success) {
      throw new DrRecoveryAuthorizationDeniedError('invalid_step_config');
    }
    const host = executionType === 'rehearsal' ? parsed.data.rebuildHostDeviceId : undefined;
    if (host && !deviceIds.includes(host)) {
      refs.push({ kind: 'device', id: host, role: 'target' });
    }
    const resolveLatest = deps.resolveLatestRestorableSnapshotId
      ?? ((ownerOrgId: string, deviceId: string) => resolveLatestRestorableSnapshotIdWithDb(ownerOrgId, deviceId));
    for (const deviceId of deviceIds) {
      const snapshotId = await resolveLatest(orgId, deviceId);
      if (!snapshotId) {
        throw new DrRecoveryAuthorizationDeniedError('no_restorable_snapshot');
      }
      addSource('snapshot', snapshotId);
    }
  }

  for (const { field, kind } of EXPLICIT_SOURCE_FIELDS) {
    for (const container of [restoreConfig, payload]) {
      const value = container[field];
      if (value === undefined) continue;
      if (typeof value !== 'string' || !UUID_PATTERN.test(value)) {
        throw new DrRecoveryAuthorizationDeniedError('invalid_recovery_source_reference');
      }
      addSource(kind, value);
    }
  }

  if (payload.snapshotId !== undefined) {
    if (typeof payload.snapshotId !== 'string' || !payload.snapshotId.trim()) {
      throw new DrRecoveryAuthorizationDeniedError('invalid_recovery_source_reference');
    }
    addSource('snapshot', await deps.resolveProviderSnapshotId(orgId, payload.snapshotId));
  }

  if (sourceKeys.size === 0) {
    throw new DrRecoveryAuthorizationDeniedError('no_recovery_source');
  }
  return refs;
}

async function authorizeDrGroups(
  subject: RecoveryAuthorizationSubjectRow,
  groups: readonly DrPlanGroupRecord[],
  orgId: string,
  executionType: string,
  tx: DrDb,
): Promise<void> {
  const refs: ResilienceResourceRef[] = [];
  const deps = defaultAuthorizationRefDependencies(tx);
  for (const group of groups) {
    refs.push(...await resolveDrGroupAuthorizationRefs(group, orgId, executionType, deps));
  }
  await authorizeQueuedRecoveryWork(subject, orgId, refs, DR_RECOVERY_AUTHORIZATION_INTENT);
  deps.assertRestorable();
}

/**
 * Capture the definition an execution will run, under the plan row lock.
 *
 * Plan writers (drPlanWrites.ts) take the same lock and refuse while an
 * execution is pending or running, so once this transaction commits the
 * pending execution row exists and the definition cannot change under it.
 * The same lock makes one execution per plan at a time: a second start (two
 * approved intents, or two HTTP requests) waits for the first to commit, then
 * sees its pending execution and refuses, so no restore is sent twice.
 * An approved execution (`verified`) must still match the definition its
 * approval digest covered; anything else refuses with `dr_plan_changed`. So
 * does a start that names the plan revision its caller read
 * (`expectedUpdatedAt`): every plan writer moves `updated_at` under this lock.
 * The digest covers the stored rows; the device lists are normalised after it.
 */
async function captureExecutionDefinition(
  planId: string,
  orgId: string,
  verified: VerifiedDrPlan | undefined,
  expectedUpdatedAt: string | undefined,
  tx: Database,
): Promise<DrPlanGroupRecord[]> {
  if (verified && (verified.definition.planId !== planId || verified.definition.orgId !== orgId)) {
    throw new DrPlanDefinitionError('dr_plan_changed');
  }
  const live = await readDrPlanDefinition(planId, tx, { orgId, lock: true });
  if (!live) throw new DrPlanDefinitionError('plan_not_found');
  const [active] = await tx
    .select({ id: drExecutions.id })
    .from(drExecutions)
    .where(and(
      eq(drExecutions.planId, planId),
      inArray(drExecutions.status, [...DR_EXECUTION_ACTIVE_STATUSES]),
    ))
    .limit(1);
  if (active) throw new DrPlanDefinitionError('dr_plan_execution_in_progress');
  if (verified && drPlanDefinitionDigest(live) !== verified.digest) {
    throw new DrPlanDefinitionError('dr_plan_changed');
  }
  if (expectedUpdatedAt !== undefined && new Date(expectedUpdatedAt).getTime() !== new Date(live.updatedAt).getTime()) {
    throw new DrPlanDefinitionError('dr_plan_changed');
  }
  if (live.status === 'archived') throw new DrPlanDefinitionError('plan_archived');
  if (live.groups.some((group) => group.planId !== planId || group.orgId !== orgId)) {
    throw new Error('DR plan group does not belong to the plan being executed');
  }
  return structuredClone(verified ? verified.definition.groups : live.groups)
    .map((group) => (Array.isArray(group.devices) ? { ...group, devices: drRecoveredDevices(group.devices) } : group));
}

/**
 * A rehearsal starts only when every group has a step with a rehearsal form
 * (DR_REHEARSAL_STEP_TYPES); the other step types belong to a failover or a
 * failback. The refusal names the groups to a caller who can read them.
 */
async function assertPlanCanBeRehearsed(
  groups: readonly DrPlanGroupRecord[],
  auth: AuthContext,
  orgId: string,
): Promise<void> {
  const blocking = drGroupsWithoutRehearsal(groups);
  if (blocking.length === 0) return;
  const names = await drGroupsReadable([...groups], auth, orgId) ? blocking.map((group) => group.name) : [];
  throw new DrPlanDefinitionError(REHEARSAL_NOT_SUPPORTED, {
    message: [
      'This plan cannot be rehearsed: a rehearsal runs only bare-metal rebuild steps, onto a rebuild host.',
      ...(names.length > 0 ? [`Groups that cannot be rehearsed: ${names.join(', ')}.`] : []),
      'Test those restores separately, or move those groups to a plan of their own.',
    ].join(' '),
    groups: names,
  });
}

export async function createDrExecutionAndEnqueue(input: {
  planId: string;
  orgId: string;
  executionType: 'rehearsal' | 'failover' | 'failback';
  initiatedBy?: string | null;
  auth: AuthContext;
  /** The definition an approved release verified; execution refuses unless the plan still matches it. */
  verifiedDefinition?: VerifiedDrPlan;
  /** The plan's `updatedAt` as the caller read it; execution refuses a plan changed since. */
  expectedUpdatedAt?: string;
  /** Caller-specific checks run against the captured groups before any execution row exists. */
  validateDefinition?: (groups: readonly DrPlanGroupRecord[]) => void | Promise<void>;
}): Promise<DrExecutionRecord | null> {
  const subject = await captureRecoveryAuthorizationSubject(
    input.auth,
    input.orgId,
    DR_RECOVERY_AUTHORIZATION_INTENT,
  );
  const now = new Date();
  const execution = await runOutsideDbContext(() => withSystemDbAccessContext(async () => {
    const tx = db;
    const groups = await captureExecutionDefinition(
      input.planId, input.orgId, input.verifiedDefinition, input.expectedUpdatedAt, tx,
    );
    if (input.executionType === 'rehearsal') await assertPlanCanBeRehearsed(groups, input.auth, input.orgId);
    // A plan with a step type of a hidden feature is refused before any group runs, so a failover
    // never completes its earlier groups and then halts on that one. Dispatch checks again for
    // executions already running when the feature is hidden.
    if (groups.some((group) => drStepFeatureHidden(group))) throw new DrPlanDefinitionError(DR_STEP_TYPE_UNAVAILABLE);
    await input.validateDefinition?.(groups);
    await authorizeDrGroups(subject, groups, input.orgId, input.executionType, tx);
    const definition: DrExecutionDefinition = {
      version: 1,
      planId: input.planId,
      orgId: input.orgId,
      groups: structuredClone(groups),
    };
    const [created] = await tx
      .insert(drExecutions)
      .values({
        planId: input.planId,
        orgId: input.orgId,
        executionType: input.executionType,
        status: 'pending',
        startedAt: now,
        initiatedBy: input.initiatedBy ?? null,
        results: { ...buildInitialResults(groups, now), definition },
        createdAt: now,
        ...subject,
      })
      .returning();
    return created ?? null;
  }));

  if (!execution) return null;
  const { enqueueDrExecutionReconcile } = await import('../jobs/drExecutionWorker');
  await runOutsideDbContext(() => enqueueDrExecutionReconcile(execution.id));
  return execution;
}

/**
 * W05b BARE_METAL_REBUILD dispatch. Never a device command for
 * failover/failback: one `bare_metal_recoveries` row per group device
 * (identity `original`), and the operator boots media and types the code.
 * A rehearsal creates the rows with identity `new` on the rebuild host, mints
 * a token per recovery and queues one `bare_metal_rebuild` per device to the
 * HOST, producing `<outputDir><sep><deviceId>-<recoveryId>.vhdx` (W06d: the
 * default dir and the separator follow the host's OS). The host must run the
 * snapshot's platform; a rehearsal never creates a VM (no `hyperv` block).
 *
 * Dedupe key is `(groupId, deviceId)` in `queuedRecoveries`, so reconcile can
 * never mint a second recovery. Per-device service refusals
 * (`recovery_in_progress`, no restorable snapshot, a platform-less layout or a
 * host/platform mismatch on a rehearsal) become `failedDispatches` entries;
 * anything else propagates.
 */
async function dispatchBareMetalRebuildGroup(
  execution: DrExecutionRecord,
  group: DrPlanGroupRecord,
  deviceIds: string[],
  nextResults: DrExecutionResults,
): Promise<{ results: DrExecutionResults; pending: PendingDrDispatch[] }> {
  const commandType = DR_STEP_BARE_METAL_REBUILD;
  const pending: PendingDrDispatch[] = [];
  const failGroup = (error: string): { results: DrExecutionResults; pending: PendingDrDispatch[] } => {
    nextResults.failedDispatches.push({ groupId: group.id, groupName: group.name, commandType, error });
    nextResults.dispatchStatus = 'failed';
    nextResults.haltReason = `Group ${group.name} did not dispatch cleanly`;
    return { results: nextResults, pending };
  };

  const parsedConfig = drBareMetalRebuildConfigSchema.safeParse(asRecord(group.restoreConfig));
  if (!parsedConfig.success) return failGroup('invalid_step_config');
  const config: DrBareMetalRebuildConfig = parsedConfig.data;

  const rehearsal = execution.executionType === 'rehearsal';
  // Rehearsal invariant (§9): an engine-produced image never resumes the
  // production identity. Not taken from the config — the schema has no field.
  const identity: 'original' | 'new' = rehearsal ? 'new' : 'original';
  const host = rehearsal ? config.rebuildHostDeviceId ?? null : null;
  if (rehearsal && !host) return failGroup('rebuild_host_required');

  // DR dispatch has no request to derive the origin from; the helper on the
  // host needs a reachable server URL in the payload, so refuse before
  // creating rows rather than queue a command that can only fail.
  let serverUrl: string | null = null;
  if (rehearsal) {
    if (!process.env.BREEZE_SERVER && !process.env.PUBLIC_API_URL) return failGroup('server_url_unset');
    serverUrl = resolveServerUrl();
  }

  // W06d: the rebuild host must run the snapshot's platform (Linux snapshot →
  // Linux host, Windows → Windows). Look its OS up once, scoped to the
  // execution's org: dispatch runs in system context, so RLS does not scope
  // this read — the org predicate is what keeps a plan from naming another
  // tenant's device.
  let hostOsType: string | null = null;
  if (rehearsal && host) {
    const [hostRow] = await db
      .select({ osType: devices.osType })
      .from(devices)
      .where(and(eq(devices.id, host), eq(devices.orgId, execution.orgId)))
      .limit(1);
    if (!hostRow) return failGroup('rebuild_host_not_found');
    hostOsType = hostRow.osType;
  }

  // The stored default (unset by the operator) is the Linux dir; map it to
  // the host's own default (W06d). An operator-set dir must already be in the
  // host's path style — checked once per group, before any row is created.
  const outputDir = config.outputDir === DR_BARE_METAL_REBUILD_DEFAULT_OUTPUT_DIR
    ? defaultRebuildOutputDir(hostOsType ?? 'linux')
    : config.outputDir;
  if (rehearsal && host && !rebuildPathMatchesHostOs(outputDir, hostOsType)) {
    return failGroup('output_path_host_mismatch');
  }

  const alreadyQueued = new Set(
    nextResults.queuedRecoveries
      .filter((entry) => entry.groupId === group.id)
      .map((entry) => entry.deviceId),
  );
  const userId = execution.initiatedBy ?? null;
  const createdRecoveryIds: string[] = [];

  for (const deviceId of deviceIds) {
    if (alreadyQueued.has(deviceId)) continue;

    const failDevice = (error: string) => {
      nextResults.failedDispatches.push({ groupId: group.id, groupName: group.name, deviceId, commandType, error });
    };

    // Re-resolved at dispatch (not taken from the authorization pass) so a
    // snapshot published between trigger and dispatch is the one restored.
    const snapshot = await resolveLatestRestorableSnapshotWithDb(execution.orgId, deviceId);
    if (!snapshot) {
      failDevice('no_restorable_snapshot');
      continue;
    }
    const snapshotId = snapshot.id;
    // Only a rehearsal runs the engine on a rebuild host; failover/failback
    // boot media on the device itself, so neither check applies to them.
    if (rehearsal) {
      if (!snapshot.platform) {
        failDevice('snapshot_not_bare_metal_restorable');
        continue;
      }
      if (hostOsType !== snapshot.platform) {
        failDevice('rebuild_host_unsupported');
        continue;
      }
    }

    let recoveryId: string;
    let createdAt: Date;
    try {
      const created = await createBareMetalRecovery({
        orgId: execution.orgId,
        snapshotId,
        identity,
        createdBy: userId,
        source: 'dr',
        executingDeviceId: host,
        drExecutionId: execution.id,
        drGroupId: group.id,
        integrity: async (snap) => {
          const refusal = await restoreIntegrityRefusalForActor({
            snapshotDbId: snap.id,
            targetDeviceId: snap.deviceId,
            commandType: rehearsal ? CommandTypes.BARE_METAL_REBUILD : CommandTypes.BMR_RECOVER,
            actor: 'system',
          });
          return refusal
            ? { ok: false, status: 409, body: { error: refusal.code, message: refusal.message } }
            : { ok: true };
        },
      });
      recoveryId = created.row.id;
      createdAt = created.row.createdAt;
    } catch (error) {
      if (error instanceof RecoveryIntegrityRefusedError) {
        failDevice(typeof error.body.message === 'string' ? error.body.message : error.message);
        continue;
      }
      if (error instanceof BareMetalRecoveryError) {
        failDevice(error.code);
        continue;
      }
      throw error;
    }

    if (rehearsal && host && serverUrl) {
      // Joined with the dir's separator (W06d); outputDir resolved above.
      const target = { kind: 'vhdx' as const, path: joinRebuildOutputPath(outputDir, `${deviceId}-${recoveryId}.vhdx`) };
      let token: string;
      try {
        token = (await mintRecoveryTokenForRecovery({ recoveryId, orgId: execution.orgId, createdBy: userId })).token;
      } catch (error) {
        if (!(error instanceof BareMetalRecoveryError)) throw error;
        await cancelBareMetalRecovery({ recoveryId, orgId: execution.orgId, userId, reason: error.code }).catch(() => {});
        failDevice(error.code);
        continue;
      }
      // #242 hardening: the recovery row and its one-time token are plain DB
      // writes with no socket I/O, so they stay inside the tick's transaction
      // (this IS "recording the intended dispatch"). The actual
      // `bare_metal_rebuild` socket send is deferred to after the tick
      // commits — see dispatchDrPendingWork. Until that post-commit call
      // records an outcome, this device has NO queuedRecoveries entry (same
      // as a device that failed above), so a crash before the post-commit
      // dispatch runs is a safe re-plan on the next tick, not a duplicate
      // agent dispatch: createBareMetalRecovery's one-non-terminal-recovery
      // constraint rejects the retry as `recovery_in_progress` until this
      // recovery resolves.
      pending.push({
        kind: 'bare_metal_rebuild',
        groupId: group.id,
        groupName: group.name,
        deviceId,
        recoveryId,
        hostDeviceId: host,
        orgId: execution.orgId,
        userId,
        payload: { recoveryId, token, server: serverUrl, target, identity },
        createdAt: createdAt.toISOString(),
      });
      createdRecoveryIds.push(recoveryId);
      alreadyQueued.add(deviceId);
      continue;
    }

    // Failover/failback resume the original identity in place — there is no
    // device command to dispatch, ever, so the recovery row is complete now.
    nextResults.queuedRecoveries.push({
      groupId: group.id,
      groupName: group.name,
      deviceId,
      recoveryId,
      executingDeviceId: host,
      commandId: null,
      createdAt: createdAt.toISOString(),
    });
    createdRecoveryIds.push(recoveryId);
    alreadyQueued.add(deviceId);
  }

  // Covers only pre-dispatch failures (config/snapshot/recovery/token) known
  // synchronously in this tick. A rehearsal device's actual dispatch outcome
  // is audited separately by queueBareMetalRebuildWithSystemPrecheck's own
  // 'bmr.rebuild.command' entry once dispatchDrPendingWork runs it, post-commit.
  const groupFailures = nextResults.failedDispatches.filter((entry) => entry.groupId === group.id);
  void createAuditLogAsync({
    orgId: execution.orgId,
    actorType: userId ? 'user' : 'system',
    actorId: userId ?? '00000000-0000-0000-0000-000000000000',
    action: 'dr.step.bare_metal_rebuild.dispatch',
    resourceType: 'dr_execution',
    resourceId: execution.id,
    result: groupFailures.length > 0 ? 'failure' : 'success',
    details: {
      planId: execution.planId,
      groupId: group.id,
      groupName: group.name,
      executionType: execution.executionType,
      identity,
      rebuildHostDeviceId: host,
      recoveryIds: createdRecoveryIds,
      failedDeviceIds: groupFailures.map((entry) => entry.deviceId).filter((id): id is string => !!id),
    },
  }).catch(() => {
    // Already retried + Sentry-captured inside createAuditLogAsync.
  });

  if (groupFailures.length > 0) {
    nextResults.dispatchStatus = nextResults.queuedRecoveries.some((entry) => entry.groupId === group.id) || pending.length > 0
      ? 'partial'
      : 'failed';
    nextResults.haltReason = `Group ${group.name} did not dispatch cleanly`;
  }

  return { results: nextResults, pending };
}

/** True when the group's step type belongs to a hidden feature this server does not preview. */
function drStepFeatureHidden(group: DrPlanGroupRecord): boolean {
  return isDrStepTypeHidden(group.restoreConfig);
}

/** @internal Exported for tests; reconcile is the only production caller. */
export async function dispatchGroup(
  execution: DrExecutionRecord,
  group: DrPlanGroupRecord,
  currentResults: DrExecutionResults,
): Promise<{ results: DrExecutionResults; pending: PendingDrDispatch[] }> {
  const restoreConfig = asRecord(group.restoreConfig);
  // Plans saved by an earlier editor hold upper-case step types (#11856), so
  // normalise on read; an unrecognised value keeps its raw spelling so the
  // refusal below still names it.
  const rawCommandType = typeof restoreConfig.commandType === 'string' ? restoreConfig.commandType : null;
  const commandType = rawCommandType === null ? null : (normalizeDrStepType(rawCommandType) ?? rawCommandType);
  // Credential-shaped keys never travel from the plan into a command, even for
  // a plan stored before plan writes started refusing them.
  const payload = withoutCredentialShapedKeys(
    restoreConfig.payload && typeof restoreConfig.payload === 'object' && !Array.isArray(restoreConfig.payload)
      ? restoreConfig.payload as Record<string, unknown>
      : {},
  );
  const deviceIds = Array.isArray(group.devices)
    ? group.devices.filter((value): value is string => typeof value === 'string')
    : [];

  const nextResults: DrExecutionResults = {
    ...currentResults,
    queuedCommands: [...currentResults.queuedCommands],
    queuedRecoveries: [...(currentResults.queuedRecoveries ?? [])],
    failedDispatches: [...currentResults.failedDispatches],
    activeGroupId: group.id,
    dispatchStatus: 'running',
    haltReason: currentResults.haltReason ?? null,
  };

  if (!commandType) {
    nextResults.failedDispatches.push({
      groupId: group.id,
      groupName: group.name,
      error: 'restoreConfig.commandType is required to dispatch this DR group',
    });
    nextResults.dispatchStatus = 'failed';
    nextResults.haltReason = `Group ${group.name} is missing a command type`;
    return { results: nextResults, pending: [] };
  }

  if (!DR_ALLOWED_COMMAND_TYPES.has(commandType)) {
    nextResults.failedDispatches.push({
      groupId: group.id,
      groupName: group.name,
      commandType,
      error: `Unsupported DR command type: ${commandType}`,
    });
    nextResults.dispatchStatus = 'failed';
    nextResults.haltReason = `Group ${group.name} uses an unsupported command type`;
    return { results: nextResults, pending: [] };
  }

  // Checked at start, at dispatch and at delivery. Only a failover or a failback
  // may send work to the devices.
  if (
    execution.executionType !== 'failover'
    && execution.executionType !== 'failback'
    && !hasDrRehearsalForm(commandType)
  ) {
    nextResults.failedDispatches.push({
      groupId: group.id,
      groupName: group.name,
      commandType,
      error: NO_REHEARSAL_FORM_MESSAGE,
    });
    nextResults.dispatchStatus = 'failed';
    nextResults.haltReason = `Group ${group.name} cannot run in a rehearsal`;
    return { results: nextResults, pending: [] };
  }

  // Two step types belong to hidden features (feature maturity registry). A saved group keeps its
  // step type; dispatch records it as not available instead of queuing a command.
  const stepFeature = DR_STEP_FEATURE[commandType];
  if (stepFeature && !isFeatureVisible(stepFeature)) {
    nextResults.failedDispatches.push({
      groupId: group.id,
      groupName: group.name,
      commandType,
      error: 'Step type not available on this server',
    });
    nextResults.dispatchStatus = 'failed';
    nextResults.haltReason = `Group ${group.name} uses a step type that is not available on this server`;
    return { results: nextResults, pending: [] };
  }

  if (deviceIds.length === 0) {
    nextResults.failedDispatches.push({
      groupId: group.id,
      groupName: group.name,
      commandType,
      error: 'No devices are assigned to this DR group',
    });
    nextResults.dispatchStatus = 'failed';
    nextResults.haltReason = `Group ${group.name} has no assigned devices`;
    return { results: nextResults, pending: [] };
  }

  if (commandType === DR_STEP_BARE_METAL_REBUILD) {
    return dispatchBareMetalRebuildGroup(execution, group, deviceIds, nextResults);
  }

  // Skip devices that already have a command queued for this group
  const alreadyQueued = new Set(
    currentResults.queuedCommands
      .filter((entry) => entry.groupId === group.id)
      .map((entry) => entry.deviceId),
  );

  // `dispatchGroup` runs inside the reconcile tick's ambient system
  // transaction (drExecutionWorker.ts). It must ONLY record which devices
  // need a command — never call the agent-socket dispatch itself. Dispatching
  // here, even through a "with system precheck" helper wrapped in
  // `runOutsideDbContext`, held a SECOND pooled connection open concurrently
  // with the tick's own connection — the exact double-hold shape behind two
  // production pool-wedge incidents (#2417, #6671). The real dispatch happens
  // in dispatchDrPendingWork, called by the worker strictly after the tick's
  // transaction has committed and released its connection.
  const pending: PendingDrDispatch[] = [];

  // Steps whose agent handler reads a storage destination from the payload get
  // a REFERENCE derived from the step's snapshot, set after the plan payload so
  // the plan can never supply its own.
  let storageReference: ReturnType<typeof backupReadCredentialPayload> | null = null;
  let stepSnapshotDbId: string | null = null;
  if (DR_STORAGE_DESTINATION_COMMAND_TYPES.has(commandType)) {
    const resolved = await resolveDrStepStorageReference(execution.orgId, payload);
    if (resolved && 'reference' in resolved) {
      storageReference = resolved.reference;
      stepSnapshotDbId = resolved.snapshotDbId;
    }
    if (!storageReference) {
      for (const deviceId of deviceIds) {
        if (alreadyQueued.has(deviceId)) continue;
        nextResults.failedDispatches.push({
          groupId: group.id,
          groupName: group.name,
          deviceId,
          commandType,
          error: resolved && 'refusal' in resolved ? resolved.refusal
            : 'The step snapshot has no tracked backup destination; set payload.snapshotId to a snapshot of this organization',
        });
      }
    }
  }

  for (const deviceId of deviceIds) {
    if (alreadyQueued.has(deviceId)) {
      continue;
    }
    if (DR_STORAGE_DESTINATION_COMMAND_TYPES.has(commandType) && !storageReference) {
      continue;
    }
    // Steps whose snapshot is resolved here are decided now; the others (VM
    // steps name a provider snapshot id the helper resolves) are decided at
    // delivery, which refuses them the same way.
    if (stepSnapshotDbId) {
      const refusal = await drIntegrityRefusal(stepSnapshotDbId, deviceId, commandType);
      if (refusal) {
        nextResults.failedDispatches.push({ groupId: group.id, groupName: group.name, deviceId, commandType, error: refusal });
        continue;
      }
    }

    pending.push({
      kind: 'command',
      groupId: group.id,
      groupName: group.name,
      deviceId,
      commandType,
      // The ids of the run come after the plan's payload.
      payload: {
        ...payload,
        ...(storageReference ?? {}),
        drExecutionId: execution.id,
        drPlanId: execution.planId,
        drGroupId: group.id,
        executionType: execution.executionType,
        groupName: group.name,
      },
      ...(execution.initiatedBy ? { userId: execution.initiatedBy } : {}),
      expectedOrgId: execution.orgId,
    });
  }

  // The only failures recorded inside the tick are the storage-reference
  // refusals above (agent dispatch failures are recorded post-commit), so a
  // group that has any halts the same tick, as it did before dispatch moved
  // out of the transaction.
  if (nextResults.failedDispatches.some((entry) => entry.groupId === group.id)) {
    nextResults.dispatchStatus = pending.length > 0 ? 'partial' : 'failed';
    nextResults.haltReason = `Group ${group.name} did not dispatch cleanly`;
  }

  return { results: nextResults, pending };
}

// ── Post-commit dispatch (#242 hardening) ───────────────────────────────────
//
// Called by drExecutionWorker.ts strictly AFTER the reconcile tick's ambient
// `withSystemDbAccessContext` has returned (transaction committed, pooled
// connection released). Every function below therefore assumes NO ambient DB
// context is held — `queueCommandForExecutionWithSystemPrecheck` and
// `queueBareMetalRebuildWithSystemPrecheck` both throw otherwise, which is the
// guard that keeps a future caller from reintroducing the double pool-hold.

/** Read-merge-write one dispatch outcome into `drExecutions.results`, in its own short transaction. */
async function withDrResultsUpdate(
  executionId: string,
  mutate: (current: {
    queuedCommands: QueuedDrCommand[];
    queuedRecoveries: QueuedDrRecovery[];
    failedDispatches: FailedDispatch[];
  }) => void,
): Promise<void> {
  await withSystemDbAccessContext(async () => {
    const [row] = await db.select().from(drExecutions).where(eq(drExecutions.id, executionId)).limit(1);
    if (!row) return; // Execution vanished (erasure/cleanup) — nothing left to patch.
    const record = asRecord(row.results);
    const current = {
      queuedCommands: normalizeQueuedCommands(record.queuedCommands),
      queuedRecoveries: normalizeQueuedRecoveries(record.queuedRecoveries),
      failedDispatches: normalizeFailedDispatches(record.failedDispatches),
    };
    mutate(current);
    await db
      .update(drExecutions)
      .set({ results: { ...record, ...current } })
      .where(eq(drExecutions.id, executionId));
  });
}

async function recordCommandDispatchOutcome(
  executionId: string,
  item: PendingCommandDispatch,
  outcome: { command: { id: string; status: string } | null; error?: string },
): Promise<void> {
  await withDrResultsUpdate(executionId, (current) => {
    if (outcome.command) {
      current.queuedCommands.push({
        groupId: item.groupId,
        groupName: item.groupName,
        deviceId: item.deviceId,
        commandId: outcome.command.id,
        commandType: item.commandType,
        status: outcome.command.status,
      });
    } else {
      current.failedDispatches.push({
        groupId: item.groupId,
        groupName: item.groupName,
        deviceId: item.deviceId,
        commandType: item.commandType,
        error: outcome.error ?? 'Failed to queue DR command',
      });
    }
  });
}

async function recordBareMetalRebuildDispatchOutcome(
  executionId: string,
  item: PendingBareMetalRebuildDispatch,
  outcome: { command: { id: string; status: string } | null; error?: string },
): Promise<void> {
  if (outcome.command) {
    await withDrResultsUpdate(executionId, (current) => {
      current.queuedRecoveries.push({
        groupId: item.groupId,
        groupName: item.groupName,
        deviceId: item.deviceId,
        recoveryId: item.recoveryId,
        executingDeviceId: item.hostDeviceId,
        commandId: outcome.command!.id,
        createdAt: item.createdAt,
      });
    });
    return;
  }

  // Free the "one non-terminal recovery per device" slot so a retry can
  // proceed, mirroring the pre-#242 in-transaction failure path exactly —
  // just moved to after the tick has committed.
  await withSystemDbAccessContext(() =>
    cancelBareMetalRecovery({
      recoveryId: item.recoveryId,
      orgId: item.orgId,
      userId: item.userId,
      reason: outcome.error ?? 'dispatch_failed',
    }).catch(() => {})
  );
  await withDrResultsUpdate(executionId, (current) => {
    current.failedDispatches.push({
      groupId: item.groupId,
      groupName: item.groupName,
      deviceId: item.deviceId,
      commandType: DR_STEP_BARE_METAL_REBUILD,
      error: outcome.error ?? 'Failed to queue bare-metal rebuild',
    });
  });
}

/**
 * Dispatch every pending device command/rebuild recorded by this tick's
 * `dispatchGroup`/`dispatchBareMetalRebuildGroup` call, then persist each
 * outcome. Processed sequentially — these share one execution row's `results`
 * JSONB, and a sequential read-merge-write avoids a lost update between two
 * of this tick's own devices (a concern this function owns alone: BullMQ's
 * stable job id already keeps two ticks of the SAME execution from running
 * this concurrently).
 */
export async function dispatchDrPendingWork(executionId: string, pending: PendingDrDispatch[]): Promise<void> {
  for (const item of pending) {
    if (item.kind === 'command') {
      const { command, error } = await queueCommandForExecutionWithSystemPrecheck(
        item.deviceId,
        item.commandType,
        item.payload,
        { ...(item.userId ? { userId: item.userId } : {}), expectedOrgId: item.expectedOrgId },
      );
      await recordCommandDispatchOutcome(executionId, item, { command: command ? { id: command.id, status: command.status } : null, error });
    } else {
      const { command, error } = await queueBareMetalRebuildWithSystemPrecheck({
        orgId: item.orgId,
        hostDeviceId: item.hostDeviceId,
        ...(item.userId ? { userId: item.userId } : {}),
        payload: item.payload,
      });
      await recordBareMetalRebuildDispatchOutcome(executionId, item, { command, error: error ?? undefined });
    }
  }
}

function pickNextGroup(groups: DrPlanGroupRecord[], groupResults: GroupResult[]): DrPlanGroupRecord | null {
  const resultsByGroupId = new Map(groupResults.map((group) => [group.groupId, group]));

  for (const group of groups) {
    const result = resultsByGroupId.get(group.id);
    if (!result || result.status !== 'pending') continue;

    const dependency = group.dependsOnGroupId ? resultsByGroupId.get(group.dependsOnGroupId) : null;
    if (dependency && dependency.status !== 'completed') continue;

    const earlierGroups = groups.filter((candidate) => candidate.sequence < group.sequence);
    if (earlierGroups.some((candidate) => resultsByGroupId.get(candidate.id)?.status !== 'completed')) {
      continue;
    }

    return group;
  }

  return null;
}

function isKnownAuthorizationDenial(error: unknown): error is Error & { retriable: false; code?: string } {
  return error instanceof Error
    && 'retriable' in error
    && (error as { retriable?: unknown }).retriable === false;
}

export async function persistDrAuthorizationDenial(
  execution: DrExecutionRecord,
  code: string,
  checkedAt: Date,
): Promise<DrExecutionRecord | null> {
  const currentResults = asRecord(execution.results);
  const legacyUnknown = execution.authorizationPrincipalKind === 'unknown'
    || execution.authorizationState === 'quarantined_authorization_unknown';
  // Compare-and-swap: only a still-non-terminal row may be moved. Mirrors the
  // write-back guard in reconcileDrExecution (#6322/#6451) — without it, an
  // operator abort landing between the denial check and this write gets
  // silently overwritten back to 'failed' (#6457). The guard applies to the
  // legacyUnknown branch too: even though its SET clause never touches
  // `status`, a row that races to terminal should not be silently repainted
  // with quarantine metadata either.
  const [updated] = await db
    .update(drExecutions)
    .set({
      ...(legacyUnknown ? {} : {
        status: 'failed',
        completedAt: checkedAt,
        results: {
          ...currentResults,
          dispatchStatus: 'failed',
          haltReason: `DR authorization denied: ${code}`,
        },
      }),
      authorizationState: legacyUnknown ? 'quarantined_authorization_unknown' : 'denied',
      authorizationDenialCode: legacyUnknown ? 'authorization_subject_unknown' : code,
      authorizationCheckedAt: checkedAt,
    })
    .where(and(
      eq(drExecutions.id, execution.id),
      notInArray(drExecutions.status, [...DR_EXECUTION_TERMINAL]),
    ))
    .returning();

  if (updated) return updated;

  // Another writer terminalised the row between our read and this write. Its
  // state wins — report what is actually in the database rather than the
  // stale row this call started from, and never resurrect it to 'failed'.
  const [current] = await db
    .select()
    .from(drExecutions)
    .where(eq(drExecutions.id, execution.id))
    .limit(1);
  if (current) {
    console.warn(
      `[drExecutionService] persistDrAuthorizationDenial ${execution.id} lost the write-back race; `
      + `another writer left it ${current.status}`,
    );
    return current;
  }
  // Not an expected outcome — dr_executions rows are not deleted under a live
  // reconcile. Loud, because it means the row vanished mid-tick. Return null
  // (matching reconcileDrExecution's identical fallback) rather than the
  // stale `execution` argument: a caller that reported the stale row's
  // status as current would mask the anomaly instead of surfacing it.
  console.error(`[drExecutionService] persistDrAuthorizationDenial ${execution.id}: execution row disappeared mid-tick`);
  return null;
}

async function authorizeDrGroup(execution: DrExecutionRecord, group: DrPlanGroupRecord): Promise<Date> {
  await authorizeDrGroups(execution as RecoveryAuthorizationSubjectRow, [group], execution.orgId, execution.executionType, db);
  return new Date();
}

function savedExecutionDefinition(
  execution: Pick<DrExecutionRecord, 'planId' | 'orgId'>,
  value: unknown,
): DrPlanGroupRecord[] | null {
  const definition = asRecord(value);
  if (
    definition.version !== 1
    || definition.planId !== execution.planId
    || definition.orgId !== execution.orgId
    || !Array.isArray(definition.groups)
  ) {
    return null;
  }
  const wellFormed = definition.groups.every((value) => {
    const group = asRecord(value);
    return group.planId === execution.planId
      && group.orgId === execution.orgId
      && typeof group.id === 'string'
      && typeof group.name === 'string'
      && typeof group.sequence === 'number'
      && Array.isArray(group.devices)
      && group.devices.every((id: unknown) => typeof id === 'string')
      && !!group.restoreConfig
      && typeof group.restoreConfig === 'object'
      && !Array.isArray(group.restoreConfig);
  });
  return wellFormed ? structuredClone(definition.groups) as DrPlanGroupRecord[] : null;
}

/**
 * Terminal execution statuses: once a row reaches one of these no reconcile
 * tick may move it again.
 */
const DR_EXECUTION_TERMINAL = ['completed', 'failed', 'aborted'] as const;

/**
 * Reconcile one DR execution.
 *
 * **Serialisation contract (#6322).** BullMQ's stable `jobId`
 * (`dr-execution-<id>`) keeps a second *queued* tick for the same execution
 * from being added, which covers the common case — but it is not mutual
 * exclusion: the id is reusable once the job completes, and the worker runs
 * with `concurrency: 4` (see jobs/drExecutionWorker.ts). The real guard is the
 * compare-and-swap write-back at the end of this function.
 *
 * This function used to open with a bare
 * `SELECT id FROM dr_executions ... FOR UPDATE` outside `db.transaction(...)`,
 * which auto-committed and released the lock on the spot — it read as mutual
 * exclusion while providing none. It is not re-added inside a transaction
 * because the body performs external side effects (authorization checks,
 * command dispatch, recovery creation) that must not run with a row lock held
 * open. The compare-and-swap refuses to resurrect an execution another writer
 * has already made terminal, so a second tick that slips through is a no-op
 * rather than a state regression.
 */
export async function reconcileDrExecution(executionId: string): Promise<DrReconcileOutcome> {
  const [execution] = await db
    .select()
    .from(drExecutions)
    .where(eq(drExecutions.id, executionId))
    .limit(1);

  if (!execution || (DR_EXECUTION_TERMINAL as readonly string[]).includes(execution.status)) {
    return { execution: execution ?? null, nextDelayMs: null, pending: [] };
  }

  if (
    execution.authorizationPrincipalKind === 'unknown'
    || execution.authorizationState === 'quarantined_authorization_unknown'
  ) {
    return {
      execution: await persistDrAuthorizationDenial(
        execution,
        'authorization_subject_unknown',
        new Date(),
      ),
      nextDelayMs: null,
      pending: [],
    };
  }

  const currentResultsRecord = asRecord(execution.results);
  // Run only the definition captured at creation. An execution persisted
  // without one cannot be reconstructed (plannedGroups holds device counts,
  // not devices), so it stops instead of adopting the live plan.
  const groups = savedExecutionDefinition(execution, currentResultsRecord.definition);
  if (!groups) {
    return {
      execution: await persistDrAuthorizationDenial(execution, 'execution_definition_unavailable', new Date()),
      nextDelayMs: null,
      pending: [],
    };
  }
  let results: DrExecutionResults = {
    ...buildInitialResults(groups, execution.startedAt ?? execution.createdAt),
    ...currentResultsRecord,
    plannedGroups: normalizePlannedGroups(groups),
    queuedCommands: normalizeQueuedCommands(currentResultsRecord.queuedCommands),
    queuedRecoveries: normalizeQueuedRecoveries(currentResultsRecord.queuedRecoveries),
    failedDispatches: normalizeFailedDispatches(currentResultsRecord.failedDispatches),
  };

  const commandIds = results.queuedCommands.map((entry) => entry.commandId);
  const commands = commandIds.length > 0
    ? await db
        .select()
        .from(deviceCommands)
        .where(inArray(deviceCommands.id, commandIds))
    : [];
  const commandMap = new Map(commands.map((command) => [command.id, command]));

  // W05b: recovery rows are the source of truth for BARE_METAL_REBUILD devices.
  const recoveries = results.queuedRecoveries.length > 0
    ? await db
        .select()
        .from(bareMetalRecoveries)
        .where(eq(bareMetalRecoveries.drExecutionId, execution.id))
    : [];
  const recoveryMap = new Map(recoveries.map((row) => [row.id, row]));

  const now = new Date();
  results.groupResults = computeGroupResults(
    groups, results.queuedCommands, results.queuedRecoveries, results.failedDispatches, commandMap, recoveryMap, now,
  );

  // A device that ran out of its wait budget is failed in the results; make
  // the row terminal too so the per-device in-flight slot is released and the
  // helper/media cannot advance a recovery the plan has already given up on.
  for (const group of results.groupResults) {
    for (const device of group.devices) {
      if (device.reason !== 'timeout' || !device.recoveryId) continue;
      const row = recoveryMap.get(device.recoveryId);
      if (row && BARE_METAL_RECOVERY_TERMINAL.has(row.status)) continue;
      await cancelBareMetalRecovery({ recoveryId: device.recoveryId, orgId: execution.orgId, userId: null, reason: 'timeout' })
        .catch(() => {
          // Lost the race with a terminal progress post — the next tick reads the terminal row.
        });
    }
  }

  const hasRunningGroup = results.groupResults.some((group) => group.status === 'running');
  const failedGroup = results.groupResults.find((group) => group.status === 'failed');
  const allCompleted = results.groupResults.length > 0 && results.groupResults.every((group) => group.status === 'completed');

  const activeResult = results.groupResults.find((group) => group.status === 'running');
  const activeGroup = activeResult ? groups.find((group) => group.id === activeResult.groupId) : null;
  let authorizationCheckedAt: Date | null = null;
  try {
    if (activeGroup) authorizationCheckedAt = await authorizeDrGroup(execution, activeGroup);
  } catch (error) {
    if (!isKnownAuthorizationDenial(error)) throw error;
    return {
      execution: await persistDrAuthorizationDenial(
        execution,
        error.code ?? error.message,
        new Date(),
      ),
      nextDelayMs: null,
      pending: [],
    };
  }

  let nextStatus: DrExecutionRecord['status'] = hasRunningGroup ? 'running' : 'pending';
  let completedAt: Date | null = null;
  // Only populated when this tick actually dispatches a new group. Returned
  // to the caller ONLY once the CAS below durably commits this tick's plan —
  // see the `updated` check.
  let tickPending: PendingDrDispatch[] = [];

  if (groups.length === 0) {
    nextStatus = 'failed';
    completedAt = new Date();
    results.dispatchStatus = 'failed';
    results.haltReason = 'DR plan has no recovery groups';
    results.activeGroupId = null;
  } else if (failedGroup && !hasRunningGroup) {
    nextStatus = 'failed';
    completedAt = new Date();
    results.dispatchStatus = results.failedDispatches.length > 0 ? 'partial' : 'failed';
    results.haltReason = results.haltReason ?? `Group ${failedGroup.name} failed`;
    results.activeGroupId = failedGroup.groupId;
  } else if (allCompleted) {
    nextStatus = 'completed';
    completedAt = new Date();
    results.dispatchStatus = 'completed';
    results.activeGroupId = null;
    results.haltReason = null;
  } else if (!hasRunningGroup) {
    const nextGroup = pickNextGroup(groups, results.groupResults);
    if (nextGroup) {
      try {
        authorizationCheckedAt = await authorizeDrGroup(execution, nextGroup);
      } catch (error) {
        if (!isKnownAuthorizationDenial(error)) throw error;
        return {
          execution: await persistDrAuthorizationDenial(
            execution,
            error.code ?? error.message,
            new Date(),
          ),
          nextDelayMs: null,
          pending: [],
        };
      }
      const dispatched = await dispatchGroup(execution, nextGroup, results);
      results = dispatched.results;
      tickPending = dispatched.pending;
      nextStatus = results.dispatchStatus === 'failed' ? 'failed' : 'running';
      results.groupResults = computeGroupResults(
        groups, results.queuedCommands, results.queuedRecoveries, results.failedDispatches, commandMap, recoveryMap, now,
      );
      if (results.dispatchStatus === 'failed') {
        completedAt = new Date();
      }
    } else {
      nextStatus = 'failed';
      completedAt = new Date();
      results.dispatchStatus = 'failed';
      results.haltReason = results.haltReason ?? 'No eligible DR group could be dispatched';
      results.activeGroupId = null;
    }
  } else {
    results.dispatchStatus = results.failedDispatches.length > 0 ? 'partial' : 'running';
    results.activeGroupId = results.groupResults.find((group) => group.status === 'running')?.groupId ?? null;
  }

  // Compare-and-swap: only a still-non-terminal row may be moved. See the
  // serialisation contract on this function (#6322).
  const [updated] = await db
    .update(drExecutions)
    .set({
      status: nextStatus,
      completedAt,
      results,
      ...(authorizationCheckedAt ? {
        authorizationState: 'authorized' as const,
        authorizationDenialCode: null,
        authorizationCheckedAt,
      } : {}),
    })
    .where(and(
      eq(drExecutions.id, execution.id),
      notInArray(drExecutions.status, [...DR_EXECUTION_TERMINAL]),
    ))
    .returning();

  if (!updated) {
    // Another writer terminalised (or deleted) the row between our read and
    // this write. Its state wins — report what is actually in the database
    // rather than the stale row this tick started from, and stop ticking.
    const [current] = await db
      .select()
      .from(drExecutions)
      .where(eq(drExecutions.id, executionId))
      .limit(1);
    if (current) {
      // Expected under a duplicate tick, but never silent: a rising rate here
      // means ticks are overlapping more than the queue is supposed to allow.
      console.warn(
        `[drExecutionService] reconcile ${executionId} lost the write-back race; `
        + `another writer left it ${current.status}`,
      );
    } else {
      // Not an expected outcome — dr_executions rows are not deleted under a
      // live reconcile. Loud, because it means the row vanished mid-tick.
      console.error(`[drExecutionService] reconcile ${executionId}: execution row disappeared mid-tick`);
    }
    // Stopped while this tick created recoveries: the stop did not see them.
    if (current?.status === 'aborted') await cancelWaitingDrRecoveries(current, null);
    // This tick's plan never committed — nothing may be dispatched from it.
    return { execution: current ?? null, nextDelayMs: null, pending: [] };
  }

  const finalExecution = updated;
  return {
    execution: finalExecution,
    pending: tickPending,
    nextDelayMs: ['pending', 'running'].includes(finalExecution.status)
      ? (hasRunningGroup ? 10_000 : 2_000)
      : null,
  };
}
