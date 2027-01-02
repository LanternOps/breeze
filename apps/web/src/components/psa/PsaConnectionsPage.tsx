import { useCallback, useEffect, useRef, useState } from 'react';
import PsaConnectionList, { createsAlertTickets, type PsaConnection } from './PsaConnectionList';
import PsaConnectionForm, {
  type PsaConnectionFormValues,
  type PsaCredentialField
} from './PsaConnectionForm';
import PsaTicketList from './PsaTicketList';
import PsaCompanyImport from './PsaCompanyImport';
import PsaAlertTicketingCard from './PsaAlertTicketingCard';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { throwIfNotOk } from '@/lib/httpError';
import { friendlyFetchError } from '@/lib/utils';
import { useDefaultOwnerScope } from '@/hooks/useDefaultOwnerScope';
import { useDialogReturnFocus } from '@/hooks/useDialogReturnFocus';
import { useOrgStore } from '../../stores/orgStore';
import { runAction, ActionError } from '../../lib/runAction';
import { useJwtClaims } from '@/lib/authScope';
import { usePermissions } from '@/lib/permissions';
import { showToast } from '../shared/Toast';
import { ErrorState } from '../shared/states/ErrorState';
import { StateRegion } from '../shared/states/StateRegion';
import { isCount } from '../shared/list/usePagedRead';
import { usePageHistory } from '@/lib/usePageHistory';
import { PageHeader } from '../shared/PageHeader';
import AccessDenied from '../shared/AccessDenied';
import { useTranslation } from 'react-i18next';
import { Plug, Plus } from 'lucide-react';
import { Dialog } from '../shared/Dialog';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { IntegrationPanelHeader } from '../integrations/IntegrationPanelHeader';
// Initializes the shared i18next singleton. Islands hydrate independently, so
// an island that hydrates before whichever other island happens to pull i18n in
// would otherwise render raw keys (and mismatch the SSR markup).
import '../../lib/i18n';
import { useStableT } from '@/lib/i18n/useStableT';

type ModalMode = 'closed' | 'add' | 'edit' | 'delete' | 'import';

const FORM_TITLE_ID = 'psa-connection-form-dialog-title';

export interface PsaConnectionsPageProps {
  /** Rendered as a panel inside the Integrations page, which owns the page h1:
   *  the title drops to an h2 panel header. Standalone routes keep the h1. */
  embedded?: boolean;
}

type TestResult = {
  success: boolean;
  message?: string;
  error?: string;
  /** The credentials work, but something that hangs on them did not. */
  warning?: string;
};

// Server round-trip contract (see serializeConnection in apps/api/src/routes/psa.ts):
// GET /psa/connections/:id returns nested `settings`, and — only for callers
// holding organizations:write — the NON-SECRET credential fields for edit
// prefill plus `credentialFields`, the per-field presence map for the stored
// secrets. Secrets themselves are never returned, and a read-only caller gets
// neither block, so both are optional here.
type PsaConnectionDetails = {
  id: string;
  name: string;
  /** 'partner' = partner-wide ("All orgs"), epic #2135. Immutable after create. */
  ownerScope?: 'organization' | 'partner';
  provider: PsaConnectionFormValues['provider'];
  /** True when ANY credential material is stored (not permission-gated). */
  hasCredentials?: boolean;
  /** Deprecated server-side; no PSA sync worker writes it. */
  lastSyncedAt?: string | null;
  settings?: {
    defaultQueue?: string;
  };
  credentials?: Partial<Record<'baseUrl' | PsaCredentialField, string>>;
  credentialFields?: Partial<Record<PsaCredentialField, boolean>>;
};

// Every credential key the form can produce; the server decides which ones a
// given provider requires. Keep in sync with PROVIDER_CREDENTIAL_FIELDS.
const CREDENTIAL_FIELDS = [
  'baseUrl',
  'username',
  'password',
  'apiToken',
  'clientId',
  'clientSecret',
  'email',
  'companyId',
  'publicKey',
  'privateKey',
  'integrationCode',
  'secret',
  'apiKey',
  'personalAccessToken'
] as const;

const originOf = (url: string | undefined): string | undefined => {
  try {
    return url ? new URL(url).origin : undefined;
  } catch {
    return undefined;
  }
};

// Map flat form values onto the server's nested {credentials, settings} payload.
// On PATCH the server merges what it is sent over what it stores, so:
// - a blank secret is omitted, which keeps the stored one (the form says so);
// - a stored value that was not changed is omitted too: the server reads a value
//   of one sign-in method as a switch to it, and would delete the secret of the other;
// - at another address the server keeps nothing, so everything is sent;
// - a stored value that the form showed and the user cleared is sent as null,
//   which deletes it (or is refused, when the provider needs it);
// - a queue that was cleared is sent as empty.
// Ticket sync is not implemented (#9655), so no sync settings are sent (#9947).
function toConnectionPayload(values: PsaConnectionFormValues, stored?: PsaConnectionDetails | null) {
  const storedQueue = stored?.settings?.defaultQueue;
  const credentials: Record<string, string | null> = {};
  const sendsAll = !stored || originOf(values.baseUrl) !== originOf(stored.credentials?.baseUrl);
  for (const field of CREDENTIAL_FIELDS) {
    const value = values[field];
    if (typeof value === 'string' && value.trim() !== '') {
      if (sendsAll || value !== stored?.credentials?.[field]) credentials[field] = value;
    } else if (stored?.credentials?.[field]) {
      credentials[field] = null;
    }
  }

  return {
    name: values.name,
    // Without a change there is nothing for the server to check or to write.
    ...(!stored || Object.keys(credentials).length > 0 ? { credentials } : {}),
    settings: {
      ...(values.defaultQueue && values.defaultQueue.trim() !== '' 
        ? { defaultQueue: values.defaultQueue }
        : storedQueue ? { defaultQueue: '' } : {})
    }
  };
}

/** The outcome of a connection test, inside the form it was started from. */
function ConnectionTestResult({ result }: { result: TestResult }) {
  const { t } = useTranslation('common');
  return (
    <div role="status" data-testid="psa-test-result">
      {result.success ? (
        <div className="flex items-start gap-3 rounded-md border border-green-200 bg-green-50 p-4 dark:border-green-800 dark:bg-green-950">
          <svg
            className="h-6 w-6 shrink-0 text-green-600 dark:text-green-400"
            fill="none"
            viewBox="0 0 24 24"
            stroke="currentColor"
          >
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={2}
              d="M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z"
            />
          </svg>
          <div>
            <h3 className="font-medium text-green-800 dark:text-green-200">{t('longTail.psa.PsaConnectionsPage.test.successTitle')}</h3>
            <p className="text-sm text-green-700 dark:text-green-300">
              {result.message || t('longTail.psa.PsaConnectionsPage.test.successMessage')}
            </p>
            {result.warning && (
              <p className="mt-2 text-sm font-medium text-warning-ink" role="alert" data-testid="psa-test-warning">
                {t('longTail.psa.PsaConnectionsPage.test.ticketsNotResumed')}
              </p>
            )}
          </div>
        </div>
      ) : (
        <div className="flex items-start gap-3 rounded-md border border-destructive/40 bg-destructive/10 p-4">
          <svg
            className="h-6 w-6 shrink-0 text-destructive"
            fill="none"
            viewBox="0 0 24 24"
            stroke="currentColor"
          >
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={2}
              d="M12 8v4m0 4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z"
            />
          </svg>
          <div>
            <h3 className="font-medium text-destructive">{t('longTail.psa.PsaConnectionsPage.test.failedTitle')}</h3>
            <p className="mt-1 text-sm text-destructive/90">
              {result.error || t('longTail.psa.PsaConnectionsPage.test.failedMessage')}
            </p>
            <p className="mt-2 text-sm text-muted-foreground">
              {t('longTail.psa.PsaConnectionsPage.test.verifyHelp')}
            </p>
          </div>
        </div>
      )}
    </div>
  );
}

/** The connections and their tickets are read with organizations:read. */
export default function PsaConnectionsPage(props: PsaConnectionsPageProps = {}) {
  const { permissions, can } = usePermissions();
  if (permissions && !can('organizations', 'read')) return <AccessDenied testId="psa-access-denied" />;
  return <PsaConnections {...props} />;
}

function PsaConnections({ embedded = false }: PsaConnectionsPageProps) {
  usePageHistory();
  const { t } = useTranslation('common');
  const stableT = useStableT(t); // #3632: effect-safe translator; JSX keeps `t`
  const [connections, setConnections] = useState<PsaConnection[]>([]);
  // All of them, also the ones beyond the page the server sent.
  const [connectionTotal, setConnectionTotal] = useState<number>();
  // Goes up after an action: the tickets and the alert ticketing cards are read again.
  const [revision, setRevision] = useState(0);
  const [loading, setLoading] = useState(true);
  // The error itself: its sentence is made when it is drawn, in the language of that moment.
  const [failure, setError] = useState<unknown>();
  const error = failure === undefined ? undefined : friendlyFetchError(failure, t('longTail.psa.PsaConnectionsPage.errors.fetchConnections'));
  // The server refused the list: reading it again would be refused again.
  const [denied, setDenied] = useState(false);
  const [modalMode, setModalMode] = useState<ModalMode>('closed');
  const [selectedConnection, setSelectedConnection] = useState<PsaConnection | null>(null);
  const [selectedConnectionDetails, setSelectedConnectionDetails] = useState<PsaConnectionDetails | null>(null);
  // The connection whose stored values could not be read for editing.
  const [editLoadError, setEditLoadError] = useState<{ connection: PsaConnection; message?: string } | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [testingConnection, setTestingConnection] = useState(false);
  const [testResult, setTestResult] = useState<TestResult | null>(null);

  // Same UX gate as ScriptForm/ScriptBundleImport (#3262): partner-wide is only
  // meaningful for partner-scope callers, and within partner scope only for
  // users holding the partner-wide capability. Absent = capable; the server
  // (canManagePartnerWidePolicies) enforces regardless — this is UX only.
  const canManagePartnerWide = useAuthStore(s => s.user?.canManagePartnerWide ?? true);
  // Repo-wide rule for "what does a new config object default to" — do not
  // inline a literal here (epic #2135; 8 surfaces share this hook).
  const { isPartnerScope, defaultOwnerScope } = useDefaultOwnerScope();
  const { can } = usePermissions();
  const canManage = can('organizations', 'write');
  // The company import creates organizations and their sites for the whole partner,
  // so its routes take nobody of one organization, and ask for the right to manage
  // for all organizations whoever owns the connection (`resolveImportConnection`).
  const claims = useJwtClaims();
  const isAboveOrganizations = claims.status === 'resolved' && (claims.claims.scope === 'partner' || claims.claims.scope === 'system');
  const managesAllOrganizations = useAuthStore(s => s.user?.canManagePartnerWide === true);
  const canImport = canManage && can('sites', 'write') && isAboveOrganizations && managesAllOrganizations;
  const showOwnerScope = isPartnerScope && canManagePartnerWide;
  const organizations = useOrgStore(s => s.organizations);
  const currentOrgId = useOrgStore(s => s.currentOrgId);
  const ownerOrgOptions = showOwnerScope
    ? organizations.map(o => ({ id: o.id, name: o.name }))
    : [];

  /**
   * A partner-wide connection the caller may SEE but not MUTATE. Mirrors the
   * server's canManagePartnerWidePolicies gate so restricted users don't meet a
   * 403 toast after clicking (finding 7) — the server still enforces.
   */
  const isLockedPartnerWide = useCallback(
    (connection: PsaConnection) =>
      connection.ownerScope === 'partner' && !canManagePartnerWide,
    [canManagePartnerWide]
  );

  // The newest request wins. A quiet one, after an action, keeps the page on
  // screen with its searches, filters and ticket page.
  const listRequestRef = useRef(0);

  const fetchConnections = useCallback(async ({ quiet = false }: { quiet?: boolean } = {}) => {
    const request = ++listRequestRef.current;
    try {
      if (!quiet) setLoading(true);
      setError(undefined);
      const response = await fetchWithAuth('/psa/connections');
      if (response.status === 403) {
        if (request === listRequestRef.current) setDenied(true);
        return;
      }
      throwIfNotOk(response);
      const data = await response.json();
      if (request !== listRequestRef.current) return;
      setConnections(data.data ?? []);
      setConnectionTotal(isCount(data.pagination?.total) ? data.pagination.total : undefined);
    } catch (err) {
      if (request !== listRequestRef.current) return;
      setError(err);
    } finally {
      if (request === listRequestRef.current) setLoading(false);
    }
  }, [stableT]);

  const fetchConnectionDetails = useCallback(
    async (connectionId: string): Promise<{ details: PsaConnectionDetails } | { message?: string }> => {
      try {
        const response = await fetchWithAuth(`/psa/connections/${connectionId}`);
        const data = await response.json().catch(() => null);
        if (response.ok && data?.data) return { details: data.data as PsaConnectionDetails };
        return { message: typeof data?.error === 'string' ? data.error : undefined };
      } catch {
        return {};
      }
    },
    []
  );

  useEffect(() => {
    fetchConnections();
  }, [fetchConnections]);

  // Counts what the user opened. The details of an Edit arrive later, and must
  // not change the target of a form that was opened since.
  const openSeq = useRef(0);

  // Edits still being saved, by connection.
  const savesRef = useRef(new Map<string, Promise<unknown>>());

  const nextOpenSeq = () => {
    // A test, a save or a deletion that still runs belongs to the form before.
    setTestingConnection(false);
    setSubmitting(false);
    return ++openSeq.current;
  };

  const handleAdd = () => {
    nextOpenSeq();
    setEditLoadError(null);
    setSelectedConnection(null);
    setSelectedConnectionDetails(null);
    setModalMode('add');
  };

  const handleEdit = async (connection: PsaConnection) => {
    const seq = nextOpenSeq();
    // Values read before a save that still runs would be written back over it.
    await savesRef.current.get(connection.id);
    const result = await fetchConnectionDetails(connection.id);
    if (seq !== openSeq.current) return;
    if (!('details' in result)) {
      // No form over values that were not read: its empty fields would be saved
      // as another provider's connection over the stored one.
      setEditLoadError({ connection, message: result.message });
      return;
    }
    setEditLoadError(null);
    setSelectedConnection(connection);
    setSelectedConnectionDetails(result.details);
    setModalMode('edit');
  };

  const handleToggleStatus = async (connection: PsaConnection, newStatus: 'active' | 'paused') => {
    try {
      await runAction({
        request: () => fetchWithAuth(`/psa/connections/${connection.id}/status`, {
          method: 'POST',
          body: JSON.stringify({ status: newStatus })
        }),
        errorFallback: t('longTail.psa.PsaConnectionsPage.errors.updateStatus'),
        successMessage: newStatus === 'active'
          ? t('longTail.psa.PsaConnectionsPage.success.resumed', { name: connection.name })
          : t('longTail.psa.PsaConnectionsPage.success.paused', { name: connection.name })
      });
      await fetchConnections({ quiet: true });
      setRevision(n => n + 1);
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return;
      if (!(err instanceof ActionError)) {
        showToast({ type: 'error', message: t('longTail.psa.PsaConnectionsPage.errors.updateStatus') });
      }
    }
  };

  const handleDelete = (connection: PsaConnection) => {
    nextOpenSeq();
    setSelectedConnection(connection);
    setModalMode('delete');
  };

  const handleImportCompanies = (connection: PsaConnection) => {
    nextOpenSeq();
    setSelectedConnection(connection);
    setModalMode('import');
  };

  const handleCloseModal = () => {
    nextOpenSeq();
    setModalMode('closed');
    setSelectedConnection(null);
    setSelectedConnectionDetails(null);
    setTestResult(null);
  };

  const handleTestConnection = async () => {
    if (!selectedConnection) return;

    // A late answer must not land in a form that was opened since.
    const seq = openSeq.current;
    setTestingConnection(true);
    setTestResult(null);

    try {
      // The route answers HTTP 200 with {success:false} on a rejected
      // credential, which runAction treats as a failure (and toasts). The edit
      // form shows the result in both branches: it carries the provider's own
      // message, and what was typed in the form stays.
      const data = await runAction<TestResult>({
        request: () => fetchWithAuth(`/psa/connections/${selectedConnection.id}/test`, {
          method: 'POST'
        }),
        errorFallback: t('longTail.psa.PsaConnectionsPage.errors.testFailed')
      });
      if (seq === openSeq.current) setTestResult(data);
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return;
      if (!(err instanceof ActionError)) {
        showToast({ type: 'error', message: t('longTail.psa.PsaConnectionsPage.errors.testFailed') });
      }
      const body = err instanceof ActionError ? (err.body as TestResult | undefined) : undefined;
      if (seq !== openSeq.current) return;
      setTestResult({
        success: false,
        error: body?.error
          ?? (err instanceof Error ? err.message : t('longTail.psa.PsaConnectionsPage.errors.testFailed'))
      });
    } finally {
      if (seq === openSeq.current) setTestingConnection(false);
    }
  };

  const handleSubmit = async (values: PsaConnectionFormValues) => {
    // Only the form that was saved is closed, not one that was opened since.
    const seq = openSeq.current;
    setSubmitting(true);
    try {
      const url = modalMode === 'edit' && selectedConnection
        ? `/psa/connections/${selectedConnection.id}`
        : '/psa/connections';
      const method = modalMode === 'edit' ? 'PATCH' : 'POST';

      const base = toConnectionPayload(
        values,
        modalMode === 'edit' ? selectedConnectionDetails : null
      );
      // ownerScope is create-only (epic #2135) — the PATCH schema rejects it,
      // and re-homing a connection is deliberately not a supported operation.
      // Only sent when the selector was actually shown, so an org-scope user's
      // create keeps the server's 'organization' default.
      const payload = modalMode === 'edit'
        ? base
        : {
            ...base,
            provider: values.provider,
            ...(showOwnerScope && values.ownerScope ? { ownerScope: values.ownerScope } : {}),
            // Only meaningful on the org-owned branch. A partner with 2+ orgs
            // MUST send it or the API 400s; org-scope callers omit it and the
            // server derives the org from their token.
            ...(showOwnerScope && values.ownerScope === 'organization' && values.orgId
              ? { orgId: values.orgId }
              : {})
          };

      const save = runAction({
        request: () => fetchWithAuth(url, { method, body: JSON.stringify(payload) }),
        errorFallback: t('longTail.psa.PsaConnectionsPage.errors.saveConnection'),
        successMessage: modalMode === 'edit'
          ? t('longTail.psa.PsaConnectionsPage.success.updated', { name: values.name })
          : t('longTail.psa.PsaConnectionsPage.success.created', { name: values.name })
      });
      const editedId = modalMode === 'edit' ? selectedConnection?.id : undefined;
      if (editedId) savesRef.current.set(editedId, save.catch(() => undefined));
      try {
        await save;
      } finally {
        if (editedId) savesRef.current.delete(editedId);
      }

      await fetchConnections({ quiet: true });
      setRevision(n => n + 1);
      if (seq === openSeq.current) handleCloseModal();
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return;
      if (!(err instanceof ActionError)) {
        showToast({ type: 'error', message: t('longTail.psa.PsaConnectionsPage.errors.saveConnection') });
      }
    } finally {
      if (seq === openSeq.current) setSubmitting(false);
    }
  };

  const handleConfirmDelete = async () => {
    if (!selectedConnection) return;

    const seq = openSeq.current;
    setSubmitting(true);
    try {
      await runAction({
        request: () => fetchWithAuth(`/psa/connections/${selectedConnection.id}`, {
          method: 'DELETE'
        }),
        errorFallback: t('longTail.psa.PsaConnectionsPage.errors.deleteConnection'),
        successMessage: t('longTail.psa.PsaConnectionsPage.success.deleted', { name: selectedConnection.name })
      });

      // The question and the row go at once; the list is read behind them.
      if (seq === openSeq.current) handleCloseModal();
      setConnections(shown => shown.filter(connection => connection.id !== selectedConnection.id));
      setConnectionTotal(total => (total === undefined ? total : Math.max(0, total - 1)));
      setRevision(n => n + 1);
      void fetchConnections({ quiet: true });
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return;
      if (!(err instanceof ActionError)) {
        showToast({ type: 'error', message: t('longTail.psa.PsaConnectionsPage.errors.deleteConnection') });
      }
    } finally {
      if (seq === openSeq.current) setSubmitting(false);
    }
  };

  const asksDelete = modalMode === 'delete' && selectedConnection !== null;
  const notePressed = useDialogReturnFocus(asksDelete, asksDelete);

  if (loading) {
    return (
      <div className="flex items-center justify-center py-12">
        <div className="text-center">
          <div className="h-8 w-8 animate-spin rounded-full border-4 border-primary border-t-transparent mx-auto" />
          <p className="mt-4 text-sm text-muted-foreground">{t('longTail.psa.PsaConnectionsPage.loading')}</p>
        </div>
      </div>
    );
  }

  if (denied) return <AccessDenied testId="psa-access-denied" />;

  if (error && connections.length === 0) {
    return (
      <div className="rounded-lg border border-destructive/40 bg-destructive/10 p-6 text-center">
        <p className="text-sm text-destructive">{error}</p>
        <button
          type="button"
          onClick={() => void fetchConnections()}
          className="mt-4 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90"
        >
          {t('longTail.psa.PsaConnectionsPage.actions.tryAgain')}
        </button>
      </div>
    );
  }

  const addConnectionButton = canManage ? (
    <button
      type="button"
      onClick={handleAdd}
      className="inline-flex h-10 items-center justify-center gap-2 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground transition hover:opacity-90"
    >
      <Plus className="h-4 w-4" />
      {t('longTail.psa.PsaConnectionsPage.actions.addConnection')}
    </button>
  ) : null;

  return (
    <div className="space-y-6" onClickCapture={notePressed}>
      {embedded ? (
        <IntegrationPanelHeader
          icon={<Plug className="h-4 w-4" />}
          title={t('longTail.psa.PsaConnectionsPage.title')}
          description={t('longTail.psa.PsaConnectionsPage.subtitle')}
          actions={addConnectionButton}
          headingTestId="psa-panel-heading"
        />
      ) : (
        <PageHeader
          title={t('longTail.psa.PsaConnectionsPage.title')}
          description={t('longTail.psa.PsaConnectionsPage.subtitle')}
          actions={addConnectionButton}
        />
      )}

      {error && (
        <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
          {error}
        </div>
      )}

      <PsaConnectionList
        connections={connections}
        total={connectionTotal}
        onEdit={canManage ? handleEdit : undefined}
        onToggleStatus={canManage ? handleToggleStatus : undefined}
        onDelete={canManage ? handleDelete : undefined}
        onImportCompanies={canImport ? handleImportCompanies : undefined}
        isLockedPartnerWide={isLockedPartnerWide}
      />

      <StateRegion label={t('longTail.psa.PsaConnectionsPage.modal.editTitle')}>
        {editLoadError && (
          <ErrorState
            title={t('longTail.psa.PsaConnectionsPage.errors.loadDetails', { name: editLoadError.connection.name })}
            message={editLoadError.message}
            onRetry={() => void handleEdit(editLoadError.connection)}
            testId="psa-edit-load-error"
          />
        )}
      </StateRegion>

      {isPartnerScope && connections
        .filter(createsAlertTickets)
        .map(c => (
          <PsaAlertTicketingCard key={`${c.id}:${revision}`} connectionId={c.id} connectionName={c.name} />
        ))}

      <PsaTicketList connections={connections} refresh={revision} />

      {(modalMode === 'add' || modalMode === 'edit') && (
        // PsaConnectionForm draws its own card, so the dialog panel stays
        // transparent rather than nesting a card in a card.
        <Dialog
          open
          onClose={handleCloseModal}
          title={modalMode === 'add' ? t('longTail.psa.PsaConnectionsPage.modal.addTitle') : t('longTail.psa.PsaConnectionsPage.modal.editTitle')}
          labelledBy={FORM_TITLE_ID}
          maxWidth="3xl"
          className="max-h-[90vh] overflow-y-auto !border-0 !bg-transparent !shadow-none"
        >
          <div className="mb-4">
            <h2 id={FORM_TITLE_ID} className="text-lg font-semibold">
              {modalMode === 'add' ? t('longTail.psa.PsaConnectionsPage.modal.addTitle') : t('longTail.psa.PsaConnectionsPage.modal.editTitle')}
            </h2>
            <p className="text-sm text-muted-foreground">
              {modalMode === 'add'
                ? t('longTail.psa.PsaConnectionsPage.modal.addDescription')
                : t('longTail.psa.PsaConnectionsPage.modal.editDescription')}
            </p>
          </div>
          <PsaConnectionForm
            key={selectedConnection?.id ?? 'new'}
            onSubmit={handleSubmit}
            onCancel={handleCloseModal}
            showOwnerScope={showOwnerScope}
            ownerOrgOptions={ownerOrgOptions}
            onTestConnection={modalMode === 'edit' ? handleTestConnection : undefined}
            defaultValues={
              selectedConnectionDetails
                ? {
                    name: selectedConnectionDetails.name,
                    provider: selectedConnectionDetails.provider,
                    baseUrl: selectedConnectionDetails.credentials?.baseUrl || '',
                    defaultQueue: selectedConnectionDetails.settings?.defaultQueue || '',
                    // Non-secret fields prefill from the server; secrets are
                    // never returned, so they stay empty and an untouched
                    // field is omitted from the PATCH (the form shows a
                    // "keep existing" placeholder instead).
                    username: selectedConnectionDetails.credentials?.username || '',
                    email: selectedConnectionDetails.credentials?.email || '',
                    clientId: selectedConnectionDetails.credentials?.clientId || '',
                    companyId: selectedConnectionDetails.credentials?.companyId || '',
                    publicKey: selectedConnectionDetails.credentials?.publicKey || '',
                    password: '',
                    apiToken: '',
                    clientSecret: '',
                    privateKey: '',
                    integrationCode: '',
                    secret: '',
                    apiKey: '',
                    personalAccessToken: ''
                  }
                : {
                    // Create defaults. ownerScope comes from the shared hook,
                    // not a literal, so this form follows the repo-wide rule.
                    ownerScope: defaultOwnerScope,
                    orgId: currentOrgId ?? ownerOrgOptions[0]?.id ?? ''
                  }
            }
            submitLabel={modalMode === 'add' ? t('longTail.psa.PsaConnectionsPage.actions.createConnection') : t('longTail.psa.PsaConnectionsPage.actions.saveChanges')}
            loading={submitting}
            testingConnection={testingConnection}
            testResult={testResult && <ConnectionTestResult result={testResult} />}
            isEditing={modalMode === 'edit'}
            credentialFields={selectedConnectionDetails?.credentialFields}
          />
        </Dialog>
      )}

      {modalMode === 'import' && selectedConnection && (
        // A company import creates organizations, not connections — nothing on
        // this page changes, so there is no `onImported` refetch to do here.
        <PsaCompanyImport connection={selectedConnection} onClose={handleCloseModal} />
      )}

      {modalMode === 'delete' && selectedConnection && (
        <ConfirmDialog
          open
          onClose={handleCloseModal}
          onConfirm={() => void handleConfirmDelete()}
          title={t('longTail.psa.PsaConnectionsPage.delete.title')}
          message={t('longTail.psa.PsaConnectionsPage.delete.confirm', { name: selectedConnection.name })}
          confirmLabel={t('longTail.psa.PsaConnectionsPage.actions.deleteConnection')}
          isLoading={submitting}
        >
          {selectedConnection.status === 'active' && (
            <div className="mb-4 rounded-md border border-amber-200 bg-amber-50 p-3 dark:border-amber-800 dark:bg-amber-950">
              <p className="text-sm text-amber-700 dark:text-amber-300">
                <strong>{t('longTail.psa.PsaConnectionsPage.delete.warningLabel')}</strong> {t('longTail.psa.PsaConnectionsPage.delete.activeWarning')}
              </p>
            </div>
          )}
          <p className="text-sm text-muted-foreground">
            {t('longTail.psa.PsaConnectionsPage.delete.irreversible')}
          </p>
        </ConfirmDialog>
      )}
    </div>
  );
}
