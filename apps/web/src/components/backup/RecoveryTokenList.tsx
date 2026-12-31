import { useEffect, useMemo, useRef, useState } from 'react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { cn } from '@/lib/utils';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { EmptyState } from '../shared/EmptyState';
import { FilterBar } from '../shared/filter/FilterBar';
import { DeviceCell, ObjectList } from '../shared/list';
import type { ListColumn, ObjectAction } from '../shared/list/types';
import { ErrorState } from '../shared/states/ErrorState';
import { MissingValue } from '../shared/states/MissingValue';
import { formatTime } from './backupDashboardHelpers';
import {
  matchesRecoveryToken, recoveryTokenFilterFields, recoveryTokenFilterSupports, recoveryTokenQuickFilters, type FilteredToken,
} from './recoveryTokenFilter';
import {
  holdsRecoverySecret, previewBlockReason, restoreTypeLabel, statusClassName, targetText, tokenStatus, tokenStatusLabel,
  type PreviewBlockReason, type RecoveryTokenRecord,
} from './recoveryTokens';
import type { TokenRequests } from './useTokenRequests';

/** The prefix of everything this list keeps in the address. */
export const TOKENS_HASH_PREFIX = 'tokens';

/** What the list knows of a token. The plaintext is left out: only whether this page still has it. */
interface TokenRow extends FilteredToken {
  /** What the token, its device and its snapshot are called, in lower case. */
  names: string;
  id: string;
  deviceId: string | null;
  deviceName: string | null;
  deviceHostname: string | null;
  statusLabel: string;
  typeLabel: string;
  snapshot: string | null;
  snapshotNamed: boolean;
  target: string | null;
  createdAt: string | null;
  expiresAt: string | null;
  hasPlaintext: boolean;
  previewBlock: PreviewBlockReason | null;
}

const time = (value: string | null | undefined) => (value ? Date.parse(value) || null : null);

export function toRow(token: RecoveryTokenRecord, snapshotLabel: string | null): TokenRow {
  const status = tokenStatus(token);
  const row = {
    id: token.id,
    deviceId: token.deviceId || null,
    deviceName: token.deviceName ?? null,
    deviceHostname: token.deviceHostname ?? null,
    status,
    statusLabel: tokenStatusLabel(status),
    restoreType: token.restoreType ?? '',
    typeLabel: restoreTypeLabel(token.restoreType),
    snapshot: snapshotLabel ?? token.snapshotId ?? null,
    snapshotNamed: snapshotLabel !== null,
    target: targetText(token.targetConfig),
    createdAt: token.createdAt ?? null,
    expiresAt: token.expiresAt ?? null,
    hasPlaintext: Boolean(token.token),
    previewBlock: previewBlockReason(token),
  };
  const textOf = (parts: (string | null | undefined)[]) => parts.filter(Boolean).join('\n').toLowerCase();
  const names = textOf([row.id, row.deviceId, row.deviceName, row.deviceHostname, token.snapshotId, snapshotLabel]);
  return { ...row, names, searchText: textOf([names, row.typeLabel, row.statusLabel, row.target]) };
}

/** Clears a search that the address already held when the page opened it. */
function SearchInAddress({ search, isSecret, onSecret }: { search: string; isSecret: (text: string) => boolean; onSecret: () => void }) {
  const secret = isSecret(search);
  const refuse = useRef(onSecret);
  refuse.current = onSecret;
  useEffect(() => {
    if (secret) refuse.current();
  }, [secret, search]);
  return null;
}

const nameOf = (row: TokenRow) => [row.deviceName, row.id].filter(Boolean).join(', ');

function columnsOf(t: TFunction<'backup'>, openId: string): ListColumn<TokenRow>[] {
  return [
    {
      id: 'device', sortKey: 'device', label: t('common:labels.device'), locked: true, card: 'title',
      exportValue: (row) => row.deviceName ?? row.deviceId,
      cell: (row) => (row.deviceId ? (
        <DeviceCell device={{ id: row.deviceId, name: row.deviceName ?? row.deviceId, hostname: row.deviceHostname }} showOrg={false} />
      ) : <MissingValue reason="notReported" />),
    },
    {
      id: 'token', label: t('recoveryBootstrapTab.tokenId'), card: 'subtitle',
      exportValue: (row) => row.id,
      cell: (row) => (
        <div className="space-y-1">
          <p className="font-mono text-xs wrap-anywhere">{row.id}</p>
          {row.id === openId && <p className="text-xs font-medium text-primary-ink">{t('recoveryBootstrapTab.detailsShownBelow')}</p>}
          {row.target && (
            <p className="line-clamp-3 max-w-64 wrap-anywhere text-xs text-muted-foreground" title={row.target} data-testid={`recovery-token-target-${row.id}`}>
              {t('recoveryBootstrapTab.targetLine', { target: row.target })}
            </p>
          )}
        </div>
      ),
    },
    {
      id: 'status', sortKey: 'status', label: t('recoveryBootstrapTab.status'),
      exportValue: (row) => row.statusLabel,
      cell: (row) => (
        <span className={cn('inline-flex whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-medium', statusClassName(row.status))}>
          {row.statusLabel}
        </span>
      ),
    },
    {
      id: 'type', sortKey: 'type', label: t('recoveryBootstrapTab.type'),
      exportValue: (row) => row.typeLabel,
      cell: (row) => <span className="text-muted-foreground">{row.typeLabel}</span>,
    },
    {
      id: 'snapshot', sortKey: 'snapshot', label: t('recoveryBootstrapTab.snapshot'),
      exportValue: (row) => row.snapshot,
      cell: (row) => (row.snapshot
        ? <span className={cn('wrap-anywhere', !row.snapshotNamed && 'font-mono text-xs')}>{row.snapshot}</span>
        : <MissingValue reason="notReported" />),
    },
    {
      id: 'created', sortKey: 'created', label: t('recoveryBootstrapTab.created'),
      exportValue: (row) => time(row.createdAt),
      cell: (row) => (row.createdAt ? <span className="text-muted-foreground">{formatTime(row.createdAt)}</span> : <MissingValue reason="notReported" />),
    },
    {
      id: 'expires', sortKey: 'expires', label: t('recoveryBootstrapTab.expires'),
      exportValue: (row) => time(row.expiresAt),
      cell: (row) => (row.expiresAt ? <span className="text-muted-foreground">{formatTime(row.expiresAt)}</span> : <MissingValue reason="notReported" />),
    },
  ];
}

/** "Created" waits in the column chooser: with it, the actions cover "Expires" beside an open sidebar. */
const DEFAULT_COLUMNS = ['device', 'token', 'status', 'type', 'snapshot', 'expires'];

interface RecoveryTokenListProps {
  /** The tokens that are loaded. */
  tokens: RecoveryTokenRecord[];
  /** How many the server has; null when it does not say. */
  total: number | null;
  /** The server has tokens that are not loaded. */
  missing: boolean;
  /** The first read of the list has not ended yet. */
  opening: boolean;
  loading: boolean;
  failed: 'first' | 'more' | null;
  onLoadMore: () => void;
  /** The token that the details show. */
  openId: string;
  onOpen: (id: string) => void;
  snapshotLabelFor: (snapshotId?: string | null) => string | null;
  requests: TokenRequests;
  mayWrite: boolean;
  onRefresh: (id: string) => Promise<void>;
  onPreview: (id: string) => Promise<void>;
  previewBlockMessage: (reason: PreviewBlockReason) => string;
  /** Resolves to whether the question is answered; it stays open when the server refused. */
  onRevoke: (id: string) => Promise<boolean>;
}

/** The recovery tokens of the organization with their filters and actions. The one-time secret is never in it. */
export function RecoveryTokenList({
  tokens, total, missing, opening, loading, failed, onLoadMore, openId, onOpen, snapshotLabelFor,
  requests, mayWrite, onRefresh, onPreview, previewBlockMessage, onRevoke,
}: RecoveryTokenListProps) {
  const { t } = useTranslation(['backup', 'common']);
  const [secretTyped, setSecretTyped] = useState(false);
  // The search field keeps a refused text of its own, so each refusal starts the bar again, with the focus where it was.
  const [refusals, setRefusals] = useState(0);
  const bar = useRef<HTMLDivElement>(null);
  const refocus = useRef(false);
  const refuseSearch = () => {
    refocus.current = bar.current?.querySelector('[data-list-search]') === document.activeElement;
    setSecretTyped(true);
    setRefusals((n) => n + 1);
  };
  useEffect(() => {
    if (refocus.current) bar.current?.querySelector<HTMLElement>('[data-list-search]')?.focus();
    refocus.current = false;
  }, [refusals]);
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

  /** The newest first, until the person chooses another order. */
  const rows = useMemo(() => (opening ? [] : [...tokens])
    .sort((a, b) => (time(b.createdAt) ?? 0) - (time(a.createdAt) ?? 0))
    .map((token) => toRow(token, snapshotLabelFor(token.snapshotId))), [tokens, opening, snapshotLabelFor, t]);

  const isSecret = (text: string): boolean => {
    const holds = holdsRecoverySecret(text);
    if (holds !== 'maybe') return holds === 'yes';
    const typed = text.trim().toLowerCase();
    return !rows.some((row) => row.names.includes(typed));
  };

  const complete = !missing;
  const columns = useMemo(() => {
    const all = columnsOf(t, openId);
    // An order of a part would put the wrong token first.
    return complete ? all : all.map((column) => (
      column.sortKey ? { ...column, sortKey: undefined, sortDisabledReason: t('backupHealth.sortNeedsAll') } : column
    ));
  }, [t, openId, complete]);
  const supports = useMemo(() => recoveryTokenFilterSupports(t('recoveryBootstrapTab.filterNotHere')), [t]);
  const filterFields = useMemo(() => recoveryTokenFilterFields(t), [t]);
  const quickFilters = useMemo(() => recoveryTokenQuickFilters(), [t]);

  const actions: ObjectAction<TokenRow, unknown>[] = [
    { id: 'view', label: t('recoveryBootstrapTab.view'), primary: true, open: onOpen, block: () => null },
    {
      id: 'refresh', label: t('recoveryBootstrapTab.refresh'), open: onRefresh,
      block: (row: TokenRow) => (requests.isRunning('read', row.id) || requests.isRunning('preview', row.id) ? t('recoveryBootstrapTab.blocked.running') : null),
    },
    {
      id: 'preview', label: t('recoveryBootstrapTab.preview'), open: onPreview,
      block: (row: TokenRow) => {
        if (row.previewBlock) return previewBlockMessage(row.previewBlock);
        if (!row.hasPlaintext) return t('recoveryBootstrapTab.blocked.noPlaintext');
        return requests.isRunning('preview', row.id) || requests.isRunning('revoke', row.id) ? t('recoveryBootstrapTab.blocked.running') : null;
      },
    },
    {
      id: 'revoke', label: t('recoveryBootstrapTab.revoke'), confirm: 'destructive' as const,
      open: (id: string) => setRevoking(tokens.find((token) => token.id === id) ?? null),
      block: (row: TokenRow) => {
        if (!mayWrite) return t('recoveryBootstrapTab.blocked.revokeRole');
        if (row.status === 'revoked') return t('recoveryBootstrapTab.blocked.revoked');
        return requests.isRunning('revoke', row.id) ? t('recoveryBootstrapTab.blocked.running') : null;
      },
    },
  ].map(({ open, block, ...action }) => ({
    ...action,
    accessibleName: (row) => `${action.label}: ${nameOf(row)}`,
    appliesTo: (row) => {
      const reason = block(row);
      return reason === null ? true : { reason };
    },
    run: async (targets) => {
      if (targets.mode === 'ids' && targets.ids[0]) await open(targets.ids[0]);
    },
    surfaces: ['row'],
  }));

  const nothingRead = failed === 'first' && tokens.length === 0;
  const count = missing && total !== null
    ? t('recoveryBootstrapTab.tokensShownOfTotal', { shown: tokens.length, total })
    : t('recoveryBootstrapTab.tokensLoadedCount', { count: tokens.length });

  return (
    <section aria-labelledby="recovery-token-list-title" data-testid="recovery-token-list" className="space-y-3">
      <div className="flex flex-wrap items-baseline justify-between gap-3">
        <h3 id="recovery-token-list-title" className="text-base font-semibold text-foreground">{t('recoveryBootstrapTab.tokenCatalog')}</h3>
        {!opening && tokens.length > 0 && <p data-testid="recovery-tokens-count" className="text-xs text-muted-foreground">{count}</p>}
      </div>

      <ObjectList<TokenRow>
        listId="backup-recovery-tokens"
        hashPrefix={TOKENS_HASH_PREFIX}
        label={t('recoveryBootstrapTab.tokenCatalog')}
        object={t('recoveryBootstrapTab.object')}
        columns={columns}
        defaultColumns={DEFAULT_COLUMNS}
        source={{
          kind: 'static', rows, matches: matchesRecoveryToken, supports, loading: loading || opening,
          error: nothingRead && !loading ? { kind: 'network', message: '' } : null, onRetry: onLoadMore,
        }}
        getRowId={(row) => row.id}
        getRowLabel={nameOf}
        rowSelection={false}
        sortAllowed={() => complete}
        actions={actions}
        toolbar={(api) => (
          <div className="space-y-2" ref={bar}>
            <SearchInAddress
              search={api.search}
              // Whether a name looks like that is known once the tokens are there.
              isSecret={(text) => (opening ? holdsRecoverySecret(text) === 'yes' : isSecret(text))}
              onSecret={() => {
                refuseSearch();
                api.setSearch('');
              }}
            />
            <FilterBar
              key={refusals}
              state={{
                ...api,
                // The search is kept in the address: a pasted secret must not get there.
                setSearch: (text) => {
                  const secret = isSecret(text);
                  if (secret) refuseSearch();
                  else setSecretTyped(false);
                  api.setSearch(secret ? '' : text);
                },
              }}
              fields={filterFields}
              quickFilters={quickFilters}
              supports={supports}
              search={{ scope: t('recoveryBootstrapTab.searchTokens'), wait: false }}
              testId="recovery-tokens-filter"
            />
            {secretTyped && (
              <p role="status" data-testid="recovery-search-secret" className="text-xs text-warning-ink">{t('recoveryBootstrapTab.searchIsSecret')}</p>
            )}
            {missing && (
              <p data-testid="recovery-search-cut" className="text-xs text-muted-foreground">{t('recoveryBootstrapTab.listIsCut')}</p>
            )}
          </div>
        )}
        states={{
          empty: <EmptyState title={t('recoveryBootstrapTab.noRecoveryTokensFound')} testId="recovery-tokens-empty" />,
          error: <ErrorState title={t('recoveryBootstrapTab.failedToLoadRecoveryTokens')} onRetry={onLoadMore} busy={loading} testId="recovery-tokens-error" />,
        }}
        testId="recovery-tokens"
      />
      {missing && !opening && (
        <p data-testid="recovery-tokens-range-note" className="text-xs text-muted-foreground">{t('recoveryBootstrapTab.pagerCountsLoaded')}</p>
      )}

      {failed && !nothingRead ? (
        <ErrorState testId="recovery-tokens-error" title={t('recoveryBootstrapTab.failedToLoadMoreTokens')} onRetry={onLoadMore} />
      ) : missing ? (
        <div data-testid="recovery-tokens-cut" className="flex flex-wrap items-center justify-between gap-3 text-xs text-muted-foreground">
          <p>{t('recoveryBootstrapTab.moreTokensExist')}</p>
          <button
            type="button"
            onClick={onLoadMore}
            disabled={loading}
            className="rounded-md border px-3 py-1.5 font-medium text-foreground hover:bg-muted disabled:opacity-60"
          >
            {t('recoveryBootstrapTab.loadMoreTokens')}
          </button>
        </div>
      ) : null}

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
    </section>
  );
}
