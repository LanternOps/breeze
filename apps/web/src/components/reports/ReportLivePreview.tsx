import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { fetchWithAuth } from '../../stores/auth';
import { AccessDenied, EmptyState, ErrorState, LoadingState, StateRegion, loadErrorFromStatus, loadErrorFromThrown, type LoadError } from '../shared/states';
import { formatReportCell, formatReportColumnHeader } from './reportCellFormat';

export const LIVE_PREVIEW_ROWS = 5;

/** The body of `POST /reports/generate`: the whole of what decides a report. */
export type GenerateReportRequest = {
  type: string;
  config: Record<string, unknown>;
  format: string;
  orgId?: string;
  /** Answer only the first rows, plus how many there are. */
  previewRows?: number;
};

type PreviewState =
  | { status: 'loading' }
  | { status: 'error'; error: LoadError }
  | { status: 'ready'; rows: Record<string, unknown>[]; rowCount: number };

const DEBOUNCE_MS = 300;

/** Only what decides the rows: a new name, schedule, recipient or file format shows the same rows. */
function rowsKey({ type, config, orgId }: GenerateReportRequest): string {
  const { schedule: _schedule, emailRecipients: _recipients, ...rest } = config;
  return JSON.stringify([type, orgId ?? null, rest]);
}

/**
 * The first rows of the report as Save would store it, with its own columns.
 * `request` is null while the report cannot be made yet; `waiting` then says why,
 * or nothing while the organization is still loading.
 */
export function ReportLivePreview({ request, waiting }: { request: GenerateReportRequest | null; waiting?: string }) {
  const { t } = useTranslation('reports');
  const [state, setState] = useState<PreviewState>({ status: 'loading' });
  const [attempt, setAttempt] = useState(0);
  const requestRef = useRef(request);
  requestRef.current = request;
  const key = request ? rowsKey(request) : null;

  useEffect(() => {
    if (key === null) return;
    let live = true;
    setState({ status: 'loading' });
    const timer = window.setTimeout(async () => {
      try {
        // runaction-exempt: live-preview refresh, not a create/update mutation —
        // it feeds the on-screen preview panel, which shows a failure in place.
        const response = await fetchWithAuth('/reports/generate', {
          method: 'POST',
          body: JSON.stringify({ ...requestRef.current, previewRows: LIVE_PREVIEW_ROWS }),
        });
        const payload = (await response.json().catch(() => null)) as { data?: { rows?: unknown; rowCount?: unknown } } | null;
        if (!live) return;
        if (!response.ok) throw loadErrorFromStatus(response.status, payload);
        const rows = (Array.isArray(payload?.data?.rows) ? payload.data.rows : []).filter(
          (row): row is Record<string, unknown> => Boolean(row) && typeof row === 'object',
        );
        const rowCount = typeof payload?.data?.rowCount === 'number' ? payload.data.rowCount : rows.length;
        setState({ status: 'ready', rows, rowCount });
      } catch (err) {
        if (!live) return;
        const error = loadErrorFromThrown(err);
        // Null: an ended session, which the auth redirect handles.
        if (error) setState({ status: 'error', error });
      }
    }, DEBOUNCE_MS);
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [key, attempt]);

  if (!request && waiting) {
    return <p data-testid="report-live-preview-waiting" className="p-6 text-center text-sm text-muted-foreground">{waiting}</p>;
  }

  return (
    <StateRegion label={t('reports.reportBuilder.livePreview.title')}>
      {(!request || state.status === 'loading') && (
        <LoadingState layout="rows" columns={3} rows={LIVE_PREVIEW_ROWS} label={t('reports.reportBuilder.livePreview.loading')} testId="report-live-preview-loading" />
      )}
      {request && state.status === 'error' && (
        state.error.kind === 'forbidden'
          ? <AccessDenied message={state.error.message} />
          : (
            <ErrorState
              size="sm"
              kind={state.error.kind === 'timeout' ? 'timeout' : 'error'}
              title={state.error.kind === 'timeout' ? undefined : t('reports.reportBuilder.errors.loadLivePreview')}
              message={state.error.message}
              onRetry={state.error.retryable ? () => setAttempt((n) => n + 1) : undefined}
              testId="report-live-preview-error"
            />
          )
      )}
      {request && state.status === 'ready' && (
        state.rows.length === 0
          ? (
            <EmptyState
              size="sm"
              variant="plain"
              title={t('reports.reportBuilder.livePreview.emptyTitle')}
              description={t('reports.reportBuilder.livePreview.emptyDescription')}
              testId="report-live-preview-empty"
            />
          )
          : <PreviewRows rows={state.rows} rowCount={state.rowCount} />
      )}
    </StateRegion>
  );
}

function PreviewRows({ rows, rowCount }: { rows: Record<string, unknown>[]; rowCount: number }) {
  const { t } = useTranslation('reports');
  const columns = Object.keys(rows[0]!);
  const words = { yes: t('reports.reportPreview.values.yes'), no: t('reports.reportPreview.values.no') };
  return (
    <div className="space-y-2">
      <p data-testid="report-live-preview-count" className="text-xs font-medium text-muted-foreground">
        {rowCount > rows.length
          ? t('reports.reportBuilder.livePreview.firstRows', { shown: rows.length, total: rowCount })
          : t('reports.reportBuilder.livePreview.allRows', { count: rowCount })}
      </p>
      <div className="overflow-x-auto rounded-md border">
        <table data-testid="report-live-preview-table" className="w-full text-left text-xs">
          <thead className="bg-muted/40">
            <tr>
              {columns.map((column) => (
                <th key={column} className="whitespace-nowrap px-3 py-2 font-semibold text-muted-foreground">
                  {formatReportColumnHeader(column)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row, index) => (
              <tr key={index} className="border-t">
                {columns.map((column) => (
                  <td key={column} className="whitespace-nowrap px-3 py-2">{formatReportCell(row[column], words)}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
