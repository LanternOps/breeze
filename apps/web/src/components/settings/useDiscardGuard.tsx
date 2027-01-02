import { useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { useUnsavedGuard } from './partnerSettings/useUnsavedGuard';

type DiscardGuardOptions = {
  /** Closing now loses something. A function is read at each attempt, for input that changes without a render here. */
  dirty: boolean | (() => boolean);
  /** A request is on its way: the window stays. */
  busy?: boolean;
  onClose: () => void;
  /** What to ask. Defaults to the question about unsaved changes. */
  question?: { title: string; message: string; confirmLabel: string };
  /**
   * False where the page registers the same edits itself (`useUnsavedGuard`,
   * `useUnsavedForm`) and knows better when they are settled, or where the
   * question is about another action than leaving.
   */
  holdsPage?: boolean;
};

/**
 * Escape and the backdrop of a window that can hold input. `requestClose` goes
 * to the `onClose` of its Dialog; `discardDialog` is rendered beside that
 * Dialog, not in it, so that Escape in the question closes the question only.
 *
 * What is dirty also holds the page: a link, Back, a switch of the organization
 * and a reload ask the same question (`lib/unsavedWork.ts`), also while `busy`.
 * So `dirty` has to be false while the window is not open, and a window that
 * goes to another page after it saved calls `release` first: the next render,
 * in which nothing is dirty any more, comes too late for that.
 */
export function useDiscardGuard({ dirty, busy = false, onClose, question, holdsPage = true }: DiscardGuardOptions): {
  requestClose: () => void;
  discardDialog: ReactNode;
  release: () => void;
} {
  const { t } = useTranslation('settings');
  const title = question?.title ?? t('discardChanges.title');
  const message = question?.message ?? t('discardChanges.message');
  const release = useUnsavedGuard(holdsPage && dirty, `${title} ${message}`);
  const [asking, setAsking] = useState(false);
  // Nothing is left to lose: the question goes, and does not come back with the next text.
  useEffect(() => { if (dirty === false) setAsking(false); }, [dirty]);

  return {
    release,
    requestClose: () => {
      if (busy) return;
      if (typeof dirty === 'function' ? dirty() : dirty) setAsking(true);
      else onClose();
    },
    discardDialog: (
      <ConfirmDialog
        open={asking}
        onClose={() => setAsking(false)}
        onConfirm={() => {
          setAsking(false);
          // Answered: what closing does next, such as going to another page, is not asked about again.
          release();
          onClose();
        }}
        variant="warning"
        title={title}
        message={message}
        confirmLabel={question?.confirmLabel ?? t('discardChanges.confirm')}
        confirmTestId="settings-discard-confirm"
        dialogTestId="settings-discard-dialog"
      />
    ),
  };
}
