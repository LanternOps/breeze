import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { navigateTo } from '@/lib/navigation';
import { fetchWithAuth } from '../../stores/auth';
import { ActionError, runAction } from '../../lib/runAction';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import HashLink from '../shared/HashLink';
import ReadFailed from '../shared/ReadFailed';
import { StateRegion } from '../shared/states';
import { showToast } from '../shared/Toast';
import { readListBody } from '../security/readListBody';
import type { PamRule, PamSignerGroup } from './types';
import { useLiveRead } from './useLiveRead';

/**
 * Asks before a signer group is deleted. The server refuses that while a rule uses the group, so the
 * question names those rules. They are read when it opens and at each refresh of the page.
 */
export default function DeleteSignerGroupDialog({ group, liveTick, onClose, onDeleted }: {
  group: PamSignerGroup;
  liveTick: number;
  onClose: () => void;
  onDeleted: () => void;
}) {
  const { t } = useTranslation('security');
  const [deleting, setDeleting] = useState(false);
  // The server refused: what was read before is out of date.
  const [refused, setRefused] = useState(false);
  const read = useLiveRead(
    '/pam/rules',
    async (url, signal) => {
      const body = await readListBody<{ rules?: PamRule[] }>(await fetchWithAuth(url, { signal }));
      if (!Array.isArray(body.rules)) throw new Error('No list of rules in the answer');
      return body.rules.filter((rule) => rule.matchSignerGroupId === group.id);
    },
    (rules) => rules.length > 0,
    liveTick,
  );
  const usedBy = read.data ?? [];
  const failed = read.error !== null || read.stale;
  const checking = !failed && read.loading && (read.data === null || refused);

  const confirmDelete = async () => {
    if (deleting) return;
    setDeleting(true);
    try {
      await runAction({
        request: () => fetchWithAuth(`/pam/signer-groups/${group.id}`, { method: 'DELETE' }),
        errorFallback: t('pamPamSignerGroupsTab.errors.deleteGroup', {
          defaultValue: 'Failed to delete signer group',
        }),
        successMessage: t('pamPamSignerGroupsTab.toasts.groupDeleted', {
          defaultValue: 'Signer group "{{name}}" deleted',
          name: group.name,
        }),
        onUnauthorized: () => void navigateTo('/login', { replace: true }),
      });
      onDeleted();
    } catch (err) {
      // A rule began to use the group meanwhile (runAction said so): the question stays and names it.
      if (err instanceof ActionError && err.status === 409) {
        setDeleting(false);
        setRefused(true);
        read.reload();
        return;
      }
      if (!(err instanceof ActionError)) {
        showToast({
          type: 'error',
          message: t('pamPamSignerGroupsTab.errors.deleteGroup', {
            defaultValue: 'Failed to delete signer group',
          }),
        });
      }
    }
    onClose();
  };

  return (
    <ConfirmDialog
      open
      // Like Cancel, Escape waits for the answer.
      onClose={() => { if (!deleting) onClose(); }}
      onConfirm={() => void confirmDelete()}
      title={t('pamPamSignerGroupsTab.deleteDialog.title', { defaultValue: 'Delete signer group' })}
      message={t('pamPamSignerGroupsTab.deleteDialog.question', { name: group.name })}
      confirmDisabled={checking || usedBy.length > 0}
      confirmLabel={t('pamPamSignerGroupsTab.deleteDialog.confirm', { defaultValue: 'Delete group' })}
      variant="destructive"
      isLoading={deleting}
      confirmTestId="pam-signer-group-delete-confirm"
    >
      <StateRegion label={t('pamPamPage.tabs.rules')}>
        <div className="space-y-2 text-sm">
          {failed && (
            <ReadFailed
              message={t('pamPamSignerGroupsTab.deleteDialog.rulesFailed')}
              onRetry={read.reload}
              retrying={read.loading}
              testId="pam-signer-group-rules-failed"
            />
          )}
          {checking ? (
            <p role="status" className="text-muted-foreground">{t('pamPamSignerGroupsTab.deleteDialog.checking')}</p>
          ) : usedBy.length > 0 ? (
            <>
              <p>{t('pamPamSignerGroupsTab.deleteDialog.usedBy', { count: usedBy.length })}</p>
              <ul className="max-h-48 list-disc space-y-1 overflow-y-auto pl-5 [overflow-wrap:anywhere]" data-testid="pam-signer-group-used-by">
                {usedBy.map((rule) => <li key={rule.id}>{rule.name}</li>)}
              </ul>
              <HashLink hash="rules" className="font-medium text-primary underline underline-offset-2">
                {t('pamPamSignerGroupsTab.deleteDialog.openRules')}
              </HashLink>
            </>
          ) : !failed && (
            <p className="text-muted-foreground">{t('pamPamSignerGroupsTab.deleteDialog.unused')}</p>
          )}
        </div>
      </StateRegion>
    </ConfirmDialog>
  );
}
