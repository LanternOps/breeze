import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { closesForHash, guardHashChange, type HashWork } from '@/lib/unsavedWork';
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
  /**
   * Whether another hash closes the window or changes what it shows, such as
   * Back to the tab before: then it asks first. Both come without the `#`.
   * Defaults to every change but that of a list behind it (its search, filter,
   * order and page), and to none where `holdsPage` is false. Say false for a window that stays open, or that shows its text
   * again when it opens.
   */
  closesOnHash?: boolean | ((next: string, current: string) => boolean);
  /** The question of the page about the cards of a tab: every window lies over it. */
  belowWindows?: boolean;
};

/** The keys of the shared list (`shared/list/useListHashState.ts`), also with the name of their list before them. */
const LIST_KEY = /^(?:[^=]*\.)?(?:filters|group|q|class|sort|page|size)=/;
const shown = (hash: string) => hash.split('&').filter((part) => !LIST_KEY.test(part)).join('&');
const showsAnother = (next: string, current: string) => shown(next) !== shown(current);

/** Part of the question: a window that does not draw it cannot ask, so the step is not held for it. */
function HashStep({ work, below }: { work: HashWork; below: boolean }) {
  const latest = useRef(work);
  latest.current = work;
  useEffect(() => guardHashChange({
    loses: (next, current) => latest.current.loses(next, current),
    busy: () => latest.current.busy(),
    ask: (go) => latest.current.ask(go),
  }, { below }), [below]);
  return null;
}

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
 *
 * Back or a link to another hash of the same page asks in the window's own
 * dialog, if it would close the window (`closesOnHash`). Of two windows over
 * each other only the upper one asks.
 */
export function useDiscardGuard({ dirty, busy = false, onClose, question, holdsPage = true, closesOnHash = holdsPage && showsAnother, belowWindows = false }: DiscardGuardOptions): {
  requestClose: () => void;
  discardDialog: ReactNode;
  release: () => void;
} {
  const { t } = useTranslation('settings');
  const title = question?.title ?? t('discardChanges.title');
  const message = question?.message ?? t('discardChanges.message');
  const releasePage = useUnsavedGuard(holdsPage && dirty, `${title} ${message}`);
  // As in `useUnsavedGuard`: given up until nothing is dirty. Without the page it is one answer for one change.
  const released = useRef(false);
  if (dirty === false) released.current = false;
  const release = useCallback(() => {
    released.current = holdsPage;
    releasePage();
  }, [holdsPage, releasePage]);
  const [asking, setAsking] = useState(false);
  // Nothing is left to lose: the question goes, and does not come back with the next text.
  useEffect(() => { if (dirty === false) setAsking(false); }, [dirty]);
  const isDirty = () => (typeof dirty === 'function' ? dirty() : dirty);
  /** The step to another hash that the question is about; without one it is about closing. */
  const step = useRef<(() => void) | null>(null);

  return {
    release,
    requestClose: () => {
      if (busy) return;
      step.current = null;
      const answered = closesForHash();
      if (isDirty() && !answered) {
        setAsking(true);
        return;
      }
      if (answered) release();
      onClose();
    },
    discardDialog: (
      <>
      {closesOnHash !== false && dirty !== false && (
        <HashStep
          below={belowWindows}
          work={{
            loses: (next, current) =>
              !released.current && isDirty() && (closesOnHash === true || closesOnHash(next, current)),
            busy: () => busy,
            ask: (go) => {
              step.current = go;
              setAsking(true);
            },
          }}
        />
      )}
      <ConfirmDialog
        open={asking}
        onClose={() => setAsking(false)}
        onConfirm={() => {
          setAsking(false);
          if (step.current) {
            step.current();
            return;
          }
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
      </>
    ),
  };
}
