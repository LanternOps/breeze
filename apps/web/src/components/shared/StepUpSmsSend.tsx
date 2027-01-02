import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { sendStepUpSmsCode } from '@/lib/mfaStepUp';

/** Sending the text-message code of a step-up. `reset` forgets a code that was used, or was for something else. */
export function useStepUpSms() {
  const [sent, setSent] = useState(false);
  const [sending, setSending] = useState(false);
  const [failed, setFailed] = useState(false);
  // An answer that arrives after a reset or an unmount belongs to nothing on screen.
  const attempt = useRef(0);
  useEffect(() => () => { attempt.current += 1; }, []);

  const reset = useCallback(() => {
    attempt.current += 1;
    setSent(false);
    setSending(false);
    setFailed(false);
  }, []);

  const send = async () => {
    if (sending) return;
    const mine = ++attempt.current;
    setSending(true);
    setFailed(false);
    let ok = true;
    try {
      await sendStepUpSmsCode();
    } catch {
      ok = false;
    }
    if (attempt.current !== mine) return;
    setSending(false);
    if (ok) setSent(true);
    else setFailed(true);
  };

  return { sent, sending, failed, send, reset };
}

/** The button stays after a code was sent, for a message that never arrives. */
export function StepUpSmsSend({ sms, testId, disabled }: {
  sms: ReturnType<typeof useStepUpSms>;
  testId: string;
  disabled?: boolean;
}) {
  const { t } = useTranslation();
  return (
    <div className="space-y-2">
      <button
        type="button"
        data-testid={testId}
        disabled={disabled}
        // Not `disabled` while it sends: it would drop the focus of whoever just pressed it.
        aria-disabled={sms.sending || undefined}
        onClick={() => void sms.send()}
        className="h-10 rounded-md border px-4 text-sm font-medium transition hover:bg-muted disabled:opacity-50 aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
      >
        {t('security:secondFactorStepUp.sendSms')}
      </button>
      <p role="status" className="text-xs text-muted-foreground">
        {sms.sent && !sms.sending && !sms.failed ? t('security:secondFactorStepUp.smsSent') : ''}
      </p>
      {sms.failed && <p role="alert" className="text-sm text-destructive">{t('security:secondFactorStepUp.smsSendFailed')}</p>}
    </div>
  );
}
