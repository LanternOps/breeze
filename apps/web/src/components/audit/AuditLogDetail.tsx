import { useTranslation } from 'react-i18next';
import { Clock, Globe, Shield, User } from 'lucide-react';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { useAuditActionFormatter } from '@/lib/auditFormat';
import { useAuditResourceTypeFormatter } from '@/lib/auditResourceType';
import { usePermissions } from '@/lib/permissions';
import { UserLink } from '../remote/UserLink';
import { Drawer } from '../shared/Drawer';
import { EntityLink } from '../shared/EntityLink';
import { AuditCorrectionMark, useAuditCorrectionText } from './AuditCorrectionMark';
import { AuditOrganization } from './AuditOrganization';
import { AuditResultChip } from './AuditResultChip';
import { auditResourceLink } from './auditResourceLink';

export type AuditActionResult = 'success' | 'failure' | 'denied' | 'dispatched';

/** On an entry that a later entry corrects: that entry, and how the request ended. */
export type AuditCorrection = {
  id: string;
  outcome: 'not_saved' | 'unknown';
  part: 'request' | 'savepoint';
};

export type AuditLogEntry = {
  id: string;
  /** Null on an entry without an organization; absent when the answer does not say whose it is. */
  orgId?: string | null;
  /** Beside a null `orgId`: of the whole partner, or of the platform itself. An older server does not say. */
  scope?: 'partner' | 'platform';
  timestamp: string;
  action: string;
  resource: string;
  resourceType: string;
  /** Absent when the entry does not record it. */
  resourceId?: string;
  details: string;
  ipAddress: string;
  userAgent: string;
  /** Absent when the answer does not carry it; never guessed. */
  result?: AuditActionResult;
  sessionId: string;
  user: {
    /** The actor's: a person's only beside the role `user`. */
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

/**
 * The actor's name. Only a person has a row in Settings, Users (an agent or a key has an
 * id as well), and only one of `linkableUsers` stands in the list there.
 */
export function AuditActorName({ user, linkableUsers }: { user: AuditLogEntry['user']; linkableUsers: ReadonlySet<string> }) {
  return <UserLink id={user.role === 'user' && user.id && linkableUsers.has(user.id) ? user.id : null} name={user.name} />;
}

/** The name of what the entry is about. A row without one carries its type in place of it. */
const resourceWords = (entry: AuditLogEntry, formatResourceType: (type: string) => string): string =>
  entry.resource === entry.resourceType ? formatResourceType(entry.resourceType) : entry.resource;

/** What the entry is about, as a link where that has a page which the person may open. */
export function AuditResourceName({ entry }: { entry: AuditLogEntry }) {
  const { can } = usePermissions();
  const formatResourceType = useAuditResourceTypeFormatter();
  const link = auditResourceLink(entry, can);
  const name = resourceWords(entry, formatResourceType);
  return link
    ? <EntityLink {...link} name={name} className="font-medium" />
    : <span className="font-medium text-foreground">{name}</span>;
}

/** A link cuts a long name after one line; the details have room for all of it. */
const WHOLE_LINK = '[&_a>span]:line-clamp-none [&_a>span]:whitespace-normal [&_a>span]:wrap-anywhere [&_a>span]:[word-break:normal]';

type AuditLogDetailProps = {
  entry: AuditLogEntry;
  /** The people whose name can be a link (`useLinkableUsers`). */
  linkableUsers: ReadonlySet<string>;
  isOpen: boolean;
  onClose: () => void;
  /** Shows the entry with this id in place of this one. */
  onOpenEntry?: (id: string) => void;
  timezone?: string;
};

const formatJson = (value: Record<string, unknown>) => JSON.stringify(value, null, 2);

const hasFields = (value: Record<string, unknown> | null | undefined): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && Object.keys(value).length > 0;

export default function AuditLogDetail({ entry, linkableUsers, isOpen, onClose, onOpenEntry, timezone }: AuditLogDetailProps) {
  const { t } = useTranslation('admin');
  const formatAuditAction = useAuditActionFormatter();
  const formatResourceType = useAuditResourceTypeFormatter();
  const correctionText = useAuditCorrectionText();

  // #9941: no before-state is stored and only updates carry an after-state, so
  // render just the sides that hold fields instead of empty "{}" blocks.
  const before = hasFields(entry.changes?.before) ? entry.changes.before : null;
  const after = hasFields(entry.changes?.after) ? entry.changes.after : null;

  const { correction, corrects } = entry;
  const linked = correction ?? corrects;

  return (
    <Drawer open={isOpen} onClose={onClose} title={t('audit.auditLogDetail.title')} width="max-w-2xl" dataTestId="audit-detail">
      <div className="min-h-0 flex-1 space-y-6 overflow-y-auto p-5">
        <p data-testid="audit-detail-subtitle" className="wrap-break-word text-sm text-muted-foreground">
          {t('audit.auditLogDetail.subtitle', {
            action: formatAuditAction(entry.action),
            resource: resourceWords(entry, formatResourceType),
          })}
        </p>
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
            {entry.orgId !== undefined && (
              <p data-testid="audit-detail-organization" className="wrap-break-word">
                <span className="font-medium text-foreground">{t('audit.auditLogDetail.fields.organization')}</span>{' '}
                <AuditOrganization orgId={entry.orgId} scope={entry.scope} />
              </p>
            )}
            <p className="wrap-anywhere">
              <span className="font-medium text-foreground">{t('audit.auditLogDetail.fields.action')}</span>{' '}
              {formatAuditAction(entry.action)}{' '}
              <code className="font-mono text-xs text-muted-foreground">({entry.action})</code>
            </p>
            <p data-testid="audit-detail-result">
              <span className="font-medium text-foreground">{t('audit.auditLogDetail.fields.result')}</span>{' '}
              {/* The stored `failure` of a correcting entry is about the entry it corrects. */}
              {corrects ? correctionText.label(corrects.outcome) : <AuditResultChip result={entry.result} />}
            </p>
            <p data-testid="audit-detail-resource" className={`wrap-break-word ${WHOLE_LINK}`}>
              <span className="font-medium text-foreground">{t('audit.auditLogDetail.fields.resource')}</span>{' '}
              <AuditResourceName entry={entry} />{' '}
              <span className="text-xs text-muted-foreground">({entry.resourceType})</span>
            </p>
            <p className="wrap-anywhere">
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
            <div className={`mt-4 grid gap-4${before && after ? ' sm:grid-cols-2' : ''}`}>
              {before && (
                <div className="min-w-0">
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
                <div className="min-w-0">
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

        <div className="rounded-lg border bg-background p-4">
          <div className="flex items-center gap-2 text-sm font-semibold">
            <User className="h-4 w-4 text-muted-foreground" />
            {t('audit.auditLogDetail.userInfo')}
          </div>
          <div className="mt-4 space-y-2 text-sm text-muted-foreground">
            <p className={`wrap-break-word text-base font-semibold text-foreground ${WHOLE_LINK}`}>
              <AuditActorName user={entry.user} linkableUsers={linkableUsers} />
            </p>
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
    </Drawer>
  );
}
