import { useEffect, useId, useRef, useState } from 'react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import { formatNumber } from '@/lib/i18n/format';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { useDiscardGuard } from '../settings/useDiscardGuard';
import { needsSecondFactor, signInAgain } from './secondFactorNeeded';
import { DialogError } from './useDialogAction';

export type TrustAction = 'approve' | 'restrict' | 'suspend';

/** As the server counts: without the spaces around it. */
const LEAST: Record<TrustAction, number> = { approve: 8, restrict: 8, suspend: 10 };

type T = TFunction<'admin'>;

const labelOf = (t: T, action: TrustAction): string => ({
  approve: t('admin.trustQueue.actions.approve'),
  restrict: t('admin.trustQueue.actions.restrict'),
  suspend: t('admin.trustQueue.actions.suspend'),
}[action]);
const titleOf = (t: T, action: TrustAction, name: string): string => ({
  approve: t('admin.trustQueue.dialog.title.approve', { name }),
  restrict: t('admin.trustQueue.dialog.title.restrict', { name }),
  suspend: t('admin.trustQueue.dialog.title.suspend', { name }),
}[action]);

interface TrustActionDialogProps {
  action: TrustAction;
  partner: { name: string; deviceCount: number };
  /** Approve of a restricted partner: one more question follows, and nothing is sent yet. */
  asksAgain: boolean;
  /** A reason that was typed for this partner before. */
  initialReason: string;
  busy: boolean;
  error: string | null;
  /** The server's code of `error`: a missing second factor gets a button to sign in again. */
  errorCode?: string;
  onClose: () => void;
  /** Both as they were typed; no email for an action that does not ask for it. */
  onConfirm: (reason: string, confirmEmail: string | null) => void;
}

/** What an action does, in the words of the queue's question; the page of the trust mail says the same. */
export function whatHappens(t: T, action: TrustAction, { name, deviceCount }: { name: string; deviceCount: number }, asksAgain: boolean): string {
  if (action === 'suspend') return t('admin.trustQueue.dialog.happens.suspend', { name, devices: formatNumber(deviceCount) });
  if (action === 'restrict') return t('admin.trustQueue.dialog.happens.restrict', { name });
  return asksAgain ? t('admin.trustQueue.dialog.happens.approveAsksAgain', { name }) : t('admin.trustQueue.dialog.happens.approve', { name });
}

/** Signing in again leaves the page, and a typed reason with it. Says so wherever `DialogError` offers the button. */
export const withReasonLost = (t: T, error: string | null, code: string | undefined): string | null =>
  error && needsSecondFactor(403, code) && signInAgain() ? `${error} ${t('admin.trustQueue.dialog.reasonLost')}` : error;

/**
 * One window for each action on a partner of the trust queue: what it does, the
 * reason, and for Suspend the email of the administrator who signed in. There is
 * no form around the fields, so Enter in one of them sends nothing. Mount it per
 * question: what is typed lives in it.
 */
export function TrustActionDialog({ action, partner, asksAgain, initialReason, busy, error, errorCode, onClose, onConfirm }: TrustActionDialogProps) {
  const { t } = useTranslation('admin');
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
        title={titleOf(t, action, partner.name)}
        message={<p className="[overflow-wrap:anywhere]">{whatHappens(t, action, partner, asksAgain)}</p>}
        confirmLabel={asksAgain ? t('admin.trustQueue.dialog.continue') : labelOf(t, action)}
        confirmDisabled={reason.trim().length < LEAST[action] || (suspends && email.trim() === '')}
        isLoading={busy}
        dialogTestId="trust-queue-action-dialog"
        confirmTestId="trust-queue-action-confirm"
      >
        <div className="space-y-3 text-sm">
          <div className="space-y-1">
            <label htmlFor={`${id}-reason`} className="block font-medium">{t('admin.trustQueue.dialog.reason')}</label>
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
            <p id={`${id}-least`} className="text-xs text-muted-foreground">{t('admin.trustQueue.dialog.least', { least: LEAST[action] })}</p>
          </div>
          {suspends && (
            <div className="space-y-1">
              <label htmlFor={`${id}-email`} className="block font-medium">{t('admin.trustQueue.dialog.email')}</label>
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
              <p id={`${id}-why`} className="text-xs text-muted-foreground">{t('admin.trustQueue.dialog.emailWhy')}</p>
            </div>
          )}
          <DialogError message={withReasonLost(t, error, errorCode)} code={errorCode} />
        </div>
      </ConfirmDialog>
      {discardDialog}
    </>
  );
}
