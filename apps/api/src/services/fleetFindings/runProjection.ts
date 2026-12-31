/**
 * What a remediation run looks like to one caller: its progress as derived from
 * the targets that caller can see, and its parameters under the rule of the
 * script pages (script runs) or of device command history (command runs).
 *
 * A leaf module: `query.ts` uses it, and `dispatch.ts` imports `query.ts`.
 */
import { eq } from 'drizzle-orm';

import { db } from '../../db';
import { scripts } from '../../db/schema';
import type { FleetRunStatus, FleetTargetStatus } from '../../db/schema/fleetFindings';
import { sanitizeAuditPayload } from '../auditPayloadSanitizer';
import { sanitizeCommandPayloadForAudit } from '../commandAudit';

const MASKED = '[REDACTED]';

/** Roll-up of the run targets one caller can see. */
export interface VisibleRunTargets {
  targetCount: number;
  succeededCount: number;
  failedCount: number;
  skippedCount: number;
  /** `pending` or `queued`. */
  inFlightCount: number;
  /** Handed to a device: `queued`, `succeeded` or `failed`. */
  startedCount: number;
  firstQueuedAt: Date | null;
  lastCompletedAt: Date | null;
}

export function summarizeRunTargets(
  targets: ReadonlyArray<{ status: FleetTargetStatus; queuedAt: Date | null; completedAt: Date | null }>
): VisibleRunTargets {
  const summary: VisibleRunTargets = {
    targetCount: targets.length,
    succeededCount: 0,
    failedCount: 0,
    skippedCount: 0,
    inFlightCount: 0,
    startedCount: 0,
    firstQueuedAt: null,
    lastCompletedAt: null,
  };
  for (const { status, queuedAt, completedAt } of targets) {
    if (status === 'succeeded') summary.succeededCount += 1;
    else if (status === 'failed') summary.failedCount += 1;
    else if (status === 'skipped') summary.skippedCount += 1;
    else summary.inFlightCount += 1;
    if (status !== 'pending' && status !== 'skipped') summary.startedCount += 1;
    if (queuedAt && (!summary.firstQueuedAt || queuedAt < summary.firstQueuedAt)) summary.firstQueuedAt = queuedAt;
    if (completedAt && (!summary.lastCompletedAt || completedAt > summary.lastCompletedAt)) {
      summary.lastCompletedAt = completedAt;
    }
  }
  return summary;
}

/**
 * The run status that a set of target statuses adds up to. The same rule as the
 * SQL CASE in `recalculateRunRollup` (dispatch.ts), which writes the stored
 * status of the whole run; `fleetFindings.integration.test.ts` compares the two
 * for every combination.
 */
export function deriveRunStatus(
  counts: Pick<VisibleRunTargets, 'inFlightCount' | 'succeededCount' | 'failedCount' | 'skippedCount'>
): Exclude<FleetRunStatus, 'queued' | 'cancelled'> {
  if (counts.inFlightCount > 0) return 'running';
  if (counts.succeededCount > 0) {
    return counts.failedCount > 0 || counts.skippedCount > 0 ? 'partial' : 'succeeded';
  }
  return 'failed';
}

/**
 * Status and times of a run for a caller who sees only some of its targets,
 * derived from those targets alone.
 *
 * A run none of whose visible targets has been started is `queued`, as it was
 * created. A cancelled
 * run stays cancelled, because that is a decision about the run and not a fact
 * about its targets.
 */
export function visibleRunProgress(
  storedStatus: FleetRunStatus,
  visible: VisibleRunTargets
): { status: FleetRunStatus; startedAt: Date | null; completedAt: Date | null } {
  const derived = deriveRunStatus(visible);
  let status: FleetRunStatus = derived;
  if (storedStatus === 'cancelled') status = 'cancelled';
  else if (derived === 'running' && visible.startedCount === 0) status = 'queued';
  return {
    status,
    startedAt: visible.firstQueuedAt,
    completedAt: visible.inFlightCount > 0 ? null : visible.lastCompletedAt,
  };
}

/**
 * Names of the parameters whose value the server resolves (`tenantSecret` and
 * the other bound sources). Tolerant like `hasServerResolvedParameters` in
 * dispatch.ts: a definition that names any source other than `runtime` counts,
 * even when the rest of it cannot be parsed.
 */
function serverResolvedParameterNames(definitions: unknown): Set<string> {
  const names = new Set<string>();
  if (!Array.isArray(definitions)) return names;
  for (const definition of definitions) {
    if (definition === null || typeof definition !== 'object') continue;
    const { name, source } = definition as { name?: unknown; source?: unknown };
    if (typeof name === 'string' && typeof source === 'string' && source !== 'runtime') names.add(name);
  }
  return names;
}

/**
 * The parameters a run was started with, as far as this caller may read them.
 *
 * - A script run holds script parameters. Script executions and the script pages
 *   return those only with `scripts:read`, so without it the answer is null.
 *   Values of parameters that are bound to a secret (or to any other
 *   server-side source) are masked by the script's CURRENT definitions, and
 *   sensitive key names are masked as in command history. When the script row
 *   cannot be read nothing says which values are secret, so the answer is null.
 * - A command run holds a command payload, which device command history shows
 *   under `devices:read` with sensitive keys masked. The same here.
 */
export async function projectRunParameters(
  run: {
    actionKind: 'script' | 'command';
    scriptId: string | null;
    commandType: string | null;
    parameterSnapshot: unknown;
  },
  canReadScripts: boolean
): Promise<Record<string, unknown> | null> {
  const snapshot = (run.parameterSnapshot ?? {}) as Record<string, unknown>;
  if (run.actionKind === 'command') {
    return sanitizeCommandPayloadForAudit(run.commandType ?? '', snapshot) as Record<string, unknown>;
  }
  if (!canReadScripts || !run.scriptId) return null;

  // A deleted script still has its row, and its definitions still say which
  // parameters are bound, so `deletedAt` is not a condition here.
  const [script] = await db
    .select({ parameters: scripts.parameters })
    .from(scripts)
    .where(eq(scripts.id, run.scriptId))
    .limit(1);
  if (!script) return null;

  const bound = serverResolvedParameterNames(script.parameters);
  return sanitizeAuditPayload(Object.fromEntries(
    Object.entries(snapshot).map(([name, value]) => [name, bound.has(name) ? MASKED : value])
  )) as Record<string, unknown>;
}
