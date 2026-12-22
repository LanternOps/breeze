import { useCallback, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { formatDateTime } from '@/lib/dateTimeFormat';
import {
  beginRestoreStart,
  endRestoreStart,
  getServerUnanswered,
  getUnanswered,
  type RestoreKind,
  type RestoreStart,
  subscribeUnanswered,
} from '@/lib/unansweredActions';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import '../../lib/i18n';

/**
 * The start of a restore that has no answer, of one organization and one of the
 * two restore wizards. While there is one, Start stays off: a second restore in
 * place would overwrite what changed since the first. It outlives the wizard,
 * because the way to the restore history can lead away from it.
 */
export function useUnansweredRestore(orgId: string, kind: RestoreKind) {
  const state = useSyncExternalStore(subscribeUnanswered, getUnanswered, getServerUnanswered);
  const begin = useCallback((device: string | null) => beginRestoreStart(orgId, kind, device), [kind, orgId]);
  return {
    unanswered: state.restores.find((start) => start.orgId === orgId && start.kind === kind) ?? null,
    /** Before the request; `end` once its answer says whether the restore started. */
    begin,
    end: endRestoreStart,
  };
}

type RestoreStartUnknownProps = {
  start: RestoreStart;
  /** Shows the history on this page. The VM wizard has none and links to the Restore tab. */
  onShowHistory?: () => void;
};

export function RestoreStartUnknown({ start, onShowHistory }: RestoreStartUnknownProps) {
  const { t } = useTranslation('backup');
  const [asking, setAsking] = useState(false);
  const names = { device: start.device ?? t('restoreWizard.unknownDevice'), time: formatDateTime(new Date(start.at).toISOString()) };
  const linkClass = 'text-xs font-medium underline underline-offset-2 hover:no-underline';
  return (
    <div
      role="alert"
      data-testid="restore-start-unknown"
      className="space-y-2 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm text-foreground"
    >
      <p>{start.kind === 'files' ? t('restoreStartUnknown.files', names) : t('restoreStartUnknown.vm', names)}</p>
      <div className="flex flex-wrap items-center gap-4">
        {onShowHistory ? (
          <button type="button" data-testid="restore-start-unknown-history" onClick={onShowHistory} className={linkClass}>
            {t('restoreStartUnknown.showHistory')}
          </button>
        ) : (
          <a data-testid="restore-start-unknown-history" href="#restore" className={linkClass}>
            {t('restoreStartUnknown.showHistory')}
          </a>
        )}
        <button
          type="button"
          data-testid="restore-start-unknown-allow"
          onClick={() => setAsking(true)}
          className="rounded-md border border-warning/40 px-2.5 py-1 text-xs font-medium hover:bg-warning/10"
        >
          {t('restoreStartUnknown.allow')}
        </button>
      </div>
      <ConfirmDialog
        open={asking}
        onClose={() => setAsking(false)}
        onConfirm={() => endRestoreStart(start.at)}
        title={t('restoreStartUnknown.confirmTitle')}
        message={start.kind === 'files' ? t('restoreStartUnknown.confirmFiles') : t('restoreStartUnknown.confirmVm')}
        confirmLabel={t('restoreStartUnknown.confirm')}
        confirmTestId="restore-start-unknown-confirm"
        dialogTestId="restore-start-unknown-dialog"
      />
    </div>
  );
}
