import '@/lib/i18n';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { fetchWithAuth } from '../../stores/auth';
import { navigateTo } from '@/lib/navigation';
import { runAction, handleActionError } from '../../lib/runAction';
import { showToast } from '../shared/Toast';
import { ConfirmDialog } from '../shared/ConfirmDialog';

// Mirrors the `callback` object on GET /sso/providers/:id (routes/sso.ts
// describeProviderCallback).
export type SsoProviderCallback = {
  redirectUriMode: 'shared' | 'per_provider';
  providerCallbackUrl: string;
  sharedCallbackUrl: string;
  /** ISO timestamp; null when the deployment has not configured a cutoff. */
  sharedCallbackCutoff: string | null;
};

type Props = {
  providerId: string;
  callback: SsoProviderCallback;
  onSwitched: (callback: SsoProviderCallback) => void;
};

export default function SsoCallbackAddressPanel({ providerId, callback, onSwitched }: Props) {
  const { t, i18n } = useTranslation('settings');
  const [copied, setCopied] = useState(false);
  const [testing, setTesting] = useState(false);
  const [confirmingSwitch, setConfirmingSwitch] = useState(false);
  const [switching, setSwitching] = useState(false);
  const onShared = callback.redirectUriMode === 'shared';

  const cutoffLabel = callback.sharedCallbackCutoff
    ? new Intl.DateTimeFormat(i18n.language, { dateStyle: 'long', timeZone: 'UTC' })
        .format(new Date(callback.sharedCallbackCutoff))
    : null;

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(callback.providerCallbackUrl);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      showToast({ type: 'error', message: t('ssoCallbackAddress.copyFailed') });
    }
  };

  // Starts a test sign-in on the provider's own redirect URI. The browser leaves
  // for the identity provider and comes back to this page with the result.
  const handleTest = async () => {
    setTesting(true);
    try {
      const data = await runAction<{ authUrl: string }>({
        request: () => fetchWithAuth(`/sso/providers/${providerId}/callback-test`, { method: 'POST' }),
        errorFallback: t('ssoCallbackAddress.testFailedToStart'),
        onUnauthorized: () => navigateTo('/login', { replace: true }),
      });
      window.location.assign(data.authUrl);
      // With unsaved changes the browser asks first; whoever stays can test again.
      setTesting(false);
    } catch (err) {
      handleActionError(err, t('ssoCallbackAddress.testFailedToStart'));
      setTesting(false);
    }
  };

  const handleSwitch = async () => {
    setSwitching(true);
    try {
      const data = await runAction<{ data: { callback: SsoProviderCallback } }>({
        request: () => fetchWithAuth(`/sso/providers/${providerId}/redirect-uri-mode`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ mode: 'per_provider' }),
        }),
        errorFallback: t('ssoCallbackAddress.switchFailed'),
        successMessage: t('ssoCallbackAddress.switched'),
        onUnauthorized: () => navigateTo('/login', { replace: true }),
      });
      setConfirmingSwitch(false);
      onSwitched(data.data.callback);
    } catch (err) {
      handleActionError(err, t('ssoCallbackAddress.switchFailed'));
    } finally {
      setSwitching(false);
    }
  };

  return (
    <section
      data-testid="sso-callback-address-panel"
      className="mb-4 space-y-3 rounded-lg border bg-card p-4"
      aria-labelledby="sso-callback-address-heading"
    >
      <div>
        <h3 id="sso-callback-address-heading" className="text-sm font-semibold">
          {t('ssoCallbackAddress.title')}
        </h3>
        <p className="mt-1 text-sm text-muted-foreground">
          {onShared ? t('ssoCallbackAddress.registerBeforeSwitch') : t('ssoCallbackAddress.registerOwnOnly')}
        </p>
      </div>

      <div className="flex items-center gap-2">
        <code
          data-testid="sso-callback-provider-url"
          className="min-w-0 flex-1 truncate rounded-md border bg-muted/40 px-3 py-2 font-mono text-xs"
          title={callback.providerCallbackUrl}
        >
          {callback.providerCallbackUrl}
        </code>
        <button
          type="button"
          onClick={handleCopy}
          className="h-9 shrink-0 rounded-md border px-3 text-sm font-medium text-muted-foreground transition hover:text-foreground"
        >
          {copied ? t('common:states.copied') : t('common:actions.copy')}
        </button>
      </div>

      {onShared && (
        <div
          data-testid="sso-callback-shared-notice"
          className="space-y-1 rounded-md border border-amber-200 bg-amber-50 p-3 text-sm text-amber-800 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200"
        >
          <p>
            {t('ssoCallbackAddress.stillOnShared')}{' '}
            <code className="break-all font-mono text-xs">{callback.sharedCallbackUrl}</code>
          </p>
          <p>{t('ssoCallbackAddress.afterSwitch')}</p>
          {cutoffLabel && (
            <p data-testid="sso-callback-cutoff" className="font-medium">
              {t('ssoCallbackAddress.sharedStopsOn', { date: cutoffLabel })}
            </p>
          )}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          data-testid="sso-callback-test"
          onClick={handleTest}
          disabled={testing}
          className="h-9 rounded-md border px-3 text-sm font-medium transition hover:bg-muted disabled:cursor-not-allowed disabled:opacity-60"
        >
          {testing ? t('ssoCallbackAddress.testing') : t('ssoCallbackAddress.testSignIn')}
        </button>
        {onShared && (
          <button
            type="button"
            data-testid="sso-callback-switch"
            onClick={() => setConfirmingSwitch(true)}
            className="h-9 rounded-md bg-primary px-3 text-sm font-medium text-primary-foreground transition hover:opacity-90"
          >
            {t('ssoCallbackAddress.switch')}
          </button>
        )}
      </div>
      <p className="text-xs text-muted-foreground">{t('ssoCallbackAddress.testExplainer')}</p>

      <ConfirmDialog
        open={onShared && confirmingSwitch}
        onClose={() => setConfirmingSwitch(false)}
        onConfirm={handleSwitch}
        title={t('ssoCallbackAddress.confirmTitle')}
        message={t('ssoCallbackAddress.confirmBody')}
        confirmLabel={t('ssoCallbackAddress.confirmSwitch')}
        variant="warning"
        isLoading={switching}
        confirmTestId="sso-callback-switch-confirm"
      />
    </section>
  );
}
