import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { BellRing } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { ActionError, runAction } from '@/lib/runAction';
import { formatNumber } from '@/lib/i18n/format';
import { usePageHistory } from '@/lib/usePageHistory';
import { fetchWithAuth } from '../../stores/auth';
import {
  conversionFriendly, readPartnerConvertResult, readPartnerPreview, unconvertibleReasonKeys, type PartnerConversionPreview,
} from '../monitoring/conversion/conversionApi';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { FilterBar } from '../shared/filter/FilterBar';
import { ObjectList, type ActionTargets, type ListColumn, type ListQueryState, type ListSource, type ObjectAction } from '../shared/list';
import { PageHeader } from '../shared/PageHeader';
import ReadFailed from '../shared/ReadFailed';
import { EmptyState, MissingValue, readBody, useRead } from '../shared/states';
import { showToast } from '../shared/Toast';
// Initializes the shared i18next singleton before any island renders translated text.
import '../../lib/i18n';

type Row = { partnerId: string; partnerName: string; pendingRows: number; pendingPolicies: number };
type Result = { converted: number; unconvertible: number };

const ADDRESS = '/admin/monitor-conversion/partners';
const DEFAULT_COLUMNS = ['partner', 'pendingRows', 'pendingPolicies', 'lastResult'];
const NO_ROWS: Row[] = [];
const NO_FIELDS: never[] = [];

/** Every partner: the endpoint has no pages, so the list searches, sorts and pages them here. */
async function readBacklog(address: string, signal: AbortSignal): Promise<Row[]> {
  const { data } = await readBody<{ data?: Row[] }>(await fetchWithAuth(address, { signal }));
  if (!Array.isArray(data)) throw new Error('monitor conversion: the answer has no list of partners');
  return data;
}

const matches = (row: Row, { search }: ListQueryState) => row.partnerName.toLocaleLowerCase().includes(search.trim().toLocaleLowerCase());
const hasRows = (rows: Row[]) => rows.length > 0;

/**
 * Platform admins convert the legacy alert rules of one partner at a time: a
 * preview, a question that shows it, then the conversion of exactly that
 * preview (`previewHash`). Its result stays in the partner's row until the page
 * is left. Preview and conversion need a session signed in with two-factor
 * authentication; the server's refusal is explained in a toast.
 */
export default function MonitorConversionAdmin() {
  usePageHistory();
  const { t } = useTranslation(['admin', 'monitoring']);
  const { data, error, loading, reload } = useRead(ADDRESS, readBacklog, { keepOnFailure: hasRows });
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const mounted = useRef(true);
  const [preview, setPreview] = useState<{ row: Row; found: PartnerConversionPreview } | null>(null);
  const [results, setResults] = useState<Readonly<Record<string, Result>>>({});
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  // One request at a time.
  const run = async (request: () => Promise<void>) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    try {
      await request();
    } catch (err) {
      if (mounted.current) setPreview(null); // stale hash requires a fresh preview and deliberate confirmation
      if (err instanceof ActionError && err.status === 401) return;
      if (!(err instanceof ActionError)) showToast({ type: 'error', message: t('monitorConversion.errors.request') });
    } finally {
      inFlight.current = false;
      if (mounted.current) setBusy(false);
    }
  };

  const showPreview = (row: Row) => run(async () => {
    const found = await runAction({
      request: () => fetchWithAuth(`${ADDRESS}/${row.partnerId}/preview`, { method: 'POST' }),
      friendly: conversionFriendly, errorFallback: t('monitorConversion.errors.preview'), parseSuccess: readPartnerPreview,
    });
    if (mounted.current) setPreview({ row, found });
  });

  const convert = ({ row, found }: { row: Row; found: PartnerConversionPreview }) => run(async () => {
    const result = await runAction({
      request: () => fetchWithAuth(`${ADDRESS}/${row.partnerId}/convert`, {
        method: 'POST', body: JSON.stringify({ previewHash: found.previewHash }),
      }),
      friendly: conversionFriendly, errorFallback: t('monitorConversion.errors.convert'), parseSuccess: readPartnerConvertResult,
      successMessage: t('monitorConversion.converted'),
    });
    if (!mounted.current) return;
    setResults((old) => ({ ...old, [row.partnerId]: result }));
    setPreview(null);
    reload();
  });

  const columns = useMemo<ListColumn<Row>[]>(() => [
    {
      id: 'partner', label: t('monitorConversion.columns.partner'), locked: true, card: 'title', sortKey: 'partner',
      cell: (row) => <span className="break-words font-medium">{row.partnerName}</span>, exportValue: (row) => row.partnerName,
    },
    {
      id: 'pendingRows', label: t('monitorConversion.columns.pendingRows'), sortKey: 'pendingRows',
      cell: (row) => formatNumber(row.pendingRows), exportValue: (row) => row.pendingRows,
    },
    {
      id: 'pendingPolicies', label: t('monitorConversion.columns.pendingPolicies'), sortKey: 'pendingPolicies',
      cell: (row) => formatNumber(row.pendingPolicies), exportValue: (row) => row.pendingPolicies,
    },
    {
      id: 'lastResult', label: t('monitorConversion.columns.lastResult'),
      cell: (row) => {
        const result = results[row.partnerId];
        return result
          ? t('monitorConversion.result', { converted: formatNumber(result.converted), unconvertible: formatNumber(result.unconvertible) })
          : <MissingValue reason="none" />;
      },
    },
  ], [t, results]);

  const rows = data ?? NO_ROWS;
  const source: ListSource<Row, never> = {
    kind: 'static',
    rows,
    whole: true,
    matches,
    loading,
    error: data === null && error ? (error.kind === 'forbidden' ? { ...error, message: t('monitorConversion.unauthorized') } : error) : null,
    onRetry: reload,
  };

  const onRow = (act: (row: Row) => Promise<void>) => async (targets: ActionTargets<never>) => {
    const row = targets.mode === 'ids' ? rows.find(({ partnerId }) => partnerId === targets.ids[0]) : undefined;
    if (row) await act(row);
  };
  const actions: ObjectAction<Row, never>[] = [{
    id: 'preview',
    label: t('monitorConversion.preview'),
    accessibleName: (row) => t('monitorConversion.previewRow', { name: row.partnerName }),
    primary: true,
    surfaces: ['row'],
    appliesTo: () => true,
    blockedReason: busy ? t('monitorConversion.busy') : undefined,
    run: onRow(showPreview),
  }];
  const closePreview = useCallback(() => setPreview(null), []);

  return (
    <div className="space-y-6" data-testid="monitor-conversion-admin">
      <PageHeader icon={<BellRing className="h-5 w-5" />} title={t('monitorConversion.title')} description={t('monitorConversion.description')} />
      {data !== null && error && (
        <ReadFailed
          variant="warning"
          message={t('common:stateParts.error.refreshFailed')}
          onRetry={reload}
          retrying={loading}
          testId="monitor-conversion-stale"
          retryTestId="monitor-conversion-stale-retry"
        />
      )}
      <ObjectList<Row, never>
        listId="monitor-conversion"
        label={t('monitorConversion.title')}
        object={t('monitorConversion.object')}
        columns={columns}
        defaultColumns={DEFAULT_COLUMNS}
        source={source}
        getRowId={(row) => row.partnerId}
        getRowLabel={(row) => row.partnerName}
        rowSelection={false}
        actions={actions}
        states={{ empty: <EmptyState title={t('monitorConversion.empty')} testId="monitor-conversion-empty" /> }}
        toolbar={(list) => (
          <FilterBar
            state={list}
            fields={NO_FIELDS}
            advanced={false}
            search={{ scope: t('monitorConversion.search'), wait: false }}
            testId="monitor-conversion-filter"
          />
        )}
        testId="monitor-conversion"
      />

      {preview && (
        <ConfirmDialog
          open
          variant="warning"
          startOnCancel
          scrollBody
          onClose={closePreview}
          onConfirm={() => void convert(preview)}
          title={t('monitorConversion.question', { name: preview.row.partnerName })}
          message={t('monitorConversion.scope', {
            rows: formatNumber(preview.found.rows),
            policies: formatNumber(preview.found.policies),
            convertible: formatNumber(preview.found.convertible),
          })}
          confirmLabel={t('monitorConversion.convert')}
          confirmDisabled={preview.found.convertible === 0}
          isLoading={busy}
          dialogTestId="admin-conversion-confirm"
          confirmTestId="admin-conversion-run"
        >
          <div className="mt-3 space-y-3 text-sm text-muted-foreground">
            {preview.found.unconvertible.length > 0 && (
              <ul className="list-disc space-y-1 break-words pl-5">
                {preview.found.unconvertible.map((item) => (
                  <li key={`${item.sourceTable}:${item.sourceId}`}>
                    {item.policyName ?? t('monitorConversion.standalone')} · {item.name} · {t(/* i18n-dynamic */ unconvertibleReasonKeys(item.reason))}
                  </li>
                ))}
              </ul>
            )}
            <p>{t('monitorConversion.leftovers')}</p>
          </div>
        </ConfirmDialog>
      )}
    </div>
  );
}
