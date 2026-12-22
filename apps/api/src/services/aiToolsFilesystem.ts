import { randomUUID } from 'node:crypto';
/**
 * AI Filesystem Tools
 *
 * Tools for file operations and disk usage analysis.
 * - file_operations (list Tier 2, other actions Tier 3): Perform file operations
 *   on a device. Reads/writes run as root/LocalSystem on the endpoint, so read
 *   is privileged (requires devices.execute + approval), same as write/delete
 *   (privileged-read rule). list is recon-only and auto-executes with audit.
 * - analyze_disk_usage (Tier 1): Analyze filesystem usage for a device
 * - disk_cleanup (Tier 1 preview, Tier 3 execute): Preview or execute disk cleanup
 * - system_cleanup (Tier 1 list/status, Tier 3 run): OS-native maintenance
 *   cleaners (Disk Cleanup v2 §5.3). Thin handler over services/systemCleanup.ts.
 */

import { normalizeScanPath, osRootScanPath, toCleanupOs } from '@breeze/shared';
import {
  CLEANUP_EXECUTE_BUDGET_MS,
  CleanupDispatchError,
  type CleanupExecutionOutcome,
  MIN_AGENT_VERSION_CLEANUP_GUARD,
  agentSupportsCleanupGuard,
  runCleanupExecution,
  undeletableCleanupPaths,
  wasDispatched,
} from './filesystemCleanupExecution';
import { db, runOutsideDbContext, withDbAccessContext } from '../db';
import { devices, deviceCommands, deviceFilesystemCleanupRuns, users } from '../db/schema';
import { eq, and, SQL } from 'drizzle-orm';
import type { AuthContext } from '../middleware/auth';
import type { AiTool, PreFilingVerdict } from './aiTools';
import { AGENT_MAX_FILE_WRITE_BYTES } from '../routes/systemTools/schemas';
import { isAgentConfigPath } from '../routes/systemTools/sensitiveTargets';
import { aiPathRefusal } from './aiPathRestriction';
import { requestsLiveDeviceRead } from './aiLiveDeviceReads';
import {
  buildCleanupPreview,
  getLatestFilesystemSnapshot,
  getLatestFilesystemCleanupSnapshot,
  parseFilesystemAnalysisStdout,
  setFilesystemScanGeneration,
  clearFilesystemScanGeneration,
  findInFlightFilesystemScan,
  safeCleanupCategories,
  readPlanPreviewCandidates,
} from './filesystemAnalysis';
import { aiExecuteCommand, aiExecuteCommandWithSystemPrecheck, requireAiOrigin } from './aiDispatch';
import { inToolDbPhase } from './aiToolDbContext';
import {
  AGENT_UPDATE_REQUIRED_ERROR,
  MIN_AGENT_VERSION_SYSTEM_CLEANUP,
  awaitSystemCleanupResult,
  parseAgentJson,
  queueSystemCleanupList,
  cancelSystemCleanupRun,
  resolveSystemCleanupRunStatus,
  startSystemCleanupRun,
  systemCleanupCatalogSchema,
} from './systemCleanup';
import { CommandTypes } from './commandTypes';
import { createAuditLogAsync } from './auditService';
import { aiOriginAuditActor } from './aiOriginColumns';
import { captureException } from './sentry';
import { writeAuditEvent, requestLikeFromSnapshot } from './auditEvents';
import { CLEANUP_PREVIEW_TTL_HOURS } from '../routes/devices/filesystem';
import { notParkedDeviceCondition } from './unassignedPool/selectorPredicate';

type AiToolTier = 1 | 2 | 3 | 4;

/**
 * How long `system_cleanup list` waits for the catalog before answering
 * `pending`. The agent answers a list in seconds (it only sizes handlers); the
 * rest is queue latency on a device `verifyDeviceAccess` already confirmed
 * online. Capped at run_script's 60 s wait: the SDK runs every tool call
 * inside a per-tool `withDbAccessContext`, so a longer wait pins a pooled
 * connection (#1105). Past the cap the caller re-checks with the `commandId`.
 */
const SYSTEM_CLEANUP_LIST_WAIT_MS = 60_000;

/**
 * F5: every `agent_update_required` answer from this tool carries the version
 * that would fix it — ONE builder, so no branch can drop it.
 */
function systemCleanupAgentUpdateRequired(): { error: string; minAgentVersion: string } {
  return { error: AGENT_UPDATE_REQUIRED_ERROR, minAgentVersion: MIN_AGENT_VERSION_SYSTEM_CLEANUP };
}

/** Bounded hints keyed by conversation + user + device; the run row remains authoritative. */
const MAX_PINNED_CLEANUP_RUNS = 500;
const pinnedCleanupRuns = new Map<string, string>();

export function rememberCleanupRun(sessionKey: string, runId: string): void {
  if (pinnedCleanupRuns.size >= MAX_PINNED_CLEANUP_RUNS) {
    const oldest = pinnedCleanupRuns.keys().next().value;
    if (oldest !== undefined) pinnedCleanupRuns.delete(oldest);
  }
  pinnedCleanupRuns.set(sessionKey, runId);
}

export function pinnedCleanupRunFor(sessionKey: string): string | undefined {
  return pinnedCleanupRuns.get(sessionKey);
}

async function verifyDeviceAccess(
  deviceId: string,
  auth: AuthContext,
  requireOnline = false
): Promise<{ device: typeof devices.$inferSelect } | { error: string }> {
  if (auth.allowedDeviceIds && !auth.allowedDeviceIds.includes(deviceId)) {
    return { error: 'Device not found or access denied' };
  }
  const conditions: SQL[] = [eq(devices.id, deviceId), notParkedDeviceCondition()];
  const orgCond = auth.orgCondition(devices.orgId);
  if (orgCond) conditions.push(orgCond);
  const [device] = await db.select().from(devices).where(and(...conditions)).limit(1);
  if (!device) return { error: 'Device not found or access denied' };
  // Site axis: deny devices outside the caller's site allowlist (no-op when unrestricted).
  if (auth.canAccessSite && !auth.canAccessSite(device.siteId)) {
    return { error: 'Device not found or access denied' };
  }
  if (requireOnline && device.status !== 'online')
    return {
      error: `Device ${device.hostname} is not online (status: ${device.status}). This tool needs a live connection; to run when the device reconnects use the Run Script / deployment tools instead.`,
    };
  return { device };
}

type FileCommandResult = Awaited<ReturnType<typeof aiExecuteCommand>>;
type DescribedDeleteResult = FileCommandResult & {
  outcome?: 'moved_to_trash' | 'permanently_deleted' | 'unverified';
  spaceReclaimed?: false;
  bytesRemoved?: number;
  message?: string;
};

function parseAgentStdoutObject(stdout: string | undefined): Record<string, unknown> | null {
  if (!stdout) return null;
  try {
    const parsed: unknown = JSON.parse(stdout);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

// Every message below stays under the tightest chat-compaction tier's
// maxStringChars (300, aiToolOutput.ts) so the model never reads a cut one.
const DELETE_TIMEOUT_MESSAGE = 'The delete timed out waiting for the agent. It may still have happened on the device. List the folder to check before retrying or reporting it.';
const DELETE_UNVERIFIED_MESSAGE = 'The agent reply did not confirm what happened, so it is unknown whether the item was deleted or any space was freed. List the folder and run analyze_disk_usage refresh=true before reporting.';

/**
 * A timeout may still have acted on the device after the wait ended; say so
 * instead of passing back a bare timeout the model reads as "nothing happened".
 */
function timedOutDelete(result: FileCommandResult): DescribedDeleteResult | null {
  return result.status === 'timeout'
    ? { ...result, outcome: 'unverified', message: DELETE_TIMEOUT_MESSAGE }
    : null;
}

/**
 * #9853: the agent answers a trash move with `{ deleted: true, trashId }`,
 * which read as "space freed" to the model on a disk that stayed full. The
 * agent body stays in `stdout` (fenced as device text, trashId included); the
 * fields added here are API-authored and survive the chat compactor.
 */
function describeTrashDeleteResult(result: FileCommandResult): DescribedDeleteResult {
  const timedOut = timedOutDelete(result);
  if (timedOut) return timedOut;
  if (result.status !== 'completed') return result;
  const body = parseAgentStdoutObject(result.stdout);
  if (body?.deleted !== true || typeof body.trashId !== 'string') {
    return { ...result, outcome: 'unverified', message: DELETE_UNVERIFIED_MESSAGE };
  }
  return {
    ...result,
    outcome: 'moved_to_trash',
    spaceReclaimed: false,
    message: 'Moved to the agent trash (trashId in the agent result), not deleted. No disk space was reclaimed: the bytes stay in the trash, normally on the same volume, until it is purged after 30 days. To free space use disk_cleanup (preview, then execute) or delete with permanent: true.',
  };
}

function describePermanentDeleteResult(result: FileCommandResult): DescribedDeleteResult {
  const timedOut = timedOutDelete(result);
  if (timedOut) return timedOut;
  if (result.status !== 'completed') return result;
  const body = parseAgentStdoutObject(result.stdout);
  const bytesRemoved = body && typeof body.bytesFreed === 'number' && Number.isFinite(body.bytesFreed)
    ? Math.max(0, body.bytesFreed)
    : null;
  if (body?.permanent !== true || bytesRemoved === null) {
    // A gated agent always answers a permanent delete with both fields. If
    // they are missing the API cannot tell a permanent delete from a trash
    // move, so it must not claim either.
    return { ...result, outcome: 'unverified', message: DELETE_UNVERIFIED_MESSAGE };
  }
  // No `spaceReclaimed: true`: the agent's `bytesFreed` is a link-following
  // stat of the path, and an unlinked file that a process still holds open (a
  // runaway log) keeps its blocks until that process closes it. The API cannot
  // see either, so it reports what the agent removed and how to confirm.
  return {
    ...result,
    outcome: 'permanently_deleted',
    bytesRemoved,
    message: `Permanently deleted; cannot be restored. The agent removed ${bytesRemoved} bytes, but space returns only if no process still has the file open (restart it) and the path was not a link. Confirm with analyze_disk_usage refresh=true before reporting space freed.`,
  };
}

/** A cleanup-run read or write, in its own committed context for the device's org. */
function inDeviceOrgContext<T>(orgId: string, fn: () => Promise<T>): Promise<T> {
  return runOutsideDbContext(() =>
    withDbAccessContext({ scope: 'organization', orgId, accessibleOrgIds: [orgId] }, fn));
}

/**
 * The key a preview's run is remembered under. Assistant origin is minted by
 * the session manager; caller arguments cannot choose another conversation's
 * pin. Autonomous runs use explicit IDs.
 */
function cleanupSessionKey(auth: AuthContext, deviceId: string): string | undefined {
  return auth.aiOrigin?.kind === 'ai_assistant'
    ? `${auth.aiOrigin.sessionId}:${auth.user.id}:${deviceId}` : undefined;
}

/** The run an execute acts on: the explicit id, else this conversation's own preview. */
function cleanupRunIdFor(input: Record<string, unknown>, sessionKey: string | undefined): string | undefined {
  return typeof input.cleanupRunId === 'string' && input.cleanupRunId
    ? input.cleanupRunId
    : sessionKey ? pinnedCleanupRunFor(sessionKey) : undefined;
}

function stringPaths(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
}

function cleanupPreviewExpired(requestedAt: Date): boolean {
  return !Number.isFinite(requestedAt.getTime())
    || Date.now() - requestedAt.getTime() > CLEANUP_PREVIEW_TTL_HOURS * 3_600_000;
}

// Every refusal below says that nobody was asked, and what does work. The
// agent's plain file_delete moves the item to its trash; only `permanent`
// removes it (agent/internal/remote/tools/fileops.go, DeleteFile). An error
// string reaches the model cut at 600 characters (aiToolErrors), so each stays
// under that, with the way forward before any list of paths.
const NOTHING_FILED = 'Nothing was sent for approval.';
const PREVIEW_AGAIN = 'Run disk_cleanup preview again, then execute only paths it lists.';
const NAMED_FILE_ALTERNATIVE = 'To delete any other file a person named, use file_operations delete with permanent: true, one file per call; without permanent the file only moves to the agent trash.';

const MAX_LISTED_PATHS = 3;
const MAX_LISTED_PATH_CHARS = 60;

/** The first few paths, each cut from its front: the file name is what tells them apart. */
function listPaths(paths: string[]): string {
  const shown = paths.slice(0, MAX_LISTED_PATHS)
    .map((path) => (path.length > MAX_LISTED_PATH_CHARS ? `...${path.slice(3 - MAX_LISTED_PATH_CHARS)}` : path));
  return `${shown.join(', ')}${paths.length > shown.length ? ` and ${paths.length - shown.length} more` : ''}`;
}

/**
 * `precheckBeforeFiling` for disk_cleanup (#11287): the refusals the execute
 * handler would return, and the paths it would drop, judged before a person is
 * asked to approve them. A technician approved four named files with step-up
 * and only then read `cleanup_run_required`.
 *
 * Read only: it does not claim the run, so the handler still does, atomically,
 * and repeats every check here. A mix of listed and unlisted paths is refused
 * too: the handler would delete the listed ones and drop the rest, which is not
 * what the card said.
 */
async function precheckCleanupExecute(input: Record<string, unknown>, auth: AuthContext): Promise<PreFilingVerdict> {
  if (input.action !== 'execute') return { ok: true };
  const requestedPaths = stringPaths(input.paths);
  // The schema's refusal, not this check's.
  if (requestedPaths.length === 0) return { ok: true };
  const refuse = (error: string): PreFilingVerdict => ({ ok: false, error });

  const deviceId = input.deviceId as string;
  const access = await inToolDbPhase(auth, () => verifyDeviceAccess(deviceId, auth, true));
  if ('error' in access) return refuse(access.error);
  const { device } = access;
  if (!agentSupportsCleanupGuard(device.agentVersion)) {
    return refuse(`agent_update_required: ${NOTHING_FILED} disk_cleanup execute and file_operations delete with permanent: true both need agent ${MIN_AGENT_VERSION_CLEANUP_GUARD} or newer; this device runs ${device.agentVersion || 'an unknown version'}. Upgrade the agent first.`);
  }

  const runId = cleanupRunIdFor(input, cleanupSessionKey(auth, deviceId));
  if (!runId) {
    return refuse(`cleanup_run_required: ${NOTHING_FILED} execute deletes only paths from a disk_cleanup preview of this device in this conversation, and there is none. A preview lists temp files, browser and package caches and trash. ${NAMED_FILE_ALTERNATIVE}`);
  }
  const [run] = await inDeviceOrgContext(device.orgId, async () => db
    .select({
      kind: deviceFilesystemCleanupRuns.kind,
      status: deviceFilesystemCleanupRuns.status,
      requestedAt: deviceFilesystemCleanupRuns.requestedAt,
      plan: deviceFilesystemCleanupRuns.plan,
    })
    .from(deviceFilesystemCleanupRuns)
    .where(and(
      eq(deviceFilesystemCleanupRuns.id, runId),
      eq(deviceFilesystemCleanupRuns.deviceId, deviceId),
      eq(deviceFilesystemCleanupRuns.orgId, device.orgId),
    ))
    .limit(1));
  if (!run) return refuse(`cleanup_run_not_found: ${NOTHING_FILED} No preview run ${runId} exists for this device. ${PREVIEW_AGAIN}`);
  if (run.kind !== 'files') {
    return refuse(`cleanup_run_kind_mismatch: ${NOTHING_FILED} Run ${runId} is a system_cleanup run, not a disk_cleanup preview. ${PREVIEW_AGAIN}`);
  }
  if (run.status !== 'previewed') {
    return refuse(`run_not_previewed: ${NOTHING_FILED} Preview run ${runId} was already used (status: ${run.status}); each preview executes once. ${PREVIEW_AGAIN}`);
  }
  if (cleanupPreviewExpired(new Date(run.requestedAt))) {
    return refuse(`preview_expired: ${NOTHING_FILED} Preview run ${runId} is older than ${CLEANUP_PREVIEW_TTL_HOURS} hours. ${PREVIEW_AGAIN}`);
  }

  const undeletable = undeletableCleanupPaths({
    os: toCleanupOs(device.osType), requestedPaths, candidates: readPlanPreviewCandidates(run.plan),
  });
  if (undeletable.length === 0) return { ok: true };
  const total = new Set(requestedPaths).size;
  const which = undeletable.length === total
    ? `None of the ${total} requested paths can be deleted from this preview.`
    : `Execute again without these ${undeletable.length} of ${total} paths: ${listPaths(undeletable)}`;
  return refuse(`paths_not_in_preview: ${NOTHING_FILED} disk_cleanup deletes only the exact paths its preview lists (temp files, browser and package caches, trash). ${NAMED_FILE_ALTERNATIVE} ${which}`);
}

// #6745 (A-W05 follow-up): the largest preview page of realistic candidates
// that fits the chat budget uncompacted (aiToolsFilesystem.diskCleanup.outputShape.test.ts).
const DISK_CLEANUP_DEFAULT_CANDIDATES = 35;

export function registerFilesystemTools(aiTools: Map<string, AiTool>): void {
  function registerTool(tool: AiTool): void {
    aiTools.set(tool.definition.name, tool);
  }

  // ============================================
  // file_operations - list Tier 2, other actions Tier 3 (privileged-read rule)
  // ============================================

  registerTool({
    tier: 1 as AiToolTier, // Base tier; guardrails escalate read/write/delete/mkdir/rename to Tier 3 (list stays Tier 2)
    domain: 'devices',
    searchHint: 'device files and folders: list, read, write, delete, mkdir, rename',
    deviceArgs: ['deviceId'],
    definition: {
      name: 'file_operations',
      description: 'File operations on a device. list auto-executes; read/write/delete/mkdir/rename need approval (runs as root). delete moves the item to the agent trash and frees no space; permanent: true deletes for good (disk_cleanup covers only temp, caches, trash). AI data policy may refuse profile folders.',
      input_schema: {
        type: 'object' as const,
        properties: {
          deviceId: { type: 'string', description: 'The device UUID' },
          action: { type: 'string', enum: ['list', 'read', 'write', 'delete', 'mkdir', 'rename'], description: 'File operation' },
          path: { type: 'string', description: 'File or directory path' },
          content: { type: 'string', description: 'File content (for write)' },
          newPath: { type: 'string', description: 'rename: full new path; a file already there is replaced' },
          permanent: { type: 'boolean', description: 'delete only: delete now, not to the agent trash; cannot be restored. A file a process holds open frees space when it closes. Non-empty folders refused.' }
        },
        required: ['deviceId', 'action', 'path']
      }
    },
    handler: async (input, auth) => {
      const deviceId = input.deviceId as string;

      const access = await verifyDeviceAccess(deviceId, auth, true);
      if ('error' in access) return JSON.stringify({ error: access.error });

      const actionMap: Record<string, string> = {
        list: 'file_list',
        read: 'file_read',
        write: 'file_write',
        delete: 'file_delete',
        mkdir: 'file_mkdir',
        rename: 'file_rename'
      };

      const fileCommandType = actionMap[input.action as string];
      if (!fileCommandType) return JSON.stringify({ error: `Unknown action: ${input.action}` });

      // Deny the agent's own config/secrets directory outright, regardless
      // of the caller's permission — this tool does not go through
      // routes/systemTools (it calls aiExecuteCommand directly), so it must carry its
      // own copy of the same check the REST file routes apply.
      const targetPath = input.path as string;
      const targetNewPath = input.newPath as string | undefined;
      if (isAgentConfigPath(targetPath) || (targetNewPath !== undefined && isAgentConfigPath(targetNewPath))) {
        return JSON.stringify({ error: 'Access to this path is not permitted' });
      }

      // The agent rejects file_write payloads over 4MB decoded, and its WS
      // read limit (16MB) is sized from that cap — an oversized frame kills
      // the agent's connection instead of being rejected (issue #2399).
      // Reject before dispatch, mirroring fileUploadBodySchema; this tool
      // sends plain text, so measure UTF-8 bytes (what the agent writes).
      if (fileCommandType === 'file_write') {
        const contentBytes = Buffer.byteLength((input.content as string) ?? '', 'utf8');
        if (contentBytes > AGENT_MAX_FILE_WRITE_BYTES) {
          return JSON.stringify({
            error: `File content too large (${contentBytes} bytes; max ${AGENT_MAX_FILE_WRITE_BYTES}).`,
          });
        }
      }

      const permanent = input.permanent === true;
      if (permanent && fileCommandType !== 'file_delete') {
        return JSON.stringify({ error: 'permanent applies only to the delete action' });
      }

      if (permanent) {
        // #9853: the same fail-closed agent-version gate disk_cleanup's execute
        // lane uses. A gated agent answers a permanent delete with
        // `{ permanent: true, bytesFreed }`, which is how the result below can
        // say what was freed. An older or unparseable agent is refused: nothing
        // is dispatched, so a permanent request never turns into a silent trash
        // move that frees nothing.
        if (!agentSupportsCleanupGuard(access.device.agentVersion)) {
          return JSON.stringify({
            error: 'agent_update_required',
            minAgentVersion: MIN_AGENT_VERSION_CLEANUP_GUARD,
            agentVersion: access.device.agentVersion || null,
            message: `Nothing was deleted. This agent cannot permanently delete files; permanent delete needs agent ${MIN_AGENT_VERSION_CLEANUP_GUARD} or newer. Upgrade the agent. disk_cleanup has the same requirement. A delete without permanent only moves the item to the agent trash on the same volume and frees no disk space.`,
          });
        }
        // File Manager lane, not the cleanup lane: no `cleanupGuard`, because
        // the guard confines deletes to the cleanup rule table and refuses
        // anything modified recently — an active runaway log, the case this
        // exists for. No `recursive`, so a non-empty folder is refused by the
        // agent rather than wiped; folders go through disk_cleanup.
        const result = await aiExecuteCommand(auth, 'file_operations', deviceId, fileCommandType, {
          path: input.path,
          permanent: true,
        }, { userId: auth.user.id, timeoutMs: 30000 });
        return JSON.stringify(describePermanentDeleteResult(result));
      }

      // The agent reads a rename's source from `oldPath`, not `path` (RenameFile).
      const payload = fileCommandType === 'file_rename'
        ? { oldPath: input.path, newPath: input.newPath }
        : { path: input.path, content: input.content, newPath: input.newPath };
      const result = await aiExecuteCommand(auth, 'file_operations', deviceId, fileCommandType, payload,
        { userId: auth.user.id, timeoutMs: 30000 });

      if (fileCommandType === 'file_delete') {
        return JSON.stringify(describeTrashDeleteResult(result));
      }
      return JSON.stringify(result);
    }
  });

  // ============================================
  // analyze_disk_usage - Tier 1 stored snapshot read; `refresh: true` scans
  // the device live (Tier 2 read-only, devices:execute — aiLiveDeviceReads.ts)
  // ============================================

  registerTool({
    tier: 1 as AiToolTier,
    domain: 'devices',
    searchHint: 'disk space, low disk, largest folders and files on one device',
    deviceArgs: ['deviceId'],
    // A refresh waits up to timeoutSeconds + 75 s (90 s minimum, 975 s max)
    // for the scan, so the handler opens its own short contexts instead of
    // holding the per-call transaction across it (#7918).
    selfManagedDbContext: true,
    definition: {
      name: 'analyze_disk_usage',
      description: 'Analyze filesystem usage for a device and explain what is consuming disk space. Reads the latest stored scan; refresh=true runs a fresh scan on the device (needs execute permission).',
      input_schema: {
        type: 'object' as const,
        properties: {
          deviceId: { type: 'string', description: 'The device UUID' },
          refresh: { type: 'boolean', description: 'If true, run a fresh filesystem analysis on the device first (also needed when no stored scan exists)' },
          path: { type: 'string', description: 'Volume or directory to analyse (e.g. "C:\\\\", "D:\\\\", "/", "/data"). Defaults to the OS root.' },
          maxDepth: { type: 'number', description: 'Max traversal depth (1-64)' },
          topFiles: { type: 'number', description: 'Largest file rows to keep (1-500)' },
          topDirs: { type: 'number', description: 'Largest directory rows to keep (1-200)' },
          maxEntries: { type: 'number', description: 'Hard traversal cap (1k-25M)' },
          workers: { type: 'number', description: 'Parallel directory workers (1-32)' },
          timeoutSeconds: { type: 'number', description: 'Scan timeout in seconds (5-900)' },
          maxCandidates: { type: 'number', description: 'Max cleanup candidates to return in chat (1-200, default 50)' }
        },
        required: ['deviceId']
      }
    },
    handler: async (input, auth) => {
      const deviceId = input.deviceId as string;
      // The same predicate the guardrails classify on: only this input may
      // reach the device (permission and tier both key on it).
      const refresh = requestsLiveDeviceRead('analyze_disk_usage', input);
      const maxCandidates = Math.min(Math.max(1, Number(input.maxCandidates) || 50), 200);

      const access = await inToolDbPhase(auth, () => verifyDeviceAccess(deviceId, auth, refresh));
      if ('error' in access) return JSON.stringify({ error: access.error });
      const osType = access.device.osType;
      const scanPath = normalizeScanPath(
        osType,
        typeof input.path === 'string' && input.path.length > 0 ? input.path : osRootScanPath(osType),
      );
      // The schema checked the raw input; normalisation can respell it
      // (`C:Users\x` becomes `C:\Users\x`), so check what is actually scanned.
      const scanRootRefusal = aiPathRefusal(scanPath);
      if (scanRootRefusal) return JSON.stringify({ error: scanRootRefusal });
      // Narrower than the route's check on purpose: the tool has no volume
      // list, so only the OS root auto-continues a checkpointed baseline. A
      // second volume's scan simply does not self-resume from the AI lane.
      const isRootScopedScan = scanPath === osRootScanPath(osType);

      const snapshot = await inToolDbPhase(auth, () => getLatestFilesystemSnapshot(deviceId, scanPath));
      let freshPayload: Record<string, unknown> | null = null;

      // No stored scan is NOT a reason to scan: that would reach the device
      // on a call classified (and permission-checked) as a stored read.
      if (refresh) {
        // #8509: one scan at a time per device. Report the scan already in
        // flight (any volume — the agent runs one walker) rather than starting
        // a second, and BEFORE registering a generation, which would make the
        // running scan's result look superseded.
        const inFlight = await inToolDbPhase(auth, () => findInFlightFilesystemScan(deviceId));
        if (inFlight) {
          return JSON.stringify({
            inFlight: true,
            commandId: inFlight.id,
            status: inFlight.status,
            createdAt: inFlight.createdAt,
            scanPath: inFlight.scanPath ?? scanPath,
            requestedScanPath: scanPath,
            message: `A filesystem scan is already running on this device (command ${inFlight.id}, queued ${inFlight.createdAt.toISOString()}); a second one was not started. Call again without refresh once it finishes to read the stored result.`,
          });
        }
        const timeoutMs = Math.max(90_000, ((Number(input.timeoutSeconds) || 300) + 75) * 1000);
        const commandId = randomUUID();
        // Commit registration before the command can be delivered. Escaping the
        // ambient context does not close the outer AI transaction; this short
        // org-scoped transaction commits independently before dispatch starts.
        await runOutsideDbContext(() => withDbAccessContext({
          scope: 'organization', orgId: access.device.orgId, accessibleOrgIds: [access.device.orgId],
        }, () => setFilesystemScanGeneration(deviceId, access.device.orgId, scanPath, commandId)));
        let commandResult: Awaited<ReturnType<typeof aiExecuteCommand>> | undefined;
        try {
          commandResult = await aiExecuteCommand(auth, 'analyze_disk_usage', deviceId, 'filesystem_analysis', {
            trigger: 'on_demand',
            path: scanPath,
            maxDepth: input.maxDepth,
            topFiles: input.topFiles,
            topDirs: input.topDirs,
            maxEntries: input.maxEntries,
            workers: input.workers,
            timeoutSeconds: input.timeoutSeconds,
            autoContinue: isRootScopedScan,
            resumeAttempt: 0,
          }, { userId: auth.user.id, timeoutMs, preferHeartbeat: true, commandId });
        } finally {
          if (commandResult?.status !== 'completed') {
            // Prechecks can fail before insertion. Commit recovery independently
            // too, so a thrown dispatch cannot roll it back with the AI context.
            await runOutsideDbContext(() => withDbAccessContext({
              scope: 'organization', orgId: access.device.orgId, accessibleOrgIds: [access.device.orgId],
            }, async () => {
              const [command] = await db.select({ id: deviceCommands.id })
                .from(deviceCommands).where(eq(deviceCommands.id, commandId)).limit(1);
              if (!command) await clearFilesystemScanGeneration(deviceId, scanPath, commandId);
            }));
          }
        }

        if (commandResult.status !== 'completed') {
          return JSON.stringify({ error: commandResult.error || 'Filesystem analysis failed' });
        }

        const parsed = parseFilesystemAnalysisStdout(commandResult.stdout ?? '{}');
        if (Object.keys(parsed).length === 0) {
          // Defect 5: the agent RESULT lane already refuses to write a blank
          // snapshot (routes/agents/helpers.ts). Without the same guard here, a
          // completed scan with empty or non-JSON stdout stored `{}`, which then
          // WON the captured_at ordering and became the "latest snapshot" every
          // later cleanup preview read — zeroing the Disk Cleanup tab with no
          // error anywhere.
          console.warn(
            `[aiToolsFilesystem] analyze_disk_usage for device ${deviceId} completed with unparseable/empty stdout (len=${commandResult.stdout?.length ?? 0}); no snapshot written`
          );
          return JSON.stringify({
            error: 'Filesystem analysis returned no parseable result; no snapshot was stored. Retry the scan.',
          });
        }
        freshPayload = parsed;
      }

      if (!snapshot && !freshPayload) {
        return JSON.stringify({ message: 'No filesystem analysis stored for this volume yet. Call again with refresh=true to scan the device.' });
      }

      // The shared command-result handler owns persistence. Render this command's
      // payload directly: its handler may still be committing, and rereading the
      // latest snapshot here could return the previous scan.
      const resultSnapshot = freshPayload ? {
        id: '', capturedAt: new Date(), trigger: 'on_demand', partial: freshPayload.partial === true,
        summary: freshPayload.summary ?? {},
        largestFiles: freshPayload.topLargestFiles ?? [],
        largestDirs: freshPayload.topLargestDirectories ?? [],
        tempAccumulation: freshPayload.tempAccumulation ?? [],
        oldDownloads: freshPayload.oldDownloads ?? [],
        unrotatedLogs: freshPayload.unrotatedLogs ?? [],
        trashUsage: freshPayload.trashUsage ?? [],
        duplicateCandidates: freshPayload.duplicateCandidates ?? [],
        cleanupCandidates: freshPayload.cleanupCandidates ?? [],
        errors: freshPayload.errors ?? [],
      } : snapshot!;
      const cleanupPreview = buildCleanupPreview(resultSnapshot);
      return JSON.stringify({
        scanPath,
        snapshot: {
          id: freshPayload ? null : resultSnapshot.id,
          capturedAt: resultSnapshot.capturedAt,
          trigger: resultSnapshot.trigger,
          partial: resultSnapshot.partial,
          summary: resultSnapshot.summary,
          topLargestFiles: resultSnapshot.largestFiles,
          topLargestDirectories: resultSnapshot.largestDirs,
          tempAccumulation: resultSnapshot.tempAccumulation,
          oldDownloads: resultSnapshot.oldDownloads,
          unrotatedLogs: resultSnapshot.unrotatedLogs,
          trashUsage: resultSnapshot.trashUsage,
          duplicateCandidates: resultSnapshot.duplicateCandidates,
          errors: resultSnapshot.errors,
        },
        cleanupPreview: {
          estimatedBytes: cleanupPreview.estimatedBytes,
          candidateCount: cleanupPreview.candidateCount,
          categories: cleanupPreview.categories,
          topCandidates: cleanupPreview.candidates.slice(0, maxCandidates),
          returnedCandidateCount: Math.min(cleanupPreview.candidates.length, maxCandidates),
          truncatedCandidateCount: Math.max(0, cleanupPreview.candidates.length - maxCandidates),
          maxCandidates,
        }
      });
    }
  });

  // ============================================
  // disk_cleanup - Tier 1 preview, Tier 3 execute
  // ============================================

  registerTool({
    tier: 1 as AiToolTier,
    domain: 'devices',
    searchHint: 'disk cleanup: preview candidates, execute removal and report reclaimed space',
    deviceArgs: ['deviceId'],
    // `execute` deletes path by path, up to a 240 s budget, waiting on the
    // device for each (#7918). Its writes already run in their own committed
    // contexts (inCleanupContext); only the access check needed one. `preview`
    // only touches the DB and keeps the per-call transaction.
    selfManagedDbContext: ['execute'],
    precheckBeforeFiling: precheckCleanupExecute,
    definition: {
      name: 'disk_cleanup',
      description: 'Clean temp files, browser and package caches and trash on a device. preview (read-only) lists candidates; execute permanently deletes only paths from this conversation\'s preview and reports reclaimed space. For any other file a person names, use file_operations delete with permanent: true.',
      input_schema: {
        type: 'object' as const,
        properties: {
          deviceId: { type: 'string', description: 'The device UUID' },
          action: { type: 'string', enum: ['preview', 'execute'], description: 'preview (read-only) or execute (delete selected paths)' },
          path: { type: 'string', description: 'Volume to preview or clean (e.g. "C:\\\\", "D:\\\\", "/", "/data"). Defaults to the OS root.' },
          categories: { type: 'array', items: { type: 'string' }, description: 'Optional cleanup categories filter for preview' },
          cleanupRunId: { type: 'string', format: 'uuid', description: 'Preview run to execute; defaults to the run remembered from this tool’s own preview' },
          paths: { type: 'array', items: { type: 'string' }, description: 'Selected paths to delete (required for execute)' },
          maxCandidates: { type: 'number', description: `Max preview candidates returned in chat, largest first (1-200, default ${DISK_CLEANUP_DEFAULT_CANDIDATES})` },
          includeReasons: { type: 'boolean', description: 'Include each preview candidate\'s reason text (default false)' },
        },
        required: ['deviceId', 'action']
      }
    },
    handler: async (input, auth) => {
      const deviceId = input.deviceId as string;
      const action = input.action as 'preview' | 'execute';
      const sessionKey = cleanupSessionKey(auth, deviceId);

      const access = await inToolDbPhase(auth, () => verifyDeviceAccess(deviceId, auth, action === 'execute'));
      if ('error' in access) return JSON.stringify({ error: access.error });

      const inCleanupContext = <T>(fn: () => Promise<T>) => inDeviceOrgContext(access.device.orgId, fn);

      if (action === 'preview') {
        // Review fix (#3826 Task 5 follow-up): `device_filesystem_cleanup_runs
        // .requested_by` FK-references users.id (db/schema/filesystem.ts:47),
        // but an `ai_agent` principal's `auth.user.id` is the agent's
        // `ai_agents.id`, not a users row (agentAuthContext.ts) — inserting it
        // verbatim dies on 23503, which is exactly what made the shipped Disk
        // Cleanup built-in's `preview` (and `execute`) act step unreachable
        // under act mode. Same probe-degrade precedent as
        // aiToolsPlaybooks.ts's `triggeredByUserId` and commandQueue.ts:855-889:
        // one indexed PK lookup, and a non-resolving id degrades the FK column
        // to NULL. Agent attribution already lives on the run/outcome, not on
        // this column.
        const [userRow] = await db.select({ id: users.id }).from(users).where(eq(users.id, auth.user.id)).limit(1);
        const safeRequestedBy = userRow ? auth.user.id : null;

        const osType = access.device.osType;
        const scanPath = normalizeScanPath(
          osType,
          typeof input.path === 'string' && input.path.length > 0 ? input.path : osRootScanPath(osType),
        );

        const snapshot = await getLatestFilesystemCleanupSnapshot(deviceId, scanPath);
        if (!snapshot) {
          return JSON.stringify({
            scanPath,
            message: 'No filesystem analysis snapshot available for this volume. Run analyze_disk_usage with refresh=true first.',
          });
        }

        const requestedCategories = Array.isArray(input.categories)
          ? input.categories.filter((v): v is string => typeof v === 'string')
          : undefined;
        const preview = buildCleanupPreview(snapshot, requestedCategories);

        const maxCandidates = Math.min(Math.max(1, Number(input.maxCandidates) || DISK_CLEANUP_DEFAULT_CANDIDATES), 200);
        const returnedCandidates = preview.candidates.slice(0, maxCandidates);
        const truncatedCandidateCount = Math.max(0, preview.candidates.length - returnedCandidates.length);
        const includeReasons = input.includeReasons === true;
        const [cleanupRun] = await inCleanupContext(async () => db
          .insert(deviceFilesystemCleanupRuns)
          .values({
            deviceId,
            orgId: access.device.orgId,
            // Nullable during W02; the row was selected by this exact scanPath.
            scanPath: snapshot.scanPath ?? scanPath,
            requestedBy: safeRequestedBy,
            plan: {
              snapshotId: snapshot.id,
              scanPath: snapshot.scanPath ?? scanPath,
              categories: requestedCategories ?? safeCleanupCategories,
              preview,
            },
            status: 'previewed',
          })
          .returning());

        if (cleanupRun?.id && sessionKey) rememberCleanupRun(sessionKey, cleanupRun.id);

        return JSON.stringify({
          cleanupRunId: cleanupRun?.id ?? null,
          scanPath: snapshot.scanPath ?? scanPath,
          snapshotId: snapshot.id,
          estimatedBytes: preview.estimatedBytes,
          candidateCount: preview.candidateCount,
          returnedCandidateCount: returnedCandidates.length,
          truncatedCandidateCount,
          hasMore: truncatedCandidateCount > 0,
          maxCandidates,
          categories: preview.categories,
          // #6745: every previewed candidate is safe by construction (the
          // preview filters on it), so `safe` carried no information; `reason`
          // repeats per category and is opt-in. Execute accepts any path in the
          // pinned run, including ones not shown here.
          candidates: returnedCandidates.map(({ safe: _safe, reason, ...candidate }) =>
            (includeReasons && reason !== undefined ? { ...candidate, reason } : candidate)),
          ...(truncatedCandidateCount > 0
            ? { note: `Showing the ${returnedCandidates.length} largest of ${preview.candidateCount} candidates (estimatedBytes covers all of them). Pass a larger maxCandidates or filter by categories to see more.` }
            : {}),
        });
      }

      // `precheckCleanupExecute` judged all of this before the approval card in
      // chat. Repeated here: state moves while a card waits, and the other
      // surfaces (MCP, agent runs, release worker) have no such check.
      const runId = cleanupRunIdFor(input, sessionKey);
      if (!runId) {
        return JSON.stringify({ error: 'cleanup_run_required', message: 'Run disk_cleanup preview in this conversation or provide cleanupRunId.' });
      }

      const requestedPaths = stringPaths(input.paths);
      if (requestedPaths.length === 0) {
        return JSON.stringify({ error: 'paths are required for execute action' });
      }

      // Defect 1 is ONE bug with two call sites. This lane used to keep its own
      // copy of the loop and dispatched { path, recursive: true }, so the agent
      // moved every "deleted" file to ~/.breeze-trash on the same volume and
      // freed nothing. Both lanes now run the same screening and the same
      // dispatch payload, which is the only way they stay in step.
      // §13 row 3: the AI lane is gated exactly like the route. An agent
      // without cleanupGuard would perform an unguarded permanent delete.
      if (!agentSupportsCleanupGuard(access.device.agentVersion)) {
        return JSON.stringify({
          error: 'agent_update_required',
          minAgentVersion: MIN_AGENT_VERSION_CLEANUP_GUARD,
          agentVersion: access.device.agentVersion ?? null,
        });
      }

      // Commit the claim independently of the surrounding AI transaction.
      const runScope = and(
        eq(deviceFilesystemCleanupRuns.id, runId),
        eq(deviceFilesystemCleanupRuns.deviceId, deviceId),
        eq(deviceFilesystemCleanupRuns.orgId, access.device.orgId),
        eq(deviceFilesystemCleanupRuns.kind, 'files'),
      );
      const [claimed] = await inCleanupContext(async () => db
        .update(deviceFilesystemCleanupRuns)
        .set({ status: 'running', approvedAt: new Date(), updatedAt: new Date() })
        .where(and(runScope, eq(deviceFilesystemCleanupRuns.status, 'previewed')))
        .returning({
          id: deviceFilesystemCleanupRuns.id,
          plan: deviceFilesystemCleanupRuns.plan,
          scanPath: deviceFilesystemCleanupRuns.scanPath,
          requestedAt: deviceFilesystemCleanupRuns.requestedAt,
        }));
      if (!claimed) {
        const [existing] = await inCleanupContext(async () => db.select().from(deviceFilesystemCleanupRuns)
          .where(and(eq(deviceFilesystemCleanupRuns.id, runId), eq(deviceFilesystemCleanupRuns.deviceId, deviceId))).limit(1));
        const error = !existing || existing.orgId !== access.device.orgId ? 'cleanup_run_not_found'
          : existing.kind !== 'files' ? 'cleanup_run_kind_mismatch' : 'run_not_previewed';
        return JSON.stringify({ error, cleanupRunId: runId, status: existing?.status, httpStatus: error === 'cleanup_run_not_found' ? 404 : 409 });
      }

      const releaseClaim = () => inCleanupContext(async () => {
        await db.update(deviceFilesystemCleanupRuns)
          .set({ status: 'previewed', approvedAt: null, updatedAt: new Date() })
          .where(and(runScope, eq(deviceFilesystemCleanupRuns.status, 'running')));
      });
      const requestedAt = claimed.requestedAt instanceof Date
        ? claimed.requestedAt
        : new Date(claimed.requestedAt as unknown as string);
      if (cleanupPreviewExpired(requestedAt)) {
        await releaseClaim();
        return JSON.stringify({ error: 'preview_expired', cleanupRunId: runId, ttlHours: CLEANUP_PREVIEW_TTL_HOURS });
      }
      const pinnedCandidates = readPlanPreviewCandidates(claimed.plan);
      const plan = claimed.plan && typeof claimed.plan === 'object' && !Array.isArray(claimed.plan)
        ? claimed.plan as Record<string, unknown> : {};
      const scanPath = claimed.scanPath ?? osRootScanPath(access.device.osType);

      let outcome: CleanupExecutionOutcome;
      let dispatchError: string | null = null;
      try {
        outcome = await runCleanupExecution({
          os: toCleanupOs(access.device.osType),
          requestedPaths,
          candidates: pinnedCandidates,
          previewedAt: requestedAt,
          // The payload already carries the path; the first argument is only the
          // key the service iterates on.
          dispatch: (_path, payload) => runOutsideDbContext(() => aiExecuteCommandWithSystemPrecheck(
            auth,
            'disk_cleanup',
            deviceId,
            'file_delete',
            { ...payload, cleanupRunId: runId },
            { userId: auth.user.id, timeoutMs: 30_000, expectedOrgId: access.device.orgId },
          )),
          budgetMs: CLEANUP_EXECUTE_BUDGET_MS,
        });
      } catch (error) {
        captureException(error);
        dispatchError = `dispatch_failed: ${error instanceof Error ? error.message : String(error)}`;
        outcome = error instanceof CleanupDispatchError ? error.outcome : { actions: [], rejectedPaths: [], bytesReclaimed: 0, partial: true, budgetMs: CLEANUP_EXECUTE_BUDGET_MS };
      }

      const counts = {
        completed: outcome.actions.filter((action) => action.status === 'completed').length,
        partial: outcome.actions.filter((action) => action.status === 'partial').length,
        failed: outcome.actions.filter((action) => action.status === 'failed').length,
        skipped_locked: outcome.actions.filter((action) => action.status === 'skipped_locked').length,
        rejected: outcome.actions.filter((action) => action.status === 'rejected').length,
        skipped_budget: outcome.actions.filter((action) => action.status === 'skipped_budget').length,
      };
      const dispatchedPaths = outcome.actions
        .filter(wasDispatched)
        .map((action) => action.path);

      if (dispatchedPaths.length === 0 && !dispatchError) {
        await releaseClaim();
        // NOTHING left the API. An agent-guard rejection means the command DID
        // reach the device, so it falls through to finalisation below rather
        // than short-circuiting here.
        // Every requested path was refused. Say WHICH — the old handler
        // returned a bare "No valid cleanup candidates selected" with no list,
        // so the model could not tell a typo from a rule rejection.
        return JSON.stringify({
          error: 'No valid cleanup candidates selected from the pinned preview set',
          rejectedPaths: outcome.rejectedPaths,
          actions: outcome.actions,
        });
      }

      const runStatus = !dispatchError && counts.completed + counts.partial > 0 ? 'executed' : 'failed';
      const runError = dispatchError ?? (runStatus === 'failed'
        ? 'all cleanup actions failed'
        : counts.failed > 0
          ? `${counts.failed} cleanup action(s) failed`
          : null);

      let terminalRow: typeof deviceFilesystemCleanupRuns.$inferSelect | undefined;
      let finalizeFailed = false;
      try {
        await inCleanupContext(async () => {
          const updated = await db.update(deviceFilesystemCleanupRuns)
            .set({
              executedActions: {
                partial: outcome.partial,
                budgetMs: outcome.budgetMs,
                actions: outcome.actions,
              },
              bytesReclaimed: outcome.bytesReclaimed,
              status: runStatus,
              error: runError,
              updatedAt: new Date(),
            })
            .where(and(runScope, eq(deviceFilesystemCleanupRuns.status, 'running')))
            .returning({ id: deviceFilesystemCleanupRuns.id });
          if (updated.length === 0) {
            const error = new Error(`Cleanup run ${runId} changed state before finalisation`);
            console.error('[filesystem] AI cleanup finalisation lost running claim', { cleanupRunId: runId });
            captureException(error);
            [terminalRow] = await db.select().from(deviceFilesystemCleanupRuns).where(runScope).limit(1);
            if (!terminalRow) throw error;
          }
        });
      } catch (error) {
        captureException(error);
        finalizeFailed = true;
      }

      writeAuditEvent(requestLikeFromSnapshot({}), {
        orgId: access.device.orgId, actorId: auth.user.id, actorEmail: auth.user.email,
        action: 'device.filesystem.cleanup.execute', resourceType: 'device', resourceId: deviceId,
        resourceName: access.device.hostname, initiatedBy: 'ai',
        result: runStatus === 'executed' && !finalizeFailed && !terminalRow ? 'success' : 'failure',
        details: { cleanupRunId: runId, scanPath, selectedCount: dispatchedPaths.length,
          bytesReclaimed: outcome.bytesReclaimed, actions: outcome.actions },
      });

      const responseData = {
        cleanupRunId: runId,
        scanPath,
        snapshotId: plan.snapshotId,
        status: runStatus,
        bytesReclaimed: outcome.bytesReclaimed,
        selectedCount: dispatchedPaths.length,
        failedCount: counts.failed,
        counts,
        rejectedPaths: outcome.rejectedPaths,
        partial: outcome.partial,
        budgetMs: outcome.budgetMs,
        actions: outcome.actions,
      };
      if (terminalRow) {
        const recorded = terminalRow.executedActions as { actions?: unknown[] } | unknown[] | null;
        return JSON.stringify({ ...responseData, status: terminalRow.status, error: terminalRow.error,
          bytesReclaimed: Number(terminalRow.bytesReclaimed ?? 0), actions: Array.isArray(recorded) ? recorded : recorded?.actions ?? [] });
      }
      if (finalizeFailed || dispatchError) {
        return JSON.stringify({ error: finalizeFailed ? 'cleanup_finalize_failed' : 'cleanup_dispatch_failed',
          httpStatus: 500, data: { ...responseData, status: finalizeFailed ? 'running' : 'failed' } });
      }
      return JSON.stringify(responseData);
    }
  });

  // ============================================
  // system_cleanup - Tier 2 list (asks the device live), Tier 1 status,
  // Tier 3 run (spec §9.1) and cancel (#10161)
  // ============================================
  //
  // THIN on purpose. Every decision — the MIN_AGENT_VERSION gate, action-id
  // validation, the `device_filesystem_cleanup_runs` row, the queued command —
  // lives in services/systemCleanup.ts, shared verbatim with
  // POST /devices/:id/filesystem/system-cleanup/{list,run}. A second
  // implementation here is how the two lanes drift, and the destructive one is
  // the lane with no human watching it.

  registerTool({
    tier: 1 as AiToolTier, // Base tier; `run` escalates to 3 in guardrails
    domain: 'devices',
    searchHint: 'OS-native disk cleanup: Windows Disk Cleanup/DISM, macOS snapshots/brew, Linux package cache/journal',
    deviceArgs: ['deviceId'],
    // `list` waits up to 60 s for the device's catalog; queueing and polling
    // already open their own contexts (systemCleanup.ts), so only the reads
    // below needed one (#7918). `run` queues and returns; `status` reads.
    selfManagedDbContext: ['list'],
    definition: {
      name: 'system_cleanup',
      description: 'List, run, check or cancel OS-native cleaners (Windows Disk Cleanup/DISM, macOS snapshots/Homebrew, Linux cache/journal) beyond scanner reach. list is read-only; re-poll pending with commandId. run returns cleanupRunId; poll status until executed/failed, do not re-run. run and cancel need approval.',
      input_schema: {
        type: 'object' as const,
        properties: {
          deviceId: { type: 'string', description: 'The device UUID' },
          action: { type: 'string', enum: ['list', 'run', 'status', 'cancel'], description: 'list (read-only catalog), run (start selected actions; returns a cleanupRunId), status (read-only progress/result of a run), or cancel (end a running run)' },
          actionIds: { type: 'array', items: { type: 'string' }, description: 'Catalog action ids to run, from a prior list call (required for run)' },
          params: { type: 'object', description: 'Optional per-action parameters. journalVacuumBytes (67108864-4294967296) bounds journalctl --vacuum-size.' },
          cleanupRunId: { type: 'string', description: 'The cleanupRunId returned by run (required for status and cancel)' },
          commandId: { type: 'string', description: 'For list only: the commandId of a catalog request that answered "pending", to re-check it instead of starting a new one' },
        },
        required: ['deviceId', 'action'],
      },
    },
    handler: async (input, auth) => {
      const deviceId = input.deviceId as string;
      const action = input.action as 'list' | 'run' | 'status' | 'cancel';

      // Throws (never returns) when the surface minted no origin — an
      // unattributed destructive device command is refused, not degraded.
      const aiOrigin = requireAiOrigin(auth, 'system_cleanup');

      // `status` reads a run row and `cancel` fails one (its pending command is
      // exactly what an offline device has not claimed); neither needs it online.
      const access = await inToolDbPhase(auth, () => verifyDeviceAccess(deviceId, auth, action !== 'status' && action !== 'cancel'));
      if ('error' in access) return JSON.stringify({ error: access.error });

      const device = {
        id: access.device.id,
        orgId: access.device.orgId,
        agentVersion: access.device.agentVersion,
        status: access.device.status,
      };

      if (action === 'status') {
        const cleanupRunId = typeof input.cleanupRunId === 'string' ? input.cleanupRunId : '';
        if (!cleanupRunId) return JSON.stringify({ error: 'cleanupRunId is required for the status action' });
        // The SAME resolver the human poll route uses (lookup scoped to the
        // verified device, lazy stored-deadline timeout, persisted status):
        // the result handler decided executed/failed, nothing is re-derived
        // here, and no audit row is written for a read.
        const resolved = await resolveSystemCleanupRunStatus({ device: { id: device.id, orgId: device.orgId }, cleanupRunId });
        if (!resolved.ok) {
          return JSON.stringify(resolved.status === 409 ? systemCleanupAgentUpdateRequired() : { error: 'Cleanup run not found' });
        }
        const { run } = resolved;
        return JSON.stringify({
          cleanupRunId: run.cleanupRunId,
          commandId: run.commandId,
          status: run.status,
          freedBytes: run.freedBytes,
          actions: run.actions,
          volumes: run.volumes,
          requestedAt: run.requestedAt,
          deadlineAt: run.deadlineAt,
          ...(run.error ? { error: run.error } : {}),
        });
      }

      // Same probe-degrade as disk_cleanup above: an `ai_agent` principal's
      // auth.user.id is the agent's id, not a users row, and requested_by is an
      // FK onto users.id.
      const [userRow] = await inToolDbPhase(auth, () =>
        db.select({ id: users.id }).from(users).where(eq(users.id, auth.user.id)).limit(1));
      const requestedBy = userRow ? auth.user.id : null;
      // #5137: in their own chat, that person is re-checked when the device claims it.
      const requesterSession = auth.principal?.kind === 'user_session';
      const requesterScope = auth.scope === 'partner' ? 'partner' as const : undefined;
      // Tool catalog W04 (#5219), Decision 16: a flow is system automation
      // carrying its run — never 'ai_agent' (the fallback below for a
      // non-users actor) and never its synthetic attribution id.
      const flowActor = aiOrigin.kind === 'flow'
        ? aiOriginAuditActor(aiOrigin, { agentActorId: null, humanActorId: null })
        : null;
      const auditActor = flowActor
        ? { actorType: flowActor.actorType, actorId: flowActor.actorId, initiatedBy: flowActor.initiatedBy }
        : {
          actorType: requestedBy ? 'user' as const : 'ai_agent' as const,
          actorId: auth.user.id,
          actorEmail: auth.user.email,
          initiatedBy: 'ai' as const,
        };

      if (action === 'cancel') {
        const cleanupRunId = typeof input.cleanupRunId === 'string' ? input.cleanupRunId : '';
        if (!cleanupRunId) return JSON.stringify({ error: 'cleanupRunId is required for the cancel action' });
        // The SAME lookup + CAS the human cancel route uses
        // (POST …/run/:cleanupRunId/cancel), scoped to the verified device.
        const cancelled = await cancelSystemCleanupRun({ device: { id: device.id, orgId: device.orgId }, cleanupRunId });
        if (!cancelled.ok) {
          if (cancelled.status === 404) return JSON.stringify({ error: 'Cleanup run not found' });
          // Same F-4 lesson as run_in_progress below: a bare error next to a
          // status reads like success, so say plainly nothing was cancelled.
          // A re-read that still says `running` means the cancel lost its
          // CAS for some other reason; never call that "no longer running".
          return JSON.stringify({
            error: 'not_running',
            refused: true,
            cleanupRunId,
            status: cancelled.runStatus,
            note: cancelled.runStatus === 'running'
              ? 'Nothing was cancelled: the cancel did not take effect and the run still reads running. Check status before trying again.'
              : `Nothing was cancelled: this run is no longer running (status ${cancelled.runStatus}).`,
          });
        }
        void createAuditLogAsync({
          orgId: device.orgId,
          ...auditActor,
          action: 'device.filesystem.system_cleanup.cancel',
          resourceType: 'device',
          resourceId: device.id,
          resourceName: access.device.hostname,
          details: {
            cleanupRunId,
            commandId: cancelled.commandId,
            commandCancelled: cancelled.commandCancelled,
            surface: 'ai_tool',
            ...(flowActor ? flowActor.originDetails : {}),
          },
          result: 'success',
        }).catch((auditError: unknown) => {
          console.error('[system_cleanup] cancel audit write failed (non-fatal)', { deviceId: device.id, error: auditError });
        });
        // Only a command the device had not claimed is actually stopped. A
        // claimed one keeps running on the device, so do not say "cancelled"
        // for it (#10161 review): the cleaner may still delete files.
        if (cancelled.commandCancelled) {
          return JSON.stringify({
            cleanupRunId,
            status: 'failed',
            cancelled: true,
            commandCancelled: true,
            note: 'Cancelled before the device started it: no cleaner ran.',
          });
        }
        return JSON.stringify({
          cleanupRunId,
          status: 'failed',
          cancelled: false,
          runMarkedFailed: true,
          commandCancelled: false,
          note: 'The device had already started this run, so it could not be stopped. The run is marked failed, but the cleaner may still finish and free space; its result is recorded on the run without changing this status.',
        });
      }

      if (action === 'list') {
        // A re-check of a catalog request that answered `pending` earlier:
        // the same command, verified against THIS device and the list type
        // (device_commands is RLS-free — the predicates are the isolation).
        const priorCommandId = typeof input.commandId === 'string' && input.commandId ? input.commandId : null;
        let commandId = priorCommandId;
        if (!commandId) {
          const queued = await queueSystemCleanupList({ device, requestedBy, aiOrigin, requesterSession, requesterScope });
          if (!queued.ok) {
            return JSON.stringify(queued.error === 'agent_update_required' ? systemCleanupAgentUpdateRequired() : { error: queued.error });
          }
          commandId = queued.commandId;
        }
        const awaited = await awaitSystemCleanupResult(
          { commandId, deviceId: device.id, orgId: device.orgId, type: CommandTypes.SYSTEM_CLEANUP_LIST },
          SYSTEM_CLEANUP_LIST_WAIT_MS,
        );
        if (awaited.status === 'timeout') {
          return JSON.stringify({
            status: 'pending',
            commandId,
            note: 'The device has not answered yet. Call list again with this commandId to re-check; do not start a new one.',
          });
        }
        if (awaited.status !== 'completed') {
          return JSON.stringify(
            awaited.error === 'agent_update_required'
              ? systemCleanupAgentUpdateRequired()
              : { error: awaited.error ?? 'system cleanup catalog failed' },
          );
        }
        // NOT an empty catalogue on an unreadable payload: "this device has no
        // cleanup actions" is indistinguishable from the truth (spec defect 5).
        const catalog = parseAgentJson(systemCleanupCatalogSchema, JSON.stringify(awaited.result));
        if (!catalog) return JSON.stringify({ error: 'The agent returned an unreadable cleanup catalog' });
        return JSON.stringify({ status: 'completed', commandId, catalog });
      }

      const actionIds = Array.isArray(input.actionIds)
        ? input.actionIds.filter((v): v is string => typeof v === 'string' && v.length > 0)
        : [];
      if (actionIds.length === 0) {
        return JSON.stringify({ error: 'actionIds are required for the run action' });
      }
      const params = (input.params ?? undefined) as { journalVacuumBytes?: number } | undefined;

      const started = await startSystemCleanupRun({ device, requestedBy, actionIds, params, aiOrigin, requesterSession, requesterScope });
      if (!started.ok) {
        if (started.error === 'agent_update_required') return JSON.stringify(systemCleanupAgentUpdateRequired());
        if (started.status === 409 && started.error === 'run_in_progress') {
          // #6485 F-4: a bare `{error, cleanupRunId}` reads like a success
          // payload (there IS a run id), and the model narrated an R8 lab run
          // as "approved and is now running". `refused: true` plus a sentence
          // that says what to do instead removes the ambiguity.
          return JSON.stringify({
            error: 'run_in_progress',
            refused: true,
            cleanupRunId: started.cleanupRunId,
            note: 'This run was refused: another system cleanup run is already in progress on this device. Do not start another run. Poll action "status" with the existing cleanupRunId instead.',
          });
        }
        return JSON.stringify({ error: started.error });
      }

      // Spec §10 item 9: the run is audited from this lane too — ONCE, at
      // dispatch. This row records that an AI surface asked for it; the agent
      // result handler owns completion (the measured
      // device.filesystem.system_cleanup.run row with bytes and per-action
      // status) for every path, AI or human.
      void createAuditLogAsync({
        orgId: device.orgId,
        ...auditActor,
        action: 'device.filesystem.system_cleanup.run',
        resourceType: 'device',
        resourceId: device.id,
        resourceName: access.device.hostname,
        details: {
          cleanupRunId: started.cleanupRunId,
          commandId: started.commandId,
          actionIds,
          surface: 'ai_tool',
          status: 'running',
          deadlineAt: started.deadlineAt,
          ...(flowActor ? flowActor.originDetails : {}),
        },
        result: 'success',
      }).catch((auditError: unknown) => {
        console.error('[system_cleanup] audit write failed (non-fatal)', { deviceId: device.id, error: auditError });
      });

      // Return IMMEDIATELY (W05 review F1). A run can take hours (DISM's cap
      // alone is 90 min) and the SDK holds a per-tool DB context for the
      // whole call, so waiting here pinned a pooled connection for the
      // length of the run (#1105 class). The run row carries the stored
      // deadline; `status` applies the shared lazy timeout to it.
      return JSON.stringify({
        status: 'running',
        cleanupRunId: started.cleanupRunId,
        commandId: started.commandId,
        deviceId: device.id,
        actionIds,
        deadlineAt: started.deadlineAt,
        note: 'Poll with action "status" and this cleanupRunId until it reports executed or failed. Do not call run again.',
      });
    },
  });
}
