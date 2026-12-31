import '@/lib/i18n';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { formatDateTime } from '@/lib/dateTimeFormat';
import ChangeEmailDialog, { emailChangeFactors, type EmailAccount, type EmailChangeAnswer } from './ChangeEmailDialog';

type Props = {
  account: EmailAccount;
  /** null = not known (yet, or the list could not be read). */
  passkeyCount: number | null;
  /** `false`: the organization allows no text messages. Absent = not known. */
  smsAllowed?: boolean;
  /** What an answer of the server says anew about the account. */
  onChange: (part: Partial<EmailAccount>) => void;
};

/** The address on the profile page, the way to change it, and the change that waits for its link. */
export default function EmailAddressField({ account, passkeyCount, smsAllowed, onChange }: Props) {
  const { t } = useTranslation('settings');
  // The address that the open form starts with; null = closed.
  const [formAddress, setFormAddress] = useState<string | null>(null);
  // What became of the mail, for the change asked for on this visit. After a
  // reload the server says only that the change is open, and so does the page.
  const [lastSend, setLastSend] = useState<{ newEmail: string; sent: boolean } | null>(null);

  const { email, pendingEmail, pendingEmailRequestedAt } = account;
  const cannotChange = account.hasPassword === false && passkeyCount === 0 && emailChangeFactors(account, 0).length === 0;
  const send = lastSend && lastSend.newEmail === pendingEmail ? lastSend : null;
  const words = { newEmail: pendingEmail ?? '', oldEmail: email };

  const handleAnswer = (answer: EmailChangeAnswer) => {
    if (!answer.pendingEmail) {
      // Nothing was asked for, because the address is that one already.
      onChange({ email: answer.email ?? email });
      return;
    }
    setLastSend({ newEmail: answer.pendingEmail, sent: answer.verificationSent === true });
    onChange({
      email: answer.email ?? email,
      pendingEmail: answer.pendingEmail,
      pendingEmailRequestedAt: answer.pendingEmailRequestedAt ?? null,
    });
    setFormAddress(null);
  };

  return (
    <div className="space-y-2">
      <label htmlFor="email" className="text-sm font-medium">{t('profilePage.email')}</label>
      <div className="flex gap-2">
        <input
          id="email"
          type="email"
          value={email}
          disabled
          className="h-10 w-full min-w-0 rounded-md border bg-muted px-3 text-sm text-muted-foreground"
        />
        {!cannotChange && (
          <button
            type="button"
            onClick={() => setFormAddress('')}
            aria-label={t('profilePage.emailChange.title')}
            className="inline-flex h-10 shrink-0 items-center justify-center rounded-md border px-4 text-sm font-medium transition hover:bg-muted"
            data-testid="change-email-open"
          >
            {t('profilePage.emailChange.change')}
          </button>
        )}
      </div>
      {cannotChange && (
        <p className="text-xs text-muted-foreground">{t('profilePage.emailChange.cannotChangeHere')}</p>
      )}
      {/* Always there, so that a screen reader hears what comes into it. */}
      <div role="status" data-testid="change-email-pending">
        {pendingEmail && (
          <div className="space-y-1 rounded-md border bg-muted/30 px-3 py-2 text-sm wrap-anywhere">
            <p className={send?.sent === false ? 'text-destructive' : undefined}>
              {send?.sent === false
                ? t('profilePage.emailChange.linkNotSent', words)
                : send
                  ? t('profilePage.emailChange.linkSent', words)
                  : t('profilePage.emailChange.linkOpen', words)}
            </p>
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs">
              {pendingEmailRequestedAt && (
                <span className="text-muted-foreground">
                  {t('profilePage.emailChange.requestedAt', { date: formatDateTime(pendingEmailRequestedAt) })}
                </span>
              )}
              {!cannotChange && (
                <button type="button" onClick={() => setFormAddress(pendingEmail)} className="font-medium text-primary hover:underline">
                  {t('profilePage.emailChange.sendNewLink')}
                </button>
              )}
            </div>
          </div>
        )}
      </div>
      {formAddress !== null && (
        <ChangeEmailDialog
          account={account}
          passkeyCount={passkeyCount ?? 0}
          smsAllowed={smsAllowed}
          initialAddress={formAddress}
          onClose={() => setFormAddress(null)}
          onAnswer={handleAnswer}
          onProofs={onChange}
        />
      )}
    </div>
  );
}
