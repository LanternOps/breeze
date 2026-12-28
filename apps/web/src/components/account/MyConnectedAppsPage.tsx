import { useState } from 'react';
import { Plug, ArrowLeft } from 'lucide-react';
import type { McpConnectionToolListMode, McpToolListMode } from '@breeze/shared';
import { fetchWithAuth, handleSessionExpired } from '../../stores/auth';
import { ActionError, handleActionError, mayHaveHappened, runAction } from '../../lib/runAction';
import { EmptyState } from '../shared/EmptyState';
import { PageHeader } from '../shared/PageHeader';
import { ReadRegion, readBody, useRead } from '../shared/states';
import { RevokeAccessDialog } from './RevokeAccessDialog';
import McpToolListModeField, { type McpToolListModeFieldValue } from '../shared/McpToolListModeField';
import AccountSubNav from './AccountSubNav';
import { formatAbsolute, formatRelative } from './relativeTime';
import { useTranslation } from 'react-i18next';
// Initializes the shared i18next singleton. Islands hydrate independently, so
// an island that hydrates before whichever other island happens to pull i18n in
// would otherwise render raw keys (and mismatch the SSR markup).
import '../../lib/i18n';

interface OauthClient {
  clientId: string;
  displayName: string;
  createdAt: string;
  lastUsedAt: string | null;
  lastApprovalDecidedAt: string | null;
  revokedAt: string | null;
  /** #12429: absent from an older API. */
  toolListMode?: McpConnectionToolListMode;
}

interface Loaded {
  clients: OauthClient[];
  mcpToolListDefault: McpToolListMode;
}

/** The app the question was opened for: it stays the same when the list is read again. */
interface Revoking {
  client: OauthClient;
  isOnly: boolean;
}

export default function MyConnectedAppsPage() {
  const { t } = useTranslation('common');
  const [question, setQuestion] = useState<Revoking | null>(null);
  const [revoking, setRevoking] = useState(false);
  const read = useRead<Loaded>(
    '/me/oauth-clients',
    async (url) => {
      const body = await readBody<Partial<Loaded>>(await fetchWithAuth(url));
      return { clients: body.clients ?? [], mcpToolListDefault: body.mcpToolListDefault ?? 'full' };
    },
    // Another row may hold an unsaved choice: the rows stay when a refresh fails.
    { keepOnFailure: ({ clients }) => clients.length > 0 },
  );

  const revoke = async (reason: string | undefined) => {
    if (!question) return;
    const { client } = question;
    setRevoking(true);
    try {
      await runAction({
        request: () => fetchWithAuth(`/me/oauth-clients/${encodeURIComponent(client.clientId)}/revoke`, {
          method: 'POST',
          body: JSON.stringify({ reason }),
        }),
        // The answer is an empty 204.
        parseSuccess: () => null,
        successMessage: t('account.apps.revokedToast', { app: client.displayName }),
        errorFallback: t('account.errors.revoke'),
        onUnauthorized: handleSessionExpired,
      });
      setQuestion(null);
      read.reload();
    } catch (err) {
      handleActionError(err, t('account.errors.revoke'));
      // Revoked meanwhile: there is nothing left to ask.
      const settled = err instanceof ActionError && (err.status === 404 || err.status === 409);
      if (settled) setQuestion(null);
      if (settled || mayHaveHappened(err)) read.reload();
    } finally {
      setRevoking(false);
    }
  };

  return (
    <div className="mx-auto w-full max-w-3xl space-y-6 px-4 py-8">
      <div className="space-y-2">
        <a
          href="/"
          className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"
        >
          <ArrowLeft className="h-4 w-4" />
          {t('account.returnDashboard')}
        </a>
        <PageHeader title={t('account.apps.title')} description={t('account.apps.description')} />
      </div>

      <AccountSubNav current="connected-apps" />

      <ReadRegion
        read={read}
        label={t('account.apps.title')}
        errorTitle={t('account.apps.loadFailed')}
        layout="rows"
        testId="account-connected-apps"
      >
        {({ clients, mcpToolListDefault }) => (clients.length === 0 ? (
          <EmptyState
            icon={<Plug className="h-7 w-7" />}
            headingLevel={2}
            title={t('account.apps.empty')}
            description={t('account.apps.emptyDescription')}
          />
        ) : (
        <div className="overflow-hidden rounded-lg border bg-card">
          <ul className="divide-y">
            {clients.map((client) => {
              const active = !client.revokedAt;
              return (
                <li key={client.clientId} className="p-4 sm:p-5">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="space-y-1">
                      <div className="flex items-center gap-2">
                        <Plug className="h-4 w-4 text-muted-foreground" aria-hidden />
                        <span className="font-medium">{client.displayName}</span>
                        {active ? (
                          <span className="rounded-full bg-emerald-500/10 px-2 py-0.5 text-xs font-medium text-emerald-700 dark:text-emerald-400">
                            {t('states.active')}
                          </span>
                        ) : (
                          <span className="rounded-full bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground">
                            {t('account.revoked')}
                          </span>
                        )}
                      </div>
                      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
                        <dt>{t('account.apps.authorized')}</dt>
                        <dd title={formatAbsolute(client.createdAt)}>
                          {formatRelative(client.createdAt)}
                        </dd>
                        <dt>{t('account.apps.lastUsed')}</dt>
                        <dd title={formatAbsolute(client.lastUsedAt)}>
                          {formatRelative(client.lastUsedAt)}
                        </dd>
                        {client.lastApprovalDecidedAt && (
                          <>
                            <dt>{t('account.apps.lastDecision')}</dt>
                            <dd title={formatAbsolute(client.lastApprovalDecidedAt)}>
                              {formatRelative(client.lastApprovalDecidedAt)}
                            </dd>
                          </>
                        )}
                        {!active && (
                          <>
                            <dt>{t('account.revoked')}</dt>
                            <dd title={formatAbsolute(client.revokedAt)}>
                              {formatRelative(client.revokedAt)}
                            </dd>
                          </>
                        )}
                      </dl>
                    </div>
                    {active && (
                      <button
                        type="button"
                        onClick={() => setQuestion({ client, isOnly: clients.filter((c) => !c.revokedAt).length <= 1 })}
                        className="inline-flex h-9 items-center justify-center rounded-md border border-destructive/40 px-3 text-sm font-medium text-destructive transition hover:bg-destructive/10"
                      >
                        {t('account.revoke')}
                      </button>
                    )}
                  </div>
                  {active && client.toolListMode && client.toolListMode.kind !== 'none' && (
                    <ConnectionToolListMode
                      // A changed stored value starts this row's draft over.
                      key={client.toolListMode.kind === 'uniform' ? `uniform:${client.toolListMode.stored}` : 'mixed'}
                      clientId={client.clientId}
                      mode={client.toolListMode}
                      deploymentDefault={mcpToolListDefault}
                      reading={read.loading}
                      onSaved={read.reload}
                    />
                  )}
                </li>
              );
            })}
          </ul>
        </div>
        ))}
      </ReadRegion>

      {question && (
        <RevokeAccessDialog
          key={question.client.clientId}
          title={t('account.apps.revokeTitle', { app: question.client.displayName })}
          description={t('account.apps.revokeDescription')}
          lastOne={question.isOnly
            ? { title: t('account.apps.onlyAppTitle'), description: t('account.apps.onlyAppDescription') }
            : undefined}
          reasonPlaceholder={t('account.apps.reasonPlaceholder')}
          confirmLabel={t('account.apps.revokeAction')}
          busy={revoking}
          onClose={() => setQuestion(null)}
          onConfirm={(reason) => void revoke(reason)}
        />
      )}
    </div>
  );
}

/**
 * One control per app, as the list is one row per app: it writes every active
 * connection the signed-in user has to it, across all partners, and says so.
 */
function ConnectionToolListMode({
  clientId,
  mode,
  deploymentDefault,
  reading,
  onSaved,
}: {
  clientId: string;
  mode: Exclude<McpConnectionToolListMode, { kind: 'none' }>;
  deploymentDefault: McpToolListMode;
  /** The stored value is being read again: what is chosen cannot be compared with it yet. */
  reading: boolean;
  onSaved: () => void;
}) {
  const { t } = useTranslation('common');
  const stored: McpToolListModeFieldValue = mode.kind === 'mixed' ? 'mixed' : mode.stored;
  const [draft, setDraft] = useState<McpToolListModeFieldValue>(stored);
  const [saving, setSaving] = useState(false);

  const save = async () => {
    if (draft === 'mixed') return;
    setSaving(true);
    try {
      await runAction({
        request: () =>
          fetchWithAuth(`/me/oauth-clients/${encodeURIComponent(clientId)}/mcp-tool-list-mode`, {
            method: 'PATCH',
            body: JSON.stringify({ mcp_tool_list_mode: draft }),
          }),
        successMessage: t('longTail.mcpToolListMode.saved'),
        errorFallback: t('longTail.mcpToolListMode.saveFailed'),
        onUnauthorized: handleSessionExpired,
      });
      onSaved();
    } catch (err) {
      handleActionError(err, t('longTail.mcpToolListMode.saveFailed'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div data-testid={`connection-tool-list-${clientId}`} className="mt-4 max-w-md space-y-2">
      <McpToolListModeField
        idPrefix={`connection-${clientId}`}
        variant="connection"
        value={draft}
        effective={mode.kind === 'uniform' && draft === mode.stored ? mode.effective : null}
        deploymentDefault={deploymentDefault}
        onChange={setDraft}
        disabled={saving}
      />
      {mode.kind === 'mixed' && (
        <p className="text-xs text-amber-700 dark:text-amber-400">{t('longTail.mcpToolListMode.mixedHelp')}</p>
      )}
      <p className="text-xs text-muted-foreground">{t('longTail.mcpToolListMode.allConnections')}</p>
      <button
        type="button"
        data-testid="connection-tool-list-save"
        onClick={save}
        disabled={saving || reading || draft === stored}
        className="inline-flex h-9 items-center justify-center rounded-md bg-primary px-3 text-sm font-medium text-primary-foreground transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-60"
      >
        {saving ? t('longTail.mcpToolListMode.saving') : t('longTail.mcpToolListMode.save')}
      </button>
    </div>
  );
}
