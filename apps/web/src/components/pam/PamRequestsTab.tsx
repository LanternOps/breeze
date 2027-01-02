import '@/lib/i18n';
import { useMemo, useRef, useState } from 'react';
import { Inbox } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { usePermissions } from '../../lib/permissions';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { formatNumber } from '@/lib/i18n/format';
import PamRespondModal from './PamRespondModal';
import PamRevokeModal from './PamRevokeModal';
import PamRuleModal from './PamRuleModal';
import {
  ACTIVE_STATUSES,
  type ElevationRequest,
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
  actionsClass,
  requestName,
  btnOutlineClass,
  btnOutlineDestructiveClass,
  tableClass,
  tableWrapClass,
  tbodyClass,
  tdClass,
  tdActionsClass,
  thClass,
  thActionsClass,
  theadClass,
  theadRowClass,
  rowClass,
} from './ui';
import ReadFailed from '../shared/ReadFailed';
import { NoMatchState, ReadRegion } from '../shared/states';
import { useElevationRequests, type OnRead } from './useLiveRead';
import { useFirstPageOfNextOrg } from './useFirstPageOfNextOrg';
import PamRequestFilters from './PamRequestFilters';
import { openCleanupLabel } from './openCleanupLabel';
import { DEFAULT_REQUEST_FILTERS, parseRequestsHash, writeRequestsHash, type RequestFilters } from './requestsHash';
import { useHashState } from '@/lib/useHashState';
import { pushUrl, replaceUrl } from '@/lib/replaceUrl';
import { useOrgScope } from '../../hooks/useOrgScope';
import { useOrgStore } from '../../stores/orgStore';
import { DeviceCell } from '../shared/list';
import { useListFocus } from '../shared/list/useListFocus';
import { deviceDisplayLabel } from '../../lib/deviceDisplayLabel';

/** The name of the program's file, when the request has its whole path. That path would be cut before its end. */
const programFile = (r: ElevationRequest): string | null =>
  (r.flowType !== 'ai_tool_action' && r.targetExecutablePath?.match(/[\\/]([^\\/]+)$/)?.[1]) || null;

/** What a person may remember of a request, for the search of the loaded page. */
function searchText(r: ElevationRequest, orgName: string | undefined): string {
  return [
    r.subjectUsername, requestTarget(r), r.reason, r.targetExecutableSigner, r.deviceDisplayName, r.deviceHostname, orgName,
  ].filter(Boolean).join('\n').toLowerCase();
}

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

export default function PamRequestsTab({ liveTick, onRead }: { liveTick: number; onRead?: OnRead }) {
  const { t } = useTranslation('security');
  const { can } = usePermissions();
  const canApprove = can('pam', 'approve');
  const canManage = can('pam', 'manage_policy');
  const [filters, setFilters] = useHashState<RequestFilters>(DEFAULT_REQUEST_FILTERS, parseRequestsHash);
  const [responding, setResponding] = useState<ElevationRequest | null>(null);
  const [revoking, setRevoking] = useState<ElevationRequest | null>(null);
  const [ruleDraft, setRuleDraft] = useState<ElevationRequest | null>(null);

  // The search box sends its text a moment after the last key, over what was chosen meanwhile.
  const latest = useRef(filters);
  latest.current = filters;
  const change = (next: Partial<RequestFilters>, inPlace = false) => {
    // Another question to the server starts at its first page. The search and the organization look at the loaded one.
    const asksAgain = 'status' in next || 'flowType' in next || 'deviceId' in next;
    const all = { ...latest.current, ...(asksAgain ? { page: 1 } : {}), ...next };
    // Back leads to the former filter. A search is one step, however often its text changes.
    const typing = Object.keys(next).join() === 'search' && (latest.current.search === '') === (all.search === '');
    latest.current = all;
    setFilters(all);
    const hash = writeRequestsHash(window.location.hash, all);
    if (hash === window.location.hash) return;
    (inPlace || typing ? replaceUrl : pushUrl)(`${window.location.pathname}${window.location.search}${hash}`);
  };
  const { status, flowType, deviceId, page } = filters;
  const goToPage = (next: number) => change({ page: next }, true);
  useFirstPageOfNextOrg((hash) => parseRequestsHash(hash).page, () => goToPage(1));

  const query = new URLSearchParams();
  if (status) query.set('status', status);
  if (flowType) query.set('flowType', flowType);
  if (deviceId) query.set('deviceId', deviceId);
  const { read, totalPages } = useElevationRequests(query.toString(), page, goToPage, liveTick, onRead);
  const total = read.data?.pagination.total ?? null;
  const listRef = useRef<HTMLDivElement>(null);
  useListFocus(listRef, t('pamPamPage.tabs.requests'));

  const organizations = useOrgStore((s) => s.organizations);
  const orgNames = useMemo(() => new Map(organizations.map((o) => [o.id, o.name])), [organizations]);
  const scope = useOrgScope();
  const severalOrgs = scope.scope === 'all' && organizations.length > 1;
  // The one organization whose requests are shown, when there is no choice between several.
  const onlyOrgId = scope.orgId ?? (scope.scope === 'all' && organizations.length === 1 ? organizations[0]!.id : null);
  const otherOrg = filters.orgId !== '' && onlyOrgId !== null && filters.orgId !== onlyOrgId;
  const orgId = severalOrgs ? filters.orgId : '';
  const needle = filters.search.trim().toLowerCase();
  const onlyThisPage = needle !== '' || orgId !== '';
  const matching = (rows: ElevationRequest[]) => rows.filter((r) =>
    (!orgId || r.orgId === orgId) && (!needle || searchText(r, orgNames.get(r.orgId)).includes(needle)));

  return (
    <div className="space-y-4">
      <PamRequestFilters
        filters={filters}
        onChange={change}
        organizations={severalOrgs ? organizations : []}
        count={read.data && total !== null && (
          <span className="ml-auto text-xs tabular-nums text-muted-foreground" data-testid="pam-requests-count">
            {onlyThisPage
              ? t('pamPamRequestsTab.summary.onPage', { shown: formatNumber(matching(read.data.requests).length), loaded: formatNumber(read.data.requests.length) })
              : t('pamPamRequestsTab.summary.requestCount', { count: total })}
          </span>
        )}
      />
      {otherOrg && (
        <div role="status" className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm" data-testid="pam-requests-org-not-applied">
          <span className="min-w-0 [overflow-wrap:anywhere]">
            {t('pamPamRequestsTab.filters.orgNotApplied', {
              asked: orgNames.get(filters.orgId) ?? filters.orgId,
              shown: orgNames.get(onlyOrgId) ?? onlyOrgId,
            })}
          </span>
          <button type="button" onClick={() => change({ orgId: '' })} className={btnOutlineClass}>
            {t('pamPamRequestsTab.filters.removeOrg')}
          </button>
        </div>
      )}
      {onlyThisPage && read.data && total !== null && total > read.data.requests.length && (
        <p className="text-sm text-warning-ink" data-testid="pam-requests-page-only">
          {t('pamPamRequestsTab.summary.pageOnly', { total: formatNumber(total) })}
        </p>
      )}

      <div ref={listRef}>
      <ReadRegion
        read={read}
        label={t('pamPamPage.tabs.requests')}
        errorTitle={t('pamPamRequestsTab.errors.load')}
        layout="rows"
        testId="pam-requests"
      >
        {({ requests: loaded }) => {
          const requests = matching(loaded);
          return (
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

      {requests.length === 0 && (loaded.length > 0 || flowType || deviceId || (status && status !== 'pending')) ? (
        <NoMatchState object={t('common:stateParts.objects.elevationRequests')} onClearFilters={() => change(loaded.length > 0
          ? { search: '', orgId: '' }
          : { ...DEFAULT_REQUEST_FILTERS, status: '' })} testId="pam-requests-no-match" />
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
                <th className={thClass}>{t('pamPamRequestsTab.table.status', { defaultValue: 'Status' })}</th>
                <th className={thClass}>{t('pamPamRequestsTab.table.flow', { defaultValue: 'Flow' })}</th>
                <th className={thActionsClass} />
              </tr>
            </thead>
            <tbody className={tbodyClass}>
              {requests.map((r) => {
                const canRespond = r.status === 'pending' && canApprove;
                const canRevoke = (ACTIVE_STATUSES as readonly string[]).includes(r.status) && canApprove;
                const attribution = decisionAttribution(t, r);
                const file = programFile(r);
                // Policy/rule denials already name their source — the raw
                // "Blocked by…" string is then redundant.
                const showDenialReason =
                  r.decisionSource === 'human' || r.decisionSource == null;
                return (
                  <tr key={r.id} className={`${rowClass} align-top`} data-focus-row={r.id} data-testid={`pam-request-row-${r.id}`}>
                    <td className={`${tdClass} min-w-28 tabular-nums text-muted-foreground`}>
                      {formatDateTime(r.requestedAt)}
                    </td>
                    <td className={`${tdClass} max-w-44 font-medium 2xl:max-w-72`}>
                    <DeviceCell device={{ id: r.deviceId, name: deviceDisplayLabel(r.deviceDisplayName, r.deviceHostname, r.deviceId), hostname: r.deviceHostname, orgId: r.orgId, orgName: orgNames.get(r.orgId) }} showOrg={severalOrgs} />
                  </td>
                    <td className={tdClass}>{r.subjectUsername}</td>
                    <td className={`${tdClass} max-w-[160px] 2xl:max-w-[280px]`}>
                      <div className="flex items-center gap-1.5">
                        <span className="truncate" title={requestTarget(r)}>
                          {file ?? requestTarget(r)}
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
                      {file && (
                        <div className="mt-0.5 truncate text-xs text-muted-foreground" title={requestTarget(r)} data-testid={`pam-request-path-${r.id}`}>
                          {requestTarget(r)}
                        </div>
                      )}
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
                    <td className={`${tdClass} whitespace-nowrap`}>
                      <FlowCell flowType={r.flowType} />
                    </td>
                    <td className={tdActionsClass}>
                      <div className={actionsClass}>
                        {canRespond && (
                          <button
                            type="button"
                            onClick={() => setResponding(r)}
                            data-testid={`pam-respond-btn-${r.id}`}
                            data-focus-first
                            aria-label={`${t('pamPamRequestsTab.actions.respond')}: ${requestName(r)}`}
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
                            aria-label={`${t('pamPamRequestsTab.actions.revoke')}: ${requestName(r)}`}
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
                            aria-label={`${t('pamPamRequestsTab.actions.rule')}: ${requestName(r)}`}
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
          );
        }}
      </ReadRegion>
      </div>

      <Pager
        page={page}
        totalPages={totalPages}
        onPrev={() => goToPage(page - 1)}
        onNext={() => goToPage(page + 1)}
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
            // The question can be left while it is sent; the next one stays.
            setRevoking((asked) => (asked?.id === revoking.id ? null : asked));
            read.reload();
          }}
        />
      )}
    </div>
  );
}
