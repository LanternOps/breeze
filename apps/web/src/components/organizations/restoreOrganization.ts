import type { TFunction } from 'i18next';
import type { Organization } from '@/components/settings/organizationTypes';
import { showToast } from '@/components/shared/Toast';
import { statusLabelKeys } from '@/lib/orgStatus';
import { handleActionError, runAction } from '@/lib/runAction';
import { isUnknownOutcome } from '@/lib/unknownOutcome';
import { handleSessionExpired } from '@/stores/auth';
import { erasureRefusalText } from './erasureRefusalText';

/**
 * The restore route (`apps/api/src/routes/orgArchive.ts`) answers a purging
 * target with a bare `{ error: '<this text>' }, 410` and no machine `code`,
 * so this literal is the only handle `runAction`'s `friendly` lookup has. A
 * copy edit to that route must update this constant too, or the match falls
 * back to the raw (still correct, just unlocalized) backend text.
 */
const RESTORE_PURGING_ERROR_TEXT = 'Organization is already purging and can no longer be restored';

interface RestoreAnswer {
  status: Organization['status'];
  recreateRequired: string[];
  erasureWithdrawn: boolean;
}

/** Null for an answer that names no status: whether the organization was restored is then not known. */
function restoreAnswer(body: unknown): RestoreAnswer | null {
  const answer = (body ?? {}) as Partial<RestoreAnswer>;
  if (typeof answer.status !== 'string') return null;
  return {
    status: answer.status,
    recreateRequired: Array.isArray(answer.recreateRequired) ? answer.recreateRequired : [],
    erasureWithdrawn: answer.erasureWithdrawn === true,
  };
}

/** `unknown`: no answer says whether it was restored, so the page reads again what it shows. */
export type RestoreResult = { outcome: 'restored'; status: Organization['status'] } | { outcome: 'unknown' | 'refused' };

function notKnown(name: string, t: TFunction<'organizations'>): RestoreResult {
  showToast({ type: 'warning', message: t('organizations:orgBoard.restore.notKnown', { name }) });
  return { outcome: 'unknown' };
}

/**
 * Restores an archived organization and says what came of it: the one text of
 * the organization list and of the record. Each page then brings its own view
 * up to date.
 */
export async function restoreOrganization(
  org: { id: string; name: string },
  send: (path: string, init: RequestInit) => Promise<Response>,
  t: TFunction<'organizations'>,
): Promise<RestoreResult> {
  const { name } = org;
  let unknown = false;
  try {
    const answer = await runAction({
      request: () => send(`/orgs/organizations/${org.id}/restore`, { method: 'POST' }),
      errorFallback: t('organizations:orgBoard.restore.errors.restore'),
      parseSuccess: restoreAnswer,
      friendly: (code) => {
        if (code === 'MFA_REQUIRED') return t('organizations:orgBoard.restore.errors.mfaRequired');
        if (code === RESTORE_PURGING_ERROR_TEXT) return t('organizations:orgBoard.restore.errors.purging');
        return erasureRefusalText(code, name, t);
      },
      onUnauthorized: handleSessionExpired,
      suppressErrorToast: (httpStatus, code, body) => (unknown = isUnknownOutcome(httpStatus, code, body)),
    });
    if (!answer) return notKnown(name, t);
    const { status, recreateRequired, erasureWithdrawn } = answer;
    const labelKey = statusLabelKeys[status];
    const parts = [
      t('organizations:orgBoard.restore.success', { name, status: labelKey ? t(/* i18n-dynamic */ `settings:${labelKey}`) : status }),
    ];
    if (recreateRequired.length > 0) parts.push(t('organizations:orgBoard.restore.recreateRequiredNote', { items: recreateRequired.join('; ') }));
    if (status === 'suspended') parts.push(t('organizations:orgBoard.restore.suspendedNote'));
    if (erasureWithdrawn) parts.push(t('organizations:orgBoard.restore.erasureWithdrawnNote'));
    showToast({ message: parts.join(' '), type: erasureWithdrawn ? 'warning' : 'success' });
    return { outcome: 'restored', status };
  } catch (err) {
    if (unknown) return notKnown(name, t);
    handleActionError(err, t('organizations:orgBoard.restore.errors.restore'));
    return { outcome: 'refused' };
  }
}
