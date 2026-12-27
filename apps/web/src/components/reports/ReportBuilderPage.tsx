import { useState, useCallback } from 'react';
import { ArrowLeft, FileText } from 'lucide-react';
import ReportBuilder, { type ReportBuilderFormValues } from './ReportBuilder';
import ReportPreview from './ReportPreview';
import type { ReportType } from './ReportsList';
import { exportReport, getBrowserTimezone, type ReportDeviceGroups } from './reportExport';
import { fetchWithAuth } from '../../stores/auth';
import { useTranslation } from 'react-i18next';
import { showToast } from '../shared/Toast';

type ReportData = {
  type: ReportType;
  format: string;
  generatedAt: string;
  data: Record<string, unknown>;
};

type ReportBuilderPageProps = {
  timezone?: string;
};

export default function ReportBuilderPage({ timezone }: ReportBuilderPageProps = {}) {
  const { t } = useTranslation('reports');
  const effectiveTimezone = timezone || getBrowserTimezone();
  const [previewData, setPreviewData] = useState<ReportData | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();
  const [lastValues, setLastValues] = useState<ReportBuilderFormValues | null>(null);

  const handlePreview = useCallback(async (values: ReportBuilderFormValues) => {
    setLastValues(values);
    setLoading(true);
    setError(undefined);
    try {
      const response = await fetchWithAuth('/reports/generate', {
        method: 'POST',
        body: JSON.stringify({
          type: values.type,
          config: {
            dateRange: values.dateRange,
            filters: values.filters
          },
          format: values.format
        })
      });

      if (!response.ok) {
        throw new Error(t('reports.reportBuilderPage.errors.generateReportPreview'));
      }

      const data = await response.json();
      setPreviewData(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : t('reports.reportBuilderPage.errors.generatePreview'));
    } finally {
      setLoading(false);
    }
  }, [t]);

  // The builder already generated the report (with its org and full config);
  // show that result instead of requesting it a second time.
  const handleSubmit = useCallback((values: ReportBuilderFormValues, generated?: unknown) => {
    setLastValues(values);
    setError(undefined);
    if (generated) setPreviewData(generated as ReportData);
  }, []);

  const handleExport = useCallback(async (format: 'csv' | 'pdf' | 'excel') => {
    if (!previewData) return;

    try {
      const data = previewData.data as { rows?: unknown[]; deviceGroups?: ReportDeviceGroups } | undefined;
      const saved = await exportReport(data?.rows ?? [], {
        format,
        reportType: previewData.type,
        timezone: effectiveTimezone,
        deviceGroups: data?.deviceGroups,
      });
      if (format === 'pdf' && saved === 'csv') {
        showToast({ type: 'info', message: t('reports.reportsList.notes.pdfTooLarge') });
      }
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

      {/* Stacked, not side by side: the builder splits itself into form + live
          preview, and inside half the page that left the form 62px (#13685). */}
      <div className="grid grid-cols-1 gap-6">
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
              if (lastValues) void handlePreview(lastValues);
            }}
            onExport={handleExport}
            timezone={effectiveTimezone}
          />
        </div>
      </div>
    </div>
  );
}
