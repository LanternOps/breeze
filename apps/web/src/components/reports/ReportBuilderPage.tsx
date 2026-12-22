import { useState, useCallback, useRef } from 'react';
import { ArrowLeft, FileText } from 'lucide-react';
import ReportBuilder from './ReportBuilder';
import type { GenerateReportRequest } from './ReportLivePreview';
import ReportPreview from './ReportPreview';
import type { ReportType } from './ReportsList';
import { exportReport, getBrowserTimezone } from './reportExport';
import { fetchWithAuth } from '../../stores/auth';
import { useTranslation } from 'react-i18next';

type ReportData = {
  type: ReportType;
  format: string;
  generatedAt: string;
  data: Record<string, unknown>;
};

/** Preview shows the first rows of the full report; Generate brings all of them. */
const PREVIEW_ROWS = 50;

type ReportBuilderPageProps = {
  timezone?: string;
};

export default function ReportBuilderPage({ timezone }: ReportBuilderPageProps = {}) {
  const { t } = useTranslation('reports');
  const effectiveTimezone = timezone || getBrowserTimezone();
  const [previewData, setPreviewData] = useState<ReportData | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();
  const [lastRequest, setLastRequest] = useState<GenerateReportRequest | null>(null);

  // Only the latest request may fill the page: a slow preview must not replace
  // the full report that was generated after it.
  const latestRef = useRef(0);

  const requestReport = useCallback(async (request: GenerateReportRequest) => {
    const id = ++latestRef.current;
    setLastRequest(request);
    setLoading(true);
    setError(undefined);
    try {
      // The builder made the request, so Preview, Refresh and Generate ask for one and the same report.
      const response = await fetchWithAuth('/reports/generate', {
        method: 'POST',
        body: JSON.stringify(request)
      });

      if (!response.ok) {
        throw new Error(t('reports.reportBuilderPage.errors.generateReportPreview'));
      }

      const data = await response.json();
      if (id === latestRef.current) setPreviewData(data);
    } catch (err) {
      if (id !== latestRef.current) return;
      setError(err instanceof Error ? err.message : t('reports.reportBuilderPage.errors.generatePreview'));
    } finally {
      if (id === latestRef.current) setLoading(false);
    }
  }, [t]);

  const handlePreview = useCallback(
    (request: GenerateReportRequest) => requestReport({ ...request, previewRows: PREVIEW_ROWS }),
    [requestReport]
  );

  // The builder already generated the report (with its org and full config);
  // show that result instead of requesting it a second time.
  const handleSubmit = useCallback((generated?: unknown, request?: GenerateReportRequest) => {
    latestRef.current += 1;
    setLoading(false);
    if (request) setLastRequest(request);
    setError(undefined);
    if (generated) setPreviewData(generated as ReportData);
  }, []);

  const handleExport = useCallback(async (format: 'csv' | 'pdf' | 'excel') => {
    if (!previewData) return;

    try {
      const rows = (previewData.data as { rows?: unknown[] })?.rows ?? [];
      await exportReport(rows, { format, reportType: previewData.type, timezone: effectiveTimezone });
    } catch (err) {
      setError(err instanceof Error ? err.message : t('reports.reportBuilderPage.errors.exportFailed'));
    }
  }, [previewData, effectiveTimezone, t]);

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
          />
        </div>

        {/* Preview Section */}
        <div className="rounded-lg border bg-card p-6 shadow-xs">
          <ReportPreview
            data={previewData ?? undefined}
            loading={loading}
            error={error}
            onRefresh={() => {
              // Re-run the last request the user made, not a default one.
              if (lastRequest) void requestReport(lastRequest);
            }}
            onExport={handleExport}
            timezone={effectiveTimezone}
          />
        </div>
      </div>
    </div>
  );
}
