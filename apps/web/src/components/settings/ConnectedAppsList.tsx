import '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { useCallback, useEffect, useRef, useState } from 'react';
import { fetchWithAuth } from '../../stores/auth';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { ListPager } from '../shared/list/ListPager';
import { SortableTh } from '../shared/SortableTh';
import { showToast } from '../shared/Toast';
import { useSortedPages } from './useSortedPages';
import { usePermissions } from '@/lib/permissions';
import { runAction, ActionError } from '../../lib/runAction';
import { formatDateTime } from '@/lib/dateTimeFormat';
import type { McpPartnerClientToolListMode } from '@breeze/shared';

interface ConnectedApp {
  client_id: string;
  client_name: string;
  created_at: string;
  last_used_at: string | null;
  /** #12429: summary of this partner's active connections; null/absent = none to report. */
  mcp_tool_list_mode?: McpPartnerClientToolListMode;
}

type Status =
  | { kind: 'loading' }
  | { kind: 'unauthenticated' }
  | { kind: 'disabled' }
  | { kind: 'error'; message: string }
  /** `error`: the list could not be read again; `apps` is what was read before. */
  | { kind: 'ready'; apps: ConnectedApp[]; error?: string };

const NONE: ConnectedApp[] = [];

export default function ConnectedAppsList() {
  const { t } = useTranslation('settings');
  // Revoking asks for connected_apps:manage, reading for connected_apps:read.
  const canRevoke = usePermissions().can('connected_apps', 'manage');
  const [status, setStatus] = useState<Status>({ kind: 'loading' });
  const [revoking, setRevoking] = useState<string | null>(null);
  const [revokeTarget, setRevokeTarget] = useState<ConnectedApp | null>(null);

  const list = useSortedPages({
    rows: status.kind === 'ready' ? status.apps : NONE,
    testId: 'connected-apps',
    valueOf: {
      app: (app) => app.client_name,
      registered: (app) => Date.parse(app.created_at),
      used: (app) => app.last_used_at && Date.parse(app.last_used_at),
    },
  });

  const readRef = useRef(0);
  const load = useCallback(async () => {
    const read = ++readRef.current;
    const fail = (message: string) =>
      setStatus((current) => (current.kind === 'ready' ? { ...current, error: message } : { kind: 'error', message }));
    // The list stays on screen while it is read again after a revoke.
    setStatus((current) => (current.kind === 'ready' ? current : { kind: 'loading' }));
    try {
      const res = await fetchWithAuth('/settings/connected-apps');
      if (read !== readRef.current) return;
      if (res.status === 401) {
        window.location.href = '/login?next=/settings/connected-apps';
        setStatus({ kind: 'unauthenticated' });
        return;
      }
      // The API only mounts this route when MCP_OAUTH_ENABLED=true, so a 404
      // means the feature is off on this server, not that the request broke.
      if (res.status === 404) {
        setStatus({ kind: 'disabled' });
        return;
      }
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        fail(body?.message ?? t('connectedAppsList.requestFailed', { status: res.status }));
        return;
      }
      const body = (await res.json()) as { clients: ConnectedApp[] };
      if (read !== readRef.current) return;
      setStatus({ kind: 'ready', apps: body.clients ?? [] });
    } catch (err) {
      if (read === readRef.current) fail(err instanceof Error ? err.message : t('connectedAppsList.networkError'));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const confirmRevoke = async () => {
    const app = revokeTarget;
    if (!app) return;
    setRevoking(app.client_id);
    try {
      await runAction({
        request: () =>
          fetchWithAuth(`/settings/connected-apps/${encodeURIComponent(app.client_id)}`, {
            method: 'DELETE',
          }),
        errorFallback: t('connectedAppsList.revokeFailedGeneric'),
        successMessage: t('connectedAppsList.revokeSuccess', { name: app.client_name }),
        parseSuccess: () => null,
      });
      setRevokeTarget(null);
      setStatus((current) =>
        current.kind === 'ready' ? { ...current, apps: current.apps.filter((a) => a.client_id !== app.client_id) } : current);
      await load();
    } catch (err) {
      setRevokeTarget(null);
      if (err instanceof ActionError && err.status === 401) return; // auth redirect handles it
      if (!(err instanceof ActionError)) {
        showToast({
          type: 'error',
          message: err instanceof Error ? err.message : t('connectedAppsList.networkErrorDuringRevoke'),
        });
      }
    } finally {
      setRevoking(null);
    }
  };

  // Read-only: each person sets this for their own connection.
  const toolListLabel = (mode: ConnectedApp['mcp_tool_list_mode']): string | null => {
    switch (mode) {
      case 'full': return t('connectedAppsList.toolListFull');
      case 'progressive': return t('connectedAppsList.toolListProgressive');
      case 'default': return t('connectedAppsList.toolListDefault');
      case 'mixed': return t('connectedAppsList.toolListMixed');
      default: return null;
    }
  };

  if (status.kind === 'loading') {
    return <p className="text-sm text-muted-foreground">{t('connectedAppsList.loadingConnectedApps')}</p>;
  }

  if (status.kind === 'unauthenticated') {
    return <p className="text-sm text-muted-foreground">{t('connectedAppsList.redirectingToSignIn')}</p>;
  }

  if (status.kind === 'disabled') {
    return (
      <div className="rounded-md border border-dashed bg-muted/30 p-8 text-center" role="status">
        <p className="text-sm font-medium">{t('connectedAppsList.notEnabledTitle')}</p>
        <p className="mt-1 text-sm text-muted-foreground">{t('connectedAppsList.notEnabledBody')}</p>
      </div>
    );
  }

  const failure = (message: string) => (
      <div role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 p-4 text-sm text-destructive-ink">
        {message}
        <button type="button" onClick={() => void load()} className="ml-2 font-medium underline" data-testid="connected-apps-retry">
          {t('common:actions.retry')}</button>
      </div>
  );

  if (status.kind === 'error') return failure(status.message);

  if (status.apps.length === 0 && status.error) return failure(status.error);

  if (status.apps.length === 0) {
    return (
      <div className="rounded-md border border-dashed bg-muted/30 p-8 text-center">
        <p className="text-sm font-medium">{t('connectedAppsList.noConnectedAppsYet')}</p>
        <p className="mt-1 text-sm text-muted-foreground">
          {t('connectedAppsList.emptyHint')}</p>
      </div>
    );
  }

  return (
    <>
    {status.error && <div className="mb-4">{failure(status.error)}</div>}
    <div className="rounded-md border bg-card">
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead className="bg-muted/40 text-left text-xs text-muted-foreground">
          <tr>
            <SortableTh {...list.column('app', t('connectedAppsList.app'))} className="px-4 py-2.5" />
            <SortableTh {...list.column('registered', t('connectedAppsList.registered'))} className="px-4 py-2.5" />
            <SortableTh {...list.column('used', t('connectedAppsList.lastUsed'))} className="px-4 py-2.5" />
            <th className="sticky right-0 bg-muted px-4 py-2.5 text-right font-medium">
              <span className="sr-only">{t('connectedAppsList.actions')}</span>
            </th>
          </tr>
        </thead>
        <tbody className="divide-y">
          {list.pageRows.map((app) => {
            const isBusy = revoking === app.client_id;
            const toolList = toolListLabel(app.mcp_tool_list_mode);
            return (
              <tr key={app.client_id}>
                <td className="px-4 py-3">
                  <div className="font-medium">{app.client_name}</div>
                  <div className="text-xs text-muted-foreground">{app.client_id}</div>
                  {toolList && (
                    <span
                      data-testid={`connected-app-tool-list-${app.client_id}`}
                      title={t('connectedAppsList.toolListHint')}
                      className="mt-1 inline-flex rounded-full bg-muted px-2 py-0.5 text-xs font-medium"
                    >
                      {toolList}
                    </span>
                  )}
                </td>
                <td className="px-4 py-3 text-muted-foreground">{formatDateTime(app.created_at)}</td>
                <td className="px-4 py-3 text-muted-foreground">{app.last_used_at ? formatDateTime(app.last_used_at) : t('connectedAppsList.never')}</td>
                <td className="sticky right-0 bg-card px-4 py-3 text-right">
                  {canRevoke && <button
                    type="button"
                    onClick={() => setRevokeTarget(app)}
                    disabled={isBusy}
                    className="inline-flex h-8 items-center justify-center rounded-md border border-destructive/40 bg-transparent px-3 text-xs font-medium text-destructive transition hover:bg-destructive/10 disabled:cursor-not-allowed disabled:opacity-60"
                  >
                    {isBusy ? t('connectedAppsList.revoking') : t('connectedAppsList.revoke')}
                  </button>}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
    {list.pager && <ListPager {...list.pager} />}
    </div>
    <ConfirmDialog
      open={revokeTarget !== null}
      onClose={() => setRevokeTarget(null)}
      onConfirm={confirmRevoke}
      title={t('connectedAppsList.revokeTitle')}
      message={t('connectedAppsList.revokeConfirm', { name: revokeTarget?.client_name })}
      confirmLabel={t('connectedAppsList.revoke')}
      variant="destructive"
      isLoading={revoking !== null}
    />
    </>
  );
}
