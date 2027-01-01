import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, RefreshCw, Terminal } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import '../../lib/i18n';
import type { AiOriginSummaryDto } from '@breeze/shared';
import { postScriptExecute, type ScriptExecuteResult, type ScriptRunTarget } from '@/lib/scriptExecute';
import { cn } from '@/lib/utils';
import { useRecordFetch } from '@/hooks/useRecordOrg';
import { navigateTo } from '@/lib/navigation';
import { usePermissions } from '@/lib/permissions';
import { useHashState } from '@/lib/useHashState';
import { deviceScriptsViewHash, scriptsViewFromHash, type ScriptsView } from '@/lib/deviceScriptsLink';
import { UnknownOutcomeError } from '@/lib/unknownOutcome';
import { useQuietPoll } from '../patches/useQuietPoll';
import ExecutionDetails from '../scripts/ExecutionDetails';
import ExecutionHistory from '../scripts/ExecutionHistory';
import { isExecutionFinished } from '../scripts/executionStatus';
import ScriptExecutionModal from '../scripts/ScriptExecutionModal';
import type { ScriptParameter } from '../scripts/ScriptForm';
import type { Script } from '../scripts/ScriptList';
import type { ScriptExecution, ScriptRunParameters } from '../scripts/scriptRun';
import type { RunColumnId } from '../scripts/scriptRunColumns';
import { useOpenRun } from '../scripts/useOpenRun';
import { useStopRuns } from '../scripts/useStopRuns';
import { EmptyState } from '../shared/EmptyState';
import type { ArrangedRow } from '../shared/list';
import ReadFailed from '../shared/ReadFailed';
import { readBody, StateRegion, useRead } from '../shared/states';
import { showToast } from '../shared/Toast';
import { groupExecutionsByScript, outputExcerpt } from './scriptLatestResults';

type ScriptWithDetails = Script & {
  parameters?: ScriptParameter[];
  content?: string;
};

type DeviceScriptHistoryProps = {
  deviceId: string;
  /** What the device is called, for the stop question and the details window: its runs do not say it. */
  deviceName: string;
  // #7479 — the viewed device's own org. "Run again" pins its device picker to
  // it so it does not fall back to the top-bar org switcher's organization.
  orgId?: string;
  timezone?: string;
  // #4886 — auto-open the execution a post-run redirect sent the operator here
  // to watch. Comes from the `#scripts/<executionId>` hash (DeviceDetails.tsx);
  // undefined for an ordinary tab visit.
  highlightExecutionId?: string;
  // #9563 — the viewed device's own status (devices.status). A `queued` run
  // says "device offline" only when this is 'offline'; otherwise it is
  // awaiting agent pickup. Omitted → the neutral awaiting-pickup copy.
  deviceStatus?: string;
};

/** What the route sends for one run. A deleted script leaves its run without a name. */
type DeviceRun = Omit<ScriptExecution, 'scriptName'> & { scriptName?: string | null; name?: string; durationMs?: number; durationSeconds?: number };

/** The route sends the newest 50 and no total. */
const SERVER_LIMIT = 50;
const ONE_PAGE = [SERVER_LIMIT] as const;
// #5318 — while a run is still going (or a Stop is in flight) poll every 2s, as
// the runs of a script do, so "Stopping…" resolves promptly.
const ACTIVE_POLL_MS = 2000;
const POLL_MS = 10_000;

const LATEST_COLUMNS: RunColumnId[] = ['script', 'status', 'started', 'lastOutput'];
const ALL_COLUMNS: RunColumnId[] = ['script', 'status', 'started', 'completed', 'duration'];
const NO_RUNS: DeviceRun[] = [];

/** Another device, or another organization, is another list: nothing of the one before stays. */
export default function DeviceScriptHistory(props: DeviceScriptHistoryProps) {
  const { t } = useTranslation('devices');
  return (
    <StateRegion key={`${props.deviceId}:${props.orgId ?? ''}`} label={t('deviceScriptHistory.title')}>
      <DeviceScriptRuns {...props} />
    </StateRegion>
  );
}

function DeviceScriptRuns({ deviceId, deviceName, orgId, timezone, highlightExecutionId, deviceStatus }: DeviceScriptHistoryProps) {
  const recordFetch = useRecordFetch();
  const { t } = useTranslation('devices');
  const { t: tScripts } = useTranslation('scripts');
  const { can } = usePermissions();
  // Asked for by Stop and by Run again.
  const canRun = can('scripts', 'execute');

  const read = useRead(`/devices/${deviceId}/scripts`, async (path) => {
    const response = await recordFetch(path);
    if (response.status === 401) {
      void navigateTo('/login', { replace: true });
      throw new DOMException('The session ended', 'AbortError');
    }
    const body = await readBody<{ data?: unknown; timezone?: string; siteTimezone?: string } | unknown[]>(response);
    const list = Array.isArray(body) ? body : body?.data;
    if (!Array.isArray(list)) throw new Error('The runs came without a list');
    return { runs: list as DeviceRun[], timezone: Array.isArray(body) ? undefined : body.timezone ?? body.siteTimezone };
  }, { keepOnFailure: ({ runs }) => runs.length > 0 });
  const { reload } = read;
  const sent = read.data?.runs ?? NO_RUNS;
  const zone = timezone ?? read.data?.timezone;

  // The route leaves out the device, which is the one of the record.
  const complete = useCallback((run: DeviceRun, index = 0): ScriptExecution => ({
    ...run,
    id: run.id ?? `${run.scriptName ?? run.name ?? 'script'}-${index}`,
    scriptName: run.scriptName ?? run.name ?? t('deviceScriptHistory.unnamedScript'),
    status: (run.status ?? 'unknown').toLowerCase() as ScriptExecution['status'],
    duration: run.durationSeconds ?? (run.durationMs === undefined ? run.duration : run.durationMs / 1000),
    deviceId,
    deviceHostname: run.deviceHostname ?? deviceName,
    deviceDisplayName: deviceName,
    deviceStatus,
  }), [deviceId, deviceName, deviceStatus, t]);
  const runs = useMemo(() => sent.map(complete), [sent, complete]);

  // #7413 — `#scripts/view=latest|all`. With no explicit view the per-script
  // latest-result view is the default, except when a link names one run
  // (#4886): that run may not be its script's newest, so land on the
  // chronological list where it is always visible.
  const [hashView, setHashView] = useHashState<ScriptsView | undefined>(undefined, scriptsViewFromHash);
  const view: ScriptsView = hashView ?? (highlightExecutionId ? 'all' : 'latest');
  const switchView = (next: ScriptsView) => {
    window.location.hash = deviceScriptsViewHash(next);
    setHashView(next);
  };

  const details = useOpenRun({
    linkedId: highlightExecutionId ?? null,
    rows: runs,
    read: recordFetch,
    isOurs: (run) => run.deviceId === deviceId,
    complete,
  });
  const closeDetails = () => {
    details.close();
    // Closing drops the `#scripts/<executionId>` hash; left in place it
    // reopens the window every time the operator comes back to the device.
    if (highlightExecutionId && details.run?.id === highlightExecutionId) window.location.replace(`#${deviceScriptsViewHash(view)}`);
  };

  const stop = useStopRuns({ listOf: 'device', orgId, newest: runs, onStopped: reload });

  const active = [...runs, ...(details.run ? [details.run] : [])].some((run) => run.status === 'running' || run.status === 'cancelling');
  // Runs that were never read have their Retry; the poll would take it away each time.
  useQuietPoll({ active: read.data !== null, busy: read.loading, everyMs: active ? ACTIVE_POLL_MS : POLL_MS, read: reload });

  // #5022 W02 — resolves one execution's authorized AI origin summary on
  // demand (the chip calls this once, when opened). Read-only, so no
  // runAction. A 404/non-OK response is treated the same as "no origin" --
  // the chip's popover renders "origin not available" rather than throwing.
  const loadOrigin = useCallback(async (run: ScriptExecution): Promise<AiOriginSummaryDto | null> => {
    try {
      const response = await recordFetch(`/devices/${deviceId}/ai-origin?source=execution&sourceId=${run.id}`);
      return response.ok ? ((await response.json())?.data ?? null) : null;
    } catch {
      return null;
    }
  }, [deviceId, recordFetch]);

  // #7413 — one row per script, its latest run; opened, its older runs follow it.
  const [opened, setOpened] = useState<ReadonlySet<string>>(() => new Set());
  const groups = useMemo(() => {
    // By what the route sent: runs without a name are not runs of one script called "Unnamed script".
    const completed = new Map(sent.map((run, index) => [run, runs[index]!]));
    return groupExecutionsByScript(sent).map(({ key, runs: ofScript }) => {
      const rows = ofScript.map((run) => completed.get(run)!);
      return { key, runs: rows, latest: rows[0]! };
    });
  }, [sent, runs]);
  const latest = useMemo(() => {
    const rows = groups.flatMap((group) => (opened.has(group.key) ? group.runs : [group.latest]));
    return { rows, leads: new Map(groups.map((group) => [group.latest.id, group])) };
  }, [groups, opened]);
  const toggle = (key: string) => setOpened((prev) => {
    const next = new Set(prev);
    if (!next.delete(key)) next.add(key);
    return next;
  });
  const arrangeLatest = (rows: ScriptExecution[]): ArrangedRow<ScriptExecution>[] => rows.map((row) => {
    const group = latest.leads.get(row.id);
    if (!group) return { row, grouped: true, lead: <span aria-hidden="true" className="inline-block w-5" /> };
    if (group.runs.length === 1) return { row, lead: <span aria-hidden="true" className="inline-block w-5" /> };
    const open = opened.has(group.key);
    const Chevron = open ? ChevronDown : ChevronRight;
    return {
      row,
      grouped: open,
      lead: (
        <button
          type="button"
          data-testid={`device-script-latest-toggle-${group.key}`}
          aria-expanded={open}
          aria-label={t('deviceScriptHistory.runsOf', { name: row.scriptName })}
          onClick={() => toggle(group.key)}
          className="mr-1 inline-flex h-5 w-4 shrink-0 items-center justify-center rounded text-muted-foreground hover:text-foreground"
        >
          <Chevron className="h-4 w-4" aria-hidden="true" />
        </button>
      ),
    };
  });
  const runCount = useCallback((run: ScriptExecution) => {
    const group = latest.leads.get(run.id);
    return group && t('deviceScriptHistory.runCount', { count: group.runs.length });
  }, [latest, t]);
  const isNested = useCallback((run: ScriptExecution) => !latest.leads.has(run.id), [latest]);

  // #4885 "Run again" — fetch the script's current parameter definitions
  // (osTypes/runAs/parameters) so ScriptExecutionModal has what it needs, then
  // open it pre-filled with this device and the execution's runtime values.
  const [runAgain, setRunAgain] = useState<{ script: ScriptWithDetails; parameters: ScriptRunParameters } | null>(null);
  // The script chosen last: a slower answer for one chosen before must not take its place.
  const runAgainAsked = useRef(0);
  const handleRunAgain = async (run: ScriptExecution) => {
    closeDetails();
    runAgainAsked.current += 1;
    const asked = runAgainAsked.current;
    try {
      const response = await recordFetch(`/scripts/${run.scriptId}`);
      if (!response.ok) throw new Error(`reading the script answered ${response.status}`);
      const data = await response.json();
      if (asked !== runAgainAsked.current) return;
      setRunAgain({ script: data.script ?? data, parameters: run.parameters ?? {} });
    } catch (err) {
      console.warn('[scripts] could not read the script to run it again', err);
      if (asked !== runAgainAsked.current) return;
      showToast({ type: 'error', message: tScripts('scriptExecutionsPage.errors.fetchScript') });
    }
  };
  const handleExecuteRunAgain = async (
    scriptId: string,
    target: ScriptRunTarget,
    parameters: ScriptRunParameters,
    runAs: 'system' | 'user',
  ): Promise<ScriptExecuteResult> => {
    const data = await postScriptExecute(
      scriptId,
      target,
      parameters,
      runAs,
      tScripts('scriptExecutionsPage.errors.execute'),
      orgId || undefined,
    ).catch((err: unknown) => {
      // It may be running, and the message points to the runs. The message does not wait for them.
      if (err instanceof UnknownOutcomeError) reload();
      throw err;
    });
    if (data.targets.some((entry) => entry.admission === 'admitted')) reload();
    return data;
  };

  const [refreshAsked, setRefreshAsked] = useState(false);
  useEffect(() => { if (!read.loading) setRefreshAsked(false); }, [read.loading]);
  const isLatest = view === 'latest';

  return (
    <div className="rounded-lg border bg-card p-4 shadow-xs sm:p-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Terminal className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
          <h3 className="text-lg font-semibold">{t('deviceScriptHistory.title')}</h3>
        </div>
        <button
          type="button"
          disabled={refreshAsked}
          onClick={() => { setRefreshAsked(true); reload(); }}
          className="flex items-center gap-1.5 rounded-md border px-3 py-1.5 text-xs font-medium text-muted-foreground transition hover:bg-muted hover:text-foreground disabled:opacity-50"
        >
          <RefreshCw className={cn('h-3.5 w-3.5', refreshAsked && 'animate-spin')} aria-hidden="true" />
          {refreshAsked ? t('deviceScriptHistory.refreshing') : t('common:actions.refresh')}
        </button>
      </div>
      <div className="mt-4 inline-flex rounded-md border p-0.5" role="group" aria-label={t('deviceScriptHistory.view.label')}>
        {(['latest', 'all'] as const).map((option) => (
          <button
            key={option}
            type="button"
            data-testid={`device-scripts-view-${option}`}
            aria-pressed={view === option}
            onClick={() => switchView(option)}
            className={cn(
              'rounded px-3 py-1 text-xs font-medium transition',
              view === option ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:bg-muted hover:text-foreground',
            )}
          >
            {t(/* i18n-dynamic */ `deviceScriptHistory.view.${option}`)}
          </button>
        ))}
      </div>
      {runs.length >= SERVER_LIMIT && (
        <p className="mt-3 text-sm text-muted-foreground">{t('deviceScriptHistory.newestShown', { count: SERVER_LIMIT })}</p>
      )}
      <div className="mt-4 space-y-3">
        {details.linkFailed && (
          <ReadFailed
            variant="warning"
            message={tScripts('scriptExecutionsPage.errors.openRun')}
            onRetry={details.openLinkAgain}
            testId="script-run-unread"
          />
        )}
        {read.error && read.data && (
          <ReadFailed
            variant="warning"
            message={t('common:stateParts.error.refreshFailed')}
            onRetry={reload}
            retrying={read.loading}
            testId="device-script-runs-stale"
          />
        )}
        <ExecutionHistory
          key={view}
          listOf="device"
          listId={isLatest ? 'device-script-latest' : 'device-script-runs'}
          hashPrefix="runs"
          rows={runs}
          pageSizes={ONE_PAGE}
          columns={isLatest ? LATEST_COLUMNS : ALL_COLUMNS}
          timezone={zone}
          // No order of its own: the rows are the newest 50, and an order would look like one of all runs.
          source={{
            kind: 'static',
            rows: isLatest ? latest.rows : runs,
            whole: true,
            loading: read.loading && read.data === null,
            error: read.data ? null : read.error,
            onRetry: reload,
          }}
          arrangeRows={isLatest ? arrangeLatest : undefined}
          startedLabel={isLatest ? t('deviceScriptHistory.table.lastRun') : undefined}
          besideScript={isLatest ? runCount : undefined}
          isNested={isLatest ? isNested : undefined}
          lastOutput={outputExcerpt}
          loadOrigin={loadOrigin}
          states={{ empty: <EmptyState size="sm" title={t('deviceScriptHistory.empty')} testId="device-script-runs-none" /> }}
          stop={stop}
          onViewDetails={details.open}
          onRunAgain={canRun ? (run) => void handleRunAgain(run) : undefined}
          testId="device-script-runs"
        />
      </div>

      {details.run && (
        <ExecutionDetails
          execution={details.run}
          onClose={closeDetails}
          timezone={zone}
          onRunAgain={canRun && details.run.scriptId ? (run) => void handleRunAgain(run) : undefined}
          onStop={canRun ? (run) => stop.ask([run], 'one') : undefined}
          record={details.record}
          onReadAgain={details.readAgain}
          mayBeOld={details.mayBeOld}
          listHasOutput={runs.some((run) => run.id === details.run?.id) && isExecutionFinished(details.run.status)}
          loadOrigin={loadOrigin}
        />
      )}
      {stop.question}

      {/* #4885 — "Run again" opens the same run dialog used elsewhere, pinned to
          this one device. */}
      {runAgain && (
        <ScriptExecutionModal
          script={runAgain.script}
          orgId={orgId}
          isOpen
          onClose={() => setRunAgain(null)}
          onExecute={handleExecuteRunAgain}
          initialDeviceIds={[deviceId]}
          initialParameters={runAgain.parameters}
        />
      )}
    </div>
  );
}
