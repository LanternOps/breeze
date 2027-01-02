import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import '@/lib/i18n';
import { Clock, Download, ExternalLink, Loader2 } from 'lucide-react';
import RunSummaryMarkdown from './RunSummaryMarkdown';
import { fetchWithAuth } from '../../stores/auth';
import { exportReport, getBrowserTimezone } from '../reports/reportExport';
import { formatDate, formatDateTime, formatTime } from '@/lib/dateTimeFormat';
import { formatCurrency, formatNumber } from '@/lib/i18n/format';
// Execution plane W05 (spec §5.8). Both render null when empty, so every
// pre-existing run's page is unchanged.
import RunArtifactsSection from './RunArtifactsSection';
import RunWorkspaceSection from './RunWorkspaceSection';
import RunChainSection, { analysisScopeLabel } from './RunChainSection';
import { badgeClass, isUnreviewedTerminalStatus, runStatusTone, verdictTone } from './statusBadge';
import { EntityLink } from '../shared/EntityLink';
import type { StatusPillRole } from '../billing/shared/statusPillRoles';
import ReadFailed from '../shared/ReadFailed';
import { RecordFacts, RecordPage, type RecordFact, type RecordHeaderSpec, type RecordStatus } from '../shared/record';
import { LoadErrorState, StateRegion, loadErrorFromStatus, loadErrorFromThrown, type LoadError } from '../shared/states';
import { DeviceCell } from '../shared/list';
import { reportRunHref } from '../reports/series/listModel';
import { RunTrigger } from './RunTrigger';
import { deviceDisplayLabel } from '@/lib/deviceDisplayLabel';
import {
  AI_SWEEP_KINDS,
  AI_SWEEP_SEVERITIES,
  PATCH_FAILURE_CLASSES,
  PATCH_INELIGIBLE_REASONS,
  PATCH_PLAN_ITEM_CLASSES,
  PATCH_PLAN_REFUSAL_REASONS,
} from '@breeze/shared';
import type {
  AiAgentRunDetailDto,
  AiAgentRunLedgerEntryDto,
  AiAgentRunNarrativeDeliveryDto,
  AiAgentRunPatchItemDto,
  AiAgentRunStatus,
  AiAgentRunSweepFindingDto,
  AiAgentRunTraceEntryDto,
  AiSweepKind,
  AiSweepSeverity,
  ExposureBudgetDto,
  FleetDesignReportSummary,
  NarrativeSection,
  OrgNarrativeReportSummary,
  PatchIneligibleReason,
  SweepProposalReason,
} from '@breeze/shared';
import { TicketProposalCard } from './TicketProposalCard';
import { readWispProvenance, wispGrantorLabel } from '../wisp/wispProvenance';
import { isStoppableRunStatus, stopReasonLabel, useStopRun } from './StopRunControl';
import { RunAgainButton, useCanRunAgain } from './RunAgainControl';
import { runFailureReason } from './runFailureReason';

interface RunDetailPageProps {
  runId: string;
}

/** Every status NOT in this set is "live" — mirrors RunsListPage's
 * TERMINAL_RUN_STATUSES so both surfaces agree on when a run stops updating. */
const TERMINAL_RUN_STATUSES = new Set<AiAgentRunStatus>([
  'completed', 'failed', 'cancelled', 'expired', 'skipped', 'blocked',
]);
function isLiveRunStatus(status: AiAgentRunStatus): boolean {
  return !TERMINAL_RUN_STATUSES.has(status);
}

/** The colour of the runs list, in the five roles of a record's status. */
function statusRole(status: AiAgentRunStatus): StatusPillRole {
  const tone = runStatusTone(status);
  return tone === 'muted' || tone === 'accent' ? 'neutral' : tone;
}

const DETAIL_POLL_INTERVAL_MS = 5_000;

/** See RunsListPage's `LiveIndicator` — same decorative-dot + sr-only-label
 * contract, duplicated locally rather than shared since it is a two-line
 * component and these two files intentionally don't share a module. */
function LiveIndicator({ label }: { label: string }) {
  return (
    <span className="ml-1.5 inline-flex items-center" data-testid="run-live-indicator">
      <span className="relative flex h-2 w-2" aria-hidden="true">
        <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-sky-500 opacity-75" />
        <span className="relative inline-flex h-2 w-2 rounded-full bg-sky-500" />
      </span>
      <span className="sr-only">{label}</span>
    </span>
  );
}

/**
 * UI critique finding #4: this used to floor everything through
 * `Math.round(ms / 1000)`, so a 250 ms tool call rendered as "0s" — which
 * reads as "took no time at all" rather than "took a quarter of a second".
 * Under a second we print the milliseconds instead; from a second up, the
 * familiar m/s form.
 */
function formatDuration(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms)) return '—';
  if (ms < 1000) return `${Math.max(0, Math.round(ms))}ms`;
  const totalSeconds = Math.round(ms / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return minutes > 0 ? `${minutes}m ${seconds}s` : `${seconds}s`;
}

function verdictLabel(t: (key: string) => string, value: string | null, status?: string | null): string {
  // #13285: never tell the reader a run that did not finish reviewed nothing-needed.
  if (isUnreviewedTerminalStatus(status) && (value === null || value === 'no_action')) {
    return t('aiAgentsPage.runs.verdicts.none');
  }
  switch (value) {
    case 'remediated':
      return t('aiAgentsPage.runs.verdicts.remediated');
    case 'needs_attention':
      return t('aiAgentsPage.runs.verdicts.needs_attention');
    case 'partial':
      return t('aiAgentsPage.runs.verdicts.partial');
    case 'no_action':
      return t('aiAgentsPage.runs.verdicts.no_action');
    default:
      return t('aiAgentsPage.runs.verdicts.pending');
  }
}

function statusLabel(t: (key: string) => string, value: string): string {
  switch (value) {
    case 'queued':
      return t('aiAgentsPage.runs.statuses.queued');
    case 'running':
      return t('aiAgentsPage.runs.statuses.running');
    case 'awaiting_approval':
      return t('aiAgentsPage.runs.statuses.awaiting_approval');
    case 'completed':
      return t('aiAgentsPage.runs.statuses.completed');
    case 'failed':
      return t('aiAgentsPage.runs.statuses.failed');
    case 'cancelled':
      return t('aiAgentsPage.runs.statuses.cancelled');
    case 'expired':
      return t('aiAgentsPage.runs.statuses.expired');
    case 'skipped':
      return t('aiAgentsPage.runs.statuses.skipped');
    case 'blocked':
      return t('aiAgentsPage.runs.statuses.blocked');
    default:
      return value;
  }
}

function triggerLabel(t: (key: string) => string, value: string): string {
  switch (value) {
    case 'alert':
      return t('aiAgentsPage.runs.triggers.alert');
    case 'manual':
      return t('aiAgentsPage.runs.triggers.manual');
    case 'schedule':
      return t('aiAgentsPage.runs.triggers.schedule');
    case 'ticket':
      return t('aiAgentsPage.runs.triggers.ticket');
    case 'anomaly':
      return t('aiAgentsPage.runs.triggers.anomaly');
    default:
      return value;
  }
}

/** `AiAgentRunLedgerEntryDto.status` (`AiToolStatus`) → i18n label, so the
 * ledger never prints the raw enum token (critique finding #6). */
function ledgerStatusLabel(t: (key: string) => string, value: AiAgentRunLedgerEntryDto['status']): string {
  switch (value) {
    case 'pending':
      return t('aiAgentsRuns.detail.ledger.statuses.pending');
    case 'approved':
      return t('aiAgentsRuns.detail.ledger.statuses.approved');
    case 'executing':
      return t('aiAgentsRuns.detail.ledger.statuses.executing');
    case 'completed':
      return t('aiAgentsRuns.detail.ledger.statuses.completed');
    case 'failed':
      return t('aiAgentsRuns.detail.ledger.statuses.failed');
    case 'rejected':
      return t('aiAgentsRuns.detail.ledger.statuses.rejected');
    case 'refused':
      return t('aiAgentsRuns.detail.ledger.statuses.stopped');
    default:
      return value;
  }
}

/**
 * Craft-floor fix (nested cards are always wrong) — every in-card empty
 * state below (trace/ledger/intents) used to be a dashed-bordered
 * `EmptyState` nested INSIDE the section's own `rounded-lg border bg-card`
 * card, a border-on-a-border. Rendered as a plain muted note instead: a
 * short title line plus its description, no card of its own. Two separate
 * `<p>` elements (not one concatenated string) so each piece of text is
 * still independently queryable, matching how `EmptyState` exposed them.
 */
function InCardEmpty({ title, description, testId }: { title: string; description: string; testId?: string }) {
  return (
    <div className="mt-2" data-testid={testId}>
      <p className="text-sm font-medium text-foreground">{title}</p>
      <p className="mt-0.5 text-sm text-muted-foreground">{description}</p>
    </div>
  );
}

/** The same ledger entry, stacked, for viewports below `md` (UI critique
 *  finding #5 — the ledger had no mobile layout, unlike the sweep findings
 *  table it sits beside on this page). Mirrors `SweepFindingCard`'s divided
 *  list, not a nested bordered card. */
function LedgerEntryCard({
  entry,
  index,
  t,
}: {
  entry: AiAgentRunLedgerEntryDto;
  index: number;
  t: (key: string) => string;
}) {
  return (
    <li data-testid={`run-detail-ledger-card-${index}`} className="py-3 first:pt-0 last:pb-0">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-sm font-medium">{entry.toolName}</span>
        <span className="text-xs text-muted-foreground">{ledgerStatusLabel(t, entry.status)}</span>
      </div>
      <div className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
        <span>{formatDuration(entry.durationMs)}</span>
        <span>{formatDateTime(entry.createdAt)}</span>
      </div>
      {/* Finding #3 — destructive tone only when there IS an error; a
          healthy row's em dash must not read as an error too. */}
      {entry.errorMessage && (
        <p className="mt-1 text-xs text-destructive" data-testid={`run-detail-ledger-card-${index}-error`}>
          {entry.errorMessage}
        </p>
      )}
    </li>
  );
}

/**
 * The ledger's body, rendered twice like the sweep findings above: stacked
 * cards below `md`, a table from `md` up. Shared by both the collapsed
 * (`<details>`, finding #2) and plain rendering paths below so the two never
 * drift from each other.
 */
function LedgerTable({ ledger, t }: { ledger: AiAgentRunLedgerEntryDto[]; t: (key: string) => string }) {
  return (
    <>
      <ul className="mt-2 divide-y md:hidden" data-testid="run-detail-ledger-cards">
        {ledger.map((entry, index) => (
          <LedgerEntryCard key={index} entry={entry} index={index} t={t} />
        ))}
      </ul>
      <div className="mt-2 hidden overflow-x-auto md:block" data-testid="run-detail-ledger-table-wrapper">
        <table className="min-w-full divide-y text-sm" data-testid="run-detail-ledger">
          <thead>
            <tr className="text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              <th className="px-2 py-2">{t('aiAgentsPage.runs.detail.ledger.columns.tool')}</th>
              <th className="px-2 py-2">{t('aiAgentsPage.runs.detail.ledger.columns.status')}</th>
              <th className="px-2 py-2">{t('aiAgentsPage.runs.detail.ledger.columns.duration')}</th>
              <th className="px-2 py-2">{t('aiAgentsPage.runs.detail.ledger.columns.started')}</th>
              <th className="px-2 py-2">{t('aiAgentsPage.runs.detail.ledger.columns.error')}</th>
            </tr>
          </thead>
          <tbody className="divide-y">
            {ledger.map((entry, index) => (
              <tr key={index}>
                <td className="px-2 py-2 font-medium">{entry.toolName}</td>
                <td className="px-2 py-2 text-muted-foreground">{ledgerStatusLabel(t, entry.status)}</td>
                <td className="px-2 py-2 text-muted-foreground">{formatDuration(entry.durationMs)}</td>
                <td className="px-2 py-2 text-muted-foreground">{formatDateTime(entry.createdAt)}</td>
                {/* Finding #3 — was unconditionally `text-destructive`, so a
                    healthy row's em dash read as an error too. */}
                <td className={`px-2 py-2 ${entry.errorMessage ? 'text-destructive' : 'text-muted-foreground'}`}>
                  {entry.errorMessage ?? '—'}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}

/**
 * Execution plane W03 (spec §5.8) — the live progress step list fed by the
 * SAME `AiAgentRunDetailDto.progress` field the run detail poll already
 * carries. `null`/empty renders nothing: a finished run whose one-hour
 * window has expired, or any run from before this field existed, must not
 * show an empty "Progress" card.
 */
function RunProgressList({
  progress,
  t,
}: {
  progress: AiAgentRunDetailDto['progress'];
  t: (key: string) => string;
}) {
  if (!progress || progress.length === 0) return null;
  return (
    <section className="mt-4" data-testid="run-detail-progress">
      <h2 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
        {t('aiAgentsPage.runs.detail.progress.title')}
      </h2>
      <ol className="mt-2 space-y-1 text-sm">
        {progress.map((entry) => (
          <li
            key={entry.ordinal}
            className="flex flex-wrap items-baseline gap-2"
            data-testid={`run-detail-progress-${entry.ordinal}`}
          >
            <span className="text-xs tabular-nums text-muted-foreground">
              {formatTime(entry.at, { hour: '2-digit', minute: '2-digit', second: '2-digit' })}
            </span>
            <span>{entry.label}</span>
          </li>
        ))}
      </ol>
    </section>
  );
}

/**
 * `action_intents.status` → i18n label (UI critique finding #2). The eight
 * values come from `actionIntentStatusEnum`
 * (apps/api/src/db/schema/actionIntents.ts); five of them already have a
 * label on the ledger's `AiToolStatus` map and two more on the run-status
 * map, so this deliberately REUSES those keys rather than minting a parallel
 * set that would drift from them in translation.
 */
function intentStatusLabel(t: (key: string) => string, value: string): string {
  switch (value) {
    case 'pending_approval':
      return t('aiAgentsPage.runs.statuses.awaiting_approval');
    case 'approved':
      return t('aiAgentsRuns.detail.ledger.statuses.approved');
    case 'executing':
      return t('aiAgentsRuns.detail.ledger.statuses.executing');
    case 'completed':
      return t('aiAgentsRuns.detail.ledger.statuses.completed');
    case 'failed':
      return t('aiAgentsRuns.detail.ledger.statuses.failed');
    case 'rejected':
      return t('aiAgentsRuns.detail.ledger.statuses.rejected');
    case 'expired':
      return t('aiAgentsPage.runs.statuses.expired');
    case 'cancelled':
      return t('aiAgentsPage.runs.statuses.cancelled');
    default:
      return value;
  }
}

function traceKindLabel(t: (key: string) => string, kind: AiAgentRunTraceEntryDto['kind']): string {
  switch (kind) {
    case 'executed':
      return t('aiAgentsPage.runs.detail.trace.kinds.executed');
    case 'proposed':
      return t('aiAgentsPage.runs.detail.trace.kinds.proposed');
    case 'denied':
      return t('aiAgentsPage.runs.detail.trace.kinds.denied');
    default:
      return kind;
  }
}

function traceResultLabel(t: (key: string) => string, result: 'ok' | 'failed'): string {
  return result === 'ok' ? t('aiAgentsPage.runs.detail.trace.result.ok') : t('aiAgentsPage.runs.detail.trace.result.failed');
}

function executionLabel(t: (key: string) => string, value: string): string {
  switch (value) {
    case 'succeeded':
      return t('aiAgentsPage.runs.detail.trace.execution.succeeded');
    case 'failed':
      return t('aiAgentsPage.runs.detail.trace.execution.failed');
    case 'timeout':
      return t('aiAgentsPage.runs.detail.trace.execution.timeout');
    default:
      return t('aiAgentsPage.runs.detail.trace.execution.unknown');
  }
}

function verificationLabel(t: (key: string) => string, value: string): string {
  switch (value) {
    case 'passed':
      return t('aiAgentsPage.runs.detail.trace.verification.passed');
    case 'failed':
      return t('aiAgentsPage.runs.detail.trace.verification.failed');
    case 'inconclusive':
      return t('aiAgentsPage.runs.detail.trace.verification.inconclusive');
    default:
      return t('aiAgentsPage.runs.detail.trace.verification.skipped');
  }
}

function traceEntryBadgeClass(kind: AiAgentRunTraceEntryDto['kind']): string {
  switch (kind) {
    case 'executed':
      return badgeClass('info', { size: 'sm' });
    case 'proposed':
      return badgeClass('warning', { size: 'sm' });
    case 'denied':
      return badgeClass('danger', { size: 'sm' });
    default:
      return badgeClass('neutral', { size: 'sm' });
  }
}

/**
 * The stitched execution-trace entry row. `entry` is the SAFE projection
 * (`AiAgentRunTraceEntryDto`) — no field on any of its three variants can
 * ever carry a raw tool input/output, by construction (see the DTO file's
 * header comment). `intentsById` links a `proposed` entry with an
 * `intentId` onward to `/approvals`, never to the intent's own content.
 *
 * UI critique finding #6: the DTO carries a `durationMs` for an `executed`
 * entry but NO timestamp field on any of the three trace-entry variants
 * (`AiAgentRunTraceEntryDto` in packages/shared/src/types/aiAgentRuns.ts) —
 * there is nothing here to format. Rendering a start time is therefore out
 * of scope for this component; it needs a wire-level field added first.
 */
function TraceEntryRow({
  entry,
  index,
  t,
}: {
  entry: AiAgentRunTraceEntryDto;
  index: number;
  t: (key: string, opts?: Record<string, unknown>) => string;
}) {
  return (
    <li data-testid={`run-detail-trace-entry-${index}`} className="flex flex-col gap-1 border-b py-3 last:border-b-0">
      <div className="flex flex-wrap items-center gap-2">
        <span className={traceEntryBadgeClass(entry.kind)}>
          {traceKindLabel(t, entry.kind)}
        </span>
        <span className="font-medium">{entry.tool}</span>
        {entry.kind !== 'denied' && entry.action && (
          <span className="text-sm text-muted-foreground">{entry.action}</span>
        )}
      </div>

      {entry.kind === 'executed' && (
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <span>{traceResultLabel(t, entry.result)}</span>
          <span>·</span>
          <span>{formatDuration(entry.durationMs)}</span>
          {entry.execution && (
            <>
              <span>·</span>
              <span>{executionLabel(t, entry.execution)}</span>
            </>
          )}
          {entry.verification && (
            <>
              <span>·</span>
              <span>{verificationLabel(t, entry.verification)}</span>
            </>
          )}
          {entry.verifyDetail && <span className="w-full">{entry.verifyDetail}</span>}
          {(entry.actOpKey || entry.actTargetName) && (
            <span className="w-full" data-testid={`run-detail-trace-entry-${index}-target`}>
              {[entry.actOpKey, entry.actTargetName].filter(Boolean).join(' · ')}
            </span>
          )}
        </div>
      )}

      {entry.kind === 'proposed' && (
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          {entry.downgradeReason && <span>{entry.downgradeReason}</span>}
          {entry.intentError && <span className="text-destructive">{entry.intentError}</span>}
          {entry.intentId && (
            // bare-hash-anchor-exempt: run detail is its own page, a real cross-page link
            <a
              href={`/approvals#intent-${entry.intentId}`}
              data-testid={`run-detail-intent-link-${entry.intentId}`}
              className="text-primary hover:underline"
            >
              {t('aiAgentsPage.runs.detail.trace.viewApproval')}
            </a>
          )}
        </div>
      )}

      {entry.kind === 'denied' && (
        <p className="text-xs text-muted-foreground">{entry.reason}</p>
      )}
    </li>
  );
}

/**
 * Phase 2 wave P2-2 (#4189) — the sweep-findings surfaces.
 *
 * Same leak-impossible contract as the trace above: `AiAgentRunSweepDto` is
 * the SAFE projection (packages/shared/src/types/aiAgentRuns.ts), so nothing
 * rendered here can be a raw tool input/output. `evidence` is the bounded
 * scalar map the finding schema enforces and is rendered as a `<dl>` of
 * term/value pairs (never `JSON.stringify`d, which is how an unexpectedly
 * nested value would end up dumped verbatim into the DOM) — a `<dl>` rather
 * than a flattened "k: v · k: v" string so a screen reader gets real
 * term/value structure instead of one opaque run of text.
 */
const SWEEP_SEVERITY_BADGE: Record<AiSweepSeverity, string> = {
  critical: badgeClass('danger', { size: 'sm' }),
  high: badgeClass('warning', { size: 'sm' }),
  medium: badgeClass('warning', { size: 'sm' }),
  low: badgeClass('info', { size: 'sm' }),
  info: badgeClass('neutral', { size: 'sm' }),
};

/**
 * Every `reason` a non-created sweep proposal can carry (the gate order in
 * `projectSweep`/`sweepProposals`, #4189 Task 7), keyed to itself so `satisfies
 * Record<SweepProposalReason, true>` fails to compile if this map ever falls
 * out of sync with the shared union (#4458) — a member added or removed from
 * `SweepProposalReason` without a matching update here is a missing/excess
 * property error, not a silent runtime gap.
 */
const SWEEP_PROPOSAL_REASON_TOKENS = {
  device_not_in_evidence: true,
  device_not_in_org: true,
  not_allowlisted: true,
  no_eligible_approvers: true,
  intent_error: true,
  max_actions_per_run: true,
  intent_invalid_provenance: true,
  // #4442 W04 — the anti-substitution refusal: the device was in the sweep
  // evidence but the SUBJECT (service name, mount point, vulnerability ids)
  // the proposal named was not.
  subject_not_in_evidence: true,
} satisfies Record<SweepProposalReason, true>;

/**
 * Checked before the dynamic `t()` so an unrecognized token renders as itself
 * rather than as a raw `aiAgentsPage.runs.sweep.reasons.<token>` key path.
 */
const SWEEP_PROPOSAL_REASONS: readonly string[] = Object.keys(SWEEP_PROPOSAL_REASON_TOKENS);

/**
 * Checked before the dynamic `t()` so an unrecognized kind/severity (e.g. a
 * newer sweeper build reporting a kind this build's registry doesn't know
 * about yet) renders as the raw token rather than as an untranslated
 * `aiAgentsPage.runs.sweep.kinds.<token>`/`...severities.<token>` key path —
 * same contract as `SWEEP_PROPOSAL_REASONS` above.
 */
const SWEEP_KIND_TOKENS: readonly string[] = AI_SWEEP_KINDS;
const SWEEP_SEVERITY_TOKENS: readonly string[] = AI_SWEEP_SEVERITIES;

function sweepKindLabel(t: (key: string) => string, kind: AiSweepKind): string {
  if (!SWEEP_KIND_TOKENS.includes(kind)) return kind;
  return t(/* i18n-dynamic */ `aiAgentsPage.runs.sweep.kinds.${kind}`);
}

function sweepSeverityLabel(t: (key: string) => string, severity: AiSweepSeverity): string {
  if (!SWEEP_SEVERITY_TOKENS.includes(severity)) return severity;
  return t(/* i18n-dynamic */ `aiAgentsPage.runs.sweep.severities.${severity}`);
}

function sweepReasonLabel(t: (key: string) => string, reason: SweepProposalReason | null): string {
  if (!reason) return '—';
  if (!SWEEP_PROPOSAL_REASONS.includes(reason)) return reason;
  return t(/* i18n-dynamic */ `aiAgentsPage.runs.sweep.reasons.${reason}`);
}

// ---------------------------------------------------------------------------
// AI patch agent W01 (#5747) — the patch-plan surfaces.
//
// Same membership-checked dynamic `t()` contract as the sweep labels above: an
// item class or refusal reason this build's registry does not know renders as
// its raw token, never as a visible `aiAgentsPage.runs.patch.*` key path.
// ---------------------------------------------------------------------------
const PATCH_ITEM_CLASS_TOKENS: readonly string[] = PATCH_PLAN_ITEM_CLASSES;
const PATCH_REFUSAL_REASON_TOKENS: readonly string[] = PATCH_PLAN_REFUSAL_REASONS;
const PATCH_INELIGIBLE_REASON_TOKENS: readonly string[] = PATCH_INELIGIBLE_REASONS;
/** W03 (#5749): the six server-computed failure classes a chase/escalation quotes. */
const PATCH_FAILURE_CLASS_TOKENS: readonly string[] = PATCH_FAILURE_CLASSES;

function patchItemClassLabel(t: (key: string) => string, itemClass: string): string {
  if (!PATCH_ITEM_CLASS_TOKENS.includes(itemClass)) return itemClass;
  return t(/* i18n-dynamic */ `aiAgentsPage.runs.patch.classes.${itemClass}`);
}

function patchRefusalReasonLabel(t: (key: string) => string, reason: string): string {
  if (!PATCH_REFUSAL_REASON_TOKENS.includes(reason)) return reason;
  return t(/* i18n-dynamic */ `aiAgentsPage.runs.patch.reasons.${reason}`);
}

/**
 * W02 (#5748) — why `resolvePatchInstallEligibility` dropped one patch id
 * from a minted install card. Same membership-checked dynamic `t()` contract
 * as the two labels above.
 */
function patchIneligibleReasonLabel(t: (key: string) => string, reason: PatchIneligibleReason): string {
  if (!PATCH_INELIGIBLE_REASON_TOKENS.includes(reason)) return reason;
  return t(/* i18n-dynamic */ `aiAgentsPage.runs.patch.ineligible.${reason}`);
}

/** W03 (#5749) — same membership-checked dynamic `t()` contract as above. */
function patchFailureClassLabel(t: (key: string) => string, failureClass: string): string {
  if (!PATCH_FAILURE_CLASS_TOKENS.includes(failureClass)) return failureClass;
  return t(/* i18n-dynamic */ `aiAgentsPage.runs.patch.failureClasses.${failureClass}`);
}

/**
 * One plan item. A stacked card rather than a table row on purpose: the
 * detail is a full sentence (up to 1000 chars), which a six-column table
 * degrades into a horizontal scrollbar at every viewport below `lg` — the
 * exact UI-critique finding the sweep table had to grow a mobile list for.
 *
 * A REFUSED item is rendered, dimmed, with its reason. W01 mints no intents,
 * so nothing here is an action — an item the persister would not record is
 * still what the agent proposed, and hiding it would misreport the run.
 *
 * An item with NO disposition is a THIRD state, not a recorded one: the
 * finalizer's re-validation never completed (`patch_plan_persist_failed`), so
 * nothing about this item has been checked against the evidence or the
 * device's current org. Rendering it like a recorded item told the technician
 * the plan was confirmed when it was not — review finding on PR #5792.
 *
 * W02 (#5748) adds four more dispositions on top of the W01 three:
 * `intent_created` — the item became a pending approval card, linked to it;
 * `suppressed` — withheld because the same (device, patch) problem already
 * has a live or recently-decided card, shown WITH its reason rather than as a
 * silent gap; `cap_reached` — the run's action budget was already spent;
 * `error` — an intent was attempted and did not end up pending. Any item, of
 * any disposition, can also carry `droppedPatchIds` — patches the eligibility
 * resolver dropped off the card, each with why (never the raw patch id as
 * visible text).
 *
 * W03 (#5749): a `chase` or `escalation` item quotes the failure class and
 * attempt count the EVIDENCE computed (the persister refused any quote that
 * disagreed), rendered as a labelled line. An escalation carries an explicit
 * "needs a human" line and never an approve control — it mints nothing.
 */
function PatchPlanItem({
  item,
  intentStatus,
  t,
}: {
  item: AiAgentRunPatchItemDto;
  intentStatus?: string;
  t: (key: string, opts?: Record<string, unknown>) => string;
}) {
  const refused = item.disposition === 'refused';
  const suppressed = item.disposition === 'suppressed';
  const capReached = item.disposition === 'cap_reached';
  const intentError = item.disposition === 'error';
  const intentCreated = item.disposition === 'intent_created' && Boolean(item.intentId);
  // No disposition at all, OR a "card created" record whose card id did not
  // survive (projectPatch nulls a corrupt intentId): either way nothing here
  // is confirmed, so it must not read as a plain success.
  const unconfirmed = item.disposition === null || (item.disposition === 'intent_created' && !item.intentId);
  const dimmed = refused || unconfirmed || suppressed || capReached || intentError;
  return (
    <li
      className={`py-3 ${dimmed ? 'opacity-70' : ''}`}
      data-testid={`ai-agent-run-patch-item-${item.index}`}
    >
      <div className="flex flex-wrap items-center gap-1.5">
        <span className={badgeClass(item.severity === 'critical' ? 'danger' : 'neutral', { size: 'sm' })}>
          {sweepSeverityLabel(t, item.severity)}
        </span>
        <span className="text-xs text-muted-foreground">{patchItemClassLabel(t, item.class)}</span>
        {item.deviceHostname && (
          <span className="text-xs font-medium" data-testid={`ai-agent-run-patch-item-${item.index}-device`}>
            <EntityLink kind="device" id={item.deviceId ?? ''} name={item.deviceHostname} tone="primary" />
          </span>
        )}
        {item.patchCount > 0 && (
          <span className="text-xs text-muted-foreground">
            {t('aiAgentsPage.runs.patch.patchCount', { count: item.patchCount })}
          </span>
        )}
      </div>
      <p className="mt-1 text-sm font-medium">{item.title}</p>
      <p className="mt-0.5 max-w-prose text-sm text-muted-foreground">{item.detail}</p>
      {(item.failureClass != null || item.attemptCount != null) && (
        <p className="mt-0.5 flex flex-wrap gap-x-2 text-xs text-muted-foreground">
          {item.failureClass != null && (
            <span data-testid={`ai-agent-run-patch-item-${item.index}-class`}>
              {t('aiAgentsPage.runs.patch.failureClass', { label: patchFailureClassLabel(t, item.failureClass) })}
            </span>
          )}
          {item.attemptCount != null && (
            <span data-testid={`ai-agent-run-patch-item-${item.index}-attempts`}>
              {t('aiAgentsPage.runs.patch.attempts', { count: item.attemptCount })}
            </span>
          )}
        </p>
      )}
      {(item.windowStartsAt != null || item.redundancyGroup != null) && (
        <p className="mt-0.5 flex flex-wrap gap-x-2 text-xs text-muted-foreground">
          {item.windowStartsAt != null && item.windowEndsAt != null && (
            <span data-testid={`ai-agent-run-patch-item-${item.index}-window`}>
              {t('aiAgentsPage.runs.patch.rebootWindow', {
                start: formatDateTime(item.windowStartsAt),
                end: formatDateTime(item.windowEndsAt),
              })}
            </span>
          )}
          {item.redundancyGroup != null && (
            <span data-testid={`ai-agent-run-patch-item-${item.index}-redundancy`}>
              {t('aiAgentsPage.runs.patch.redundancyGroup', { group: item.redundancyGroup })}
            </span>
          )}
        </p>
      )}
      {item.class === 'escalation' && item.disposition === 'recorded' && (
        <p
          className="mt-1 text-xs font-medium text-amber-700 dark:text-amber-400"
          data-testid={`ai-agent-run-patch-item-${item.index}-escalation`}
        >
          {t('aiAgentsPage.runs.patch.escalation')}
        </p>
      )}
      {refused && (
        <p
          className="mt-1 text-xs text-amber-700 dark:text-amber-400"
          data-testid={`ai-agent-run-patch-item-${item.index}-reason`}
        >
          {t('aiAgentsPage.runs.patch.refused', {
            reason: item.reason ? patchRefusalReasonLabel(t, item.reason) : '—',
          })}
        </p>
      )}
      {capReached && (
        <p
          className="mt-1 text-xs text-amber-700 dark:text-amber-400"
          data-testid={`ai-agent-run-patch-item-${item.index}-reason`}
        >
          {t('aiAgentsPage.runs.patch.capReached', {
            reason: item.reason ? patchRefusalReasonLabel(t, item.reason) : '—',
          })}
        </p>
      )}
      {intentError && (
        <p
          className="mt-1 text-xs text-amber-700 dark:text-amber-400"
          data-testid={`ai-agent-run-patch-item-${item.index}-reason`}
        >
          {t('aiAgentsPage.runs.patch.intentError', {
            reason: item.reason ? patchRefusalReasonLabel(t, item.reason) : '—',
          })}
        </p>
      )}
      {suppressed && (
        <p
          className="mt-1 text-xs text-muted-foreground"
          data-testid={`ai-agent-run-patch-item-${item.index}-suppressed`}
        >
          {t('aiAgentsPage.runs.patch.suppressed', {
            reason: item.reason ? patchRefusalReasonLabel(t, item.reason) : '—',
          })}
        </p>
      )}
      {intentCreated && (intentStatus && intentStatus !== 'pending_approval' && intentStatus !== 'pending' ? (
        <p
          data-testid={`ai-agent-run-patch-item-${item.index}-intent`}
          className="mt-1 text-xs text-muted-foreground"
        >
          {intentStatusLabel(t, intentStatus)}
        </p>
      ) : (
        // bare-hash-anchor-exempt: run detail is its own page, a real cross-page link
        <a
          href={`/approvals#intent-${item.intentId}`}
          data-testid={`ai-agent-run-patch-item-${item.index}-intent`}
          className="mt-1 inline-block text-xs font-medium text-primary hover:underline"
        >
          {t('aiAgentsPage.runs.patch.intentCreated')}
        </a>
      ))}
      {unconfirmed && (
        <p
          className="mt-1 text-xs text-amber-700 dark:text-amber-400"
          data-testid={`ai-agent-run-patch-item-${item.index}-unconfirmed`}
        >
          {t('aiAgentsPage.runs.patch.unconfirmedItem')}
        </p>
      )}
      {item.droppedPatchIds.length > 0 && (
        <div className="mt-1" data-testid={`ai-agent-run-patch-item-${item.index}-dropped`}>
          <p className="text-xs text-muted-foreground">
            {t('aiAgentsPage.runs.patch.dropped', { count: item.droppedPatchIds.length })}
          </p>
          <ul className="ml-4 list-disc text-xs text-muted-foreground">
            {item.droppedPatchIds.map((dropped) => (
              <li key={dropped.patchId} title={dropped.patchId}>
                {patchIneligibleReasonLabel(t, dropped.reason)}
              </li>
            ))}
          </ul>
        </div>
      )}
    </li>
  );
}

/**
 * UI critique finding #2 — evidence keys the sweep loaders happen to use
 * (`knownExploited`, `mountPoint`, `osType`) are internal field names, not
 * something an operator should have to decode on a reading surface.
 *
 * Only the keys where sentence-casing produces the WRONG answer are curated
 * here — acronyms (`cveIds` → "Cve ids"), units (`freeGb` → "Free gb"), and
 * a handful whose plain-English name differs from the column
 * (`mountPoint` → "Volume"). Everything else falls through to
 * `sentenceCaseKey`, which turns any camelCase or snake_case key into
 * readable English on its own — a curated entry for those would be pure
 * translation debt.
 */
const EVIDENCE_LABELLED_KEYS: ReadonlySet<string> = new Set([
  'mountPoint', 'serviceName', 'configName',
  'usedPercent', 'percentUsed', 'freeGb', 'totalGb',
  'lastSeenAt', 'lastSeenDays', 'checkedAt',
  'cveIds', 'cveCount', 'osType', 'openCriticalCount',
  // Review finding — a per-finding CVE the model calls out by itself (not
  // the aggregate `cveIds`/`cveCount` a sweep loader emits) still needs a
  // curated label: `sentenceCaseKey`'s acronym fallback below cannot turn
  // "cveId" into "CVE" on its own without also mangling "Id" into "ID",
  // which the rest of the page spells lower-case (see `isOpaqueIdValue`).
  'cveId', 'cvssScore',
]);

/** Short tokens that read as gibberish once sentence-cased (`Cve`, `Ip`,
 *  `Mac`) because they are actually acronyms. Used only by the fallback
 *  below, for evidence keys with no entry in `EVIDENCE_LABELLED_KEYS` — a
 *  model can author evidence field names freely (see `sweepFindings.ts`),
 *  so this cannot be an exhaustive dictionary of every possible key, only of
 *  the short word-stems worth preserving in upper case. Deliberately a small,
 *  literal set rather than "any short word": acronym-casing an ordinary
 *  short English word (`auto`, `type`, `name`) would be just as wrong as the
 *  bug this fixes. */
const ACRONYM_WORDS: ReadonlySet<string> = new Set(['cve', 'cvss', 'kev', 'ip', 'mac', 'os', 'smart']);

/** `camelCase` / `snake_case` → `Sentence case`, upper-casing any word that
 *  matches `ACRONYM_WORDS` instead of folding it into the rest of the
 *  sentence (e.g. `ipAddress` → "IP address", not "Ip address"). */
function sentenceCaseKey(key: string): string {
  const words = key
    .replace(/[_-]+/g, ' ')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
    .split(' ')
    .map((word) => (ACRONYM_WORDS.has(word) ? word.toUpperCase() : word));
  const sentence = words.join(' ');
  return sentence.charAt(0).toUpperCase() + sentence.slice(1);
}

function evidenceLabel(t: (key: string) => string, key: string): string {
  if (EVIDENCE_LABELLED_KEYS.has(key)) {
    return t(/* i18n-dynamic */ `aiAgentsRuns.detail.evidence.labels.${key}`);
  }
  return sentenceCaseKey(key);
}

/** A bare uuid tells an operator nothing and cannot be acted on. The one
 *  identifier that CAN be turned into a destination is the device id, and
 *  that is already the Device column's link target — so every opaque id is
 *  dropped here rather than printed. `deviceVulnerabilityIds` arrives as a
 *  comma-joined list, hence the per-part test. */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function isOpaqueIdValue(value: string | number | boolean | null): boolean {
  if (typeof value !== 'string' || value.length === 0) return false;
  return value.split(',').every((part) => UUID_RE.test(part.trim()));
}

const ISO_DATE_TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function formatEvidenceValue(t: (key: string) => string, value: string | number | boolean | null): string {
  if (value === null) return '—';
  // `common:labels.yes`/`.no` rather than a private pair: this is shared
  // vocabulary (locales/README.md), and minting a second copy would drift.
  if (typeof value === 'boolean') {
    return value ? t('common:labels.yes') : t('common:labels.no');
  }
  if (typeof value === 'number') return Number.isFinite(value) ? formatNumber(value) : '—';
  if (ISO_DATE_TIME_RE.test(value)) return formatDateTime(value);
  if (ISO_DATE_RE.test(value)) return formatDate(value);
  return value;
}

/**
 * UI critique finding #4 — a sweep loader occasionally hands over the
 * LITERAL string `"null"`/`"undefined"` (a stringified missing value, not a
 * real JS `null`) or an empty string. `formatEvidenceValue` above only
 * special-cases real `null`; these string forms fell through to the raw
 * `return value` branch and rendered as visible "Error count: null" noise.
 * The row is dropped entirely rather than shown as "—" — a real `null`
 * already means "no value" and keeps showing the dash; this is only for the
 * string forms that were never a value in the first place.
 */
function isAbsentEvidenceString(value: string | number | boolean | null): boolean {
  if (typeof value !== 'string') return false;
  const normalized = value.trim().toLowerCase();
  return normalized === '' || normalized === 'null' || normalized === 'undefined';
}

/** The bounded scalar evidence map, rendered as `<dt>`/`<dd>` pairs — never a
 * JSON dump, and never a flattened "k: v" string a screen reader would read
 * as one undifferentiated run of text. */
function SweepEvidenceList({
  evidence,
  testId,
  t,
}: {
  evidence: AiAgentRunSweepFindingDto['evidence'];
  testId: string;
  t: (key: string) => string;
}) {
  const entries = Object.entries(evidence).filter(
    ([key, value]) =>
      // `deviceName`/`hostname` are excluded alongside `deviceId`: once
      // `SweepFindingDevice` falls back to one of them for the Device
      // column (finding #4 below), repeating it as a generic evidence row
      // would duplicate the same fact under a raw-looking key.
      key !== 'deviceId'
      && key !== 'deviceName'
      && key !== 'hostname'
      && !isOpaqueIdValue(value)
      && !isAbsentEvidenceString(value),
  );
  if (entries.length === 0) return null;
  return (
    <dl className="mt-1 space-y-0.5 text-xs" data-testid={testId}>
      {entries.map(([key, value]) => (
        <div key={key} className="flex gap-1">
          <dt className="text-muted-foreground">{evidenceLabel(t, key)}:</dt>
          <dd>{formatEvidenceValue(t, value)}</dd>
        </div>
      ))}
    </dl>
  );
}

/**
 * The findings are rendered twice — as table rows from `md` up, as a stacked
 * list below it (UI critique finding #7: at 390px the six-column table
 * collapsed to two visible columns and ~250px-tall rows). Tailwind's `hidden`
 * is `display:none`, so exactly one of the two is in the accessibility tree
 * at any viewport. The two variants share every sub-component below and
 * differ only in their test ids, which this table keeps in one place.
 */
type SweepVariant = 'row' | 'card';

interface SweepTestIds {
  finding: (index: number) => string;
  device: (index: number) => string;
  evidence: (index: number) => string;
  proposal: (index: number) => string;
  proposalLink: (index: number) => string;
  /** #4442 W05 — the act-mode outcome cell (no link: nothing to approve). */
  proposalOutcome: (index: number) => string;
  permissionsLink: (index: number) => string;
}

const SWEEP_TEST_IDS: Record<SweepVariant, SweepTestIds> = {
  row: {
    finding: (i) => `ai-agent-run-sweep-finding-${i}`,
    device: (i) => `ai-agent-run-sweep-finding-${i}-device`,
    evidence: (i) => `ai-agent-run-sweep-finding-${i}-evidence`,
    proposal: (i) => `ai-agent-run-sweep-finding-${i}-proposal`,
    proposalLink: (i) => `ai-agent-run-sweep-proposal-link-${i}`,
    proposalOutcome: (i) => `ai-agent-run-sweep-proposal-outcome-${i}`,
    permissionsLink: (i) => `ai-agent-run-sweep-permissions-link-${i}`,
  },
  card: {
    finding: (i) => `ai-agent-run-sweep-finding-card-${i}`,
    device: (i) => `ai-agent-run-sweep-finding-card-${i}-device`,
    evidence: (i) => `ai-agent-run-sweep-finding-card-${i}-evidence`,
    proposal: (i) => `ai-agent-run-sweep-finding-card-${i}-proposal`,
    proposalLink: (i) => `ai-agent-run-sweep-card-proposal-link-${i}`,
    proposalOutcome: (i) => `ai-agent-run-sweep-card-proposal-outcome-${i}`,
    permissionsLink: (i) => `ai-agent-run-sweep-card-permissions-link-${i}`,
  },
};

/**
 * UI critique finding #4 — the Device column showed an em dash even when the
 * sweep's own evidence carried a name for the device (`deviceName`, or
 * `hostname` for a loader that used the other convention); only the resolved
 * `finding.deviceHostname` join was ever consulted. Falls back to whichever
 * evidence key is present before giving up.
 */
function evidenceHostnameFallback(evidence: AiAgentRunSweepFindingDto['evidence']): string | null {
  const deviceName = evidence.deviceName;
  if (typeof deviceName === 'string' && deviceName.trim() !== '') return deviceName;
  const hostname = evidence.hostname;
  if (typeof hostname === 'string' && hostname.trim() !== '') return hostname;
  return null;
}

/** A finding's device, as a link to the device itself when the sweep resolved
 *  one — the id is otherwise a dead end (UI critique finding #2). */
function SweepFindingDevice({ finding, className }: { finding: AiAgentRunSweepFindingDto; className?: string }) {
  const name = deviceDisplayLabel(
    finding.deviceDisplayName,
    finding.deviceHostname ?? evidenceHostnameFallback(finding.evidence),
  );
  if (!name) return <>—</>;
  if (!finding.deviceId) return <>{name}</>;
  return <DeviceCell device={{ id: finding.deviceId, name, hostname: finding.deviceHostname }} showOrg={false} className={className} />;
}

/**
 * UI critique finding #3: a proposal that did NOT become an approval is the
 * one thing on this page an operator can act on, and it used to render as
 * muted grey text in the far-right column with nowhere to go. It now carries
 * warning tone, and the `not_allowlisted` case — the only reason with a
 * direct fix — links to the agent's own permissions.
 */
function sweepProposalToneClass(proposal: AiAgentRunSweepFindingDto['proposal']): string {
  if (proposal === null) return 'text-muted-foreground';
  if (proposal.disposition === 'intent_created') return '';
  return 'text-amber-700 dark:text-amber-400';
}

/**
 * #4442 W05 — the act-mode outcomes a minted sweep intent can be in. Only the
 * terminal / unattended ones get their own label; a proposal still waiting on
 * a human keeps the existing link to the approvals inbox, because that is
 * still exactly where the operator needs to go.
 */
const SWEEP_OUTCOME_LABEL_KEYS: Record<string, string> = {
  auto_executing: 'aiAgentsPage.runs.sweep.outcomes.auto_executing',
  executed: 'aiAgentsPage.runs.sweep.outcomes.executed',
  failed: 'aiAgentsPage.runs.sweep.outcomes.failed',
  declined: 'aiAgentsPage.runs.sweep.outcomes.declined',
  expired: 'aiAgentsPage.runs.sweep.outcomes.expired',
};

/** Which cap ended the cohort walk. An unknown token renders nothing rather
 *  than a raw key path (same posture as `sweepReasonLabel`). */
const SWEEP_STOPPED_BY_KEYS: Record<string, string> = {
  fleet_cap: 'aiAgentsPage.runs.sweep.stoppedBy.fleet_cap',
  day_cap: 'aiAgentsPage.runs.sweep.stoppedBy.day_cap',
  occurrence_cap: 'aiAgentsPage.runs.sweep.stoppedBy.occurrence_cap',
};

function SweepProposalContent({
  finding,
  index,
  agentId,
  ids,
  t,
}: {
  finding: AiAgentRunSweepFindingDto;
  index: number;
  agentId: string;
  ids: SweepTestIds;
  t: (key: string) => string;
}) {
  const { proposal } = finding;
  if (proposal === null) return <>—</>;
  if (proposal.disposition === 'intent_created') {
    // #4442 W05 — a proposal that is no longer merely pending reports what
    // actually happened. `run.intent_ids` could never tell us this: it is
    // pending-only, and act mode makes the interesting outcomes non-pending.
    const outcomeKey = proposal.outcome ? SWEEP_OUTCOME_LABEL_KEYS[proposal.outcome] : undefined;
    if (outcomeKey) {
      return (
        <span data-testid={ids.proposalOutcome(index)}>
          {t(/* i18n-dynamic */ outcomeKey)}
        </span>
      );
    }
    // An outcome this build does not recognise (API/web deploy skew, or a new
    // intent status) must NOT fall through to the approvals link: that link is
    // an instruction, and instructing an operator to approve something that
    // may already have auto-executed or failed is worse than saying nothing.
    // Same convention as the narrative-delivery `unknown` bucket above.
    // `'pending'` is a RECOGNISED outcome that deliberately has no label of its
    // own — it means exactly "waiting for approval", which the link below
    // already says. Only a token this build has never heard of is unknown.
    if (proposal.outcome && proposal.outcome !== 'pending') {
      return (
        <span data-testid={ids.proposalOutcome(index)} className="text-muted-foreground">
          {t('aiAgentsPage.runs.sweep.outcomes.unknown')}
        </span>
      );
    }
    // Still waiting on a human. When the occurrence computed a cohort and this
    // proposal fell outside it, name the cap — otherwise "waiting" reads as an
    // unexplained delay.
    const stoppedByKey = proposal.cohort === false && proposal.stoppedBy
      ? SWEEP_STOPPED_BY_KEYS[proposal.stoppedBy]
      : undefined;
    return (
      <>
        {/* bare-hash-anchor-exempt: run detail is its own page, a real cross-page link */}
        <a
          href={proposal.intentId ? `/approvals#intent-${proposal.intentId}` : '/approvals'}
          data-testid={ids.proposalLink(index)}
          className="text-primary hover:underline"
        >
          {t('aiAgentsPage.runs.sweep.proposalCreated')}
        </a>
        {stoppedByKey && (
          <span className="ml-1.5 text-xs text-muted-foreground">
            {t(/* i18n-dynamic */ stoppedByKey)}
          </span>
        )}
      </>
    );
  }
  return (
    <>
      <span>{sweepReasonLabel(t, proposal.reason)}</span>
      {proposal.reason === 'not_allowlisted' && (
        <a
          href={`/settings/ai-agents#agent=${agentId}`}
          data-testid={ids.permissionsLink(index)}
          className="ml-1.5 font-medium text-primary hover:underline"
        >
          {t('aiAgentsRuns.detail.sweep.reviewPermissions')}
        </a>
      )}
    </>
  );
}

function SweepFindingRow({
  finding,
  index,
  agentId,
  t,
}: {
  finding: AiAgentRunSweepFindingDto;
  index: number;
  agentId: string;
  t: (key: string) => string;
}) {
  const ids = SWEEP_TEST_IDS.row;

  return (
    <tr data-testid={ids.finding(index)} className="align-top">
      <td className="px-2 py-2 whitespace-nowrap">{sweepKindLabel(t, finding.kind)}</td>
      <td className="px-2 py-2">
        <span className={SWEEP_SEVERITY_BADGE[finding.severity] ?? badgeClass('neutral', { size: 'sm' })}>
          {sweepSeverityLabel(t, finding.severity)}
        </span>
      </td>
      <td className="px-2 py-2 text-muted-foreground" data-testid={ids.device(index)}>
        <SweepFindingDevice finding={finding} />
      </td>
      <td className="px-2 py-2 font-medium">{finding.title}</td>
      <td className="px-2 py-2 text-muted-foreground">
        <span>{finding.detail}</span>
        <SweepEvidenceList evidence={finding.evidence} testId={ids.evidence(index)} t={t} />
      </td>
      <td
        className={`px-2 py-2 ${sweepProposalToneClass(finding.proposal)}`}
        data-testid={ids.proposal(index)}
      >
        <SweepProposalContent finding={finding} index={index} agentId={agentId} ids={ids} t={t} />
      </td>
    </tr>
  );
}

/** The same finding, stacked, for viewports below `md`. A divided list rather
 *  than nested bordered cards — the sweep section is already a card. */
function SweepFindingCard({
  finding,
  index,
  agentId,
  t,
}: {
  finding: AiAgentRunSweepFindingDto;
  index: number;
  agentId: string;
  t: (key: string) => string;
}) {
  const ids = SWEEP_TEST_IDS.card;

  return (
    <li data-testid={ids.finding(index)} className="py-3 first:pt-0 last:pb-0">
      <div className="flex flex-wrap items-center gap-2">
        <span className={SWEEP_SEVERITY_BADGE[finding.severity] ?? badgeClass('neutral', { size: 'sm' })}>
          {sweepSeverityLabel(t, finding.severity)}
        </span>
        <span className="text-xs text-muted-foreground">{sweepKindLabel(t, finding.kind)}</span>
        <div className="min-w-0 text-xs text-muted-foreground" data-testid={ids.device(index)}>
          <SweepFindingDevice finding={finding} className="[&_.text-sm]:text-xs" />
        </div>
      </div>
      <p className="mt-1.5 text-sm font-medium">{finding.title}</p>
      <p className="mt-0.5 text-sm text-muted-foreground">{finding.detail}</p>
      <SweepEvidenceList evidence={finding.evidence} testId={ids.evidence(index)} t={t} />
      {/* Review finding — this used to render unconditionally: a bare "—"
          for a finding with no proposal at all (the table's other columns
          all sit under a header; this line had none), and no name for what
          kind of fact it was when a proposal WAS present. Reuse the table's
          own column header key rather than mint a second "Proposal" string,
          and drop the line entirely rather than print a dash — a finding
          the sweep judged fine as-is (`disk_pressure` at 94% is a finding,
          not necessarily an action) has nothing to report here. */}
      {finding.proposal !== null && (
        <p className={`mt-1.5 text-xs ${sweepProposalToneClass(finding.proposal)}`} data-testid={ids.proposal(index)}>
          <span className="font-medium text-foreground">{t('aiAgentsPage.runs.sweep.columns.proposal')}: </span>
          <SweepProposalContent finding={finding} index={index} agentId={agentId} ids={ids} t={t} />
        </p>
      )}
    </li>
  );
}

/**
 * Phase 2 wave P2-3 (#4190) — the weekly org narrative a `narrative`-profile
 * run produced (`AiAgentRunNarrativeDto`).
 *
 * Same leak-impossible contract as the sweep and trace sections above: the
 * DTO is the SAFE projection, so nothing here can be a raw tool payload. Two
 * rendering rules matter and are load-bearing:
 *
 *  - Every string lands as a TEXT NODE. React escapes those, so a bullet the
 *    model wrote can never become markup — `dangerouslySetInnerHTML` is
 *    forbidden on this surface, which is precisely why the DTO ships the
 *    structured `sections` rather than the derived markdown blob.
 *  - Section titles come from the DTO, not from this catalog. The SERVER
 *    attaches them (`NARRATIVE_SECTION_TITLES`), so the run detail and the
 *    generated PDF name the same eight sections identically — a second,
 *    locally translated set would drift from the customer-facing document.
 */
function NarrativeSectionBlock({
  section,
  index,
}: {
  section: NarrativeSection;
  index: number;
}) {
  return (
    <div data-testid={`ai-agent-run-narrative-section-${section.key}`} className="space-y-1">
      <h3 className="text-sm font-medium">{section.title}</h3>
      {section.bullets.length === 0 ? (
        <p className="text-xs text-muted-foreground" data-testid={`ai-agent-run-narrative-section-${index}-empty`}>
          —
        </p>
      ) : (
        <ul className="list-disc space-y-0.5 pl-5 text-sm text-muted-foreground">
          {section.bullets.map((bullet, bulletIndex) => (
            <li key={bulletIndex}>{bullet}</li>
          ))}
        </ul>
      )}
    </div>
  );
}

/**
 * #4248 W03 (OD-7 B) — how the email delivery went. COUNTS and the reason
 * CLASS only; the recipients are never named here (the refused count is
 * already a small authority oracle, acceptable only because the reader
 * holds ai_agents:read on this run).
 *
 * #5806 — this must NOT be gated on `run.narrative`: a run can have
 * `narrativeDelivery.total > 0` (or a failed recipient lookup) while
 * `narrative` itself is null (e.g. the outcome payload was lost or `{}`).
 * The caller decides placement (inside the narrative section when one
 * exists, or in its own standalone section otherwise) — this component only
 * decides whether to render at all: whenever there are delivery rows OR the
 * recipient lookup failed. A genuinely recipient-less org still renders
 * nothing, which is correct: there was nobody to email, and that is not a
 * failure.
 */
function NarrativeDeliverySummary({
  delivery,
  t,
}: {
  delivery: AiAgentRunNarrativeDeliveryDto;
  t: (key: string, opts?: Record<string, unknown>) => string;
}) {
  if (delivery.total === 0 && !delivery.recipientsUnresolved) {
    return null;
  }

  return (
    <div className="mt-3 space-y-1 text-xs text-muted-foreground" data-testid="narrative-delivery-summary">
      {delivery.recipientsUnresolved ? (
        <p className="text-destructive" data-testid="narrative-delivery-unresolved">
          {t('aiAgentsPage.runs.narrative.delivery.recipientsUnresolved')}
        </p>
      ) : (
        <p data-testid="narrative-delivery-sent">
          {t('aiAgentsPage.runs.narrative.delivery.sent', { sent: delivery.sent, total: delivery.total })}
        </p>
      )}
      {delivery.refused > 0 && (
        <p className="text-amber-700 dark:text-amber-400" data-testid="narrative-delivery-refused">
          {t('aiAgentsPage.runs.narrative.delivery.refused', { count: delivery.refused })}
        </p>
      )}
      {delivery.pending > 0 && (
        <p data-testid="narrative-delivery-pending">
          {t('aiAgentsPage.runs.narrative.delivery.pending', { count: delivery.pending })}
        </p>
      )}
      {delivery.unknown > 0 && (
        <p className="text-amber-700 dark:text-amber-400" data-testid="narrative-delivery-unknown">
          {t('aiAgentsPage.runs.narrative.delivery.unknown', { count: delivery.unknown })}
        </p>
      )}
    </div>
  );
}

function ExposureBudgetCard({ orgId, kind, t }: { orgId: string; kind: string; t: (key: string, opts?: Record<string, unknown>) => string }) {
  const [budget, setBudget] = useState<ExposureBudgetDto | null>(null);
  const [loading, setLoading] = useState(true);
  /** The server's 404: no active agent policy. Any other failure says nothing about one. */
  const [unavailable, setUnavailable] = useState(false);
  const [error, setError] = useState<LoadError | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      setLoading(true);
      setUnavailable(false);
      setError(null);
      setBudget(null);
      try {
        const params = new URLSearchParams({ orgId, kind });
        const response = await fetchWithAuth(`/ai/agents/exposure-budget?${params.toString()}`);
        if (cancelled) return;
        if (response.status === 404) {
          setUnavailable(true);
          return;
        }
        if (!response.ok) {
          setError(loadErrorFromStatus(response.status));
          return;
        }
        const body = (await response.json()) as { data?: ExposureBudgetDto };
        if (cancelled) return;
        if (!body.data) throw new Error('GET /ai/agents/exposure-budget returned no budget');
        setBudget(body.data);
      } catch (err) {
        if (!cancelled) setError(loadErrorFromThrown(err));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [orgId, kind, attempt]);

  // UI critique finding #5: a readout of "0 of 0 devices" is not a fact worth
  // a card — the org has no recorded exposure and no allowance in the window,
  // so every figure below it is zero. Drop the whole card rather than print a
  // row of zeroes the operator has to interpret.
  if (!loading && !unavailable && budget && budget.distinctDevices === 0 && budget.allowance === 0) {
    return null;
  }

  return (
    <div data-testid="run-detail-budget-card" className="rounded-lg border bg-card p-4">
      <StateRegion label={t('aiAgentsPage.runs.detail.budget.title')}>
      {/* Sibling to the other top-level sections (sweep/narrative/trace/
          ledger/intents all use h2) — was h3, which produced an h1 → h3 → h2
          document-outline gap (critique finding #5). */}
      <h2 className="text-sm font-semibold">{t('aiAgentsPage.runs.detail.budget.title')}</h2>

      {loading && (
        <p className="mt-2 text-sm text-muted-foreground" data-testid="run-detail-budget-loading">
          {t('aiAgentsPage.runs.detail.budget.loading')}
        </p>
      )}

      {!loading && unavailable && (
        <p className="mt-2 text-sm text-muted-foreground" data-testid="run-detail-budget-unavailable">
          {t('aiAgentsPage.runs.detail.budget.unavailable')}
        </p>
      )}

      {!loading && error && (
        <div className="mt-2">
          <LoadErrorState
            error={error}
            title={t('aiAgentsPage.runs.detail.budget.loadFailed')}
            onRetry={() => setAttempt((n) => n + 1)}
            size="sm"
            testId="run-detail-budget-error"
          />
        </div>
      )}

      {!loading && !unavailable && budget && (
        <div className="mt-2 space-y-1 text-sm">
          <p>{t('aiAgentsPage.runs.detail.budget.devices', { count: budget.distinctDevices, allowance: budget.allowance })}</p>
          <p>
            {t('aiAgentsPage.runs.detail.budget.decisionsToday', {
              count: budget.policyDecisionsToday,
              max: budget.maxPolicyDecisionsPerDay,
            })}
          </p>
          <p className="text-xs text-muted-foreground">
            {t('aiAgentsPage.runs.detail.budget.caption', { hours: budget.windowHours })}
          </p>
          {budget.accountingMode === 'partial' && (
            <p className="mt-1 text-xs text-amber-700 dark:text-amber-400" data-testid="run-detail-budget-partial-note">
              {t('aiAgentsPage.runs.detail.budget.partialNote')}
            </p>
          )}
        </div>
      )}
      </StateRegion>
    </div>
  );
}

/** With its gaps, so that a banner is not drawn anew when one above it goes away; none at all when all are gaps. */
const withBanners = (banners: ReactNode[]): ReactNode[] => (banners.some(Boolean) ? banners : []);

/**
 * Wave 6 PR 1 (#3828) — the execution-trace run detail: `GET
 * /ai/agents/runs/:runId`. Renders the stitched `AiAgentRunDetailDto` — the
 * run header, the SAFE trace timeline, the tool-execution ledger, linked
 * approvals, and (when the run's agent kind is still resolvable) the org's
 * exposure-budget readout. Nothing on this page can ever be a raw tool
 * input/output — the DTO union makes that impossible by construction (see
 * `packages/shared/src/types/aiAgentRuns.ts`).
 *
 * UI critique fix: while `run.status` is still live (queued/running/
 * awaiting_approval), the page silently re-fetches every
 * `DETAIL_POLL_INTERVAL_MS` — without flipping the page to its loading state,
 * which would otherwise blank it every 5 seconds — so an in-flight run's
 * trace/ledger/status update without a manual reload. Polling stops once the
 * run reaches a terminal status and pauses while the tab is hidden.
 */
export default function RunDetailPage({ runId }: RunDetailPageProps) {
  // Keyed: nothing of one run passes to the next.
  return <RunRecord key={runId} runId={runId} />;
}

const RUNS_HREF = '/ai-agents/runs';

function RunRecord({ runId }: RunDetailPageProps) {
  const { t } = useTranslation('settings');
  const [run, setRun] = useState<AiAgentRunDetailDto | null>(null);
  const [status, setStatus] = useState<RecordStatus>('loading');
  // When the shown run was read, and whether an update failed since.
  const [readAt, setReadAt] = useState<string | null>(null);
  const [refreshFailed, setRefreshFailed] = useState(false);
  const [downloadingNarrative, setDownloadingNarrative] = useState(false);
  const [narrativeDownloadError, setNarrativeDownloadError] = useState<string>();
  const [downloadingFleetDesign, setDownloadingFleetDesign] = useState(false);
  const [fleetDesignDownloadError, setFleetDesignDownloadError] = useState<string>();

  // Monotonic request id (review finding P2-2, #4187 critique): whichever read
  // started most recently wins, so a poll response that resolves after a newer
  // read can't regress the page, and out-of-order poll responses can't either.
  const requestIdRef = useRef(0);
  // The newest read has no answer yet.
  const readingRef = useRef(false);
  // Guards every setState here against firing after unmount.
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  /**
   * `silent`: the background poll, and the re-read after a Stop. It never goes
   * through the loading state (that would blank the page on every tick), and
   * when it gets no answer the run stays on screen, the page says how old it
   * is, and the next tick tries again.
   */
  const load = useCallback(async (silent = false) => {
    requestIdRef.current += 1;
    const requestId = requestIdRef.current;
    readingRef.current = true;
    const isCurrent = () => mountedRef.current && requestId === requestIdRef.current;
    const fail = (failure: LoadError | null) => {
      if (!failure) return; // an ended session: the auth redirect is on its way
      // 403 and 404 are the server's answer about this run, so it goes from the screen.
      const refused = failure.kind === 'notFound' || failure.kind === 'forbidden';
      if (silent && !refused) {
        setRefreshFailed(true);
        return;
      }
      setRun(null);
      setStatus(failure);
    };
    if (!silent) setStatus('loading');
    try {
      const response = await fetchWithAuth(`/ai/agents/runs/${runId}`);
      if (!isCurrent()) return;
      if (!response.ok) {
        fail(loadErrorFromStatus(response.status));
        return;
      }
      const body = (await response.json()) as { data?: AiAgentRunDetailDto };
      if (!isCurrent()) return;
      if (!body.data) {
        fail({ kind: 'error', retryable: true });
        return;
      }
      setRun(body.data);
      setStatus('ready');
      setReadAt(new Date().toISOString());
      setRefreshFailed(false);
    } catch (err) {
      if (!isCurrent()) return;
      console.error('[run-detail] load failed', runId, err);
      fail(loadErrorFromThrown(err));
    } finally {
      if (requestId === requestIdRef.current) readingRef.current = false;
    }
  }, [runId]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (!run || !isLiveRunStatus(run.status)) return undefined;
    const interval = setInterval(() => {
      // One at a time: a tick would make a read that takes longer than the interval obsolete, and so each after it.
      if (document.visibilityState === 'visible' && !readingRef.current) void load(true);
    }, DETAIL_POLL_INTERVAL_MS);
    return () => clearInterval(interval);
  }, [run?.status, load]);

  // #12951 — Stop. Whatever the server answered (stopped, or already no
  // longer live), re-read the run and show what it now says.
  const handleStopSettled = useCallback(() => {
    void load(true);
  }, [load]);
  const stopRun = useStopRun({ onSettled: handleStopSettled, current: run });
  const mayRunAgain = useCanRunAgain();

  /**
   * Phase 2 wave P2-3 (#4190) — "Download PDF" on the narrative section.
   *
   * The report-run download route answers JSON (`{ type, format, data }`) and
   * authenticates from the `Authorization` header only, so a plain `<a href>`
   * to `narrative.downloadPath` is doubly dead: an unauthenticated browser
   * navigation 401s, and an authenticated one would save the raw snapshot
   * instead of a PDF. Mirror `ReportsList`'s "Open latest": fetch the snapshot
   * with the bearer token, then render the PDF client-side via jsPDF.
   *
   * Read-only, so no `runAction` wrapper — failure surfaces inline next to the
   * button (the same shape `ReportsList` uses for its download errors).
   */
  const handleDownloadNarrative = useCallback(async () => {
    const reportRunId = run?.narrative?.reportRunId;
    if (!reportRunId) return;
    setDownloadingNarrative(true);
    setNarrativeDownloadError(undefined);
    try {
      const response = await fetchWithAuth(`/reports/runs/${reportRunId}/download`);
      if (!response.ok) {
        throw new Error(t('aiAgentsPage.runs.narrative.downloadFailed'));
      }
      const payload = (await response.json()) as {
        type?: string;
        data?: { rows?: unknown[]; summary?: unknown };
      };
      const summary = payload.data?.summary as OrgNarrativeReportSummary | undefined;
      await exportReport(payload.data?.rows ?? [], {
        format: 'pdf',
        reportType: payload.type ?? 'ai_org_narrative',
        timezone: getBrowserTimezone(),
        generatedAt: summary?.narrative?.generatedAt ?? run?.finishedAt,
        orgName: summary?.narrative?.orgName,
        summary,
      });
    } catch {
      setNarrativeDownloadError(t('aiAgentsPage.runs.narrative.downloadFailed'));
    } finally {
      setDownloadingNarrative(false);
    }
  }, [run, t]);

  /**
   * Fleet Designer (W01) — "Download PDF" on the fleet-design section. Same
   * shape as `handleDownloadNarrative` above: the report-run download route
   * answers JSON authenticated from the `Authorization` header only, so this
   * fetches the snapshot with the bearer token and renders the PDF
   * client-side via jsPDF rather than following `fleetDesign.downloadPath`
   * directly.
   */
  const handleDownloadFleetDesign = useCallback(async () => {
    const reportRunId = run?.fleetDesign?.reportRunId;
    if (!reportRunId) return;
    setDownloadingFleetDesign(true);
    setFleetDesignDownloadError(undefined);
    try {
      const response = await fetchWithAuth(`/reports/runs/${reportRunId}/download`);
      if (!response.ok) {
        throw new Error(t('aiAgentsPage.runs.fleetDesign.downloadFailed'));
      }
      const payload = (await response.json()) as {
        type?: string;
        data?: { rows?: unknown[]; summary?: unknown };
      };
      const summary = payload.data?.summary as FleetDesignReportSummary | undefined;
      await exportReport(payload.data?.rows ?? [], {
        format: 'pdf',
        reportType: payload.type ?? 'ai_fleet_design',
        timezone: getBrowserTimezone(),
        generatedAt: summary?.fleetDesign?.generatedAt ?? run?.finishedAt,
        orgName: summary?.fleetDesign?.orgName,
        summary,
      });
    } catch {
      setFleetDesignDownloadError(t('aiAgentsPage.runs.fleetDesign.downloadFailed'));
    } finally {
      setDownloadingFleetDesign(false);
    }
  }, [run, t]);

  const noAgent = t('aiAgentsPage.runs.noAgent');
  // The title says it is a run and whose, so it is not mistaken for a device or organization page.
  const titleOf = (shown: AiAgentRunDetailDto) => t('aiAgentsRuns.detail.header.title', { agent: shown.agentName ?? noAgent });

  const header = (shown: AiAgentRunDetailDto): RecordHeaderSpec<AiAgentRunDetailDto> => ({
    title: titleOf(shown),
    // `run-detail-scope` is the scope of the analysis, in the facts below.
    testIds: { scope: 'run-detail-org' },
    status: { label: statusLabel(t, shown.status), role: statusRole(shown.status) },
    scope: { orgId: shown.orgId },
    facts: runHeaderFacts(t, shown),
    banners: withBanners([
      // Not the layout's own notice: this one says how old the run on screen is.
      refreshFailed && readAt && (
        <ReadFailed
          variant="warning"
          message={t('aiAgentsRuns.detail.refreshFailed', { time: formatDateTime(readAt) })}
          onRetry={() => load(true)}
          testId="run-detail-refresh-failed"
          retryTestId="run-detail-refresh-retry"
        />
      ),
      (shown.status === 'failed' || shown.status === 'blocked') && (
        <div
          className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive"
          data-testid="run-detail-failure-reason"
        >
          <p className="font-medium">
            {shown.status === 'failed'
              ? t('aiAgentsRuns.detail.failure.failedTitle')
              : t('aiAgentsRuns.detail.failure.blockedTitle')}
          </p>
          <p>{runFailureReason(t, shown.errorCode)}</p>
        </div>
      ),
    ]),
    actions: [
      {
        id: 'stop',
        label: t('aiAgentsRuns.stop.action'),
        testId: 'run-stop-button',
        permission: 'ai_agents:write',
        surfaces: ['record'],
        appliesTo: () => true,
        visibleFor: (x) => isStoppableRunStatus(x.status),
        confirm: 'destructive',
        confirmation: 'own',
        busy: stopRun.stoppingId !== null,
        run: async () => stopRun.requestStop(shown),
      },
    ],
    aside: mayRunAgain(shown) ? <RunAgainButton run={shown} /> : null,
  });

  const sections = (run: AiAgentRunDetailDto) => {
    /**
     * UI critique finding #2 — "Execution trace" and "Tool executions" can
     * render the exact same single row under two different status
     * vocabularies (an `executed` trace kind vs. an `AiToolStatus`). When
     * every ledger row lines up 1:1, in order, with an `executed` trace entry
     * for the same tool, the ledger collapses under the trace instead of
     * repeating it. Any mismatch (a ledger row the trace lost, reordering, a
     * different tool) falls back to rendering both in full — this is a
     * display-only convenience, never a claim that the two are semantically
     * identical.
     */
    const executedTraceTools = run.trace
      .filter((entry): entry is Extract<AiAgentRunTraceEntryDto, { kind: 'executed' }> => entry.kind === 'executed')
      .map((entry) => entry.tool);
    const ledgerMatchesTrace =
      run.ledger.length > 0
      && executedTraceTools.length === run.ledger.length
      && executedTraceTools.every((tool, index) => tool === run.ledger[index].toolName);

    /**
     * UI critique finding #5 — the exposure budget is a per-device allowance.
     * A run that never touched a device (a ticket-triage or narrative run) has
     * no exposure to report, and the card rendered "0 of 0 devices".
     */
    const runTouchedDevices = run.deviceId !== null
      || (run.sweep?.findings.some((finding) => finding.deviceId !== null) ?? false);

    return (
      <>
        <RunSummaryCard run={run} t={t} />

        {run.orgId && run.agentKind && runTouchedDevices && (
          <ExposureBudgetCard orgId={run.orgId} kind={run.agentKind} t={t} />
        )}

        {/* Phase 2 wave P2-4 (#4191, Task 12) — a `triage`-profile run's
            ticket proposal. Null for every other profile, so the whole
            section is absent rather than empty for them (same contract as
            the sweep/narrative sections below). */}
        {run.ticketProposal && (
          <TicketProposalCard proposal={run.ticketProposal} intents={run.intents} t={t} />
        )}

        {/* Phase 2 wave P2-2 (#4189) — a `sweep`-profile run's findings. Null
            for every `full`/`verdict`-profile run, so the whole section is
            absent rather than empty for them. */}
        {run.sweep && (
          <section data-testid="ai-agent-run-sweep" className="rounded-lg border bg-card p-4">
            <h2 className="text-sm font-semibold">{t('aiAgentsPage.runs.sweep.title')}</h2>

            {/* UI critique finding #1 — this used to be a single comma-joined
                sentence ("Checks: a, b, c, …") that ran to ~220ch for a
                six-check sweep. A wrapped chip row reads at a glance and never
                needs a measure cap. */}
            {run.sweep.kinds.length > 0 && (
              <div className="mt-1 flex flex-wrap items-center gap-1.5" data-testid="ai-agent-run-sweep-kinds">
                <span className="text-xs font-medium text-muted-foreground">
                  {t('aiAgentsRuns.detail.sweep.checksLabel')}
                </span>
                {run.sweep.kinds.map((kind) => (
                  <span key={kind} className={badgeClass('neutral', { size: 'sm' })}>
                    {sweepKindLabel(t, kind)}
                  </span>
                ))}
              </div>
            )}

            {/* UI critique finding #1 — the summary had no measure cap and ran
                to ~188ch lines at the header card's full width. */}
            <p className="mt-2 max-w-prose text-sm" data-testid="ai-agent-run-sweep-summary">
              {run.sweep.summary}
            </p>

            {run.sweep.evidenceTruncated && (
              <p className="mt-2 text-xs text-amber-700 dark:text-amber-400" data-testid="ai-agent-run-sweep-truncated">
                {t('aiAgentsPage.runs.sweep.evidenceTruncated')}
              </p>
            )}

            {/* #4442 W05 — the per-DEVICE act roll-up. Absent for a disarmed
                occurrence and for every pre-act-mode run, where no cohort was
                computed and there is nothing truthful to say. The copy never
                implies the cohort executes atomically: a member can still
                degrade to a human approval on its own. */}
            {run.sweep.actSummary && (
              <p className="mt-2 text-sm text-muted-foreground" data-testid="ai-agent-run-sweep-act-summary">
                {t('aiAgentsPage.runs.sweep.actSummary', {
                  acted: run.sweep.actSummary.devicesActed,
                  proposed: run.sweep.actSummary.devicesProposed,
                })}
              </p>
            )}

            {run.sweep.findings.length === 0 ? (
              <p className="mt-2 text-sm text-muted-foreground">{t('aiAgentsPage.runs.sweep.empty')}</p>
            ) : (
              <>
                {/* Below `md` the six-column table degraded into two visible
                    columns behind a horizontal scrollbar (UI critique finding
                    #7); the stacked list carries the same finding in reading
                    order instead. Exactly one of the two is displayed — and
                    therefore exposed to assistive tech — at any viewport. */}
                <ul className="mt-3 divide-y md:hidden" data-testid="ai-agent-run-sweep-finding-cards">
                  {run.sweep.findings.map((finding, index) => (
                    <SweepFindingCard key={index} finding={finding} index={index} agentId={run.agentId} t={t} />
                  ))}
                </ul>
                <div
                  className="mt-3 hidden overflow-x-auto md:block"
                  data-testid="ai-agent-run-sweep-findings-table-wrapper"
                >
                  <table className="min-w-full divide-y text-sm" data-testid="ai-agent-run-sweep-findings">
                    <caption className="sr-only">{t('aiAgentsRuns.detail.sweep.caption')}</caption>
                    <thead>
                      <tr className="text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                        <th className="px-2 py-2">{t('aiAgentsPage.runs.sweep.columns.kind')}</th>
                        <th className="px-2 py-2">{t('aiAgentsPage.runs.sweep.columns.severity')}</th>
                        <th className="px-2 py-2">{t('aiAgentsPage.runs.sweep.columns.device')}</th>
                        <th className="px-2 py-2">{t('aiAgentsPage.runs.sweep.columns.title')}</th>
                        <th className="px-2 py-2">{t('aiAgentsPage.runs.sweep.columns.detail')}</th>
                        <th className="px-2 py-2">{t('aiAgentsPage.runs.sweep.columns.proposal')}</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y">
                      {run.sweep.findings.map((finding, index) => (
                        <SweepFindingRow key={index} finding={finding} index={index} agentId={run.agentId} t={t} />
                      ))}
                    </tbody>
                  </table>
                </div>
              </>
            )}
          </section>
        )}

        {/* AI patch agent W01 (#5747) — a `patch`-profile run's plan. Null for
            every other profile and for a patch run that produced none, so the
            whole section is absent rather than empty for them. */}
        {run.patch && (
          <section data-testid="ai-agent-run-patch" className="rounded-lg border bg-card p-4">
            <h2 className="text-sm font-semibold">{t('aiAgentsPage.runs.patch.title')}</h2>

            <p className="mt-2 max-w-prose text-sm" data-testid="ai-agent-run-patch-summary">
              {run.patch.summary}
            </p>

            {run.patch.posture && (
              <p className="mt-1 text-xs text-muted-foreground" data-testid="ai-agent-run-patch-posture">
                {t('aiAgentsPage.runs.patch.posture', {
                  compliance: formatNumber(run.patch.posture.compliancePct),
                  count: run.patch.posture.devicesAtRisk,
                })}
              </p>
            )}

            {/* W02 (#5748) — a one-line rollup so an operator doesn't have to
                count dispositions in the item list below to know how many
                install proposals turned into a real approval card. */}
            {(run.patch.intentCreatedCount > 0 || run.patch.suppressedCount > 0 || run.patch.escalationCount > 0) && (
              <p className="mt-1 text-xs text-muted-foreground" data-testid="ai-agent-run-patch-counts">
                {t('aiAgentsPage.runs.patch.counts', {
                  created: run.patch.intentCreatedCount,
                  suppressed: run.patch.suppressedCount,
                })}
                {/* W03 (#5749) — escalations are recorded, never minted, so they
                    are counted separately from the approval-card rollup. */}
                {run.patch.escalationCount > 0 && (
                  <> · {t('aiAgentsPage.runs.patch.escalations', { count: run.patch.escalationCount })}</>
                )}
              </p>
            )}

            {run.patch.evidenceTruncated && (
              <p className="mt-2 text-xs text-amber-700 dark:text-amber-400" data-testid="ai-agent-run-patch-truncated">
                {t('aiAgentsPage.runs.patch.evidenceTruncated')}
              </p>
            )}

            {/* The finalizer's re-validation never completed, so NOTHING below
                has been checked against the evidence or the devices' current
                orgs. Driven off the items themselves rather than off
                `errorCode`, so a plan that is unconfirmed for any future reason
                still says so. Review finding on PR #5792: without this, a
                failed persist rendered as a fully recorded plan. */}
            {run.patch.items.length > 0 && run.patch.items.every((item) => item.disposition === null) && (
              <p
                className="mt-2 text-xs font-medium text-amber-700 dark:text-amber-400"
                data-testid="ai-agent-run-patch-unconfirmed"
              >
                {t('aiAgentsPage.runs.patch.unconfirmed')}
              </p>
            )}

            {run.patch.items.length === 0 ? (
              <p className="mt-2 text-sm text-muted-foreground" data-testid="ai-agent-run-patch-empty">
                {t('aiAgentsPage.runs.patch.empty')}
              </p>
            ) : (
              <ul className="mt-2 divide-y" data-testid="ai-agent-run-patch-items">
                {run.patch.items.map((item) => (
                  <PatchPlanItem
                    key={item.index}
                    item={item}
                    intentStatus={run.intents.find((intent) => intent.id === item.intentId)?.status}
                    t={t}
                  />
                ))}
              </ul>
            )}
          </section>
        )}

        {/* Phase 2 wave P2-3 (#4190) — a `narrative`-profile run's weekly org
            narrative. Null for every full/verdict/sweep run, so the whole
            section is absent rather than empty for them. */}
        {run.narrative && (
          <section data-testid="ai-agent-run-narrative" className="rounded-lg border bg-card p-4">
            <h2 className="text-sm font-semibold">{t('aiAgentsPage.runs.narrative.title')}</h2>

            <p className="mt-2 text-sm font-medium" data-testid="ai-agent-run-narrative-headline">
              {run.narrative.headline}
            </p>

            {run.narrative.periodStart && run.narrative.periodEnd && (
              <p className="mt-1 text-xs text-muted-foreground" data-testid="ai-agent-run-narrative-period">
                {t('aiAgentsPage.runs.narrative.period', {
                  // Date-only: the window is a calendar week, so a wall-clock
                  // time on either end is noise the reader has to skip past.
                  start: formatDate(run.narrative.periodStart),
                  end: formatDate(run.narrative.periodEnd),
                })}
              </p>
            )}

            {run.narrative.contextTruncated && (
              <p className="mt-2 text-xs text-amber-700 dark:text-amber-400" data-testid="ai-agent-run-narrative-truncated">
                {t('aiAgentsPage.runs.narrative.truncatedNote')}
              </p>
            )}

            <div className="mt-3 space-y-3" data-testid="ai-agent-run-narrative-sections">
              {run.narrative.sections.map((section, index) => (
                <NarrativeSectionBlock key={section.key} section={section} index={index} />
              ))}
            </div>

            {run.narrative.reportRunId && (
              <div className="mt-3 flex flex-wrap items-center gap-4">
                <a
                  href={run.narrative.reportId
                    ? reportRunHref(run.narrative.reportId, run.narrative.reportRunId)
                    : '/reports'}
                  data-testid="ai-agent-run-narrative-report-link"
                  className="inline-flex items-center gap-1 text-sm font-medium text-primary hover:underline"
                >
                  {t('aiAgentsPage.runs.narrative.openReport')}
                  <ExternalLink className="h-3 w-3" />
                </a>
                <button
                  type="button"
                  onClick={() => void handleDownloadNarrative()}
                  disabled={downloadingNarrative}
                  data-testid="ai-agent-run-narrative-download"
                  className="inline-flex items-center gap-1 text-sm font-medium text-primary hover:underline disabled:opacity-50"
                >
                  {downloadingNarrative ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : (
                    <Download className="h-3 w-3" />
                  )}
                  {t('aiAgentsPage.runs.narrative.download')}
                </button>
              </div>
            )}

            {narrativeDownloadError && (
              <p className="mt-2 text-xs text-destructive" data-testid="ai-agent-run-narrative-download-error">
                {narrativeDownloadError}
              </p>
            )}

            {run.narrativeDelivery && <NarrativeDeliverySummary delivery={run.narrativeDelivery} t={t} />}
          </section>
        )}

        {/* #5806 — the delivery summary must render even when `run.narrative`
            itself is null (e.g. the outcome payload was lost or `{}`) as long
            as there is delivery evidence to show. When a narrative section
            exists it already renders the summary above; this is the fallback
            standalone section for the narrative-less case. */}
        {!run.narrative
          && run.narrativeDelivery
          && (run.narrativeDelivery.total > 0 || run.narrativeDelivery.recipientsUnresolved) && (
          <section className="rounded-lg border bg-card p-4">
            <h2 className="text-sm font-semibold">{t('aiAgentsPage.runs.narrative.title')}</h2>
            <NarrativeDeliverySummary delivery={run.narrativeDelivery} t={t} />
          </section>
        )}

        {/* Fleet Designer (W01) — a `design`-profile run's report projection.
            Null for every other profile, so the whole section is absent
            rather than empty for them. */}
        {run.fleetDesign && (
          <section data-testid="ai-agent-run-fleet-design" className="rounded-lg border bg-card p-4">
            <h2 className="text-sm font-semibold">{t('aiAgentsPage.runs.fleetDesign.title')}</h2>

            <p className="mt-2 text-sm text-muted-foreground" data-testid="ai-agent-run-fleet-design-counts">
              {t('aiAgentsPage.runs.fleetDesign.counts', {
                functions: run.fleetDesign.functionCount,
                watches: run.fleetDesign.watchCount,
                rules: run.fleetDesign.ruleCount,
              })}
            </p>

            {run.fleetDesign.generatedAt && (
              <p className="mt-1 text-xs text-muted-foreground" data-testid="ai-agent-run-fleet-design-generated-at">
                {formatDate(run.fleetDesign.generatedAt)}
              </p>
            )}

            {run.fleetDesign.evidenceTruncated && (
              <p className="mt-2 text-xs text-amber-700 dark:text-amber-400" data-testid="ai-agent-run-fleet-design-truncated">
                {t('aiAgentsPage.runs.fleetDesign.truncatedNote')}
              </p>
            )}

            {run.fleetDesign.reportRunId && (
              <div className="mt-3 flex flex-wrap items-center gap-4">
                <a
                  href={`/ai-agents/fleet-design#${run.fleetDesign.reportRunId}`}
                  data-testid="ai-agent-run-fleet-design-report-link"
                  className="inline-flex items-center gap-1 text-sm font-medium text-primary hover:underline"
                >
                  {t('aiAgentsPage.runs.fleetDesign.openReport')}
                  <ExternalLink className="h-3 w-3" />
                </a>
                <button
                  type="button"
                  onClick={() => void handleDownloadFleetDesign()}
                  disabled={downloadingFleetDesign}
                  data-testid="ai-agent-run-fleet-design-download"
                  className="inline-flex items-center gap-1 text-sm font-medium text-primary hover:underline disabled:opacity-50"
                >
                  {downloadingFleetDesign ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : (
                    <Download className="h-3 w-3" />
                  )}
                  {t('aiAgentsPage.runs.fleetDesign.download')}
                </button>
              </div>
            )}

            {fleetDesignDownloadError && (
              <p className="mt-2 text-xs text-destructive" data-testid="ai-agent-run-fleet-design-download-error">
                {fleetDesignDownloadError}
              </p>
            )}
          </section>
        )}

        <RunChainSection steps={run.chain} currentRunId={run.id} />
        <RunWorkspaceSection workspace={run.workspace} />
        <RunArtifactsSection artifacts={run.artifacts} orgId={run.orgId ?? null} />

        <div className="rounded-lg border bg-card p-4">
          <h2 className="text-sm font-semibold">{t('aiAgentsPage.runs.detail.trace.title')}</h2>
          {/* UI critique finding #6: "Execution trace" and "Tool executions" can
              render the same single row, so each says what it is FOR. Only when
              populated — the empty state already explains the absence, and
              saying both would double-mark it. */}
          {run.trace.length > 0 && (
            <p className="mt-1 text-xs text-muted-foreground" data-testid="run-detail-trace-description">
              {t('aiAgentsRuns.detail.trace.description')}
            </p>
          )}
          {run.trace.length === 0 ? (
            <InCardEmpty
              testId="run-detail-trace-empty"
              title={t('aiAgentsPage.runs.detail.trace.empty')}
              description={t('aiAgentsRuns.detail.trace.emptyDescription')}
            />
          ) : (
            <ul data-testid="run-detail-trace" className="mt-2">
              {run.trace.map((entry, index) => (
                <TraceEntryRow key={`${entry.kind}-${index}`} entry={entry} index={index} t={t} />
              ))}
            </ul>
          )}
        </div>

        {/* Fed by the SAME 5s poll as everything else on this page
            (DETAIL_POLL_INTERVAL_MS) — `progress` rides on the run detail DTO.
            Deliberately not an SSE subscription: the page has no stream, and
            adding one for telemetry would be a second liveness mechanism to keep
            in sync with the first. */}
        <RunProgressList progress={run.progress} t={t} />

        <div className="rounded-lg border bg-card p-4">
          <h2 className="text-sm font-semibold">{t('aiAgentsPage.runs.detail.ledger.title')}</h2>
          {run.ledger.length === 0 ? (
            <InCardEmpty
              testId="run-detail-ledger-empty"
              title={t('aiAgentsPage.runs.detail.ledger.empty')}
              description={t('aiAgentsRuns.detail.ledger.emptyDescription')}
            />
          ) : ledgerMatchesTrace ? (
            // Finding #2 — every row here already appeared, in the same
            // order, as an `executed` trace entry above. Collapsed rather
            // than duplicated; still fully present for anyone who opens it.
            <details className="mt-2" data-testid="run-detail-ledger-details">
              <summary className="cursor-pointer text-sm text-muted-foreground">
                {t('aiAgentsRuns.detail.ledger.collapsedSummary', { count: run.ledger.length })}
              </summary>
              <LedgerTable ledger={run.ledger} t={t} />
            </details>
          ) : (
            <>
              <p className="mt-1 text-xs text-muted-foreground" data-testid="run-detail-ledger-description">
                {t('aiAgentsRuns.detail.ledger.description')}
              </p>
              <LedgerTable ledger={run.ledger} t={t} />
            </>
          )}
        </div>

        <div className="rounded-lg border bg-card p-4">
          <h2 className="text-sm font-semibold">{t('aiAgentsPage.runs.detail.intents.title')}</h2>
          {run.intents.length === 0 ? (
            <InCardEmpty
              testId="run-detail-intents-empty"
              title={t('aiAgentsPage.runs.detail.intents.empty')}
              description={t('aiAgentsRuns.detail.intents.emptyDescription')}
            />
          ) : (
            <ul data-testid="run-detail-intents" className="mt-2 space-y-1 text-sm">
              {run.intents.map((intent) => (
                <li key={intent.id} className="flex flex-wrap items-center gap-2">
                  <span className="font-medium">{intent.actionName}</span>
                  <span className="text-xs text-muted-foreground">{intentStatusLabel(t, intent.status)}</span>
                  {/* bare-hash-anchor-exempt: run detail is its own page, a real cross-page link */}
                  <a href={`/approvals#intent-${intent.id}`} className="text-primary hover:underline">
                    {t('aiAgentsPage.runs.detail.intents.viewAll')}
                  </a>
                </li>
              ))}
            </ul>
          )}
        </div>
      </>
    );
  };

  return (
    <div data-testid={run ? 'run-detail-page' : undefined}>
      <RecordPage<AiAgentRunDetailDto>
        // There is no link kind for a run; the header reads the kind only for an organization's own record.
        kind="policy"
        id={runId}
        object={t('aiAgentsRuns.detail.object')}
        home={{ href: RUNS_HREF, label: t('aiAgentsPage.runs.detail.back') }}
        copy={{ errorTitle: t('aiAgentsPage.runs.detail.errors.load') }}
        testId="run-detail"
        record={run}
        status={status}
        reload={(opts) => load(opts?.silent)}
        // The day is in the name of the browser tab: two runs of one agent are told apart.
        context={(shown) => ({
          orgId: shown.orgId,
          label: [titleOf(shown), shown.startedAt && formatDate(shown.startedAt)].filter(Boolean).join(' · '),
        })}
        breadcrumbs={(shown) => [{ label: t('aiAgentsPage.runs.title'), href: RUNS_HREF }, { label: titleOf(shown) }]}
        header={header}
        body={sections}
      />
      {stopRun.dialog}
    </div>
  );
}

/**
 * The line under the title: when the run started, how long it took, and what it
 * left for a person to look at.
 */
function runHeaderFacts(t: TFunction<'settings'>, run: AiAgentRunDetailDto): ReactNode[] {
  const muted = 'text-xs text-muted-foreground';
  const durationMs = run.startedAt && run.finishedAt
    ? new Date(run.finishedAt).getTime() - new Date(run.startedAt).getTime()
    : null;
  const runIsLive = isLiveRunStatus(run.status);
  const stopReason = run.status === 'cancelled' ? stopReasonLabel(t, run.errorCode) : null;
  // UI critique finding #1c — computed by the server with the helper the runs
  // list uses (`services/aiAgents/runFindings.ts`), so the two surfaces cannot
  // badge one run with different numbers.
  const findingsToReview = run.findingsToReview;
  // Same rule as the runs list's `findingsOverrideActive`: any verdict that
  // is not already an attention-tone one understates a run that left
  // findings behind, so the findings count takes the badge and the verdict
  // becomes secondary text.
  const verdictUnderstatesFindings =
    findingsToReview > 0 && verdictTone(run.runVerdict ?? '') !== 'danger';
  const exceeded = [
    run.budgetExceeded && t('aiAgentsPage.runs.detail.flags.budgetExceeded'),
    run.wallClockExceeded && t('aiAgentsPage.runs.detail.flags.wallClockExceeded'),
    run.maxTurnsExceeded && t('aiAgentsPage.runs.detail.flags.maxTurnsExceeded'),
  ].filter((flag): flag is string => Boolean(flag));

  const facts: ReactNode[] = [
    <span className="text-sm text-muted-foreground" data-testid="run-detail-header-started">
      <span className="sr-only">{t('aiAgentsRuns.detail.header.startedLabel')}</span>
      {run.startedAt ? formatTime(run.startedAt) : '—'}
    </span>,
    runIsLive && <LiveIndicator label={t('aiAgentsRuns.live.label')} />,
    // Review finding #7: `run-detail-verdict-badge` is a stable wrapper present
    // in BOTH branches, so "the verdict badge" never vanishes because the
    // findings override fired; the findings badge has its own nested testid.
    <span data-testid="run-detail-verdict-badge">
      {verdictUnderstatesFindings ? (
        <span data-testid="run-detail-findings-badge" className={badgeClass('warning', { size: 'sm' })}>
          {t('aiAgentsRuns.detail.findings.badge', { count: findingsToReview })}
        </span>
      ) : (
        <span className={badgeClass(verdictTone(run.runVerdict ?? ''), { size: 'sm' })}>
          {verdictLabel(t, run.runVerdict, run.status)}
        </span>
      )}
    </span>,
    // P2-4 (#4191, Task 12) — the detail DTO carries no `profile` the page can
    // badge, so `ticketProposal !== null` is the discriminator.
    run.ticketProposal && (
      <span data-testid="run-detail-profile-triage" className={badgeClass('muted', { size: 'sm' })}>
        {t('aiAgentsPage.runs.profile.triage')}
      </span>
    ),
    <span className={`inline-flex items-center gap-1 ${muted}`} data-testid="run-detail-header-duration">
      <Clock className="h-3.5 w-3.5" aria-hidden="true" />
      <span className="sr-only">{t('aiAgentsPage.runs.detail.labels.duration')}</span>
      {formatDuration(durationMs)}
    </span>,
    // UI critique finding #8 — the machine's own call, which the findings badge overrides.
    verdictUnderstatesFindings && (
      <span className={muted} data-testid="run-detail-verdict-secondary">
        {t('aiAgentsRuns.detail.header.machineVerdict', { verdict: verdictLabel(t, run.runVerdict, run.status) })}
      </span>
    ),
    // #12951 — why a stopped run stopped: a person, or its agent being
    // switched off. Any other cancellation reads as the badge alone.
    stopReason && <span className={muted} data-testid="run-detail-stop-reason">{stopReason}</span>,
    exceeded.length > 0 && (
      <span className="flex flex-wrap gap-2" data-testid="run-detail-flags">
        {exceeded.map((flag) => <span key={flag} className={badgeClass('warning', { size: 'sm' })}>{flag}</span>)}
      </span>
    ),
  ];
  return facts.filter(Boolean);
}

/** What the agent found, in its own words, beside the facts of the run. */
function RunSummaryCard({ run, t }: { run: AiAgentRunDetailDto; t: TFunction<'settings'> }) {
  return (
    <div className="rounded-lg border bg-card p-4">
      {/* Two columns from `lg` only when there IS a summary for the facts to sit beside. */}
      <div data-testid="run-detail-header-body" className={run.summary ? 'lg:flex lg:items-start lg:gap-8' : ''}>
        {run.summary && (
          <section className="min-w-0 max-w-prose max-lg:mb-4 lg:flex-1" aria-labelledby="run-detail-summary-heading">
            <h2 id="run-detail-summary-heading" className="text-sm font-semibold">
              {t('aiAgentsRuns.detail.summary.title')}
            </h2>
            <div className="mt-1.5 text-sm leading-relaxed text-foreground [overflow-wrap:anywhere]" data-testid="run-detail-summary">
              <RunSummaryMarkdown markdown={run.summary} />
            </div>
          </section>
        )}
        <div className={run.summary ? 'lg:w-72 lg:flex-none' : undefined}>
          <RecordFacts facts={runFacts(t, run)} layout={run.summary ? 'side' : 'grid'} testId="run-detail-meta" />
        </div>
      </div>

      {/* Wave 6 PR 4 (#3828, Task 4) — anomaly-triggered runs are
          device-bound (unlike ticket runs), so `deviceId` is always set
          alongside `anomalyIncidentId` in practice; the guard covers the
          same "moved/deleted reads as absent" edge case the API applies. */}
      {run.anomalyIncidentId && run.deviceId && (
        <a
          href={`/devices/${run.deviceId}#anomalies`}
          data-testid="run-detail-anomaly-link"
          className="mt-3 inline-flex items-center gap-1 text-sm font-medium text-sky-700 hover:underline dark:text-sky-400"
        >
          {t('aiAgentsPage.runs.detail.anomalyLink')}
          <ExternalLink className="h-3 w-3" />
        </a>
      )}
    </div>
  );
}

function runFacts(t: TFunction<'settings'>, run: AiAgentRunDetailDto): RecordFact[] {
  // Wisp W07 (#9920, spec §13) — a run admitted under a Wisp grant names the
  // person whose authority it ran under. Null for every other run.
  const wispProvenance = readWispProvenance(run);
  const facts: Array<RecordFact | false | null> = [
    {
      id: 'device',
      label: t('aiAgentsPage.runs.detail.labels.device'),
      value: run.deviceHostname
        ? <EntityLink kind="device" id={run.deviceId ?? ''} name={run.deviceHostname} />
        : t('aiAgentsPage.runs.detail.labels.noDevice'),
    },
    {
      id: 'trigger',
      label: t('aiAgentsPage.runs.detail.labels.trigger'),
      value: <RunTrigger label={triggerLabel(t, run.triggerKind)} record={run.triggerRecord} />,
    },
    wispProvenance && {
      id: 'wisp',
      label: t('aiAgentsPage.runs.detail.labels.requestedBy'),
      value: t('aiAgentsPage.runs.detail.labels.wispFor', { name: wispGrantorLabel(wispProvenance) }),
      testId: 'run-detail-wisp',
    },
    { id: 'cost', label: t('aiAgentsPage.runs.detail.labels.cost'), value: formatCurrency(run.costCents / 100) },
    // Execution plane W05 (spec §5.6, §10) — sandbox compute, shown BESIDE the
    // token cost rather than folded into it: they are different bills with
    // different levers. Hidden at 0, which is every run that never built a
    // sandbox. `computeUsageEstimated` says the provider could not report usage
    // and the run settled at its reservation — a worst-case number must not be
    // presented as a measurement.
    run.computeCents > 0 && {
      id: 'compute',
      label: t('aiAgentsPage.runs.detail.labels.computeCost'),
      value: (
        <>
          {formatCurrency(run.computeCents / 100)}
          {run.computeUsageEstimated && (
            <span className="ml-1 text-xs text-muted-foreground">
              {t('aiAgentsPage.runs.detail.labels.computeEstimated')}
            </span>
          )}
        </>
      ),
      testId: 'run-detail-compute-cost',
    },
    run.analysisScope && {
      id: 'scope',
      label: t('aiAgentsPage.runs.detail.labels.scope'),
      value: analysisScopeLabel(t, run.analysisScope),
      testId: 'run-detail-scope',
    },
    // The duration stands in the header (UI critique finding #4).
    { id: 'queued', label: t('aiAgentsPage.runs.detail.labels.queuedAt'), value: formatDateTime(run.queuedAt) },
    { id: 'started', label: t('aiAgentsPage.runs.detail.labels.startedAt'), value: run.startedAt ? formatDateTime(run.startedAt) : '—' },
    { id: 'finished', label: t('aiAgentsPage.runs.detail.labels.finishedAt'), value: run.finishedAt ? formatDateTime(run.finishedAt) : '—' },
    { id: 'turns', label: t('aiAgentsPage.runs.detail.labels.turnCount'), value: formatNumber(run.turnCount) },
  ];
  return facts.filter((fact): fact is RecordFact => Boolean(fact));
}
