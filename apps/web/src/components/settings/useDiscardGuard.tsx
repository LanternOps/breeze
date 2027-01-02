import { useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { ConfirmDialog } from '../shared/ConfirmDialog';

type DiscardGuardOptions = {
  /** Closing now loses something. */
  dirty: boolean;
  /** A request is on its way: the window stays. */
  busy?: boolean;
  onClose: () => void;
  /** What to ask. Defaults to the question about unsaved changes. */
  question?: { title: string; message: string; confirmLabel: string };
};

/**
 * Escape and the backdrop of a window that can hold input. `requestClose` goes
 * to the `onClose` of its Dialog; `discardDialog` is rendered beside that
 * Dialog, not in it, so that Escape in the question closes the question only.
 */
export function useDiscardGuard({ dirty, busy = false, onClose, question }: DiscardGuardOptions): {
  requestClose: () => void;
  discardDialog: ReactNode;
} {
  const { t } = useTranslation('settings');
  const [asking, setAsking] = useState(false);
  // Nothing is left to lose: the question goes, and does not come back with the next text.
  useEffect(() => { if (!dirty) setAsking(false); }, [dirty]);

  return {
    requestClose: () => {
      if (busy) return;
      if (dirty) setAsking(true);
      else onClose();
    },
    discardDialog: (
      <ConfirmDialog
        open={asking}
        onClose={() => setAsking(false)}
        onConfirm={() => {
          setAsking(false);
          onClose();
        }}
        variant="warning"
        title={question?.title ?? t('discardChanges.title')}
        message={question?.message ?? t('discardChanges.message')}
        confirmLabel={question?.confirmLabel ?? t('discardChanges.confirm')}
        confirmTestId="settings-discard-confirm"
        dialogTestId="settings-discard-dialog"
      />
    ),
  };
}
