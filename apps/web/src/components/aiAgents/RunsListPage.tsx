import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { History } from 'lucide-react';
import { fetchWithAuth } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { formatCurrency } from '@/lib/i18n/format';
import { formatTimeAgo } from '@/lib/formatTime';
import { keepHashAcrossOrgSwitch } from '@/lib/orgSwitch';
import { badgeClass, isUnreviewedTerminalStatus, runStatusTone, verdictTone } from './statusBadge';
import { EmptyState } from '../shared/EmptyState';
import { EntityLink } from '../shared/EntityLink';
import { PageHeader } from '../shared/PageHeader';
import type { AiAgentRunListItemDto, AiAgentRunStatus } from '@breeze/shared';
import { AI_AGENT_RUN_STATUSES } from '@breeze/shared';
import { useStableT } from '@/lib/i18n/useStableT';
import { parseHashGrammar, writeHashKeys } from '../../lib/hashParams';
import ReadFailed from '../shared/ReadFailed';
import { LinkOrganizationNotice, OrganizationRefused, useOrganizationRefused } from './LinkOrganization';
import { OrganizationFilter, useOrganizationFilter } from './OrganizationFilter';
import { RunTrigger } from './RunTrigger';
import { replaceUrl } from '../../lib/replaceUrl';
import { isStoppableRunStatus, useStopRun } from './StopRunControl';

// SSR-safe: reading `window` inside an effect (not a `useState` initializer)
// avoids the hydration-mismatch class useHashState.ts documents — this page
// mounts `client:load` (index.astro), so it IS server-rendered first.
const useIsomorphicLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect;

/**
 * Review finding #2 (agent → runs deep link): the hash form wins over the
 * legacy `?agentId=` query param, per CLAUDE.md's hash-for-transient-UI-state
 * convention — the query param is kept only for whatever already links to it.
 *
 * Review finding #1: a malformed percent-escape (`#agent=%`) makes
 * `decodeURIComponent` throw. Uncaught, that exception fires inside the
 * mount layout effect, before the gated first fetch ever runs — the page
 * renders blank forever. The whole parse is wrapped so a bad hash degrades
 * to "no deep link" instead of taking the page down with it.
 */
function parseAgentIdFromLocation(): string | undefined {
  if (typeof window === 'undefined') return undefined;
  try {
    const hash = window.location.hash.replace(/^#/, '');
    const hashMatch = /(?:^|&)agent=([^&]*)/.exec(hash);
    if (hashMatch?.[1]) return decodeURIComponent(hashMatch[1]);
    const fromQuery = new URLSearchParams(window.location.search).get('agentId');
    return fromQuery || undefined;
  } catch {
    return undefined;
  }
}

function parseStatusFromLocation(): AiAgentRunStatus | '' {
  if (typeof window === 'undefined') return '';
  const [status] = parseHashGrammar(window.location.hash, []).params.status ?? [];
  return AI_AGENT_RUN_STATUSES.find((known) => known === status) ?? '';
}

function parseOrgFromLocation(): string {
  if (typeof window === 'undefined') return '';
  return parseHashGrammar(window.location.hash, []).params.org?.[0] ?? '';
}

/** Puts the filters into the address. The legacy `?agentId=` goes: it would come back on a reload. */
function writeFiltersToLocation(agentId: string, status: string, orgId: string): void {
  const search = new URLSearchParams(window.location.search);
  search.delete('agentId');
  const query = search.toString();
  const hash = writeHashKeys(window.location.hash, {
    agent: agentId ? [agentId] : null,
    status: status ? [status] : null,
    org: orgId ? [orgId] : null,
  }, []);
  replaceUrl(`${window.location.pathname}${query ? `?${query}` : ''}${hash}`);
}

/** Cost is per-run spend, not every viewer wants it on screen by default — a
 *  simple, per-viewer, persisted-but-not-synced preference (no cross-tab/
 *  same-page sync needed: this page has exactly one instance of the toggle,
 *  unlike billingUi.tsx's SHOW_INTERNAL_MARGIN_KEY). */
const SHOW_COST_KEY = 'breeze:ai-agents-runs-show-cost';
function readShowCost(): boolean {
  try {
    return localStorage.getItem(SHOW_COST_KEY) === '1';
  } catch {
    return false;
  }
}

/** `startedAt`→`finishedAt` span, without the wait in the queue: the same span
 *  the run's own page shows. A dash while the run hasn't finished or never
 *  started. Deliberately not i18n'd: "5m 12s" is a measurement unit string,
 *  not translated prose, matching RunDetailPage's formatDuration. */
function formatRunDuration(startedAt: string | null, finishedAt: string | null): string {
  if (!startedAt || !finishedAt) return '—';
  const ms = new Date(finishedAt).getTime() - new Date(startedAt).getTime();
  if (!Number.isFinite(ms) || ms < 0) return '—';
  const totalSeconds = Math.round(ms / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return minutes > 0 ? `${minutes}m ${seconds}s` : `${seconds}s`;
}

/**
 * Review finding #1: a relative "Started" value alone isn't enough — the
 * absolute timestamp must be programmatically available (`dateTime`) and
 * exposed to assistive tech, not just sighted users hovering for a `title`
 * tooltip.
 *
 * Review finding #4: `<time>` has no ARIA naming role of its own — it maps to
 * `generic`, and ARIA prohibits a `generic` element from taking an
 * `aria-label`/`aria-labelledby` (naming is stripped, not merely ignored).
 * The absolute timestamp is exposed instead as an `sr-only` text node inside
 * the element, so it's read as part of the element's own content rather than
 * relying on a naming attribute the accessibility tree throws away.
 */
function StartedCell({ startedAt }: { startedAt: string | null }) {
  const { t } = useTranslation('settings');
  if (!startedAt) return <span>{t('aiAgentsRuns.list.notStarted')}</span>;
  const absolute = formatDateTime(startedAt);
  return (
    <time dateTime={startedAt} title={absolute}>
      {formatTimeAgo(startedAt)}
      <span className="sr-only"> ({absolute})</span>
    </time>
  );
}

interface RunsResponse {
  data: AiAgentRunListItemDto[];
  nextCursor: string | null;
}

/** Most run ids one `?ids=` read takes. */
const RUN_IDS_MAX = 50;

/** The named runs as they are now, whatever their status. Throws when a read fails. */
async function readRunsById(ids: string[]): Promise<AiAgentRunListItemDto[]> {
  const runs: AiAgentRunListItemDto[] = [];
  for (let i = 0; i < ids.length; i += RUN_IDS_MAX) {
    const response = await fetchWithAuth(`/ai/agents/runs?ids=${ids.slice(i, i + RUN_IDS_MAX).join(',')}`);
    const body = response.ok ? ((await response.json()) as Partial<RunsResponse>) : null;
    if (!Array.isArray(body?.data)) throw new Error('Unable to refresh the shown runs');
    runs.push(...body.data);
  }
  return runs;
}

interface AgentOption {
  id: string;
  name: string;
}

const PAGE_LIMIT = 25;

/** Every status NOT in this set is "live" — treat an unrecognized future
 * status as live too, so a run never silently stops updating just because
 * this list predates it. */
const TERMINAL_RUN_STATUSES = new Set<AiAgentRunStatus>([
  'completed', 'failed', 'cancelled', 'expired', 'skipped', 'blocked',
]);
function isLiveRunStatus(status: AiAgentRunStatus): boolean {
  return !TERMINAL_RUN_STATUSES.has(status);
}

const LIST_POLL_INTERVAL_MS = 10_000;
/**
 * Review finding P2-1 (#4187 critique): a run started after the initial page
 * load never appeared, because polling stopped entirely once every visible
 * row was terminal. While unfiltered and on page 1, a run can start at any
 * time (not just while another run is already live), so keep a slow idle
 * poll going even with nothing live on screen — same mechanism, longer
 * cadence.
 */
const LIST_IDLE_POLL_INTERVAL_MS = 30_000;

/**
 * Decorative pulse next to a live row's status badge. The dot itself is
 * `aria-hidden` — it is a sighted-user cue only; the substantive
 * accessibility signal is the `aria-live="polite"` region on the status text
 * itself (screen readers announce the status word changing), plus the
 * sr-only label here so an accessibility tree still names what the dot means
 * for a screen-reader user who tabs to it.
 */
function LiveIndicator({ label, testId = 'run-live-indicator' }: { label: string; testId?: string }) {
  return (
    <span className="ml-1.5 inline-flex items-center" data-testid={testId}>
      <span className="relative flex h-2 w-2" aria-hidden="true">
        <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-sky-500 opacity-75" />
        <span className="relative inline-flex h-2 w-2 rounded-full bg-sky-500" />
      </span>
      <span className="sr-only">{label}</span>
    </span>
  );
}

// Literal-key label lookups (not dynamic t()) so the keyUsage guard can verify
// every enum label statically — see DeviceChangeHistoryTab's typeLabel/actionLabel.
function statusLabel(t: (key: string) => string, value: AiAgentRunStatus): string {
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

/** Loose local alias — the shared badges/cells below need the optional
 *  interpolation-options overload (`{{count}}`) that the narrower
 *  single-arg `t` type used by the literal-key label lookups doesn't carry. */
type TFn = (key: string, options?: Record<string, unknown>) => string;

/**
 * UI critique finding #1 — mirrors RunDetailPage's `verdictUnderstatesFindings`:
 * a `no_action`-and-similar verdict must not read as "nothing to see here"
 * when the run actually left findings for a human to review. Broadened from
 * RunDetailPage's `runVerdict === 'no_action'` check to any verdict whose
 * tone isn't already `danger` — `needs_attention` already signals "this
 * needs review" on its own, so it's the one verdict the override leaves
 * alone.
 */
function findingsOverrideActive(run: AiAgentRunListItemDto): boolean {
  return run.findingsToReview > 0 && verdictTone(run.runVerdict ?? '') !== 'danger';
}

/**
 * The four mutually-exclusive run-profile chips (sweep/narrative/triage/design),
 * shared between the desktop table row and the mobile card so both surfaces
 * stay in sync. `idPrefix` keeps mobile-card testids distinct from the
 * desktop table's (`ai-agent-run-profile-*`) so `getByTestId` in tests never
 * matches two elements at once — only one of the two surfaces is visible at
 * a given viewport, but both exist in the jsdom tree.
 *
 * UI critique finding #7 — all three chips use the `muted` tone (not
 * `info`), so a blue "Running" status badge is the only blue signal in a
 * row; without this, "Running" (status) and "Sweep" (profile) both read as
 * the same blue and colour stopped meaning anything specific.
 */
function ProfileBadges({
  run,
  t,
  idPrefix,
}: {
  run: AiAgentRunListItemDto;
  t: TFn;
  idPrefix: string;
}) {
  return (
    <>
      {run.profile === 'sweep' && (
        <span
          data-testid={`${idPrefix}-profile-sweep-${run.id}`}
          className={badgeClass('muted', { size: 'sm' })}
        >
          {t('aiAgentsPage.runs.profile.sweep')}
        </span>
      )}
      {/* Phase 2 wave P2-3 (#4190) — a narrative-profile run is the weekly
          org report, not a device outcome; the badge is what tells the two
          apart in a mixed list. */}
      {run.profile === 'narrative' && (
        <span
          data-testid={`${idPrefix}-profile-narrative-${run.id}`}
          className={badgeClass('muted', { size: 'sm' })}
        >
          {t('aiAgentsPage.runs.profile.narrative')}
        </span>
      )}
      {/* Phase 2 wave P2-4 (#4191, Task 12) — a triage-profile run is a
          ticket outcome, not a device incident; same "tell the two apart in
          a mixed list" rationale as the sweep/narrative badges above. */}
      {run.profile === 'triage' && (
        <span
          data-testid={`${idPrefix}-profile-triage-${run.id}`}
          className={badgeClass('muted', { size: 'sm' })}
        >
          {t('aiAgentsPage.runs.profile.triage')}
        </span>
      )}
      {/* Fleet Designer (W01) — a design-profile run is a fleet-wide report,
          not a device outcome; same "tell it apart in a mixed list"
          rationale as the sweep/narrative/triage badges above. */}
      {run.profile === 'design' && (
        <span
          data-testid={`${idPrefix}-profile-design-${run.id}`}
          className={badgeClass('muted', { size: 'sm' })}
        >
          {t('aiAgentsPage.runs.profile.design')}
        </span>
      )}
    </>
  );
}

/**
 * The Verdict badge alone (no layout wrapper) — shared between the desktop
 * table cell and the mobile card, which each place it in a different
 * surrounding flex row (the mobile card's combines it with the status
 * badge; the desktop table cell keeps status in its own column). Renders
 * the findings-to-review override (finding #1) when active; the caller is
 * responsible for rendering the demoted verdict as secondary text alongside
 * it via `findingsOverrideActive` + `verdictLabel`.
 */
function VerdictBadge({ run, t, idPrefix }: { run: AiAgentRunListItemDto; t: TFn; idPrefix: string }) {
  return (
    <span data-testid={`${idPrefix}-verdict-${run.id}`}>
      {findingsOverrideActive(run) ? (
        <span
          data-testid={`${idPrefix}-findings-badge-${run.id}`}
          className={badgeClass('warning', { size: 'sm' })}
        >
          {t('aiAgentsRuns.detail.findings.badge', { count: run.findingsToReview })}
        </span>
      ) : (
        <span className={badgeClass(verdictTone(run.runVerdict ?? ''), { size: 'sm' })}>
          {verdictLabel(t, run.runVerdict, run.status)}
        </span>
      )}
    </span>
  );
}

/** The real verdict, demoted to secondary muted text once the findings
 *  override above has taken its place as the primary badge (finding #1). */
function VerdictSecondary({ run, t, idPrefix }: { run: AiAgentRunListItemDto; t: TFn; idPrefix: string }) {
  if (!findingsOverrideActive(run)) return null;
  return (
    <div data-testid={`${idPrefix}-verdict-secondary-${run.id}`} className="mt-1 text-xs text-muted-foreground">
      {verdictLabel(t, run.runVerdict, run.status)}
    </div>
  );
}

/**
 * UI critique finding #3 — the mobile equivalent of a table row: stacked
 * card (agent + org / status + verdict + profile chips / excerpt / a muted
 * meta line), mirroring `SweepFindingCard`'s table→card degradation pattern
 * in RunDetailPage. Shares `VerdictBadge`/`ProfileBadges` with the desktop
 * table cell so the two surfaces never drift; `idPrefix` keeps this card's
 * testids distinct from the table row's so `getByTestId` never matches two
 * elements — only one of the two surfaces is visible (and in the a11y
 * tree) at a given viewport, via `hidden`/`md:hidden`, but both exist in
 * the jsdom tree.
 */
/** #12951 — the row/card Stop button. Stops the click from reaching the row's
 *  click-anywhere navigation; the confirm dialog is owned by the page. */
function StopButton({
  testId,
  agent,
  t,
  onStop,
  disabled,
  className = '',
}: {
  testId: string;
  agent: string;
  t: TFn;
  onStop: () => void;
  disabled: boolean;
  className?: string;
}) {
  return (
    <button
      type="button"
      data-testid={testId}
      aria-label={t('aiAgentsRuns.stop.ariaLabel', { agent })}
      onClick={(event) => {
        event.stopPropagation();
        onStop();
      }}
      disabled={disabled}
      className={`rounded-md border border-destructive/40 px-2 py-0.5 text-xs font-medium text-destructive hover:bg-destructive/10 disabled:cursor-not-allowed disabled:opacity-50 ${className}`}
    >
      {t('aiAgentsRuns.stop.action')}
    </button>
  );
}

function RunOrg({ run }: { run: AiAgentRunListItemDto }) {
  return run.orgName ? <EntityLink kind="org" id={run.orgId} name={run.orgName} tone="muted" /> : <>—</>;
}

function RunCard({
  run,
  t,
  showCost,
  onNavigate,
  stop,
}: {
  run: AiAgentRunListItemDto;
  t: TFn;
  showCost: boolean;
  onNavigate: (runId: string) => void;
  /** #12951 — the Stop control, when this viewer may stop this run. */
  stop: { onStop: () => void; disabled: boolean } | null;
}) {
  const live = isLiveRunStatus(run.status);
  return (
    <li
      data-testid={`runs-list-card-${run.id}`}
      className="cursor-pointer rounded-lg border bg-card p-3 text-sm"
      onClick={() => onNavigate(run.id)}
    >
      {/* Line 1: agent + org. */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <a
          href={`/ai-agents/runs/${run.id}`}
          data-testid={`runs-list-card-link-${run.id}`}
          className="font-medium text-primary hover:underline"
          onClick={(event) => event.stopPropagation()}
        >
          {run.agentName ?? t('aiAgentsPage.runs.noAgent')}
        </a>
        <span className="min-w-0 text-xs text-muted-foreground"><RunOrg run={run} /></span>
      </div>

      {/* Line 2: status + findings/verdict + profile chips. */}
      <div className="mt-2 flex flex-wrap items-center gap-1.5">
        <span
          className={badgeClass(runStatusTone(run.status), { size: 'sm' })}
          aria-live={live ? 'polite' : undefined}
        >
          {statusLabel(t, run.status)}
        </span>
        {live && (
          <LiveIndicator label={t('aiAgentsRuns.live.label')} testId={`runs-list-card-live-indicator-${run.id}`} />
        )}
        <VerdictBadge run={run} t={t} idPrefix="runs-list-card" />
        <ProfileBadges run={run} t={t} idPrefix="runs-list-card" />
        {stop && (
          <StopButton
            testId={`runs-list-card-stop-${run.id}`}
            agent={run.agentName ?? t('aiAgentsPage.runs.noAgent')}
            t={t}
            onStop={stop.onStop}
            disabled={stop.disabled}
            className="ml-auto"
          />
        )}
      </div>
      <VerdictSecondary run={run} t={t} idPrefix="runs-list-card" />

      {/* Line 3: the agent's own excerpt, when it has one. */}
      {run.summaryExcerpt && (
        <p
          data-testid={`runs-list-card-summary-${run.id}`}
          className="mt-1.5 line-clamp-1 text-xs text-muted-foreground"
        >
          {run.summaryExcerpt}
        </p>
      )}

      {/* Muted meta line: started / duration (/ cost when toggled on). */}
      <div className="mt-2 flex flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground">
        <RunTrigger label={triggerLabel(t, run.triggerKind)} record={run.triggerRecord} />
        <span aria-hidden="true">·</span>
        <StartedCell startedAt={run.startedAt} />
        <span aria-hidden="true">·</span>
        <span>{formatRunDuration(run.startedAt, run.finishedAt)}</span>
        {showCost && (
          <>
            <span aria-hidden="true">·</span>
            <span data-testid={`runs-list-card-cost-${run.id}`}>{formatCurrency(run.costCents / 100)}</span>
          </>
        )}
      </div>
    </li>
  );
}

/**
 * Wave 6 PR 1 (#3828) — the org-wide execution-trace runs list:
 * `GET /ai/agents/runs`, keyset-paginated on `(queuedAt DESC, id DESC)`.
 * Every row is the safe list-item projection (`AiAgentRunListItemDto`) — no
 * outcome payload, no raw tool input, ever. Row click goes to
 * `/ai-agents/runs/:id` for the full execution trace.
 *
 * The cursor is kept in component state, not the URL — the repo's
 * `window.location.hash`-only rule for transient UI state (CLAUDE.md) extends
 * to pagination cursors, which are exactly that: a "load more" position, not
 * a shareable/bookmarkable view.
 *
 * UI critique fixes: the whole page polls the first page every
 * `LIST_POLL_INTERVAL_MS` while any visible row is still in flight
 * (`hasLiveRun`), merging fresh rows in by id so a "Load more" page beyond
 * the first isn't clobbered; polling pauses while the tab is hidden.
 * When unfiltered, a run started after the initial load is prepended (not
 * just merged by id), and polling never stops outright — it drops to a slow
 * `LIST_IDLE_POLL_INTERVAL_MS` cadence once nothing visible is live, so a
 * brand-new run still surfaces without a manual reload.
 */
export default function RunsListPage() {
  const { t } = useTranslation('settings');
  const stableT = useStableT(t); // #3632: effect-safe translator; JSX keeps `t`
  // Honor the global Current/All-orgs scope toggle, same as AlertsPage:
  // `fetchWithAuth` auto-injects `?orgId=<currentOrgId>` whenever one org is
  // selected, so a scope change must trigger a refetch or the list keeps
  // showing the previous scope's rows.
  const currentOrgId = useOrgStore((s) => s.currentOrgId);
  const [runs, setRuns] = useState<AiAgentRunListItemDto[]>([]);
  const [agents, setAgents] = useState<AgentOption[]>([]);
  // #10135: kinds present on the partner, for the report links in the header.
  const [agentKinds, setAgentKinds] = useState<ReadonlySet<string>>(new Set());
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string>();
  /** The HTTP status of the refusal that `error` speaks of. */
  const [errorStatus, setErrorStatus] = useState<number | null>(null);
  const [loadMoreError, setLoadMoreError] = useState<string>();
  const [nextCursor, setNextCursor] = useState<string | null>(null);

  const [agentFilter, setAgentFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState<AiAgentRunStatus | ''>('');
  const [askedOrg, setAskedOrg] = useState('');
  const orgFilter = useOrganizationFilter(askedOrg);
  const orgRefused = useOrganizationRefused(orgFilter, errorStatus);
  const hasActiveFilter = Boolean(agentFilter || statusFilter || orgFilter);

  const changeFilters = useCallback((agentId: string, status: AiAgentRunStatus | '', orgId: string) => {
    setAgentFilter(agentId);
    setStatusFilter(status);
    setAskedOrg(orgId);
    writeFiltersToLocation(agentId, status, orgId);
  }, []);
  // A switch to the organization of the link is a step into that link: its other filters stay.
  useEffect(() => keepHashAcrossOrgSwitch(() => {
    const orgId = parseOrgFromLocation();
    return orgId && orgId === useOrgStore.getState().currentOrgId
      ? writeHashKeys(window.location.hash, { org: null }, [])
      : null;
  }), []);
  const clearFilters = useCallback(() => changeFilters('', '', ''), [changeFilters]);

  // When the shown runs were last read, and whether a live update failed since.
  const [readAt, setReadAt] = useState<string | null>(null);
  const [refreshFailed, setRefreshFailed] = useState(false);
  const markRead = useCallback(() => {
    setReadAt(new Date().toISOString());
    setRefreshFailed(false);
  }, []);

  const [showCost, setShowCost] = useState(false);
  const toggleShowCost = useCallback(() => {
    setShowCost((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(SHOW_COST_KEY, next ? '1' : '0');
      } catch {
        // Best-effort — the preference just won't survive a reload.
      }
      return next;
    });
  }, []);

  // Review finding #2 — deep link from the agents list: `?agentId=` and the
  // hash form `#agent=<id>` both pre-select the agent filter, hash winning.
  // Starts at the SSR-safe default ('') and adopts the URL post-mount, before
  // paint, so a deep link lands on the right filter without a flash of the
  // unfiltered list (same rationale as useHashState.ts).
  //
  // `deepLinkResolved` gates the very first fetch (below) so it can never
  // race the deep-link's own `setAgentFilter` — both are set in the same
  // layout-effect pass, so the first fetch effect that's allowed to run
  // always sees the resolved filter, regardless of exactly how React
  // schedules the layout-effect-triggered re-render relative to the mount's
  // passive effects.
  //
  // Review finding #5: `applyDeepLink` now sets the filter unconditionally
  // (falling back to `''`), not just when a value is present — the previous
  // guard meant navigating the hash away (`#agent=a1` → no hash) left the
  // stale filter applied forever, since `hashchange` fired with `fromUrl ===
  // undefined` and the old `if (fromUrl !== undefined)` skipped clearing it.
  //
  // Review finding #5 also moves the cost-preference read into this same
  // layout effect (it used to be a separate passive `useEffect`, so
  // `showCost` flipped true a tick after the deep-link filter resolved,
  // instead of both settling in the same pre-paint pass).
  const [deepLinkResolved, setDeepLinkResolved] = useState(false);
  useIsomorphicLayoutEffect(() => {
    setShowCost(readShowCost());
    const applyDeepLink = () => {
      setAgentFilter(parseAgentIdFromLocation() ?? '');
      setStatusFilter(parseStatusFromLocation());
      setAskedOrg(parseOrgFromLocation());
      setDeepLinkResolved(true);
    };
    applyDeepLink();
    window.addEventListener('hashchange', applyDeepLink);
    return () => window.removeEventListener('hashchange', applyDeepLink);
  }, []);

  // Monotonic request id — same stale-response guard as DeviceChangeHistoryTab:
  // a fresh page-1 load (filter change) bumps it so a late "Load more" response
  // can detect it's stale and bail before clobbering the new filter's rows.
  // The background poll (below) shares this counter too (review finding
  // P2-2, #4187 critique), so an out-of-order poll response — or a poll that
  // resolves after a filter change already started a fresh page-1 load — is
  // detected as stale and discarded rather than regressing the screen.
  const requestIdRef = useRef(0);
  // True once "Load more" was asked for: the list is then longer than page 1.
  const extendedRef = useRef(false);
  // A "Load more" under way. The poll waits for it instead of making its
  // answer stale.
  const appendingRef = useRef(false);
  const runsRef = useRef(runs);
  runsRef.current = runs;

  // Guards every setState in the background poll against firing after
  // unmount (review finding P2-2).
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Review finding #3: only flips true once the agents list has actually
  // loaded successfully — a fetch failure leaves it false so a deep-linked
  // `agentFilter` is never dropped just because we couldn't confirm it
  // against an incomplete (empty) options list.
  const [agentsLoaded, setAgentsLoaded] = useState(false);
  const [agentsFailed, setAgentsFailed] = useState(false);
  const loadAgents = useCallback(async () => {
    try {
      const response = await fetchWithAuth('/ai/agents');
      const body = response.ok ? ((await response.json()) as { data?: unknown }) : null;
      if (!mountedRef.current) return;
      if (!Array.isArray(body?.data)) {
        setAgentsFailed(true);
        return;
      }
      setAgents(
        (body.data as Array<{ id: string; name: string }>).map((a) => ({ id: a.id, name: a.name })),
      );
      setAgentKinds(new Set((body.data as Array<{ kind?: string }>).map((a) => a.kind ?? '')));
      setAgentsLoaded(true);
      setAgentsFailed(false);
    } catch {
      // The runs list itself still loads; the filter says it is incomplete.
      if (mountedRef.current) setAgentsFailed(true);
    }
  }, []);
  useEffect(() => {
    void loadAgents();
  }, [loadAgents]);

  // Review finding #3: a deep-linked `#agent=<id>` whose id matches nothing
  // in the loaded agents list (a stale link, a deleted/renamed agent, or a
  // partner-wide agent invisible under this caller's RLS context) desyncs
  // the filter — the dropdown falls back to its first option ("All agents")
  // while `agentFilter` state still holds the unmatched id, so every request
  // keeps sending an `agentId` the UI no longer visibly reflects. Once the
  // agents list has genuinely loaded, drop a filter that matches nothing and
  // take it out of the hash so the URL doesn't keep re-asserting it.
  useEffect(() => {
    if (!agentsLoaded || !agentFilter) return;
    if (agents.some((agent) => agent.id === agentFilter)) return;
    changeFilters('', statusFilter, askedOrg);
  }, [agentsLoaded, agents, agentFilter, statusFilter, askedOrg, changeFilters]);

  const fetchPage = useCallback(
    async (cursor: string | null, append: boolean) => {
      if (!append) {
        requestIdRef.current += 1;
        extendedRef.current = false;
      } else {
        extendedRef.current = true;
        appendingRef.current = true;
      }
      const requestId = requestIdRef.current;

      if (append) {
        setLoadingMore(true);
        setLoadMoreError(undefined);
      } else {
        setLoading(true);
        setError(undefined);
        setErrorStatus(null);
        setLoadMoreError(undefined);
      }
      try {
        const params = new URLSearchParams({ limit: String(PAGE_LIMIT) });
        if (agentFilter) params.set('agentId', agentFilter);
        if (statusFilter) params.set('status', statusFilter);
        if (orgFilter) params.set('orgId', orgFilter);
        if (cursor) params.set('cursor', cursor);

        const response = await fetchWithAuth(`/ai/agents/runs?${params.toString()}`);
        if (requestId !== requestIdRef.current) return;
        if (!response.ok) {
          // UI critique finding #6 — a "Load more" failure gets its own
          // copy, distinct from the page-1 load error it used to reuse.
          const message = append
            ? stableT('aiAgentsPage.runs.errors.loadMore')
            : stableT('aiAgentsPage.runs.errors.load', { status: response.status });
          if (append) setLoadMoreError(message);
          else {
            setError(message);
            setErrorStatus(response.status);
          }
          return;
        }
        const body = (await response.json()) as Partial<RunsResponse>;
        if (requestId !== requestIdRef.current) return;
        if (!Array.isArray(body.data)) {
          // A body we cannot read is an error, not zero runs — same lesson as
          // AiAgentsPage's `?? []` regression.
          const message = append
            ? stableT('aiAgentsPage.runs.errors.loadMore')
            : stableT('aiAgentsPage.runs.errors.load', { status: response.status });
          if (append) setLoadMoreError(message);
          else setError(message);
          return;
        }
        const page = body.data;
        setRuns((prev) => (append ? [...prev, ...page.filter((run) => !prev.some((known) => known.id === run.id))] : page));
        setNextCursor(body.nextCursor ?? null);
        // More rows further down say nothing about how old the first ones are.
        if (!append) markRead();
      } catch (err) {
        if (requestId !== requestIdRef.current) return;
        const message = append
          ? stableT('aiAgentsPage.runs.errors.loadMore')
          : err instanceof Error
            ? err.message
            : stableT('aiAgentsPage.runs.errors.load', { status: 0 });
        if (append) setLoadMoreError(message);
        else setError(message);
      } finally {
        if (append) {
          appendingRef.current = false;
          setLoadingMore(false);
        } else if (requestId === requestIdRef.current) {
          setLoading(false);
        }
      }
    },
    [agentFilter, statusFilter, orgFilter, currentOrgId, stableT, markRead],
  );

  useEffect(() => {
    if (!deepLinkResolved) return;
    setRuns([]);
    setNextCursor(null);
    void fetchPage(null, false);
  }, [fetchPage, deepLinkResolved]);

  /**
   * Background poll: re-fetches page 1 under the current filters.
   *
   * Before any "Load more" the list IS page 1, so the answer replaces it, and
   * the place to go on from moves with it: a new run pushes the oldest row
   * off page 1 and "Load more" brings that row back.
   *
   * After a "Load more" the longer list stays. Page 1 is merged in by id, new
   * runs take their place in the newest-first order, and the shown runs that
   * are still live but not on page 1 (further down, or no longer matching the
   * status filter) are read again by id, so none keeps an old status. When so
   * many runs are new that page 1 no longer meets the list, the list starts
   * again at page 1 rather than hide the gap.
   *
   * Shares `requestIdRef` with `fetchPage` (review finding P2-2): an
   * overlapping or out-of-order response — including one that resolves
   * after a filter change already kicked off a fresh page-1 load — is
   * detected as stale via the id check and discarded. `mountedRef` guards
   * against setting state after unmount.
   *
   * A failed poll keeps what is on screen, says so, and tries again next tick.
   */
  const pollListSilently = useCallback(async () => {
    if (appendingRef.current) return;
    requestIdRef.current += 1;
    const requestId = requestIdRef.current;
    try {
      const params = new URLSearchParams({ limit: String(PAGE_LIMIT) });
      if (agentFilter) params.set('agentId', agentFilter);
      if (statusFilter) params.set('status', statusFilter);
      if (orgFilter) params.set('orgId', orgFilter);
      const response = await fetchWithAuth(`/ai/agents/runs?${params.toString()}`);
      if (!mountedRef.current || requestId !== requestIdRef.current) return;
      if (!response.ok) {
        setRefreshFailed(true);
        return;
      }
      const body = (await response.json()) as Partial<RunsResponse>;
      if (!mountedRef.current || requestId !== requestIdRef.current) return;
      if (!Array.isArray(body.data)) {
        setRefreshFailed(true);
        return;
      }
      if (appendingRef.current) return;
      const page = body.data;
      const onPage = new Set(page.map((run) => run.id));
      const shown = runsRef.current;
      const meetsList = shown.length === 0 || shown.some((run) => onPage.has(run.id));
      if (!extendedRef.current || (!meetsList && body.nextCursor)) {
        extendedRef.current = false;
        setRuns(page);
        setNextCursor(body.nextCursor ?? null);
        markRead();
        return;
      }
      const elsewhere = shown.filter((run) => isLiveRunStatus(run.status) && !onPage.has(run.id)).map((run) => run.id);
      // Page 1 counts also when this second read fails; the next poll asks again.
      const reread = await readRunsById(elsewhere).catch(() => null);
      if (!mountedRef.current || requestId !== requestIdRef.current || appendingRef.current) return;
      // A run the server no longer sends is gone, not running.
      const gone = new Set(reread ? elsewhere.filter((id) => !reread.some((run) => run.id === id)) : []);
      const fresh = new Map([...page, ...(reread ?? [])].map((run) => [run.id, run] as const));
      setRuns((prev) =>
        [...prev.filter((run) => !fresh.has(run.id) && !gone.has(run.id)), ...fresh.values()]
          .sort((a, b) => b.queuedAt.localeCompare(a.queuedAt) || b.id.localeCompare(a.id)),
      );
      // The live rows further down were not read again: part of the list is old.
      if (reread) markRead();
      else setRefreshFailed(true);
    } catch {
      if (mountedRef.current && requestId === requestIdRef.current) setRefreshFailed(true);
    }
  }, [agentFilter, statusFilter, orgFilter, markRead]);

  // #12951 — Stop. Take the status the server reported for that row at once
  // (a row past page 1 is not refreshed by the poll), then re-read page 1.
  const handleStopSettled = useCallback(
    (runId: string, status: AiAgentRunStatus | null) => {
      if (status) {
        setRuns((prev) => prev.map((run) => (run.id === runId ? { ...run, status } : run)));
      }
      void pollListSilently();
    },
    [pollListSilently],
  );
  const stopRun = useStopRun({ onSettled: handleStopSettled });
  const stopFor = (run: AiAgentRunListItemDto) =>
    stopRun.canStop && isStoppableRunStatus(run.status)
      ? { onStop: () => stopRun.requestStop(run), disabled: stopRun.stoppingId !== null }
      : null;

  const hasLiveRun = runs.some((run) => isLiveRunStatus(run.status));

  useEffect(() => {
    // Nothing to poll for: a filtered view with nothing live won't change on
    // its own (review finding P2-1 only asks for the idle cadence on the
    // unfiltered page-1 view — a filtered terminal-only result set is inert).
    // One organization's runs are updated here as when the header selects it.
    if (!hasLiveRun && (agentFilter || statusFilter)) return undefined;
    const intervalMs = hasLiveRun ? LIST_POLL_INTERVAL_MS : LIST_IDLE_POLL_INTERVAL_MS;
    const interval = setInterval(() => {
      if (document.visibilityState === 'visible') void pollListSilently();
    }, intervalMs);
    return () => clearInterval(interval);
  }, [hasLiveRun, agentFilter, statusFilter, pollListSilently]);

  const handleRowNavigate = useCallback((runId: string) => {
    window.location.assign(`/ai-agents/runs/${runId}`);
  }, []);

  // UI critique finding #4 — a truly empty, unfiltered list has nothing to
  // filter yet, so the agent/status selects and the cost toggle only add
  // noise above the empty state's own configure-agents CTA. Still shown
  // while loading (we don't yet know the count) or erroring, and shown the
  // moment ANY filter is active (e.g. a deep link into a zero-total org) so
  // the active filter and its Clear affordance stay visible.
  const showFilterChrome = loading || Boolean(error) || runs.length > 0 || hasActiveFilter;

  return (
    <div className="space-y-6" data-testid="runs-list-page">
      {stopRun.dialog}
      <PageHeader
        testId="runs-list-header"
        icon={<History className="h-5 w-5" />}
        title={t('aiAgentsPage.runs.title')}
        description={t('aiAgentsPage.runs.description')}
        actions={
          showFilterChrome || agentKinds.has('research') || agentKinds.has('designer') ? (
            <>
              {agentKinds.has('research') && (
                <a
                  href="/ai-agents/fix-memory"
                  className="text-sm text-primary hover:underline"
                  data-testid="runs-link-fix-memory"
                >
                  {t('aiAgentsRuns.headerLinks.fixMemoryReport')}
                </a>
              )}
              {agentKinds.has('designer') && (
                <a
                  href="/ai-agents/fleet-design"
                  className="text-sm text-primary hover:underline"
                  data-testid="runs-link-fleet-design"
                >
                  {t('aiAgentsRuns.headerLinks.fleetDesignReport')}
                </a>
              )}
              {showFilterChrome && (
            <>
              <select
                data-testid="runs-list-filter-agent"
                aria-label={t('aiAgentsPage.runs.filters.agent')}
                value={agentFilter}
                onChange={(event) => changeFilters(event.target.value, statusFilter, askedOrg)}
                className="max-w-full rounded-md border bg-background px-3 py-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-primary/20"
              >
                <option value="">{t('aiAgentsPage.runs.filters.allAgents')}</option>
                {agents.map((agent) => (
                  <option key={agent.id} value={agent.id}>
                    {agent.name}
                  </option>
                ))}
                {/* The filter in force stays readable when the agents are not. */}
                {agentsFailed && agentFilter && !agents.some((agent) => agent.id === agentFilter) && (
                  <option value={agentFilter}>
                    {runs.find((run) => run.agentId === agentFilter)?.agentName ?? t('aiAgentsPage.runs.noAgent')}
                  </option>
                )}
              </select>
              {agentsFailed && (
                <ReadFailed
                  message={t('aiAgentsRuns.list.agentsFailed')}
                  onRetry={loadAgents}
                  testId="runs-list-agents-failed"
                  retryTestId="runs-list-agents-retry"
                />
              )}

              <select
                data-testid="runs-list-filter-status"
                aria-label={t('aiAgentsPage.runs.filters.status')}
                value={statusFilter}
                onChange={(event) => changeFilters(agentFilter, event.target.value as AiAgentRunStatus | '', askedOrg)}
                className="rounded-md border bg-background px-3 py-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-primary/20"
              >
                <option value="">{t('aiAgentsPage.runs.filters.allStatuses')}</option>
                {AI_AGENT_RUN_STATUSES.map((value) => (
                  <option key={value} value={value}>
                    {statusLabel(t, value)}
                  </option>
                ))}
              </select>

              <OrganizationFilter
                value={orgFilter}
                onChange={(orgId) => changeFilters(agentFilter, statusFilter, orgId)}
                className="max-w-full sm:max-w-56"
                testId="runs-list-filter-org"
              />

              {hasActiveFilter && (
                <button
                  type="button"
                  data-testid="runs-list-clear-filters"
                  onClick={clearFilters}
                  className="text-sm text-muted-foreground hover:text-foreground hover:underline"
                >
                  {t('aiAgentsRuns.list.clearFilters')}
                </button>
              )}

              {/* UI critique finding #5 — a pressed toggle must read as
                  clearly ON (not merely muted-foreground, which reads as
                  disabled in dark mode) in both themes. */}
              <button
                type="button"
                data-testid="runs-list-toggle-cost"
                aria-pressed={showCost}
                onClick={toggleShowCost}
                className={`rounded-md border px-3 py-2 text-sm font-medium transition-colors ${
                  showCost
                    ? 'border-primary/50 bg-primary/10 text-primary'
                    : 'text-muted-foreground hover:bg-muted hover:text-foreground'
                }`}
              >
                {showCost ? t('aiAgentsRuns.list.hideCost') : t('aiAgentsRuns.list.showCost')}
              </button>
            </>
              )}
            </>
          ) : undefined
        }
      />

      {loading && (
        <p className="text-sm text-muted-foreground" data-testid="runs-list-loading">
          {t('aiAgentsPage.runs.loading')}
        </p>
      )}

      <LinkOrganizationNotice
        orgId={askedOrg}
        onStay={() => changeFilters(agentFilter, statusFilter, '')}
        testId="runs-list-link-org"
      />

      {!loading && error && orgRefused && (
        <OrganizationRefused onClear={() => changeFilters(agentFilter, statusFilter, '')} testId="runs-list-org-refused" />
      )}

      {!loading && error && !orgRefused && (
        <div
          data-testid="runs-list-error"
          className="rounded-lg border border-destructive/40 bg-destructive/10 p-6 text-center"
        >
          <p className="text-sm text-destructive">{error}</p>
          <button
            type="button"
            onClick={() => void fetchPage(null, false)}
            className="mt-4 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90"
          >
            {t('aiAgentsPage.runs.retry')}
          </button>
        </div>
      )}

      {!loading && !error && refreshFailed && readAt && (
        <ReadFailed
          variant="warning"
          message={t('aiAgentsRuns.list.refreshFailed', { time: formatDateTime(readAt) })}
          onRetry={pollListSilently}
          testId="runs-list-refresh-failed"
          retryTestId="runs-list-refresh-retry"
        />
      )}

      {!loading && !error && runs.length === 0 && (
        <EmptyState
          size="sm"
          headingLevel={2}
          testId="runs-list-empty"
          icon={<History className="h-5 w-5" />}
          title={hasActiveFilter ? t('aiAgentsPage.runs.emptyFiltered') : t('aiAgentsPage.runs.empty')}
          description={
            hasActiveFilter
              ? t('aiAgentsRuns.list.emptyFilteredDescription')
              : t('aiAgentsRuns.list.emptyDescription')
          }
          action={
            hasActiveFilter ? (
              <button
                type="button"
                onClick={clearFilters}
                className="rounded-md border px-4 py-2 text-sm text-muted-foreground hover:bg-muted hover:text-foreground"
              >
                {t('aiAgentsRuns.list.clearFilters')}
              </button>
            ) : undefined
          }
          secondary={
            !hasActiveFilter ? (
              <a href="/settings/ai-agents" className="text-primary hover:underline">
                {t('aiAgentsRuns.list.emptyConfigureLink')}
              </a>
            ) : undefined
          }
        />
      )}

      {!loading && !error && runs.length > 0 && (
        <>
          {/* UI critique finding #3 — below `md` the table degrades into
              stacked cards (mirroring RunDetailPage's sweep-findings
              table→card pattern) instead of a horizontally-scrolling table.
              Exactly one of the two blocks is displayed — and therefore in
              the a11y tree — at a given viewport via `hidden`/`md:hidden`. */}
          <div
            data-testid="runs-list-table-wrapper"
            className="hidden overflow-hidden rounded-lg border md:block"
          >
            <div className="overflow-x-auto">
              <table className="min-w-full divide-y" data-testid="runs-list-table">
                <thead className="bg-muted/40">
                  <tr className="text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                    <th className="px-4 py-3">{t('aiAgentsPage.runs.columns.agent')}</th>
                    {/* Review finding #2: this column's cell renders `orgName`
                        — the list DTO has no device hostname to "target" — so
                        the header says Organization, reusing the shared
                        vocabulary key rather than a private "Target" label
                        that never matched what the column actually shows. */}
                    <th className="px-4 py-3">{t('common:labels.organization')}</th>
                    <th className="px-4 py-3">{t('aiAgentsPage.runs.columns.status')}</th>
                    <th className="px-4 py-3">{t('aiAgentsPage.runs.columns.trigger')}</th>
                    <th className="px-4 py-3">{t('aiAgentsPage.runs.columns.verdict')}</th>
                    <th className="px-4 py-3">{t('aiAgentsRuns.list.columns.started')}</th>
                    <th className="px-4 py-3">{t('aiAgentsRuns.list.columns.duration')}</th>
                    {showCost && <th className="px-4 py-3">{t('aiAgentsPage.runs.columns.cost')}</th>}
                  </tr>
                </thead>
                <tbody className="divide-y">
                  {runs.map((run) => {
                    const live = isLiveRunStatus(run.status);
                    const stop = stopFor(run);
                    return (
                      <tr
                        key={run.id}
                        data-testid={`runs-list-row-${run.id}`}
                        className="cursor-pointer text-sm hover:bg-muted/30"
                        onClick={() => handleRowNavigate(run.id)}
                      >
                        <td className="px-4 py-3 font-medium">
                          <a
                            href={`/ai-agents/runs/${run.id}`}
                            data-testid={`runs-list-row-link-${run.id}`}
                            className="text-primary hover:underline"
                            onClick={(event) => event.stopPropagation()}
                          >
                            {run.agentName ?? t('aiAgentsPage.runs.noAgent')}
                          </a>
                          {/* UI critique finding #2 — the agent's own
                              one-line excerpt, so triage can end at the list
                              without opening every run. */}
                          {run.summaryExcerpt && (
                            <p
                              data-testid={`runs-list-summary-${run.id}`}
                              className="line-clamp-1 max-w-xs font-normal text-xs text-muted-foreground"
                            >
                              {run.summaryExcerpt}
                            </p>
                          )}
                        </td>
                        <td className="min-w-32 max-w-48 px-4 py-3 text-muted-foreground" title={run.orgName ?? undefined}><RunOrg run={run} /></td>
                        <td className="px-4 py-3">
                          <span
                            className={badgeClass(runStatusTone(run.status), { size: 'sm' })}
                            aria-live={live ? 'polite' : undefined}
                          >
                            {statusLabel(t, run.status)}
                          </span>
                          {live && <LiveIndicator label={t('aiAgentsRuns.live.label')} />}
                          {stop && (
                            <StopButton
                              testId={`runs-list-row-stop-${run.id}`}
                              agent={run.agentName ?? t('aiAgentsPage.runs.noAgent')}
                              t={t}
                              onStop={stop.onStop}
                              disabled={stop.disabled}
                              className="ml-2"
                            />
                          )}
                        </td>
                        <td className="min-w-32 max-w-48 px-4 py-3 text-muted-foreground" title={run.triggerRecord?.title}>
                          <RunTrigger label={triggerLabel(t, run.triggerKind)} record={run.triggerRecord} />
                        </td>
                        <td className="px-4 py-3">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <VerdictBadge run={run} t={t} idPrefix="runs-list" />
                            {/* `ai-agent-run` prefix preserved — pre-existing
                                testids these profile chips have always used. */}
                            <ProfileBadges run={run} t={t} idPrefix="ai-agent-run" />
                          </div>
                          <VerdictSecondary run={run} t={t} idPrefix="runs-list" />
                        </td>
                        <td className="px-4 py-3 whitespace-nowrap text-muted-foreground">
                          <StartedCell startedAt={run.startedAt} />
                        </td>
                        <td className="px-4 py-3 whitespace-nowrap text-muted-foreground">
                          {formatRunDuration(run.startedAt, run.finishedAt)}
                        </td>
                        {showCost && (
                          <td className="px-4 py-3 whitespace-nowrap text-muted-foreground">
                            {formatCurrency(run.costCents / 100)}
                          </td>
                        )}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>

          <ul className="space-y-3 md:hidden" data-testid="runs-list-cards">
            {runs.map((run) => (
              <RunCard
                key={run.id}
                run={run}
                t={t}
                showCost={showCost}
                onNavigate={handleRowNavigate}
                stop={stopFor(run)}
              />
            ))}
          </ul>
        </>
      )}

      {!loading && !error && nextCursor && (
        <div className="flex flex-col items-center gap-2">
          {loadMoreError && (
            <p data-testid="runs-list-load-more-error" className="text-sm text-destructive">
              {loadMoreError}
            </p>
          )}
          <button
            type="button"
            data-testid="runs-list-load-more"
            onClick={() => void fetchPage(nextCursor, true)}
            disabled={loadingMore}
            className="rounded-md border px-4 py-2 text-sm text-muted-foreground hover:bg-muted hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
          >
            {t('aiAgentsPage.runs.loadMore')}
          </button>
        </div>
      )}
    </div>
  );
}
