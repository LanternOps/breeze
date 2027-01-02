import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { fetchWithAuth } from '../../../stores/auth';
import { usePermissions } from '@/lib/permissions';
import { ActionError, runAction } from '@/lib/runAction';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { showToast } from '../../shared/Toast';
import ReadFailed from '../../shared/ReadFailed';
import { loadErrorFromThrown, type LoadError } from '../../shared/states/loadError';
import { LoadErrorState } from '../../shared/states/LoadErrorState';
import { StateRegion } from '../../shared/states/StateRegion';
import { conversionFriendly, conversionPaths, fetchLedgerPage, type ConversionLedgerEntry } from './conversionApi';
export default function ConversionLedger({ orgId, policyId, sourceTable, revision = 0, readOnly = false, onChanged }: {
  orgId?: string; policyId?: string; sourceTable?: ConversionLedgerEntry['sourceTable']; revision?: number; onChanged?: () => void;
  /** The viewer may not change the policy the history belongs to. */
  readOnly?: boolean;
}) {
  const { t } = useTranslation(['monitoring', 'common']);
  // POST /conversion/:id/revert; the history itself is for readers too.
  const mayUndo = usePermissions().can('alerts', 'write') && !readOnly;
  const [rows, setRows] = useState<ConversionLedgerEntry[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  // `cursor` is the page that failed: Retry reads that one again, not the pages on screen.
  const [failure, setFailure] = useState<{ error: LoadError; cursor?: string } | null>(null);
  const error = failure !== null;
  // As in NeedsConversionPanel: a reader whom the server refuses is not told of it.
  const [mayRead, setMayRead] = useState(false);
  const [busy, setBusy] = useState(false);
  const generation = useRef(0);
  const load = useCallback(async (next?: string) => {
    const current = ++generation.current;
    setLoading(true); setFailure(null);
    try {
      const page = await fetchLedgerPage({ orgId, policyId, sourceTable, cursor: next, limit: 25 });
      if (current !== generation.current) return;
      // Never "No conversion history." for an answer without the list.
      if (!Array.isArray(page?.items)) throw new Error('conversion ledger: malformed answer');
      const items = page.items;
      setRows((old) => next ? [...old, ...items] : items); setCursor(page.nextCursor ?? null);
      setMayRead(true);
      setLoading(false);
    } catch (err) {
      if (current !== generation.current) return;
      const failed = loadErrorFromThrown(err);
      // Null: the session ended and the auth redirect takes over.
      if (!failed) return;
      if (failed.kind === 'forbidden') { setRows([]); setCursor(null); }
      setMayRead(failed.kind !== 'forbidden' && failed.kind !== 'notFound');
      setFailure({ error: failed, cursor: next });
      setLoading(false);
    }
  }, [orgId, policyId, sourceTable]);
  useEffect(() => { setRows([]); setCursor(null); void load(); return () => { generation.current++; }; }, [load, revision]);
  const undo = async (row: ConversionLedgerEntry) => {
    if (!row.revertable || row.revertedAt || busy) return;
    setBusy(true);
    try {
      await runAction({ request: () => fetchWithAuth(conversionPaths.revert(row.id), { method: 'POST' }),
        friendly: conversionFriendly, errorFallback: t('monitoring:conversion.errors.revert'), successMessage: t('monitoring:conversion.undone', { count: 1 }) });
      onChanged?.();
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return;
      if (!(err instanceof ActionError)) showToast({ type: 'error', message: t('monitoring:conversion.errors.revert') });
    } finally { setBusy(false); await load(); }
  };
  const retry = () => load(failure?.cursor);
  // A reader has nothing to do here: no box that only says that there is no history.
  if (readOnly && (!mayRead || (rows.length === 0 && !error))) return null;
  return <section data-testid="conversion-ledger" className="rounded border p-4">
    <StateRegion label={t('monitoring:conversion.ledger.title')} className="space-y-3">
    <h3>{t('monitoring:conversion.ledger.title')}</h3>
    {loading && <p data-state-loading="">{t('common:states.loading')}</p>}
    {failure && (rows.length > 0
      ? <ReadFailed variant="warning" message={t('monitoring:conversion.ledger.loadFailed')} onRetry={retry}
          testId="conversion-ledger-error" retryTestId="conversion-ledger-error-retry" />
      : <LoadErrorState error={failure.error} onRetry={() => void retry()} title={t('monitoring:conversion.ledger.loadFailed')}
          size="sm" testId="conversion-ledger-error" />)}
    {!loading && !error && rows.length === 0 && <p>{t('monitoring:conversion.ledger.empty')}</p>}
    <ul className="break-words">{rows.map((row) => <li key={row.id}>
      <p>{row.sourceName} · {formatDateTime(row.convertedAt)} · {row.convertedBy === null ? t('monitoring:conversion.ledger.system') : (row.convertedByName ?? t('monitoring:conversion.ledger.unknownUser'))}</p>
      <ul>{row.outputs.map((output) => <li key={`${output.monitorId}:${output.role}`}>
        <a href={`/alerts/monitors/${output.monitorId}`}>{output.monitorName ?? output.monitorId}</a> · {output.role}
      </li>)}</ul>
      {row.sourceTable !== 'network_monitors' && <p>{t('monitoring:conversion.ledger.deadline')}</p>}
      {row.revertedAt && <span data-testid={`ledger-reverted-${row.id}`}>{t('monitoring:conversion.ledger.reverted')}</span>}
      {mayUndo && <button data-testid={`ledger-undo-${row.id}`} disabled={loading || error || busy || !row.revertable || !!row.revertedAt}
        onClick={() => void undo(row)}>{t('monitoring:conversion.ledger.undo')}</button>}
    </li>)}</ul>
    {cursor && <button data-testid="ledger-more" disabled={loading} onClick={() => void load(cursor)}>{t('monitoring:conversion.ledger.more')}</button>}
    </StateRegion>
  </section>;
}
