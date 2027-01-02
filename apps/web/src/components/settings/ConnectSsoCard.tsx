import { i18n } from '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { useCallback, useEffect, useRef, useState } from 'react';
import { replaceUrl } from '../../lib/replaceUrl';
import { runAction } from '../../lib/runAction';
import { isSessionEnded, throwIfNotOk } from '../../lib/httpError';
import { readJsonBody } from '../../lib/readJsonBody';
import ReadFailed from '../shared/ReadFailed';
import { StateRegion } from '../shared/states/StateRegion';
import { fetchWithAuth } from '../../stores/auth';

type LinkOption = { id: string; name: string; type: string; linked: boolean };

// User-facing copy for the callback's typed reason codes
// (`/settings/profile?ssoLinkError=<reason>`).
const LINK_ERROR_KEYS: Record<string, string> = {
  email_mismatch: 'connectSsoCard.emailMismatch',
  identity_in_use: 'connectSsoCard.identityInUse',
  // SR2-11: the pending link was invalidated by a live security-state change
  // (sign-out, password reset, MFA change, suspension, lost membership). The
  // server deliberately does NOT say which — that would be an account-state
  // oracle — so the copy asks the user to sign in and retry.
  session_invalid: 'connectSsoCard.sessionInvalid',
  provider_inactive: 'connectSsoCard.providerInactive',
  config_changed: 'connectSsoCard.configChanged',
  // SR2-12: the IdP did not positively verify the asserted address.
  email_unverified: 'connectSsoCard.emailUnverified',
  // #8862: the IdP's id_token failed verification during linking.
  idp_verify_failed: 'connectSsoCard.idpVerifyFailed'
};

export default function ConnectSsoCard() {
  const { t } = useTranslation('settings');
  const [options, setOptions] = useState<LinkOption[]>([]);
  const [notice, setNotice] = useState<{ type: 'success' | 'error'; message: string } | null>(null);
  const [connectingId, setConnectingId] = useState<string | null>(null);
  // Track fetch failures separately from "genuinely no SSO to link" so a
  // backend outage doesn't read as an empty state — mirrors how
  // SsoProvidersPage separates `hadError` from a legitimately-empty list.
  const [loadError, setLoadError] = useState(false);

  // Once the read failed, the place stays: Retry can find nothing to link, and the focus must not go with the card.
  const [hasFailed, setHasFailed] = useState(false);

  const readRef = useRef(0);
  const load = useCallback(async () => {
    const read = ++readRef.current;
    try {
      const body = await readJsonBody<{ data?: LinkOption[] }>(throwIfNotOk(await fetchWithAuth('/sso/link/options')));
      if (!Array.isArray(body.data)) throw new Error('no list of providers');
      if (read !== readRef.current) return;
      setOptions(body.data);
      setLoadError(false);
    } catch (err) {
      console.error('[connect-sso] failed to load link options', err);
      if (read !== readRef.current) return;
      setLoadError(!isSessionEnded(err));
      setHasFailed(true);
    }
  }, []);
  useEffect(() => {
    void load();
    return () => { readRef.current += 1; };
  }, [load]);

  // Surface the callback's result banner (redirects back with ?ssoLinked=1 on
  // success or ?ssoLinkError=<reason> on failure) and take it out of the
  // address, so that a reload does not repeat it.
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const params = new URLSearchParams(window.location.search);
    const linked = params.get('ssoLinked') === '1';
    const err = params.get('ssoLinkError');
    if (!linked && !err) return;
    params.delete('ssoLinked');
    params.delete('ssoLinkError');
    const query = params.toString();
    replaceUrl(`${window.location.pathname}${query ? `?${query}` : ''}${window.location.hash ?? ''}`);
    if (linked) {
      setNotice({ type: 'success', message: t('connectSsoCard.singleSignOnConnected') });
    } else if (err) {
      setNotice({
        type: 'error',
        message: LINK_ERROR_KEYS[err] ? t(/* i18n-dynamic */ LINK_ERROR_KEYS[err]) : t('connectSsoCard.couldNotConnectSingleSignOn')
      });
    }
  }, [t]);

  async function connect(providerId: string) {
    setConnectingId(providerId);
    try {
      const body = await runAction<{ authUrl: string }>({
        request: () => fetchWithAuth(`/sso/link/start/${providerId}`, { method: 'POST' }),
        errorFallback: t('connectSsoCard.couldNotStartSSOLinking'),
        successMessage: t('connectSsoCard.redirectingToYourIdentityProvider')
      });
      if (body?.authUrl) {
        // External IdP URL — a full-page navigation, not the SPA router (which
        // would reject an off-origin path as an open-redirect).
        window.location.assign(body.authUrl);
      }
    } catch {
      // runAction already surfaced the failure via toast.
      setConnectingId(null);
    }
  }

  // Genuinely empty (no error) — nothing to show. A load failure with an
  // empty list still renders below so the failure isn't invisible.
  const nothingToShow = options.length === 0 && !notice && !loadError;
  if (nothingToShow && !hasFailed) return null;

  return (
    <StateRegion label={t('connectSsoCard.singleSignOn')} className={nothingToShow ? 'sr-only' : undefined}>
    {!nothingToShow && <section className="space-y-4 rounded-lg border bg-card p-6 shadow-xs" data-testid="connect-sso-card">
      <div className="space-y-1">
        <h2 className="text-lg font-semibold">{t('connectSsoCard.singleSignOn')}</h2>
        <p className="text-sm text-muted-foreground">
          {t('connectSsoCard.connectYourIdentityProviderAccountSoYouCanSignInWithSSO')}</p>
      </div>

      {loadError && options.length === 0 && (
        <ReadFailed
          message={t('connectSsoCard.couldnTCheckForAvailableSSOProviders')}
          onRetry={load}
          testId="connect-sso-load-error"
          retryTestId="connect-sso-load-retry"
        />
      )}

      {notice && (
        <div
          role={notice.type === 'error' ? 'alert' : 'status'}
          className={
            notice.type === 'error'
              ? 'rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive'
              : 'rounded-md border border-success/40 bg-success/10 px-3 py-2 text-sm text-success-ink'
          }
        >
          {notice.message}
        </div>
      )}

      {options.length > 0 && (
        <ul className="space-y-2">
          {options.map((o) => (
            <li key={o.id} className="flex items-center justify-between gap-3 rounded-md border bg-muted/30 px-3 py-2 text-sm">
              <span className="min-w-0 break-words font-medium">{o.name}</span>
              {o.linked ? (
                <span className="shrink-0 rounded-full border px-2 py-0.5 text-xs text-muted-foreground">{t('connectSsoCard.connected')}</span>
              ) : (
                <button
                  type="button"
                  onClick={() => connect(o.id)}
                  disabled={connectingId === o.id}
                  data-testid={`connect-sso-${o.id}`}
                  className="shrink-0 rounded-md border px-3 py-1 text-xs font-medium transition-colors hover:bg-muted disabled:cursor-not-allowed disabled:opacity-60"
                >
                  {connectingId === o.id ? t('connectSsoCard.connecting') : t('connectSsoCard.connect')}
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>}
    </StateRegion>
  );
}
