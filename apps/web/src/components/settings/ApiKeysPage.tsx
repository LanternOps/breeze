import '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { useState, useEffect, useCallback, useRef } from 'react';
import ApiKeyList, { ApiKeyOrganization, apiKeyStatusLabelKeys, type ApiKey, type ApiKeySort, type ApiKeyStatusFilter } from './ApiKeyList';
import ApiKeyForm, { CreatedKeyModal, type ApiKeyFormValues } from './ApiKeyForm';
import { fetchWithAuth, handleSessionExpired } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { navigateTo } from '@/lib/navigation';
import { addSortParams } from '@/lib/tableSort';
import { usePermissions } from '@/lib/permissions';
import { ActionError, runAction, handleActionError } from '@/lib/runAction';
import { formatDate } from '@/lib/dateTimeFormat';
import { PageHeader } from '../shared/PageHeader';
import { showToast } from '../shared/Toast';
import { Dialog } from '../shared/Dialog';
import { useRequesterName } from '../auditBaselines/applyRequestParties';
import { useDiscardGuard } from './useDiscardGuard';
import McpToolListModeField from '../shared/McpToolListModeField';
import type { McpToolListMode } from '@breeze/shared';
import { UserLink } from '../remote/UserLink';

type ModalMode = 'closed' | 'create' | 'view' | 'rotate' | 'revoke';

export default function ApiKeysPage() {
  const { t } = useTranslation('settings');
  const { t: tc } = useTranslation('common');
  const [apiKeys, setApiKeys] = useState<ApiKey[]>([]);
  const [loading, setLoading] = useState(true);
  // Background refetches (after create/rotate/revoke/page change) keep the rows
  // and open modals on screen; only the first load replaces the page (#9656).
  const [refreshing, setRefreshing] = useState(false);
  const hasLoadedRef = useRef(false);
  const [error, setError] = useState<string>();
  const { can } = usePermissions();
  const canManage = can('organizations', 'write');
  const [modalMode, setModalMode] = useState<ModalMode>('closed');
  const [selectedKey, setSelectedKey] = useState<ApiKey | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [createdKey, setCreatedKey] = useState<{ key: string; rotatedName?: string } | null>(null);
  const [currentPage, setCurrentPage] = useState(1);
  const [totalPages, setTotalPages] = useState(1);
  const [total, setTotal] = useState<number>();
  const [query, setQuery] = useState('');
  const [status, setStatus] = useState<ApiKeyStatusFilter>('all');
  const [sort, setSort] = useState<ApiKeySort | null>(null);
  // What the rows on screen were asked for. A refetch after a change keeps it,
  // and an answer to an older question is dropped.
  const filterRef = useRef<{ query: string; status: ApiKeyStatusFilter; sort: ApiKeySort | null }>({ query: '', status: 'all', sort: null });
  const requestRef = useRef(0);
  const requestedPageRef = useRef(1);
  // Whether the rows on screen are the answer to a search or a status.
  const [rowsFiltered, setRowsFiltered] = useState(false);
  const [isAdmin, setIsAdmin] = useState(false);
  // #12429: what a key with no mode of its own is shown; an API that does not
  // say is an older one, whose only behaviour is `full`.
  const [mcpToolListDefault, setMcpToolListDefault] = useState<McpToolListMode>('full');
  // The view modal's unsaved choice, with the key it belongs to: a save that
  // answers after another key was opened must not touch that one's draft.
  const [toolListDraft, setToolListDraft] = useState<{ keyId: string; mode: McpToolListMode | null } | null>(null);
  // API keys are org-scoped objects. With an org context the key inherits it;
  // in fleet view (no org selected) the create form asks for the target org
  // up front instead of erroring after submit.
  const currentOrgId = useOrgStore((s) => s.currentOrgId);
  const organizations = useOrgStore((s) => s.organizations);

  const fetchApiKeys = useCallback(async (page = 1) => {
    const request = ++requestRef.current;
    requestedPageRef.current = page;
    const params = new URLSearchParams({ page: String(page) });
    const { query: search, status: onlyStatus, sort: order } = filterRef.current;
    if (search) params.set('search', search);
    if (onlyStatus !== 'all') params.set('status', onlyStatus);
    addSortParams(params, order);
    try {
      if (hasLoadedRef.current) setRefreshing(true);
      else setLoading(true);
      setError(undefined);
      const response = await fetchWithAuth(`/api-keys?${params.toString()}`);
      if (request !== requestRef.current) return;
      if (!response.ok) {
        if (response.status === 401) {
          void navigateTo('/login', { replace: true });
          return;
        }
        throw new Error(t('apiKeysPage.failedToFetchAPIKeys'));
      }
      const data = await response.json();
      if (request !== requestRef.current) return;
      const rows = data.data ?? data.apiKeys ?? [];
      const pagination = data.pagination;
      // The page asked for is gone (its last key was revoked): show the last one there is.
      if (rows.length === 0 && page > 1 && pagination?.total > 0) {
        const lastPage = Math.ceil(pagination.total / pagination.limit);
        if (lastPage < page) {
          await fetchApiKeys(lastPage);
          return;
        }
      }
      setApiKeys(rows);
      setRowsFiltered(search !== '' || onlyStatus !== 'all');
      if (pagination) {
        setTotalPages(Math.ceil(pagination.total / pagination.limit) || 1);
        setCurrentPage(pagination.page ?? page);
        setTotal(pagination.total);
      }
      setIsAdmin(data.isAdmin ?? false);
      setMcpToolListDefault(data.mcpToolListDefault ?? 'full');
      hasLoadedRef.current = true;
    } catch (err) {
      if (request !== requestRef.current) return;
      setError(err instanceof Error ? err.message : t('apiKeysPage.anErrorOccurred'));
    } finally {
      if (request === requestRef.current) {
        setLoading(false);
        setRefreshing(false);
      }
    }
  }, []);

  // The search runs on the server, over every page, once typing pauses.
  useEffect(() => {
    const next = { query: query.trim(), status, sort };
    const held = filterRef.current;
    if (next.query === held.query && next.status === held.status && next.sort === held.sort) return;
    const run = () => {
      filterRef.current = next;
      void fetchApiKeys(1);
    };
    if (next.query === filterRef.current.query) {
      run();
      return;
    }
    const timer = window.setTimeout(run, 300);
    return () => window.clearTimeout(timer);
  }, [query, status, sort, fetchApiKeys]);

  useEffect(() => {
    fetchApiKeys();
  }, [fetchApiKeys]);

  const handleCreate = () => {
    setSelectedKey(null);
    setModalMode('create');
  };

  const handleView = (apiKey: ApiKey) => {
    setSelectedKey(apiKey);
    setToolListDraft({ keyId: apiKey.id, mode: apiKey.mcpToolListMode ?? null });
    setModalMode('view');
  };

  const handleRotate = (apiKey: ApiKey) => {
    setSelectedKey(apiKey);
    setModalMode('rotate');
  };

  const handleRevoke = (apiKey: ApiKey) => {
    setSelectedKey(apiKey);
    setModalMode('revoke');
  };

  const handleCloseModal = () => {
    setModalMode('closed');
    setSelectedKey(null);
  };

  const creatorId = modalMode === 'view' ? selectedKey?.createdBy : undefined;
  const userName = useRequesterName(creatorId ? [creatorId] : []);
  // Without a name there is nothing to say where a link would lead.
  const unnamedUser = t('security:auditBaselinesBaselineApplyTab.parties.requesterUnnamed');

  const toolListDirty =
    modalMode === 'view' &&
    selectedKey !== null &&
    toolListDraft?.keyId === selectedKey.id &&
    toolListDraft.mode !== (selectedKey.mcpToolListMode ?? null);
  const { requestClose, discardDialog } = useDiscardGuard({
    dirty: toolListDirty,
    busy: submitting,
    onClose: handleCloseModal,
  });

  const handleCloseCreatedKeyModal = () => {
    setCreatedKey(null);
  };

  const handlePageChange = (page: number) => {
    fetchApiKeys(page);
  };

  // Create / rotate / revoke all run inside a fixed z-50 modal, so the page's
  // `error` banner renders behind the scrim and a failure there is invisible
  // (#3531). Each mutation goes through runAction, which toasts the failure;
  // the modal stays open so the operator can retry or cancel, and the list is
  // only refetched after a confirmed success.
  const handleCreateSubmit = async (values: ApiKeyFormValues) => {
    const targetOrgId = values.orgId ?? currentOrgId;
    if (!targetOrgId) {
      showToast({ type: 'error', message: t('apiKeysPage.noOrganizationSelected') });
      return;
    }
    setSubmitting(true);
    try {
      const data = await runAction<{ key?: string }>({
        request: () =>
          fetchWithAuth('/api-keys', {
            method: 'POST',
            body: JSON.stringify({ ...values, orgId: targetOrgId })
          }),
        errorFallback: t('apiKeysPage.failedToCreateAPIKey'),
        onUnauthorized: handleSessionExpired,
      });
      // The windows change over before the list is read again: closing the first
      // one later would take the focus out of the window with the new key.
      setCreatedKey(data?.key ? { key: data.key } : null);
      handleCloseModal();
      await fetchApiKeys(currentPage);
    } catch (err) {
      handleActionError(err, t('apiKeysPage.failedToCreateAPIKey'));
    } finally {
      setSubmitting(false);
    }
  };

  // The view modal's one editable field (#12429). The modal shows a snapshot of
  // the row, so a save updates both from the response instead of refetching.
  const handleSaveToolListMode = async () => {
    if (!selectedKey || toolListDraft?.keyId !== selectedKey.id) return;
    const { id } = selectedKey;
    setSubmitting(true);
    try {
      const saved = await runAction<Pick<ApiKey, 'mcpToolListMode' | 'mcpToolListModeEffective'>>({
        request: () =>
          fetchWithAuth(`/api-keys/${id}`, {
            method: 'PATCH',
            body: JSON.stringify({ mcpToolListMode: toolListDraft.mode })
          }),
        successMessage: tc('longTail.mcpToolListMode.saved'),
        errorFallback: tc('longTail.mcpToolListMode.saveFailed'),
        onUnauthorized: handleSessionExpired,
      });
      const patch = {
        mcpToolListMode: saved.mcpToolListMode ?? null,
        mcpToolListModeEffective: saved.mcpToolListModeEffective,
      };
      setApiKeys(keys => keys.map(k => (k.id === id ? { ...k, ...patch } : k)));
      setSelectedKey(key => (key?.id === id ? { ...key, ...patch } : key));
      setToolListDraft(draft => (draft?.keyId === id ? { keyId: id, mode: patch.mcpToolListMode } : draft));
    } catch (err) {
      handleActionError(err, tc('longTail.mcpToolListMode.saveFailed'));
    } finally {
      setSubmitting(false);
    }
  };

  const handleConfirmRotate = async () => {
    if (!selectedKey) return;

    setSubmitting(true);
    try {
      const data = await runAction<{ key?: string }>({
        request: () =>
          fetchWithAuth(`/api-keys/${selectedKey.id}/rotate`, {
            method: 'POST'
          }),
        errorFallback: t('apiKeysPage.failedToRotateAPIKey'),
        onUnauthorized: handleSessionExpired,
      });
      // The windows change over before the list is read again: closing the first
      // one later would take the focus out of the window with the new key.
      setCreatedKey(data?.key ? { key: data.key, rotatedName: selectedKey.name } : null);
      handleCloseModal();
      await fetchApiKeys(currentPage);
    } catch (err) {
      handleActionError(err, t('apiKeysPage.failedToRotateAPIKey'));
    } finally {
      setSubmitting(false);
    }
  };

  const handleConfirmRevoke = async () => {
    if (!selectedKey) return;

    setSubmitting(true);
    try {
      await runAction({
        request: () =>
          fetchWithAuth(`/api-keys/${selectedKey.id}`, {
            method: 'DELETE'
          }),
        successMessage: t('apiKeysPage.revokedToast', { name: selectedKey.name }),
        errorFallback: t('apiKeysPage.failedToRevokeAPIKey'),
        onUnauthorized: handleSessionExpired,
      });
      await fetchApiKeys(currentPage);
      handleCloseModal();
    } catch (err) {
      // A 404 means the key is already gone (revoked/deleted elsewhere) —
      // retrying can't help, so close the modal and refetch instead of
      // leaving a stale row and an open confirm on screen (sweep A2).
      if (err instanceof ActionError && err.status === 404) {
        await fetchApiKeys(currentPage);
        handleCloseModal();
        return;
      }
      handleActionError(err, t('apiKeysPage.failedToRevokeAPIKey'));
    } finally {
      setSubmitting(false);
    }
  };

  if (loading) {
    return (
      <div className="flex items-center justify-center py-12">
        <div className="text-center">
          <div className="h-8 w-8 animate-spin rounded-full border-4 border-primary border-t-transparent mx-auto" />
          <p className="mt-4 text-sm text-muted-foreground">{t('apiKeysPage.loadingAPIKeys')}</p>
        </div>
      </div>
    );
  }

  if (error && !hasLoadedRef.current) {
    return (
      <div className="rounded-lg border border-destructive/40 bg-destructive/10 p-6 text-center">
        <p className="text-sm text-destructive">{error}</p>
        <button
          type="button"
          onClick={() => fetchApiKeys()}
          className="mt-4 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90"
        >
          {t('apiKeysPage.tryAgain')}</button>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <PageHeader
        title={t('apiKeysPage.aPIKeys')}
        description={t('apiKeysPage.manageAPIKeysForProgrammaticAccessToYourAccount')}
        actions={canManage && <button
          type="button"
          onClick={handleCreate}
          className="inline-flex h-10 items-center justify-center gap-2 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground transition hover:opacity-90"
        >
          <svg className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 4v16m8-8H4" />
          </svg>
          {t('apiKeysPage.createKey')}</button>}
      />

      {refreshing && (
        <div role="status" className="flex items-center gap-2 text-xs text-muted-foreground">
          <div className="h-3 w-3 animate-spin rounded-full border-2 border-primary border-t-transparent" />
          {t('apiKeysPage.loadingAPIKeys')}
        </div>
      )}

      {error && (
        <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
          {error}
          <button type="button" onClick={() => fetchApiKeys(requestedPageRef.current)} className="ml-2 font-medium underline" data-testid="api-keys-retry">
            {t('apiKeysPage.tryAgain')}</button>
        </div>
      )}

      <ApiKeyList
        apiKeys={apiKeys}
        total={total}
        rowsFiltered={rowsFiltered}
        unsettled={refreshing || !!error}
        query={query}
        onQueryChange={setQuery}
        status={status}
        onStatusChange={setStatus}
        onClearFilters={() => { setQuery(''); setStatus('all'); }}
        sort={sort}
        onSortChange={setSort}
        showOrganization={!currentOrgId}
        onView={handleView}
        canCreate={canManage}
        onRotate={canManage ? handleRotate : undefined}
        onRevoke={canManage ? handleRevoke : undefined}
        currentPage={currentPage}
        totalPages={totalPages}
        onPageChange={handlePageChange}
      />

      {/* Create Modal */}
      {modalMode === 'create' && (
        <ApiKeyForm
          isOpen
          onSubmit={handleCreateSubmit}
          onCancel={handleCloseModal}
          loading={submitting}
          title={t('apiKeysPage.createAPIKey')}
          description={t('apiKeysPage.createANewAPIKeyWithSpecificPermissions')}
          isAdmin={isAdmin}
          mcpToolListDefault={mcpToolListDefault}
          organizations={!currentOrgId ? organizations : undefined}
        />
      )}

      {/* View Modal */}
      {modalMode === 'view' && selectedKey && (
        <Dialog
          open
          onClose={requestClose}
          title={t('apiKeysPage.aPIKeyDetails')}
          labelledBy="api-key-view-title"
          dismissOnBackdrop={!toolListDirty}
          className="max-h-[90vh] overflow-y-auto p-6"
        >
            <h2 id="api-key-view-title" className="text-lg font-semibold">{t('apiKeysPage.aPIKeyDetails')}</h2>
            <div className="mt-4 space-y-4">
              <div>
                <label className="text-xs font-medium uppercase text-muted-foreground">{t('apiKeysPage.name')}</label>
                <p className="mt-1 text-sm font-medium">{selectedKey.name}</p>
              </div>
              <div>
                <label className="text-xs font-medium uppercase text-muted-foreground">{t('common:labels.organization')}</label>
                <p className="mt-1 text-sm"><ApiKeyOrganization apiKey={selectedKey} /></p>
              </div>
              <div>
                <label className="text-xs font-medium uppercase text-muted-foreground">{t('apiKeysPage.keyPrefix')}</label>
                <p className="mt-1 font-mono text-sm">{selectedKey.keyPrefix}...</p>
              </div>
              <div>
                <label className="text-xs font-medium uppercase text-muted-foreground">{t('apiKeysPage.status')}</label>
                <p className="mt-1 text-sm">{t(/* i18n-dynamic */ apiKeyStatusLabelKeys[selectedKey.status])}</p>
              </div>
              <div>
                <label className="text-xs font-medium uppercase text-muted-foreground">{t('apiKeysPage.scopes')}</label>
                <div className="mt-1 flex flex-wrap gap-1">
                  {selectedKey.scopes.map(scope => (
                    <span
                      key={scope}
                      className="inline-flex items-center rounded-full bg-muted px-2 py-0.5 text-xs font-medium"
                    >
                      {scope}
                    </span>
                  ))}
                </div>
              </div>
              {creatorId && (
                <div>
                  <p className="text-xs font-medium uppercase text-muted-foreground">{t('apiKeysPage.createdBy')}</p>
                  <p className="mt-1 text-sm" data-testid="api-key-creator"><UserLink id={userName(creatorId) === unnamedUser ? null : creatorId} name={userName(creatorId)} /></p>
                </div>
              )}
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="text-xs font-medium uppercase text-muted-foreground">{t('apiKeysPage.created')}</label>
                  <p className="mt-1 text-sm">
                    {formatDate(selectedKey.createdAt)}
                  </p>
                </div>
                <div>
                  <label className="text-xs font-medium uppercase text-muted-foreground">{t('apiKeysPage.lastUsed')}</label>
                  <p className="mt-1 text-sm">
                    {selectedKey.lastUsedAt
                      ? formatDate(selectedKey.lastUsedAt)
                      : t('apiKeysPage.never')}
                  </p>
                </div>
              </div>
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="text-xs font-medium uppercase text-muted-foreground">{t('apiKeysPage.expires')}</label>
                  <p className="mt-1 text-sm">
                    {selectedKey.expiresAt
                      ? formatDate(selectedKey.expiresAt)
                      : t('apiKeysPage.never')}
                  </p>
                </div>
                <div>
                  <label className="text-xs font-medium uppercase text-muted-foreground">{t('apiKeysPage.rateLimit')}</label>
                  <p className="mt-1 text-sm">
                    {selectedKey.rateLimit
                      ? t('apiKeysPage.requestsPerHour', { count: selectedKey.rateLimit })
                      : t('apiKeysPage.default')}
                  </p>
                </div>
              </div>
              {toolListDraft && selectedKey.scopes.some(s => s.startsWith('ai:')) && (
                <div className="space-y-2">
                  <McpToolListModeField
                    idPrefix="api-key-view"
                    variant="key"
                    value={toolListDraft.mode}
                    effective={
                      toolListDraft.mode === (selectedKey.mcpToolListMode ?? null)
                        ? selectedKey.mcpToolListModeEffective ?? null
                        : null
                    }
                    deploymentDefault={mcpToolListDefault}
                    onChange={mode => setToolListDraft({ keyId: selectedKey.id, mode })}
                    disabled={submitting || !canManage || selectedKey.status !== 'active'}
                  />
                  {canManage && selectedKey.status === 'active' && (
                    <div className="flex justify-end">
                      <button
                        type="button"
                        data-testid="api-key-tool-list-save"
                        onClick={handleSaveToolListMode}
                        disabled={submitting || toolListDraft.mode === (selectedKey.mcpToolListMode ?? null)}
                        className="inline-flex h-9 items-center justify-center rounded-md bg-primary px-3 text-sm font-medium text-primary-foreground transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-60"
                      >
                        {submitting ? tc('longTail.mcpToolListMode.saving') : tc('longTail.mcpToolListMode.save')}
                      </button>
                    </div>
                  )}
                </div>
              )}
            </div>
            <div className="mt-6 flex justify-end">
              <button
                type="button"
                onClick={handleCloseModal}
                className="h-10 rounded-md border px-4 text-sm font-medium text-muted-foreground transition hover:text-foreground"
              >
                {t('apiKeysPage.close')}</button>
            </div>
        </Dialog>
      )}

      {/* Rotate Confirmation Modal */}
      {modalMode === 'rotate' && selectedKey && (
        <Dialog
          open
          onClose={requestClose}
          title={t('apiKeysPage.rotateAPIKey')}
          labelledBy="api-key-rotate-title"
          maxWidth="md"
          className="p-6"
        >
            <h2 id="api-key-rotate-title" className="text-lg font-semibold">{t('apiKeysPage.rotateAPIKey')}</h2>
            <p className="mt-2 text-sm text-muted-foreground">
              {t('apiKeysPage.areYouSureYouWantToRotate')}{' '}
              <span className="font-medium">{selectedKey.name}</span>{t('apiKeysPage.thisWillGenerateANewKeyAndInvalidateTheCurrentOneImmedia')}</p>
            <p className="mt-2 text-sm" data-testid="api-key-rotate-org">
              {t('common:labels.organization')}: <ApiKeyOrganization apiKey={selectedKey} />
            </p>
            <div className="mt-4 rounded-md border border-warning/40 bg-warning/10 p-3">
              <p className="text-xs text-warning-ink">
                {t('apiKeysPage.anyApplicationsUsingThisKeyWillNeedToBeUpdatedWithTheNew')}</p>
            </div>
            <div className="mt-6 flex justify-end gap-3">
              <button
                type="button"
                onClick={handleCloseModal}
                className="h-10 rounded-md border px-4 text-sm font-medium text-muted-foreground transition hover:text-foreground"
              >
                {t('apiKeysPage.cancel')}</button>
              <button
                type="button"
                onClick={handleConfirmRotate}
                disabled={submitting}
                className="inline-flex h-10 items-center justify-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-60"
              >
                {submitting ? t('apiKeysPage.rotating') : t('apiKeysPage.rotateKey')}
              </button>
            </div>
        </Dialog>
      )}

      {/* Revoke Confirmation Modal */}
      {modalMode === 'revoke' && selectedKey && (
        <Dialog
          open
          onClose={requestClose}
          title={t('apiKeysPage.revokeAPIKey')}
          labelledBy="api-key-revoke-title"
          maxWidth="md"
          className="p-6"
        >
            <h2 id="api-key-revoke-title" className="text-lg font-semibold">{t('apiKeysPage.revokeAPIKey')}</h2>
            <p className="mt-2 text-sm text-muted-foreground">
              {t('apiKeysPage.areYouSureYouWantToRevoke')}{' '}
              <span className="font-medium">{selectedKey.name}</span>{t('apiKeysPage.thisActionCannotBeUndone')}</p>
            <p className="mt-2 text-sm" data-testid="api-key-revoke-org">
              {t('common:labels.organization')}: <ApiKeyOrganization apiKey={selectedKey} />
            </p>
            <div className="mt-4 rounded-md border border-destructive/40 bg-destructive/10 p-3">
              <p className="text-xs text-destructive-ink">
                {t('apiKeysPage.anyApplicationsUsingThisKeyWillImmediatelyLoseAccess')}</p>
            </div>
            <div className="mt-6 flex justify-end gap-3">
              <button
                type="button"
                onClick={handleCloseModal}
                className="h-10 rounded-md border px-4 text-sm font-medium text-muted-foreground transition hover:text-foreground"
              >
                {t('apiKeysPage.cancel')}</button>
              <button
                type="button"
                onClick={handleConfirmRevoke}
                disabled={submitting}
                className="inline-flex h-10 items-center justify-center rounded-md bg-destructive px-4 text-sm font-medium text-destructive-foreground transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-60"
              >
                {submitting ? t('apiKeysPage.revoking') : t('apiKeysPage.revokeKey')}
              </button>
            </div>
        </Dialog>
      )}

      {discardDialog}

      {/* Created Key Modal */}
      <CreatedKeyModal
        isOpen={!!createdKey}
        apiKey={createdKey?.key ?? ''}
        rotatedName={createdKey?.rotatedName}
        onClose={handleCloseCreatedKeyModal}
      />
    </div>
  );
}
