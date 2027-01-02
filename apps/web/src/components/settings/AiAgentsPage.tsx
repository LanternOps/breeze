import { Fragment, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { Bot, PauseCircle, Plus } from 'lucide-react';
import { AI_AGENT_KINDS, type AiAgentsSystemStatusDto } from '@breeze/shared';
import { fetchWithAuth } from '../../stores/auth';
import { useDefaultOwnerScope } from '@/hooks/useDefaultOwnerScope';
import { useOrgScope } from '@/hooks/useOrgScope';
import { useHashState } from '@/lib/useHashState';
import MaturityBadge from '@/components/shared/MaturityBadge';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { ActionError, handleActionError, runAction } from '@/lib/runAction';
import { loginPathWithNext } from '@/lib/authScope';
import { navigateTo } from '@/lib/navigation';
import { statusLabel } from '../aiAgents/runLabels';
import { badgeClass, modeTone, runStatusTone } from '../aiAgents/statusBadge';
import { Drawer } from '../shared/Drawer';
import { showToast } from '../shared/Toast';
import { EmptyState } from '../shared/EmptyState';
import { PageHeader } from '../shared/PageHeader';
import { useFocusAfterAction } from '../shared/record/useFocusAfterAction';
import { LoadErrorState } from '../shared/states/LoadErrorState';
import { StateRegion } from '../shared/states/StateRegion';
import { loadErrorFromStatus, loadErrorFromThrown, type LoadError } from '../shared/states/loadError';
import AiAgentForm, { type AiAgentDto, type UnsavedWork } from './AiAgentForm';
import AgentCreateFlow from './aiAgents/AgentCreateFlow';
import AgentCircuitNotice from './aiAgents/AgentCircuitNotice';
import AgentSpendToday from './aiAgents/AgentSpendToday';
import { skipReasonLabel } from './aiAgents/skipReasonLabels';
import WispPartnerSettingsCard from './WispPartnerSettingsCard';
import { replaceUrl } from '../../lib/replaceUrl';
import { useCloseWhenSiteLimited, useSiteLimit } from '@/lib/siteLimit';
import SiteLimitNotice from '../shared/SiteLimitNotice';
import { ReadOnlyNote, useMayChange } from './PermissionFieldset';
import { OwnerOrgName } from './OrgName';
import { useSortedPages } from './useSortedPages';
import { ListPager } from '../shared/list/ListPager';
import { ListSortSelect } from '../shared/list/ListSortSelect';

// Task 13 (#5051): create no longer opens this drawer at all — it opens the
// full-width `AgentCreateFlow` in place of the list instead (see `creating`
// below) — so an open editor always names a real, persisted agent.
type Editing = { agent: AiAgentDto } | null;

const UNAUTHORIZED = () => void navigateTo(loginPathWithNext(), { replace: true });

/**
 * Settings → AI Agents (wave 1). An agent is a named policy row, not a running
 * process: nothing executes until a later wave, and `BREEZE_AI_AGENTS_ENABLED`
 * keeps the resolved policy disabled on deployments that have not opted in.
 *
 * Partner-wide rows are invisible to an org session by design — RLS hides them
 * from org tokens — so an org admin manages only their own overrides here and
 * sees the inherited baseline through the effective-policy endpoint.
 *
 * Disabled agents are soft-deleted, never removed, so this page asks for them
 * too (`includeDisabled=1`) and keeps them in their own collapsed section with
 * a way back. Without that, disabling the only agent left an operator looking
 * at "No agents yet" while its run history and its partner-wide schedule were
 * both still there.
 */
export default function AiAgentsPage() {
  const { t } = useTranslation('settings');
  const { isPartnerScope, defaultOwnerScope } = useDefaultOwnerScope();
  // AI patch agent W01 (#5747): which org a "Run now" would belong to.
  const orgScope = useOrgScope();
  const mayWrite = useMayChange('ai_agents', 'write');
  const mayChangeForAll = useMayChange('ai_agents', 'write', { partnerWide: true });
  // An agent works in the whole organization, so a limit to some sites refuses every change of one.
  const siteLimited = useSiteLimit() === 'limited';
  const mayChange = mayWrite && !siteLimited;
  const mayChangeAgent = (agent: AiAgentDto) => !siteLimited && (agent.allOrgs ? mayChangeForAll : mayWrite);

  const [agents, setAgents] = useState<AiAgentDto[]>([]);
  // #4170: which kinds already have an active partner-wide baseline for this
  // org's partner — reported alongside `data` because a not-yet-created org
  // row has no `hasPartnerBaseline` of its own for the create form to read.
  const [partnerBaselineKinds, setPartnerBaselineKinds] = useState<Set<string>>(new Set());
  /**
   * #5380 — the SUBSYSTEM's state, as opposed to any one row's `enabled`
   * flag. `null` means the API did not report it (an older server), which is
   * deliberately NOT treated as "disabled": inventing an outage banner from a
   * missing field would be its own false alarm.
   */
  const [system, setSystem] = useState<AiAgentsSystemStatusDto | null>(null);
  const [loading, setLoading] = useState(true);
  // True once a load has completed at least once. `loading` alone would make
  // every refresh (a save, a re-enable) tear the empty state down and put the
  // header's create button back for one frame — a visible flicker on the
  // quietest screen in the product.
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<LoadError | null>(null);
  const [editing, setEditing] = useState<Editing>(null);
  /** The open editor holds unsaved work of its own (AiAgentForm reports it).
   *  Held here because the Drawer — which owns Escape, the X and the backdrop —
   *  is rendered here, not in the form. */
  const [editorDirty, setEditorDirty] = useState<UnsavedWork>(false);
  const [enablingId, setEnablingId] = useState<string | null>(null);
  /** AI patch agent W01 (#5747) — the patch agent whose "Run now" is in
   *  flight; every Run now is disabled while one is, the same single-fire
   *  posture `reenable` takes. */
  const [runningNowId, setRunningNowId] = useState<string | null>(null);
  const allOrgsHintId = useId();
  const inertHintId = useId();
  /** The agent a Re-enable just restored, so its live row can show a one-time
   *  "switched off, review its policy" note (Finding 1). Cleared by any
   *  further state change — opening or closing the editor — rather than a
   *  timer, so it never lingers past the moment it stops being news. */
  const [justReenabledId, setJustReenabledId] = useState<string | null>(null);
  /** Task 13 (#5051): "New agent" opens the four-step guided flow FULL WIDTH
   *  in place of the list, rather than the drawer. Mutually exclusive with
   *  `editing` (Edit still opens the drawer) — nothing opens both. */
  const [creating, setCreating] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const focusAfterAction = useFocusAfterAction(rootRef);
  const closeCreate = () => {
    // The flow goes, and the button in it that has the focus.
    focusAfterAction();
    setCreating(false);
  };
  useCloseWhenSiteLimited(siteLimited, creating, () => setCreating(false));
  /** The agent `AgentCreateFlow` just created, so its row can be called out
   *  once the list reloads and the flow closes — same "cleared by any
   *  further state change" rule as `justReenabledId` above. */
  const [highlightedAgentId, setHighlightedAgentId] = useState<string | null>(null);
  /** First row's Re-enable button in the Disabled section — the target the
   *  all-disabled empty state's primary CTA focuses (Finding 4). */
  const firstDisabledReenableRef = useRef<HTMLButtonElement | null>(null);

  // Literal keys, not a dynamic `t()` on the token: the closed three-member
  // union is spelled out so the keyUsage guard verifies every label and hint
  // statically (same reason as AiAgentSchedulesSection's `scheduleKindLabel`).
  const KIND_LABEL: Record<(typeof AI_AGENT_KINDS)[number], string> = {
    triage: t('aiAgentsPage.kinds.triage'),
    patch: t('aiAgentsPage.kinds.patch'),
    helpdesk: t('aiAgentsPage.kinds.helpdesk'),
    designer: t('aiAgentsPage.kinds.designer'),
    research: t('aiAgentsPage.kinds.research'),
    troubleshoot: t('aiAgentsPage.kinds.troubleshoot'),
  };
  const KIND_HINT: Record<(typeof AI_AGENT_KINDS)[number], string> = {
    triage: t('aiAgentsPage.kindHints.triage'),
    patch: t('aiAgentsPage.kindHints.patch'),
    helpdesk: t('aiAgentsPage.kindHints.helpdesk'),
    designer: t('aiAgentsPage.kindHints.designer'),
    research: t('aiAgentsPage.kindHints.research'),
    troubleshoot: t('aiAgentsPage.kindHints.troubleshoot'),
  };
  // #10135: fix memory / fleet design are reports written by these agent
  // kinds; they are no longer in the sidebar, so the roster links to them.
  const kindReportLink = (kind: string) => {
    const target =
      kind === 'research'
        ? { href: '/ai-agents/fix-memory', label: t('aiAgentsPage.kindHints.researchLink') }
        : kind === 'designer'
          ? { href: '/ai-agents/fleet-design', label: t('aiAgentsPage.kindHints.designerLink') }
          : null;
    if (!target) return null;
    return (
      <a
        href={target.href}
        className="text-primary hover:underline"
        data-testid={`ai-agents-kind-link-${kind}`}
      >
        {target.label}
      </a>
    );
  };
  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      // fetchWithAuth appends the selected orgId; the route ignores it and
      // scopes the read through RLS plus the caller's accessible orgs.
      // `includeDisabled=1`: a soft-deleted agent still owns its runs and its
      // schedules, so the page must be able to say it exists.
      const response = await fetchWithAuth('/ai/agents?includeDisabled=1');
      if (!response.ok) throw loadErrorFromStatus(response.status, await response.json().catch(() => null));
      // response.json() throws on a non-JSON 200 — a gateway error page, a
      // truncated body. Unguarded, that rejection escaped `void load()` with
      // no unhandledrejection handler anywhere, leaving the page in a
      // permanent loading state that renders as an ordinary empty screen.
      const body = (await response.json()) as {
        data?: unknown; partnerBaselineKinds?: unknown; system?: unknown;
      };
      // A body we cannot read is an ERROR, not zero agents. `?? []` reported
      // "no agents yet" for a shape change and, worse, told the create form
      // every kind was free — so the next save 409'd on an agent the page had
      // just said did not exist.
      if (!Array.isArray(body.data)) throw new Error('GET /ai/agents: malformed body');
      setAgents(body.data as AiAgentDto[]);
      setPartnerBaselineKinds(new Set(Array.isArray(body.partnerBaselineKinds) ? body.partnerBaselineKinds : []));
      // Shape-checked on the one field every branch below reads. Anything
      // else (a partial block, an older server) stays `null` = "not reported".
      const reported = body.system as AiAgentsSystemStatusDto | undefined;
      setSystem(reported && typeof reported.enabled === 'boolean' ? reported : null);
    } catch (err) {
      console.error('[AiAgentsPage] could not load agents', err);
      const failure = loadErrorFromThrown(err);
      // An ended session: the auth redirect takes over, and "no agents" would be untrue.
      if (failure === null) return;
      setError(failure);
    }
    setLoading(false);
    setLoaded(true);
  }, []);

  const retryLoad = () => {
    // Not loaded again until the answer: the first-run panel must not show in between.
    setLoaded(false);
    void load();
  };

  useEffect(() => {
    void load();
  }, [load]);

  // `#agent=<id>` opens that agent's editor — the run-detail page links here,
  // and a shared link has to land on the row it names rather than on the list.
  const [hashAgentId, setHashAgentId] = useHashState<string | null>(null, (hash) =>
    hash.startsWith('agent=') ? hash.slice('agent='.length) : undefined,
  );
  // Applied once per hash VALUE. Without the latch, every list reload (a save,
  // a re-enable) re-opened the drawer the operator had just closed.
  const appliedHashRef = useRef<string | null>(null);
  useEffect(() => {
    // The guided create flow (Task 13, #5051) is mutually exclusive with the
    // edit drawer — nothing opens both. Bail rather than force-close it: a
    // stray hash must not silently discard a draft the operator never asked
    // to abandon. The same goes for an edited agent in the drawer.
    // `creating` is a dependency so the link is honoured once the flow
    // closes (Cancel or Create) and the hash is still unlatched.
    if (creating || !hashAgentId || appliedHashRef.current === hashAgentId) return;
    if (editorDirty) {
      // Spent, not postponed: it must not jump in once the edits are taken back.
      appliedHashRef.current = hashAgentId;
      return;
    }
    // Live rows only. The list deliberately carries soft-deleted agents
    // (`includeDisabled=1`), so a stale link would otherwise open the full
    // editor on one — every field live, and a Save aimed at a PATCH the server
    // refuses outright because `updateAgent` rejects a disabled row. Such an
    // agent is reachable through the Disabled section, which offers the one
    // action that actually applies to it.
    const target = agents.find((row) => row.id === hashAgentId && !row.disabledAt);
    // A hash naming an agent this session cannot see is not an error to
    // report — it is simply not actionable, so the list renders as usual.
    if (!target) return;
    appliedHashRef.current = hashAgentId;
    setEditing({ agent: target });
  }, [agents, creating, editorDirty, hashAgentId]);

  /**
   * Closing the editor, from any affordance.
   *
   * The deep link is ONE-SHOT: the applied-hash latch (above) exists so a list
   * reload cannot re-open a drawer the operator dismissed, but it also meant
   * `#agent=<id>` outlived the drawer it opened — so the same link could never
   * open that agent a second time, and a reload landed straight back on the
   * editor. Both the latch and the fragment are cleared here, together: the
   * latch alone would let the effect re-fire on the hash still in the URL.
   */
  /** Opens the editor for an existing agent. The one place that starts an
   *  edit, so it is also the one place that dismisses a still-open re-enable
   *  note and any create-flow highlight — opening the editor is unambiguously
   *  a "state change". */
  const openEditor = useCallback((next: Editing) => {
    setJustReenabledId(null);
    setHighlightedAgentId(null);
    setEditing(next);
  }, []);

  /** "New agent" — opens `AgentCreateFlow` full-width in place of the list
   *  (Task 13, #5051), replacing what used to be `openEditor({ agent: null })`. */
  const startCreate = useCallback(() => {
    setJustReenabledId(null);
    setHighlightedAgentId(null);
    setCreating(true);
  }, []);

  const closeEditor = useCallback(() => {
    setEditing(null);
    setJustReenabledId(null);
    appliedHashRef.current = null;
    setHashAgentId(null);
    // replaceState, not `location.hash = ''`: assigning leaves a bare '#' in
    // the URL and pushes a history entry, so Back would step through empty
    // fragments instead of leaving the page.
    if (typeof window !== 'undefined' && window.location.hash.startsWith('#agent=')) {
      replaceUrl(`${window.location.pathname}${window.location.search}`);
    }
  }, [setHashAgentId]);

  const { live, disabled } = useMemo(() => ({
    live: agents.filter((row) => !row.disabledAt),
    disabled: agents.filter((row) => row.disabledAt),
  }), [agents]);

  // Seeded open when the disabled list is the only thing on the page, then
  // owned by the operator. An uncontrolled `open={live.length === 0}` would let
  // a later re-render slam a section they had just expanded.
  const [disabledOpen, setDisabledOpen] = useState(false);
  useEffect(() => {
    if (live.length === 0 && disabled.length > 0) setDisabledOpen(true);
  }, [live.length, disabled.length]);

  // A link to an agent that cannot be opened says why, instead of just
  // showing the list. A disabled one is in the section below, so open it.
  const linkedDisabled = disabled.find((row) => row.id === hashAgentId) ?? null;
  const linkedGone = loaded && !error && !!hashAgentId && !agents.some((row) => row.id === hashAgentId);
  const linkedDisabledId = linkedDisabled?.id ?? null;
  // The address of this page names the agent that is open, and nothing beside it.
  const liveList = useSortedPages({
    rows: live, testId: 'ai-agents', inAddress: false,
    valueOf: { name: (row) => row.name, lastRun: (row) => row.lastRunAt, nextRun: (row) => row.nextOccurrenceAt },
  });
  const disabledList = useSortedPages({
    rows: disabled, testId: 'ai-agents-disabled', inAddress: false,
    valueOf: { name: (row) => row.name, disabled: (row) => row.disabledAt },
  });
  const { showRow: showDisabledRow } = disabledList;
  useEffect(() => {
    if (!linkedDisabledId) return;
    setDisabledOpen(true);
    showDisabledRow((row) => row.id === linkedDisabledId);
  }, [linkedDisabledId]);
  // A new agent is marked in the list, on whichever page it stands.
  const { showRow: showLiveRow } = liveList;
  const highlightedIsLive = live.some((row) => row.id === highlightedAgentId);
  useEffect(() => {
    if (highlightedIsLive) showLiveRow((row) => row.id === highlightedAgentId);
  }, [highlightedAgentId, highlightedIsLive]);

  // Single-fire latch, the same one ConfirmDialog carries (#3705). `enablingId`
  // and `disabled={enablingId !== null}` are both read from the render that
  // produced the handler, so neither holds on the second half of a real
  // double-click — two POSTs went out, and the second answered 409
  // `agent_not_disabled` on the row the first had just restored, so the
  // operator got a success toast AND an error toast for one action. A ref reads
  // CURRENT, so it holds synchronously inside the one handler invocation.
  const enablingRef = useRef(false);
  const reenable = useCallback(async (agent: AiAgentDto) => {
    if (enablingRef.current) return;
    enablingRef.current = true;
    setEnablingId(agent.id);
    let enabled = false;
    try {
      await runAction({
        // Inline thunk: the no-silent-mutations guard is a lexical AST check,
        // so a hoisted request function reads as an unwrapped mutation (#2429).
        request: () => fetchWithAuth(`/ai/agents/${agent.id}/enable`, { method: 'POST' }),
        successMessage: t('aiAgentsPage.toasts.reenabled'),
        errorFallback: t('aiAgentsPage.toasts.reenableFailed'),
        friendly: (code) => (code === 'agent_not_disabled'
          ? t('aiAgentsPage.errors.notDisabled')
          : code === 'agent_kind_exists'
            ? t('aiAgentsPage.errors.kindExists')
            : undefined),
        onUnauthorized: UNAUTHORIZED,
      });
      enabled = true;
      // Set on SUCCESS, before the reload below: the row this note belongs to
      // is about to move from the Disabled section back into the live list,
      // and the note has to survive that re-render to land on it there.
      setJustReenabledId(agent.id);
    } catch (err) {
      handleActionError(err, t('aiAgentsPage.toasts.reenableFailed'));
    } finally {
      setEnablingId(null);
      enablingRef.current = false;
    }
    if (enabled) await load();
  }, [load, t]);

  /**
   * #5380 — the row-level badge, now aware of the SUBSYSTEM.
   *
   * Three states, not two. "Running" is a claim about liveness, so it may
   * only be made when both the row and the subsystem are on; an enabled row
   * on a kill-switched server gets a third word that says the row is on AND
   * that nothing will fire. A server that did not report its subsystem state
   * (`system === null`) keeps the original two-state behaviour rather than
   * accusing a healthy deployment of being off.
   */
  const subsystemOff = system !== null && !system.enabled;
  const runningLabel = (enabled: boolean): string => {
    if (!enabled) return t('aiAgentsPage.runningBadge.notRunning');
    return subsystemOff
      ? t('aiAgentsPage.runningBadge.inactive')
      : t('aiAgentsPage.runningBadge.running');
  };
  const runningTone = (enabled: boolean): 'success' | 'warning' | 'muted' => {
    if (!enabled) return 'muted';
    return subsystemOff ? 'warning' : 'success';
  };

  /**
   * The disabled-subsystem banner (#5380) plus its skip trace (#5381).
   *
   * The two switches get DIFFERENT sentences because they have different
   * remedies: the env flag is an operator's `.env` (named outright, since a
   * self-hoster has no other way to learn it), the kill switch is an admin
   * flip. Telling someone to set an env var that is already set is how a
   * banner wastes an outage.
   */
  const subsystemBanner = () => {
    if (!subsystemOff || system === null) return null;
    const skips = system.skips;
    return (
      <div
        className="rounded-md border border-warning/40 bg-warning/10 px-4 py-3 text-sm"
        role="status"
        data-testid="ai-agents-subsystem-disabled"
      >
        <p className="font-medium">{t('aiAgentsPage.subsystemDisabled.title')}</p>
        {system.envFlagEnabled ? (
          <p className="mt-1 text-muted-foreground" data-testid="ai-agents-subsystem-killswitch">
            {t('aiAgentsPage.subsystemDisabled.killSwitch')}
          </p>
        ) : (
          <p className="mt-1 text-muted-foreground" data-testid="ai-agents-subsystem-envflag">
            {t('aiAgentsPage.subsystemDisabled.envFlag', { flag: system.envFlagName })}
          </p>
        )}
        {/* `skips === null` is UNKNOWN, not zero — rendering "0 skipped"
            would be the same false reassurance #5381 is about. */}
        {skips && skips.total > 0 && (
          <p className="mt-1 text-muted-foreground" data-testid="ai-agents-skip-trace">
            {t('aiAgentsPage.subsystemDisabled.skips', {
              total: skips.total,
              reasons: skips.reasons.map((r) => `${skipReasonLabel(t, r.reason)} (${r.count})`).join(', '),
            })}
          </p>
        )}
      </div>
    );
  };

  /** The last-run cell: an absolute timestamp plus the run's own outcome
   *  badge, or a plain sentence when the agent has never run. Both matter —
   *  "enabled, shadow" says nothing about whether the agent is actually
   *  doing anything. */
  const lastRunCell = (agent: AiAgentDto) => {
    // P0: a run can complete "successfully" and still leave findings an
    // operator has not looked at yet — the status badge alone says nothing
    // about that. The badge opens the run with those findings; an older server
    // names no run, and then it opens the runs of this agent.
    const findings = agent.lastRunFindingsToReview;
    const runHref = agent.lastRunId ? `/ai-agents/runs/${agent.lastRunId}` : null;
    // The run opens whatever organization the header names, so a run of another one says whose it is.
    const headerOrgId = orgScope.scope === 'org' ? orgScope.orgId : null;
    const runOrgId = agent.lastRunOrgId !== agent.orgId && agent.lastRunOrgId !== headerOrgId ? agent.lastRunOrgId : null;
    const lastRunText = agent.lastRunAt ? t('aiAgentsPage.lastRun.at', { at: formatDateTime(agent.lastRunAt) }) : '';
    return (
      <span className="inline-flex flex-wrap items-center gap-1.5" data-testid={`ai-agent-lastrun-${agent.id}`}>
        {agent.lastRunAt && agent.lastRunStatus ? (
          <>
            {/* Paper cut 22: this badge's word can coincide with the row's own
                on/off badge (both read "Running" for a live agent mid-run).
                A visible caption — not just the aria-label — is what tells a
                sighted user which "Running" is which. */}
            <span className="inline-flex items-center gap-1">
              <span
                className="text-[10px] font-medium uppercase tracking-wide text-muted-foreground"
                aria-hidden="true"
                data-testid={`ai-agent-lastrun-badge-label-${agent.id}`}
              >
                {t('aiAgentsPage.chipLabels.lastRunStatus')}
              </span>
              <span
                className={badgeClass(runStatusTone(agent.lastRunStatus), { size: 'sm' })}
                aria-label={`${t('aiAgentsPage.chipLabels.lastRunStatus')}: ${statusLabel(t, agent.lastRunStatus)}`}
              >
                {statusLabel(t, agent.lastRunStatus)}
              </span>
            </span>
            {runHref ? (
              <a href={runHref} className="text-primary hover:underline" data-testid={`ai-agent-lastrun-link-${agent.id}`}>
                {lastRunText}
              </a>
            ) : (
              <span>{lastRunText}</span>
            )}
            <OwnerOrgName orgId={runOrgId} testId={`ai-agent-lastrun-org-${agent.id}`} />
          </>
        ) : (
          t('aiAgentsPage.lastRun.never')
        )}
        {typeof findings === 'number' && findings > 0 && (
          <a
            href={runHref ?? `/ai-agents/runs#agent=${agent.id}`}
            className={`${badgeClass('warning', { size: 'sm' })} hover:opacity-90`}
            data-testid={`ai-agent-findings-badge-${agent.id}`}
          >
            {t('aiAgentsRuns.detail.findings.badge', { count: findings })}
          </a>
        )}
      </span>
    );
  };

  /**
   * AI patch agent W01 (#5747) — when this agent next fires, computed by the
   * list route with the same cron evaluator the schedules drawer uses. An
   * agent with no enabled baseline, or one whose stored cron cannot be
   * evaluated, reports null and renders an em dash: "no next run" is a fact
   * worth showing, not a cell to omit.
   */
  const nextOccurrenceCell = (agent: AiAgentDto) => (
    <span data-testid={`ai-agent-next-occurrence-${agent.id}`}>
      {agent.nextOccurrenceAt
        ? t('aiAgentsPage.nextOccurrence', { at: formatDateTime(agent.nextOccurrenceAt) })
        // A bare em dash, not a translated key: it is punctuation in every
        // locale, and an eight-way "translation" of it is what pushes the
        // exact-English duplicate baselines up. Same precedent as
        // `sweepReasonLabel`'s own `'—'` on RunDetailPage.
        : '—'}
    </span>
  );

  /**
   * "Run now" for a patch agent: queues one device-less patch run for the
   * SELECTED org. Wrapped in `runAction` with an inline thunk (the
   * no-silent-mutations guard is a lexical check), so the route's HTTP-200
   * `{ success: false, skipped }` decline surfaces as a failure toast rather
   * than as a button that appears to do nothing.
   *
   * There is no shared API client for AI agents — this file calls
   * `fetchWithAuth` inline everywhere else, and one call does not justify
   * introducing one.
   */
  const runningRef = useRef(false);
  const runPatchNow = useCallback(async (agent: AiAgentDto, orgId: string) => {
    if (runningRef.current) return;
    runningRef.current = true;
    setRunningNowId(agent.id);
    try {
      const queued = await runAction<{ runId?: string }>({
        request: () => fetchWithAuth('/ai/patch-plan/runs', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ orgId }),
        }),
        errorFallback: t('aiAgentsPage.toasts.runNowFailed'),
        friendly: (code) => {
          if (code === 'no_patch_agent') return t('aiAgentsPage.errors.noPatchAgent');
          // #12347: the route's HTTP-200 decline now carries the skip reason
          // as `code`, so an open circuit is named instead of the generic line.
          if (code === 'circuit_open') return t('aiAgentsPage.errors.circuitOpen');
          return undefined;
        },
        onUnauthorized: UNAUTHORIZED,
      });
      // Not runAction's own success toast: that one cannot carry the way to the run.
      const runId = queued?.runId;
      showToast({
        type: 'success',
        message: t('aiAgentsPage.toasts.runNowQueued'),
        ...(runId ? {
          duration: 10_000,
          action: { label: t('aiAgentsPage.actions.openRun'), onClick: () => void navigateTo(`/ai-agents/runs/${runId}`) },
        } : {}),
      });
    } catch (err) {
      handleActionError(err, t('aiAgentsPage.toasts.runNowFailed'));
      // The circuit may have opened since the list loaded: reload so the card
      // shows it, with its Reset, right where the toast pointed.
      if (err instanceof ActionError && err.code === 'circuit_open') void load();
    } finally {
      setRunningNowId(null);
      runningRef.current = false;
    }
  }, [load, t]);

  /** The Run now control, for an enabled patch agent only. A patch run belongs
   *  to exactly one org: the one that owns the agent, or for a partner-wide
   *  agent the selected one. With none selected that button is disabled, with
   *  the reason in its tooltip: guessing an org is worse than asking.
   *  A limit to some sites changes no agent, but it may start a run. */
  const runNowButton = (agent: AiAgentDto) => {
    if (agent.kind !== 'patch' || !agent.enabled || !mayWrite) return null;
    const orgId = agent.orgId ?? (orgScope.scope === 'org' ? orgScope.orgId : null);
    return (
      <button
        type="button"
        onClick={() => { if (orgId) void runPatchNow(agent, orgId); }}
        disabled={orgId === null || runningNowId !== null}
        title={orgId === null ? t('aiAgentsPage.runNowNoOrg') : undefined}
        className="rounded-md border px-3 py-1.5 text-sm font-medium disabled:opacity-50"
        data-testid={`ai-agent-run-now-${agent.id}`}
      >
        {t('aiAgentsPage.actions.runNow')}
      </button>
    );
  };

  const showFirstRun = loaded && !error && agents.length === 0;
  const showAllDisabled = loaded && !error && live.length === 0 && disabled.length > 0;

  // Disabled until the list has loaded: the create flow's first-render
  // defaults (free kind, partner-wide vs org-only) read `agents` and
  // `partnerBaselineKinds`, which are empty until then (#5064 review).
  const createButton = (testId: string) => mayChange && (
    <button
      type="button"
      onClick={startCreate}
      disabled={!loaded}
      className="inline-flex h-10 items-center gap-2 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-60"
      data-testid={testId}
    >
      <Plus className="h-4 w-4" />
      {t('aiAgentsPage.actions.add')}
    </button>
  );

  return (
    <div ref={rootRef} className="space-y-6" data-testid="ai-agents-page">
      <PageHeader
        testId="ai-agents-page-header"
        icon={<Bot className="h-5 w-5" />}
        title={t('aiAgentsPage.title')}
        description={t('aiAgentsPage.description')}
        // One create affordance at a time: while the first-run panel is on
        // screen it owns the call to action, and a second identical button in
        // the header just competes with it. Hidden entirely while the guided
        // create flow is open (Task 13, #5051) — it has its own Cancel.
        actions={!showFirstRun && !showAllDisabled && !creating ? createButton('ai-agent-create-button') : undefined}
      />

      <StateRegion label={t('aiAgentsPage.title')} className="empty:hidden">
        {error ? (
          <LoadErrorState error={error} onRetry={retryLoad} title={t('aiAgentsPage.errors.load')} testId="ai-agents-error" />
        ) : loading && !loaded ? (
          <p role="status" className="text-sm text-muted-foreground" data-state-loading="" data-testid="ai-agents-loading">
            {t('aiAgentsPage.loading')}
          </p>
        ) : null}
      </StateRegion>

      <ReadOnlyNote allowed={mayWrite} className="" />
      {siteLimited && mayWrite && !editing && <SiteLimitNotice about="aiAgents" />}

      {(linkedDisabled || linkedGone) && (
        <p role="status" className="rounded-md border border-warning/40 bg-warning/10 px-4 py-3 text-sm" data-testid="ai-agents-linked-agent">
          {linkedDisabled
            ? t('aiAgentsPage.linkedAgent.disabled', { name: linkedDisabled.name })
            : t('aiAgentsPage.linkedAgent.gone')}
        </p>
      )}

      {/* Above everything the page says about individual agents: no per-row
          detail matters while nothing can run at all. */}
      {subsystemBanner()}

      {/* W08 (#9921): the partner "Wisp enabled" switch. Settings rule 9 home;
          renders nothing unless Wisp exists for this viewer. */}
      <WispPartnerSettingsCard />

      {/* Task 13 (#5051): the guided create flow replaces the list ENTIRELY
          while open — full width, its own header/footer — rather than
          opening in the drawer. Edit is unaffected: it still opens
          AiAgentForm in the Drawer below. */}
      {creating && (
        <AgentCreateFlow
          agents={agents}
          partnerBaselineKinds={partnerBaselineKinds}
          showOwnerScope={isPartnerScope}
          defaultOwnerScope={defaultOwnerScope}
          onCancel={closeCreate}
          onCreated={(agent) => {
            closeCreate();
            setHighlightedAgentId(agent.id);
            void load();
          }}
        />
      )}

      {/* The editor used to render INLINE, above the list, which pushed every
          existing agent below the fold the moment you clicked Edit. It opens
          in the app's Drawer instead — the same idiom as the impact-weights
          editor — so the list you are editing against stays on screen. */}
      <Drawer
        open={editing !== null}
        onClose={closeEditor}
        title={editing && !mayChangeAgent(editing.agent) ? t('aiAgentsPage.editor.viewTitle') : t('aiAgentsPage.editor.editTitle')}
        width="max-w-3xl"
        dataTestId="ai-agent-editor-drawer"
        // The unsaved-work guard belongs HERE, not inside the form: the drawer
        // owns Escape, the header X and the backdrop, and the form could only
        // ever defend its own Cancel button. Cancel itself stays live and
        // prompts (see AiAgentForm's discard dialog) — it is the deliberate
        // exit, and disabling it is what taught operators to reach for the X.
        closeDisabled={editorDirty !== false}
        closeDisabledReason={
          editorDirty === 'agent'
            ? t('aiAgentsPage.unsavedAgent.closeBlocked')
            : t('aiAgentsPage.unsavedSchedule.closeBlocked')
        }
      >
        {editing && (
          <>
          {siteLimited && mayWrite && <div className="px-5 pt-4"><SiteLimitNotice about="aiAgents" /></div>}
          <AiAgentForm
            // The draft lives in the form's own state, seeded once at mount. With
            // the list still on screen, switching edit targets kept the previous
            // draft and PATCHed the newly-selected agent with the old agent's
            // policy. Keying on the target remounts it instead.
            // So does a limit that becomes known late: what was typed can no longer be saved.
            key={`${editing.agent.id}-${siteLimited}`}
            agent={editing.agent}
            readOnly={siteLimited}
            onClose={closeEditor}
            onDirtyChange={setEditorDirty}
            onSaved={() => {
              closeEditor();
              void load();
            }}
          />
          </>
        )}
      </Drawer>

      {/* The list, first-run panel and disabled section all yield to the
          create flow above while it is open (Task 13, #5051) — this is not
          "hidden AND rendered underneath", it never mounts while creating. */}
      {!creating && (
      <>
      {/* First run, not a blank line of muted text: this is the only place the
          product explains what an agent IS before you are asked to configure
          one, and the safe starting mode is named here rather than discovered
          from the mode cards. Gated on the FULL list, disabled rows included —
          a tenant that has disabled its only agent has not "no agents yet". */}
      {showFirstRun && (
        <EmptyState
          testId="ai-agents-empty"
          headingLevel={2}
          icon={<Bot className="h-7 w-7" />}
          title={t('aiAgentsPage.emptyState.title')}
          description={t('aiAgentsPage.emptyState.description')}
          intro={
            // Above the CTA, not trailing after it: the glossary is what tells
            // an operator which kind to pick, so it has to be read first. Two
            // real columns, so the terms line up instead of each definition
            // starting wherever its term happened to end.
            <dl
              className="mx-auto grid max-w-md grid-cols-[auto_1fr] gap-x-3 gap-y-1.5 text-left text-xs"
              data-testid="ai-agents-kind-glossary"
            >
              {/* dt/dd are direct grid children — no wrapper, no subgrid — so
                  the three definitions share one measured term column and
                  actually line up. Wrapped in flex rows they each started
                  wherever their own term happened to end. */}
              {AI_AGENT_KINDS.map((kind) => (
                <Fragment key={kind}>
                  <dt className="font-medium text-foreground">
                    {KIND_LABEL[kind]}{' '}
                    {kind === 'helpdesk' && (
                      <span className="ml-2 align-middle">
                        <MaturityBadge feature="ai_helpdesk" />
                      </span>
                    )}
                  </dt>
                  <dd className="text-muted-foreground">
                    {KIND_HINT[kind]}
                    {kindReportLink(kind) && <> {kindReportLink(kind)}</>}
                  </dd>
                </Fragment>
              ))}
            </dl>
          }
          action={
            mayChange ? <button
              type="button"
              onClick={startCreate}
              className="inline-flex h-10 items-center gap-2 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:opacity-90"
              data-testid="ai-agents-empty-create"
            >
              <Plus className="h-4 w-4" />
              {t('aiAgentsPage.emptyState.action')}
            </button> : undefined
          }
        />
      )}

      {/* Every agent disabled is a real state with a real recovery, and it is
          NOT the first-run state — saying "No agents yet" here hid both the
          run history and the way back. The primary CTA is Re-enable-oriented
          (the Disabled section is already expanded by the effect above; this
          just moves focus down to it) rather than pointing straight back at
          "New agent" — creating a duplicate of the very kind that already has
          one, disabled. */}
      {showAllDisabled && (
        <EmptyState
          testId="ai-agents-all-disabled"
          headingLevel={2}
          icon={<PauseCircle className="h-7 w-7" />}
          title={t('aiAgentsPage.allDisabled.title')}
          description={t('aiAgentsPage.allDisabled.description')}
          action={
            disabled.some(mayChangeAgent) ? <button
              type="button"
              onClick={() => {
                setDisabledOpen(true);
                // Deferred a frame: the section is already open in this state,
                // but this also has to work the instant `disabledOpen` flips
                // true from false, before that render has committed.
                requestAnimationFrame(() => firstDisabledReenableRef.current?.focus());
              }}
              className="inline-flex h-10 items-center gap-2 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:opacity-90"
              data-testid="ai-agents-all-disabled-reenable"
            >
              {t('aiAgentsPage.allDisabled.reenableCta')}
            </button> : undefined
          }
          secondary={
            mayChange ? <button
              type="button"
              onClick={startCreate}
              className="inline-flex h-9 items-center gap-1.5 rounded-md border px-3 text-sm font-medium hover:bg-muted"
              data-testid="ai-agents-all-disabled-create"
            >
              <Plus className="h-4 w-4" />
              {t('aiAgentsPage.actions.add')}
            </button> : undefined
          }
        />
      )}

      {live.length > 0 && (
        <>
        {/* Sweep E7: these two sr-only nodes used to render unconditionally,
            so a screen reader stepping through the page linearly (not by
            following an individual badge's aria-describedby) hit "No
            partner-wide baseline exists yet for this kind" right above the
            very first row even when that row WAS the partner-wide baseline —
            reading as a contradiction. Only emit each hint when some row in
            the list actually references it. */}
        {live.some((agent) => agent.allOrgs) && (
          <span id={allOrgsHintId} className="sr-only">{t('aiAgentsPage.allOrgsHint')}</span>
        )}
        {live.some((agent) => !agent.allOrgs && agent.hasPartnerBaseline === false) && (
          <span id={inertHintId} className="sr-only">{t('aiAgentsPage.inertBadge.hint')}</span>
        )}
        {live.length > 1 && (
          <ListSortSelect
            {...liveList.sortSelect}
            options={[
              { key: 'name', label: t('common:labels.name') },
              { key: 'lastRun', label: t('aiAgentsPage.sortByLastRun') },
              { key: 'nextRun', label: t('aiAgentsPage.sortByNextRun') },
            ]}
            className="max-w-sm"
          />
        )}
        <ul className="divide-y rounded-lg border" data-testid="ai-agents-list">
          {liveList.pageRows.map((agent) => (
            <li
              key={agent.id}
              className={`flex flex-wrap items-center gap-3 p-3 ${
                highlightedAgentId === agent.id ? 'bg-primary/5 ring-1 ring-inset ring-primary/40' : ''
              }`}
              data-testid={`ai-agent-row-${agent.id}`}
            >
              <div className="min-w-0 flex-1 basis-64">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium">{agent.name}</span>
                  {/* One badge idiom per row. This used to be a bespoke
                      `bg-muted` pill sitting beside two `badgeClass` badges —
                      a different shape for the same kind of information, and
                      4.2:1 against its own background in light mode. */}
                  <span
                    className={badgeClass('neutral', { size: 'sm' })}
                    aria-label={`${t('aiAgentsPage.chipLabels.kind')}: ${t(/* i18n-dynamic */ `aiAgentsPage.kinds.${agent.kind}`)}`}
                    data-testid={`ai-agent-kind-badge-${agent.id}`}
                  >
                    {t(/* i18n-dynamic */ `aiAgentsPage.kinds.${agent.kind}`)}
                  </span>
                  {kindReportLink(agent.kind) && (
                    <span className="text-xs">{kindReportLink(agent.kind)}</span>
                  )}
                  {/* The box holds a long name to the width of the row. */}
                  <span className="min-w-0 max-w-full empty:hidden">
                    <OwnerOrgName orgId={agent.orgId} testId={`ai-agent-org-${agent.id}`} />
                  </span>
                  {agent.allOrgs && (
                    // `title=` alone is invisible to touch and to keyboard
                    // users, so the explanation is a real described-by node.
                    <span
                      className={badgeClass('info', { size: 'sm' })}
                      aria-describedby={allOrgsHintId}
                      aria-label={`${t('aiAgentsPage.chipLabels.ownership')}: ${t('aiAgentsPage.allOrgs')}`}
                      data-testid={`ai-agent-allorgs-${agent.id}`}
                    >
                      {t('aiAgentsPage.allOrgs')}
                    </span>
                  )}
                </div>
                <p className="mt-1 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                  {/* One word, not the editor's full sentence ("Shadow —
                      investigate and propose only") — this is a row chip
                      among four others, not the place to re-explain the
                      mode. */}
                  <span
                    className={badgeClass(modeTone(agent.mode), { size: 'sm' })}
                    aria-label={`${t('aiAgentsPage.chipLabels.mode')}: ${t(/* i18n-dynamic */ `aiAgentsPage.modeChoice.${agent.mode}`)}`}
                  >
                    {t(/* i18n-dynamic */ `aiAgentsPage.modeChoice.${agent.mode}`)}
                  </span>
                  {/* Deliberately NOT "Enabled"/"Disabled" (Finding 1): those
                      words are also the Disabled SECTION's own name, so a
                      just-restored agent — enabled: false by design, see the
                      re-enable note below — read as if it had landed back in
                      that section. "Running"/"Not running" names the thing
                      this badge actually reports. */}
                  {/* #5380: an enabled row on a server where the subsystem
                      is off is NOT running — it reported "Running" for hours
                      on US prod while every trigger was a no-op. The third
                      state says the row is on AND that nothing will fire. */}
                  {/* Paper cut 22: paired with the last-run badge below, this
                      can print the same word ("Running") with nothing visibly
                      telling them apart — a caption, not only an aria-label. */}
                  <span className="inline-flex items-center gap-1">
                    <span
                      className="text-[10px] font-medium uppercase tracking-wide text-muted-foreground"
                      aria-hidden="true"
                      data-testid={`ai-agent-running-badge-label-${agent.id}`}
                    >
                      {t('aiAgentsPage.chipLabels.running')}
                    </span>
                    <span
                      className={badgeClass(runningTone(agent.enabled), { size: 'sm' })}
                      aria-label={`${t('aiAgentsPage.chipLabels.running')}: ${runningLabel(agent.enabled)}`}
                      data-testid={`ai-agent-running-badge-${agent.id}`}
                    >
                      {runningLabel(agent.enabled)}
                    </span>
                  </span>
                  {/* #4170: an org-only row is an override of a partner
                      baseline, never a standalone policy — with no baseline
                      for its kind, the resolver treats it as if it did not
                      exist, regardless of what `enabled`/`mode` say above. */}
                  {!agent.allOrgs && agent.hasPartnerBaseline === false && (
                    <span
                      className={badgeClass('warning', { size: 'sm' })}
                      aria-describedby={inertHintId}
                      aria-label={`${t('aiAgentsPage.chipLabels.baseline')}: ${t('aiAgentsPage.inertBadge.label')}`}
                      data-testid={`ai-agent-inert-badge-${agent.id}`}
                    >
                      {t('aiAgentsPage.inertBadge.label')}
                    </span>
                  )}
                  {/* #13236 W2: a capability chosen in full has operations
                      this agent does not hold (counted by the API; null = not
                      computed). Amber: waiting on a person to review it. */}
                  {typeof agent.ungrantedOperationCount === 'number' && agent.ungrantedOperationCount > 0 && (
                    <span
                      className={badgeClass('warning', { size: 'sm' })}
                      data-testid={`ai-agent-ungranted-ops-badge-${agent.id}`}
                    >
                      {t('aiAgentsPage.ungrantedOperationsBadge', { count: agent.ungrantedOperationCount })}
                    </span>
                  )}
                  {lastRunCell(agent)}
                  {nextOccurrenceCell(agent)}
                </p>
                {/* #12347: an open circuit refuses this agent's runs in that
                    org until a human resets it — said here, with the Reset. */}
                <AgentCircuitNotice
                  agentId={agent.id}
                  agentName={agent.name}
                  openCircuits={agent.openCircuits}
                  selectedOrgId={orgScope.scope === 'org' ? orgScope.orgId : null}
                  onUnauthorized={UNAUTHORIZED}
                  onReset={() => void load()}
                />
                {/* #12950: which run type used today's budget, per org. */}
                <AgentSpendToday
                  agentId={agent.id}
                  spendToday={agent.spendToday}
                  selectedOrgId={orgScope.scope === 'org' ? orgScope.orgId : null}
                />
                {justReenabledId === agent.id && (
                  <p
                    className="mt-1 text-xs text-muted-foreground"
                    data-testid={`ai-agent-reenabled-note-${agent.id}`}
                  >
                    {t('aiAgentsPage.reenableNote')}
                  </p>
                )}
              </div>
              {/* Together, so that on a phone they go below the text and do not press on it. */}
              <div className="flex flex-wrap items-center gap-2">
                {/* A real navigation, not a fragment on this page — a plain
                    anchor, so cmd-click and the browser's own affordances work. */}
                <a
                  href={`/ai-agents/runs#agent=${agent.id}`}
                  className="rounded-md border px-3 py-1.5 text-sm font-medium text-muted-foreground hover:text-foreground"
                  data-testid={`ai-agent-runs-link-${agent.id}`}
                >
                  {t('aiAgentsPage.actions.runs')}
                </a>
                {runNowButton(agent)}
                <button
                  type="button"
                  onClick={() => openEditor({ agent })}
                  className="rounded-md border px-3 py-1.5 text-sm font-medium"
                  data-testid={`ai-agent-edit-${agent.id}`}
                >
                  {mayChangeAgent(agent) ? t('aiAgentsPage.actions.edit') : t('common:actions.view')}
                </button>
              </div>
            </li>
          ))}
        </ul>
        {liveList.pager && <ListPager {...liveList.pager} />}
        </>
      )}

      {/* Collapsed by default, because a retired agent must not compete with
          the live ones — but present, because until this section existed a
          disabled agent was simply gone from the product with its runs and
          schedules still in the database. */}
      {disabled.length > 0 && (
        <details
          className="rounded-lg border"
          open={disabledOpen}
          onToggle={(event) => setDisabledOpen(event.currentTarget.open)}
          data-testid="ai-agents-disabled-section"
        >
          <summary className="flex cursor-pointer items-center gap-2 px-3 py-2 text-sm font-medium">
            {t('aiAgentsPage.disabledSection.title')}
            {/* The count as a badge rather than inside the label: no plural
                family to carry through eight catalogs for a number. */}
            <span className={badgeClass('muted', { size: 'sm' })}>{disabled.length}</span>
          </summary>
          <p className="px-3 pb-2 text-xs text-muted-foreground">
            {t('aiAgentsPage.disabledSection.hint')}
          </p>
          {disabled.length > 1 && (
            <ListSortSelect
              {...disabledList.sortSelect}
              options={[
                { key: 'name', label: t('common:labels.name') },
                { key: 'disabled', label: t('aiAgentsPage.disabledSection.title') },
              ]}
              className="max-w-sm px-3"
            />
          )}
          <ul className="divide-y border-t">
            {disabledList.pageRows.map((agent) => (
              <li
                key={agent.id}
                className="flex flex-wrap items-center gap-3 p-3"
                data-testid={`ai-agent-disabled-row-${agent.id}`}
              >
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium">{agent.name}</span>
                    <span
                      className={badgeClass('neutral', { size: 'sm' })}
                      aria-label={`${t('aiAgentsPage.chipLabels.kind')}: ${t(/* i18n-dynamic */ `aiAgentsPage.kinds.${agent.kind}`)}`}
                    >
                      {t(/* i18n-dynamic */ `aiAgentsPage.kinds.${agent.kind}`)}
                    </span>
                    <OwnerOrgName orgId={agent.orgId} testId={`ai-agent-org-${agent.id}`} />
                    {agent.allOrgs && (
                      <span
                        className={badgeClass('info', { size: 'sm' })}
                        aria-describedby={allOrgsHintId}
                        aria-label={`${t('aiAgentsPage.chipLabels.ownership')}: ${t('aiAgentsPage.allOrgs')}`}
                      >
                        {t('aiAgentsPage.allOrgs')}
                      </span>
                    )}
                  </div>
                  <p className="mt-1 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                    <span>
                      {t('aiAgentsPage.disabledSection.disabledAt', {
                        at: formatDateTime(agent.disabledAt),
                      })}
                    </span>
                    {lastRunCell(agent)}
                    {/* A disabled agent never fires, so this reads "—" for
                        every row here — kept for column parity with the live
                        list above rather than as live information. */}
                    {nextOccurrenceCell(agent)}
                  </p>
                </div>
                <a
                  href={`/ai-agents/runs#agent=${agent.id}`}
                  className="rounded-md border px-3 py-1.5 text-sm font-medium text-muted-foreground hover:text-foreground"
                  data-testid={`ai-agent-disabled-runs-link-${agent.id}`}
                >
                  {t('aiAgentsPage.actions.runs')}
                </a>
                {mayChangeAgent(agent) && <button
                  type="button"
                  // The all-disabled empty state's primary CTA focuses THIS
                  // button on the first row (Finding 4) — only ever the first,
                  // so re-enabling agents one at a time never leaves the ref
                  // pointing at a row that has since left the list.
                  ref={agent === disabledList.pageRows.find(mayChangeAgent) ? firstDisabledReenableRef : undefined}
                  onClick={() => void reenable(agent)}
                  disabled={enablingId !== null}
                  className="rounded-md border px-3 py-1.5 text-sm font-medium disabled:opacity-60"
                  data-testid={`ai-agent-reenable-${agent.id}`}
                >
                  {t('aiAgentsPage.actions.reenable')}
                </button>}
              </li>
            ))}
          </ul>
          {disabledList.pager && <ListPager {...disabledList.pager} />}
        </details>
      )}
      </>
      )}
    </div>
  );
}
