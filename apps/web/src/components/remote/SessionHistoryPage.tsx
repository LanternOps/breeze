import { useState, useCallback } from 'react';
import { History, X } from 'lucide-react';
import SessionHistory, { normalizeRemoteSession, type RemoteSession, type RemoteSessionApi } from './SessionHistory';
import { fetchWithAuth } from '@/stores/auth';
import { navigateTo } from '@/lib/navigation';
import { getSafeHttpHref } from '@/lib/safeHref';
import { formatDateTime as formatUserDateTime } from '@/lib/dateTimeFormat';
import { formatNumber } from '@/lib/i18n/format';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { toCsv } from '@/lib/csvExport';
import { endReasonLabelKey } from './sessionEndReason';
import FeatureGate from '../shared/FeatureGate';
import MaturityBadge from '../shared/MaturityBadge';

type SessionHistoryPageProps = {
  limit?: number;
};

/** The recording link, shown only while the server previews session_recording. `href` is already sanitised. */
function RecordingSection({ href }: { href: string }) {
  const { t } = useTranslation('remote');
  return (
    <FeatureGate feature="session_recording">
      <div>
        <h4 className="text-sm font-semibold text-muted-foreground uppercase tracking-wide mb-3">
          {t('sessionHistoryPage.sections.recording')}{' '}
          <MaturityBadge feature="session_recording" />
        </h4>
        <a
          href={href}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-2 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90"
        >
          {t('sessionHistoryPage.viewRecording')}
        </a>
      </div>
    </FeatureGate>
  );
}

export default function SessionHistoryPage({ limit }: SessionHistoryPageProps) {
  const { t } = useTranslation('remote');
  const [selectedSession, setSelectedSession] = useState<RemoteSession | null>(null);

  const handleViewDetails = useCallback((session: RemoteSession) => {
    setSelectedSession(session);
  }, []);

  const handleExport = useCallback(async () => {
    try {
      const sessions: RemoteSession[] = [];
      const pageSize = 100;
      let page = 1;
      let total = Number.POSITIVE_INFINITY;

      while (sessions.length < total) {
        const response = await fetchWithAuth(`/remote/sessions/history?limit=${pageSize}&page=${page}`);

        if (!response.ok) {
          throw new Error(t('sessionHistoryPage.errors.exportFetch'));
        }

        const data = await response.json();
        const batch = (data.data ?? []).map((session: RemoteSessionApi) => normalizeRemoteSession(session));
        sessions.push(...batch);

        if (typeof data.pagination?.total === 'number') {
          total = data.pagination.total;
        } else {
          total = sessions.length;
        }

        if (batch.length === 0) {
          break;
        }

        page += 1;
      }

      // Create CSV content
      const csvHeaders = ['ID', 'Device', 'User', 'Type', 'Status', 'End Reason', 'Started', 'Ended', 'Duration (s)', 'Bytes Transferred'];
      const rows = sessions.map((s: RemoteSession) => [
        s.id,
        s.deviceHostname,
        s.userName,
        s.type,
        s.status,
        s.endReason ?? '',
        s.startedAt || s.createdAt,
        s.endedAt || '',
        s.durationSeconds || '',
        s.bytesTransferred || ''
      ]);

      // Neutralize spreadsheet-formula injection from agent-supplied fields
      // (deviceHostname/userName) before quoting.
      const csvContent = toCsv(csvHeaders, rows);

      // Download CSV
      const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
      const link = document.createElement('a');
      const url = URL.createObjectURL(blob);
      link.setAttribute('href', url);
      link.setAttribute('download', `session-history-${new Date().toISOString().split('T')[0]}.csv`);
      link.style.visibility = 'hidden';
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
    } catch (error) {
      console.error('Export failed:', error);
    }
  }, [t]);

  const formatDateTime = (dateString?: string) => {
    if (!dateString) return '-';
    return formatUserDateTime(dateString);
  };

  const formatDuration = (seconds?: number) => {
    if (!seconds) return '-';
    if (seconds < 60) return `${seconds}s`;
    if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
    const hours = Math.floor(seconds / 3600);
    const mins = Math.floor((seconds % 3600) / 60);
    return `${hours}h ${mins}m`;
  };

  const formatBytes = (bytes?: number) => {
    if (!bytes) return '-';
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${formatNumber(bytes / 1024, { minimumFractionDigits: 1, maximumFractionDigits: 1 })} KB`;
    if (bytes < 1024 * 1024 * 1024) return `${formatNumber(bytes / (1024 * 1024), { minimumFractionDigits: 1, maximumFractionDigits: 1 })} MB`;
    return `${formatNumber(bytes / (1024 * 1024 * 1024), { minimumFractionDigits: 2, maximumFractionDigits: 2 })} GB`;
  };

  const safeRecordingUrl = getSafeHttpHref(selectedSession?.recordingUrl);

  return (
    <div className="space-y-6">
      <div className="flex items-center gap-4">
        <div className="flex h-12 w-12 items-center justify-center rounded-lg bg-muted">
          <History className="h-6 w-6 text-muted-foreground" />
        </div>
        <div>
          <h1 className="text-xl font-semibold tracking-tight">{t('sessionHistoryPage.title')}</h1>
          <p className="text-muted-foreground">{t('sessionHistoryPage.subtitle')}</p>
        </div>
      </div>

      <SessionHistory
        onViewDetails={handleViewDetails}
        onExport={handleExport}
        limit={limit}
      />

      {/* Session Details Modal */}
      {selectedSession && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50">
          <div className="w-full max-w-2xl max-h-[90vh] overflow-auto rounded-lg border bg-card shadow-lg">
            <div className="flex items-center justify-between border-b p-4">
              <h3 className="text-lg font-semibold">{t('sessionHistoryPage.detailsTitle')}</h3>
              <button
                type="button"
                onClick={() => setSelectedSession(null)}
                className="flex h-8 w-8 items-center justify-center rounded-md hover:bg-muted"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="p-6 space-y-6">
              {/* Session Info */}
              <div>
                <h4 className="text-sm font-semibold text-muted-foreground uppercase tracking-wide mb-3">
                  {t('sessionHistoryPage.sections.sessionInformation')}
                </h4>
                <dl className="grid gap-3 sm:grid-cols-2">
                  <div>
                    <dt className="text-sm text-muted-foreground">{t('sessionHistoryPage.fields.sessionId')}</dt>
                    <dd className="font-mono text-sm">{selectedSession.id}</dd>
                  </div>
                  <div>
                    <dt className="text-sm text-muted-foreground">{t('common:labels.type')}</dt>
                    <dd className="text-sm capitalize">{selectedSession.type.replace('_', ' ')}</dd>
                  </div>
                  <div>
                    <dt className="text-sm text-muted-foreground">{t('common:labels.status')}</dt>
                    <dd className="text-sm capitalize">
                      {selectedSession.status}
                      {endReasonLabelKey(selectedSession.endReason) && (
                        <span className="ml-2 normal-case text-xs text-muted-foreground" data-testid="session-detail-end-reason">
                          {t(/* i18n-dynamic */ endReasonLabelKey(selectedSession.endReason)!)}
                        </span>
                      )}
                      {selectedSession.terminationPhase === 'pending' && (
                        <span className="ml-2 normal-case text-xs text-warning">
                          {t('sessionHistoryPage.teardownPending')}
                        </span>
                      )}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-sm text-muted-foreground">{t('sessionHistoryPage.fields.duration')}</dt>
                    <dd className="text-sm">{formatDuration(selectedSession.durationSeconds)}</dd>
                  </div>
                  {selectedSession.errorMessage && (
                    <div className="sm:col-span-2">
                      <dt className="text-sm text-muted-foreground">{t('sessionHistoryPage.fields.error')}</dt>
                      <dd className="text-sm break-words" data-testid="session-detail-error">{selectedSession.errorMessage}</dd>
                    </div>
                  )}
                </dl>
              </div>

              {/* Device Info */}
              <div>
                <h4 className="text-sm font-semibold text-muted-foreground uppercase tracking-wide mb-3">
                  {t('common:labels.device')}
                </h4>
                <dl className="grid gap-3 sm:grid-cols-2">
                  <div>
                    <dt className="text-sm text-muted-foreground">{t('sessionHistoryPage.fields.hostname')}</dt>
                    <dd className="text-sm font-medium">{selectedSession.deviceHostname}</dd>
                  </div>
                  <div>
                    <dt className="text-sm text-muted-foreground">{t('sessionHistoryPage.fields.os')}</dt>
                    <dd className="text-sm capitalize">{selectedSession.deviceOsType}</dd>
                  </div>
                  <div>
                    <dt className="text-sm text-muted-foreground">{t('sessionHistoryPage.fields.deviceId')}</dt>
                    <dd className="font-mono text-xs">{selectedSession.deviceId}</dd>
                  </div>
                </dl>
              </div>

              {/* User Info */}
              <div>
                <h4 className="text-sm font-semibold text-muted-foreground uppercase tracking-wide mb-3">
                  {t('common:labels.user')}
                </h4>
                <dl className="grid gap-3 sm:grid-cols-2">
                  <div>
                    <dt className="text-sm text-muted-foreground">{t('common:labels.name')}</dt>
                    <dd className="text-sm font-medium">{selectedSession.userName}</dd>
                  </div>
                  <div>
                    <dt className="text-sm text-muted-foreground">{t('sessionHistoryPage.fields.email')}</dt>
                    <dd className="text-sm">{selectedSession.userEmail}</dd>
                  </div>
                  <div>
                    <dt className="text-sm text-muted-foreground">{t('sessionHistoryPage.fields.userId')}</dt>
                    <dd className="font-mono text-xs">{selectedSession.userId}</dd>
                  </div>
                </dl>
              </div>

              {/* Timeline */}
              <div>
                <h4 className="text-sm font-semibold text-muted-foreground uppercase tracking-wide mb-3">
                  {t('sessionHistoryPage.sections.timeline')}
                </h4>
                <dl className="grid gap-3 sm:grid-cols-2">
                  <div>
                    <dt className="text-sm text-muted-foreground">{t('common:labels.createdAt')}</dt>
                    <dd className="text-sm">{formatDateTime(selectedSession.createdAt)}</dd>
                  </div>
                  <div>
                    <dt className="text-sm text-muted-foreground">{t('sessionHistoryPage.fields.started')}</dt>
                    <dd className="text-sm">{formatDateTime(selectedSession.startedAt)}</dd>
                  </div>
                  <div>
                    <dt className="text-sm text-muted-foreground">{t('sessionHistoryPage.fields.ended')}</dt>
                    <dd className="text-sm">{formatDateTime(selectedSession.endedAt)}</dd>
                  </div>
                  <div>
                    <dt className="text-sm text-muted-foreground">{t('sessionHistoryPage.fields.dataTransferred')}</dt>
                    <dd className="text-sm">{formatBytes(selectedSession.bytesTransferred)}</dd>
                  </div>
                </dl>
              </div>

              {/* Recording: a hidden feature (session_recording) */}
              {safeRecordingUrl && <RecordingSection href={safeRecordingUrl} />}
            </div>

            <div className="flex justify-end gap-3 border-t p-4">
              <button
                type="button"
                onClick={() => {
                  // Navigate to device page
                  void navigateTo(`/devices/${selectedSession.deviceId}`);
                }}
                className="rounded-md border px-4 py-2 text-sm font-medium hover:bg-muted"
              >
                {t('sessionHistoryPage.viewDevice')}
              </button>
              <button
                type="button"
                onClick={() => setSelectedSession(null)}
                className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90"
              >
                {t('common:actions.close')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
