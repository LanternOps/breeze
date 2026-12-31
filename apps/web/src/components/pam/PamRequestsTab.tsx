import '@/lib/i18n';
import { useState } from 'react';
import { Inbox } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { usePermissions } from '../../lib/permissions';
import { formatDateTime } from '@/lib/dateTimeFormat';
import PamRespondModal from './PamRespondModal';
import PamRevokeModal from './PamRevokeModal';
import PamRuleModal from './PamRuleModal';
import {
  ACTIVE_STATUSES,
  type ElevationFlowType,
  type ElevationRequest,
  type ElevationStatus,
  FLOW_LABELS,
  STATUS_LABELS,
  decisionAttribution,
  requestTarget,
  requestToRuleDraft,
} from './types';
import RemediationApprovalSummary from './RemediationApprovalSummary';
import {
  EmptyState,
  FlowCell,
  Pager,
  RiskTierBadge,
  StatusBadge,
  btnOutlineClass,
  btnOutlineDestructiveClass,
  selectClass,
  tableClass,
  tableWrapClass,
  tbodyClass,
  tdClass,
  thClass,
  theadClass,
  theadRowClass,
  rowClass,
} from './ui';
import ReadFailed from '../shared/ReadFailed';
import { NoMatchState, ReadRegion } from '../shared/states';
import { useElevationRequests } from './useLiveRead';
import { DeviceCell } from '../shared/list';
import { deviceDisplayLabel } from '../../lib/deviceDisplayLabel';

const STATUS_OPTIONS: Array<ElevationStatus | ''> = [
  '',
  'pending',
  'approved',
  'auto_approved',
  'actuating',
  'denied',
  'expired',
  'revoked',
  'withdrawn',
];
const FLOW_OPTIONS: Array<ElevationFlowType | ''> = ['', 'uac_intercept', 'tech_jit_admin', 'ai_tool_action'];

/**
 * #9517: the agent reported it could not act on this request. Each known
 * category gets its own copy; an unknown code (a newer agent) falls back to
 * the generic line. The agent's diagnostic text is the row's tooltip.
 */
function deviceUnableLabel(t: TFunction, reason: string | null | undefined): string {
  switch (reason) {
    case 'helper_unavailable':
      return t('pamPamRequestsTab.table.deviceUnable.helperUnavailable', {
        defaultValue: 'Device could not act: no PAM helper available',
      });
    case 'session_unavailable':
      return t('pamPamRequestsTab.table.deviceUnable.sessionUnavailable', {
        defaultValue: "Device could not act: user's session unavailable",
      });
    case 'helper_start_failed':
      return t('pamPamRequestsTab.table.deviceUnable.helperStartFailed', {
        defaultValue: 'Device could not act: PAM helper failed to start',
      });
    default:
      return t('pamPamRequestsTab.table.deviceUnable.generic', {
        defaultValue: 'Device could not act on this request',
      });
  }
}

/** #8971: one-line reason under the badge for a request the device user withdrew. */
function withdrawReasonLabel(t: TFunction, reason: string | null | undefined): string | null {
  switch (reason) {
    case 'user_denied':
      return t('pamWithdrawReason.user_denied', { defaultValue: 'Declined by the user' });
    case 'user_timeout':
      return t('pamWithdrawReason.user_timeout', { defaultValue: 'No answer on the device' });
    case 'dialog_error':
      return t('pamWithdrawReason.dialog_error', { defaultValue: 'Prompt failed on the device' });
    default:
      return null;
  }
}

/**
 * Why an approved/auto_approved request did not take effect: the device user's
 * own decision (#8971), or Breeze could not send it in time. Any other
 * enforcement reason stays hidden.
 */
function notInEffectLabel(
  t: TFunction,
  status: string,
  reason: string | null | undefined,
): string | null {
  // Never sent: true after its time is over as well.
  if (reason === 'not_dispatched_in_time' && ['approved', 'auto_approved', 'expired', 'revoked'].includes(status)) {
    return t('pamEnforcement.notDispatchedInTime', { defaultValue: 'Not sent in time. Will not start.' });
  }
  if (status !== 'approved' && status !== 'auto_approved') return null;
  switch (reason) {
    case 'user_declined':
      return t('pamEnforcement.userDeclined', { defaultValue: 'Declined on the device' });
    case 'user_decision_pending':
      return t('pamEnforcement.userDecisionPending', { defaultValue: 'No answer on the device' });
    case 'user_decline_record_untrusted':
      return t('pamEnforcement.declineRecordUntrusted', {
        defaultValue: 'Refused: device decision record unavailable',
      });
    default:
      return null;
  }
}

/**
 * An elevation that was ended here (expired or revoked) while the device has
 * not confirmed it, so that the row does not look finished. The API says
 * whether an attempt is still made (`cleanupState`).
 */
function openCleanupLabel(t: TFunction, r: ElevationRequest): string | null {
  if (r.status !== 'expired' && r.status !== 'revoked') return null;
  switch (r.cleanupState) {
    case 'trying':
      return t('pamEnforcement.waitingForDevice', { defaultValue: 'Not confirmed by the device yet. Breeze keeps trying.' });
    case 'waiting':
      return t('pamEnforcement.waitingForOther', { defaultValue: 'Waiting for another elevation on this device to end.' });
    case 'stopped':
      return t('pamEnforcement.notConfirmed', { defaultValue: 'Not confirmed by the device.' });
    default:
      return null;
  }
}

export default function PamRequestsTab({ liveTick }: { liveTick: number }) {
  const { t } = useTranslation('security');
  const { can } = usePermissions();
  const canApprove = can('pam', 'approve');
  const canManage = can('pam', 'manage_policy');
  const [status, setStatus] = useState<ElevationStatus | ''>('pending');
  const [flowType, setFlowType] = useState<ElevationFlowType | ''>('');
  const [page, setPage] = useState(1);
  const [responding, setResponding] = useState<ElevationRequest | null>(null);
  const [revoking, setRevoking] = useState<ElevationRequest | null>(null);
  const [ruleDraft, setRuleDraft] = useState<ElevationRequest | null>(null);

  const filters = new URLSearchParams();
  if (status) filters.set('status', status);
  if (flowType) filters.set('flowType', flowType);
  const { read, totalPages } = useElevationRequests(filters.toString(), page, setPage, liveTick);
  const total = read.data?.pagination.total ?? null;
  const clearFilters = () => {
    setPage(1);
    setStatus('');
    setFlowType('');
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <label className="flex items-center gap-2 text-sm">
          <span className="font-medium text-muted-foreground">
            {t('pamPamRequestsTab.filters.status', { defaultValue: 'Status' })}
          </span>
          <select
            value={status}
            onChange={(e) => {
              setPage(1);
              setStatus(e.target.value as ElevationStatus | '');
            }}
            data-testid="pam-filter-status"
            className={selectClass}
          >
            {STATUS_OPTIONS.map((s) => (
              <option key={s || 'all'} value={s}>
                {s ? STATUS_LABELS[s] : t('pamPamRequestsTab.filters.allStatuses', { defaultValue: 'All statuses' })}
              </option>
            ))}
          </select>
        </label>
        <label className="flex items-center gap-2 text-sm">
          <span className="font-medium text-muted-foreground">
            {t('pamPamRequestsTab.filters.flow', { defaultValue: 'Flow' })}
          </span>
          <select
            value={flowType}
            onChange={(e) => {
              setPage(1);
              setFlowType(e.target.value as ElevationFlowType | '');
            }}
            data-testid="pam-filter-flow"
            className={selectClass}
          >
            {FLOW_OPTIONS.map((f) => (
              <option key={f || 'all'} value={f}>
                {f ? FLOW_LABELS[f] : t('pamPamRequestsTab.filters.allFlows', { defaultValue: 'All flows' })}
              </option>
            ))}
          </select>
        </label>
        {total !== null && (
        <span className="ml-auto text-xs tabular-nums text-muted-foreground">
          {t('pamPamRequestsTab.summary.requestCount', {
            defaultValue: '{{count}} request',
            defaultValue_plural: '{{count}} requests',
            count: total,
          })}
        </span>
        )}
      </div>

      <ReadRegion
        read={read}
        label={t('pamPamPage.tabs.requests')}
        errorTitle={t('pamPamRequestsTab.errors.load')}
        layout="rows"
        testId="pam-requests"
      >
        {({ requests }) => (
      <div className="space-y-4">
      {read.stale && (
        <ReadFailed
          variant="warning"
          message={t('pamPamRequestsTab.errors.load')}
          onRetry={read.reload}
          retrying={read.loading}
          testId="pam-requests-stale"
          retryTestId="pam-requests-stale-retry"
        />
      )}

      {requests.length === 0 && (flowType || (status && status !== 'pending')) ? (
        <NoMatchState object={t('common:stateParts.objects.elevationRequests')} onClearFilters={clearFilters} testId="pam-requests-no-match" />
      ) : requests.length === 0 ? (
        <EmptyState
          icon={Inbox}
          title={t('pamPamRequestsTab.empty.title', { defaultValue: 'No elevation requests' })}
          description={
            status === 'pending'
              ? t('pamPamRequestsTab.empty.pendingDescription', {
                  defaultValue:
                    'Nothing waiting on you. New UAC prompts, JIT admin requests, and AI tool actions queue here.',
                })
              : undefined
          }
        >
          <p className="mx-auto mt-3 max-w-md text-xs text-muted-foreground">
            {t('pamPamRequestsTab.empty.policyPrefix', {
              defaultValue: 'Not seeing expected requests? UAC capture is controlled per device by',
            })}{' '}
            <a
              href="/configuration-policies"
              className="font-medium text-foreground underline underline-offset-2 hover:text-primary"
            >
              {t('pamPamRequestsTab.empty.policyLink', {
                defaultValue: 'Configuration Policies → Privileged Access',
              })}
            </a>.
          </p>
        </EmptyState>
      ) : (
        <div className={tableWrapClass}>
          <table className={tableClass}>
            <thead className={theadClass}>
              <tr className={theadRowClass}>
                <th className={thClass}>{t('pamPamRequestsTab.table.requested', { defaultValue: 'Requested' })}</th>
                <th className={thClass}>{t('pamPamRequestsTab.table.device', { defaultValue: 'Device' })}</th>
                <th className={thClass}>{t('pamPamRequestsTab.table.user', { defaultValue: 'User' })}</th>
                <th className={thClass}>{t('pamPamRequestsTab.table.target', { defaultValue: 'Target' })}</th>
                <th className={thClass}>{t('pamPamRequestsTab.table.flow', { defaultValue: 'Flow' })}</th>
                <th className={thClass}>{t('pamPamRequestsTab.table.status', { defaultValue: 'Status' })}</th>
                <th className={thClass} />
              </tr>
            </thead>
            <tbody className={tbodyClass}>
              {requests.map((r) => {
                const canRespond = r.status === 'pending' && canApprove;
                const canRevoke = (ACTIVE_STATUSES as readonly string[]).includes(r.status) && canApprove;
                const attribution = decisionAttribution(r);
                // Policy/rule denials already name their source — the raw
                // "Blocked by…" string is then redundant.
                const showDenialReason =
                  r.decisionSource === 'human' || r.decisionSource == null;
                return (
                  <tr key={r.id} className={`${rowClass} align-top`} data-testid={`pam-request-row-${r.id}`}>
                    <td className={`${tdClass} whitespace-nowrap tabular-nums text-muted-foreground`}>
                      {formatDateTime(r.requestedAt)}
                    </td>
                    <td className={`${tdClass} font-medium`}>
                    <DeviceCell device={{ id: r.deviceId, name: deviceDisplayLabel(r.deviceDisplayName, r.deviceHostname, r.deviceId), hostname: r.deviceHostname }} showOrg={false} />
                  </td>
                    <td className={tdClass}>{r.subjectUsername}</td>
                    <td className={`${tdClass} max-w-[260px]`}>
                      <div className="flex items-center gap-1.5">
                        <span className="truncate" title={requestTarget(r)}>
                          {requestTarget(r)}
                        </span>
                        {r.flowType === 'ai_tool_action' && r.riskTier != null && (
                          <RiskTierBadge
                            tier={r.riskTier}
                            testId={`pam-risk-tier-${r.id}`}
                            title={t('pamPamRequestsTab.table.riskTierTitle', {
                              defaultValue: 'Risk tier {{tier}}',
                              tier: r.riskTier,
                            })}
                          />
                        )}
                      </div>
                      {r.reason && (
                        <div className="mt-0.5 truncate text-xs text-muted-foreground" title={r.reason}>
                          {r.reason}
                        </div>
                      )}
                      {r.remediationApproval && (
                        <RemediationApprovalSummary
                          record={r.remediationApproval}
                          request={r}
                          matchesCurrent={r.remediationApprovalMatchesCurrent ?? null}
                          compact
                        />
                      )}
                      {r.targetExecutableSigner && (
                        <div className="mt-0.5 truncate text-xs text-muted-foreground">
                          {t('pamPamRequestsTab.table.signer', {
                            defaultValue: 'Signer: {{signer}}',
                            signer: r.targetExecutableSigner,
                          })}
                        </div>
                      )}
                    </td>
                    <td className={`${tdClass} whitespace-nowrap`}>
                      <FlowCell flowType={r.flowType} />
                    </td>
                    <td className={tdClass}>
                      <StatusBadge status={r.status} />
                      {attribution && (
                        <div
                          className="mt-0.5 max-w-[180px] truncate text-xs text-muted-foreground"
                          data-testid={`pam-decided-by-${r.id}`}
                          title={attribution}
                        >
                          {attribution}
                        </div>
                      )}
                      {showDenialReason && r.denialReason && (
                        <div className="mt-0.5 max-w-[180px] truncate text-xs text-muted-foreground" title={r.denialReason}>
                          {r.denialReason}
                        </div>
                      )}
                      {r.status === 'withdrawn' && withdrawReasonLabel(t, r.withdrawnReason) && (
                        <div
                          className="mt-0.5 max-w-[180px] truncate text-xs text-muted-foreground"
                          data-testid={`pam-withdraw-reason-${r.id}`}
                          title={withdrawReasonLabel(t, r.withdrawnReason) ?? undefined}
                        >
                          {withdrawReasonLabel(t, r.withdrawnReason)}
                        </div>
                      )}
                      {notInEffectLabel(t, r.status, r.enforcementReason) && (
                        <div
                          className="mt-0.5 max-w-[180px] truncate text-xs text-destructive"
                          data-testid={`pam-enforcement-reason-${r.id}`}
                          title={notInEffectLabel(t, r.status, r.enforcementReason) ?? undefined}
                        >
                          {notInEffectLabel(t, r.status, r.enforcementReason)}
                        </div>
                      )}
                      {r.status === 'revoked' && r.endedWithAnother && (
                        <div
                          className="mt-0.5 max-w-[180px] text-xs text-muted-foreground"
                          data-testid={`pam-ended-with-another-${r.id}`}
                        >
                          {t('pamEnforcement.endedWithAnother', {
                            defaultValue: 'Ended early: another elevation on this device had to end.',
                          })}
                        </div>
                      )}
                      {openCleanupLabel(t, r) && (
                        <div
                          className="mt-0.5 max-w-[180px] text-xs text-destructive"
                          data-testid={`pam-open-cleanup-${r.id}`}
                        >
                          {openCleanupLabel(t, r)}
                        </div>
                      )}
                      {r.deviceUnableAt && (
                        <div
                          className="mt-0.5 max-w-[180px] truncate text-xs text-destructive"
                          data-testid={`pam-device-unable-${r.id}`}
                          title={r.deviceUnableDetail ?? undefined}
                        >
                          {deviceUnableLabel(t, r.deviceUnableReason)}
                        </div>
                      )}
                    </td>
                    <td className={`${tdClass} whitespace-nowrap text-right`}>
                      <div className="inline-flex items-center gap-1.5">
                        {canRespond && (
                          <button
                            type="button"
                            onClick={() => setResponding(r)}
                            data-testid={`pam-respond-btn-${r.id}`}
                            className={btnOutlineClass}
                          >
                            {t('pamPamRequestsTab.actions.respond', { defaultValue: 'Respond' })}
                          </button>
                        )}
                        {canRevoke && (
                          <button
                            type="button"
                            onClick={() => setRevoking(r)}
                            data-testid={`pam-revoke-btn-${r.id}`}
                            className={btnOutlineDestructiveClass}
                          >
                            {t('pamPamRequestsTab.actions.revoke', { defaultValue: 'Revoke' })}
                          </button>
                        )}
                        {canManage && (
                          <button
                            type="button"
                            onClick={() => setRuleDraft(r)}
                            data-testid={`pam-create-rule-btn-${r.id}`}
                            title={t('pamPamRequestsTab.actions.ruleTitle', {
                              defaultValue: 'Create a PAM rule pre-filled from this request',
                            })}
                            className={btnOutlineClass}
                          >
                            {t('pamPamRequestsTab.actions.rule', { defaultValue: 'Rule…' })}
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      </div>
        )}
      </ReadRegion>

      <Pager
        page={page}
        totalPages={totalPages}
        onPrev={() => setPage((p) => p - 1)}
        onNext={() => setPage((p) => p + 1)}
        prevLabel={t('pamPamRequestsTab.pagination.previous', { defaultValue: 'Previous' })}
        nextLabel={t('common:actions.next', { defaultValue: 'Next' })}
        pageLabel={t('pamPamRequestsTab.pagination.pageOf', {
          defaultValue: 'Page {{page}} of {{totalPages}}',
          page,
          totalPages,
        })}
      />

      {responding && (
        <PamRespondModal
          request={responding}
          onClose={() => setResponding(null)}
          onActioned={() => {
            setResponding(null);
            read.reload();
          }}
          onCreateRule={() => {
            setRuleDraft(responding);
            setResponding(null);
          }}
        />
      )}
      {ruleDraft && (
        <PamRuleModal
          rule={null}
          initial={requestToRuleDraft(ruleDraft)}
          onClose={() => setRuleDraft(null)}
          onSaved={() => {
            setRuleDraft(null);
            read.reload();
          }}
        />
      )}
      {revoking && (
        <PamRevokeModal
          request={revoking}
          onClose={() => setRevoking(null)}
          onActioned={() => {
            setRevoking(null);
            read.reload();
          }}
        />
      )}
    </div>
  );
}
