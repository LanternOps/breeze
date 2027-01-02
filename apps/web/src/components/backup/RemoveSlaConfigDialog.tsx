import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { fetchWithAuth } from '../../stores/auth';
import { handleActionError, mayHaveHappened, runAction } from '../../lib/runAction';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { showToast } from '../shared/Toast';
import { saidOnlyWhile, startedInOrg } from './orgOfAction';
import type { SLAConfig } from './slaTypes';

/**
 * The question before an SLA configuration is removed, and the removal. The
 * server deletes the configuration with all its breach events; backups and
 * devices are not touched.
 */
export function RemoveSlaConfigDialog({ config, targets, onClose, onEnded }: {
  config: SLAConfig;
  /** The devices and the groups it covers, one line each. */
  targets: string[];
  onClose: () => void;
  /** The server answered or may have acted: what the page shows is old. */
  onEnded: (removed: boolean) => void;
}) {
  const { t } = useTranslation('backup');
  const [removing, setRemoving] = useState(false);

  const remove = async () => {
    const stays = startedInOrg();
    setRemoving(true);
    let removed = false;
    try {
      await runAction(saidOnlyWhile(stays, {
        request: () => fetchWithAuth(`/backup/sla/configs/${config.id}`, { method: 'DELETE' }),
        errorFallback: t('sLADashboard.removal.failed'),
        successMessage: t('sLADashboard.removal.done', { name: config.name }),
        // Not found: somebody else was faster.
        friendly: (_code, message, body) => (
          (body as { error?: unknown } | null)?.error === 'SLA config not found' ? t('sLADashboard.removal.gone') : message
        ),
        suppressErrorToast: (status) => status === 0 || status >= 500,
      }));
      removed = true;
    } catch (err) {
      if (!mayHaveHappened(err)) handleActionError(err, t('sLADashboard.removal.failed'));
      else if (stays()) showToast({ type: 'error', message: t('sLADashboard.removal.notKnown') });
    }
    onClose();
    onEnded(removed);
  };

  return (
    <ConfirmDialog
      open
      onClose={onClose}
      onConfirm={() => void remove()}
      isLoading={removing}
      title={t('sLADashboard.removal.title', { name: config.name })}
      message={(
        <div className="space-y-2">
          {targets.length > 0 ? (
            <>
              <p>{config.isActive ? t('sLADashboard.removal.loses') : t('sLADashboard.removal.covers')}</p>
              <div className="text-foreground">{targets.map((line) => <p key={line}>{line}</p>)}</div>
            </>
          ) : <p>{t('sLADashboard.removal.noTargets')}</p>}
          <p>{t('sLADashboard.removal.events')}</p>
          <p>{t('sLADashboard.removal.stays')}</p>
          {config.isActive && <p>{t('sLADashboard.removal.switchOffInstead')}</p>}
        </div>
      )}
      confirmLabel={t('common:actions.remove')}
      confirmTestId="sla-remove-confirm"
      dialogTestId="sla-remove-dialog"
    />
  );
}
