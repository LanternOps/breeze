import { useState } from 'react';
import { ArrowLeft, BellRing, CheckCircle2, Loader2, ShieldAlert, Smartphone } from 'lucide-react';
import { fetchWithAuth, handleSessionExpired, useAuthStore } from '../../stores/auth';
import { ActionError, runAction } from '../../lib/runAction';
import { formatTime } from '@/lib/dateTimeFormat';
import { PageHeader } from '../shared/PageHeader';
import { useTranslation } from 'react-i18next';
// Initializes the shared i18next singleton. Islands hydrate independently, so
// an island that hydrates before whichever other island happens to pull i18n in
// would otherwise render raw keys (and mismatch the SSR markup).
import '../../lib/i18n';

interface TriggerResponse {
  approvalId: string;
  expiresAt: string;
  // Accepted by the push service, which does not say whether they arrived.
  pushSentToDeviceCount: number;
  // Push registrations with notifications switched on, not the number of registered phones.
  registeredDeviceCount: number;
  // Count of tokens that failed to dispatch across all push providers.
  errors: number;
}

type TriggerState =
  | { kind: 'idle' }
  | { kind: 'sending' }
  | { kind: 'sent'; response: TriggerResponse }
  | { kind: 'no-devices'; response: TriggerResponse }
  | { kind: 'not-pushed'; response: TriggerResponse }
  | { kind: 'error'; message: string };

export default function TestApprovalPage() {
  const { t } = useTranslation('common');
  const user = useAuthStore((s) => s.user);
  const [state, setState] = useState<TriggerState>({ kind: 'idle' });

  async function handleTrigger() {
    setState({ kind: 'sending' });
    try {
      const data = await runAction<TriggerResponse>({
        request: () => fetchWithAuth('/auth/me/test-approval', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({}),
        }),
        errorFallback: t('account.approval.errors.send'),
        // Every outcome is said beside the button.
        suppressErrorToast: () => true,
        onUnauthorized: handleSessionExpired,
      });
      if (data.registeredDeviceCount === 0) setState({ kind: 'no-devices', response: data });
      else if (data.pushSentToDeviceCount === 0) setState({ kind: 'not-pushed', response: data });
      else setState({ kind: 'sent', response: data });
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) setState({ kind: 'idle' });
      else setState({ kind: 'error', message: err instanceof ActionError ? err.message : t('account.approval.errors.send') });
    }
  }

  const expiry = (response: TriggerResponse) =>
    formatTime(response.expiresAt, { hour: 'numeric', minute: '2-digit', second: '2-digit' });
  const isSending = state.kind === 'sending';

  return (
    <div className="mx-auto w-full max-w-2xl space-y-6 px-4 py-12">
      <div className="space-y-2">
        <a
          href="/settings"
          className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"
        >
          <ArrowLeft className="h-4 w-4" />
          {t('account.backToSettings')}
        </a>
        <PageHeader title={t('account.approval.title')} description={t('account.approval.description')} />
      </div>

      <section className="space-y-2 rounded-md border bg-muted/40 p-4 text-sm">
        <p className="font-medium text-foreground">{t('account.signedInAs')}</p>
        <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-muted-foreground">
          <dt>{t('labels.name')}</dt>
          <dd className="text-foreground">{user?.name ?? '—'}</dd>
          <dt>{t('account.email')}</dt>
          <dd className="text-foreground">{user?.email ?? '—'}</dd>
        </dl>
      </section>

      <div className="space-y-4 rounded-lg border bg-card p-6 shadow-xs">
        <div className="flex gap-3">
          <BellRing className="h-6 w-6 flex-none text-primary" aria-hidden />
          <div className="space-y-1">
            <h2 className="text-lg font-semibold">{t('account.approval.sendTitle')}</h2>
            <p className="text-sm text-muted-foreground">
              {t('account.approval.sendDescription')}
            </p>
          </div>
        </div>

        <button
          type="button"
          onClick={handleTrigger}
          disabled={isSending}
          aria-busy={isSending || undefined}
          className="inline-flex h-10 w-full items-center justify-center gap-2 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground transition hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-60 sm:w-auto"
        >
          {isSending ? (
            <>
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
              {t('account.approval.sending')}
            </>
          ) : (
            <>
              <Smartphone className="h-4 w-4" aria-hidden />
              {t('account.approval.send')}
            </>
          )}
        </button>

        {state.kind === 'sent' && (
          <div
            role="status"
            className="flex items-start gap-2 rounded-md border border-emerald-500/40 bg-emerald-500/10 px-3 py-2 text-sm text-emerald-700 dark:text-emerald-300"
          >
            <CheckCircle2 className="mt-0.5 h-4 w-4 flex-none" aria-hidden />
            <div className="space-y-1">
              <p className="font-medium">{t('account.approval.sent')}</p>
              <p className="text-xs text-muted-foreground">
                {t('account.approval.accepted', {
                  sent: state.response.pushSentToDeviceCount,
                  count: state.response.registeredDeviceCount,
                  time: expiry(state.response),
                })}
              </p>
            </div>
          </div>
        )}

        {(state.kind === 'no-devices' || state.kind === 'not-pushed') && (
          <div
            role="status"
            className="flex items-start gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-sm text-amber-800 dark:text-amber-200"
          >
            <ShieldAlert className="mt-0.5 h-4 w-4 flex-none" aria-hidden />
            <p>
              {state.kind === 'no-devices'
                ? t('account.approval.noDevices', { time: expiry(state.response) })
                : t('account.approval.notPushed', { time: expiry(state.response) })}
            </p>
          </div>
        )}

        {state.kind === 'error' && (
          <div
            role="alert"
            className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive"
          >
            <ShieldAlert className="mt-0.5 h-4 w-4 flex-none" aria-hidden />
            <span>{state.message}</span>
          </div>
        )}
      </div>

      <p className="text-xs text-muted-foreground">
        {t('account.approval.tip')}
      </p>
    </div>
  );
}
