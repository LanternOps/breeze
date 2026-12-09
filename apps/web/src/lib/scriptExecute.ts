import type { TFunction } from 'i18next';
import type { ScriptAdmissionResult } from '@breeze/shared';

import { fetchWithAuth } from '../stores/auth';
import { navigateTo } from './navigation';
import { ActionError, runAction } from './runAction';

/** Mirrors `MAX_SCRIPT_RUN_TARGETS` in apps/api/src/services/scriptRunTargets.ts. */
export const MAX_SCRIPT_RUN_TARGETS = 500;

/** Mirrors `scriptRunGroupTargetSchema` (groups only, 1 to 100). */
export const MAX_SCRIPT_RUN_GROUPS = 100;

export type ScriptRunGroupTarget = { type: 'groups'; groupIds: string[] };

/** A run targets either explicit devices or saved device groups, never both. */
export type ScriptRunTarget = string[] | ScriptRunGroupTarget;

/** `warnings` is only present on group-target runs (additive 201 field). */
export type ScriptExecuteResult = ScriptAdmissionResult & { warnings?: string[] };

export function isGroupTarget(target: ScriptRunTarget): target is ScriptRunGroupTarget {
  return !Array.isArray(target);
}

/**
 * POST /scripts/:id/execute through `runAction`.
 *
 * The Run Script modal renders failures (and per-target admission) inline in
 * its own form, so the error toast is suppressed here: a toast on top of the
 * inline alert would say the same thing twice. The thrown `ActionError` keeps
 * the parsed body (`code`, `count`, `perGroupCounts`, `warnings`, ...) for
 * `describeScriptExecuteError`.
 */
export async function postScriptExecute(
  scriptId: string,
  target: ScriptRunTarget,
  parameters: Record<string, string | number | boolean>,
  runAs: 'system' | 'user',
  errorFallback: string,
): Promise<ScriptExecuteResult> {
  const body = isGroupTarget(target)
    ? { target, parameters, runAs }
    : { deviceIds: target, parameters, runAs };

  return runAction<ScriptExecuteResult>({
    request: () => fetchWithAuth(`/scripts/${scriptId}/execute`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
    errorFallback,
    // Not 403: a trust-probation denial must still reach TrustProbationBanner.
    // A partner-group 403 is shown inline (describeScriptExecuteError) instead:
    // the toast would carry the code's generic copy, which is wrong here.
    // A requester-authority 403 (#13624) is shown inline too: its `errors:`
    // copy is the message, and the toast would only repeat it.
    suppressErrorToast: (status, code) =>
      status !== 403 || code === 'PARTNER_GROUP_TARGET_UNSUPPORTED' || code === 'REQUESTER_NO_SCRIPT_AUTHORITY',
    onUnauthorized: () => { void navigateTo('/login', { replace: true }); },
  });
}

type PerGroupCount = { id: string; memberCount: number };

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

/**
 * Turn a failed execute call into a sentence an operator can act on. The group
 * target codes carry structured detail (`count`, `perGroupCounts`, `groupIds`,
 * `warnings`) that the bare server prose would lose in translation.
 */
export function describeScriptExecuteError(
  err: unknown,
  t: TFunction,
  groupNames: ReadonlyMap<string, string>,
  fallback: string,
): string {
  if (!(err instanceof ActionError)) {
    return err instanceof Error ? err.message : fallback;
  }
  // The auth redirect is the feedback for an expired session; don't surface the
  // raw English 'Unauthorized' token in the form on top of it.
  if (err.status === 401) return fallback;
  const body = asRecord(err.body);
  const warnings = Array.isArray(body.warnings)
    ? body.warnings.filter((w): w is string => typeof w === 'string')
    : [];

  if (err.code === 'TOO_MANY_TARGETS') {
    const count = typeof body.count === 'number' ? body.count : undefined;
    // Never state a count the server did not send; its own message names it.
    if (count === undefined) return err.message || fallback;
    const perGroup = (Array.isArray(body.perGroupCounts) ? body.perGroupCounts : [])
      .map(asRecord)
      .filter((row): row is PerGroupCount => typeof row.id === 'string' && typeof row.memberCount === 'number')
      .map((row) => `${groupNames.get(row.id) ?? row.id} (${row.memberCount})`);
    const head = t('scripts:scriptExecutionModal.groups.errors.tooManyTargets', {
      count,
      max: MAX_SCRIPT_RUN_TARGETS,
    });
    return perGroup.length > 0
      ? `${head} ${t('scripts:scriptExecutionModal.groups.errors.perGroup', { groups: perGroup.join(', ') })}`
      : head;
  }

  if (err.code === 'GROUP_NOT_FOUND') {
    const ids = Array.isArray(body.groupIds) ? body.groupIds.filter((id): id is string => typeof id === 'string') : [];
    return t('scripts:scriptExecutionModal.groups.errors.groupNotFound', { count: ids.length || 1 });
  }

  // runAction swaps in the errors-namespace copy for this code, which says only
  // configuration policies may target partner groups. For a script run a
  // partner user with access to every organization may, so say what applies
  // here, in the user's language: 403 is a partner user without access to all
  // organizations, 400 is any caller this run does not offer partner groups to.
  if (err.code === 'PARTNER_GROUP_TARGET_UNSUPPORTED') {
    return err.status === 403
      ? t('scripts:scriptExecutionModal.groups.errors.partnerGroupNeedsAllOrgs')
      : t('scripts:scriptExecutionModal.groups.errors.partnerGroupNotForThisRun');
  }

  if (err.code === 'NO_TARGETS') {
    const head = t('scripts:scriptExecutionModal.groups.errors.noTargets');
    return warnings.length > 0 ? `${head} ${warnings.join(' ')}` : head;
  }

  return err.message || fallback;
}
