import { useTranslation } from 'react-i18next';
import { formatDateTime } from '@/lib/dateTimeFormat';
import type { EndpointMessageDetail, EndpointMessageDeliveryStatus } from '@/lib/endpointMessages';
import { DeviceCell } from '@/components/shared/list';
import { deviceDisplayLabel } from '@/lib/deviceDisplayLabel';
import { OrgName, useOrgName } from '../scripts/ScriptScope';
import { RetractBadge, SeverityBadge, StatusSummary } from './messageBadges';
import { useMessageErrorText } from './useMessageErrorText';

export interface EndpointMessageDetailViewProps {
  detail: EndpointMessageDetail;
  /** Name its organization: more than one is in view. */
  showOrg?: boolean;
  canSend: boolean;
  busy: boolean;
  onRetract: () => void;
  onResend: () => void;
}

const RESENDABLE: EndpointMessageDeliveryStatus[] = ['failed', 'expired'];

const fmt = (iso: string | null) => (iso ? formatDateTime(iso) : null);

export default function EndpointMessageDetailView({ detail, showOrg = false, canSend, busy, onRetract, onResend }: EndpointMessageDetailViewProps) {
  const { t } = useTranslation('devices');
  const errorText = useMessageErrorText();
  const reason = (code: string) => {
    // The shared sentence speaks to the sender; the reader may be somebody else.
    if (code === 'no_permission') return t('endpointMessages.history.notPermitted');
    return errorText(code) ?? t('endpointMessages.errors.undelivered');
  };
  const orgName = useOrgName(showOrg ? detail.orgId : null);
  const retracted = detail.retractedAt !== null;
  const resendCount = detail.deliveries.filter((d) => RESENDABLE.includes(d.status)).length;
  const showRetract = canSend && !retracted;
  const showResend = canSend && !retracted && !detail.bodyPurged && resendCount > 0;

  return (
    <div className="space-y-4" data-testid="endpoint-message-detail">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <h2 className="truncate text-lg font-semibold">{detail.title ?? t('endpointMessages.history.purgedListTitle')}</h2>
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            {orgName && <span className="min-w-0 break-words text-foreground"><OrgName orgId={detail.orgId} name={orgName} /></span>}
            <SeverityBadge severity={detail.severity} />
            <span>{t('endpointMessages.history.fields.sent')}: {fmt(detail.createdAt)}</span>
            <span>{t('endpointMessages.history.fields.expires')}: {fmt(detail.expiresAt)}</span>
            {detail.requiresAck && <span>{t('endpointMessages.history.fields.requiresAck')}</span>}
            <RetractBadge message={detail} />
          </div>
          <StatusSummary message={detail} />
        </div>
        <div className="flex gap-2">
          {showResend && (
            <button
              type="button"
              data-testid="endpoint-message-resend"
              disabled={busy}
              onClick={onResend}
              className="h-9 rounded-md border px-3 text-sm font-medium hover:bg-muted disabled:opacity-50"
            >
              {busy ? t('endpointMessages.history.actions.resending') : t('endpointMessages.history.actions.resend')}
            </button>
          )}
          {showRetract && (
            <button
              type="button"
              data-testid="endpoint-message-retract"
              disabled={busy}
              onClick={onRetract}
              className="h-9 rounded-md border border-destructive/40 px-3 text-sm font-medium text-destructive hover:bg-destructive/10 disabled:opacity-50"
            >
              {t('endpointMessages.history.actions.retract')}
            </button>
          )}
        </div>
      </div>

      {detail.bodyPurged || detail.body === null ? (
        <div className="rounded-md border bg-muted/40 px-4 py-3 text-sm" data-testid="endpoint-message-purged">
          <p className="font-medium">{t('endpointMessages.history.purgedTitle')}</p>
          <p className="text-muted-foreground">{t('endpointMessages.history.purgedBody')}</p>
        </div>
      ) : (
        <div>
          <h3 className="mb-1 text-sm font-semibold">{t('endpointMessages.history.fields.body')}</h3>
          <p className="whitespace-pre-wrap rounded-md border bg-background px-4 py-3 text-sm" data-testid="endpoint-message-body">{detail.body}</p>
        </div>
      )}

      <div>
        <h3 className="mb-1 text-sm font-semibold">{t('endpointMessages.history.fields.deliveries')}</h3>
        <div className="overflow-x-auto rounded-md border">
          <table className="w-full text-left text-sm">
            <thead className="bg-muted/50 text-xs text-muted-foreground">
              <tr>
                <th className="px-3 py-2 font-medium">{t('endpointMessages.history.fields.host')}</th>
                <th className="px-3 py-2 font-medium">{t('endpointMessages.history.fields.status')}</th>
                <th className="px-3 py-2 font-medium">{t('endpointMessages.history.fields.surface')}</th>
                <th className="px-3 py-2 font-medium">{t('endpointMessages.history.fields.error')}</th>
                <th className="px-3 py-2 font-medium">{t('endpointMessages.history.fields.delivered')}</th>
                <th className="px-3 py-2 font-medium">{t('endpointMessages.history.fields.receipts')}</th>
              </tr>
            </thead>
            <tbody className="divide-y">
              {detail.deliveries.map((d) => {
                // The delivery is marked retracted when it was asked; the device answers later.
                const openRetract = d.status === 'retracted' && d.retractState !== 'confirmed' ? d.retractState ?? 'unknown' : null;
                const times: Array<[string, string | null]> = [
                  [t('endpointMessages.history.fields.delivered'), fmt(d.deliveredAt)],
                  [t('endpointMessages.history.fields.displayed'), fmt(d.displayedAt)],
                  [t('endpointMessages.history.fields.acknowledged'), fmt(d.acknowledgedAt)],
                  [t('endpointMessages.history.fields.dismissed'), fmt(d.dismissedAt)],
                  [openRetract ? t('endpointMessages.history.badgeRetractRequested') : t('endpointMessages.history.fields.retracted'), fmt(d.retractedAt)],
                ];
                return (
                  <tr key={d.id} data-testid={`endpoint-delivery-row-${d.id}`} className="align-top">
                    <td className="px-3 py-2 font-medium">
                      <DeviceCell device={{ id: d.deviceId, name: deviceDisplayLabel(d.displayName, d.hostname, d.deviceId), hostname: d.hostname }} showOrg={false} />
                    </td>
                    <td className="px-3 py-2">
                      {openRetract
                        ? t(/* i18n-dynamic */ `endpointMessages.history.retractStates.${openRetract}`)
                        : t(/* i18n-dynamic */ `endpointMessages.history.statuses.${d.status}`)}
                    </td>
                    <td className="px-3 py-2">{d.surface ? (d.surface === 'assist' ? t('endpointMessages.history.surface.assist') : t('endpointMessages.history.surface.native')) : '-'}</td>
                    {openRetract === 'failed' ? (
                      <td className="px-3 py-2 text-xs">{t('endpointMessages.history.retractStates.failedHint')}</td>
                    ) : (
                      <td className="px-3 py-2 text-xs">
                        {d.errorCode ? reason(d.errorCode) : '-'}
                      </td>
                    )}
                    <td className="px-3 py-2 text-xs text-muted-foreground">
                      {times.filter(([, v]) => v).map(([label, v]) => (
                        <div key={label}>{label}: {v}</div>
                      ))}
                    </td>
                    <td className="px-3 py-2 text-xs">
                      {d.receipts.length === 0 ? (
                        <span className="text-muted-foreground">{t('endpointMessages.history.fields.noReceipts')}</span>
                      ) : (
                        d.receipts.map((r, i) => (
                          <div key={`${r.eventType}-${r.occurredAt}-${i}`}>
                            {r.sessionUsername ?? '-'} · {t(/* i18n-dynamic */ `endpointMessages.history.receiptEvents.${r.eventType}`)} · {fmt(r.occurredAt)}
                          </div>
                        ))
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
