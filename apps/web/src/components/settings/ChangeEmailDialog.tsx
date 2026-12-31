import '@/lib/i18n';
import { useId, useRef, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { fetchWithAuth, useAuthStore, type MfaMethod } from '../../stores/auth';
import { isValidEmail } from '@/lib/email';
import { mintStepUpGrant, sendStepUpSmsCode, StepUpMintError } from '@/lib/mfaStepUp';
import { navigateTo } from '@/lib/navigation';
import { ActionError, runAction } from '@/lib/runAction';
import { claimSamePageHashClick } from '@/lib/samePageHashClick';
import { Dialog } from '../shared/Dialog';
import { pickReauthTier } from './StepUpPrompt';
import { useDiscardGuard } from './useDiscardGuard';
import { useUnsavedForm } from './unsavedForms';

/** What `GET /users/me` tells of the account, as far as its address is concerned. */
export type EmailAccount = {
  email: string;
  /** `false`: no password to ask for. Absent = unknown, read as "has one", as on the rest of the page. */
  hasPassword?: boolean;
  mfaEnabled?: boolean;
  mfaMethod?: MfaMethod | null;
  totpEnrolled?: boolean;
  pendingEmail?: string | null;
  pendingEmailRequestedAt?: string | null;
};

export type EmailChangeAnswer = {
  email?: string;
  pendingEmail?: string | null;
  pendingEmailRequestedAt?: string | null;
  verificationSent?: boolean;
};

export type EmailFactor = 'passkey' | 'totp' | 'sms';

/** The factors the account can confirm with, strongest first; none = the server asks for none. */
export function emailChangeFactors(account: EmailAccount, passkeyCount: number): EmailFactor[] {
  const method = account.mfaMethod ?? null;
  const tier = pickReauthTier(method === 'passkey' ? Math.max(passkeyCount, 1) : passkeyCount, method, account.totpEnrolled);
  const sms: EmailFactor[] = account.mfaEnabled && method === 'sms' ? ['sms'] : [];
  if (tier === 'passkey') return account.totpEnrolled || method === 'totp' ? ['passkey', 'totp'] : ['passkey', ...sms];
  if (tier === 'totp') return ['totp'];
  if (sms.length > 0) return sms;
  // A protected account from before the method was recorded has an authenticator app.
  return account.mfaEnabled ? ['totp'] : [];
}

/** A grant that the server has not used up. It lives 300 s there; one held longer than this is minted again. */
const GRANT_REUSE_MS = 4 * 60 * 1000;
type HeldGrant = { id: string; sessionGeneration: number; mintedAt: number };

type AnswerBody = Record<string, unknown>;
const bodyOf = (err: ActionError): AnswerBody =>
  (err.body && typeof err.body === 'object' ? err.body : {}) as AnswerBody;

/** As on the page's other changes: a 5xx can come from past the point where the grant was used up. */
const grantStillUsable = (status: number, body: AnswerBody) =>
  status < 500 && body.stepUpGrantConsumed !== true && body.error !== 'existing_factor_step_up_required';

const isWrongPassword = (body: unknown) =>
  (body as { code?: unknown } | null)?.code === 'invalid_credentials';

type FormError = { text: string; href?: string };

type Props = {
  account: EmailAccount;
  passkeyCount: number;
  /** The address the form starts with: that of the open change, for a new link. */
  initialAddress: string;
  onClose: () => void;
  onAnswer: (answer: EmailChangeAnswer) => void;
  /** What the account proves itself with, read again because the server asked for something else. */
  onProofs: (proofs: Pick<EmailAccount, 'hasPassword' | 'mfaEnabled' | 'mfaMethod' | 'totpEnrolled'>) => void;
};

/**
 * Asks for a change of the own address (`PATCH /users/me`). The server keeps the
 * present one until the link in the mail to the new one is opened, and never
 * says whether the new one belongs to somebody else: nor does this form.
 *
 * Mount it while it is open: what was typed, and the grant, go when it goes.
 */
export default function ChangeEmailDialog({ account, passkeyCount, initialAddress, onClose, onAnswer, onProofs }: Props) {
  const { t } = useTranslation('settings');
  const id = useId();
  const [address, setAddress] = useState(initialAddress);
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [chosen, setChosen] = useState<EmailFactor | null>(null);
  // The server asked for a factor that the page did not know of.
  const [factorDemanded, setFactorDemanded] = useState(false);
  const [grant, setGrant] = useState<HeldGrant | null>(null);
  const [smsSent, setSmsSent] = useState(false);
  const [error, setError] = useState<FormError | null>(null);
  const [busy, setBusy] = useState(false);
  const working = useRef(false);

  const hasPassword = account.hasPassword !== false;
  const known = emailChangeFactors(account, passkeyCount);
  const factors: EmailFactor[] = known.length > 0 || !factorDemanded ? known : ['passkey'];
  const factor = chosen && factors.includes(chosen) ? chosen : factors[0];
  const otherFactor = factors.find((other) => other !== factor);

  const dirty = address !== initialAddress || password !== '' || code !== '';
  useUnsavedForm(dirty);
  const { requestClose, discardDialog } = useDiscardGuard({ dirty, busy, onClose });

  const factorErrorText = (err: unknown): string => {
    if (err instanceof Error && (err.name === 'NotAllowedError' || err.name === 'AbortError')) {
      return t('profilePage.passkeyConfirmationCanceled');
    }
    if (!(err instanceof StepUpMintError)) {
      return err instanceof TypeError ? t('profilePage.emailChange.noConnection') : t('profilePage.emailChange.failed');
    }
    if (err.status === 429) return t('profilePage.passkeyStepUpTooManyAttempts');
    if (err.responseCode === 'mfa_proof_invalid' || err.status === 400) {
      if (factor === 'passkey') return t('profilePage.passkeyProofRejected');
      return factor === 'totp' ? t('profilePage.authenticatorCodeRejectedWaitForNext') : t('profilePage.passkeyStepUpIncorrectCode');
    }
    if (err.status !== undefined && err.status >= 500) return t('profilePage.emailChange.failed');
    return t('profilePage.emailChange.confirmAgain');
  };

  const refusal = (err: ActionError): FormError => {
    const body = bodyOf(err);
    if (err.status === 0) return { text: t('profilePage.emailChange.noConnection') };
    if (err.status === 401) return { text: t('profilePage.emailChange.wrongPassword') };
    if (err.status === 429) {
      const seconds = Number(body.retryAfter ?? body.retryAfterSeconds);
      return {
        text: seconds > 0
          ? t('profilePage.emailChange.tooManyTries', { minutes: Math.ceil(seconds / 60) })
          : t('profilePage.passkeyStepUpTooManyAttempts'),
      };
    }
    if (body.error === 'mfa_enrollment_required') {
      const href = typeof body.enrollUrl === 'string' && /^\/(?![/\\])/.test(body.enrollUrl) ? body.enrollUrl : '/auth/mfa/setup';
      return { text: t('profilePage.emailChange.setUpFactorFirst'), href };
    }
    if (body.error === 'existing_factor_step_up_required') return { text: t('profilePage.emailChange.confirmAgain') };
    if (err.status === 403) {
      // These two carry no code. A test reads their words in the route.
      if (String(body.error).includes('SSO provider')) return { text: t('profilePage.emailChange.managedBySso') };
      if (String(body.error).startsWith('This account cannot change')) return { text: t('profilePage.emailChange.cannotChangeHere') };
    }
    const fields = (body.details as { fieldErrors?: { email?: unknown } } | undefined)?.fieldErrors;
    if (err.status === 400 && fields?.email) return { text: t('profilePage.emailChange.invalidAddress') };
    if (err.status === 400 && !hasPassword) return { text: t('profilePage.emailChange.passwordRequired') };
    return { text: t('profilePage.emailChange.failed') };
  };

  const patch = (payload: Record<string, string>) => fetchWithAuth('/users/me', {
    method: 'PATCH',
    body: JSON.stringify(payload),
    // A 401 here is most often a wrong password. Replaying it would count as a
    // second try, and end the session.
    skipUnauthorizedRetry: true,
  });

  const request = async (payload: Record<string, string>): Promise<Response> => {
    const answer = await patch(payload);
    if (answer.status !== 401 || isWrongPassword(await answer.clone().json().catch(() => null))) return answer;
    // The access token ran out. A plain read renews it, or finds the session over.
    const renewed = await fetchWithAuth('/users/me');
    if (renewed.ok) return patch(payload);
    return renewed.status === 401 ? answer : renewed;
  };

  /** The page was read before the account got (or lost) a password or a factor: ask for what it has now. */
  const readProofs = async () => {
    try {
      const response = await fetchWithAuth('/users/me');
      if (!response.ok) return;
      const { hasPassword: password, mfaEnabled, mfaMethod, totpEnrolled } = await response.json() as EmailAccount;
      onProofs({ hasPassword: password, mfaEnabled, mfaMethod, totpEnrolled });
    } catch {
      // The form still offers the passkey, and the refusal is said either way.
    }
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    // The dialog is drawn elsewhere, but React still hands its events to the profile form around it.
    event.stopPropagation();
    if (working.current) return;

    const email = address.trim();
    if (!isValidEmail(email)) return setError({ text: t('profilePage.emailChange.invalidAddress') });
    if (email.toLowerCase() === account.email.toLowerCase()) return setError({ text: t('profilePage.emailChange.sameAddress') });
    if (hasPassword && !password) return setError({ text: t('profilePage.emailChange.passwordRequired') });

    const { sessionGeneration } = useAuthStore.getState();
    let held = grant && grant.sessionGeneration === sessionGeneration && Date.now() - grant.mintedAt < GRANT_REUSE_MS ? grant : null;
    if (factor && !held) {
      if (grant) {
        setGrant(null);
        if (factor !== 'passkey') return setError({ text: t('profilePage.emailChange.confirmAgain') });
      }
      if (factor !== 'passkey' && code.length !== 6) return setError({ text: t('profilePage.emailChange.codeRequired') });
    }

    working.current = true;
    setBusy(true);
    setError(null);
    try {
      if (factor && !held) {
        try {
          const grantId = await mintStepUpGrant({
            // The operation that this route's check of the factor is bound to.
            operation: 'add_factor',
            reauth: factor === 'passkey' ? { method: 'passkey' } : { method: factor, code },
          });
          held = { id: grantId, sessionGeneration, mintedAt: Date.now() };
          setGrant(held);
          setCode('');
        } catch (err) {
          const canceled = err instanceof Error && (err.name === 'NotAllowedError' || err.name === 'AbortError');
          if (!canceled) setPassword('');
          setCode('');
          setError({ text: factorErrorText(err) });
          return;
        }
      }

      const answer = await runAction<EmailChangeAnswer>({
        request: () => request({
          email,
          ...(hasPassword ? { currentPassword: password } : {}),
          ...(held ? { stepUpGrantId: held.id } : {}),
        }),
        errorFallback: t('profilePage.emailChange.failed'),
        treatUnauthorizedAsError: isWrongPassword,
        onUnauthorized: () => { void navigateTo('/login', { replace: true }); },
        // The form says it, beside what has to be corrected.
        suppressErrorToast: () => true,
      });
      onAnswer(answer);
      // The page showed an older address: the typed one is the account's by now.
      if (!answer.pendingEmail) setError({ text: t('profilePage.emailChange.sameAddress') });
    } catch (err) {
      setPassword('');
      setCode('');
      if (!(err instanceof ActionError)) return setError({ text: t('profilePage.emailChange.failed') });
      const body = bodyOf(err);
      // The session is over: the redirect is on its way.
      if (err.status === 401 && !isWrongPassword(body)) return;
      const demanded = body.error === 'existing_factor_step_up_required';
      if (demanded) setFactorDemanded(true);
      if ((demanded && known.length === 0) || (err.status === 400 && !hasPassword)) await readProofs();
      if (!grantStillUsable(err.status, body)) {
        setGrant(null);
        setSmsSent(false);
      }
      setError(refusal(err));
    } finally {
      working.current = false;
      setBusy(false);
    }
  };

  const sendSmsCode = async () => {
    if (working.current) return;
    working.current = true;
    setBusy(true);
    setError(null);
    setSmsSent(false);
    try {
      await sendStepUpSmsCode();
      setSmsSent(true);
    } catch (err) {
      setError({
        text: err instanceof StepUpMintError && err.status === 429
          ? t('profilePage.passkeyStepUpTooManyAttempts')
          : t('profilePage.failedToSendVerificationCode'),
      });
    } finally {
      working.current = false;
      setBusy(false);
    }
  };

  const inputClass = 'h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring';
  const secondaryButtonClass = 'inline-flex h-10 items-center justify-center rounded-md border px-4 text-sm font-medium transition hover:bg-muted disabled:cursor-not-allowed disabled:opacity-60';

  return (
    <>
      <Dialog open onClose={requestClose} title={t('profilePage.emailChange.title')} labelledBy={`${id}-title`} maxWidth="md" className="max-h-full overflow-y-auto p-6">
        <form noValidate onSubmit={(event) => { void submit(event); }} className="space-y-4" data-testid="change-email-form">
          <div className="space-y-1">
            <h2 id={`${id}-title`} className="text-lg font-semibold">{t('profilePage.emailChange.title')}</h2>
            <p className="text-sm text-muted-foreground wrap-anywhere">
              {t('profilePage.emailChange.intro', { oldEmail: account.email })}
            </p>
          </div>

          <div className="space-y-2">
            <label htmlFor={`${id}-address`} className="text-sm font-medium">{t('profilePage.emailChange.newAddress')}</label>
            <input
              id={`${id}-address`}
              type="email"
              autoComplete="email"
              autoFocus
              value={address}
              onChange={(e) => setAddress(e.target.value)}
              disabled={busy}
              className={inputClass}
              data-testid="change-email-address"
            />
          </div>

          {hasPassword && (
            <div className="space-y-2">
              <label htmlFor={`${id}-password`} className="text-sm font-medium">{t('profilePage.currentPassword')}</label>
              <input
                id={`${id}-password`}
                type="password"
                autoComplete="current-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                disabled={busy}
                className={inputClass}
                data-testid="change-email-password"
              />
            </div>
          )}

          {factor && grant && (
            <p className="text-xs text-muted-foreground">{t('profilePage.emailChange.factorConfirmed')}</p>
          )}
          {factor && !grant && (
            <div className="space-y-2">
              {factor === 'passkey' ? (
                <p className="text-xs text-muted-foreground">{t('profilePage.emailChange.passkeyNote')}</p>
              ) : (
                <>
                  <label htmlFor={`${id}-code`} className="text-sm font-medium">
                    {factor === 'totp' ? t('stepUpPrompt.authenticatorCode') : t('mFASettings.verificationCode')}
                  </label>
                  <div className="flex gap-2">
                    <input
                      id={`${id}-code`}
                      type="text"
                      inputMode="numeric"
                      autoComplete="one-time-code"
                      value={code}
                      onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                      disabled={busy}
                      className={`${inputClass} min-w-0`}
                      data-testid="change-email-code"
                    />
                    {factor === 'sms' && (
                      <button type="button" onClick={() => { void sendSmsCode(); }} disabled={busy} className={`${secondaryButtonClass} shrink-0`}>
                        {t('mFASettings.sendCode')}
                      </button>
                    )}
                  </div>
                  {factor === 'sms' && smsSent && (
                    <p role="status" className="text-xs text-muted-foreground">{t('profilePage.verificationCodeSent')}</p>
                  )}
                </>
              )}
              {otherFactor && (
                <button
                  type="button"
                  onClick={() => { setChosen(otherFactor); setCode(''); setError(null); }}
                  disabled={busy}
                  className="text-xs font-medium text-primary hover:underline disabled:cursor-not-allowed disabled:opacity-60"
                >
                  {otherFactor === 'passkey'
                    ? t('stepUpPrompt.usePasskeyInstead')
                    : otherFactor === 'totp' ? t('stepUpPrompt.switchToAuthenticatorCode') : t('profilePage.emailChange.useTextMessage')}
                </button>
              )}
            </div>
          )}

          {error && (
            <div role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
              <p>{error.text}</p>
              {error.href && (
                <a href={error.href} onClick={(event) => claimSamePageHashClick(event)} className="font-medium underline">{t('profilePage.emailChange.setUpFactor')}</a>
              )}
            </div>
          )}

          <div className="flex flex-wrap justify-end gap-2">
            <button type="button" onClick={requestClose} disabled={busy} className={secondaryButtonClass}>
              {t('common:actions.cancel')}
            </button>
            <button
              type="submit"
              disabled={busy}
              className="inline-flex h-10 items-center justify-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-60"
              data-testid="change-email-submit"
            >
              {busy ? t('profilePage.emailChange.sending') : t('profilePage.emailChange.submit')}
            </button>
          </div>
        </form>
      </Dialog>
      {discardDialog}
    </>
  );
}
