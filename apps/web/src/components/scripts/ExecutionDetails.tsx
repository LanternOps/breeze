import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { X, ChevronDown, ChevronUp, Copy, Check, Loader2, Terminal, AlertOctagon, ListChecks, RotateCcw, Square } from 'lucide-react';
import { cn } from '@/lib/utils';
import { OrgName, useOrgName } from './ScriptScope';
import {
  computeDurationSeconds, executionDeviceName, executionReason, formatDuration, isStoppable, runDateTime,
  type ScriptCustomFieldWriteResult, type ScriptExecution,
} from './scriptRun';
import { ExitCode, RunExpiry } from './scriptRunColumns';
import type { RunRecordState } from './useOpenRun';
import {
  executionDetailStatusConfig, isExecutionFinished, isPastDeadline, resolveEffectiveExecutionStatus, resolveExecutionStatusDescription, resolveExecutionStatusLabel,
} from './executionStatus';
import { AiInitiatorChip } from '@/components/common/AiInitiatorChip';
import { RunContextChip } from '@/components/common/RunContext';
import RestorePointInline from '../restorePoints/RestorePointInline';
import { Dialog } from '@/components/shared/Dialog';
import { DeviceCell } from '@/components/shared/list';
import { MissingValue } from '@/components/shared/states';
import ReadFailed from '@/components/shared/ReadFailed';
import { isCancelledBeforeDelivery, type AiOriginSummaryDto } from '@breeze/shared';

type ExecutionDetailsProps = {
  execution: ScriptExecution;
  onClose: () => void;
  timezone?: string;
  /**
   * #4885 — "Run again": the run dialog with this run's device and parameters.
   * Left out (and no button drawn) where the viewer may not run scripts.
   */
  onRunAgain?: (execution: ScriptExecution) => void;
  /** #4767 — opens the stop question about this run. Left out where the viewer may not stop it. */
  onStop?: (execution: ScriptExecution) => void;
  /** How far the read of the run's own record is, which a list leaves out. */
  record?: RunRecordState;
  onReadAgain?: () => unknown;
  /** The run could not be read again several times: what is shown may be from before. */
  mayBeOld?: boolean;
  /** The list that the run was opened from sends the output with each run: it is known without the record. */
  listHasOutput?: boolean;
  /** Reads who decided the run, when its chip is opened. */
  loadOrigin?: (execution: ScriptExecution) => Promise<AiOriginSummaryDto | null>;
};

function normalizeOutput(raw: string): string {
  let s = raw;
  // Strip surrounding quotes from double-serialized JSON strings
  if (s.startsWith('"') && s.endsWith('"')) {
    try { s = JSON.parse(s); } catch { /* not valid JSON, leave as-is */ }
  }
  // Convert literal escape sequences to actual characters
  s = s.replace(/\\r\\n/g, '\n').replace(/\\r/g, '\r').replace(/\\n/g, '\n').replace(/\\t/g, '\t');
  return s;
}

export function OutputSection({
  title,
  content,
  icon: Icon,
  defaultOpen = true,
  variant = 'default',
  purgedNote
}: {
  title: string;
  content?: string | null;
  icon: typeof Terminal;
  defaultOpen?: boolean;
  variant?: 'default' | 'error';
  purgedNote?: string;
}) {
  const { t } = useTranslation('scripts');
  const [isOpen, setIsOpen] = useState(defaultOpen);
  const [copied, setCopied] = useState(false);
  const normalized = content ? normalizeOutput(content) : content;

  const handleCopy = async () => {
    if (!normalized) return;
    try {
      await navigator.clipboard.writeText(normalized!);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch (err) {
      console.error('Failed to copy:', err);
    }
  };

  const isEmpty = !normalized || normalized.trim() === '';

  return (
    <div className={cn(
      'rounded-md border',
      variant === 'error' && normalized && 'border-destructive/40'
    )}>
      <button
        type="button"
        onClick={() => setIsOpen(!isOpen)}
        className={cn(
          'flex w-full items-center justify-between px-4 py-3 text-left transition',
          isOpen ? 'border-b' : '',
          variant === 'error' && normalized ? 'bg-destructive/5' : 'bg-muted/20'
        )}
      >
        <div className="flex items-center gap-2">
          <Icon className={cn(
            'h-4 w-4',
            variant === 'error' && normalized ? 'text-destructive' : 'text-muted-foreground'
          )} />
          <span className={cn(
            'text-sm font-medium',
            variant === 'error' && normalized && 'text-destructive'
          )}>
            {title}
          </span>
          {/* sweep E5: with defaultOpen the body already renders "No output"
              a few lines down — showing this header marker too duplicated
              the same fact twice at once. Reserve it for the collapsed
              header, where it is the only signal the section is empty. */}
          {isEmpty && !isOpen && (
            <span className="text-xs text-muted-foreground">{t('executionDetails.output.emptyMarker')}</span>
          )}
        </div>
        <div className="flex items-center gap-2">
          {!isEmpty && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                handleCopy();
              }}
              className="flex h-7 w-7 items-center justify-center rounded hover:bg-muted"
              title={t('executionDetails.actions.copyToClipboard')}
            >
              {copied ? (
                <Check className="h-4 w-4 text-success" />
              ) : (
                <Copy className="h-4 w-4 text-muted-foreground" />
              )}
            </button>
          )}
          {isOpen ? (
            <ChevronUp className="h-4 w-4 text-muted-foreground" />
          ) : (
            <ChevronDown className="h-4 w-4 text-muted-foreground" />
          )}
        </div>
      </button>
      {isOpen && (
        <div className="p-4">
          {isEmpty ? (
            <p className="text-sm text-muted-foreground italic">{purgedNote ?? t('executionDetails.output.noOutput')}</p>
          ) : (
            <pre className={cn(
              'overflow-x-auto rounded-md p-4 text-sm font-mono whitespace-pre-wrap wrap-break-word',
              variant === 'error' ? 'bg-destructive/5 text-destructive' : 'bg-muted/40 text-foreground'
            )}>
              {normalized}
            </pre>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * #2698 — the per-run outcome of the script custom-field write-back. Renders
 * nothing when the execution emitted no `::breeze:custom-fields::` marker
 * (`result` is null/undefined). Rejections are always shown when present,
 * even if nothing was applied — a silently-rejected write is exactly the
 * failure mode this panel exists to surface.
 */
export function CustomFieldWriteSummarySection({
  result
}: {
  result?: ScriptCustomFieldWriteResult | null;
}) {
  const { t } = useTranslation('scripts');
  if (!result) return null;

  // Defensive: the API's declared type guarantees both arrays, but this
  // value is unvalidated `response.json()` output (ScriptExecutionsPage's
  // detail fetch spreads it straight into state) — a version-skewed or
  // partially-serialized payload missing one array must not crash the
  // whole detail modal.
  const applied = result.applied ?? [];
  const rejected = result.rejected ?? [];
  const hasApplied = applied.length > 0;
  const hasRejected = rejected.length > 0;

  return (
    <div className="space-y-2">
      <h3 className="flex items-center gap-2 text-sm font-semibold">
        <ListChecks className="h-4 w-4 text-muted-foreground" />
        {t('executionDetails.customFields.title')}
      </h3>
      <div className="rounded-md border">
        <div className="space-y-3 p-4">
          <div data-testid="exec-custom-fields-applied">
            <p className="text-xs font-medium text-muted-foreground">
              {t('executionDetails.customFields.applied')}
            </p>
            {hasApplied ? (
              <div className="mt-1 flex flex-wrap gap-1">
                {applied.map((key) => (
                  <code
                    key={key}
                    className="rounded bg-success/15 px-1.5 py-0.5 text-xs text-success"
                  >
                    {key}
                  </code>
                ))}
              </div>
            ) : (
              <p className="mt-1 text-sm italic text-muted-foreground">
                {t('executionDetails.customFields.none')}
              </p>
            )}
          </div>
          {hasRejected && (
            <div data-testid="exec-custom-fields-rejected">
              <p className="text-xs font-medium text-muted-foreground">
                {t('executionDetails.customFields.rejected')}
              </p>
              <ul className="mt-1 space-y-1">
                {rejected.map((r) => (
                  <li key={r.key} className="text-sm">
                    <code className="rounded bg-destructive/15 px-1.5 py-0.5 text-xs text-destructive">
                      {r.key}
                    </code>
                    <span className="ml-2 text-muted-foreground">
                      {t(
                        /* i18n-dynamic */ `executionDetails.customFields.reasons.${r.reason}`,
                        { defaultValue: r.reason }
                      )}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

/** One thing known about the run. */
function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0 rounded-md border bg-muted/20 p-4">
      <p className="text-xs font-medium text-muted-foreground">{label}</p>
      <div className="mt-1 text-sm font-medium">{children}</div>
    </div>
  );
}

/** One run of a script, whichever list it was opened from. What the answer does not have is not drawn. */
export default function ExecutionDetails({
  execution,
  onClose,
  timezone,
  onRunAgain,
  onStop,
  record = 'ready',
  onReadAgain,
  mayBeOld = false,
  listHasOutput = false,
  loadOrigin,
}: ExecutionDetailsProps) {
  const { t } = useTranslation('scripts');
  const deviceOrgName = useOrgName(execution.deviceOrgId);

  // #14316 — past its delivery deadline a run that waits reads as the failed one it is about to be.
  const shownStatus = resolveEffectiveExecutionStatus(execution.status, execution.deliverBy);
  const known = Object.hasOwn(executionDetailStatusConfig, shownStatus);
  const config = executionDetailStatusConfig[known ? shownStatus : 'pending'];
  const StatusIcon = config.icon;
  const isCancelling = execution.status === 'cancelling';
  // #13159 — cancelled while still queued: nothing ran, so no duration/exit.
  const neverRan = isCancelledBeforeDelivery(execution.status, execution.cancelPrevStatus);
  const finished = isExecutionFinished(execution.status);
  // It did not run, and the banner says why: there is no output to wait for or to miss.
  const notPickedUp = isPastDeadline(execution.status, execution.deliverBy);
  const noValue = <MissingValue reason={finished && !neverRan ? 'notReported' : 'notApplicable'} />;
  const seconds = computeDurationSeconds(execution);
  const reason = executionReason(execution);
  const parameters = Object.entries(execution.parameters ?? {});
  const purgedNote = execution.outputPurgedAt
    ? t('executionDetails.output.purged', { date: runDateTime(execution.outputPurgedAt, timezone) })
    : undefined;

  // "No output" is a claim about the run: only a finished run whose output was
  // read can make it. Output that is already there is shown beside the notice.
  const outputNotice = record !== 'ready' && !listHasOutput
    ? record
    : finished ? null : 'waiting';

  return (
    <Dialog open onClose={onClose} title={t('executionDetails.title')} labelledBy="execution-details-title" maxWidth="4xl" className="flex max-h-[90vh] flex-col overflow-hidden">
      {/* Header */}
      <div className="flex items-center justify-between border-b px-6 py-4">
        <div>
          <h2 id="execution-details-title" className="text-lg font-semibold">{t('executionDetails.title')}</h2>
          <p className="text-sm text-muted-foreground">{execution.scriptName}</p>
        </div>
        <div className="flex items-center gap-2">
          {onStop && (isStoppable(execution) || isCancelling) && (
            <button
              type="button"
              data-testid="cancel-execution"
              disabled={isCancelling}
              onClick={() => onStop(execution)}
              className="flex h-9 items-center gap-1.5 rounded-md border px-3 text-sm font-medium text-destructive transition hover:bg-destructive/10 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {isCancelling ? <Loader2 className="h-4 w-4 animate-spin" /> : <Square className="h-4 w-4" />}
              {isCancelling ? t('executionHistory.status.cancelling') : t('executionHistory.actions.stop')}
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            aria-label={t('common:actions.close')}
            className="flex h-8 w-8 items-center justify-center rounded-md hover:bg-muted"
          >
            <X className="h-5 w-5" />
          </button>
        </div>
      </div>

      {/* Content */}
      <div className="flex-1 overflow-y-auto p-6 space-y-6">
        {/* Status Banner */}
        <div className={cn(
          'rounded-md p-4',
          config.bgColor
        )}>
          <div className="flex items-center gap-3">
            <StatusIcon className={cn(
              'h-6 w-6',
              config.color,
              (shownStatus === 'running' || shownStatus === 'cancelling') && 'animate-spin'
            )} />
            <div>
              <p className={cn(
                'text-lg font-semibold',
                config.color
              )}>
                {known
                  ? t(/* i18n-dynamic */ `executionDetails.${resolveExecutionStatusLabel(execution.status, execution.cancelState, execution.deviceStatus, execution.deliverBy)}`)
                  : execution.status}
              </p>
              {known && (
                <p className="text-sm text-muted-foreground">
                  {t(/* i18n-dynamic */ `executionDetails.${resolveExecutionStatusDescription(execution.status, execution.deviceStatus, execution.cancelPrevStatus, execution.deliverBy)}`)}
                </p>
              )}
              <RunExpiry run={execution} timezone={timezone} testId="execution-expiry" />
              {reason && <p className="mt-1 text-sm wrap-break-word" data-testid="execution-reason">{reason}</p>}
            </div>
          </div>
        </div>

        {mayBeOld && onReadAgain && (
          <ReadFailed
            variant="warning"
            message={t('common:stateParts.error.refreshFailed')}
            onRetry={onReadAgain}
            testId="execution-details-stale"
          />
        )}
        {record === 'error' && listHasOutput && onReadAgain && (
          <ReadFailed
            variant="warning"
            message={t('executionDetails.partial')}
            onRetry={onReadAgain}
            testId="execution-details-partial"
          />
        )}

        {/* Metadata Grid */}
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <Fact label={t('common:labels.device')}>
            <DeviceCell
              device={{ id: execution.deviceId, name: executionDeviceName(execution), hostname: execution.deviceHostname, status: execution.deviceStatus }}
              showOrg={false}
            />
          </Fact>
          {execution.deviceOrgId && deviceOrgName && (
            <Fact label={t('common:labels.organization')}><OrgName orgId={execution.deviceOrgId} name={deviceOrgName} /></Fact>
          )}
          {/* #5022 W02 — who decided the run stands beside the run context, never in its place. */}
          <Fact label={t('executionDetails.fields.runAs')}>
            <span className="flex flex-wrap items-center gap-1.5">
              <RunContextChip runAs={execution.runAs} targetSessionId={execution.targetSessionId} />
              {execution.aiInitiatorKind && (
                <AiInitiatorChip
                  kind={execution.aiInitiatorKind}
                  loadOrigin={execution.hasAiOrigin && loadOrigin ? () => loadOrigin(execution) : undefined}
                />
              )}
            </span>
          </Fact>
          {(!execution.startedAt || neverRan) && execution.createdAt && (
            <Fact label={t('executionDetails.fields.requestedAt')}>{runDateTime(execution.createdAt, timezone)}</Fact>
          )}
          <Fact label={t('executionDetails.fields.startedAt')}>
            {execution.startedAt && !neverRan ? runDateTime(execution.startedAt, timezone) : noValue}
          </Fact>
          <Fact label={t('executionDetails.fields.duration')}>
            {neverRan ? (
              <span className="text-muted-foreground">{t('executionDetails.fields.durationNotRun')}</span>
            ) : execution.status === 'running' ? (
              <span className="flex items-center gap-1">
                <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
                {t('executionDetails.status.running')}
              </span>
            ) : seconds !== undefined ? formatDuration(seconds) : noValue}
          </Fact>
          <Fact label={t('executionDetails.fields.exitCode')}><ExitCode run={execution} /></Fact>
          {execution.completedAt && (
            <Fact label={t('executionDetails.fields.completedAt')}>{runDateTime(execution.completedAt, timezone)}</Fact>
          )}
        </div>

        {parameters.length > 0 && (
          <div className="space-y-2" data-testid="execution-parameters">
            <h3 className="text-sm font-semibold">{t('executionDetails.fields.parameters')}</h3>
            <dl className="divide-y rounded-md border text-sm">
              {parameters.map(([name, value]) => (
                <div key={name} className="grid gap-x-4 gap-y-1 px-4 py-2 sm:grid-cols-3">
                  <dt className="min-w-0 text-muted-foreground wrap-break-word">{name}</dt>
                  <dd className="min-w-0 whitespace-pre-wrap font-mono wrap-break-word sm:col-span-2">
                    {value === '' || value === null ? <MissingValue reason="none" /> : typeof value === 'object' ? JSON.stringify(value) : String(value)}
                  </dd>
                </div>
              ))}
            </dl>
          </div>
        )}

        <RestorePointInline outcome={execution.restorePoint} />

        {/* Output Sections */}
        {!notPickedUp && <div className="space-y-4">
          <h3 className="text-sm font-semibold">{t('executionDetails.output.title')}</h3>

          {outputNotice === 'loading' && (
            <p role="status" className="flex items-center gap-2 rounded-md border p-4 text-sm text-muted-foreground" data-testid="execution-output-loading">
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
              {t('executionDetails.output.loading')}
            </p>
          )}
          {outputNotice === 'waiting' && (
            <p className="rounded-md border p-4 text-sm text-muted-foreground" data-testid="execution-output-waiting">
              {t('executionDetails.output.waiting')}
            </p>
          )}
          {outputNotice === 'error' && (
            <div role="alert" className="flex flex-wrap items-center gap-3 rounded-md border border-destructive/40 bg-destructive/10 p-4 text-sm text-destructive" data-testid="execution-output-error">
              <span>{t('executionDetails.output.loadFailed')}</span>
              {onReadAgain && (
                <button type="button" onClick={onReadAgain} className="rounded-md border border-current px-3 py-1 font-medium hover:bg-destructive/10">
                  {t('common:actions.retry')}
                </button>
              )}
            </div>
          )}
          {(outputNotice === null || execution.stdout) && (
            <OutputSection
              title={t('executionDetails.output.stdout')}
              content={execution.stdout}
              icon={Terminal}
              defaultOpen={true}
              purgedNote={purgedNote}
            />
          )}
          {(outputNotice === null || execution.stderr) && (
            <OutputSection
              title={t('executionDetails.output.stderr')}
              content={execution.stderr}
              icon={AlertOctagon}
              defaultOpen={!!execution.stderr}
              variant="error"
              purgedNote={purgedNote}
            />
          )}
        </div>}

        <CustomFieldWriteSummarySection result={execution.customFieldResult} />
      </div>

      {/* Footer */}
      <div className="flex items-center justify-end gap-3 border-t px-6 py-4">
        {onRunAgain && (
          <button
            type="button"
            data-testid="execution-run-again"
            onClick={() => onRunAgain(execution)}
            className="inline-flex h-10 items-center gap-1.5 rounded-md border px-4 text-sm font-medium transition hover:bg-muted"
          >
            <RotateCcw className="h-4 w-4" />
            {t('executionDetails.actions.runAgain')}
          </button>
        )}
        <button
          type="button"
          onClick={onClose}
          className="h-10 rounded-md border px-4 text-sm font-medium text-muted-foreground transition hover:text-foreground"
        >
          {t('common:actions.close')}
        </button>
      </div>
    </Dialog>
  );
}
