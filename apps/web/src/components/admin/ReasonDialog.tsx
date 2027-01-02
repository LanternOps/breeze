import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { useDiscardGuard } from '../settings/useDiscardGuard';
import { DialogError } from './useDialogAction';

interface ReasonDialogProps {
  /** Names what the action is about. */
  title: string;
  message: ReactNode;
  reasonLabel: string;
  placeholder: string;
  /** Said under the field while the reason is too short. */
  hint?: string;
  minLength?: number;
  maxLength?: number;
  confirmLabel: string;
  variant?: 'destructive' | 'warning';
  busy: boolean;
  error: string | null;
  onClose: () => void;
  /** Gets the reason without the spaces around it. */
  onConfirm: (reason: string) => void;
  dialogTestId: string;
  reasonTestId: string;
  confirmTestId: string;
  /** Between the message and the reason. */
  children?: ReactNode;
}

/**
 * A question that needs a reason for the audit log. Mount it per target: the
 * typed reason lives in it, and closing the window with one typed asks first.
 */
export function ReasonDialog({
  title, message, reasonLabel, placeholder, hint, minLength = 1, maxLength, confirmLabel, variant,
  busy, error, onClose, onConfirm, dialogTestId, reasonTestId, confirmTestId, children,
}: ReasonDialogProps) {
  const reasonId = useId();
  const hintId = useId();
  const [reason, setReason] = useState('');
  const typed = reason.trim();
  const tooShort = typed.length < minLength;
  const fieldRef = useRef<HTMLTextAreaElement>(null);
  // The scrolling part comes first in the tab order. Not `autoFocus`: that is before the window noted where focus goes back to.
  useEffect(() => fieldRef.current?.focus(), []);
  const { requestClose, discardDialog } = useDiscardGuard({ dirty: typed !== '', busy, onClose });

  return (
    <>
      <ConfirmDialog
        open
        onClose={requestClose}
        onConfirm={() => onConfirm(typed)}
        title={title}
        message={message}
        confirmLabel={confirmLabel}
        variant={variant}
        isLoading={busy}
        scrollBody
        confirmDisabled={tooShort}
        dialogTestId={dialogTestId}
        confirmTestId={confirmTestId}
      >
        <div className="space-y-3 text-sm">
          {children}
          <label htmlFor={reasonId} className="block font-medium">{reasonLabel}</label>
          <textarea
            id={reasonId}
            ref={fieldRef}
            rows={3}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            maxLength={maxLength}
            readOnly={busy}
            required
            placeholder={placeholder}
            aria-describedby={hint && tooShort ? hintId : undefined}
            data-testid={reasonTestId}
            className="w-full rounded-md border bg-background p-2 focus:outline-hidden focus:ring-2 focus:ring-ring"
          />
          {hint && tooShort && <p id={hintId} className="text-xs text-muted-foreground">{hint}</p>}
          <DialogError message={error} />
        </div>
      </ConfirmDialog>
      {discardDialog}
    </>
  );
}
