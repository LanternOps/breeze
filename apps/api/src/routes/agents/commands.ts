import { Hono, type MiddlewareHandler } from 'hono';
import { zValidator } from '../../lib/validation';
import { z } from 'zod';
import { and, eq, getTableColumns } from 'drizzle-orm';
import { db, runAfterDbContextCommit, runOutsideDbContext, withDbTransaction, withSystemDbAccessContext } from '../../db';
// Type only: the registry itself is imported dynamically below.
import type { CommandResultAfterCommit } from '../../services/commandResultHandlers';
import { dbWriteExpectingRows } from '../../db/dbWriteExpectingRows';
import { commandCasPriorStatusTags } from '../../services/commandCasDiagnostics';
import { deviceCommands } from '../../db/schema';
import type { AgentAuthContext } from '../../middleware/agentAuth';
import { writeAuditEvent } from '../../services/auditEvents';
import {
  commandResultSchema,
  MAX_AGENT_COMMAND_ID_LENGTH,
  securityCommandTypes,
  filesystemAnalysisCommandType,
  sensitiveDataCommandTypes,
  uuidRegex
} from './schemas';
import {
  handleSecurityCommandResult,
  handleFilesystemAnalysisCommandResult,
  handleSensitiveDataCommandResult,
  handleSoftwareRemediationCommandResult,
  handleCisCommandResult,
} from './helpers';
import { captureException } from '../../services/sentry';
import { ingestRestorePointOutcome } from '../../services/restorePointIngest';
import { markCommandResultProcessingFailed } from '../../services/commandResultProcessingFailure';
import { CommandTypes } from '../../services/commandQueue';
import {
  DEVICE_UNINSTALL_HANDOFF_RETRIES,
  lockDeviceForUninstallResult,
  redeliverFailedDeviceRemoveUninstall,
} from '../../services/deviceUninstallDrain';
import { lockDeviceForAuditApplyResult } from '../../services/auditApplyResultLock';
import { AGENT_SESSION_HEADER } from '@breeze/shared';
import { parseAgentSessionHeader } from '../../services/commandDeliveryRecord';
import { claimPendingCommandsForDevice } from '../../services/commandDispatch';
import { prepareClaimedCommandsForDelivery } from '../../services/commandDelivery';
import { redactResultAgainstCommandSecrets } from '../../services/commandSecretRedaction';
import { terminalPayloadErasureSet } from '../../services/sensitiveCommandPayload';
import { applyCommandAutomationTerminal } from '../../services/automationTerminalEvidence';
import { applyVaultSyncCommandResult } from '../../services/vaultSyncPersistence';
import { processBackupVerificationResult } from '../backup/verificationService';
import { updateRestoreJobByCommandId } from '../../services/restoreResultPersistence';
import { detectResultValidationFamily, validateCriticalCommandResult, DR_COMMAND_TYPES } from '../../services/agentCommandResultValidation';
import { redactAgentResultErrorFields } from '../../services/secretRedaction';
import { buildStoredCommandResult } from '../../services/storedCommandResult';
import { withStructuredAgentResult } from '../../services/agentStructuredResult';
import {
  reconcileSoftwareInstallResult,
} from '../../services/softwareDeploymentResult';
import { deploymentIdOfInstall, lockInstallRowOfCommand, type InstallRowLock } from '../../services/softwareInstallRowLock';
import { policyWindowRowOf } from '../../services/softwareDeploymentWaiting';
import { retryOnTransientLockError } from '../../utils/pgErrors';

import {
  ACCEPTED_COMMAND_RESULT_STATUSES,
  BACKUP_QUEUE_ACK_RESULT_STATUS,
  commandAcceptsAgentResult,
  commandAcceptsAgentResultCondition,
} from '../../services/commandResultAcceptance';
import { commandIncarnationIsCurrentCondition, commandStampMatchesCaller } from '../../services/commandIncarnation';
import { QUEUED_BACKUP_WORKLOAD_COMMAND_TYPES } from '../../services/commandTypes';
import { applyBackupCommandAck, tryParseBackupResultPayload, isBackupQueuedAck, isBackupStartedAck } from '../../services/backupProgress';
import {
  pamAgentResultV2Schema,
  toV1PamResultClassification,
  type PamActuationResultClassificationV1,
} from '../../services/pamActuationResult';
import { consumePamReconciliationRateLimit } from '../../services/pamReconciliationRateLimit';

export type PamResultAcknowledgement = {
  protocolVersion: 1;
  classification: PamActuationResultClassificationV1;
};

export const commandsRoutes = new Hono();

/**
 * #3097 — registry-backed command types this route dispatches to the shared
 * handlers in `services/commandResultHandlers.ts`.
 *
 * Those handlers used to live inside `agentWs.ts` and were only ever reachable
 * over the websocket, so a result submitted over HTTP silently skipped them.
 * For `script` that meant `script_executions` was never updated: measured on a
 * live instance, 394 of 1070 executions (37%) carried a `timeout` status that
 * did not match reality, 89 of them having completed successfully with output
 * sitting in `device_commands.result`.
 *
 * This set is deliberately NOT the whole registry. Thirteen of its eighteen
 * keys already have an equivalent inline block further down this handler
 * (backup_verify, backup_test_restore, backup_restore, bmr_recover,
 * vm_restore_from_backup, vm_instant_boot, vault_sync, sensitive_data_scan,
 * encrypt_file, secure_delete_file, quarantine_file, cis_benchmark,
 * apply_cis_remediation) — dispatching those here as well would run each of
 * them twice. Only the five the HTTP path never handled at all are listed.
 *
 * Converging the overlapping thirteen onto the registry is left as follow-up
 * rather than folded in here: the CIS and sensitive-data handlers forward the
 * *derived* stdout while this route's inline blocks forward `normalizedData`
 * verbatim, so replacing them would change what those two post-processors
 * receive — a behaviour change beyond this PR's one intentional one.
 */
const REGISTRY_DISPATCHED_COMMAND_TYPES = new Set([
  'wake_on_lan',
  // Vendor updates (#11065): both transports reach the same handler.
  'oem_update_run',
  'oem_update_release',
  'oem_observe',
  // Disk Cleanup v2 W04. Listed here because this route has NO inline block
  // for it — the handler is registry-only precisely so both transports run
  // exactly the same code.
  'system_cleanup_run',
  'file_delete',
  'network_discovery',
  'network_discovery_guarded',
  'hyperv_backup',
  'mssql_backup',
  // #6974: closes the restore job. Not in the inline restore branch below.
  'hyperv_restore',
  'mssql_restore',
  'snmp_poll',
  'script',
  // #3525: the agent's script_cancel ack is the ONLY evidence that lets an
  // execution terminalise as `cancelled`. Omitting it here drops that evidence
  // on the HTTP-polling transport specifically, leaving the row stuck in
  // `cancelling` until a sweep gives up on it.
  'script_cancel',
  'peripheral_policy_sync_v2',
  'pam_apply_v2',
  'pam_cleanup_v2',
  // W05a: the handler both closes the restore job AND applies the terminal
  // status to the bare_metal_recoveries row, so it is dispatched here rather
  // than through the inline restore branch below (which would only do the
  // first half and, if listed in both, do it twice).
  'bare_metal_rebuild',
  // #8385: a vault configuration the helper could not apply is recorded on
  // the vault. Registry-only, like system_cleanup_run.
  'vault_configure',
  // #6354 W02: caller verification. Registry-only so both transports apply
  // the human's answer through the same leaf handler.
  'caller_verify',
  // #8742 W02: endpoint-message delivery state follows the notify_user result.
  'notify_user',
  'retract_message',
  // #8743 W03: conversation / message state follows the chat command results.
  'chat_open',
  'chat_message',
  // #9662: the incident action follows the execute_containment result.
  // Registry-only, so both transports apply the same leaf handler.
  'execute_containment',
  'release_containment',
  // #14401: the collected policy, and the collection that verifies an applied
  // baseline, whichever transport settles the command.
  'collect_audit_policy',
  'apply_audit_policy_baseline',
  // #14129 (plan P6): patch installs and their outcomes. This route has no
  // inline block for any of the three, so HTTP-polling agents never finalized
  // a patch job device or reported an outcome.
  'install_patches',
  'verify_packages',
  'repair_package',
]);

const PAM_COMMAND_TYPES = new Set(['pam_apply_v2', 'pam_cleanup_v2']);

function commandResultToStdout(data: z.infer<typeof commandResultSchema>): string | undefined {
  return data.stdout ??
    (data.result !== undefined ? JSON.stringify(data.result) : undefined);
}

function normalizeCriticalResultIfNeeded(
  commandType: string,
  commandId: string,
  data: z.infer<typeof commandResultSchema>,
  commandPayload?: unknown
) {
  if (!detectResultValidationFamily(commandType)) {
    return {
      normalizedData: data,
      stdout: commandResultToStdout(data),
      validationError: null as string | null,
    };
  }

  try {
    const validated = validateCriticalCommandResult(commandType, {
      commandId,
      status: data.status,
      exitCode: data.exitCode,
      stdout: data.stdout,
      stderr: data.stderr,
      durationMs: data.durationMs,
      error: data.error,
      result: data.result,
    }, { commandPayload });

    if (!validated) {
      return {
        normalizedData: data,
        stdout: commandResultToStdout(data),
        validationError: null as string | null,
      };
    }

    const stdout = validated.normalizedStdout ?? data.stdout;
    return {
      normalizedData: {
        ...data,
        stdout,
        result: validated.structuredResult,
      },
      stdout,
      validationError: null as string | null,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'unknown validation error';
    return {
      normalizedData: {
        ...data,
        status: 'failed' as const,
        error: `Rejected malformed ${commandType} result: ${message}`,
      },
      stdout: commandResultToStdout(data),
      validationError: `Rejected malformed ${commandType} result: ${message}`,
    };
  }
}

const commandResultParamSchema = z.object({
  id: z.string().min(1),
  commandId: z.string().min(1).max(MAX_AGENT_COMMAND_ID_LENGTH),
});

commandsRoutes.get('/:id/commands', async (c) => {
  const agent = c.get('agent') as AgentAuthContext | undefined;

  if (!agent?.deviceId) {
    return c.json({ error: 'Agent context not found' }, 401);
  }

  // #2414 — decrypt just-in-time; a command whose payload fails decryption is
  // released back to `pending` (not stranded as `sent`) while its siblings
  // still deliver.
  //
  // Both the claim AND the delivery pass run inside the SAME system context.
  // This route is self-managed-context (agentAuth leaves no ambient context
  // behind on the REST paths), and since #3409 PR4c-2 the delivery pass is no
  // longer pure CPU: `prepareClaimedCommandsForDelivery` first runs the
  // secret-delivery claim gate, which reads `devices` (RLS-scoped) and drives
  // offending `device_commands` / `script_executions` rows terminal. Called
  // outside the closure those would be contextless bare-pool queries (#1375).
  // Unlike the heartbeat there is no capability report on this path, so the
  // gate reads the stored column.
  const agentSessionId = parseAgentSessionHeader(c.req.header(AGENT_SESSION_HEADER));
  const deliverableCommands = await runOutsideDbContext(() =>
    withSystemDbAccessContext(async () => {
      const commands = await claimPendingCommandsForDevice(
        { deviceId: agent.deviceId, agentId: agent.agentId, installIncarnation: agent.installIncarnation, agentSessionId },
        10,
        agent.role,
        // #2774 / #3986 — drain narrowing (tenant offboarding OR device
        // remove). Derived ONCE in agentAuthMiddleware; `undefined` here means
        // "not draining, claim anything", which is also this parameter's
        // default — so read the context value, never restate the literal.
        agent.claimTypeAllowlist
      );
      return prepareClaimedCommandsForDelivery(commands);
    })
  );

  return c.json({ commands: deliverableCommands });
});

// Results for ids with no device_commands row (non-UUID: WebSocket-direct
// commands such as Network Proxy `http-req-…`, which older agents also POST
// here once per proxied request, #11464) are answered from the id alone,
// BEFORE the body validator, so a no-op never pays for parsing a result body
// of up to the route's size limit. A draining agent is refused for them (it may
// only report persisted, allowlist-checkable commands; #2774 / #3986). No
// database access happens on this path, which agentAuthMiddleware relies on
// when it skips the request-long transaction for `http-req-…` results.
const answerRowlessCommandResult: MiddlewareHandler = async (c, next) => {
  const commandId = c.req.param('commandId') ?? '';
  if (uuidRegex.test(commandId)) return next();
  const agent = c.get('agent') as AgentAuthContext | undefined;
  if (!agent?.deviceId) return c.json({ error: 'Agent context not found' }, 401);
  if (agent.claimTypeAllowlist) return c.json({ error: 'drain_restricted' }, 403);
  return c.json({ success: true });
};

// #2774 / #3986 — drain narrowing for the result endpoint below. This prose
// lives ABOVE the route declaration on purpose: the site-scope route scanner
// (apps/api/src/__tests__/helpers/routeScan.ts) reads a fixed
// HANDLER_SLICE_BYTES window from the route declaration, comments included, and
// a handler whose device-table condition falls past that window silently reads
// as "touches no device data" — dropping it out of the scan and marking its
// SITE_SCOPE_INPUT_EXEMPT entry stale. Keeping the explanation outside the
// window keeps the handler visible to the scanner. See #4019.
//
// The endpoint accepts results ONLY for the command types the claim allowlist
// permits while the agent sits on a narrowed drain surface.
// Draining agents may only report results for persisted, UUID-keyed commands
// whose type can be checked against their claim allowlist.
commandsRoutes.post(
  '/:id/commands/:commandId/result',
  zValidator('param', commandResultParamSchema),
  answerRowlessCommandResult,
  zValidator('json', commandResultSchema),
  async (c) => {
    const { id: agentId, commandId } = c.req.valid('param');
    const data = c.req.valid('json');
    const agent = c.get('agent') as AgentAuthContext | undefined;

    if (!agent?.deviceId) {
      return c.json({ error: 'Agent context not found' }, 401);
    }

    const deviceId = agent.deviceId;

    // Non-UUID (rowless) ids were answered by answerRowlessCommandResult.
    const drainClaimAllowlist = agent.claimTypeAllowlist;

    // Query device_commands OUTSIDE the agentAuth transaction.
    // device_commands has no RLS; querying via the pool (auto-commit)
    // guarantees visibility of recently committed rows.
    //
    // The READ deliberately stays on the bare pool while the write below takes
    // an explicit system context. Only insert/update/delete are instrumented by
    // the contextless-write guard (CONTEXTLESS_WRITE_GUARD_METHODS, db/index.ts),
    // and a bare-pool read of an RLS-free table returns the same rows a
    // system-context read would — so wrapping it would buy nothing and cost a
    // full BEGIN + set_config×6 + COMMIT round-trip on a hot agent path we are
    // actively trying to keep off the connection pool (#1105). If
    // device_commands ever gains an RLS policy, this read becomes a silent
    // 0-row no-op and MUST move into withSystemDbAccessContext — same caveat as
    // services/commandDispatch.ts.
    //
    // #8318: `incarnationCurrent` is read in the same statement — is the row
    // stamped for the device's CURRENT install incarnation? (A SECURITY
    // DEFINER resolver, so it answers on this contextless read.)
    const [command] = await runOutsideDbContext(() =>
      db
        .select({
          ...getTableColumns(deviceCommands),
          incarnationCurrent: commandIncarnationIsCurrentCondition(),
        })
        .from(deviceCommands)
        .where(
          and(
            eq(deviceCommands.id, commandId),
            eq(deviceCommands.deviceId, deviceId)
          )
        )
        .limit(1)
    );

    if (!command) {
      return c.json({ error: 'Command not found' }, 404);
    }

    // The type half of the drain narrowing (the id-shape half ran above). The
    // claim allowlist already stops a draining agent from being HANDED anything
    // but `self_uninstall`, but a row it claimed before the drain started — or
    // one pushed over some other path — must not be ackable either: the result
    // handlers below are a large fan-out (security findings, filesystem
    // analysis, vault sync, backup verification, restore jobs, CIS, software
    // remediation) that all write tenant data.
    if (drainClaimAllowlist && !drainClaimAllowlist.includes(command.type)) {
      return c.json({ error: 'drain_restricted' }, 403);
    }

    const commandTargetRole = command.targetRole === 'watchdog' ? 'watchdog' : 'agent';
    if (commandTargetRole !== agent.role) {
      return c.json({ error: 'Command role mismatch' }, 403);
    }

    // #8318 §5.2: work queued for an EARLIER install incarnation of this
    // device. Nothing about it is recorded — not the result, not a late
    // caller-verification receipt, not cleanup evidence, not PAM evidence —
    // and it is acknowledged like any other result the server no longer
    // wants, so a replaying outbox stops. The terminal CAS below carries the
    // same check in SQL (commandAcceptsAgentResultCondition); this answers
    // before any of the branches that bypass it. Compared with `=== false`
    // because the column is always a boolean from the database.
    //
    // §6.4, the caller half: a row stamped for a LATER incarnation than the
    // one this request authenticated under (enqueued after a reattach confirm
    // the request predates) is refused the same way.
    if (
      command.incarnationCurrent === false
      || !commandStampMatchesCaller(command.deviceIncarnation, agent.installIncarnation)
    ) {
      if (PAM_COMMAND_TYPES.has(command.type)) {
        return c.json<PamResultAcknowledgement>({ protocolVersion: 1, classification: 'stale' });
      }
      return c.json({ success: true });
    }

    // Supplemental PAM evidence for every terminal command state, including a
    // server-side timeout, enters only the frozen PAM result transaction. It
    // must never use #3607's timeout exception to rewrite the command row.
    const isTerminalPamCommand = PAM_COMMAND_TYPES.has(command.type)
      && !(ACCEPTED_COMMAND_RESULT_STATUSES as readonly string[]).includes(command.status);
    const parsedTerminalPamResult = isTerminalPamCommand
      ? pamAgentResultV2Schema.safeParse(data.result)
      : null;
    if (parsedTerminalPamResult?.success) {
      const rate = await consumePamReconciliationRateLimit(deviceId);
      if (!rate.allowed) {
        return c.json({
          error: 'Rate limit exceeded',
          resetAt: rate.resetAt.toISOString(),
        }, 429);
      }

      const { commandResultHandlers } = await import('../../services/commandResultHandlers');
      const handler = commandResultHandlers[command.type];
      if (!handler) {
        throw new Error(`Missing PAM result handler for ${command.type}`);
      }
      const outcome = await handler({
        agentId: agent.agentId ?? agentId,
        command,
        commandId,
        result: { ...data, result: parsedTerminalPamResult.data },
        resolvedDeviceId: command.deviceId,
        stdout: commandResultToStdout({ ...data, result: parsedTerminalPamResult.data }),
      });
      if (!outcome || outcome.kind !== 'pam') {
        throw new Error(`PAM result handler returned no acknowledgement for ${command.type}`);
      }
      return c.json<PamResultAcknowledgement>({
        protocolVersion: 1,
        classification: toV1PamResultClassification(outcome.classification),
      });
    }
    if (isTerminalPamCommand) {
      return c.json({ success: true });
    }

    // #3607: a row terminalized by a SERVER-SIDE timeout (`result.status ===
    // 'timeout'`, written by the wait deadline in commandQueue or by the stale
    // reaper) remains acceptable for non-PAM commands. Every other terminal
    // result preserves the historical short circuit.
    const acceptsResult = commandAcceptsAgentResult(command.status, command.result, command.type);

    // Caller verification (#6354 W02): "This is not me" must survive a
    // command that is already terminal. The row was authorized above (this
    // device, agent role); the receipt is merged into it without reopening
    // it, and the decision runs in the same savepoint — a failure rolls both
    // back and the agent's retry re-applies it.
    if (!acceptsResult && command.type === 'caller_verify') {
      const late = await import('../../services/callerVerification/workstationResult');
      const lateStdout = commandResultToStdout(data);
      if (late.isCallerNotMe(lateStdout, data.result)) {
        await withDbTransaction(async () => {
          const recorded = await late.persistCallerNotMeReceipt({
            commandId, deviceId: command.deviceId, stdout: lateStdout, result: data.result,
          });
          if (!recorded) {
            console.warn(`[agents] late caller rejection for command ${commandId} could not be recorded; ignored`);
          } else {
            await late.handleCallerVerifyResult({
              agentId: agent.agentId ?? agentId, command, commandId, result: data,
              resolvedDeviceId: command.deviceId, stdout: lateStdout,
            });
          }
        });
      }
      return c.json({ success: true });
    }

    if (!acceptsResult && command.type !== 'file_delete' && command.type !== 'system_cleanup_run') {
      return c.json({ success: true });
    }

    const {
      normalizedData: rawNormalizedData,
      stdout: rawStdout,
      validationError,
    } = normalizeCriticalResultIfNeeded(command.type, commandId, data, command.payload);

    // #2434 chokepoint (REST twin of agentWs.processCommandResult): redact
    // agent-supplied error/stderr ONCE before the device_commands write and
    // the per-type post-processing handlers (security, CIS, sensitive-data,
    // backup verification, restore, vault sync) so every persisted surface
    // receives redacted text. stdout stays raw here (structured-JSON parsers
    // + capture_pprof artifacts); persisted stdout is redacted per-site.
    const heuristicallyRedacted = redactAgentResultErrorFields(rawNormalizedData);

    // #3409 PR4a — REST twin of the WS exact-value pass: redact against the
    // secrets THIS command carried, before the device_commands write below and
    // before the per-type handlers persist anything. Unlike the heuristic above
    // this DOES touch stdout, because a script that echoes a credential is
    // exactly the case it exists for. Live since PR4c-2: scriptDispatch sets
    // `secretEnv` for `tenantSecret` parameters, so a script command can carry
    // a sealed envelope whose values this pass strips from both bindings.
    const { result: redactedData, stdout } = redactResultAgainstCommandSecrets(
      { id: commandId, type: command.type, deviceId, payload: command.payload },
      heuristicallyRedacted,
      rawStdout,
    );
    // The agent parses its output into `result` only for the websocket. Done
    // here for the commands that need it, so both transports hand the per-type
    // handlers the same result.
    const normalizedData = withStructuredAgentResult(command.type, redactedData, stdout);

    // Cleanup evidence can arrive after cancellation or a terminal result.
    // Authorize using the stored command above and redact before persisting;
    // this supplements the run without reopening the command.
    const recordSupplementalCleanup = async () => {
      const payload = command.payload as { cleanupRunId?: unknown; runId?: unknown } | null;
      const runId = command.type === 'system_cleanup_run' ? payload?.runId : payload?.cleanupRunId;
      if (!['file_delete', 'system_cleanup_run'].includes(command.type) || typeof runId !== 'string' || !runId) return;
      const { commandResultHandlers } = await import('../../services/commandResultHandlers');
      await commandResultHandlers[command.type]!({
        agentId: agent.agentId ?? agentId, command, commandId, result: normalizedData,
        resolvedDeviceId: command.deviceId, stdout,
      });
    };
    if (!acceptsResult) {
      await recordSupplementalCleanup();
      return c.json({ success: true });
    }

    // D20-D (REST twin of agentWs.ts processCommandResult): mssql_backup and
    // hyperv_backup's FIRST reply can be a non-terminal queue-admission/
    // started ack rather than the real outcome. Detected the same way the
    // WS twin and the backup_run orphaned-result branch already do
    // (tryParseBackupResultPayload + isBackupQueuedAck/isBackupStartedAck).
    const isQueuedBackupWorkload = QUEUED_BACKUP_WORKLOAD_COMMAND_TYPES.includes(
      command.type as (typeof QUEUED_BACKUP_WORKLOAD_COMMAND_TYPES)[number],
    );
    const isBackupAck =
      isQueuedBackupWorkload &&
      (() => {
        const parsed = tryParseBackupResultPayload(normalizedData.result, stdout);
        return isBackupQueuedAck(parsed) || isBackupStartedAck(parsed);
      })();

    // #3530 — the terminal compare-and-set and the per-type persistence now run
    // in ONE savepoint (withDbTransaction) on the request transaction that
    // agentAuthMiddleware already holds open for this route (org-scoped; this
    // path is not one of SELF_MANAGED_DB_CONTEXT_ACTIONS). Previously the CAS
    // committed in its own system transaction first and every persistence
    // failure below was caught and answered `{success:true}`, so the history
    // said "completed" while the feature record was missing and the row
    // refused any resubmission. Now a persistence failure rolls back to the
    // savepoint — CAS included — the row is parked as a reopenable
    // `result_processing_failed`, and the agent gets a 500.
    //
    // The CAS moved off `runOutsideDbContext + withSystemDbAccessContext`:
    // device_commands has no RLS (intentionally system-scoped), so the org
    // request context changes nothing about what the write can touch, and it is
    // still an explicit context (#1375). READ COMMITTED re-evaluates the
    // predicate against the latest committed row, so the CAS semantics are
    // unchanged; a concurrent duplicate simply waits on the row lock and then
    // matches 0 rows. Holding that lock for the rest of the request is safe: no
    // handler writes this row on a separate connection (swept for #3530).
    //
    // BREEZE-X: the 0-row branch gets its own `cas_label` and the same
    // `prior_status` tag as the WS twin, so a cross-transport race can be
    // confirmed from either side. It should be RARER than the WS twin because
    // the terminal pre-read above usually short-circuits first — which is
    // itself a useful signal.
    const terminalCompletedAt = new Date();
    const storedCommandResult = buildStoredCommandResult(command.type, normalizedData, stdout, command.payload);
    const commandPayload =
      command.payload && typeof command.payload === 'object' && !Array.isArray(command.payload)
        ? command.payload as Record<string, unknown>
        : {};
    const drExecutionId =
      DR_COMMAND_TYPES.has(command.type) && typeof commandPayload.drExecutionId === 'string'
        ? commandPayload.drExecutionId
        : null;
    let pamAcknowledgement: PamResultAcknowledgement | undefined;
    // #12502, #14401: work a handler owes once the request transaction commits.
    let afterCommit: CommandResultAfterCommit | undefined;
    let installRow: InstallRowLock | undefined;

    let finalized: 'stale' | 'queue_ack' | 'rejected' | 'recorded';
    try {
      const finalize = (): Promise<typeof finalized> => withDbTransaction(async () => {
        // An install's result row before its command, as every path takes them
        // (softwareInstallRowLock.ts).
        if (deploymentIdOfInstall(command) !== null) installRow = await lockInstallRowOfCommand(db, commandId);
        // #12714: a failed self_uninstall may be re-delivered below, which
        // reads the devices row under lock. Take that lock BEFORE the CAS,
        // in the order restore uses (devices, then the command row).
        if (command.type === CommandTypes.SELF_UNINSTALL && normalizedData.status !== 'completed') {
          await lockDeviceForUninstallResult(db, command.deviceId);
        }
        await lockDeviceForAuditApplyResult(command, normalizedData.status);
        let updated: unknown;
        const updatedRows = await dbWriteExpectingRows(
          'device_commands.rest_result_terminal_cas',
          async () => {
            const query = db
              .update(deviceCommands)
              .set({
                status: normalizedData.status === 'completed' ? 'completed' : 'failed',
                completedAt: terminalCompletedAt,
                // D20-D: a queue-ack stays 'completed' at the top level (the
                // caller — e.g. a HTTP-polling agent's dispatch loop — must
                // still see it as delivered) but the STORED result.status is
                // overridden to the marker so commandAcceptsAgentResultCondition
                // reopens the row for the real terminal result later.
                result: isBackupAck
                  ? { ...storedCommandResult, status: BACKUP_QUEUE_ACK_RESULT_STATUS }
                  : storedCommandResult,
                // Credentials ride the payload for some command types (FileVault
                // rotation, and the #3409 script secret envelope); strip them
                // once the command is terminal. Shared with the ten other
                // terminal writers that previously retained them.
                ...terminalPayloadErasureSet(),
              })
              .where(and(
                eq(deviceCommands.id, commandId),
                eq(deviceCommands.deviceId, deviceId),
                eq(deviceCommands.targetRole, agent.role),
                commandAcceptsAgentResultCondition(agent)
              )) as any;

            updated = typeof query.returning === 'function'
              ? await query.returning({ id: deviceCommands.id })
              : await query;

            return Array.isArray(updated) ? updated : [];
          },
          () => commandCasPriorStatusTags(commandId)
        );

        if (updated === undefined) {
          console.warn(`[agents] command result update returned undefined for ${commandId} — treating as failed update`);
        }
        if (updatedRows.length === 0) return 'stale';

        if (isBackupAck) {
          // D20-D: non-terminal signal — no applyCommandAutomationTerminal, no
          // per-type handler dispatch. Without this guard,
          // handleProviderBackedBackupResult would parse {"queued":true}/
          // {"started":true} against the all-optional backupCommandResultSchema,
          // "succeed" vacuously, and mark the backup_jobs row completed with no
          // snapshot at all — a false-positive this fix would otherwise
          // introduce now that the command payload carries jobId (D20-E).
          return 'queue_ack';
        }

        if (validationError) return 'rejected';

        // Per-type persistence. Every failure PROPAGATES (#3530) — the
        // catch below turns it into a rollback + park + 500. Genuinely
        // best-effort follow-ups (DR reconcile enqueue, topology telemetry)
        // run after the savepoint.
        if (
          command.type === securityCommandTypes.collectStatus ||
          command.type === securityCommandTypes.scan ||
          command.type === securityCommandTypes.quarantine ||
          command.type === securityCommandTypes.remove ||
          command.type === securityCommandTypes.restore
        ) {
          await handleSecurityCommandResult(command, normalizedData);
        }

        if (command.type === filesystemAnalysisCommandType) {
          const owed = await handleFilesystemAnalysisCommandResult(command, normalizedData, agent.orgId, agent.agentId ?? agentId);
          if (owed) afterCommit = owed;
        }

        if (
          command.type === sensitiveDataCommandTypes.scan ||
          command.type === sensitiveDataCommandTypes.encrypt ||
          command.type === sensitiveDataCommandTypes.secureDelete ||
          command.type === sensitiveDataCommandTypes.quarantine
        ) {
          await handleSensitiveDataCommandResult(command, normalizedData);
        }

        // Software-install results carry the persisted command UUID. Reconcile
        // deployment_results using the authenticated device and the
        // server-written deploymentId/retryCount payload. The helper's
        // pending-status and attempt guards make replays and retry-superseded
        // results a no-op.
        if (command.type === 'software_install') {
          // #5128: shared with the websocket transport so the two cannot drift.
          await reconcileSoftwareInstallResult(command, deviceId, normalizedData, installRow);
        }

        if (command.type === 'software_uninstall') {
          await handleSoftwareRemediationCommandResult(command, normalizedData);
        }

        if (command.type === 'cis_benchmark' || command.type === 'apply_cis_remediation') {
          await handleCisCommandResult(command, normalizedData);
        }

        if (command.type === 'backup_verify' || command.type === 'backup_test_restore') {
          await processBackupVerificationResult(commandId, {
            status: normalizedData.status,
            stdout,
            error: normalizedData.error,
            errorCode: normalizedData.errorCode,
          });
        }

        if (
          command.type === 'backup_restore' ||
          command.type === 'bmr_recover' ||
          command.type === 'vm_restore_from_backup' ||
          command.type === 'vm_instant_boot'
        ) {
          await updateRestoreJobByCommandId({
            commandId,
            deviceId: command.deviceId,
            commandType: command.type,
            result: normalizedData,
          });
        }

        if (command.type === CommandTypes.VAULT_SYNC) {
          await applyVaultSyncCommandResult({
            deviceId: command.deviceId,
            command,
            resultStatus: normalizedData.status,
            stdout,
            stderr: normalizedData.stderr,
            error: normalizedData.error,
          });
        }

        // #12714: a failed device-remove uninstall hand-off is re-delivered
        // under a small budget until its deadline, instead of ending the
        // drain on the first failure.
        if (command.type === CommandTypes.SELF_UNINSTALL && normalizedData.status !== 'completed') {
          const redelivery = await redeliverFailedDeviceRemoveUninstall(db, {
            id: commandId,
            deviceId: command.deviceId,
            createdBy: command.createdBy,
          });
          if (redelivery.requeued) {
            console.warn(
              `[agents] self_uninstall ${commandId} failed on device ${command.deviceId}; re-delivering as ${redelivery.commandId} (retry ${redelivery.retry} of ${DEVICE_UNINSTALL_HANDOFF_RETRIES})`,
            );
          }
        }

        if (drExecutionId) {
          const { handleDrCommandResult } = await import('../backup/drResultHandler');
          await handleDrCommandResult({
            commandId,
            commandType: command.type,
            deviceId: command.deviceId,
            status: normalizedData.status,
            result: normalizedData.result,
            payload: commandPayload,
          });
        }

        // #3097 — the shared per-type handlers this transport never registered.
        //
        // No extra DB-context wrap: agentAuthMiddleware's request-long org
        // context (scope 'organization', the device's orgId, accessibleOrgIds
        // [orgId], no partner access) is the one this savepoint sits in — the
        // same shape the websocket's finalize wrap builds. Opening a second real
        // transaction would be the #1105 double-hold this route was cleaned up
        // to avoid.
        if (REGISTRY_DISPATCHED_COMMAND_TYPES.has(command.type)) {
          // Imported dynamically: the registry pulls in the discovery and SNMP
          // workers, and through them the Drizzle schema module, which is more
          // than this hot route should carry in its static graph — and enough
          // to break suites that partially mock `db/schema`.
          const { commandResultHandlers } = await import('../../services/commandResultHandlers');
          const handler = commandResultHandlers[command.type];
          if (handler) {
            const outcome = await handler({
              // Handlers use this for log lines and one audit `actorId`, never
              // a lookup. Prefer the authenticated agent record over the path
              // param, matching this route's own writeAuditEvent actor below.
              agentId: agent.agentId ?? agentId,
              command,
              commandId,
              result: normalizedData,
              // The lookup above constrains deviceId to the authenticated
              // agent's device, so these are the same value the websocket
              // resolves.
              resolvedDeviceId: command.deviceId,
              stdout,
            });
            if (outcome && outcome.kind === 'afterCommit') afterCommit = outcome;
            if (PAM_COMMAND_TYPES.has(command.type)) {
              if (!outcome || outcome.kind !== 'pam') {
                throw new Error(`PAM result handler returned no acknowledgement for ${command.type}`);
              }
              pamAcknowledgement = {
                protocolVersion: 1,
                classification: toV1PamResultClassification(outcome.classification),
              };
            }
          }
        }
        return 'recorded';
      });
      // An install that loses a lock race is stored again instead of parked.
      finalized = await (command.type === 'software_install'
        ? retryOnTransientLockError('agents.commandResult.finalize', finalize)
        : finalize());
    } catch (persistErr) {
      // The savepoint rolled back: the CAS and any partial persistence are
      // gone and the request transaction is usable again. Park the row as
      // failed + reopenable on it (committed with the request), so the history
      // is honest and a resubmission is reprocessed. No terminal audit and no
      // automation terminal — neither describes what happened.
      console.error(
        `[agents] failed to record ${command.type} result ${commandId}; command parked as result_processing_failed:`,
        persistErr,
      );
      captureException(persistErr, undefined, {
        command_result_phase: 'rest_result_persistence',
        commandType: command.type,
        commandId,
      });
      try {
        await markCommandResultProcessingFailed({
          commandId,
          deviceId,
          targetRole: agent.role,
          caller: agent,
          storedResult: storedCommandResult,
        });
      } catch (markErr) {
        // The row keeps its pre-result state and the stale reaper will fail
        // it; the persistence failure above is already reported.
        console.error(`[agents] failed to park command ${commandId} as result_processing_failed:`, markErr);
        captureException(markErr, undefined, {
          command_result_phase: 'rest_result_processing_failed_mark',
          commandId,
        });
      }
      return c.json({ error: 'result_processing_failed' }, 500);
    }

    if (finalized === 'stale') {
      await recordSupplementalCleanup();
      return c.json({ success: true });
    }
    if (finalized === 'queue_ack') {
      // REST twin of agentWs.ts: the job records that the device took the
      // backup. A savepoint of its own, so a failure cannot undo the ack.
      try {
        await withDbTransaction(() => applyBackupCommandAck({
          command: { deviceId: command.deviceId, payload: command.payload },
          queued: isBackupQueuedAck(tryParseBackupResultPayload(normalizedData.result, stdout)),
        }));
      } catch (err) {
        console.error(`[agents] Failed to record the backup acknowledgement of command ${commandId}:`, err);
        captureException(err instanceof Error ? err : new Error(String(err)));
      }
      return c.json({ success: true });
    }

    // #12502: registered only now that the savepoint returned 'recorded' (a work item registered inside a
    // savepoint that rolls back would still run when the request commits). It starts after the request
    // transaction commits, so a lock the handler took is released before its queue I/O, and it is dropped if
    // the request rolls back. The agent's answer does not wait for it; a failure is recorded on the job.
    if (afterCommit) runAfterDbContextCommit(afterCommit.label, afterCommit.run);

    // #4757 W06: terminalise the restore-point ledger only after the CAS won
    // (a losing duplicate returned 'stale' above), outside the savepoint so a
    // ledger failure can never roll the result back, and before the
    // 'rejected' return (the command still went terminal). The ingest escapes
    // this request's org-scoped transaction into its own system context, so
    // the ledger write commits independently of the request's final commit.
    // Skipped entirely when the agent sent no restorePoint. Never fails the
    // result.
    if (data.restorePoint !== undefined) {
      try {
        await ingestRestorePointOutcome(data.restorePoint, {
          orgId: agent.orgId, deviceId, deviceCommandId: commandId,
        });
      } catch (err) {
        console.error(`[agents] restore-point ledger ingest failed for ${commandId}; result unaffected:`, err);
        captureException(err, undefined, { restore_point_ingest: 'call_site' });
      }
    }

    // The guarded command transition is the authority, so the automation
    // ledger follows it only once it (and its persistence) succeeded. Before
    // the validation-error return so malformed terminal frames cannot strand an
    // automation action after the command itself became terminal.
    // Never for a `policy_window` deployment: no automation creates one.
    if (!policyWindowRowOf(installRow)) await applyCommandAutomationTerminal({
      commandId,
      result: normalizedData,
      output: stdout ?? null,
      error: normalizedData.error ?? normalizedData.stderr ?? null,
      completedAt: terminalCompletedAt,
    });

    if (finalized === 'rejected') {
      console.warn(`[agents] ${validationError}`);
      return c.json({ success: true });
    }

    // Topology ingestion stays best-effort and outside the savepoint (#3530
    // classification): both sinks deliberately open their own bounded system
    // transaction, so they cannot share the CAS's, and they are observational
    // telemetry re-collected on the next diagnostic / poll cycle.
    if (command.type === 'network_diagnostic') {
      try {
        const { ingestTopologyDiagnosticCommandResult } = await import(
          '../../services/topology/diagnosticResults'
        );
        await ingestTopologyDiagnosticCommandResult({
          commandType: command.type,
          deviceId: command.deviceId,
          agentId: agent?.agentId ?? agentId,
          commandId,
          result: normalizedData.result,
        });
      } catch (err) {
        console.error(`[agents] topology diagnostic post-processing failed for ${commandId}:`, err);
        captureException(err);
      }
    }

    if (command.type === 'topology_interface_poll') {
      try {
        const { ingestTopologyInterfacePollResult } = await import('../../services/topology/snmpInterfaceMetrics');
        await ingestTopologyInterfacePollResult({
          commandType: command.type,
          commandId,
          deviceId: command.deviceId,
          status: normalizedData.status,
          result: normalizedData.result,
          stdout: normalizedData.stdout,
        });
      } catch (err) {
        console.error(`[agents] topology interface poll post-processing failed for ${commandId}:`, err);
        captureException(err);
      }
    }

    // Best-effort: the DR worker also reconciles on its own schedule.
    if (drExecutionId) {
      try {
        const { enqueueDrExecutionReconcile } = await import('../../jobs/drExecutionWorker');
        await enqueueDrExecutionReconcile(drExecutionId);
      } catch (err) {
        console.error(`[agents] DR reconcile enqueue failed for ${commandId}:`, err);
        captureException(err);
      }
    }

    writeAuditEvent(c, {
      orgId: agent?.orgId,
      actorType: 'agent',
      actorId: agent?.agentId ?? agentId,
      action: 'agent.command.result.submit',
      resourceType: 'device_command',
      resourceId: commandId,
      details: {
        commandType: command.type,
        status: normalizedData.status,
        exitCode: normalizedData.exitCode ?? null,
      },
      result: normalizedData.status === 'completed' ? 'success' : 'failure',
    });

    return c.json(pamAcknowledgement ?? { success: true });
  }
);
