import { useState, useCallback, useEffect, useId } from 'react';
import { Dialog } from '../shared/Dialog';
import { History, X } from 'lucide-react';
import SessionHistory, { normalizeRemoteSession, sessionStatusConfig, sessionTypeConfig, type RemoteSession, type RemoteSessionApi } from './SessionHistory';
import { fetchWithAuth } from '@/stores/auth';
import { navigateTo } from '@/lib/navigation';
import { parseHashGrammar, writeHashKeys } from '@/lib/hashParams';
import { replaceUrl } from '@/lib/replaceUrl';
import { useHashState } from '@/lib/useHashState';
import { getSafeHttpHref } from '@/lib/safeHref';
import { formatDateTime as formatUserDateTime } from '@/lib/dateTimeFormat';
import { formatNumber } from '@/lib/i18n/format';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { toCsv } from '@/lib/csvExport';
import { EntityLink } from '../shared/EntityLink';
import { loadErrorFromThrown, readBody } from '../shared/states';
import { showToast } from '../shared/Toast';
import { UserLink } from './UserLink';
import { endReasonLabelKey } from './sessionEndReason';
import FeatureGate from '../shared/FeatureGate';
import MaturityBadge from '../shared/MaturityBadge';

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

/** The open session in the address, beside the keys of the list. */
function writeOpenSession(id: string | null): void {
  const hash = writeHashKeys(window.location.hash, { session: id ? [id] : null }, []);
  replaceUrl(window.location.pathname + window.location.search + hash);
}

const EXPORT_PAGE_SIZE = 100;

/**
 * Every session the filters match, page by page. A first page that fails is
 * thrown. When a later one fails or comes back empty, what was read so far is
 * returned, and `total` tells the caller that it is only a part.
 */
async function readAllSessions(query: URLSearchParams): Promise<{ sessions: RemoteSession[]; total: number }> {
  // By id: a session that ends meanwhile moves the others on to the next page.
  const sessions = new Map<string, RemoteSession>();
  let total = Number.POSITIVE_INFINITY;

  for (let page = 1; sessions.size < total; page += 1) {
    const params = new URLSearchParams(query);
    params.set('limit', String(EXPORT_PAGE_SIZE));
    params.set('page', String(page));
    let batch: RemoteSessionApi[];
    try {
      const response = await fetchWithAuth(`/remote/sessions/history?${params.toString()}`);
      const body = await readBody<{ data?: RemoteSessionApi[]; pagination?: { total?: number } }>(response);
      if (!Array.isArray(body.data) || typeof body.pagination?.total !== 'number') {
        throw new Error('unexpected answer for the session history');
      }
      batch = body.data;
      total = body.pagination.total;
    } catch (error) {
      if (page === 1 || loadErrorFromThrown(error) === null) throw error;
      console.error('Export stopped early:', error);
      break;
    }
    if (batch.length === 0) break;
    for (const session of batch) sessions.set(session.id, normalizeRemoteSession(session));
  }

  return { sessions: [...sessions.values()], total };
}

export default function SessionHistoryPage() {
  const { t } = useTranslation('remote');
  const detailsHeadingId = useId();
  const [exporting, setExporting] = useState(false);
  const [openId, setOpenId] = useHashState<string | null>(null, (hash) => parseHashGrammar(hash, []).params.session?.[0] ?? null);
  const [session, setSession] = useState<RemoteSession | null>(null);
  const selectedSession = session?.id === openId ? session : null;

  const handleViewDetails = useCallback((next: RemoteSession) => {
    setSession(next);
    setOpenId(next.id);
    writeOpenSession(next.id);
  }, [setOpenId]);
  const closeDetails = useCallback(() => {
    setOpenId(null);
    writeOpenSession(null);
  }, [setOpenId]);

  // A link names a session that need not be on the page of the list it opens.
  const missing = openId !== null && session?.id !== openId;
  useEffect(() => {
    if (!missing) return;
    let current = true;
    const load = async () => {
      // The session may belong to another organization than the one selected in the header.
      const response = await fetchWithAuth(`/remote/sessions/history?${new URLSearchParams({ sessionId: openId! })}`, { skipOrgIdInjection: true });
      const body = await readBody<{ data?: RemoteSessionApi[] }>(response);
      if (!current) return;
      if (!body.data?.[0]) throw new Error('the session is not in the history');
      setSession(normalizeRemoteSession(body.data[0]));
    };
    load().catch((error: unknown) => {
      if (!current || !loadErrorFromThrown(error)) return; // the session ended: the auth redirect handles it
      console.error('Opening the linked session failed:', error);
      showToast({ type: 'error', message: t('sessionHistoryPage.errors.openLinked') });
      closeDetails();
    });
    return () => { current = false; };
  }, [missing, openId, closeDetails, t]);

  const handleExport = useCallback(async (query: URLSearchParams) => {
    setExporting(true);
    try {
      const { sessions, total } = await readAllSessions(query);

      // Create CSV content
      const csvHeaders = ['ID', 'Device', 'User', 'Type', 'Status', 'End Reason', 'Started', 'Ended', 'Duration (s)', 'Bytes Transferred', 'Device Display Name'];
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
        s.bytesTransferred || '',
        // Last, so that the columns people already read by position stay where they were.
        s.deviceDisplayName ?? '',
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
      URL.revokeObjectURL(url);

      if (sessions.length < total) {
        showToast({
          type: 'warning',
          message: t('sessionHistoryPage.exportPartial', { shown: formatNumber(sessions.length), total: formatNumber(total) }),
        });
      }
    } catch (error) {
      const failure = loadErrorFromThrown(error);
      if (!failure) return; // the session ended: the auth redirect handles it
      console.error('Export failed:', error);
      showToast({ type: 'error', message: failure.message ?? t('sessionHistoryPage.errors.exportFetch') });
    } finally {
      setExporting(false);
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
        onExport={(query) => void handleExport(query)}
        exporting={exporting}
      />

      {/* Session Details Modal */}
      {selectedSession && (
        <Dialog
          open
          onClose={() => closeDetails()}
          title={t('sessionHistoryPage.detailsTitle')}
          labelledBy={detailsHeadingId}
          maxWidth="2xl"
          className="max-h-[90vh] overflow-auto"
        >
            <div className="flex items-center justify-between border-b p-4">
              <h3 id={detailsHeadingId} className="text-lg font-semibold">{t('sessionHistoryPage.detailsTitle')}</h3>
              <button
                type="button"
                onClick={() => closeDetails()}
                aria-label={t('common:actions.close')}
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
                    <dd className="text-sm">{t(/* i18n-dynamic */ sessionTypeConfig[selectedSession.type].labelKey)}</dd>
                  </div>
                  <div>
                    <dt className="text-sm text-muted-foreground">{t('common:labels.status')}</dt>
                    <dd className="text-sm">
                      {t(/* i18n-dynamic */ sessionStatusConfig[selectedSession.status].labelKey)}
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
                  {typeof selectedSession.vncSeconds === 'number' && (
                    <div>
                      <dt className="text-sm text-muted-foreground">{t('sessionHistoryPage.fields.vncTime')}</dt>
                      <dd className="text-sm" data-testid="session-detail-vnc">{formatDuration(selectedSession.vncSeconds)}</dd>
                    </div>
                  )}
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
                    <dd className="text-sm font-medium">
                      <EntityLink kind="device" id={selectedSession.deviceId} name={selectedSession.deviceHostname} />
                    </dd>
                  </div>
                  {selectedSession.orgId && selectedSession.orgName && (
                    <div>
                      <dt className="text-sm text-muted-foreground">{t('common:labels.organization')}</dt>
                      <dd className="text-sm"><EntityLink kind="org" id={selectedSession.orgId} name={selectedSession.orgName} /></dd>
                    </div>
                  )}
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
                    <dd className="text-sm font-medium"><UserLink id={selectedSession.userId} name={selectedSession.userName} /></dd>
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
                onClick={() => closeDetails()}
                className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90"
              >
                {t('common:actions.close')}
              </button>
            </div>
        </Dialog>
      )}
    </div>
  );
}
