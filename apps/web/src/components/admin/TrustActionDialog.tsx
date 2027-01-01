import { useEffect, useId, useRef, useState } from 'react';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { useDiscardGuard } from '../settings/useDiscardGuard';
import { DialogError } from './useDialogAction';

export type TrustAction = 'approve' | 'restrict' | 'suspend';

/** As the server counts: without the spaces around it. */
const LEAST: Record<TrustAction, number> = { approve: 8, restrict: 8, suspend: 10 };
const LABEL: Record<TrustAction, string> = { approve: 'Approve', restrict: 'Restrict', suspend: 'Suspend' };

interface TrustActionDialogProps {
  action: TrustAction;
  partner: { name: string; deviceCount: number };
  /** Approve of a restricted partner: one more question follows, and nothing is sent yet. */
  asksAgain: boolean;
  /** A reason that was typed for this partner before. */
  initialReason: string;
  busy: boolean;
  error: string | null;
  onClose: () => void;
  /** Both as they were typed; no email for an action that does not ask for it. */
  onConfirm: (reason: string, confirmEmail: string | null) => void;
}

/** What an action does, in the words of the queue's question; the page of the trust mail says the same. */
export function whatHappens(action: TrustAction, { name, deviceCount }: { name: string; deviceCount: number }, asksAgain: boolean): string {
  if (action === 'suspend') {
    return `${name} is suspended at once. Its users are signed out and disabled, its API keys are revoked, and its billing subscription, if it has one, is canceled. An uninstall is queued for its devices (${deviceCount}). One that does not collect it right away, such as one that is offline, keeps the agent but can no longer connect. A device that was uninstalled has to be enrolled again.`;
  }
  if (action === 'restrict') {
    return `${name} stays in the queue as restricted. Where partner trust is enforced, it can enroll no devices and run nothing on them until it is approved, and its open checkouts are closed.`;
  }
  return asksAgain
    ? `${name} is restricted. You are asked once more before it is approved.`
    : `${name} becomes trusted and leaves the queue. The limits for new partners no longer apply to it.`;
}

/**
 * One window for each action on a partner of the trust queue: what it does, the
 * reason, and for Suspend the email of the administrator who signed in. There is
 * no form around the fields, so Enter in one of them sends nothing. Mount it per
 * question: what is typed lives in it.
 */
export function TrustActionDialog({ action, partner, asksAgain, initialReason, busy, error, onClose, onConfirm }: TrustActionDialogProps) {
  const id = useId();
  const [reason, setReason] = useState(initialReason);
  const [email, setEmail] = useState('');
  const reasonRef = useRef<HTMLTextAreaElement>(null);
  const suspends = action === 'suspend';
  // The two that take something away open on Cancel.
  const startOnCancel = action !== 'approve';
  useEffect(() => {
    if (!startOnCancel) reasonRef.current?.focus();
  }, [startOnCancel]);
  const { requestClose, discardDialog } = useDiscardGuard({ dirty: reason !== initialReason || email !== '', busy, onClose });

  return (
    <>
      <ConfirmDialog
        open
        scrollBody
        startOnCancel={startOnCancel}
        onClose={requestClose}
        onConfirm={() => onConfirm(reason, suspends ? email : null)}
        variant={suspends ? 'destructive' : 'warning'}
        title={`${LABEL[action]} ${partner.name}?`}
        message={<p className="[overflow-wrap:anywhere]">{whatHappens(action, partner, asksAgain)}</p>}
        confirmLabel={asksAgain ? 'Continue' : LABEL[action]}
        confirmDisabled={reason.trim().length < LEAST[action] || (suspends && email.trim() === '')}
        isLoading={busy}
        dialogTestId="trust-queue-action-dialog"
        confirmTestId="trust-queue-action-confirm"
      >
        <div className="space-y-3 text-sm">
          <div className="space-y-1">
            <label htmlFor={`${id}-reason`} className="block font-medium">Reason</label>
            <textarea
              id={`${id}-reason`}
              ref={reasonRef}
              rows={3}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              readOnly={busy}
              required
              aria-describedby={`${id}-least`}
              data-testid="trust-queue-action-reason"
              className="w-full rounded-md border bg-background p-2 focus:outline-hidden focus:ring-2 focus:ring-ring"
            />
            <p id={`${id}-least`} className="text-xs text-muted-foreground">At least {LEAST[action]} characters.</p>
          </div>
          {suspends && (
            <div className="space-y-1">
              <label htmlFor={`${id}-email`} className="block font-medium">Your own account email</label>
              {/* Not type="email": that drops spaces, and the server is to get what was typed. */}
              <input
                id={`${id}-email`}
                type="text"
                inputMode="email"
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                readOnly={busy}
                required
                aria-describedby={`${id}-why`}
                data-testid="trust-queue-action-email"
                className="w-full rounded-md border bg-background p-2 focus:outline-hidden focus:ring-2 focus:ring-ring"
              />
              <p id={`${id}-why`} className="text-xs text-muted-foreground">The email you are signed in with, to confirm the suspension.</p>
            </div>
          )}
          <DialogError message={error} />
        </div>
      </ConfirmDialog>
      {discardDialog}
    </>
  );
}
