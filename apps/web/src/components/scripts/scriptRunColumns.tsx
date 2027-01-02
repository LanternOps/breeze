/** The columns of a list of script runs. Each list names the ones it starts with; the person can show the others. */
import type { TFunction } from 'i18next';
import { Clock } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { isCancelledBeforeDelivery, type AiOriginSummaryDto } from '@breeze/shared';
import { cn } from '@/lib/utils';
import { formatRelativeTime } from '@/lib/dateTimeFormat';
import { AiInitiatorChip } from '../common/AiInitiatorChip';
import { EntityLink } from '../shared/EntityLink';
import { CHIP_TONE } from '../shared/chipTones';
import { DeviceCell, type ListColumn } from '../shared/list';
import { MissingValue } from '../shared/states';
import { executionRowStatusConfig, isExecutionFinished, isPastDeadline, resolveEffectiveExecutionStatus, resolveExecutionStatusLabel } from './executionStatus';
import {
  computeDurationSeconds, executionDeviceName, executionReason, expiryOf, formatDuration, runDateTime, shortRunTime, type ScriptExecution,
} from './scriptRun';
import { ScriptScope } from './ScriptScope';

type T = TFunction<'scripts'>;

/** The name leads to the script while there is one: a deleted script has no ownership left. */
function ScriptName({ run, extra, nested }: { run: ScriptExecution; extra?: string; nested: boolean }) {
  const exists = typeof run.scriptIsSystem === 'boolean';
  return (
    <div className="flex min-w-0 max-w-64 flex-wrap items-center gap-x-2 gap-y-1">
      <span className="min-w-0 wrap-break-word font-medium">
        {exists && run.scriptId ? <EntityLink kind="script" id={run.scriptId} name={run.scriptName} /> : run.scriptName}
      </span>
      {/* #9935 — tells a catalog script and its imported copy apart. A nested run stands under the row that already says it. */}
      {exists && !nested && (
        <ScriptScope
          testId={`script-run-source-${run.id}`}
          isSystem={run.scriptIsSystem === true}
          orgId={run.scriptOrgId ?? null}
          partnerId={run.scriptPartnerId ?? null}
        />
      )}
      {extra && <span className="text-xs text-muted-foreground">{extra}</span>}
    </div>
  );
}

/** "Expires in 6 days" for a run that waits for its device (#13116). */
export function RunExpiry({ run, timezone, testId = `execution-expiry-${run.id}` }: { run: ScriptExecution; timezone?: string; testId?: string }) {
  const { t } = useTranslation('scripts');
  const expires = expiryOf(run);
  if (!expires) return null;
  return (
    <p className="mt-1 text-xs text-muted-foreground" title={runDateTime(expires.toISOString(), timezone)} data-testid={testId}>
      {t('executionHistory.expires', { when: formatRelativeTime(expires) })}
    </p>
  );
}

function RunStatus({ run, timezone }: { run: ScriptExecution; timezone?: string }) {
  const { t } = useTranslation('scripts');
  // #14316 — past its delivery deadline a run that waits takes the look of the failed one it is about to be.
  const shown = resolveEffectiveExecutionStatus(run.status, run.deliverBy);
  const config = Object.hasOwn(executionRowStatusConfig, shown) ? executionRowStatusConfig[shown] : null;
  const Icon = config?.icon;
  const reason = executionReason(run) ?? (isPastDeadline(run.status, run.deliverBy) ? t('executionDetails.statusDescription.notPickedUp') : null);
  return (
    <>
      <span
        data-testid={`execution-status-${run.id}`}
        className={cn(
          'inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium',
          config?.color ?? CHIP_TONE.neutral,
        )}
      >
        {Icon && <Icon className={cn('h-3 w-3 shrink-0', (shown === 'running' || shown === 'cancelling') && 'animate-spin')} aria-hidden="true" />}
        {config
          ? t(/* i18n-dynamic */ `executionHistory.${resolveExecutionStatusLabel(run.status, run.cancelState, run.deviceStatus, run.deliverBy)}`)
          : run.status}
      </span>
      {reason && <p className="mt-1 line-clamp-2 max-w-xs text-xs text-muted-foreground wrap-break-word" title={reason}>{reason}</p>}
      <RunExpiry run={run} timezone={timezone} />
    </>
  );
}

const neverRan = (run: ScriptExecution) => isCancelledBeforeDelivery(run.status, run.cancelPrevStatus);

export interface RunColumnsOptions {
  t: T;
  timezone?: string;
  /** Sort keys are given only where the list says what it orders. */
  sortable: boolean;
  /** The heading of the start: "Last run" where a row stands for a script. */
  startedLabel?: string;
  /** What stands beside the script's name: how many runs its row stands for. */
  besideScript?(run: ScriptExecution): string | undefined;
  /** The run stands under another run of its script. */
  isNested?(run: ScriptExecution): boolean;
  /** One line of what the script wrote last; only a list that reads the output has it. */
  lastOutput?(run: ScriptExecution): string;
  /** Reads who decided a run, when its chip is opened. */
  loadOrigin?(run: ScriptExecution): Promise<AiOriginSummaryDto | null>;
}

export type RunColumnId = 'script' | 'device' | 'status' | 'lastOutput' | 'started' | 'completed' | 'duration' | 'exitCode';

/** `first` is the column that names the row: the device on the page of a script, the script on a device. The other one is left out. */
export function scriptRunColumns(
  first: 'script' | 'device',
  { t, timezone, sortable, startedLabel, besideScript, isNested, lastOutput, loadOrigin }: RunColumnsOptions,
): ListColumn<ScriptExecution>[] {
  const sort = (sortKey: string) => (sortable ? { sortKey } : {});
  const time = (value: string) => <span title={runDateTime(value, timezone)}>{shortRunTime(value, t, timezone)}</span>;
  const naming: ListColumn<ScriptExecution> = first === 'script'
    ? {
        id: 'script', label: t('executionHistory.headers.script'), locked: true, card: 'title', ...sort('scriptName'),
        cell: (run) => <ScriptName run={run} extra={besideScript?.(run)} nested={isNested?.(run) ?? false} />,
      }
    : {
        id: 'device', label: t('common:labels.device'), locked: true, card: 'title', ...sort('device'),
        cell: (run) => (
          <DeviceCell
            device={{ id: run.deviceId, name: executionDeviceName(run), hostname: run.deviceHostname, status: run.deviceStatus }}
            showOrg={false}
          />
        ),
      };
  return [
    naming,
    { id: 'status', label: t('common:labels.status'), ...sort('status'), cell: (run) => <RunStatus run={run} timezone={timezone} /> },
    ...(lastOutput ? [{
      id: 'lastOutput', label: t('executionHistory.headers.lastOutput'),
      cell: (run: ScriptExecution) => {
        const line = lastOutput(run);
        if (line) return <span className="line-clamp-2 max-w-xs font-mono text-xs text-muted-foreground wrap-break-word" title={line}>{line}</span>;
        return run.outputPurgedAt || !isExecutionFinished(run.status) ? <MissingValue reason="notApplicable" /> : <MissingValue reason="none" />;
      },
    } satisfies ListColumn<ScriptExecution>] : []),
    {
      id: 'started', label: startedLabel ?? t('executionHistory.headers.started'), ...sort('startedAt'),
      cell: (run) => (
        <div className="text-muted-foreground">
          {run.startedAt && !neverRan(run)
            ? time(run.startedAt)
            : run.createdAt
              ? <span title={runDateTime(run.createdAt, timezone)}>{t('executionHistory.requested', { time: shortRunTime(run.createdAt, t, timezone) })}</span>
              : <MissingValue reason="notReported" />}
          {run.aiInitiatorKind && (
            <div className="mt-1">
              <AiInitiatorChip kind={run.aiInitiatorKind} loadOrigin={run.hasAiOrigin && loadOrigin ? () => loadOrigin(run) : undefined} />
            </div>
          )}
        </div>
      ),
    },
    {
      id: 'completed', label: t('executionHistory.headers.completed'),
      cell: (run) => (
        <span className="text-muted-foreground">
          {run.completedAt ? time(run.completedAt) : <MissingValue reason={isExecutionFinished(run.status) ? 'notReported' : 'notApplicable'} />}
        </span>
      ),
    },
    {
      id: 'duration', label: t('executionHistory.headers.duration'), ...sort('duration'),
      cell: (run) => {
        const seconds = computeDurationSeconds(run);
        return (
          <span className="text-muted-foreground">
            {neverRan(run) ? t('executionDetails.fields.durationNotRun')
              : run.status === 'running' ? (
                <span className="inline-flex items-center gap-1">
                  <Clock className="h-3 w-3 animate-pulse" aria-hidden="true" />
                  {t('executionHistory.status.running')}
                </span>
              ) : seconds !== undefined ? formatDuration(seconds)
              : <MissingValue reason={isExecutionFinished(run.status) ? 'notReported' : 'notApplicable'} />}
          </span>
        );
      },
    },
    { id: 'exitCode', label: t('executionHistory.headers.exitCode'), ...sort('exitCode'), cell: (run) => <ExitCode run={run} /> },
  ];
}

/** The exit code, in the list and in the details window. */
export function ExitCode({ run }: { run: ScriptExecution }) {
  if (run.exitCode == null || neverRan(run)) {
    return <MissingValue reason={isExecutionFinished(run.status) && !neverRan(run) ? 'notReported' : 'notApplicable'} />;
  }
  return (
    <span className={cn(
      'inline-flex items-center rounded px-2 py-0.5 font-mono text-xs',
      run.exitCode === 0 ? 'bg-success/15 text-success-ink' : 'bg-destructive/15 text-destructive-ink',
    )}>
      {run.exitCode}
    </span>
  );
}
