import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Plug, Loader2, ShieldAlert, AlertTriangle, RefreshCw, Ban, Undo2 } from 'lucide-react';
import { fetchWithAuth } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { runAction } from '../../lib/runAction';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import ReadFailed from '../shared/ReadFailed';
import { StateRegion } from '../shared/states';
import { formatAbsolute, formatRelative } from '../account/relativeTime';
// Initializes the shared i18next singleton. Islands hydrate independently, so
// an island that hydrates before whichever other island happens to pull i18n in
// would otherwise render raw keys (and mismatch the SSR markup).
import '../../lib/i18n';
import { useStableT } from '@/lib/i18n/useStableT';
import { ReasonDialog } from './ReasonDialog';
import { DialogError, useDialogAction } from './useDialogAction';
import { STICKY_HEAD_SHADE } from '../shared/list/parts';
import { readJsonBody } from '@/lib/readJsonBody';

interface OrgClient {
  clientId: string;
  displayName: string;
  activeUserCount: number;
  totalUserCount: number;
  clientCreatedAt: string;
  lastUsedAt: string | null;
  block: {
    blockedAt: string;
    blockedUntil: string | null;
    blockedReason: string | null;
  } | null;
}

type LoadState =
  | { kind: 'no-org' }
  | { kind: 'loading' }
  | { kind: 'unauthorized' }
  | { kind: 'error'; message: string }
  /** `stale`: the last read failed, and these are the apps of the one before. */
  | { kind: 'ready'; clients: OrgClient[]; stale?: boolean };

type Question = { action: 'block' | 'unblock'; client: OrgClient };

/** One organization at a time: another one starts anew, with no row, question or late answer of the former. */
export default function OrgConnectedAppsPage() {
  const orgId = useOrgStore((s) => s.currentOrgId);
  return <ConnectedAppsOfOrg key={orgId ?? ''} orgId={orgId} />;
}

function ConnectedAppsOfOrg({ orgId }: { orgId: string | null }) {
  const { t } = useTranslation('admin');
  const stableT = useStableT(t); // #3632: effect-safe translator; JSX keeps `t`
  const orgs = useOrgStore((s) => s.organizations);
  const orgName = useMemo(
    () => orgs.find((o) => o.id === orgId)?.name ?? null,
    [orgs, orgId]
  );

  const [state, setState] = useState<LoadState>({ kind: 'loading' });
  const [question, setQuestion] = useState<Question | null>(null);
  const { busy, error, run, clearError } = useDialogAction();
  const latestRead = useRef(0);
  const shown = useRef(true);
  useEffect(() => {
    shown.current = true;
    return () => {
      shown.current = false;
    };
  }, []);

  /** `quiet` keeps the apps on screen meanwhile, and when the read gets no answer. */
  const load = useCallback(async ({ quiet = false } = {}) => {
    const read = ++latestRead.current;
    const isLatest = () => read === latestRead.current;
    const failed = (message: string, status?: number) => {
      // A 404 is an answer: there is nothing to keep.
      setState((prev) => (quiet && status !== 404 && prev.kind === 'ready' ? { ...prev, stale: true } : { kind: 'error', message }));
    };
    if (!orgId) {
      setState({ kind: 'no-org' });
      return;
    }
    if (!quiet) setState({ kind: 'loading' });
    try {
      const res = await fetchWithAuth(`/admin/orgs/${encodeURIComponent(orgId)}/oauth-clients`);
      if (!isLatest()) return;
      if (res.status === 403) {
        setState({ kind: 'unauthorized' });
        return;
      }
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        if (isLatest()) failed(body.error ?? stableT('admin.orgConnectedAppsPage.errors.requestFailed', { status: res.status }), res.status);
        return;
      }
      const body = await readJsonBody<{ clients: OrgClient[] }>(res);
      if (isLatest()) setState({ kind: 'ready', clients: body.clients ?? [] });
    } catch (err) {
      if (isLatest()) failed(err instanceof Error ? err.message : stableT('admin.orgConnectedAppsPage.errors.network'));
    }
  }, [orgId, stableT]);

  useEffect(() => {
    void load();
  }, [load]);

  const ask = (next: Question) => {
    clearError();
    setQuestion(next);
  };
  const urlOf = (client: OrgClient) =>
    `/admin/orgs/${encodeURIComponent(orgId ?? '')}/oauth-clients/${encodeURIComponent(client.clientId)}`;
  // Said after the person went on to another organization, the message names this one.
  const toastText = (message: string) => (shown.current || !orgName ? message : `${orgName}: ${message}`);

  const block = async (client: OrgClient, reason: string) => {
    const result = await run(t('admin.orgConnectedAppsPage.toast.blockFailed'), (options) => runAction<{ blockedAt?: string; blockedUntil?: string | null } | null>({
      ...options,
      toastText,
      request: () => fetchWithAuth(`${urlOf(client)}/block-globally`, { method: 'POST', body: JSON.stringify({ reason }) }),
      errorFallback: t('admin.orgConnectedAppsPage.toast.blockFailed'),
      successMessage: t('admin.orgConnectedAppsPage.toast.blocked', { name: client.displayName }),
    }));
    if (!result.ok) return;
    const { blockedAt = new Date().toISOString(), blockedUntil = null } = result.data ?? {};
    await done(client, { blockedAt, blockedUntil, blockedReason: reason });
  };

  const unblock = async (client: OrgClient) => {
    const result = await run(t('admin.orgConnectedAppsPage.toast.unblockFailed'), (options) => runAction({
      ...options,
      toastText,
      request: () => fetchWithAuth(`${urlOf(client)}/unblock-globally`, { method: 'POST' }),
      errorFallback: t('admin.orgConnectedAppsPage.toast.unblockFailed'),
      successMessage: t('admin.orgConnectedAppsPage.toast.unblocked', { name: client.displayName }),
    }));
    if (result.ok) await done(client, null);
  };

  /** `block` is what the success has proven about the app. */
  const done = async (client: OrgClient, block: OrgClient['block']) => {
    if (!shown.current) return;
    setQuestion(null);
    setState((prev) => (prev.kind === 'ready'
      ? { ...prev, clients: prev.clients.map((c) => (c.clientId === client.clientId ? { ...c, block } : c)) }
      : prev));
    await load({ quiet: true });
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">{t('admin.orgConnectedAppsPage.title')}</h1>
          <p className="text-sm text-muted-foreground">
            {t('admin.orgConnectedAppsPage.description.prefix')}
            {orgName ? <> <span className="font-medium text-foreground">{orgName}</span></> : ` ${t('admin.orgConnectedAppsPage.description.yourOrganization')}`}
            {' '}{t('admin.orgConnectedAppsPage.description.suffix')}
          </p>
        </div>
        <button
          type="button"
          onClick={() => void load()}
          disabled={state.kind === 'loading'}
          className="inline-flex h-10 items-center justify-center gap-2 rounded-md border bg-background px-4 text-sm font-medium transition hover:bg-muted disabled:cursor-not-allowed disabled:opacity-60"
        >
          <RefreshCw className={`h-4 w-4 ${state.kind === 'loading' ? 'animate-spin' : ''}`} />
          {t('admin.orgConnectedAppsPage.refresh')}
        </button>
      </div>

      <StateRegion label={t('admin.orgConnectedAppsPage.title')} className="space-y-4">
      {state.kind === 'ready' && state.stale && (
        <ReadFailed
          variant="warning"
          message={t('common:stateParts.error.refreshFailed')}
          onRetry={() => load({ quiet: true })}
          testId="connected-apps-stale"
        />
      )}
      {state.kind === 'no-org' && (
        <div className="rounded-lg border border-dashed bg-muted/30 p-8 text-center text-sm text-muted-foreground">
          {t('admin.orgConnectedAppsPage.noOrg')}
        </div>
      )}

      {state.kind === 'loading' && (
        <div className="flex min-h-[40vh] items-center justify-center">
          <Loader2 className="h-6 w-6 animate-spin text-primary" aria-hidden />
        </div>
      )}

      {state.kind === 'unauthorized' && (
        <div className="rounded-lg border border-destructive/40 bg-destructive/10 p-6">
          <h2 className="font-semibold text-destructive">{t('admin.orgConnectedAppsPage.unauthorized.title')}</h2>
          <p className="mt-1 text-sm text-destructive">
            {t('admin.orgConnectedAppsPage.unauthorized.prefix')} <code>users:write</code>{' '}
            {t('admin.orgConnectedAppsPage.unauthorized.suffix')}
          </p>
        </div>
      )}

      {state.kind === 'error' && (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive"
        >
          <ShieldAlert className="mt-0.5 h-4 w-4 flex-none" aria-hidden />
          <div className="flex-1 space-y-2">
            <p>{state.message}</p>
            <button
              type="button"
              onClick={() => void load()}
              className="rounded-md border border-destructive/40 px-3 py-1 text-xs font-medium hover:bg-destructive/5"
            >
              {t('admin.orgConnectedAppsPage.retry')}
            </button>
          </div>
        </div>
      )}

      {state.kind === 'ready' && state.clients.length === 0 && (
        <div className="rounded-lg border border-dashed bg-muted/30 p-8 text-center">
          <Plug className="mx-auto h-10 w-10 text-muted-foreground/40" aria-hidden />
          <h2 className="mt-4 text-base font-semibold">{t('admin.orgConnectedAppsPage.empty.title')}</h2>
          <p className="mt-1 text-sm text-muted-foreground">
            {t('admin.orgConnectedAppsPage.empty.description')}
          </p>
        </div>
      )}

      {state.kind === 'ready' && state.clients.length > 0 && (
        <div className="overflow-x-auto rounded-lg border bg-card">
          <table className="w-full text-left text-sm">
            <thead className="bg-muted/40">
              <tr className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                <th className="px-4 py-3">{t('admin.orgConnectedAppsPage.table.app')}</th>
                <th className="px-4 py-3">{t('admin.orgConnectedAppsPage.table.activeUsers')}</th>
                <th className="px-4 py-3">{t('admin.orgConnectedAppsPage.table.lastUsed')}</th>
                <th className="px-4 py-3">{t('admin.orgConnectedAppsPage.table.status')}</th>
                <th className={`sticky right-0 ${STICKY_HEAD_SHADE} px-4 py-3 text-right`}>{t('admin.orgConnectedAppsPage.table.actions')}</th>
              </tr>
            </thead>
            <tbody className="divide-y">
              {state.clients.map((client) => {
                const blocked = !!client.block;
                // Two apps can have one name.
                const sameName = state.clients.some((c) => c !== client && c.displayName === client.displayName);
                const name = sameName ? `${client.displayName} (${client.clientId})` : client.displayName;
                return (
                  <tr key={client.clientId}>
                    <td className="px-4 py-3">
                      <div className="flex items-center gap-2 font-medium">
                        <Plug className="h-4 w-4 text-muted-foreground" aria-hidden />
                        {client.displayName}
                      </div>
                      <div className="mt-0.5 text-xs text-muted-foreground">{client.clientId}</div>
                    </td>
                    <td className="px-4 py-3">
                      <span className="font-medium">{client.activeUserCount}</span>
                      {client.totalUserCount > client.activeUserCount && (
                        <span className="text-xs text-muted-foreground">
                          {' '}
                          / {t('admin.orgConnectedAppsPage.everUsers', { count: client.totalUserCount })}
                        </span>
                      )}
                    </td>
                    <td className="px-4 py-3 text-muted-foreground" title={formatAbsolute(client.lastUsedAt)}>
                      {formatRelative(client.lastUsedAt)}
                    </td>
                    <td className="px-4 py-3">
                      {blocked ? (
                        <span
                          className="inline-flex items-center gap-1 rounded-full bg-destructive/10 px-2 py-0.5 text-xs font-medium text-destructive"
                          title={
                            client.block?.blockedReason
                              ? t('admin.orgConnectedAppsPage.blockReasonTitle', { reason: client.block.blockedReason })
                              : undefined
                          }
                        >
                          <Ban className="h-3 w-3" aria-hidden /> {t('admin.orgConnectedAppsPage.status.blocked')}
                          {client.block?.blockedUntil && (
                            <> · {t('admin.orgConnectedAppsPage.status.until', { time: formatRelative(client.block.blockedUntil) })}</>
                          )}
                        </span>
                      ) : (
                        <span className="rounded-full bg-emerald-500/10 px-2 py-0.5 text-xs font-medium text-emerald-700 dark:text-emerald-400">
                          {t('admin.orgConnectedAppsPage.status.allowed')}
                        </span>
                      )}
                    </td>
                    <td className="sticky right-0 bg-card px-4 py-3 text-right">
                      {blocked ? (
                        <button
                          type="button"
                          onClick={() => ask({ action: 'unblock', client })}
                          aria-label={t('admin.orgConnectedAppsPage.actions.unblockApp', { name })}
                          className="whitespace-nowrap inline-flex h-9 items-center gap-1 rounded-md border border-emerald-500/40 px-3 text-sm font-medium text-emerald-700 transition hover:bg-emerald-500/10 dark:text-emerald-400"
                        >
                          <Undo2 className="h-3.5 w-3.5" /> {t('admin.orgConnectedAppsPage.actions.unblock')}
                        </button>
                      ) : (
                        <button
                          type="button"
                          onClick={() => ask({ action: 'block', client })}
                          aria-label={t('admin.orgConnectedAppsPage.actions.blockAppOrgWide', { name })}
                          className="whitespace-nowrap inline-flex h-9 items-center gap-1 rounded-md border border-destructive/40 px-3 text-sm font-medium text-destructive transition hover:bg-destructive/10"
                        >
                          <Ban className="h-3.5 w-3.5" /> {t('admin.orgConnectedAppsPage.actions.blockOrgWide')}
                        </button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      </StateRegion>

      {question?.action === 'block' && (
        <ReasonDialog
          title={t('admin.orgConnectedAppsPage.blockDialog.title', { name: question.client.displayName })}
          message={
            <>
              {t('admin.orgConnectedAppsPage.blockDialog.descriptionPrefix')}{' '}
              <span className="font-medium text-foreground">{question.client.displayName}</span>{' '}
              {t('admin.orgConnectedAppsPage.blockDialog.descriptionMiddle')}{' '}
              <span className="font-medium text-foreground">{orgName ?? t('admin.orgConnectedAppsPage.thisOrganization')}</span>.{' '}
              {t('admin.orgConnectedAppsPage.blockDialog.descriptionSuffix')}
            </>
          }
          reasonLabel={t('admin.orgConnectedAppsPage.blockDialog.reason')}
          placeholder={t('admin.orgConnectedAppsPage.blockDialog.reasonPlaceholder')}
          maxLength={500}
          confirmLabel={t('admin.orgConnectedAppsPage.blockDialog.blockOrgWide')}
          busy={busy}
          error={error}
          onClose={() => setQuestion(null)}
          onConfirm={(reason) => void block(question.client, reason)}
          dialogTestId="connected-app-block-dialog"
          reasonTestId="connected-app-block-reason"
          confirmTestId="connected-app-block-confirm"
        >
          {question.client.activeUserCount > 0 && (
            <div className="flex gap-2 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-warning-strong">
              <AlertTriangle className="mt-0.5 h-4 w-4 flex-none" aria-hidden />
              <p>
                <strong>{question.client.activeUserCount}</strong>{' '}
                {t('admin.orgConnectedAppsPage.blockDialog.authorizedUsers', {
                  count: question.client.activeUserCount,
                })}
              </p>
            </div>
          )}
        </ReasonDialog>
      )}

      {question?.action === 'unblock' && (
        <ConfirmDialog
          open
          startOnCancel
          onClose={() => {
            if (!busy) setQuestion(null);
          }}
          onConfirm={() => void unblock(question.client)}
          variant="warning"
          title={t('admin.orgConnectedAppsPage.unblockDialog.title', { name: question.client.displayName })}
          message={
            <>
              {t('admin.orgConnectedAppsPage.unblockDialog.descriptionPrefix')}{' '}
              <span className="font-medium text-foreground">{question.client.displayName}</span>{' '}
              {t('admin.orgConnectedAppsPage.unblockDialog.descriptionSuffix')}
            </>
          }
          confirmLabel={t('admin.orgConnectedAppsPage.unblockDialog.unblock')}
          isLoading={busy}
          dialogTestId="connected-app-unblock-dialog"
          confirmTestId="connected-app-unblock-confirm"
        >
          {error && <DialogError message={error} />}
        </ConfirmDialog>
      )}
    </div>
  );
}
