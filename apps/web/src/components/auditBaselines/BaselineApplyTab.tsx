import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import {
  CheckCircle2,
  XCircle,
  Clock,
  Loader2,
  ChevronRight,
  AlertTriangle,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { extractApiError } from '@/lib/apiError';
import { ActionError, runAction } from '@/lib/runAction';
import { usePermissions } from '@/lib/permissions';
import { showToast } from '../shared/Toast';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { fetchWithAuth } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import type { Baseline } from './BaselineFormModal';
import { useDeviceOptions } from '../../hooks/useDeviceOptions';
import { DeviceOptionPicker } from '../filters/DeviceOptionPicker';
import { EntityLink } from '../shared/EntityLink';
import { DeviceCell } from '../shared/list';
import { FilterSelect } from '../shared/FilterSelect';
import { LoadErrorState, LoadingState, NoMatchState, StateRegion, readBody, useRead } from '../shared/states';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { deviceDisplayLabel } from '../../lib/deviceDisplayLabel';
import { APPROVAL_FILTERS, BaselineListTools, BaselineTh, useBaselineListView } from './baselineListView';
import { RequestDevices, useRequestDeviceNames, useRequesterName } from './applyRequestParties';

type ApplyApproval = {
  id: string;
  orgId: string;
  baselineId: string;
  baselineName?: string;
  requestedBy: string;
  approvedBy: string | null;
  status: string;
  requestPayload: {
    baselineId?: string;
    deviceIds?: string[];
    eligibleDeviceIds?: string[];
    baselineDigest?: string;
    baselineSnapshot?: {
      name?: string;
      osType?: string;
      profile?: string;
      settings?: Record<string, unknown>;
    };
  };
  /** Whether the baseline still matches what the request recorded; only a match can be approved or applied. */
  baselineMatch?: 'matches' | 'changed' | 'not_recorded';
  expiresAt: string;
  approvedAt: string | null;
  consumedAt: string | null;
  createdAt: string;
  updatedAt: string;
};

const isOpen = (approval: ApplyApproval): boolean =>
  approval.status === 'pending' || (approval.status === 'approved' && !approval.consumedAt);
const NO_APPROVALS: ApplyApproval[] = [];
/** The longest wait `setTimeout` takes. */
const MAX_TIMEOUT_MS = 2 ** 31 - 1;
const hasRunOut = (approval: ApplyApproval): boolean => new Date(approval.expiresAt) <= new Date();
/** The status to show: a request that ran out keeps its old one in the answer until somebody tries to use it. */
const shownStatus = (approval: ApplyApproval): string =>
  isOpen(approval) && hasRunOut(approval) ? 'expired' : approval.status;

function settingValueText(value: unknown): string {
  if (typeof value === 'string') return value;
  return JSON.stringify(value);
}

/** What `POST /audit-baselines/apply` says about each target device. */
type ApplyAnswer = {
  queued?: unknown[];
  skipped?: unknown[];
  failed?: Array<{ error?: string }>;
};

type Props = {
  baseline?: Baseline;
  mode?: 'approvals-only';
};

const statusConfig: Record<string, { labelKey: string; color: string; icon: typeof Clock }> = {
  pending: { labelKey: 'pending', color: 'bg-warning/15 text-warning-ink border-warning/30', icon: Clock },
  approved: { labelKey: 'approved', color: 'bg-success/15 text-success-ink border-success/30', icon: CheckCircle2 },
  rejected: { labelKey: 'rejected', color: 'bg-destructive/15 text-destructive-ink border-destructive/30', icon: XCircle },
  expired: { labelKey: 'expired', color: 'bg-muted text-foreground/70 dark:text-muted-foreground border-border', icon: Clock },
  consumed: { labelKey: 'consumed', color: 'bg-primary/15 text-primary-ink border-primary/30', icon: CheckCircle2 },
};

export default function BaselineApplyTab({ baseline, mode }: Props) {
  const { t } = useTranslation('security');
  const currentOrgId = useOrgStore((s) => s.currentOrgId);
  const organizations = useOrgStore((s) => s.organizations);
  // A baseline's own organization, whatever the header has selected.
  const orgId = baseline?.orgId ?? currentOrgId;
  const [step, setStep] = useState<'select' | 'preview' | 'requested' | 'execute'>(
    mode === 'approvals-only' ? 'requested' : 'select'
  );
  const [deviceSearch, setDeviceSearch] = useState('');
  const [selectedDeviceIds, setSelectedDeviceIds] = useState<Set<string>>(new Set());
  const [dryRunResult, setDryRunResult] = useState<{
    skipped: Array<{ deviceId: string; hostname: string; displayName?: string | null; reason: string }>;
  } | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string>();
  const [decisionSubmitting, setDecisionSubmitting] = useState<string | null>(null);
  const deviceOptions = useDeviceOptions({
    search: deviceSearch,
    orgId: orgId ?? undefined,
    osType: baseline?.osType,
    includeIds: Array.from(selectedDeviceIds),
    enabled: step === 'select' && !!baseline,
  });

  const applyUnsupported = !!baseline && baseline.osType !== 'windows';
  // An unknown permission list is left to the server.
  const { permissions, can } = usePermissions();
  const mayApply = permissions === undefined || can('devices', 'write');

  // The requests of one organization and baseline; why they could not be read is
  // no error of the apply step, which `error` holds.
  const approvalParams = new URLSearchParams();
  if (orgId) approvalParams.set('orgId', orgId);
  if (baseline) approvalParams.set('baselineId', baseline.id);
  const approvalsRead = useRead<ApplyApproval[]>(`/audit-baselines/apply-requests?${approvalParams}`, async (url) => {
    const data = await readBody<{ data?: unknown } | null>(await fetchWithAuth(url));
    // An answer without the list must not read as "no requests".
    if (!Array.isArray(data?.data)) throw new Error('apply requests: malformed response');
    return data.data as ApplyApproval[];
  });
  const fetchApprovals = approvalsRead.reload;
  const approvals = approvalsRead.data ?? NO_APPROVALS;
  // The baseline was edited meanwhile: the dry run is of its old settings, and a request may no longer match.
  const seen = useRef(baseline);
  useEffect(() => {
    const before = seen.current;
    seen.current = baseline;
    if (!before || !baseline || before.updatedAt === baseline.updatedAt) return;
    if (before.osType !== baseline.osType) setSelectedDeviceIds(new Set());
    setDryRunResult(null);
    setStep((step) => (step === 'preview' ? 'select' : step));
    fetchApprovals();
  }, [baseline, fetchApprovals]);
  const deviceNames = useRequestDeviceNames(
    [...new Set(approvals.filter((approval) => isOpen(approval) && !hasRunOut(approval)).flatMap((approval) => approval.requestPayload?.deviceIds ?? []))],
    orgId ?? undefined,
  );
  // A page left open: drawn again when the next request runs out, so that its row says so.
  const [, setExpiryPassed] = useState(0);
  const nextExpiry = Math.min(...approvals.filter((a) => isOpen(a) && !hasRunOut(a)).map((a) => Date.parse(a.expiresAt)));
  useEffect(() => {
    if (!Number.isFinite(nextExpiry)) return;
    let timer: ReturnType<typeof setTimeout>;
    const wait = () => {
      const left = nextExpiry - Date.now();
      if (left <= 0) setExpiryPassed((n) => n + 1);
      else timer = setTimeout(wait, Math.min(left, MAX_TIMEOUT_MS));
    };
    wait();
    return () => clearTimeout(timer);
  }, [nextExpiry]);
  const requesterName = useRequesterName(approvals.map((approval) => approval.requestedBy));
  const orgName = (id: string) => organizations.find((org) => org.id === id)?.name ?? id;
  const baselineName = (approval: ApplyApproval) => approval.baselineName ?? approval.baselineId.slice(0, 8);
  const statusName = (status: string) => t(/* i18n-dynamic */ `auditBaselinesBaselineApplyTab.status.${(statusConfig[status] ?? statusConfig.pending).labelKey}`);
  const view = useBaselineListView(approvals, {
    filters: APPROVAL_FILTERS,
    has: (approval, _filter, value) => shownStatus(approval) === value,
    words: (approval) => [baselineName(approval), orgId ? null : orgName(approval.orgId), requesterName(approval.requestedBy)],
    sortBy: {
      baseline: baselineName,
      org: (approval) => orgName(approval.orgId),
      status: (approval) => statusName(shownStatus(approval)),
      devices: (approval) => approval.requestPayload?.deviceIds?.length ?? 0,
      requestedBy: (approval) => requesterName(approval.requestedBy),
      created: (approval) => Date.parse(approval.createdAt) || 0,
      expires: (approval) => Date.parse(approval.expiresAt) || 0,
    },
  });
  const [executing, setExecuting] = useState<ApplyApproval | null>(null);

  const handleDryRun = async () => {
    if (applyUnsupported || !baseline || selectedDeviceIds.size === 0 || !deviceOptions.canSubmit) return;
    setSubmitting(true);
    setError(undefined);
    try {
      const body: Record<string, unknown> = {
        baselineId: baseline.id,
        deviceIds: Array.from(selectedDeviceIds),
        dryRun: true,
      };
      if (orgId) body.orgId = orgId;

      const response = await fetchWithAuth('/audit-baselines/apply', {
        method: 'POST',
        body: JSON.stringify(body),
      });
      if (!response.ok) {
        const data = await response.json().catch(() => null);
        throw new Error(extractApiError(data, t('auditBaselinesBaselineApplyTab.messages.dryRunFailed')));
      }
      const data = await response.json();
      setDryRunResult({ skipped: data.skipped ?? [] });
      setStep('preview');
    } catch (err) {
      setError(err instanceof Error ? err.message : t('auditBaselinesBaselineApplyTab.messages.genericError'));
    } finally {
      setSubmitting(false);
    }
  };

  const handleRequestApproval = async () => {
    if (!baseline || selectedDeviceIds.size === 0) return;
    setSubmitting(true);
    setError(undefined);
    try {
      const body: Record<string, unknown> = {
        baselineId: baseline.id,
        deviceIds: Array.from(selectedDeviceIds),
      };
      if (orgId) body.orgId = orgId;

      await runAction({
        request: () => fetchWithAuth('/audit-baselines/apply-requests', { method: 'POST', body: JSON.stringify(body) }),
        errorFallback: t('auditBaselinesBaselineApplyTab.messages.createApprovalFailed'),
        successMessage: t('auditBaselinesBaselineApplyTab.messages.requested'),
      });
      setStep('requested');
      setDryRunResult(null);
      fetchApprovals();
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return;
      setError(err instanceof Error ? err.message : t('auditBaselinesBaselineApplyTab.messages.genericError'));
    } finally {
      setSubmitting(false);
    }
  };

  // runAction already toasted it; the banner keeps the reason on screen.
  const handleActionFailure = (err: unknown) => {
    if (err instanceof ActionError && err.status === 401) return;
    setError(err instanceof Error ? err.message : t('auditBaselinesBaselineApplyTab.messages.genericError'));
    // Decided or used by someone else, or no answer at all: this row may be out of date.
    if (err instanceof ActionError && (err.status === 409 || err.status === 0)) fetchApprovals();
  };

  // A 200 only means that the server took the request: it lists per device what became of it.
  const reportApplied = (answer: ApplyAnswer | null) => {
    if (!Array.isArray(answer?.queued) || !Array.isArray(answer.skipped) || !Array.isArray(answer.failed)) {
      showToast({ type: 'warning', message: t('auditBaselinesBaselineApplyTab.messages.executedUnknown') });
      return;
    }
    const { queued, skipped, failed } = answer;
    const counts = { asked: queued.length, leftOut: skipped.length, failed: failed.length };
    const reasons = [...new Set(failed.map((f) => f.error).filter(Boolean))].slice(0, 3).join('; ');
    showToast({
      type: queued.length > 0 && failed.length === 0 ? 'success' : 'warning',
      message: queued.length > 0
        ? t('auditBaselinesBaselineApplyTab.messages.executed', counts)
        : t('auditBaselinesBaselineApplyTab.messages.executedNone', counts),
      ...(reasons ? { detail: reasons } : {}),
    });
  };

  const handleDecision = async (approval: ApplyApproval, decision: 'approved' | 'rejected') => {
    setDecisionSubmitting(approval.id);
    setError(undefined);
    try {

      await runAction({
        request: () => fetchWithAuth(`/audit-baselines/apply-requests/${approval.id}/decision`, {
          method: 'POST',
          body: JSON.stringify({ decision, orgId: approval.orgId }),
        }),
        errorFallback: t('auditBaselinesBaselineApplyTab.messages.processDecisionFailed'),
        successMessage: decision === 'approved'
          ? t('auditBaselinesBaselineApplyTab.messages.approved')
          : t('auditBaselinesBaselineApplyTab.messages.rejected'),
      });
      fetchApprovals();
    } catch (err) {
      handleActionFailure(err);
    } finally {
      setDecisionSubmitting(null);
    }
  };

  const handleExecuteApply = async (approval: ApplyApproval) => {
    if (!baseline && !approval.baselineId) return;
    setSubmitting(true);
    setError(undefined);
    try {
      const deviceIds = approval.requestPayload?.deviceIds ?? [];
      const body: Record<string, unknown> = {
        baselineId: approval.baselineId,
        deviceIds,
        approvalRequestId: approval.id,
        orgId: approval.orgId,
      };

      const answer = await runAction<ApplyAnswer | null>({
        request: () => fetchWithAuth('/audit-baselines/apply', {
          method: 'POST',
          body: JSON.stringify(body),
        }),
        errorFallback: t('auditBaselinesBaselineApplyTab.messages.applyFailed'),
      });
      reportApplied(answer);
      fetchApprovals();
    } catch (err) {
      handleActionFailure(err);
    } finally {
      setSubmitting(false);
    }
  };

  // Approvals-only mode (main page "Approvals" tab)
  if (mode === 'approvals-only') {
    return (
      <div className="space-y-4">
        {error && (
          <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive-ink">
            {error}
          </div>
        )}
        {renderApprovals()}
        {renderExecuteQuestion()}
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {error && (
        <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive-ink">
          {error}
        </div>
      )}

      {applyUnsupported && (
        <div
          id="baseline-apply-windows-only"
          className="flex items-start gap-2 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm text-warning-ink"
        >
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <p>{t('auditBaselinesBaselineApplyTab.windowsOnlyNotice')}</p>
        </div>
      )}

      {!mayApply && <p className="text-sm text-muted-foreground" data-testid="baseline-apply-no-permission">{t('auditBaselinesBaselineApplyTab.noPermission')}</p>}

      {/* Step indicator */}
      <div className="flex items-center gap-2 text-sm">
        {(['select', 'preview', 'requested'] as const).map((s, i) => (
          <div key={s} className="flex items-center gap-2">
            {i > 0 && <ChevronRight className="h-4 w-4 text-muted-foreground" />}
            {/* Preview opens only with a dry run to show. Approval always does: it lists the requests made so far. */}
            {s === 'preview' && !dryRunResult ? (
              <span className="px-3 py-1 text-muted-foreground">{t('auditBaselinesBaselineApplyTab.steps.preview')}</span>
            ) : (
              <button
                type="button"
                aria-current={step === s ? 'step' : undefined}
                onClick={() => {
                  setStep(s);
                  if (s === 'select') setDryRunResult(null);
                }}
                className={cn(
                  'rounded-full px-3 py-1 font-medium transition',
                  step === s
                    ? 'bg-primary text-primary-foreground'
                    : 'text-muted-foreground underline underline-offset-2 hover:text-foreground'
                )}
              >
                {t(/* i18n-dynamic */ `auditBaselinesBaselineApplyTab.steps.${s}`)}
              </button>
            )}
          </div>
        ))}
      </div>

      {/* Step: Select Devices */}
      {step === 'select' && (
        <div className="space-y-4">
          <>
              <div className="rounded-lg border bg-card p-4 shadow-xs">
                <DeviceOptionPicker
                  result={deviceOptions}
                  selectedIds={Array.from(selectedDeviceIds)}
                  onSelectedIdsChange={(ids) => setSelectedDeviceIds(new Set(ids))}
                  search={deviceSearch}
                  onSearchChange={setDeviceSearch}
                  showSelectAll
                />
              </div>

              <div className="flex items-center justify-between">
                <p className="text-sm text-muted-foreground">
                  {t('auditBaselinesBaselineApplyTab.selectedDevices', {
                    selected: selectedDeviceIds.size,
                    total: deviceOptions.page?.total ?? deviceOptions.options.length,
                  })}
                </p>
                <button
                  type="button"
                  onClick={handleDryRun}
                  disabled={applyUnsupported || !mayApply || selectedDeviceIds.size === 0 || submitting || !deviceOptions.canSubmit}
                  aria-describedby={applyUnsupported ? 'baseline-apply-windows-only' : undefined}
                  className={cn(
                    'inline-flex h-10 items-center justify-center gap-2 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground transition hover:opacity-90',
                    'disabled:cursor-not-allowed disabled:opacity-60'
                  )}
                >
                  {submitting && <Loader2 className="h-4 w-4 animate-spin" />}
                  {t('auditBaselinesBaselineApplyTab.actions.previewChanges')}
                </button>
              </div>
            </>
        </div>
      )}

      {/* Step: Preview */}
      {step === 'preview' && dryRunResult && (
        <div className="space-y-4">
          <div className="rounded-lg border bg-card p-6 shadow-xs">
            <h3 className="text-sm font-semibold">{t('auditBaselinesBaselineApplyTab.dryRun.title')}</h3>
            <div className="mt-4 grid gap-4 sm:grid-cols-2">
              <div className="rounded-md border bg-muted/20 p-3">
                <p className="text-xs text-muted-foreground">{t('auditBaselinesBaselineApplyTab.dryRun.eligibleDevices')}</p>
                <p className="text-lg font-semibold">{selectedDeviceIds.size - dryRunResult.skipped.length}</p>
              </div>
              <div className="rounded-md border bg-muted/20 p-3">
                <p className="text-xs text-muted-foreground">{t('auditBaselinesBaselineApplyTab.dryRun.skipped')}</p>
                <p className="text-lg font-semibold">{dryRunResult.skipped.length}</p>
              </div>
            </div>

            {dryRunResult.skipped.length > 0 && (
              <div className="mt-4">
                <p className="text-xs font-medium text-muted-foreground">{t('auditBaselinesBaselineApplyTab.dryRun.skippedDevices')}</p>
                <div className="mt-2 space-y-1">
                  {dryRunResult.skipped.map((s) => (
                    <div key={s.deviceId} className="flex items-center gap-2 rounded-md border bg-yellow-500/5 px-3 py-2 text-xs">
                      <AlertTriangle className="h-3.5 w-3.5 text-yellow-600" />
                      <DeviceCell
                        device={{ id: s.deviceId, name: deviceDisplayLabel(s.displayName, s.hostname, s.deviceId), hostname: s.hostname }}
                        showOrg={false}
                        className="[&_span]:text-xs"
                      />
                      <span className="text-muted-foreground">{s.reason}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}

            <div className="mt-4 rounded-md border border-yellow-500/30 bg-yellow-500/10 p-3 text-sm">
              <p className="font-medium text-warning-ink">{t('auditBaselinesBaselineApplyTab.approvalRequired.title')}</p>
              <p className="mt-1 text-xs text-warning-ink">
                {t('auditBaselinesBaselineApplyTab.approvalRequired.description')}
              </p>
            </div>
          </div>

          <div className="flex items-center justify-between">
            <button
              type="button"
              onClick={() => {
                setStep('select');
                setDryRunResult(null);
              }}
              className="h-10 rounded-md border px-4 text-sm font-medium text-muted-foreground transition hover:text-foreground"
            >
              {t('auditBaselinesBaselineApplyTab.actions.back')}
            </button>
            <button
              type="button"
              onClick={handleRequestApproval}
              disabled={submitting}
              className={cn(
                'inline-flex h-10 items-center justify-center gap-2 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground transition hover:opacity-90',
                'disabled:cursor-not-allowed disabled:opacity-60'
              )}
            >
              {submitting && <Loader2 className="h-4 w-4 animate-spin" />}
              {t('auditBaselinesBaselineApplyTab.actions.requestApproval')}
            </button>
          </div>
        </div>
      )}

      {/* Step: Approval Requests */}
      {step === 'requested' && renderApprovals()}
      {renderExecuteQuestion()}
    </div>
  );

  function renderExecuteQuestion() {
    if (!executing) return null;
    const deviceIds = executing.requestPayload?.deviceIds ?? [];
    return (
      <ConfirmDialog
        open
        onClose={() => setExecuting(null)}
        onConfirm={() => {
          setExecuting(null);
          void handleExecuteApply(executing);
        }}
        title={t('auditBaselinesBaselineApplyTab.executeQuestion.title', { count: deviceIds.length })}
        message={t('auditBaselinesBaselineApplyTab.executeQuestion.message', {
          baseline: executing.baselineName ?? baseline?.name ?? executing.baselineId.slice(0, 8),
        })}
        confirmLabel={t('auditBaselinesBaselineApplyTab.actions.execute')}
        confirmDisabled={deviceNames.loading}
        confirmTestId="baseline-execute-confirm"
        dialogTestId="baseline-execute-dialog"
      >
        <RequestDevices deviceIds={deviceIds} names={deviceNames} testId="baseline-execute-devices" />
        <p className="mt-2 text-sm text-muted-foreground">
          {t('auditBaselinesBaselineApplyTab.parties.requestedBy', { name: requesterName(executing.requestedBy) })}
        </p>
      </ConfirmDialog>
    );
  }

  function renderApprovals() {
    return (
      <StateRegion label={t('auditBaselinesAuditBaselinesPage.tabs.approvals')}>
        {approvalsRead.error ? (
          <LoadErrorState
            error={approvalsRead.error}
            onRetry={fetchApprovals}
            title={t('auditBaselinesBaselineApplyTab.messages.fetchApprovalsFailed')}
            testId="baseline-approvals-failed"
          />
        ) : approvalsRead.loading || !approvalsRead.data ? (
          <LoadingState layout="rows" testId="baseline-approvals-loading" />
        ) : (
          renderApprovalsList(approvalsRead.data)
        )}
      </StateRegion>
    );
  }

  function renderApprovalsList(approvals: ApplyApproval[]) {
    if (approvals.length === 0) {
      return (
        <div className="rounded-lg border bg-card p-8 text-center shadow-xs">
          <h3 className="text-sm font-semibold">{t('auditBaselinesBaselineApplyTab.emptyApprovals.title')}</h3>
          <p className="mt-1 text-sm text-muted-foreground">
            {baseline
              ? t('auditBaselinesBaselineApplyTab.emptyApprovals.withBaselineDescription')
              : t('auditBaselinesBaselineApplyTab.emptyApprovals.description')}
          </p>
        </div>
      );
    }

    // The page of one baseline shows its requests as they are: search and order belong to the list of all.
    const listView = mode === 'approvals-only' ? view : null;
    const shown = listView?.shown ?? approvals;
    return (
      <div className="space-y-4">
      {listView && (
        <BaselineListTools view={listView} scope={orgId ? t('auditBaselinesBaselineApplyTab.approvalFilters.searchOneOrg') : t('auditBaselinesBaselineApplyTab.approvalFilters.search')} testId="baseline-approvals-search">
          <FilterSelect
            label={t('auditBaselinesBaselineApplyTab.approvalsTable.status')}
            value={listView.filters.status ?? ''}
            onChange={(e) => listView.setFilter('status', APPROVAL_FILTERS.status.find((status) => status === e.target.value))}
            data-testid="baseline-approvals-filter-status"
          >
            <option value="">{t('auditBaselinesBaselineApplyTab.approvalFilters.allStatuses')}</option>
            {APPROVAL_FILTERS.status.map((status) => <option key={status} value={status}>{statusName(status)}</option>)}
          </FilterSelect>
        </BaselineListTools>
      )}
      {listView && shown.length === 0 ? (
        <NoMatchState object={t('auditBaselinesBaselineApplyTab.approvalFilters.object')} onClearFilters={listView.clear} testId="baseline-approvals-no-match" />
      ) : (
      <div className="overflow-x-auto rounded-lg border bg-card shadow-xs">
        <table className="w-full text-sm">
          <thead className="bg-muted/40">
            <tr className="text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              {mode === 'approvals-only' && (
                <BaselineTh view={listView} sortKey="baseline" label={t('auditBaselinesBaselineApplyTab.approvalsTable.baseline')} />
              )}
              {!orgId && <BaselineTh view={listView} sortKey="org" label={t('common:labels.organization')} />}
              <BaselineTh view={listView} sortKey="status" label={t('auditBaselinesBaselineApplyTab.approvalsTable.status')} />
              <BaselineTh view={listView} sortKey="devices" label={t('auditBaselinesBaselineApplyTab.approvalsTable.devices')} />
              <BaselineTh view={listView} sortKey="requestedBy" label={t('auditBaselinesBaselineApplyTab.approvalsTable.requestedBy')} />
              <BaselineTh view={listView} sortKey="created" label={t('auditBaselinesBaselineApplyTab.approvalsTable.created')} />
              <BaselineTh view={listView} sortKey="expires" label={t('auditBaselinesBaselineApplyTab.approvalsTable.expires')} />
              <th className="sticky right-0 bg-muted px-3 py-3 text-right">{t('auditBaselinesBaselineApplyTab.approvalsTable.actions')}</th>
            </tr>
          </thead>
          <tbody>
            {shown.map((approval) => {
              const sc = statusConfig[shownStatus(approval)] ?? statusConfig.pending;
              const StatusIcon = sc.icon;
              const deviceCount = approval.requestPayload?.deviceIds?.length ?? 0;
              const isExpired = shownStatus(approval) === 'expired';
              // One that ran out is over, whether or not the server has marked it yet.
              const open = isOpen(approval) && !isExpired;
              const baselineMismatch = open && approval.baselineMatch !== undefined && approval.baselineMatch !== 'matches';
              const recordedSettings = approval.requestPayload?.baselineSnapshot?.settings;
              const recordedEntries = recordedSettings && typeof recordedSettings === 'object'
                ? Object.entries(recordedSettings)
                : null;

              return (
                <tr key={approval.id} className="border-b last:border-0 hover:bg-muted/20">
                  {mode === 'approvals-only' && (
                    <td className="px-3 py-3">
                      <a
                        href={`/audit-baselines/${approval.baselineId}`}
                        className="font-medium text-primary hover:underline"
                      >
                        {baselineName(approval)}
                      </a>
                    </td>
                  )}
                  {!orgId && (
                    <td className="px-3 py-3">
                      <EntityLink kind="org" id={approval.orgId} name={orgName(approval.orgId)} tone="muted" />
                    </td>
                  )}
                  <td className="px-3 py-3">
                    <span
                      className={cn(
                        'inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs font-medium',
                        sc.color
                      )}
                    >
                      <StatusIcon className="h-3 w-3" />
                      {statusName(shownStatus(approval))}
                    </span>
                    {baselineMismatch && (
                      <p
                        data-testid={`apply-request-baseline-changed-${approval.id}`}
                        className="mt-1 flex max-w-xs items-start gap-1 text-xs text-warning-ink"
                      >
                        <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" />
                        <span>
                          {approval.baselineMatch === 'changed'
                            ? t('auditBaselinesBaselineApplyTab.baselineState.changed')
                            : t('auditBaselinesBaselineApplyTab.baselineState.notRecorded')}
                        </span>
                      </p>
                    )}
                    {recordedEntries && (
                      <details data-testid={`apply-request-settings-${approval.id}`} className="mt-1 text-xs">
                        <summary className="cursor-pointer text-muted-foreground hover:text-foreground">
                          {t('auditBaselinesBaselineApplyTab.recordedSettings.summary', { count: recordedEntries.length })}
                        </summary>
                        <p data-testid={`apply-request-target-${approval.id}`} className="mt-1 text-muted-foreground">
                          {t('auditBaselinesBaselineApplyTab.recordedSettings.target', {
                            osType: approval.requestPayload?.baselineSnapshot?.osType ?? '—',
                            profile: approval.requestPayload?.baselineSnapshot?.profile ?? '—',
                          })}
                        </p>
                        <dl className="mt-1 max-h-48 space-y-0.5 overflow-auto rounded-md border bg-muted/20 p-2">
                          {recordedEntries.map(([key, value]) => (
                            <div key={key} className="flex gap-2">
                              <dt className="font-mono">{key}</dt>
                              <dd className="text-muted-foreground">{settingValueText(value)}</dd>
                            </div>
                          ))}
                        </dl>
                      </details>
                    )}
                  </td>
                  <td className="px-3 py-3">
                    {deviceCount}
                    {open && deviceCount > 0 && (
                      <RequestDevices
                        deviceIds={approval.requestPayload.deviceIds ?? []}
                        names={deviceNames}
                        testId={`apply-request-devices-${approval.id}`}
                      />
                    )}
                  </td>
                  <td className="px-3 py-3" data-testid={`apply-request-requester-${approval.id}`}>
                    {requesterName(approval.requestedBy)}
                  </td>
                  <td className="px-3 py-3 text-muted-foreground">
                    {formatDateTime(approval.createdAt)}
                  </td>
                  <td className="px-3 py-3 text-muted-foreground">
                    {isExpired ? (
                      <span className="text-destructive-ink">{t('auditBaselinesBaselineApplyTab.status.expired')}</span>
                    ) : (
                      formatDateTime(approval.expiresAt)
                    )}
                  </td>
                  <td className="sticky right-0 bg-card px-3 py-3">
                    <div className="flex items-center justify-end gap-1">
                      {mayApply && approval.status === 'pending' && !isExpired && (
                        <>
                          {!baselineMismatch && (
                          <button
                            type="button"
                            onClick={() => handleDecision(approval, 'approved')}
                            disabled={decisionSubmitting === approval.id}
                            className="inline-flex items-center gap-1 rounded-md bg-success/15 px-2.5 py-1 text-xs font-medium text-success-ink transition hover:bg-success/25 disabled:opacity-60"
                          >
                            {decisionSubmitting === approval.id ? (
                              <Loader2 className="h-3 w-3 animate-spin" />
                            ) : (
                              <CheckCircle2 className="h-3 w-3" />
                            )}
                            {t('auditBaselinesBaselineApplyTab.actions.approve')}
                          </button>
                          )}
                          <button
                            type="button"
                            onClick={() => handleDecision(approval, 'rejected')}
                            disabled={decisionSubmitting === approval.id}
                            className="inline-flex items-center gap-1 rounded-md bg-destructive/15 px-2.5 py-1 text-xs font-medium text-destructive-ink transition hover:bg-destructive/25 disabled:opacity-60"
                          >
                            <XCircle className="h-3 w-3" />
                            {t('auditBaselinesBaselineApplyTab.actions.reject')}
                          </button>
                        </>
                      )}
                      {mayApply && approval.status === 'approved' && !approval.consumedAt && !isExpired && !baselineMismatch && (
                        <button
                          type="button"
                          onClick={() => setExecuting(approval)}
                          disabled={submitting}
                          className={cn(
                            'inline-flex items-center gap-1 rounded-md bg-primary px-2.5 py-1 text-xs font-medium text-primary-foreground transition hover:opacity-90',
                            'disabled:cursor-not-allowed disabled:opacity-60'
                          )}
                        >
                          {submitting ? (
                            <Loader2 className="h-3 w-3 animate-spin" />
                          ) : (
                            <ChevronRight className="h-3 w-3" />
                          )}
                          {t('auditBaselinesBaselineApplyTab.actions.execute')}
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
  }
}
