import { useState, useEffect, useCallback, useRef } from 'react';
import { usePageHistory } from '@/lib/usePageHistory';
import { useRememberedList } from '@/lib/listAddress';
import { keepHashAcrossOrgSwitch } from '@/lib/orgSwitch';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { Plus } from 'lucide-react';
import AutomationList, { JOBS_HASH_PREFIX, type Automation, type JobListRead } from './AutomationList';
import AutomationRunHistory from './AutomationRunHistory';
import { JobRunTarget, jobTargetOf } from './JobRunTarget';
export { toDeviceCommandResults } from './automationRunData';
import { fetchWithAuth, handleSessionExpired, useAuthStore } from '../../stores/auth';
import { runAction, handleActionError, ActionError } from '@/lib/runAction';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { showToast } from '../shared/Toast';
import { refusedJobFilterMessage } from '../filters/refusedTargetFilter';
import { navigateTo } from '@/lib/navigation';
import { usePermissions } from '@/lib/permissions';
import { useHashState } from '@/lib/useHashState';
import type { MoveToFlowsColumn, TriggerFilter } from './AutomationList';
import type { FlowConversionDto, FlowConversionState } from '@breeze/shared';
import { useFlowsGate } from '../../stores/featuresStore';
import { useOrgStore } from '../../stores/orgStore';
import { ConversionPanel, parseConvertHash, CONVERT_HASH_PREFIX } from './conversion/ConversionPanel';
import { JobsMigrationBanner } from './conversion/JobsMigrationBanner';
import { conversionErrorMessage, listConversions } from './conversion/conversionApi';
// Initializes the shared i18next singleton. Islands hydrate independently, so
// an island that hydrates before whichever other island happens to pull i18n in
// would otherwise render raw keys (and mismatch the SSR markup).
import '../../lib/i18n';
import { useStableT } from '@/lib/i18n/useStableT';
import { readWholeList } from '@/lib/readWholeList';
import { wasNeverSent } from '@/lib/neverSent';
import { ErrorState, LoadErrorState, StateRegion, loadErrorFromStatus, loadErrorFromThrown, type LoadError } from '../shared/states';
import { TabIntro } from '../shared/TabIntro';
import { parseListHash, writeListHash } from '../shared/list/useListHashState';
import { JOBS_CHANGED_EVENT } from './AutomationsTabStrip';
import { useEdgeStrip } from '../shared/scrollEdges';

type ModalMode = 'closed' | 'delete' | 'run';

export const JOB_TABS = ['all', 'scheduled', 'on-demand', 'webhooks', 'event-rules'] as const;
export type JobTab = typeof JOB_TABS[number];

const TAB_TO_FILTER: Record<JobTab, TriggerFilter> = {
  all: 'all',
  scheduled: 'schedule',
  'on-demand': 'manual',
  webhooks: 'webhook',
  'event-rules': 'event',
};
const FILTER_TO_TAB: Record<TriggerFilter, JobTab> = {
  all: 'all',
  schedule: 'scheduled',
  manual: 'on-demand',
  webhook: 'webhooks',
  event: 'event-rules',
};

export function triggerFilterForTab(tab: JobTab): TriggerFilter {
  return TAB_TO_FILTER[tab];
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

type ScriptsT = TFunction<'scripts'>;

const CONVERSION_STATES: readonly string[] = ['shadow', 'switched', 'reverted'];

/** The additive `conversion` field on automation reads (#5221 Decision 9). */
function toConversionSummary(raw: unknown): Automation['conversion'] {
  if (!isPlainRecord(raw)) return null;
  const id = asString(raw.id);
  const flowId = asString(raw.flowId);
  const state = asString(raw.state);
  if (!id || !flowId || !state || !CONVERSION_STATES.includes(state)) return null;
  return { id, flowId, state: state as FlowConversionState };
}

function toListAutomation(raw: unknown, t: ScriptsT): Automation {
  const item = isPlainRecord(raw) ? raw : {};
  const trigger = isPlainRecord(item.trigger)
    ? item.trigger
    : isPlainRecord(item.triggerConfig)
      ? item.triggerConfig
      : {};

  const triggerType = (
    asString(item.triggerType)
    ?? asString(trigger.type)
    ?? 'manual'
  ) as Automation['triggerType'];

  return {
    id: asString(item.id) ?? '',
    name: asString(item.name) ?? t('automationsPage.fallback.untitled'),
    // orgId === null marks a partner-wide ("All orgs") automation (#2133).
    orgId: item.orgId === null ? null : asString(item.orgId),
    // Seeded, agent-owned automations are read-only in the UI (#3824). The
    // field has to survive this mapping or the badge and the edit lock silently
    // never render.
    managedByAgentId:
      item.managedByAgentId === null ? null : asString(item.managedByAgentId),
    // Compiled-from-monitor automations (#5287) carry this so the fetch layer
    // can filter them out below — a monitor-managed row is an implementation
    // detail of its monitor, not a Job the operator manages here.
    managedByMonitorId:
      item.managedByMonitorId === null ? null : asString(item.managedByMonitorId),
    description: asString(item.description),
    triggerType,
    triggerConfig: {
      cronExpression: asString(trigger.cronExpression) ?? asString(trigger.cron),
      eventType: asString(trigger.eventType),
      webhookUrl: asString(trigger.webhookUrl)
    },
    actions: Array.isArray(item.actions)
      ? item.actions.filter(isPlainRecord).map(action => ({
        type: asString(action.type) ?? '',
        runAs: asString(action.runAs),
      }))
      : [],
    target: jobTargetOf(item.conditions, trigger),
    enabled: Boolean(item.enabled),
    conversion: toConversionSummary(item.conversion),
    lastRunAt: asString(item.lastRunAt),
    createdAt: asString(item.createdAt) ?? new Date().toISOString(),
    updatedAt: asString(item.updatedAt) ?? new Date().toISOString()
  };
}

/**
 * The single device group a job targets, so that its run history can link to
 * that group's review list. Partner-wide jobs have none: their groups have no
 * web review list yet.
 */
function targetGroupOf(row: unknown): string | null {
  if (!isPlainRecord(row) || row.orgId === null) return null;
  const target = isPlainRecord(row.conditions) ? row.conditions : null;
  const ids = target?.type === 'groups' && Array.isArray(target.groupIds) ? target.groupIds : [];
  return ids.length === 1 && typeof ids[0] === 'string' ? ids[0] : null;
}

/** 1,000 jobs, 100 at a time. The list names the limit when it is reached. */
const JOB_PAGES_MAX = 10;

/** The conversions list route caps `limit` at 100; 20 pages covers 2,000 live conversions per state. */
const CONVERSION_PAGE_SIZE = 100;
const CONVERSION_PAGES_MAX = 20;

/** Long enough to read which job it was and press the link. */
const RUN_TOAST_MS = 10_000;

/** `#runs-<automationId>[/<runId>]`: the run history of a job, opened on that run. */
const RUNS_HASH_PREFIX = 'runs-';
interface HistoryAddress { automationId: string; runId: string | null }
const runsHash = ({ automationId, runId }: HistoryAddress) => `${RUNS_HASH_PREFIX}${automationId}${runId ? `/${runId}` : ''}`;
function parseRunsHash(hash: string): HistoryAddress | undefined {
  if (!hash.startsWith(RUNS_HASH_PREFIX)) return undefined;
  const [automationId, runId] = hash.slice(RUNS_HASH_PREFIX.length).split('/');
  return automationId ? { automationId, runId: runId || null } : undefined;
}

/** What the address names before the keys of the list: a tab, a run history or the "Move to Flows" panel. */
const leadingPart = (hash: string): string => {
  const first = hash.split('&')[0]!;
  return first.includes('=') ? '' : first;
};
/** The address of `part` over the list as it is; `firstPage` for other rows of it. */
function hashFor(part: string, firstPage = false): string {
  const kept = window.location.hash.replace(/^#/, '').split('&')
    .filter((key) => key.includes('=') && !(firstPage && key.startsWith(`${JOBS_HASH_PREFIX}.page=`)));
  return [part, ...kept].join('&');
}

/** The list behind an address: a run history or the panel gives way to the tab it was opened from. */
function listHash(hash: string, tab: JobTab): string {
  const keys = hash.replace(/^#/, '').split('&').filter((key) => key.includes('='));
  return [...(tab === 'all' ? [] : [tab]), ...keys].join('&');
}

/** Of that, what says the same in another organization. An opened job and the page number belong to the one before. */
function orgAgnosticJobsHash(hash: string, tab: JobTab): string {
  return writeListHash(listHash(hash, tab), { ...parseListHash(hash, { hashPrefix: JOBS_HASH_PREFIX }), page: 1, groupIds: [], cls: null }, { hashPrefix: JOBS_HASH_PREFIX, knownTabs: JOB_TABS });
}

/** Nothing came back, or a gateway answered in place of the API: the run may have started. */
const gaveNoAnswer = (status: number, body: unknown): boolean =>
  status === 0 || (status >= 500 && !(isPlainRecord(body) && body.error));

// #7148: this row overflowed by 33px at 390px, clipping "Event rules" mid-word. It stayed a plain button row
// (not OverflowTabs) because an existing test contract (AutomationsPage.tabs.test.tsx) — and the AutomationList
// trigger-select reverse-mapping it drives — depends on `role="button"` + `aria-current="page"` semantics that
// OverflowTabs' ARIA tabs pattern (`role="tab"` + `aria-selected`) doesn't provide. overflow-x-auto + shrink-0 +
// whitespace-nowrap fixes the clipping without changing that contract.
function JobTabs({ tab, onChange }: { tab: JobTab; onChange: (tab: JobTab) => void }) {
  const { t, i18n } = useTranslation('scripts');
  const strip = useEdgeStrip(i18n.language, tab);
  return (
    <nav ref={strip.ref} className={`flex gap-1 overflow-x-auto border-b ${strip.shade}`} aria-label={t('automationsPage.tabs.ariaLabel')}>
      {JOB_TABS.map((key) => (
        <button
          key={key}
          type="button"
          data-print={tab === key ? 'keep' : undefined}
          onClick={() => onChange(key)}
          aria-current={tab === key ? 'page' : undefined}
          data-testid={`automations-tab-${key}`}
          className={`-mb-px shrink-0 whitespace-nowrap border-b-2 px-3 py-2 text-sm ${tab === key ? 'border-primary font-medium text-foreground' : 'border-transparent text-muted-foreground hover:text-foreground'}`}
        >
          {t(/* i18n-dynamic */ `automationsPage.tabs.${key}`)}
        </button>
      ))}
    </nav>
  );
}

export default function AutomationsPage() {
  usePageHistory();
  const { t } = useTranslation('scripts');
  const stableT = useStableT(t); // #3632: effect-safe translator; JSX keeps `t`
  const { permissions, can } = usePermissions();
  // #3262 — mirrors canManagePartnerWidePolicies(auth) server-side. UX only;
  // the cancel route re-checks this on every request.
  const canManagePartnerWide = useAuthStore((s) => s.user?.canManagePartnerWide);
  const [automations, setAutomations] = useState<Automation[]>([]);
  const targetGroupByAutomation = useRef<Map<string, string | null>>(new Map());
  // How much of the list `automations` is.
  const [read, setRead] = useState<JobListRead>({ state: 'reading', read: 0, total: 0, hidden: 0 });
  // The list on screen is a finished one, but reading it again did not succeed.
  const [refreshFailed, setRefreshFailed] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<LoadError | null>(null);
  const [modalMode, setModalMode] = useState<ModalMode>('closed');
  const [selectedAutomation, setSelectedAutomation] = useState<Automation | null>(null);
  const currentOrgId = useOrgStore((s) => s.currentOrgId);
  const [history, setHistory] = useHashState<HistoryAddress | null>(null, (hash) => parseRunsHash(leadingPart(hash)));
  const [submitting, setSubmitting] = useState(false);
  // The jobs whose "Run now" request is open.
  const runningRef = useRef(new Set<string>());
  const [running, setRunning] = useState<ReadonlySet<string>>(new Set());
  // The address of a run history or of the "Move to Flows" panel names no tab: the one from before stays.
  const lastTab = useRef<JobTab>('all');
  const [tab, setTab] = useHashState<JobTab>('all', (hash) => {
    const part = leadingPart(hash);
    return parseRunsHash(part) || parseConvertHash(part) ? lastTab.current : JOB_TABS.find((id) => id === part);
  });
  lastTab.current = tab;
  const tabOf = (hash: string): JobTab => {
    const part = leadingPart(hash.replace(/^#/, ''));
    return part ? JOB_TABS.find((id) => id === part) ?? lastTab.current : 'all';
  };
  const switchTab = (next: JobTab) => {
    window.location.hash = hashFor(next, true);
    setTab(next);
  };
  useRememberedList('jobs', (hash) => listHash(hash, tabOf(hash)), currentOrgId);
  useEffect(() => keepHashAcrossOrgSwitch(() => orgAgnosticJobsHash(window.location.hash, tabOf(window.location.hash))), []);
  // #5221 W06: "Move to Flows". The panel follows `#convert-<automationId>`.
  const canWrite = can('automations', 'write');
  const { enabled: flowsOn } = useFlowsGate();
  const [convertId, setConvertId] = useHashState<string | null>(null, (hash) => parseConvertHash(leadingPart(hash)));
  const [liveConversions, setLiveConversions] = useState<FlowConversionDto[]>([]);
  const openConversion = (automation: Automation) => {
    window.location.hash = hashFor(`${CONVERT_HASH_PREFIX}${automation.id}`);
    setConvertId(automation.id);
  };
  const closeConversion = () => {
    window.location.hash = hashFor(tab);
    setConvertId(null);
  };

  // `reading`: an answer is still to come. `settled`: the rows on screen are a
  // finished read; another one then runs behind them and replaces them at its
  // end only. `rows`: how many the server sent for what is on screen.
  const listRef = useRef({ asked: 0, reading: false, settled: false, rows: 0 });
  const fetchAutomations = useCallback(async () => {
    const list = listRef.current;
    const mine = ++list.asked;
    const wanted = () => mine === list.asked;
    const behind = list.settled;
    list.reading = true;
    setError(null);
    setRefreshFailed(false);
    if (!behind) {
      setRead((prev) => ({ ...prev, state: 'reading' }));
      if (list.rows === 0) setLoading(true);
    }
    const show = (rows: unknown[], total: number, state: JobListRead['state']) => {
      list.rows = rows.length;
      targetGroupByAutomation.current = new Map(
        rows.filter(isPlainRecord).map((row) => [asString(row.id) ?? '', targetGroupOf(row)]),
      );
      // Monitor-managed automations (#5287) are compiled artifacts of their
      // monitor, not Jobs an operator manages here — hide them from the list.
      // (Non-monitor-managed automations still show, including agent-managed
      // ones, which render read-only inline instead of being hidden — #3824.)
      const jobs = rows.map((row) => toListAutomation(row, stableT)).filter((automation) => !automation.managedByMonitorId);
      setAutomations(jobs);
      setRead({ state, read: rows.length, total, hidden: rows.length - jobs.length });
      setLoading(false);
    };
    try {
      const answer = await readWholeList<unknown>(async (page, limit) => {
        const response = await fetchWithAuth(`/automations?page=${page}&limit=${limit}`);
        if (!response.ok) throw loadErrorFromStatus(response.status, await response.json().catch(() => null));
        return response.json();
      }, {
        id: (row) => (isPlainRecord(row) ? asString(row.id) : undefined) ?? '',
        maxPages: JOB_PAGES_MAX,
        aliasKeys: ['automations'],
        wanted,
        // Never fewer rows than are on screen already (Retry, a read that started over).
        onPage: behind ? undefined : (rows, total) => {
          if (rows.length >= list.rows) show(rows, total ?? rows.length, 'reading');
        },
      });
      if (!answer) return;
      if (behind && answer.end === 'changed') setRefreshFailed(true);
      else {
        show(answer.rows, answer.total, answer.end);
        list.settled = answer.end !== 'changed';
      }
    } catch (err) {
      if (!wanted()) return;
      console.warn('[AutomationsPage] could not read the jobs', err);
      if (behind) setRefreshFailed(true);
      else {
        setRead((prev) => ({ ...prev, state: 'failed' }));
        if (list.rows === 0) setError(loadErrorFromThrown(err));
      }
    } finally {
      if (wanted()) {
        list.reading = false;
        setLoading(false);
      }
    }
  }, [stableT]);

  // Fidelity for the column: the live (shadow / switched) conversions. A 404
  // means Flows are off here; the column is then not shown at all.
  const conversionsSeq = useRef(0);
  const fetchConversions = useCallback(async () => {
    const mine = ++conversionsSeq.current;
    const all = async (state: 'shadow' | 'switched') => {
      const out: FlowConversionDto[] = [];
      for (let page = 0; page < CONVERSION_PAGES_MAX; page += 1) {
        const r = await listConversions({ state, limit: CONVERSION_PAGE_SIZE, offset: page * CONVERSION_PAGE_SIZE });
        out.push(...r.conversions);
        if (r.conversions.length < CONVERSION_PAGE_SIZE || out.length >= r.total) break;
      }
      return out;
    };
    try {
      const [shadow, switched] = await Promise.all([all('shadow'), all('switched')]);
      if (mine === conversionsSeq.current) setLiveConversions([...shadow, ...switched]);
    } catch (err) {
      // Keep the badges already shown: the column works without them and the
      // panel loads its own preview. A 404 means Flows are off here.
      if (!(err instanceof ActionError) || err.status !== 404) {
        console.warn('[AutomationsPage] could not load conversions', err);
      }
    }
  }, []);

  useEffect(() => {
    void fetchAutomations();
    const list = listRef.current;
    return () => { list.asked += 1; }; // what is still under way is for nobody
  }, [fetchAutomations]);

  useEffect(() => {
    if (flowsOn) void fetchConversions();
  }, [flowsOn, fetchConversions]);

  const editHref = (automation: Automation) => `/jobs/${automation.id}`;

  const handleDelete = (automation: Automation) => {
    setSelectedAutomation(automation);
    setModalMode('delete');
  };

  const askRun = (automation: Automation) => {
    setSelectedAutomation(automation);
    setModalMode('run');
  };

  // Run / toggle / delete go through runAction so every failure is toasted
  // (#3531). The page-level `error` banner renders behind the delete question,
  // so a failed delete used to be invisible.
  const handleRun = async (automation: Automation) => {
    // The ref, because a second click can come before the button is drawn as busy.
    if (runningRef.current.has(automation.id)) return;
    runningRef.current.add(automation.id);
    setRunning(new Set(runningRef.current));
    let neverSent = false;
    // By address, not by state: the toast outlives this page when the person moves on. On this page the list stays as it is.
    const openRuns = (runId: string | null) => {
      const part = runsHash({ automationId: automation.id, runId });
      void navigateTo(`/jobs#${window.location.pathname === '/jobs' ? hashFor(part) : part}`);
    };
    try {
      const answer = await runAction<{ run?: { id?: string; status?: string } } | null>({
        request: () =>
          fetchWithAuth(`/automations/${automation.id}/trigger`, {
            method: 'POST'
          }).catch((err: unknown) => {
            neverSent = wasNeverSent(err);
            throw err;
          }),
        errorFallback: t('automationsPage.errors.run'),
        onUnauthorized: handleSessionExpired,
        friendly: (code) => (code === 'automation_managed_by_agent'
          ? t('automationEditPage.managed.description')
          : conversionErrorMessage(code)),
        suppressErrorToast: (status, _code, body) => !neverSent && gaveNoAnswer(status, body),
      });
      const nothingToRun = answer?.run?.status === 'skipped';
      showToast({
        type: nothingToRun ? 'warning' : 'success',
        message: nothingToRun
          ? t('automationsPage.run.noDevices', { name: automation.name })
          : t('automationsPage.run.started', { name: automation.name }),
        action: { label: t('automationsPage.run.view'), onClick: () => openRuns(answer?.run?.id ?? null) },
        duration: RUN_TOAST_MS,
      });
      void fetchAutomations();
    } catch (err) {
      if (err instanceof ActionError && !neverSent && gaveNoAnswer(err.status, err.body)) {
        showToast({
          type: 'warning',
          message: t('automationsPage.run.noAnswer', { name: automation.name }),
          action: { label: t('automationsPage.run.viewHistory'), onClick: () => openRuns(null) },
          duration: RUN_TOAST_MS,
        });
        return;
      }
      handleActionError(err, t('automationsPage.errors.run'));
    } finally {
      runningRef.current.delete(automation.id);
      setRunning(new Set(runningRef.current));
    }
  };

  const handleToggle = async (automation: Automation, enabled: boolean) => {
    const fallback = enabled ? t('automationsPage.errors.enable') : t('automationsPage.errors.disable');
    try {
      await runAction({
        request: () =>
          fetchWithAuth(`/automations/${automation.id}`, {
            method: 'PUT',
            body: JSON.stringify({ enabled })
          }),
        errorFallback: fallback,
        successMessage: enabled
          ? t('automationsPage.toast.enabled', { name: automation.name })
          : t('automationsPage.toast.disabled', { name: automation.name }),
        onUnauthorized: handleSessionExpired,
        friendly: (code, _message, body) => refusedJobFilterMessage(code, body) ?? conversionErrorMessage(code),
      });
      setAutomations(prev =>
        prev.map(a => (a.id === automation.id ? { ...a, enabled } : a))
      );
      setLinked((prev) => (prev?.job?.id === automation.id ? { ...prev, job: { ...prev.job, enabled } } : prev));
      // A read that is under way can hold the job as it was before.
      if (listRef.current.reading) void fetchAutomations();
    } catch (err) {
      handleActionError(err, fallback);
    }
  };

  const handleViewHistory = (automation: Automation) => {
    const address = { automationId: automation.id, runId: null };
    window.location.hash = hashFor(runsHash(address));
    setHistory(address);
  };

  const closeHistory = () => {
    window.location.hash = hashFor(tab);
    setHistory(null);
  };

  const handleCloseModal = () => {
    setModalMode('closed');
    setSelectedAutomation(null);
  };

  const handleConfirmDelete = async () => {
    if (!selectedAutomation) return;

    setSubmitting(true);
    try {
      await runAction<{ disabledFlows?: { id: string }[] }>({
        request: () =>
          fetchWithAuth(`/automations/${selectedAutomation.id}`, {
            method: 'DELETE'
          }),
        errorFallback: t('automationsPage.errors.delete'),
        // A job that was moved back from Flows takes its flow off with it.
        successMessage: ({ disabledFlows }) => disabledFlows?.length
          ? t('automationsPage.toast.deletedWithFlow', { name: selectedAutomation.name, count: disabledFlows.length })
          : t('automationsPage.toast.deleted', { name: selectedAutomation.name }),
        onUnauthorized: handleSessionExpired,
        friendly: conversionErrorMessage,
      });
      const deletedId = selectedAutomation.id;
      setAutomations((prev) => prev.filter((a) => a.id !== deletedId));
      handleCloseModal();
      window.dispatchEvent(new Event(JOBS_CHANGED_EVENT));
      void fetchAutomations();
    } catch (err) {
      // runAction already toasted; keep the confirmation modal open so the
      // operator can retry or cancel, and do not refetch as if it succeeded.
      handleActionError(err, t('automationsPage.errors.delete'));
    } finally {
      setSubmitting(false);
    }
  };

  const moveToFlows: MoveToFlowsColumn | undefined = flowsOn
    ? {
        fidelityByAutomation: new Map(
          liveConversions.map((c) => [c.automationId, { fidelity: c.fidelity, findings: c.findings }]),
        ),
        onOpen: openConversion,
      }
    : undefined;
  // A link can name a job that no page read so far holds: it is read by itself.
  const linkedId = history?.automationId ?? (flowsOn ? convertId : null);
  const listedJob = linkedId ? automations.find((a) => a.id === linkedId) ?? null : null;
  const [linked, setLinked] = useState<{ id: string; job: Automation | null; groupId: string | null; failed: boolean } | null>(null);
  const [linkedTry, setLinkedTry] = useState(0);
  const readsLinked = linkedId !== null && !loading && !error && !listedJob;
  useEffect(() => {
    if (!readsLinked || !linkedId) return;
    let active = true;
    const answer = (job: Automation | null, groupId: string | null, failed: boolean) => {
      if (active) setLinked({ id: linkedId, job, groupId, failed });
    };
    setLinked((prev) => (prev?.id === linkedId && prev.job ? prev : null));
    void (async () => {
      try {
        const response = await fetchWithAuth(`/automations/${encodeURIComponent(linkedId)}`);
        if (!response.ok) return answer(null, null, response.status >= 500 || response.status === 429);
        const body = await response.json();
        const row = isPlainRecord(body?.automation) ? body.automation : body;
        const job = isPlainRecord(row) && row.id === linkedId ? toListAutomation(row, stableT) : null;
        // A monitor's own automation is no job, also not by its address.
        answer(job?.managedByMonitorId ? null : job, targetGroupOf(row), false);
      } catch (err) {
        console.warn('[AutomationsPage] could not read the linked job', err);
        answer(null, null, true);
      }
    })();
    return () => { active = false; };
  }, [readsLinked, linkedId, linkedTry, stableT]);
  const linkedJob = listedJob ?? (linked?.id === linkedId ? linked?.job ?? null : null);
  const linkProblem = readsLinked && linked?.id === linkedId && !linked?.job ? (linked?.failed ? 'failed' : 'missing') : null;
  const panelAutomation = flowsOn && convertId && linkedId === convertId ? linkedJob : null;
  const historyAutomation = history ? linkedJob : null;

  if (loading) {
    return (
      <div className="flex items-center justify-center py-12">
        <div className="text-center">
          <div className="h-8 w-8 animate-spin rounded-full border-4 border-primary border-t-transparent mx-auto" />
          <p className="mt-4 text-sm text-muted-foreground">{t('automationsPage.loading')}</p>
        </div>
      </div>
    );
  }

  // A denied read names no job to run or edit, and offers no Retry: the same words as /flows.
  if (error && automations.length === 0) {
    return (
      <StateRegion label={t('automationsPage.title')} className="space-y-6">
        <LoadErrorState
          error={error.kind === 'forbidden' ? error : { ...error, message: undefined }}
          title={t('automationsPage.errors.fetch')}
          onRetry={() => void fetchAutomations()}
          testId="automations-load-failed"
        />
      </StateRegion>
    );
  }

  return (
    <div className="space-y-6">
      <TabIntro actions={canWrite && (
        /* #12310: always the Job form. A flow can only be drafted in AI chat, so
            sending "New job" to Flows left people with nowhere to create one. */
        <a
          href="/jobs/new"
          data-testid="automations-new"
          className="inline-flex h-10 items-center justify-center gap-2 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground transition hover:opacity-90"
        >
          <Plus className="h-4 w-4" />
          {t('automationsPage.actions.new')}
        </a>
      )}>
        {t('automationsPage.description')}
      </TabIntro>

      {flowsOn && (
        <JobsMigrationBanner
          canWrite={canWrite}
          orgId={currentOrgId}
          onConverted={() => {
            window.dispatchEvent(new Event(JOBS_CHANGED_EVENT));
            void fetchAutomations();
            void fetchConversions();
          }}
        />
      )}

      <JobTabs tab={tab} onChange={switchTab} />

      {linkProblem && (
        <ErrorState
          size="sm"
          title={t(/* i18n-dynamic */ `automationsPage.link.${linkProblem}`)}
          onRetry={linkProblem === 'failed' ? () => setLinkedTry((n) => n + 1) : undefined}
          testId={`automations-link-${linkProblem}`}
        />
      )}

      {refreshFailed && (
        <ErrorState
          size="sm"
          title={t('automationsPage.refreshFailed')}
          onRetry={() => void fetchAutomations()}
          testId="automations-refresh-failed"
        />
      )}

      <AutomationList
        automations={automations}
        read={read}
        onReadAgain={() => void fetchAutomations()}
        editHref={canWrite ? editHref : undefined}
        onDelete={canWrite ? handleDelete : undefined}
        onRun={canWrite ? askRun : undefined}
        running={running}
        onToggle={canWrite ? handleToggle : undefined}
        managesPartnerWide={canManagePartnerWide !== false}
        onViewHistory={(automation) => handleViewHistory(automation)}
        triggerFilter={triggerFilterForTab(tab)}
        onTriggerFilterChange={(value) => switchTab(FILTER_TO_TAB[value])}
        moveToFlows={moveToFlows}
      />

      {panelAutomation && (
        <ConversionPanel
          key={panelAutomation.id}
          job={panelAutomation}
          conversionId={panelAutomation.conversion?.id ?? null}
          canWrite={canWrite}
          onClose={closeConversion}
          onChanged={() => {
            window.dispatchEvent(new Event(JOBS_CHANGED_EVENT));
            void fetchAutomations();
            void fetchConversions();
            setLinkedTry((n) => n + 1);
          }}
        />
      )}

      {/* Delete Confirmation Modal */}
      <ConfirmDialog
        open={modalMode === 'delete' && selectedAutomation !== null}
        onClose={() => { if (!submitting) handleCloseModal(); }}
        onConfirm={() => void handleConfirmDelete()}
        title={t('automationsPage.deleteDialog.title')}
        message={t('automationsPage.deleteDialog.message', { name: selectedAutomation?.name })}
        confirmLabel={t('common:actions.delete')}
        isLoading={submitting}
        confirmTestId="automation-delete-confirm"
      />

      {modalMode === 'run' && selectedAutomation && (
        <ConfirmDialog
          open
          variant="warning"
          onClose={handleCloseModal}
          onConfirm={() => {
            handleCloseModal();
            void handleRun(selectedAutomation);
          }}
          title={t('automationsPage.runDialog.title')}
          message={t('automationsPage.runDialog.message', { name: selectedAutomation.name })}
          confirmLabel={t('automationsPage.runDialog.confirm')}
          confirmTestId="job-run-confirm"
          dialogTestId="job-run-dialog"
          startOnCancel
        >
          <JobRunTarget target={selectedAutomation.target} orgId={selectedAutomation.orgId} />
        </ConfirmDialog>
      )}

      {/* Run History Modal */}
      {history && historyAutomation && (
        <AutomationRunHistory
          key={runsHash(history)}
          source={{ kind: 'automation', id: historyAutomation.id }}
          openRunId={history.runId}
          isOpen={true}
          onClose={closeHistory}
          automationName={historyAutomation.name}
          permissions={permissions}
          canManagePartnerWide={canManagePartnerWide}
          reviewGroupIdForRun={() => (listedJob ? targetGroupByAutomation.current.get(historyAutomation.id) : linked?.groupId) ?? null}
        />
      )}
    </div>
  );
}
