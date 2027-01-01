import { useCallback, useState, type ReactNode } from 'react';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { ActionError } from '@/lib/runAction';
import { UnverifiedOperationError } from './fileOperations';

export type DeviceQuestion = {
  title: string;
  /** What will happen, to what and on which device. */
  message: ReactNode;
  confirmLabel: string;
  variant: 'destructive' | 'warning';
  /** The action. It ends once the list shows what came of it. */
  run: () => Promise<void>;
};

/**
 * The question before a risky action on a device. It keeps what it was opened
 * for, whatever the list reads meanwhile, and closes together with the change in
 * the list. A refusal stays in it with the reason; an outcome that nobody knows
 * closes it, because one more press could do it twice.
 */
export function useDeviceQuestion() {
  const [question, setQuestion] = useState<DeviceQuestion | null>(null);
  const [running, setRunning] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);

  const ask = useCallback((next: DeviceQuestion) => {
    setRefusal(null);
    setQuestion(next);
  }, []);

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
