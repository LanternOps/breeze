import { useCallback, useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { ActionError } from '@/lib/runAction';
import { UnverifiedOperationError } from './fileOperations';

export type DeviceQuestion = {
  title: string;
  /** What will happen, to what and on which device. */
  message: ReactNode;
  confirmLabel: string;
  variant: 'destructive' | 'warning';
  /** The `data-row` of the list entry it is about. */
  row: string;
  /** The action. It ends once the list shows what came of it. */
  run: () => Promise<void>;
};

/**
 * An action can take the button it was started with: the row is gone, or the
 * button is off now. Then the keyboard goes on from the row's name, or from the
 * search when there is no row. A focus that is somewhere stays there.
 */
export function keepFocus(list: HTMLElement | null, row: string) {
  const at = document.activeElement;
  if (at && at !== document.body && !(at instanceof HTMLButtonElement && at.disabled)) return;
  const names = Array.from(list?.querySelectorAll<HTMLElement>('[data-row]') ?? []);
  (names.find((name) => name.dataset.row === row) ?? list?.querySelector<HTMLElement>('input'))?.focus();
}

/** Names of the entries an action runs on now; each ends on its own. */
export function useBusyRows() {
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  const mark = useCallback((row: string, on: boolean) => setBusy((before) => {
    const next = new Set(before);
    if (on) next.add(row);
    else next.delete(row);
    return next;
  }), []);
  return [busy, mark] as const;
}

/**
 * The question before a risky action on a device. It keeps what it was opened
 * for, whatever the list reads meanwhile, and closes together with the change in
 * the list. A refusal stays in it with the reason; an outcome that nobody knows
 * closes it, because one more press could do it twice.
 */
export function useDeviceQuestion(list: RefObject<HTMLElement | null>) {
  const [question, setQuestion] = useState<DeviceQuestion | null>(null);
  const [running, setRunning] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);

  const ask = useCallback((next: DeviceQuestion) => {
    setRefusal(null);
    setQuestion(next);
  }, []);

  // After the dialog gave the focus back to the button that opened it, if it could.
  const askedFor = useRef<string | null>(null);
  useEffect(() => {
    if (question) {
      askedFor.current = question.row;
    } else if (askedFor.current !== null) {
      keepFocus(list.current, askedFor.current);
      askedFor.current = null;
    }
  }, [question, list]);

  const answer = async () => {
    if (!question) return;
    setRunning(true);
    setRefusal(null);
    try {
      await question.run();
      setQuestion(null);
    } catch (error) {
      console.error('[RemoteTools] An action on the device failed:', error);
      // A 401 is the redirect's to tell.
      if (error instanceof UnverifiedOperationError || (error instanceof ActionError && error.status === 401)) setQuestion(null);
      else setRefusal(error instanceof Error ? error.message : String(error));
    } finally {
      setRunning(false);
    }
  };

  const dialog = question && (
    <ConfirmDialog
      open
      title={question.title}
      message={question.message}
      confirmLabel={question.confirmLabel}
      variant={question.variant}
      isLoading={running}
      onClose={() => setQuestion(null)}
      onConfirm={() => void answer()}
      confirmTestId="device-question-confirm"
    >
      {refusal && (
        <p role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
          {refusal}
        </p>
      )}
    </ConfirmDialog>
  );

  return { ask, running, dialog };
}
