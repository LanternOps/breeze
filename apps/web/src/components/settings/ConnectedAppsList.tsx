import '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { fetchWithAuth } from '../../stores/auth';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { UserLink } from '../remote/UserLink';
import { EmptyState } from '../shared/EmptyState';
import { SearchBox } from '../shared/filter/SearchBox';
import { ObjectList, type ListColumn, type ListQueryState, type ListSource, type ObjectAction } from '../shared/list';
import { ErrorState } from '../shared/states/ErrorState';
import { LoadingState } from '../shared/states/LoadingState';
import { showToast } from '../shared/Toast';
import { usePermissions } from '@/lib/permissions';
import { runAction, ActionError } from '../../lib/runAction';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { resolvedFormattingLocale } from '@/lib/i18n/format';
import type { McpPartnerClientToolListMode } from '@breeze/shared';

interface AuthorizedPerson {
  id: string;
  name: string;
  email: string;
}

interface ConnectedApp {
  client_id: string;
  client_name: string;
  created_at: string;
  last_used_at: string | null;
  /** #12429: summary of this partner's active connections; null/absent = none to report. */
  mcp_tool_list_mode?: McpPartnerClientToolListMode;
  /** The people with a living connection, by name; the server names 50 at most. Absent from an older server. */
  authorized_by?: AuthorizedPerson[];
  /** How many they are; not cut. */
  authorized_by_count?: number;
}

/** The people of an app; null when the server did not say. */
function peopleOf(app: ConnectedApp): { labels: { id: string; label: string }[]; count: number } | null {
  if (!Array.isArray(app.authorized_by) || typeof app.authorized_by_count !== 'number') return null;
  const people = app.authorized_by;
  return {
    count: app.authorized_by_count,
    labels: people.map(({ id, name, email }) => ({
      id,
      // Two people of one name are told apart by their address.
      label: !name ? email : people.some((other) => other.id !== id && other.name === name) ? `${name} (${email})` : name,
    })),
  };
}

/** How many people a cell names before "+N", and a question before it gives their number. */
const NAMED_IN_CELL = 2;
const NAMED_IN_QUESTION = 5;

function AuthorizedBy({ app }: { app: ConnectedApp }) {
  const { t } = useTranslation('settings');
  const [open, setOpen] = useState(false);
  const people = peopleOf(app);
  if (!people) return null;
  if (people.count === 0) return <span className="text-muted-foreground">{t('connectedAppsList.nobody')}</span>;
  const shown = open ? people.labels : people.labels.slice(0, NAMED_IN_CELL);
  const more = people.count - Math.min(people.labels.length, NAMED_IN_CELL);
  const unnamed = people.count - people.labels.length;
  return (
    <div className="min-w-32 max-w-56">
      <ul>
        {shown.map(({ id, label }) => <li key={id} className="flex min-w-0"><UserLink id={id} name={label} /></li>)}
      </ul>
      {open && unnamed > 0 && <p className="text-muted-foreground">{t('connectedAppsList.peopleNotNamed', { count: unnamed })}</p>}
      {more > 0 && (
        <button
          type="button"
          aria-expanded={open}
          aria-label={open ? undefined : t('connectedAppsList.showMorePeople', { count: more })}
          onClick={() => setOpen(!open)}
          data-testid={`connected-app-people-${app.client_id}`}
          className="inline-flex min-h-6 items-center rounded-sm text-xs font-medium text-primary hover:underline focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
        >
          {open ? t('connectedAppsList.showFewerPeople') : `+${more}`}
        </button>
      )}
    </div>
  );
}

type Status =
  | { kind: 'loading' }
  | { kind: 'unauthenticated' }
  | { kind: 'disabled' }
  | { kind: 'error'; message: string }
  /** `error`: the list could not be read again; `apps` is what was read before. */
  | { kind: 'ready'; apps: ConnectedApp[]; error?: string };

const NONE: ConnectedApp[] = [];
const COLUMNS = ['app', 'people', 'registered', 'used'];
/** What an order was called in the links of this page before. */
const LEGACY_SORT_KEYS = { app: 'app', people: 'people', registered: 'registered', used: 'used' };
const appId = (app: ConnectedApp) => app.client_id;
const appName = (app: ConnectedApp) => app.client_name;

function matchesApp(app: ConnectedApp, { search }: ListQueryState): boolean {
  const wanted = search.trim().toLowerCase();
  return [app.client_name, app.client_id, ...(app.authorized_by ?? []).flatMap(({ name, email }) => [name, email])]
    .some((text) => text?.toLowerCase().includes(wanted));
}

export default function ConnectedAppsList() {
  const { t } = useTranslation('settings');
  // Revoking asks for connected_apps:manage, reading for connected_apps:read.
  const canRevoke = usePermissions().can('connected_apps', 'manage');
  const [status, setStatus] = useState<Status>({ kind: 'loading' });
  const [revoking, setRevoking] = useState<string | null>(null);
  const [revokeTarget, setRevokeTarget] = useState<ConnectedApp | null>(null);

  const apps = status.kind === 'ready' ? status.apps : NONE;
  const source = useMemo<ListSource<ConnectedApp, never>>(() => ({ kind: 'static', whole: true, rows: apps, matches: matchesApp }), [apps]);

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
      await runAction<number | null>({
        request: () =>
          fetchWithAuth(`/settings/connected-apps/${encodeURIComponent(app.client_id)}`, {
            method: 'DELETE',
          }),
        errorFallback: t('connectedAppsList.revokeFailedGeneric'),
        successMessage: (count) =>
          count === null
            ? t('connectedAppsList.revokeSuccess', { name: app.client_name })
            : count === 0
              ? t('connectedAppsList.revokeSuccessNobody', { name: app.client_name })
              : t('connectedAppsList.revokeSuccessPeople', { name: app.client_name, count }),
        parseSuccess: (body) => {
          const count = (body as { affected_people?: unknown } | null)?.affected_people;
          return typeof count === 'number' ? count : null;
        },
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

  /** Who loses what: by name while they are few and all named, else by number. */
  const revokeQuestion = (app: ConnectedApp): string => {
    const name = app.client_name;
    const people = peopleOf(app);
    if (!people) return t('connectedAppsList.revokeConfirm', { name });
    if (people.count === 0) return t('connectedAppsList.revokeConfirmNobody', { name });
    if (people.count > NAMED_IN_QUESTION || people.labels.length < people.count) {
      return t('connectedAppsList.revokeConfirmCount', { name, count: people.count });
    }
    const names = new Intl.ListFormat(resolvedFormattingLocale(), { style: 'long', type: 'conjunction' })
      .format(people.labels.map(({ label }) => label));
    return t('connectedAppsList.revokeConfirmPeople', { name, people: names, count: people.count });
  };

  if (status.kind === 'loading') {
    return <LoadingState layout="rows" columns={COLUMNS.length} testId="connected-apps-loading" />;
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

  const failure = (message: string) => <ErrorState message={message} onRetry={() => void load()} testId="connected-apps-error" retryTestId="connected-apps-retry" />;

  if (status.kind === 'error') return failure(status.message);

  if (status.apps.length === 0 && status.error) return failure(status.error);

  const namesPeople = status.apps.some((app) => peopleOf(app) !== null);
  const columns: ListColumn<ConnectedApp>[] = [
    {
      id: 'app',
      label: t('connectedAppsList.app'),
      locked: true,
      card: 'title',
      sortKey: 'app',
      exportValue: appName,
      cell: (app) => {
        const toolList = toolListLabel(app.mcp_tool_list_mode);
        return (
          <div className="min-w-0">
            <div className="break-words font-medium">{app.client_name}</div>
            <div className="break-all text-xs font-normal text-muted-foreground">{app.client_id}</div>
            {toolList && (
              <span
                data-testid={`connected-app-tool-list-${app.client_id}`}
                title={t('connectedAppsList.toolListHint')}
                className="mt-1 inline-flex rounded-full bg-muted px-2 py-0.5 text-xs font-medium"
              >
                {toolList}
              </span>
            )}
          </div>
        );
      },
    },
    {
      id: 'people',
      label: t('connectedAppsList.authorizedBy'),
      available: () => namesPeople,
      sortKey: 'people',
      exportValue: (app) => peopleOf(app)?.count ?? null,
      cell: (app) => <AuthorizedBy app={app} />,
    },
    {
      id: 'registered',
      label: t('connectedAppsList.registered'),
      sortKey: 'registered',
      exportValue: (app) => Date.parse(app.created_at),
      cell: (app) => <span className="text-muted-foreground">{formatDateTime(app.created_at)}</span>,
    },
    {
      id: 'used',
      label: t('connectedAppsList.lastUsed'),
      sortKey: 'used',
      exportValue: (app) => (app.last_used_at ? Date.parse(app.last_used_at) : null),
      cell: (app) => <span className="text-muted-foreground">{app.last_used_at ? formatDateTime(app.last_used_at) : t('connectedAppsList.never')}</span>,
    },
  ];
  const actions: ObjectAction<ConnectedApp, never>[] = !canRevoke ? [] : [{
    id: 'revoke',
    label: t('connectedAppsList.revoke'),
    accessibleName: (app) => `${t('connectedAppsList.revoke')}: ${app.client_name}`,
    surfaces: ['row'],
    primary: true,
    confirm: 'destructive',
    appliesTo: (app) => (revoking === app.client_id ? { reason: t('connectedAppsList.revoking') } : true),
    run: async (targets) => {
      const app = targets.mode === 'ids' ? apps.find(({ client_id }) => client_id === targets.ids[0]) : undefined;
      if (app) setRevokeTarget(app);
    },
  }];

  return (
    <>
    {status.error && <div className="mb-4">{failure(status.error)}</div>}
    <ObjectList<ConnectedApp, never>
      listId="settings.connected-apps"
      label={t('connectedAppsList.listLabel')}
      object={t('connectedAppsList.object')}
      columns={columns}
      defaultColumns={COLUMNS}
      source={source}
      legacySortKeys={LEGACY_SORT_KEYS}
      getRowId={appId}
      getRowLabel={appName}
      rowSelection={false}
      actions={actions}
      toolbar={(api) => (
        <SearchBox
          value={api.search}
          onChange={api.setSearch}
          scope={t('connectedAppsList.searchPlaceholder')}
          wait={false}
          testId="connected-apps-search"
          framed
          className="sm:w-80"
        />
      )}
      states={{
        empty: (
          <EmptyState
            title={t('connectedAppsList.noConnectedAppsYet')}
            description={t('connectedAppsList.emptyHint')}
            testId="connected-apps-empty"
          />
        ),
      }}
      testId="connected-apps"
    />
    <ConfirmDialog
      open={revokeTarget !== null}
      onClose={() => setRevokeTarget(null)}
      onConfirm={confirmRevoke}
      title={t('connectedAppsList.revokeTitle')}
      message={revokeTarget && revokeQuestion(revokeTarget)}
      confirmLabel={t('connectedAppsList.revoke')}
      variant="destructive"
      isLoading={revoking !== null}
    />
    </>
  );
}
