import { useId, useState } from 'react';
import { AlertTriangle } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { useDiscardGuard } from '../settings/useDiscardGuard';

export interface RevokeAccessDialogProps {
  /** Names what loses its access. */
  title: string;
  description: string;
  /** Said when nothing else is left after this one. */
  lastOne?: { title: string; description: string };
  reasonPlaceholder: string;
  confirmLabel: string;
  busy: boolean;
  onClose: () => void;
  /** `reason` is trimmed; undefined when nothing was typed. */
  onConfirm: (reason: string | undefined) => void;
}

/**
 * The question before a person takes the access of one of their phones or apps
 * away. Mount it per target: the typed reason lives in it, and closing the
 * window with a reason typed asks first.
 */
export function RevokeAccessDialog({ title, description, lastOne, reasonPlaceholder, confirmLabel, busy, onClose, onConfirm }: RevokeAccessDialogProps) {
  const { t } = useTranslation('common');
  const reasonId = useId();
  const [reason, setReason] = useState('');
  const typed = reason.trim();
  const { requestClose, discardDialog } = useDiscardGuard({ dirty: typed !== '', busy, onClose });

  return (
    <>
      <ConfirmDialog
        open
        onClose={requestClose}
        onConfirm={() => onConfirm(typed || undefined)}
        title={title}
        message={description}
        confirmLabel={confirmLabel}
        isLoading={busy}
        dialogTestId="account-revoke-dialog"
        confirmTestId="account-revoke-confirm"
      >
        <div className="space-y-3 text-sm">
          {lastOne && (
            <div className="flex gap-2 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-warning-strong">
              <AlertTriangle className="mt-0.5 h-4 w-4 flex-none" aria-hidden />
              <p><strong>{lastOne.title}</strong> {lastOne.description}</p>
            </div>
          )}
          <label htmlFor={reasonId} className="block font-medium">{t('account.reason')}</label>
          <textarea
            id={reasonId}
            rows={2}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            maxLength={500}
            readOnly={busy}
            placeholder={reasonPlaceholder}
            data-testid="account-revoke-reason"
            className="w-full rounded-md border bg-background p-2 focus:outline-hidden focus:ring-2 focus:ring-ring"
          />
        </div>
      </ConfirmDialog>
      {discardDialog}
    </>
  );
}
