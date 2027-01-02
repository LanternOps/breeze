/**
 * What can be done about an app a winget update left missing, for the device
 * page's banner (`BrokenInstallBanner`) and the Patches page's Missing apps
 * list: which actions a record takes, the request of each, and the words for
 * its answers. An answer that does not say whether the action ran is told apart
 * from a failure: the caller must not offer that action again. The server refuses
 * a second repair or re-check only while the first has not finished.
 */
import type { TFunction } from 'i18next';
import {
  dismissBrokenInstall,
  recheckBrokenInstall,
  repairBrokenInstall,
  type BrokenInstall,
} from '@/lib/api/brokenInstalls';
import { ActionError, runAction } from '@/lib/runAction';
import { sessionMayReturn, wasNeverSent } from '@/lib/neverSent';
import { dispatchTrustDenied, isTrustDenial } from '@/lib/trustProbation';
import { isUnknownOutcome, requireApiAnswer } from '@/lib/unknownOutcome';

// Keys are namespace-qualified (`patches:`) so the key-usage guard resolves them.
type T = TFunction<'patches'>;

export type BrokenInstallAction = 'reinstall' | 'latest' | 'recheck' | 'dismiss';

/** What repair, re-check and dismiss need, as the routes check it (repair and re-check also a two-factor session). */
export const BROKEN_INSTALL_PERMISSION = { resource: 'devices', action: 'execute' } as const;

/** The app's name when the record has one (#14618), else its winget id. */
export const brokenInstallName = (record: BrokenInstall): string => record.displayName?.trim() || record.packageId;

/** Reinstall puts back the version the device had, so it needs to be known. */
export const canReinstall = (record: BrokenInstall): boolean => record.fromVersion !== null && record.fromVersion !== '';

/**
 * Repair and re-check are commands the device answers later: the record stays
 * open until then, and a second one would run beside the first. Dismiss closes
 * the record at once.
 */
export const isQueuedAction = (action: BrokenInstallAction): boolean => action !== 'dismiss';

function send(deviceId: string, recordId: string, action: BrokenInstallAction): Promise<Response> {
  switch (action) {
    case 'reinstall': return repairBrokenInstall(deviceId, recordId, 'previous');
    case 'latest': return repairBrokenInstall(deviceId, recordId, 'latest');
    case 'recheck': return recheckBrokenInstall(deviceId, recordId);
    case 'dismiss': return dismissBrokenInstall(deviceId, recordId);
  }
}

function refusal(code: string, t: T): string | undefined {
  switch (code) {
    case 'already_queued': return t('patches:brokenInstall.errors.alreadyQueued');
    case 'agent_too_old': return t('patches:brokenInstall.errors.agentTooOld');
    case 'MFA_REQUIRED': return t('patches:brokenInstall.errors.mfaRequired');
    case 'not_open': return t('patches:brokenInstall.errors.notOpen');
    case 'previous_version_unknown': return t('patches:brokenInstall.errors.previousVersionUnknown');
    default: return undefined;
  }
}

export type BrokenInstallOutcome =
  | { kind: 'done' }
  /** The session ended; the redirect to sign-in is the feedback. */
  | { kind: 'signedOut' }
  /** No answer that says so either way: it may have been done. */
  | { kind: 'unknown' }
  /**
   * `shown`: the page already tells the user why (the partner's trial restriction).
   * `stop`: the session was refused, not the device, so another request would fail the same way.
   */
  | { kind: 'failed'; reason: string; status: number; code?: string; shown: boolean; stop: boolean };

/** Sends one action for one record, once, and says what came of it. Shows nothing: the caller tells the user. */
export async function runBrokenInstallAction(
  deviceId: string,
  record: BrokenInstall,
  action: BrokenInstallAction,
  t: T,
): Promise<BrokenInstallOutcome> {
  let unknown = false;
  let notSent: unknown;
  try {
    await runAction({
      request: async () => {
        try {
          return await send(deviceId, record.id, action);
        } catch (err) {
          if (wasNeverSent(err)) notSent = err;
          throw err;
        }
      },
      errorFallback: t('patches:brokenInstall.errors.failed'),
      friendly: (code) => refusal(code, t),
      parseSuccess: requireApiAnswer,
      // Asked for every failure: the callers show the outcome this returns.
      suppressErrorToast: (status, code, body) => {
        unknown = isUnknownOutcome(status, code, body);
        return true;
      },
    });
    return { kind: 'done' };
  } catch (err) {
    if (!(err instanceof ActionError)) {
      console.error(`[broken installs] "${action}" failed`, err);
      return { kind: 'unknown' };
    }
    if (err.status === 401) return { kind: 'signedOut' };
    if (notSent !== undefined) {
      return sessionMayReturn(notSent)
        ? { kind: 'failed', reason: t('patches:brokenInstall.errors.notSent'), status: 0, shown: false, stop: true }
        : { kind: 'signedOut' };
    }
    if (unknown) return { kind: 'unknown' };
    const shown = err.status === 403 && isTrustDenial(err.body) && dispatchTrustDenied(err.body);
    const stop = shown || (err.status === 403 && err.code === 'MFA_REQUIRED');
    return { kind: 'failed', reason: err.message, status: err.status, code: err.code, shown, stop };
  }
}

/** The confirmation of a done action on one device. */
export function brokenInstallDoneMessage(action: BrokenInstallAction, t: T): string {
  switch (action) {
    case 'reinstall': return t('patches:brokenInstall.toasts.repairQueued');
    case 'latest': return t('patches:brokenInstall.toasts.latestQueued');
    case 'recheck': return t('patches:brokenInstall.toasts.recheckQueued');
    case 'dismiss': return t('patches:brokenInstall.toasts.dismissed');
  }
}
