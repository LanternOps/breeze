import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { Loader2, RefreshCw } from 'lucide-react';
import {
  isOemBiosUnchangedErrorCode,
  isOemToolConfigErrorCode,
  OEM_CATEGORIES,
  oemLaneNeedsRestartControlForEveryCategory,
  oemMinWindowHours,
  type OemBiosUnchangedErrorCode,
  type OemCategory,
  type OemLane,
  type OemOutcome,
  type OemToolConfigErrorCode,
} from '@breeze/shared';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { fetchWithAuth } from '../../stores/auth';
import {
  OEM_RUN_QUEUED_EVENT,
  OEM_VENDOR_NAMES,
  readOemStatus,
  type OemDisplayState,
  type OemRunItem,
  type OemRunView,
  type OemStatusView,
  OEM_OBSERVE_TOOL_NAMES,
  type OemObservationView,
} from './vendorUpdatesApi';
import { useDeviceTimezone } from './deviceTimezone';
import { ErrorState } from '../shared/states/ErrorState';
import { StateRegion } from '../shared/states/StateRegion';
import { PAGER_BUTTON_OFF, pagerButton } from '../shared/pagerButton';
import '../../lib/i18n';

type DevicesT = TFunction<'devices'>;

const HISTORY_PAGE_SIZE = 5;

const STATE_BADGE: Record<OemDisplayState, string> = {
  up_to_date: 'bg-success/15 text-success',
  overdue: 'bg-warning/15 text-warning',
  failing: 'bg-destructive/15 text-destructive',
  not_supported: 'bg-muted text-muted-foreground',
  not_managed: 'bg-muted text-muted-foreground',
  waiting_for_reboot: 'bg-warning/15 text-warning',
  reboot_overdue: 'bg-destructive/15 text-destructive',
};

// Explicit switches rather than a key built from the value: these come from the
// server, and keyUsage.test.ts can only verify a literal key.
function stateLabel(state: OemDisplayState, t: DevicesT): string {
  switch (state) {
    case 'up_to_date':
      return t('vendorUpdates.state.upToDate');
    case 'overdue':
      return t('vendorUpdates.state.overdue');
    case 'failing':
      return t('vendorUpdates.state.failing');
    case 'not_supported':
      return t('vendorUpdates.state.notSupported');
    case 'not_managed':
      return t('vendorUpdates.state.notManaged');
    case 'waiting_for_reboot':
      return t('vendorUpdates.state.waitingForReboot');
    case 'reboot_overdue':
      return t('vendorUpdates.state.rebootOverdue');
  }
}

function stateDescription(state: OemDisplayState, t: DevicesT): string {
  switch (state) {
    case 'up_to_date':
      return t('vendorUpdates.stateDescription.upToDate');
    case 'overdue':
      return t('vendorUpdates.stateDescription.overdue');
    case 'failing':
      return t('vendorUpdates.stateDescription.failing');
    case 'not_supported':
      return t('vendorUpdates.stateDescription.notSupported');
    case 'not_managed':
      return t('vendorUpdates.stateDescription.notManaged');
    case 'waiting_for_reboot':
      return t('vendorUpdates.stateDescription.waitingForReboot');
    case 'reboot_overdue':
      return t('vendorUpdates.stateDescription.rebootOverdue');
  }
}

/**
 * Not managed, in the words that fit: no lane can run here, a policy is assigned but its
 * own settings run nothing for this vendor (#14713), Breeze does not run this vendor yet,
 * or no policy schedules it.
 */
function notManagedDescription(view: OemStatusView, t: DevicesT): string {
  const { lane, notRunReason, policyName, gates } = view;
  if (!lane) return t('vendorUpdates.stateDescription.notOffered');
  const vendor = OEM_VENDOR_NAMES[lane];
  switch (notRunReason) {
    case 'restart_never':
      return t('vendorUpdates.stateDescription.notManagedRestartNever', { vendor });
    case 'window_too_short':
      return t('vendorUpdates.stateDescription.notManagedWindowTooShort', { vendor, hours: oemMinWindowHours(lane) });
    case 'vendor_not_available':
      return policyName
        ? t('vendorUpdates.stateDescription.notManagedVendorNotAvailable', { vendor, policy: policyName })
        : t('vendorUpdates.stateDescription.notManagedVendorNotAvailableUnnamed', { vendor });
    default:
      // With every category closed a run on demand is refused as well.
      return OEM_CATEGORIES.some((category) => gates[category] === 'open')
        ? stateDescription('not_managed', t)
        : t('vendorUpdates.stateDescription.notManagedNothingOpen', { vendor });
  }
}

function outcomeLabel(outcome: OemOutcome, t: DevicesT): string {
  switch (outcome) {
    case 'success':
      return t('vendorUpdates.outcome.success');
    case 'success_reboot_required':
      return t('vendorUpdates.outcome.successRebootRequired');
    case 'no_updates':
      return t('vendorUpdates.outcome.noUpdates');
    case 'partial':
      return t('vendorUpdates.outcome.partial');
    case 'failed':
      return t('vendorUpdates.outcome.failed');
    case 'not_supported':
      return t('vendorUpdates.outcome.notSupported');
    case 'tool_unavailable':
      return t('vendorUpdates.outcome.toolUnavailable');
    case 'blocked_on_battery':
      return t('vendorUpdates.outcome.blockedOnBattery');
    case 'blocked_reboot_pending':
      return t('vendorUpdates.outcome.blockedRebootPending');
    case 'blocked_no_recovery_key':
      return t('vendorUpdates.outcome.blockedNoRecoveryKey');
    case 'retry_later':
      return t('vendorUpdates.outcome.retryLater');
    case 'interrupted':
      return t('vendorUpdates.outcome.interrupted');
  }
}

/**
 * The agent refused because the vendor tool is not configured as the lane requires (#12267:
 * not in manual-updates mode). It arrives as `tool_unavailable`, whose own copy would send the
 * tech after a missing tool, so these codes get their own.
 */
function toolConfigLabel(code: OemToolConfigErrorCode, t: DevicesT): string {
  switch (code) {
    case 'vendor_schedule_not_manual':
      return t('vendorUpdates.toolConfigOutcome.notManual');
    case 'vendor_schedule_policy_not_manual':
      return t('vendorUpdates.toolConfigOutcome.policyNotManual');
    case 'vendor_schedule_unreadable':
      return t('vendorUpdates.toolConfigOutcome.unreadable');
    case 'vendor_schedule_policy_unknown':
      return t('vendorUpdates.toolConfigOutcome.policyUnknown');
    case 'vendor_tool_not_installed':
      return t('vendorUpdates.toolConfigOutcome.toolNotInstalled');
  }
}

function toolConfigHelp(code: OemToolConfigErrorCode, t: DevicesT): string {
  switch (code) {
    case 'vendor_schedule_not_manual':
      return t('vendorUpdates.toolConfigHelp.notManual');
    case 'vendor_schedule_policy_not_manual':
      return t('vendorUpdates.toolConfigHelp.policyNotManual');
    case 'vendor_schedule_unreadable':
      return t('vendorUpdates.toolConfigHelp.unreadable');
    case 'vendor_schedule_policy_unknown':
      return t('vendorUpdates.toolConfigHelp.policyUnknown');
    case 'vendor_tool_not_installed':
      return t('vendorUpdates.toolConfigHelp.toolNotInstalled');
  }
}

/** A run's outcome, named by its tool-config refusal when it has one. */
function runOutcomeLabel(outcome: OemOutcome, errorCode: string | null, t: DevicesT): string {
  return outcome === 'tool_unavailable' && isOemToolConfigErrorCode(errorCode)
    ? toolConfigLabel(errorCode, t)
    : outcomeLabel(outcome, t);
}

/** What to do next. Nothing for an outcome that needs nothing. */
/** Why a BIOS update the restart did not apply failed (#14541). */
function biosUnchangedReason(code: OemBiosUnchangedErrorCode, t: DevicesT): string {
  switch (code) {
    case 'bios_unchanged_needs_display':
      return t('vendorUpdates.biosUnchanged.needsDisplay');
    case 'bios_unchanged_after_restart':
      return t('vendorUpdates.biosUnchanged.afterRestart');
  }
}

function outcomeHelp(outcome: OemOutcome, errorCode: string | null, t: DevicesT): string | null {
  if (outcome === 'tool_unavailable' && isOemToolConfigErrorCode(errorCode)) return toolConfigHelp(errorCode, t);
  if (isOemBiosUnchangedErrorCode(errorCode)) return biosUnchangedReason(errorCode, t);
  switch (outcome) {
    case 'partial':
      return t('vendorUpdates.outcomeHelp.partial');
    case 'failed':
      return t('vendorUpdates.outcomeHelp.failed');
    case 'not_supported':
      return t('vendorUpdates.outcomeHelp.notSupported');
    case 'tool_unavailable':
      return t('vendorUpdates.outcomeHelp.toolUnavailable');
    case 'blocked_on_battery':
      return t('vendorUpdates.outcomeHelp.blockedOnBattery');
    case 'blocked_reboot_pending':
      return t('vendorUpdates.outcomeHelp.blockedRebootPending');
    case 'blocked_no_recovery_key':
      return t('vendorUpdates.outcomeHelp.blockedNoRecoveryKey');
    case 'retry_later':
      return t('vendorUpdates.outcomeHelp.retryLater');
    case 'interrupted':
      return t('vendorUpdates.outcomeHelp.interrupted');
    case 'success':
    case 'success_reboot_required':
    case 'no_updates':
      return null;
  }
}

function categoryLabel(category: OemCategory, t: DevicesT): string {
  switch (category) {
    case 'bios':
      return t('vendorUpdates.category.bios');
    case 'firmware':
      return t('vendorUpdates.category.firmware');
    case 'driver':
      return t('vendorUpdates.category.driver');
    case 'application':
      return t('vendorUpdates.category.application');
  }
}

function itemResultLabel(result: OemRunItem['result'], t: DevicesT): string {
  switch (result) {
    case 'installed':
      return t('vendorUpdates.itemResult.installed');
    case 'failed':
      return t('vendorUpdates.itemResult.failed');
    case 'skipped':
      return t('vendorUpdates.itemResult.skipped');
  }
}

function observationVerdict(observation: OemObservationView, t: DevicesT): string {
  const vendor = OEM_VENDOR_NAMES[observation.lane as OemLane] ?? observation.lane;
  switch (observation.verdict) {
    case 'observed':
      return t('vendorUpdates.history.observedVerdict.observed', { vendor });
    case 'observed_with_errors':
      return t('vendorUpdates.history.observedVerdict.observedWithErrors', { vendor });
    case 'platform_unsupported':
      return t('vendorUpdates.history.observedVerdict.platformUnsupported', { vendor });
    case 'invalid':
      return t('vendorUpdates.history.observedVerdict.invalid', { vendor });
  }
}

/** A read-only observation (vendor canary): what was found, never an install. */
function ObservationRow({ run, who, t }: { run: OemRunView; who: string; t: DevicesT }) {
  const timezone = useDeviceTimezone();
  const observation = run.observation ?? null;
  const tools = observation?.tools.map((name) => OEM_OBSERVE_TOOL_NAMES[name] ?? name) ?? [];
  return (
    <li data-testid={`vendor-updates-run-${run.commandId}`} data-kind="observe" className="px-4 py-3 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
        <span className="font-medium">{t('vendorUpdates.history.observed')}</span>
        <span className="text-xs text-muted-foreground">
          {formatDateTime(run.createdAt, { timeZone: timezone })} · {who}
        </span>
      </div>
      {observation && (
        <ul className="mt-2 space-y-1 text-xs text-muted-foreground">
          <li data-testid="vendor-updates-observation-verdict">{observationVerdict(observation, t)}</li>
          <li data-testid="vendor-updates-observation-tools">
            {tools.length > 0
              ? t('vendorUpdates.history.observedTools', { tools: tools.join(', ') })
              : t('vendorUpdates.history.observedNoTools')}
          </li>
        </ul>
      )}
    </li>
  );
}

function RunRow({ run, t }: { run: OemRunView; t: DevicesT }) {
  const timezone = useDeviceTimezone();
  const who = run.trigger === 'scheduled'
    ? t('vendorUpdates.history.bySchedule')
    : run.actor?.name || run.actor?.email || t('vendorUpdates.history.byUnknown');
  if (run.kind === 'observe') return <ObservationRow run={run} who={who} t={t} />;
  return (
    <li data-testid={`vendor-updates-run-${run.commandId}`} className="px-4 py-3 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
        <span className="font-medium">
          {run.outcome ? runOutcomeLabel(run.outcome, run.errorCode, t) : t('vendorUpdates.history.noResult')}
        </span>
        <span className="text-xs text-muted-foreground">
          {formatDateTime(run.createdAt, { timeZone: timezone })} · {who}
          {run.toolVersion ? ` · ${run.toolVersion}` : ''}
        </span>
      </div>
      {run.items.length > 0 && (
        <ul className="mt-2 space-y-1 text-xs text-muted-foreground">
          {run.items.map((item, index) => (
            <li key={`${item.title}-${index}`}>
              {item.title} {item.version} · {categoryLabel(item.category, t)} · {itemResultLabel(item.result, t)}
            </li>
          ))}
        </ul>
      )}
      {isOemBiosUnchangedErrorCode(run.errorCode) && (
        <p data-testid="vendor-updates-run-reason" className="mt-2 text-xs text-muted-foreground">
          {biosUnchangedReason(run.errorCode, t)}
        </p>
      )}
    </li>
  );
}

/**
 * Vendor updates on the device's Patches tab (#11065 W04). Renders nothing when no
 * lane applies and nothing has run, so with the feature off, or on a device no
 * vendor lane reaches, it stays out of sight. After the flag goes off the record
 * of past runs still shows.
 */
export default function DeviceVendorUpdatesSection({ deviceId }: { deviceId: string }) {
  const { t } = useTranslation('devices');
  const timezone = useDeviceTimezone();
  const [view, setView] = useState<OemStatusView | null>(null);
  const [phase, setPhase] = useState<'loading' | 'ready' | 'hidden' | 'error'>('loading');
  // Once the read failed, the place stays: Retry can find that nothing applies, and the focus must not go with the section.
  const [hasFailed, setHasFailed] = useState(false);
  const [runs, setRuns] = useState<OemRunView[]>([]);
  const [total, setTotal] = useState(0);
  const [offset, setOffset] = useState(0);
  const [historyFailed, setHistoryFailed] = useState(false);
  // Status and history answer independently: paging must not drop a refresh in flight.
  const statusRead = useRef(0);
  const historyRead = useRef(0);
  const wantedOffset = useRef(0);

  const loadHistory = useCallback(async () => {
    const read = ++historyRead.current;
    const nextOffset = wantedOffset.current;
    let body: { runs?: unknown; total?: unknown } | null = null;
    try {
      const response = await fetchWithAuth(
        `/devices/${deviceId}/oem-updates/history?limit=${HISTORY_PAGE_SIZE}&offset=${nextOffset}`,
      );
      if (response.ok) body = await response.json();
    } catch {
      body = null;
    }
    if (read !== historyRead.current) return;
    if (!body || !Array.isArray(body.runs)) {
      setHistoryFailed(true);
      return;
    }
    setHistoryFailed(false);
    setRuns(body.runs as OemRunView[]);
    setTotal(typeof body.total === 'number' ? body.total : body.runs.length);
    setOffset(nextOffset);
  }, [deviceId]);

  const load = useCallback(async () => {
    const read = ++statusRead.current;
    const result = await readOemStatus(deviceId);
    if (read !== statusRead.current) return;
    if (result.kind === 'hidden') {
      setPhase('hidden');
      return;
    }
    if (result.kind === 'error') {
      setPhase('error');
      setHasFailed(true);
      return;
    }
    setView(result.view);
    setPhase('ready');
    // No run on record means no history to ask for, unless Run Now observes here:
    // observations write no status row.
    if (result.view.status || result.view.observe) {
      await loadHistory();
    } else {
      historyRead.current += 1;
      setRuns([]);
      setTotal(0);
      setOffset(0);
      setHistoryFailed(false);
    }
  }, [deviceId, loadHistory]);

  useEffect(() => {
    wantedOffset.current = 0;
    setPhase('loading');
    void load();
    return () => {
      // A slower read for the previous device must not land on this one.
      statusRead.current += 1;
      historyRead.current += 1;
    };
  }, [load]);

  useEffect(() => {
    const onRunQueued = (event: Event) => {
      if ((event as CustomEvent<{ deviceId?: string }>).detail?.deviceId !== deviceId) return;
      wantedOffset.current = 0;
      void load();
    };
    window.addEventListener(OEM_RUN_QUEUED_EVENT, onRunQueued);
    return () => window.removeEventListener(OEM_RUN_QUEUED_EVENT, onRunQueued);
  }, [deviceId, load]);

  const goTo = (nextOffset: number) => {
    wantedOffset.current = nextOffset;
    void loadHistory();
  };

  // One region around the states and the section, so that Retry keeps the focus here.
  const region = (content: ReactNode, className?: string) =>
    <StateRegion label={t('vendorUpdates.title')} className={className}>{content}</StateRegion>;
  const nothing = hasFailed ? region(null, 'sr-only') : null;

  if (phase === 'hidden') return nothing;

  if (phase === 'loading') {
    return region(
      <div data-testid="vendor-updates-loading" data-state-loading="" className="rounded-lg border bg-card p-6 shadow-xs">
        <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" aria-hidden="true" />
      </div>
    );
  }

  if (phase === 'error' || !view) {
    return region(
      <ErrorState
        testId="vendor-updates-error"
        retryTestId="vendor-updates-retry"
        title={t('vendorUpdates.loadError')}
        onRetry={() => { setPhase('loading'); void load(); }}
      />
    );
  }

  const { displayState, lane, status, gates } = view;
  const hasHistory = Boolean(status) || view.observe === true;
  if (!lane && !status) return nothing;

  const vendor = (lane ?? status?.lane) ? OEM_VENDOR_NAMES[(lane ?? status?.lane) as OemLane] : '';
  const help = status?.lastOutcome ? outcomeHelp(status.lastOutcome, status.lastErrorCode, t) : null;
  const pageEnd = Math.min(offset + runs.length, total);

  return region(
    <section data-testid="device-vendor-updates" className="rounded-lg border bg-card p-6 shadow-xs">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="text-lg font-semibold">{t('vendorUpdates.title')}</h3>
          <div data-testid="vendor-updates-state" data-state={displayState} className="mt-1 text-sm text-muted-foreground">
            <span className={`mr-2 inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium ${STATE_BADGE[displayState]}`}>
              {stateLabel(displayState, t)}
            </span>
            {displayState === 'not_managed' ? notManagedDescription(view, t) : stateDescription(displayState, t)}
          </div>
          {lane && oemLaneNeedsRestartControlForEveryCategory(lane) && (
            <p data-testid="vendor-updates-restart-note" className="mt-1 text-sm text-muted-foreground">
              {t('runVendorUpdatesDialog.vendorRestartsItselfNote', { vendor })}
            </p>
          )}
        </div>
        <button
          type="button"
          data-testid="vendor-updates-refresh"
          onClick={() => void load()}
          className="inline-flex items-center gap-2 rounded-md border px-3 py-1.5 text-sm font-medium hover:bg-muted"
        >
          <RefreshCw className="h-4 w-4" aria-hidden="true" />
          {t('vendorUpdates.refreshState')}
        </button>
      </div>

      {status ? (
        <div data-testid="vendor-updates-last-run" className="mt-4 rounded-md border p-4">
          <h4 className="text-sm font-semibold">{t('vendorUpdates.lastRunHeading')}</h4>
          <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
            <dt className="text-muted-foreground">{t('vendorUpdates.outcomeLabel')}</dt>
            <dd>{status.lastOutcome ? runOutcomeLabel(status.lastOutcome, status.lastErrorCode, t) : t('vendorUpdates.noOutcomeYet')}</dd>
            {status.lastErrorCode && (
              <>
                <dt className="text-muted-foreground">{t('vendorUpdates.errorCodeLabel')}</dt>
                <dd><code className="font-mono text-xs">{status.lastErrorCode}</code></dd>
              </>
            )}
            <dt className="text-muted-foreground">{t('vendorUpdates.toolVersionLabel')}</dt>
            <dd>{status.toolVersion ?? '—'}</dd>
            {status.lastAttemptAt && (
              <>
                <dt className="text-muted-foreground">{t('vendorUpdates.lastAttemptLabel')}</dt>
                <dd>{formatDateTime(status.lastAttemptAt, { timeZone: timezone })}</dd>
              </>
            )}
            <dt className="text-muted-foreground">{t('vendorUpdates.installedLabel')}</dt>
            <dd data-testid="vendor-updates-installed-count">{status.installedCount}</dd>
            <dt className="text-muted-foreground">{t('vendorUpdates.failedLabel')}</dt>
            <dd data-testid="vendor-updates-failed-count">{status.failedCount}</dd>
            <dt className="text-muted-foreground">{t('vendorUpdates.rebootLabel')}</dt>
            <dd data-testid="vendor-updates-reboot-state">
              {status.rebootPendingSince
                ? t('vendorUpdates.rebootPendingSince', { date: formatDateTime(status.rebootPendingSince, { timeZone: timezone }) })
                : t('vendorUpdates.rebootNotNeeded')}
            </dd>
          </dl>
          {help && (
            <p data-testid="vendor-updates-outcome-help" className="mt-3 rounded-md border border-warning/40 bg-warning/10 p-3 text-sm text-foreground">
              {help}
            </p>
          )}
        </div>
      ) : (
        <p data-testid="vendor-updates-empty" className="mt-4 text-sm text-muted-foreground">
          {t('vendorUpdates.empty')}
        </p>
      )}

      {lane && (
        <div className="mt-4">
          <h4 className="text-sm font-semibold">{t('vendorUpdates.categoriesHeading')}</h4>
          <ul className="mt-2 space-y-1 text-sm">
            {OEM_CATEGORIES.map((category) => (
              <li key={category} data-testid={`vendor-updates-category-${category}`} data-gate={gates[category]}>
                <span className="font-medium">{categoryLabel(category, t)}</span>
                {': '}
                <span className="text-muted-foreground">
                  {gates[category] === 'open'
                    ? t('vendorUpdates.gateOpen')
                    : t('vendorUpdates.gateClosed', { vendor })}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {historyFailed && (
        <p data-testid="vendor-updates-history-error" className="mt-4 text-sm text-muted-foreground">
          {t('vendorUpdates.history.loadError')}
        </p>
      )}

      {hasHistory && runs.length > 0 && (
        <div data-testid="vendor-updates-history" className="mt-4">
          <h4 className="text-sm font-semibold">{t('vendorUpdates.history.heading')}</h4>
          <ul className="mt-2 divide-y rounded-md border">
            {runs.map((run) => <RunRow key={run.commandId} run={run} t={t} />)}
          </ul>
          {total > HISTORY_PAGE_SIZE && (
            <div className="mt-2 flex items-center justify-between text-xs text-muted-foreground">
              <span>{t('vendorUpdates.history.range', { from: offset + 1, to: pageEnd, total })}</span>
              <span className="flex gap-2">
                <button
                  type="button"
                  data-testid="vendor-updates-history-previous"
                  {...pagerButton(offset === 0, () => goTo(Math.max(0, offset - HISTORY_PAGE_SIZE)))}
                  className={`rounded-md border px-2 py-1 font-medium hover:bg-muted ${PAGER_BUTTON_OFF}`}
                >
                  {t('vendorUpdates.history.previousPage')}
                </button>
                <button
                  type="button"
                  data-testid="vendor-updates-history-next"
                  {...pagerButton(pageEnd >= total, () => goTo(offset + HISTORY_PAGE_SIZE))}
                  className={`rounded-md border px-2 py-1 font-medium hover:bg-muted ${PAGER_BUTTON_OFF}`}
                >
                  {t('vendorUpdates.history.nextPage')}
                </button>
              </span>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
