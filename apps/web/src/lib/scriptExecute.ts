import type { TFunction } from 'i18next';
import type { ScriptAdmissionResult } from '@breeze/shared';

import { fetchForOrg } from './orgFetch';
import { navigateTo } from './navigation';
import { i18n } from './i18n';
import { wasNeverSent } from './neverSent';
import { ActionError, runAction, type RunActionOptions } from './runAction';
import { UnknownOutcomeError, isUnknownOutcome } from './unknownOutcome';

/** Mirrors `MAX_SCRIPT_RUN_TARGETS` in apps/api/src/services/scriptRunTargets.ts. */
export const MAX_SCRIPT_RUN_TARGETS = 500;

/**
 * Most groups the Run Script modal's picker takes: it reads the members of
 * each chosen group to count them. The server takes more
 * (`SCRIPT_RUN_MAX_GROUPS`).
 */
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
 * No answer came to a script run: it may have been queued. One request starts
 * the script on all devices, so for several of them only their number is known,
 * not how many were started.
 */
export function scriptOutcomeNotKnown(deviceCount = 1): UnknownOutcomeError {
  return new UnknownOutcomeError(deviceCount > 1
    ? i18n.t('devices:devicesPage.toasts.scriptOutcomeNotKnownDevices', { devices: deviceCount })
    : i18n.t('devices:devicesPage.toasts.scriptOutcomeNotKnown'));
}

/**
 * POST /scripts/:id/execute through `runAction`. Throws an
 * `UnknownOutcomeError`, without a toast, when the answer does not say whether
 * the script was queued; `toastUnknownScriptOutcome` shows it.
 */
export async function requestScriptRun(
  scriptId: string,
  body: Record<string, unknown>,
  options: Pick<RunActionOptions<ScriptExecuteResult>, 'errorFallback' | 'suppressErrorToast'> & { deviceCount?: number; orgId?: string },
): Promise<ScriptExecuteResult> {
  let notSent = false;
  let noTargets = false;
  const notKnown = (status: number, code: string | undefined, answer: unknown) =>
    noTargets || (!notSent && isUnknownOutcome(status, code, answer));
  try {
    return await runAction<ScriptExecuteResult>({
      request: async () => {
        try {
          return await fetchForOrg(options.orgId, `/scripts/${scriptId}/execute`, { method: 'POST', body: JSON.stringify(body) });
        } catch (err) {
          notSent = wasNeverSent(err);
          throw err;
        }
      },
      errorFallback: options.errorFallback,
      parseSuccess: (data) => {
        noTargets = !Array.isArray((data as Partial<ScriptExecuteResult> | null)?.targets);
        if (noTargets) throw new Error('no targets in the answer to a script run');
        return data as ScriptExecuteResult;
      },
      suppressErrorToast: (status, code, answer) =>
        notKnown(status, code, answer) || options.suppressErrorToast?.(status, code, answer) === true,
      onUnauthorized: () => { void navigateTo('/login', { replace: true }); },
    });
  } catch (err) {
    if (err instanceof ActionError && notKnown(err.status, err.code, err.body)) {
      throw scriptOutcomeNotKnown(options.deviceCount);
    }
    throw err;
  }
}

/**
 * The run of the Run Script modal, which renders failures (and per-target
 * admission) inline in its own form, so the error toast is suppressed here: a
 * toast on top of the inline alert would say the same thing twice. The thrown
 * `ActionError` keeps the parsed body (`code`, `count`, `perGroupCounts`,
 * `warnings`, ...) for `describeScriptExecuteError`.
 */
export async function postScriptExecute(
  scriptId: string,
  target: ScriptRunTarget,
  parameters: Record<string, string | number | boolean>,
  runAs: 'system' | 'user',
  errorFallback: string,
  orgId?: string,
): Promise<ScriptExecuteResult> {
  const groups = isGroupTarget(target);
  return requestScriptRun(scriptId, groups ? { target, parameters, runAs } : { deviceIds: target, parameters, runAs }, {
    errorFallback,
    orgId,
    deviceCount: groups ? undefined : target.length,
    // Not 403: a trust-probation denial must still reach TrustProbationBanner.
    // A partner-group 403 is shown inline (describeScriptExecuteError) instead:
    // the toast would carry the code's generic copy, which is wrong here.
    // A requester-authority 403 (#13624) is shown inline too: its `errors:`
    // copy is the message, and the toast would only repeat it.
    suppressErrorToast: (status, code) =>
      status !== 403 || code === 'PARTNER_GROUP_TARGET_UNSUPPORTED' || code === 'REQUESTER_NO_SCRIPT_AUTHORITY',
  });
}

type PerGroupCount = { id: string; memberCount: number };

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

/** The groups that the server refused because they are gone, or not the caller's. Empty for any other failure. */
export function goneGroupIds(err: unknown): string[] {
  if (!(err instanceof ActionError) || err.code !== 'GROUP_NOT_FOUND') return [];
  const ids = asRecord(err.body).groupIds;
  return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : [];
}

/**
 * Turn a failed execute call into a sentence an operator can act on. The group
 * target codes carry structured detail (`count`, `perGroupCounts`, `groupIds`,
 * `warnings`) that the bare server prose would lose in translation.
 * `groupOwners`: whose group it is, in words, where the caller knows it. Two
 * groups with the same name are told apart by it.
 */
export function describeScriptExecuteError(
  err: unknown,
  t: TFunction,
  groupNames: ReadonlyMap<string, string>,
  fallback: string,
  groupOwners?: ReadonlyMap<string, string>,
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
      .map((row) => ({ ...row, name: groupNames.get(row.id) ?? row.id }))
      .map(({ id, name, memberCount }, _, rows) => {
        const owner = rows.filter((row) => row.name === name).length > 1 ? groupOwners?.get(id) : undefined;
        return `${name}${owner ? ` · ${owner}` : ''} (${memberCount})`;
      });
    const head = t('scripts:scriptExecutionModal.groups.errors.tooManyTargets', {
      count,
      max: MAX_SCRIPT_RUN_TARGETS,
    });
    return perGroup.length > 0
      ? `${head} ${t('scripts:scriptExecutionModal.groups.errors.perGroup', { groups: perGroup.join(', ') })}`
      : head;
  }

  if (err.code === 'GROUP_NOT_FOUND') {
    return t('scripts:scriptExecutionModal.groups.errors.groupNotFound', { count: goneGroupIds(err).length || 1 });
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
