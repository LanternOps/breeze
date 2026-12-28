import { useTranslation } from 'react-i18next';
import { Clock, Globe, Shield, User, X } from 'lucide-react';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { useAuditActionFormatter } from '@/lib/auditFormat';
import { AuditCorrectionMark, useAuditCorrectionText } from './AuditCorrectionMark';
import { AuditResultChip } from './AuditResultChip';

export type AuditActionResult = 'success' | 'failure' | 'denied' | 'dispatched';

/** On an entry that a later entry corrects: that entry, and how the request ended. */
export type AuditCorrection = {
  id: string;
  outcome: 'not_saved' | 'unknown';
  part: 'request' | 'savepoint';
};

export type AuditLogEntry = {
  id: string;
  timestamp: string;
  action: string;
  resource: string;
  resourceType: string;
  /** Sent by the search answer only. */
  resourceId?: string;
  details: string;
  ipAddress: string;
  userAgent: string;
  /** Absent when the answer does not carry it; never guessed. */
  result?: AuditActionResult;
  sessionId: string;
  user: {
    /** Sent by the search answer only. */
    id?: string;
    name: string;
    email: string;
    role: string;
    department?: string;
  };
  changes: {
    before: Record<string, unknown>;
    after: Record<string, unknown>;
  };
  relatedEventId?: string;
  correction?: AuditCorrection | null;
  /** On a correcting entry: the entry it corrects. */
  corrects?: { id: string; action: string; outcome: AuditCorrection['outcome'] } | null;
  /** Sent for a correcting entry only: the stored sentence. */
  errorMessage?: string;
};

type AuditLogDetailProps = {
  entry: AuditLogEntry;
  isOpen: boolean;
  onClose: () => void;
  /** Shows the entry with this id in place of this one. */
  onOpenEntry?: (id: string) => void;
  timezone?: string;
};

const formatJson = (value: Record<string, unknown>) => JSON.stringify(value, null, 2);

const hasFields = (value: Record<string, unknown> | null | undefined): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && Object.keys(value).length > 0;

export default function AuditLogDetail({ entry, isOpen, onClose, onOpenEntry, timezone }: AuditLogDetailProps) {
  const { t } = useTranslation('admin');
  const formatAuditAction = useAuditActionFormatter();
  const correctionText = useAuditCorrectionText();
  if (!isOpen) return null;

  // #9941: no before-state is stored and only updates carry an after-state, so
  // render just the sides that hold fields instead of empty "{}" blocks.
  const before = hasFields(entry.changes?.before) ? entry.changes.before : null;
  const after = hasFields(entry.changes?.after) ? entry.changes.after : null;

  const { correction, corrects } = entry;
  const linked = correction ?? corrects;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-background/80 px-4 py-8">
      <div className="flex max-h-[calc(100vh-4rem)] w-full max-w-5xl flex-col overflow-hidden rounded-lg border bg-card shadow-xs">
        <div className="flex items-center justify-between border-b px-6 py-4">
          <div className="min-w-0">
            <h2 className="text-lg font-semibold">{t('audit.auditLogDetail.title')}</h2>
            <p className="truncate text-sm text-muted-foreground">
              {t('audit.auditLogDetail.subtitle', {
                action: formatAuditAction(entry.action),
                resource: entry.resource,
              })}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md border text-muted-foreground transition hover:text-foreground"
            aria-label={t('audit.auditLogDetail.close')}
          >
            <X className="h-4 w-4" />
          </button>
        </div>
        <div className="grid flex-1 gap-6 overflow-y-auto p-6 lg:grid-cols-[minmax(0,1.2fr)_minmax(0,0.8fr)]">
          <div className="min-w-0 space-y-6">
            {linked && (
              <div data-testid="audit-detail-correction" className="rounded-lg border border-warning/30 bg-background p-4">
                <AuditCorrectionMark outcome={linked.outcome} />
                {corrects && !correction && (
                  <p className="mt-3 text-sm font-medium">
                    {t('audit.correction.correctsAction', { action: formatAuditAction(corrects.action) })}
                  </p>
                )}
                <p className="mt-3 wrap-break-word text-sm text-muted-foreground">
                  {correction ? correctionText.sentence(correction) : entry.errorMessage}
                </p>
                {onOpenEntry && (
                  <button
                    type="button"
                    data-testid="audit-detail-linked-entry"
                    onClick={() => onOpenEntry(linked.id)}
                    className="mt-3 text-sm font-semibold text-primary hover:underline"
                  >
                    {correction ? t('audit.correction.showCorrecting') : t('audit.correction.showCorrected')}
                  </button>
                )}
              </div>
            )}
            <div className="rounded-lg border bg-background p-4">
              <div className="flex items-center gap-2 text-sm font-semibold">
                <Clock className="h-4 w-4 text-muted-foreground" />
                {t('audit.auditLogDetail.activitySummary')}
              </div>
              <div className="mt-3 space-y-2 text-sm text-muted-foreground">
                <p>
                  <span className="font-medium text-foreground">{t('audit.auditLogDetail.fields.timestamp')}</span>{' '}
                  {formatDateTime(entry.timestamp, { timeZone: timezone })}
                </p>
                <p>
                  <span className="font-medium text-foreground">{t('audit.auditLogDetail.fields.action')}</span>{' '}
                  {formatAuditAction(entry.action)}{' '}
                  <code className="font-mono text-xs text-muted-foreground">({entry.action})</code>
                </p>
                <p data-testid="audit-detail-result">
                  <span className="font-medium text-foreground">{t('audit.auditLogDetail.fields.result')}</span>{' '}
                  <AuditResultChip result={entry.result} />
                </p>
                <p>
                  <span className="font-medium text-foreground">{t('audit.auditLogDetail.fields.resource')}</span> {entry.resource}{' '}
                  <span className="text-xs text-muted-foreground">({entry.resourceType})</span>
                </p>
                <p>
                  <span className="font-medium text-foreground">{t('audit.auditLogDetail.fields.details')}</span> {entry.details}
                </p>
              </div>
            </div>

            <div className="rounded-lg border bg-background p-4">
              <div className="flex items-center gap-2 text-sm font-semibold">
                <Shield className="h-4 w-4 text-muted-foreground" />
                {t('audit.auditLogDetail.changesSnapshot')}
              </div>
              {before || after ? (
                <div className={`mt-4 grid gap-4${before && after ? ' lg:grid-cols-2' : ''}`}>
                  {before && (
                    <div>
                      <p className="text-xs font-semibold uppercase text-muted-foreground">{t('audit.auditLogDetail.before')}</p>
                      <pre
                        data-testid="audit-detail-before"
                        className="mt-2 max-h-64 overflow-auto rounded-md bg-muted/50 p-3 text-xs text-muted-foreground"
                      >
                        {formatJson(before)}
                      </pre>
                    </div>
                  )}
                  {after && (
                    <div>
                      <p className="text-xs font-semibold uppercase text-muted-foreground">{t('audit.auditLogDetail.after')}</p>
                      <pre
                        data-testid="audit-detail-after"
                        className="mt-2 max-h-64 overflow-auto rounded-md bg-muted/50 p-3 text-xs text-muted-foreground"
                      >
                        {formatJson(after)}
                      </pre>
                    </div>
                  )}
                </div>
              ) : (
                <p data-testid="audit-detail-no-changes" className="mt-3 text-sm text-muted-foreground">
                  {t('audit.auditLogDetail.noFieldChanges')}
                </p>
              )}
            </div>
          </div>

          <div className="min-w-0 space-y-6">
            <div className="rounded-lg border bg-background p-4">
              <div className="flex items-center gap-2 text-sm font-semibold">
                <User className="h-4 w-4 text-muted-foreground" />
                {t('audit.auditLogDetail.userInfo')}
              </div>
              <div className="mt-4 space-y-2 text-sm text-muted-foreground">
                <p className="wrap-break-word text-base font-semibold text-foreground">{entry.user.name}</p>
                <p className="break-all">{entry.user.email}</p>
                {[entry.user.role, entry.user.department].filter(Boolean).length > 0 && (
                  <p className="wrap-break-word">
                    {[entry.user.role, entry.user.department].filter(Boolean).join(' - ')}
                  </p>
                )}
              </div>
            </div>

            <div className="rounded-lg border bg-background p-4">
              <div className="flex items-center gap-2 text-sm font-semibold">
                <Globe className="h-4 w-4 text-muted-foreground" />
                {t('audit.auditLogDetail.requestMetadata')}
              </div>
              <div className="mt-4 space-y-2 text-sm text-muted-foreground">
                <p className="break-all">
                  <span className="font-medium text-foreground">{t('audit.auditLogDetail.fields.ip')}</span>{' '}
                  {entry.ipAddress && entry.ipAddress.trim() ? entry.ipAddress : '-'}
                </p>
                <p className="break-all">
                  <span className="font-medium text-foreground">{t('audit.auditLogDetail.fields.userAgent')}</span>{' '}
                  {entry.userAgent || '-'}
                </p>
                <p className="break-all">
                  <span className="font-medium text-foreground">{t('audit.auditLogDetail.fields.session')}</span>{' '}
                  {entry.sessionId || '-'}
                </p>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
