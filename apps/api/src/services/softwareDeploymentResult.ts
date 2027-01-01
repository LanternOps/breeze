import { and, eq } from 'drizzle-orm';
import { db } from '../db';
import { deploymentResults } from '../db/schema';
import { stripAnsi } from '@breeze/shared';
import { redactSecretsFromOutput } from './secretRedaction';
import { applyAutomationActionTerminal } from './automationActionResults';
import type { InstallRowLock } from './softwareInstallRowLock';
import {
  closeQueuedCommandOfRow, effectOfAnswer, policyWindowRowOf, returnRowToWaiting, type LockedInstallRow,
} from './softwareDeploymentWaiting';
import { installerSecretsFromPayload, scrubInstallerSecrets, type InstallerSecrets } from './installerSecretScrub';

export interface SoftwareInstallResultInput {
  deploymentId: string;
  /** MUST come from the authenticated agent context, never from agent-supplied data. */
  deviceId: string;
  /** Agent-reported command status ('completed' | 'failed' | 'timeout'). */
  status: string;
  exitCode?: number | null;
  stdout?: string | null;
  stderr?: string | null;
  error?: string | null;
  /** RFC3339 string (or Date) captured by the agent when work began; optional for pre-#631 agents. */
  startedAt?: string | Date | null;
  durationMs?: number | null;
  /**
   * Which retry attempt this result belongs to, from the device_commands
   * payload's `retryCount` field. Defaults to 0 (first attempt). Compared
   * against the row's CURRENT retryCount so a late result from a
   * superseded attempt (retry already bumped retryCount and re-dispatched
   * under a new command id) is dropped instead of being misattributed to the
   * current attempt — see the retryCount column on deployment_results.
   */
  attemptNumber?: number;
  /** A framework provider's installer link and file name: never stored (W06 Decision 7). */
  installerSecrets?: InstallerSecrets | null;
}

/**
 * Map an agent software_install command result onto the matching
 * deployment_results row.
 *
 * - `completed` with a non-zero exit code is a failure (the installer ran and
 *   reported an error).
 * - startedAt prefers the agent-reported timestamp, falls back to
 *   reconstructing from durationMs for older agents, then to completedAt.
 * - output/errorMessage are redacted (PEM private-key blocks etc.) before
 *   persisting — mirrors buildStoredCommandResult on the device_commands path.
 * - The `status = 'pending'` guard makes double delivery (HTTP POST + WS
 *   orphan path, or a queued-command replay) a no-op: only the first result
 *   lands, later ones match zero rows.
 * - The `retryCount = attemptNumber` guard closes the retry race: the retry
 *   endpoint bumps retryCount BEFORE re-dispatching under a new command id
 *   carrying the new attempt number, so a late-arriving result from a
 *   superseded attempt no longer matches the row's current retryCount and is
 *   dropped rather than misattributed to the new attempt.
 *
 * Runs on the caller's DB context (agent request context or the agent WS
 * org-scoped context) via the plain `db` handle — same as the pre-extraction
 * inline code in routes/agents/commands.ts.
 */
const MANAGER_UNAVAILABLE_PREFIX = 'manager_unavailable: ';

/**
 * Normalizes the agent's `manager_unavailable: <detail>` error prefix (Tasks
 * 5-6, emitted when winget/brew is absent on the device) into the web-facing
 * string the results table string-matches for badge styling (Task 10). Any
 * other error passes through unchanged.
 */
function normalizeInstallError(error: string | null | undefined): string | null | undefined {
  if (error?.startsWith(MANAGER_UNAVAILABLE_PREFIX)) {
    return `Package manager unavailable on this device: ${error.slice(MANAGER_UNAVAILABLE_PREFIX.length)}`;
  }
  return error;
}

/**
 * Persisted form of agent-captured text: ANSI/VT escapes stripped (vendor
 * CLIs such as ctrld colour their logs, #10307), then secrets redacted.
 */
function storedInstallText(text: string, installerSecrets?: InstallerSecrets | null): string {
  const redacted = redactSecretsFromOutput(stripAnsi(text));
  return installerSecrets ? scrubInstallerSecrets(redacted, installerSecrets) : redacted;
}

/** What an answer leaves on the row it ends. */
function storedOutcome(input: SoftwareInstallResultInput) {
  const drStatus =
    input.status === 'completed'
      ? input.exitCode && input.exitCode !== 0
        ? 'failed'
        : 'completed'
      : 'failed';
  const completedAt = new Date();
  // Prefer agent-reported startedAt (post-#631); fall back to reconstructing
  // from durationMs for older agents that don't carry it.
  const startedAt = input.startedAt
    ? new Date(input.startedAt)
    : input.durationMs
      ? new Date(completedAt.getTime() - input.durationMs)
      : completedAt;

  const storedOutput = input.stdout != null ? storedInstallText(input.stdout, input.installerSecrets) : null;
  const storedError =
    input.error != null
      ? storedInstallText(normalizeInstallError(input.error) as string, input.installerSecrets)
      : input.stderr != null
        ? storedInstallText(input.stderr, input.installerSecrets)
        : null;

  return {
    status: drStatus,
    startedAt,
    completedAt,
    exitCode: input.exitCode ?? null,
    // Defense-in-depth: redact PEM private-key blocks from persisted
    // software-install output/errors (mirrors buildStoredCommandResult).
    output: storedOutput,
    errorMessage: storedError,
  } as const;
}

export async function applySoftwareInstallResult(input: SoftwareInstallResultInput): Promise<string | null> {
  const attemptNumber = input.attemptNumber ?? 0;
  const outcome = storedOutcome(input);

  const query = db
    .update(deploymentResults)
    .set(outcome)
    .where(
      and(
        eq(deploymentResults.deploymentId, input.deploymentId),
        eq(deploymentResults.deviceId, input.deviceId),
        eq(deploymentResults.status, 'pending'),
        eq(deploymentResults.retryCount, attemptNumber),
      ),
    );

  // .returning() lets us tell a genuine no-op (already applied/terminal) apart
  // from a stale-attempt rejection for logging; test doubles that only stub
  // `.where()` fall back to a plain await, matching every other caller of
  // this update.
  const updated = typeof (query as { returning?: unknown }).returning === 'function'
    ? await query.returning({ id: deploymentResults.id })
    : await query;

  if (Array.isArray(updated) && updated.length === 0) {
    console.warn(
      `[SoftwareDeploymentResult] Dropping software-install result for deployment=${input.deploymentId} ` +
      `device=${input.deviceId} attempt=${attemptNumber}: no pending row at this attempt ` +
      `(already applied, superseded by a retry, or unknown).`
    );
    return null;
  }

  const effectiveId = Array.isArray(updated) && typeof updated[0]?.id === 'string'
    ? updated[0].id
    : null;
  if (!effectiveId) return null;

  await applyAutomationActionTerminal({
    source: 'deployment_result',
    deploymentResultId: effectiveId,
    terminalStatus: outcome.status === 'completed' ? 'succeeded' : 'failed',
    output: outcome.output,
    error: outcome.errorMessage,
    completedAt: outcome.completedAt,
  });
  return effectiveId;
}

/**
 * The same for the row of a `policy_window` deployment, where
 * {@link effectOfAnswer} decides if the answer counts. The caller's transaction
 * holds the row and has closed the answered command. Calls no settling of
 * automation actions: an automation never creates such a deployment.
 */
async function applyPolicyWindowAnswer(
  row: LockedInstallRow,
  commandId: string,
  input: SoftwareInstallResultInput,
  errorCode: string | null | undefined,
): Promise<void> {
  const outcome = storedOutcome(input);
  const answer = outcome.status === 'completed' ? 'success'
    : input.status === 'failed' && errorCode === 'window_passed' ? 'window_passed' : 'failure';
  const attempt = input.attemptNumber ?? 0;
  const effect = effectOfAnswer(row, { id: commandId, attempt }, answer);
  if (effect === 'none') {
    console.warn(
      `[SoftwareDeploymentResult] The ${answer} of command ${commandId} (attempt ${attempt}) stays on the command: ` +
      `deployment result ${row.id} is ${row.status} at attempt ${row.retryCount}.`,
    );
    return;
  }
  if (effect === 'return') {
    await returnRowToWaiting(db, { row, commandId, now: outcome.completedAt });
    return;
  }
  await db
    .update(deploymentResults)
    .set({ ...outcome, windowNextCheckAt: null })
    .where(eq(deploymentResults.id, row.id));
  if (effect === 'complete') {
    await closeQueuedCommandOfRow(db, { row, answeredCommandId: commandId, now: outcome.completedAt });
  }
}

/**
 * Reconcile a `software_install` result onto its `deployment_results` row
 * (#5128). Extracted so BOTH transports run identical logic: the HTTP result
 * route (`routes/agents/commands.ts`) and the WebSocket generic result path
 * (`routes/agentWs.ts`). It lives HERE, beside `applySoftwareInstallResult`,
 * rather than in `softwareDeployment.ts`: that module statically pulls in the
 * whole dispatch graph (agentWs, the discovery worker, …), which neither result
 * route should have to import just to reconcile one row. Both transports use
 * the persisted command's payload to identify the deployment and attempt.
 *
 * The helper's own `status='pending'` + `retryCount === attempt` guard makes
 * double delivery (HTTP and WS) and a result from a retry-superseded attempt a
 * no-op, so calling this from both paths is safe.
 */
export async function reconcileSoftwareInstallResult(
  command: { id: string; type: string; payload: unknown },
  deviceId: string,
  normalized: {
    status: 'completed' | 'failed' | 'timeout';
    exitCode?: number | null;
    stdout?: string | null;
    stderr?: string | null;
    error?: string | null;
    startedAt?: string | null;
    durationMs?: number | null;
    /** The agent's typed reason for a failure. */
    errorCode?: string | null;
  },
  /** What the caller's transaction locked before it closed the command. */
  installRow: InstallRowLock | undefined,
): Promise<void> {
  if (command.type !== 'software_install') return;
  const payload =
    command.payload && typeof command.payload === 'object' && !Array.isArray(command.payload)
      ? (command.payload as Record<string, unknown>)
      : {};
  if (typeof payload.deploymentId !== 'string') return;

  const input: SoftwareInstallResultInput = {
    deploymentId: payload.deploymentId,
    deviceId,
    status: normalized.status,
    exitCode: normalized.exitCode,
    stdout: normalized.stdout,
    stderr: normalized.stderr,
    error: normalized.error,
    startedAt: normalized.startedAt,
    durationMs: normalized.durationMs,
    attemptNumber: typeof payload.retryCount === 'number' ? payload.retryCount : 0,
    installerSecrets: installerSecretsFromPayload(payload),
  };
  const row = policyWindowRowOf(installRow);
  if (row) await applyPolicyWindowAnswer(row, command.id, input, normalized.errorCode);
  else await applySoftwareInstallResult(input);
}
