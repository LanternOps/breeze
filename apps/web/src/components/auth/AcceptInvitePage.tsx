import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import ResetPasswordForm from './ResetPasswordForm';
import StatusIcon from './StatusIcon';
import { ErrorState, StateRegion } from '../shared/states';
import {
  apiAcceptInvite,
  apiPreviewInvite,
  fetchAndApplyPreferences,
  useAuthStore,
} from '../../stores/auth';
import { navigateTo } from '../../lib/navigation';
import { scrubQueryParamsFromCurrentUrl } from '../../lib/sensitiveUrl';
// Initializes the shared i18next singleton. This page's layout has no Sidebar
// (which is what pulls i18n in elsewhere), so without this every t() call here
// renders its raw key.
import '../../lib/i18n';

type TokenState =
  | { phase: 'loading' }
  | { phase: 'present'; token: string }
  | { phase: 'absent' };

interface InvitePreview {
  email?: string;
  name?: string;
  orgName?: string;
  partnerName?: string;
}

/** What is known of the invitation. `unchecked`: the server did not say, so the form stays. */
type InviteState = 'checking' | 'open' | 'unchecked' | 'invalid' | 'unusable';

/** How long the page waits for that before it shows the form with Retry. */
const CHECK_PATIENCE_MS = 10_000;

/**
 * `apiPreviewInvite` names the status of a refusal only in its text. 404: no
 * such link, expired, or used. 410: the account waits for no invitation.
 * Neither says for sure that this person set a password.
 */
function refusedState(error: string | undefined): InviteState {
  const status = /\((\d{3})\)$/.exec(error ?? '')?.[1];
  if (status === '404') return 'invalid';
  return status === '410' ? 'unusable' : 'unchecked';
}

export default function AcceptInvitePage() {
  const { t } = useTranslation('auth');
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(false);
  const [tokenState, setTokenState] = useState<TokenState>({ phase: 'loading' });
  const [preview, setPreview] = useState<InvitePreview | undefined>();
  const [invite, setInvite] = useState<InviteState>('checking');
  const [retrying, setRetrying] = useState(false);
  // An older answer never replaces a newer one.
  const checkSeq = useRef(0);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const tokenParam = params.get('token');
    if (tokenParam) {
      scrubQueryParamsFromCurrentUrl(['token']);
    }
    setTokenState(
      tokenParam ? { phase: 'present', token: tokenParam } : { phase: 'absent' },
    );
  }, []);

  const checkInvite = useCallback(async (token: string) => {
    const seq = ++checkSeq.current;
    const result = await apiPreviewInvite(token);
    if (seq !== checkSeq.current) return;
    setRetrying(false);
    if (!result.success) {
      const refused = refusedState(result.error);
      // A later look that fails takes nothing back from an earlier one.
      setInvite((known) => (refused === 'unchecked' && known !== 'checking' ? known : refused));
      return;
    }
    setPreview({
      email: result.email,
      name: result.name,
      orgName: result.orgName,
      partnerName: result.partnerName,
    });
    setInvite('open');
  }, []);

  useEffect(() => {
    if (tokenState.phase !== 'present') return;
    void checkInvite(tokenState.token);
    // A late answer still counts.
    const patience = setTimeout(() => setInvite((known) => (known === 'checking' ? 'unchecked' : known)), CHECK_PATIENCE_MS);
    return () => {
      clearTimeout(patience);
      checkSeq.current++;
    };
  }, [tokenState, checkInvite]);

  const handleSubmit = async (values: { password: string }) => {
    if (tokenState.phase !== 'present') {
      setError(t('acceptInvite.errors.missingToken', { defaultValue: 'Invalid or missing invite token' }));
      return;
    }

    setLoading(true);
    setError(undefined);

    // Accepting uses the link up: a check still under way would call it invalid.
    checkSeq.current++;
    setRetrying(false);

    try {
      const result = await apiAcceptInvite(tokenState.token, values.password);

      if (!result.success) {
        setError(result.error || t('acceptInvite.errors.acceptFailed', { defaultValue: 'Failed to accept invite' }));
        // The invitation may be dead by now: then the form goes.
        void checkInvite(tokenState.token);
        return;
      }

      if (result.user && result.tokens) {
        useAuthStore.getState().login(result.user, result.tokens);
        fetchAndApplyPreferences();
        await navigateTo('/');
        return;
      } else {
        await navigateTo('/login', { replace: true });
        return;
      }
    } finally {
      setLoading(false);
    }
  };

  if (tokenState.phase === 'loading' || (tokenState.phase === 'present' && invite === 'checking')) {
    return (
      <div className="space-y-6 rounded-lg border bg-card p-6 shadow-xs" aria-busy="true">
        <div className="space-y-2 text-center">
          <StatusIcon variant="pending" label={t('common.loadingLabel', { defaultValue: 'Loading' })} />
          <h2 className="text-lg font-semibold">{t('common.loadingEllipsis', { defaultValue: 'Loading…' })}</h2>
        </div>
      </div>
    );
  }

  if (tokenState.phase === 'absent' || invite === 'invalid') {
    return (
      <div className="space-y-6 rounded-lg border bg-card p-6 shadow-xs">
        <div className="space-y-2 text-center">
          <StatusIcon variant="error" />
          <h2 className="text-lg font-semibold">{t('acceptInvite.invalid.title', { defaultValue: "This link doesn't work" })}</h2>
          <p className="text-sm text-muted-foreground">
            {t('acceptInvite.invalid.description')}
          </p>
        </div>
        <a
          href="/login"
          className="flex h-11 w-full items-center justify-center rounded-md border text-sm font-medium transition hover:bg-muted"
        >
          {t('common.backToSignIn', { defaultValue: 'Back to sign in' })}
        </a>
      </div>
    );
  }

  if (invite === 'unusable') {
    return (
      <div className="space-y-6 rounded-lg border bg-card p-6 shadow-xs">
        <div className="space-y-2 text-center">
          <StatusIcon variant="error" />
          <h2 className="text-lg font-semibold">{t('acceptInvite.unusable.title')}</h2>
          <p className="text-sm text-muted-foreground">{t('acceptInvite.unusable.description')}</p>
        </div>
        <a
          href="/login"
          className="flex h-11 w-full items-center justify-center rounded-md bg-primary text-sm font-medium text-primary-foreground transition hover:opacity-90"
        >
          {t('common.signIn', { defaultValue: 'Sign in' })}
        </a>
      </div>
    );
  }

  const target = preview?.orgName ?? preview?.partnerName;
  const greetingName = preview?.name?.split(' ')[0];

  return (
    <div className="space-y-4">
      <StateRegion label={t('acceptInvite.invitation')}>
        {invite === 'unchecked' && (
          <ErrorState
            title={t('acceptInvite.unchecked')}
            onRetry={() => {
              setRetrying(true);
              void checkInvite(tokenState.token);
            }}
            busy={retrying}
            testId="invite-unchecked"
          />
        )}
        {(target || preview?.email) && (
          <div className="space-y-1 text-center">
            <h2 className="text-lg font-semibold">
              {greetingName
                ? t('acceptInvite.greetingWithName', { defaultValue: `Hi ${greetingName}, `, name: greetingName })
                : ''}
              {target
                ? t('acceptInvite.invitedToTarget', {
                    defaultValue: `you're invited to ${target}`,
                    target,
                  })
                : t('acceptInvite.invitedToBreeze', { defaultValue: "you're invited to Breeze" })}
            </h2>
            {preview?.email && (
              <p className="text-sm text-muted-foreground">
                {t('acceptInvite.finishAccountPrefix', {
                  defaultValue: 'Set a password to finish creating your ',
                })}
                <strong>{preview.email}</strong>
                {t('acceptInvite.finishAccountSuffix', { defaultValue: ' account.' })}
              </p>
            )}
          </div>
        )}
      </StateRegion>
      <ResetPasswordForm
        onSubmit={handleSubmit}
        errorMessage={error}
        loading={loading}
        submitLabel={t('acceptInvite.setPasswordAndSignIn', { defaultValue: 'Set password & sign in' })}
      />
    </div>
  );
}
