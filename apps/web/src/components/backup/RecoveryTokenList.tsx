import { useMemo, useState } from 'react';
import { ClipboardCopy, Filter, Loader2, RefreshCw, Search, Server, Trash2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { cn } from '@/lib/utils';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { DeviceCell } from '../shared/list';
import { ErrorState } from '../shared/states/ErrorState';
import { formatTime } from './backupDashboardHelpers';
import {
  formatStatusLabel, previewBlockReason, restoreTypeLabel, statusClassName, targetText,
  type PreviewBlockReason, type RecoveryTokenRecord, type RecoveryTokenRestoreType, type RecoveryTokenStatus,
} from './recoveryTokens';
import type { TokenRequests } from './useTokenRequests';

type TokenStatusFilter = RecoveryTokenStatus | 'all';
type RestoreTypeFilter = RecoveryTokenRestoreType | 'all';

interface RecoveryTokenListProps {
  /** The tokens that are loaded. */
  tokens: RecoveryTokenRecord[];
  /** How many the server has; null when it does not say. */
  total: number | null;
  /** The server has tokens that are not loaded. */
  missing: boolean;
  loading: boolean;
  failed: 'first' | 'more' | null;
  onLoadMore: () => void;
  selectedId: string;
  onSelect: (id: string) => void;
  snapshotLabelFor: (snapshotId?: string | null) => string | null;
  requests: TokenRequests;
  mayWrite: boolean;
  onRefresh: (id: string) => Promise<void>;
  onPreview: (id: string) => Promise<void>;
  previewBlockMessage: (reason: PreviewBlockReason) => string;
  /** Resolves to whether the token was revoked: only then does the question close. */
  onRevoke: (id: string) => Promise<boolean>;
}

/** The recovery tokens of the organization with their filters and actions. The one-time secret is never in it. */
export function RecoveryTokenList({
  tokens, total, missing, loading, failed, onLoadMore, selectedId, onSelect, snapshotLabelFor,
  requests, mayWrite, onRefresh, onPreview, previewBlockMessage, onRevoke,
}: RecoveryTokenListProps) {
  const { t } = useTranslation('backup');
  const [query, setQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<TokenStatusFilter>('all');
  const [restoreTypeFilter, setRestoreTypeFilter] = useState<RestoreTypeFilter>('all');
  // The token the question is about, as it was when asked.
  const [revoking, setRevoking] = useState<RecoveryTokenRecord | null>(null);
  const [revokeBusy, setRevokeBusy] = useState(false);
  const handleRevoke = async (tokenId: string) => {
    setRevokeBusy(true);
    try {
      if (await onRevoke(tokenId)) setRevoking(null);
    } finally {
      setRevokeBusy(false);
    }
  };

  const filteredTokens = useMemo(() => {
    const normalizedQuery = query.trim().toLowerCase();

    return [...tokens]
      .filter((token) => {
        const haystack = [
          token.id,
          token.deviceId,
          token.deviceName,
          token.deviceHostname,
          token.snapshotId,
          snapshotLabelFor(token.snapshotId),
          restoreTypeLabel(token.restoreType),
          formatStatusLabel(token.status),
          targetText(token.targetConfig),
        ]
          .filter(Boolean)
          .join('\n')
          .toLowerCase();

        const matchesQuery = normalizedQuery ? haystack.includes(normalizedQuery) : true;
        const matchesStatus = statusFilter === 'all' ? true : token.status === statusFilter;
        const matchesRestoreType =
          restoreTypeFilter === 'all' ? true : token.restoreType === restoreTypeFilter;

        return matchesQuery && matchesStatus && matchesRestoreType;
      })
      .sort((a, b) => {
        const aTime = new Date(a.createdAt ?? 0).getTime();
        const bTime = new Date(b.createdAt ?? 0).getTime();
        return bTime - aTime;
      });
  }, [tokens, query, restoreTypeFilter, snapshotLabelFor, statusFilter]);

  const tokenCount = tokens.length === 0
    ? t('recoveryBootstrapTab.noRecoveryTokensFound')
    : missing && total !== null
      ? t('recoveryBootstrapTab.tokensShownOfTotal', { shown: tokens.length, total: total })
      : t('recoveryBootstrapTab.tokensLoadedCount', { count: tokens.length });

  return (
    <>
      <div className="rounded-lg border bg-card p-5 shadow-xs">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 className="text-base font-semibold text-foreground">{t('recoveryBootstrapTab.filterCatalog')}</h3>
            <p className="text-sm text-muted-foreground">
              {t('recoveryBootstrapTab.filterTheRecoveryTokenCatalogByStatusRestore')} </p>
          </div>
          <div data-testid="recovery-filter-count" className="text-sm text-muted-foreground">
            {filteredTokens.length} {t('recoveryBootstrapTab.of')} {missing ? total ?? tokens.length : tokens.length}
          </div>
        </div>

        <div className="mt-4 grid gap-3">
          <div className="flex items-center gap-2 rounded-md border bg-background px-3 py-2 text-sm">
            <Search className="h-4 w-4 text-muted-foreground" />
            <label htmlFor="recovery-bootstrap-search" className="sr-only">
              {t('recoveryBootstrapTab.searchTokens')} </label>
            <input
              id="recovery-bootstrap-search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t('recoveryBootstrapTab.searchTokenSnapshotDevice')}
              aria-describedby={missing ? 'recovery-search-cut' : undefined}
              className="w-full bg-transparent outline-hidden"
            />
          </div>
          {missing && (
            <p id="recovery-search-cut" data-testid="recovery-search-cut" className="text-xs text-muted-foreground">
              {t('recoveryBootstrapTab.listIsCut')}
            </p>
          )}

          <div className="grid gap-3 md:grid-cols-2">
            <div className="flex items-center gap-2 rounded-md border bg-background px-3 py-2 text-sm">
              <Filter className="h-4 w-4 text-muted-foreground" />
              <label htmlFor="recovery-bootstrap-status" className="sr-only">
                {t('recoveryBootstrapTab.filterByStatus')} </label>
              <select
                id="recovery-bootstrap-status"
                value={statusFilter}
                onChange={(e) => setStatusFilter(e.target.value as TokenStatusFilter)}
                className="w-full bg-transparent outline-hidden"
              >
                <option value="all">{t('recoveryBootstrapTab.allStatuses')}</option>
                <option value="active">{t('recoveryBootstrapTab.active')}</option>
                <option value="revoked">{t('recoveryBootstrapTab.revoked')}</option>
                <option value="expired">{t('recoveryBootstrapTab.expired')}</option>
                <option value="used">{t('recoveryBootstrapTab.used')}</option>
                <option value="completed">{t('recoveryBootstrapTab.completed')}</option>
              </select>
            </div>

            <div className="flex items-center gap-2 rounded-md border bg-background px-3 py-2 text-sm">
              <Filter className="h-4 w-4 text-muted-foreground" />
              <label htmlFor="recovery-bootstrap-type" className="sr-only">
                {t('recoveryBootstrapTab.filterByRestoreType')} </label>
              <select
                id="recovery-bootstrap-type"
                value={restoreTypeFilter}
                onChange={(e) => setRestoreTypeFilter(e.target.value as RestoreTypeFilter)}
                className="w-full bg-transparent outline-hidden"
              >
                <option value="all">{t('recoveryBootstrapTab.allRestoreTypes')}</option>
                <option value="bare_metal">{t('recoveryBootstrapTab.bareMetal')}</option>
                <option value="full">{t('recoveryBootstrapTab.full')}</option>
                <option value="selective">{t('recoveryBootstrapTab.selective')}</option>
              </select>
            </div>
          </div>
        </div>
      </div>

      <div className="rounded-lg border bg-card p-5 shadow-xs">
        <div className="flex items-center justify-between gap-3">
          <h3 className="text-base font-semibold text-foreground">{t('recoveryBootstrapTab.tokenCatalog')}</h3>
          <div data-testid="recovery-tokens-count" className="text-xs text-muted-foreground">
            {failed === 'first' && tokens.length === 0 ? null : tokenCount}
          </div>
        </div>

        {filteredTokens.length === 0 ? (failed === 'first' && tokens.length === 0 ? null : (
          <div className="mt-4 rounded-md border border-dashed bg-muted/20 p-4 text-sm text-muted-foreground">
            {t('recoveryBootstrapTab.noRecoveryTokensMatchTheCurrentFilters')} </div>
        )) : (
          <div className="mt-4 overflow-x-auto">
            {!mayWrite && (
              <p id="recovery-revoke-blocked" className="mb-3 text-xs text-muted-foreground">{t('recoveryBootstrapTab.blocked.revokeRole')}</p>
            )}
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b text-left text-xs text-muted-foreground">
                  <th className="pb-2 pr-4 font-medium">{t('recoveryBootstrapTab.token')}</th>
                  <th className="pb-2 pr-4 font-medium">{t('recoveryBootstrapTab.status')}</th>
                  <th className="pb-2 pr-4 font-medium">{t('recoveryBootstrapTab.type')}</th>
                  <th className="pb-2 pr-4 font-medium">{t('recoveryBootstrapTab.snapshot')}</th>
                  <th className="pb-2 pr-4 font-medium">{t('recoveryBootstrapTab.expires')}</th>
                  <th className="pb-2 font-medium">{t('recoveryBootstrapTab.actions')}</th>
                </tr>
              </thead>
              <tbody>
                {filteredTokens.map((token) => {
                  const active = token.id === selectedId;
                  const target = targetText(token.targetConfig);
                  const previewBlock = previewBlockReason(token);
                  const canPreview = Boolean(token.token) && previewBlock === null;
                  return (
                    <tr
                      key={token.id}
                      className={cn('border-b last:border-0 transition-colors', active && 'bg-primary/5')}
                      onClick={() => onSelect(token.id)}
                    >
                      <td className="py-3 pr-4">
                        <div className="space-y-1">
                          <p className="font-mono text-xs text-foreground">{token.id}</p>
                          {token.deviceId ? (
                            // Sized and toned like the id line it sits in.
                            <DeviceCell
                              device={{ id: token.deviceId, name: token.deviceName ?? token.deviceId, hostname: token.deviceHostname }}
                              showOrg={false}
                              className="[&_.text-sm]:text-xs [&_.text-sm]:font-normal [&_a]:text-muted-foreground"
                            />
                          ) : (
                            <p className="text-xs text-muted-foreground">-</p>
                          )}
                          {target && (
                            <p className="line-clamp-3 max-w-64 wrap-anywhere text-xs text-muted-foreground" title={target} data-testid={`recovery-token-target-${token.id}`}>
                              {t('recoveryBootstrapTab.targetLine', { target })}
                            </p>
                          )}
                        </div>
                      </td>
                      <td className="py-3 pr-4">
                        <span className={cn('inline-flex rounded-full px-2 py-0.5 text-xs font-medium', statusClassName(token.status))}>
                          {formatStatusLabel(token.status)}
                        </span>
                      </td>
                      <td className="py-3 pr-4 text-muted-foreground">
                        {restoreTypeLabel(token.restoreType)}
                      </td>
                      <td className="py-3 pr-4 text-muted-foreground">
                        <div className="space-y-1">
                          {snapshotLabelFor(token.snapshotId) ? (
                            <p className="text-xs text-foreground">{snapshotLabelFor(token.snapshotId)}</p>
                          ) : (
                            <p className="font-mono text-xs text-foreground">{token.snapshotId ?? '-'}</p>
                          )}
                          <p className="chart-legend-xs">{token.createdAt ? formatTime(token.createdAt) : '-'}</p>
                        </div>
                      </td>
                      <td className="py-3 pr-4 text-muted-foreground">
                        {token.expiresAt ? formatTime(token.expiresAt) : '-'}
                      </td>
                      <td className="py-3">
                        <div className="flex flex-wrap items-center gap-2">
                          <button
                            type="button"
                            onClick={(event) => {
                              event.stopPropagation();
                              onSelect(token.id);
                            }}
                            className="inline-flex items-center gap-1 rounded-md border px-2 py-1 text-xs font-medium hover:bg-muted"
                          >
                            <Server className="h-3.5 w-3.5" />
                            {t('recoveryBootstrapTab.view')} </button>
                          <button
                            type="button"
                            onClick={(event) => {
                              event.stopPropagation();
                              void onRefresh(token.id);
                            }}
                            disabled={requests.isRunning('read', token.id) || requests.isRunning('preview', token.id)}
                            className="inline-flex items-center gap-1 rounded-md border px-2 py-1 text-xs font-medium hover:bg-muted disabled:opacity-60"
                          >
                            {requests.isRunning('read', token.id) ? (
                              <Loader2 className="h-3.5 w-3.5 animate-spin" />
                            ) : (
                              <RefreshCw className="h-3.5 w-3.5" />
                            )}
                            {t('recoveryBootstrapTab.refresh')} </button>
                          <button
                            type="button"
                            onClick={(event) => {
                              event.stopPropagation();
                              void onPreview(token.id);
                            }}
                            disabled={!canPreview || requests.isRunning('preview', token.id) || requests.isRunning('revoke', token.id)}
                            className="inline-flex items-center gap-1 rounded-md border px-2 py-1 text-xs font-medium hover:bg-muted disabled:opacity-60"
                            title={previewBlock
                              ? previewBlockMessage(previewBlock)
                              : token.token ? 'Preview bootstrap bundle' : 'Plaintext token unavailable'}
                          >
                            {requests.isRunning('preview', token.id) ? (
                              <Loader2 className="h-3.5 w-3.5 animate-spin" />
                            ) : (
                              <ClipboardCopy className="h-3.5 w-3.5" />
                            )}
                            {t('recoveryBootstrapTab.preview')} </button>
                          <button
                            type="button"
                            onClick={(event) => {
                              event.stopPropagation();
                              setRevoking(token);
                            }}
                            disabled={!mayWrite || token.status === 'revoked' || requests.isRunning('revoke', token.id)}
                            aria-describedby={mayWrite ? undefined : 'recovery-revoke-blocked'}
                            className="inline-flex items-center gap-1 rounded-md border border-destructive/30 px-2 py-1 text-xs font-medium text-destructive hover:bg-destructive/10 disabled:opacity-60"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                            {t('recoveryBootstrapTab.revoke')} </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        {failed ? (
          <div className="mt-4">
            <ErrorState
              testId="recovery-tokens-error"
              title={failed === 'first'
                ? t('recoveryBootstrapTab.failedToLoadRecoveryTokens')
                : t('recoveryBootstrapTab.failedToLoadMoreTokens')}
              onRetry={() => onLoadMore()}
            />
          </div>
        ) : missing ? (
          <div data-testid="recovery-tokens-cut" className="mt-4 flex flex-wrap items-center justify-between gap-3 text-xs text-muted-foreground">
            <p>{t('recoveryBootstrapTab.moreTokensExist')}</p>
            <button
              type="button"
              onClick={() => onLoadMore()}
              disabled={loading}
              className="rounded-md border px-3 py-1.5 font-medium text-foreground hover:bg-muted disabled:opacity-60"
            >
              {t('recoveryBootstrapTab.loadMoreTokens')}
            </button>
          </div>
        ) : null}
      </div>

      <ConfirmDialog
        open={revoking !== null}
        // While the request runs the question stays, so its answer never closes the one for another token.
        onClose={() => { if (!revokeBusy) setRevoking(null); }}
        onConfirm={() => revoking && void handleRevoke(revoking.id)}
        isLoading={revokeBusy}
        title={revoking ? t('recoveryBootstrapTab.revokeTokenTitle', {
          device: revoking.deviceName ?? revoking.deviceId ?? t('bareMetalRecovery.subject.deviceUnknown'),
        }) : ''}
        message={revoking ? t('recoveryBootstrapTab.revokeTokenConfirm', { id: revoking.id }) : ''}
        confirmLabel={t('recoveryBootstrapTab.revoke')}
        confirmTestId="recovery-token-revoke-confirm"
        dialogTestId="recovery-token-revoke-dialog"
      />
    </>
  );
}
