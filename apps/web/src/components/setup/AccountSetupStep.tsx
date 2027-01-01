import { useEffect, useRef, useState } from 'react';
import { Eye, EyeOff, Loader2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { fetchWithAuth, apiLogin, useAuthStore } from '../../stores/auth';
import { extractApiError } from '@/lib/apiError';
import { meetsPasswordRule } from '@/lib/passwordRule';
import PasswordStrength from '../auth/PasswordStrength';

interface AccountSetupStepProps {
  onNext: () => void;
}

export default function AccountSetupStep({ onNext }: AccountSetupStepProps) {
  const { t } = useTranslation('auth');
  const [email, setEmail] = useState('');
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPasswords, setShowPasswords] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();
  // Shown at the field: a new password needs the present one.
  const [currentPasswordError, setCurrentPasswordError] = useState<string>();
  const currentPasswordRef = useRef<HTMLInputElement>(null);
  const [success, setSuccess] = useState<string>();
  const [showTrustNotice, setShowTrustNotice] = useState(false);
  // Set once an email change has been requested: the step then shows where
  // to confirm it and waits for the user to continue.
  const [emailConfirmationSentTo, setEmailConfirmationSentTo] = useState<string>();

  const user = useAuthStore((s) => s.user);

  useEffect(() => {
    let active = true;

    const loadTrustState = async () => {
      try {
        const response = await fetchWithAuth('/partner/trust');
        if (!response.ok) return;
        const data = await response.json() as { trustState?: unknown };
        if (active && typeof data.trustState === 'string') {
          setShowTrustNotice(data.trustState !== 'trusted');
        }
      } catch {
        // This supplemental onboarding copy stays hidden when trust status is unavailable.
      }
    };

    void loadTrustState();
    return () => { active = false; };
  }, []);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(undefined);
    setCurrentPasswordError(undefined);
    setSuccess(undefined);

    if (newPassword && !currentPassword) {
      setCurrentPasswordError(t('setup.account.errors.currentPasswordRequiredForPassword'));
      currentPasswordRef.current?.focus();
      return;
    }

    if ((newPassword || confirmPassword) && newPassword !== confirmPassword) {
      setError(t('setup.account.errors.passwordsDoNotMatch'));
      return;
    }

    if (newPassword && !meetsPasswordRule(newPassword)) {
      setError(t('validation.passwordRule'));
      return;
    }

    // Changing the email now requires a step-up: the API re-verifies the
    // current password on the email change (account-takeover protection).
    if (email && email !== user?.email && !currentPassword) {
      setError(t('setup.account.errors.currentPasswordRequiredForEmail'));
      return;
    }

    setLoading(true);

    try {
      // Change the password FIRST when the same submit also requests a new
      // email address: a password change cancels a pending email change, so it
      // must not run after the request.
      if (newPassword && currentPassword) {
        const pwRes = await fetchWithAuth('/auth/change-password', {
          method: 'POST',
          body: JSON.stringify({ currentPassword, newPassword })
        });
        if (!pwRes.ok) {
          const data = await pwRes.json().catch(() => null);
          setError(extractApiError(data, t('setup.account.errors.changePasswordFailed')));
          setLoading(false);
          return;
        }

        // A password change ends the session. The address has not changed,
        // so sign in again with the current one.
        const loginResult = await apiLogin(user?.email || '', newPassword);
        if (loginResult.success && loginResult.user && loginResult.tokens) {
          useAuthStore.getState().login(loginResult.user, loginResult.tokens);
        } else {
          setError(t('setup.account.errors.reloginFailed'));
          setLoading(false);
          return;
        }
      }

      // Request the email change. The API keeps the current address (and this
      // session) until the link sent to the new address is opened, so nothing
      // here signs in with the new address or stores it.
      if (email && email !== user?.email) {
        const emailRes = await fetchWithAuth('/users/me', {
          method: 'PATCH',
          // The step-up proves the password that is current NOW.
          body: JSON.stringify({ email, currentPassword: newPassword && currentPassword ? newPassword : currentPassword })
        });
        if (!emailRes.ok) {
          const data = await emailRes.json().catch(() => null);
          const reason = extractApiError(data, t('setup.account.errors.updateEmailFailed'));
          // The password change above already took effect; say so, so the
          // user does not keep using the old password.
          setError(newPassword && currentPassword
            ? t('setup.account.errors.emailFailedAfterPasswordChange', { reason })
            : reason);
          setLoading(false);
          return;
        }
        setEmailConfirmationSentTo(email);
        setLoading(false);
        return;
      }

      setSuccess(t('setup.account.success'));
      setTimeout(() => onNext(), 600);
    } catch {
      setError(t('setup.common.unexpectedError'));
    } finally {
      setLoading(false);
    }
  };

  const hasChanges = Boolean((email && email !== user?.email) || newPassword);

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-lg font-semibold">{t('setup.account.title')}</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          {t('setup.account.description')}
        </p>
        {showTrustNotice && (
          <p className="mt-2 text-sm text-muted-foreground">
            Remote control and script execution unlock after your first card payment settles (about 24 hours) or once we have reviewed your account.
          </p>
        )}
      </div>

      <form onSubmit={handleSubmit} className="space-y-4">
        <div>
          <label htmlFor="setup-email" className="block text-sm font-medium">
            {t('setup.account.emailAddress')}
          </label>
          <input
            id="setup-email"
            type="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            placeholder={user?.email || t('setup.account.emailPlaceholder')}
            className="mt-1 block w-full rounded-md border border-input bg-background px-3 py-2 text-sm shadow-xs placeholder:text-muted-foreground focus:border-primary focus:outline-hidden focus:ring-1 focus:ring-primary"
          />
          {email && email !== user?.email && (
            <>
              <p className="mt-1 text-xs text-muted-foreground">
                {t('setup.account.currentPasswordHint')}
              </p>
              <p className="mt-1 text-xs text-muted-foreground">
                {t('setup.account.pendingEmailHint')}
              </p>
            </>
          )}
        </div>

        <div className="border-t pt-4">
          <p className="mb-3 text-sm font-medium">{t('setup.account.changePassword')}</p>

          <div className="space-y-3">
            <div>
              <label htmlFor="setup-current-pw" className="block text-sm text-muted-foreground">
                {t('setup.account.currentPassword')}
              </label>
              <input
                id="setup-current-pw"
                ref={currentPasswordRef}
                type={showPasswords ? 'text' : 'password'}
                value={currentPassword}
                onChange={(e) => {
                  setCurrentPassword(e.target.value);
                  setCurrentPasswordError(undefined);
                }}
                aria-invalid={currentPasswordError ? true : undefined}
                aria-describedby={currentPasswordError ? 'setup-current-pw-error' : undefined}
                placeholder={t('setup.account.currentPasswordPlaceholder')}
                className="mt-1 block w-full rounded-md border border-input bg-background px-3 py-2 text-sm shadow-xs placeholder:text-muted-foreground focus:border-primary focus:outline-hidden focus:ring-1 focus:ring-primary"
              />
              {currentPasswordError && (
                <p id="setup-current-pw-error" role="alert" className="mt-1 text-xs text-destructive">
                  {currentPasswordError}
                </p>
              )}
            </div>

            <div>
              <label htmlFor="setup-new-pw" className="block text-sm text-muted-foreground">
                {t('setup.account.newPassword')}
              </label>
              <input
                id="setup-new-pw"
                type={showPasswords ? 'text' : 'password'}
                value={newPassword}
                onChange={(e) => setNewPassword(e.target.value)}
                placeholder={t('setup.account.newPasswordPlaceholder')}
                className="mt-1 block w-full rounded-md border border-input bg-background px-3 py-2 text-sm shadow-xs placeholder:text-muted-foreground focus:border-primary focus:outline-hidden focus:ring-1 focus:ring-primary"
              />
              {newPassword && (
                <div className="mt-2">
                  <PasswordStrength password={newPassword} />
                </div>
              )}
            </div>

            <div>
              <label htmlFor="setup-confirm-pw" className="block text-sm text-muted-foreground">
                {t('setup.account.confirmNewPassword')}
              </label>
              <input
                id="setup-confirm-pw"
                type={showPasswords ? 'text' : 'password'}
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                placeholder={t('setup.account.confirmNewPasswordPlaceholder')}
                className="mt-1 block w-full rounded-md border border-input bg-background px-3 py-2 text-sm shadow-xs placeholder:text-muted-foreground focus:border-primary focus:outline-hidden focus:ring-1 focus:ring-primary"
              />
            </div>

            <button
              type="button"
              onClick={() => setShowPasswords(!showPasswords)}
              className="flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground"
            >
              {showPasswords ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
              {showPasswords ? t('setup.account.hidePasswords') : t('setup.account.showPasswords')}
            </button>
          </div>
        </div>

        {error && (
          <div className="rounded-md border border-destructive/50 bg-destructive/10 px-3 py-2 text-sm text-destructive">
            {error}
          </div>
        )}

        {success && (
          <div className="rounded-md border border-green-500/50 bg-green-500/10 px-3 py-2 text-sm text-green-700 dark:text-green-400">
            {success}
          </div>
        )}

        {emailConfirmationSentTo && (
          <div role="status" className="rounded-md border border-green-500/50 bg-green-500/10 px-3 py-2 text-sm text-green-700 dark:text-green-400">
            {t('setup.account.emailConfirmationSent', { email: emailConfirmationSentTo })}
          </div>
        )}

        {emailConfirmationSentTo ? (
          <div className="flex justify-end gap-3 pt-2">
            <button
              type="button"
              onClick={onNext}
              className="inline-flex items-center gap-2 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground shadow-xs hover:bg-primary/90"
            >
              {t('setup.common.continue')}
            </button>
          </div>
        ) : (
          <div className="flex justify-end gap-3 pt-2">
            <button
              type="button"
              onClick={onNext}
              className="rounded-md px-4 py-2 text-sm font-medium text-muted-foreground hover:text-foreground"
            >
              {t('setup.common.skip')}
            </button>
            <button
              type="submit"
              disabled={loading || !hasChanges}
              className="inline-flex items-center gap-2 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground shadow-xs hover:bg-primary/90 disabled:opacity-50"
            >
              {loading && <Loader2 className="h-4 w-4 animate-spin" />}
              {t('setup.common.saveAndContinue')}
            </button>
          </div>
        )}
      </form>
    </div>
  );
}
