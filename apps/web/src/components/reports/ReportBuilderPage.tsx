import { useState, useCallback, useEffect, useRef } from 'react';
import { ArrowLeft, FileText } from 'lucide-react';
import ReportBuilder from './ReportBuilder';
import { requestPreview, rowsKey, type GenerateReportRequest } from './previewRequest';
import ReportPreview from './ReportPreview';
import type { ReportType } from './ReportsList';
import { exportReport, getBrowserTimezone, type ReportDeviceGroups } from './reportExport';
import { useTranslation } from 'react-i18next';
import { showToast } from '../shared/Toast';

type ReportData = {
  type: ReportType;
  format: string;
  generatedAt: string;
  data: Record<string, unknown>;
};

/** Preview shows the first rows of the full report; Generate brings all of them. */
const PREVIEW_ROWS = 50;

function holdsFirstRowsOnly({ data }: ReportData): boolean {
  const { rows, rowCount } = data as { rows?: unknown[]; rowCount?: number };
  return rowCount !== undefined && (rows?.length ?? 0) < rowCount;
}

/** Why the API refused (409) to make this report, in the words it wrote for the
 *  reader: `error` for a report with too many rows, `message` for the others. */
async function refusalReason(response: Response): Promise<string | null> {
  if (response.status !== 409) return null;
  const body = (await response.json().catch(() => null)) as { error?: unknown; code?: unknown; message?: unknown } | null;
  const reason = body?.code === 'report_too_many_rows' ? body.error : body?.message;
  return typeof reason === 'string' && reason ? reason : null;
}

type ReportBuilderPageProps = {
  timezone?: string;
};

export default function ReportBuilderPage({ timezone }: ReportBuilderPageProps = {}) {
  const { t } = useTranslation('reports');
  const effectiveTimezone = timezone || getBrowserTimezone();
  const [previewData, setPreviewData] = useState<ReportData | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();

  // What the form stands for now, and the request in flight. A result is shown
  // only for the choices it was made with: another choice removes it, and only
  // the latest request may fill the page.
  const currentRef = useRef<GenerateReportRequest | null>(null);
  const previewRowsRef = useRef<number | undefined>(PREVIEW_ROWS);
  const cancelRef = useRef<() => void>(() => {});
  useEffect(() => () => cancelRef.current(), []);

  const cancelRequest = useCallback(() => {
    cancelRef.current();
    cancelRef.current = () => {};
    setLoading(false);
  }, []);

  /** Null when it failed, which the page then says, or when nobody waits for it any more. */
  const requestReport = useCallback(async (request: GenerateReportRequest): Promise<ReportData | null> => {
    cancelRequest();
    const sent = requestPreview(request);
    let live = true;
    cancelRef.current = () => {
      live = false;
      sent.cancel();
    };
    setLoading(true);
    setError(undefined);
    try {
      const response = await sent.response;

      if (!response.ok) {
        throw new Error(
          (await refusalReason(response)) ?? t('reports.reportBuilderPage.errors.generateReportPreview')
        );
      }

      const data = (await response.json()) as ReportData;
      if (!live) return null;
      previewRowsRef.current = request.previewRows;
      setPreviewData(data);
      return data;
    } catch (err) {
      if (live) setError(err instanceof Error ? err.message : t('reports.reportBuilderPage.errors.generatePreview'));
      return null;
    } finally {
      if (live) setLoading(false);
    }
  }, [t, cancelRequest]);

  const handleRequestChange = useCallback((request: GenerateReportRequest | null) => {
    const before = currentRef.current;
    currentRef.current = request;
    if ((before && rowsKey(before)) === (request && rowsKey(request))) return;
    cancelRequest();
    setPreviewData(null);
    setError(undefined);
  }, [cancelRequest]);

  const handlePreview = useCallback(
    async (request: GenerateReportRequest) => {
      previewRowsRef.current = PREVIEW_ROWS;
      await requestReport({ ...request, previewRows: PREVIEW_ROWS });
    },
    [requestReport]
  );

  // The builder already generated the report (with its org and full config);
  // show that result instead of requesting it a second time.
  const handleSubmit = useCallback((generated?: unknown, request?: GenerateReportRequest) => {
    const current = currentRef.current;
    // The choices changed while it was made.
    if (request && (!current || rowsKey(request) !== rowsKey(current))) return;
    cancelRequest();
    previewRowsRef.current = undefined;
    setError(undefined);
    if (generated) setPreviewData(generated as ReportData);
  }, [cancelRequest]);

  const handleExport = useCallback(async (format: 'csv' | 'pdf' | 'excel') => {
    if (!previewData) return;

    try {
      // A file holds the whole report, never the first rows of a preview.
      let report = previewData;
      if (previewRowsRef.current !== undefined && holdsFirstRowsOnly(previewData)) {
        if (!currentRef.current) return;
        const whole = await requestReport({ ...currentRef.current, format });
        if (!whole) return;
        report = whole;
      }
      const data = report.data as { rows?: unknown[]; deviceGroups?: ReportDeviceGroups } | undefined;
      const saved = await exportReport(data?.rows ?? [], {
        format,
        reportType: report.type,
        timezone: effectiveTimezone,
        deviceGroups: data?.deviceGroups,
      });
      if (format === 'pdf' && saved === 'csv') {
        showToast({ type: 'info', message: t('reports.reportsList.notes.pdfTooLarge') });
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : t('reports.reportBuilderPage.errors.exportFailed'));
    }
  }, [previewData, requestReport, effectiveTimezone, t]);

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex items-center gap-4">
        <a
          href="/reports"
          className="flex h-10 w-10 items-center justify-center rounded-md border hover:bg-muted"
        >
          <ArrowLeft className="h-4 w-4" />
        </a>
        <div>
          <h1 className="text-xl font-semibold tracking-tight">{t('reports.reportBuilderPage.title')}</h1>
          <p className="text-muted-foreground">
            {t('reports.reportBuilderPage.description')}
          </p>
        </div>
      </div>

      {/* Stacked, not side by side: half the page is too narrow for the form (#13685). */}
      <div className="grid gap-6">
        {/* Builder Section */}
        <div className="rounded-lg border bg-card p-6 shadow-xs">
          <div className="flex items-center gap-2 mb-6">
            <FileText className="h-5 w-5 text-muted-foreground" />
            <h2 className="text-lg font-semibold">{t('reports.reportBuilderPage.configurationTitle')}</h2>
          </div>

          <ReportBuilder
            mode="adhoc"
            onSubmit={handleSubmit}
            onPreview={handlePreview}
            onRequestChange={handleRequestChange}
            onGenerateStart={cancelRequest}
          />
        </div>

        {/* Preview Section */}
        <div className="rounded-lg border bg-card p-6 shadow-xs">
          <ReportPreview
            data={previewData ?? undefined}
            loading={loading}
            error={error}
            onRefresh={() => {
              // The report that the form stands for now, as far as it was shown.
              if (currentRef.current) void requestReport({ ...currentRef.current, previewRows: previewRowsRef.current });
            }}
            onExport={handleExport}
            timezone={effectiveTimezone}
          />
        </div>
      </div>
    </div>
  );
}
