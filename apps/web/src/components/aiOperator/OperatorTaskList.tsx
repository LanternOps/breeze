/**
 * Org-wide Operator task list for the /operator workspace (W06 R1b). The
 * server's `GET /ai/operator/tasks` already scopes to the caller's orgs and
 * sites, and to the switcher's org via the `?orgId=` `fetchWithAuth` injects
 * (#10112); this lists every task it returns, newest first, with its keyset
 * cursor. Same shape as `OperatorTaskActivityFeed` without the device filter.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { AI_OPERATOR_TASK_STATES, OPERATOR_TASK_SEARCH_MAX, type AiOperatorTaskListItemDto, type AiOperatorTaskState } from '@breeze/shared';
import { fetchWithAuth } from '../../stores/auth';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { useHashParam } from '@/lib/useHashParam';
import { LinkOrganizationNotice, OrganizationRefused, useOrganizationRefused } from '../aiAgents/LinkOrganization';
import { OrganizationFilter, useOrganizationFilter } from '../aiAgents/OrganizationFilter';
import { OrgNameLink } from '../aiAgents/OrgNameLink';
import { EntityLink } from '../shared/EntityLink';
import { SearchBox } from '../shared/filter/SearchBox';
import { FilterSelect } from '../shared/FilterSelect';
import ReadFailed from '../shared/ReadFailed';
import { NoMatchState } from '../shared/states/NoMatchState';
import {
  isTaskUnfinished, taskAgentHref, TASK_IDLE_REFRESH_MS, taskStateLabel, TASK_REFRESH_MS,
  WAITING_CHOICES, waitingChoiceLabel, waitingForLabel, waitReasonsOf, type WaitingChoice,
} from './operatorTaskLabels';
import { WorkflowsLoadError, readServerError } from '@/lib/api/aiOperatorWorkflows';

const PAGE_SIZE = 25;

type Page = { data: AiOperatorTaskListItemDto[]; nextCursor: string | null };

/** What the list is read with; every page and every update of it asks with the same. */
interface TaskFilters {
  state: AiOperatorTaskState | '';
  waiting: WaitingChoice | '';
  search: string;
  orgId: string;
}

/** The text the server takes: not longer, no half character at the cut, no character it refuses. */
const searchable = (text: string) => text.replaceAll('\u0000', '').slice(0, OPERATOR_TASK_SEARCH_MAX).replace(/[\uD800-\uDBFF]$/, '');

async function fetchPage(cursor: string | null, { state, waiting, search, orgId }: TaskFilters): Promise<Page> {
  const params = new URLSearchParams({ limit: String(PAGE_SIZE) });
  if (cursor) params.set('cursor', cursor);
  if (state) params.set('state', state);
  if (waiting) params.set('waitReason', waitReasonsOf(waiting).join(','));
  if (search) params.set('search', search);
  if (orgId) params.set('orgId', orgId);
  const res = await fetchWithAuth(`/ai/operator/tasks?${params.toString()}`);
  if (!res.ok) {
    throw new WorkflowsLoadError(res.status, res.status >= 400 && res.status < 500 ? await readServerError(res) : null);
  }
  const body = (await res.json().catch(() => null)) as { data?: unknown; nextCursor?: unknown } | null;
  // A wrong-shaped body is a broken response, not "no tasks".
  if (!body || !Array.isArray(body.data)) throw new Error('task list malformed');
  return { data: body.data as AiOperatorTaskListItemDto[], nextCursor: typeof body.nextCursor === 'string' ? body.nextCursor : null };
}

/** `active`: false while the list is mounted behind another tab of the page, where it is not kept up to date. */
export default function OperatorTaskList({ active = true }: { active?: boolean }) {
  const { t } = useTranslation('aiOperator');
  const [stateParam, setStateFilter] = useHashParam('state');
  const stateFilter: AiOperatorTaskState | '' = AI_OPERATOR_TASK_STATES.find((state) => state === stateParam) ?? '';
  const [waitingParam, setWaiting] = useHashParam('waiting');
  const waiting: WaitingChoice | '' = WAITING_CHOICES.find((choice) => choice === waitingParam) ?? '';
  const [searchParam, setSearch] = useHashParam('q');
  // The box keeps the text as it was typed; the server is asked for it without the spaces around it.
  const searchText = searchable(searchParam);
  const search = searchText.trim();
  const [orgParam, setOrgFilter] = useHashParam('org');
  const orgFilter = useOrganizationFilter(orgParam ?? '');
  const filters = useMemo<TaskFilters>(
    () => ({ state: stateFilter, waiting, search, orgId: orgFilter }),
    [stateFilter, waiting, search, orgFilter],
  );
  const [tasks, setTasks] = useState<AiOperatorTaskListItemDto[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [status, setStatus] = useState<'loading' | 'error' | 'ready'>('loading');
  /** A 4xx refusal's own text, shown without a Retry that cannot change it. */
  const [refusal, setRefusal] = useState<string | null>(null);
  const [refusalStatus, setRefusalStatus] = useState<number | null>(null);
  const orgRefused = useOrganizationRefused(orgFilter, refusalStatus);
  const [moreStatus, setMoreStatus] = useState<'idle' | 'loading' | 'error'>('idle');
  // When the shown rows were read, and whether an update failed since.
  const [readAt, setReadAt] = useState<string | null>(null);
  const [refreshFailed, setRefreshFailed] = useState(false);
  const seq = useRef(0);
  const pages = useRef(1);
  const loadingMore = useRef(false);
  const refreshing = useRef(false);

  const loadFirst = useCallback(async () => {
    const mine = ++seq.current;
    setStatus('loading');
    // A next page still under way belongs to the list this one replaces.
    loadingMore.current = false;
    setMoreStatus('idle');
    try {
      const page = await fetchPage(null, filters);
      if (mine !== seq.current) return;
      setTasks(page.data);
      setCursor(page.nextCursor);
      pages.current = 1;
      setReadAt(new Date().toISOString());
      setRefreshFailed(false);
      setStatus('ready');
    } catch (err) {
      if (mine !== seq.current) return;
      console.error('[operator-task-list] load failed', err);
      setRefusal(err instanceof WorkflowsLoadError && !err.retryable ? err.serverMessage ?? t('taskList.loadFailed') : null);
      setRefusalStatus(err instanceof WorkflowsLoadError ? err.status : null);
      setStatus('error');
    }
  }, [filters]);

  const loadMore = useCallback(async () => {
    if (!cursor) return;
    // An update under way would answer for fewer pages than are shown.
    const mine = ++seq.current;
    loadingMore.current = true;
    setMoreStatus('loading');
    try {
      const page = await fetchPage(cursor, filters);
      if (mine !== seq.current) return;
      setTasks((prev) => [...prev, ...page.data.filter((p) => !prev.some((x) => x.id === p.id))]);
      setCursor(page.nextCursor);
      pages.current += 1;
      setMoreStatus('idle');
    } catch (err) {
      if (mine !== seq.current) return;
      console.error('[operator-task-list] next page failed', err);
      setMoreStatus('error');
    } finally {
      if (mine === seq.current) loadingMore.current = false;
    }
  }, [cursor, filters]);

  /** The pages shown, read again. The rows stay as they are when a read fails. */
  const refresh = useCallback(async () => {
    // One at a time: a slow update would otherwise be dropped at every tick.
    if (loadingMore.current || refreshing.current) return;
    refreshing.current = true;
    const mine = ++seq.current;
    try {
      const rows = new Map<string, AiOperatorTaskListItemDto>();
      let next: string | null = null;
      for (let n = 0; n < pages.current && (n === 0 || next); n += 1) {
        const page = await fetchPage(next, filters);
        if (mine !== seq.current) return;
        for (const row of page.data) rows.set(row.id, row);
        next = page.nextCursor;
      }
      setTasks([...rows.values()]);
      setCursor(next);
      setReadAt(new Date().toISOString());
      setRefreshFailed(false);
    } catch (err) {
      if (mine !== seq.current) return;
      console.error('[operator-task-list] update failed', err);
      setRefreshFailed(true);
    } finally {
      refreshing.current = false;
    }
  }, [filters]);

  useEffect(() => {
    void loadFirst();
    return () => { seq.current += 1; };
  }, [loadFirst]);

  const unfinished = status === 'ready' && tasks.some((task) => isTaskUnfinished(task.state));
  useEffect(() => {
    if (status !== 'ready' || !active) return undefined;
    const interval = setInterval(() => {
      if (document.visibilityState === 'visible') void refresh();
    }, unfinished ? TASK_REFRESH_MS : TASK_IDLE_REFRESH_MS);
    return () => clearInterval(interval);
  }, [status, unfinished, active, refresh]);

  const rows = () => {
    if (status === 'loading') {
      return <p data-testid="operator-task-list-loading" className="text-sm text-muted-foreground">{t('taskList.loading')}</p>;
    }
    if (status === 'error' && orgRefused) {
      return <OrganizationRefused onClear={() => setOrgFilter('')} testId="operator-task-list-org-refused" />;
    }
    if (status === 'error') {
      return (
        <div data-testid="operator-task-list-error" className="rounded-lg border border-destructive/40 bg-destructive/10 p-6 text-center">
          <p className="text-sm text-destructive">{refusal ?? t('taskList.loadFailed')}</p>
          {refusal === null && (
            <button
              type="button"
              data-testid="operator-task-list-retry"
              onClick={() => void loadFirst()}
              className="mt-3 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90"
            >
              {t('common:actions.retry')}
            </button>
          )}
        </div>
      );
    }
    if (tasks.length === 0 && Object.values(filters).some(Boolean)) {
      return (
        <NoMatchState
          object={t('common:stateParts.objects.tasks')}
          onClearFilters={() => { setStateFilter(''); setWaiting(''); setSearch(''); setOrgFilter(''); }}
          testId="operator-task-list-no-match"
        />
      );
    }
    if (tasks.length === 0) {
      return (
        <div data-testid="operator-task-list-empty" className="rounded-lg border p-6 text-sm text-muted-foreground">
          <p className="font-medium text-foreground">{t('taskList.empty')}</p>
          <p className="mt-1">{t('taskList.emptyHint')}</p>
        </div>
      );
    }

    return (
      <div className="space-y-3">
        <ul data-testid="operator-task-list" className="divide-y rounded-lg border">
          {tasks.map((task) => (
            <li key={task.id} data-testid={`operator-task-list-item-${task.id}`} className="px-4 py-2.5 text-sm hover:bg-muted/50">
              <div className="flex items-center gap-3">
                <span className="inline-flex shrink-0 items-center rounded-md border px-1.5 py-0.5 text-xs font-medium">
                  {taskStateLabel(t, task.state)}
                </span>
                <a
                  href={`/operator/tasks/${task.id}`}
                  data-testid={`operator-task-list-row-${task.id}`}
                  className="min-w-0 truncate font-medium hover:underline"
                >
                  {task.objective}
                </a>
                <span className="ml-auto shrink-0 text-xs text-muted-foreground">{formatDateTime(task.updatedAt)}</span>
              </div>
              <div className="mt-1 flex flex-wrap items-center gap-x-3 text-xs text-muted-foreground">
                {/* A task about a person has no device; its label is the person's name. */}
                {task.target.deviceId
                  ? <EntityLink kind="device" id={task.target.deviceId} name={task.target.label ?? t('common:labels.device')} tone="muted" />
                  : task.target.label && <span>{task.target.label}</span>}
                <OrgNameLink orgId={task.orgId} hideUnknown />
                <a href={taskAgentHref(task.agent.id)} className="underline underline-offset-4 decoration-border hover:decoration-current">
                  {task.agent.name}
                </a>
                {task.waitReason && isTaskUnfinished(task.state) && (
                  <span>{waitingForLabel(t, task.waitReason)}</span>
                )}
              </div>
            </li>
          ))}
        </ul>
        {cursor && (
          <div className="text-center">
            <button
              type="button"
              data-testid="operator-task-list-more"
              disabled={moreStatus === 'loading'}
              onClick={() => void loadMore()}
              className="rounded-md border px-3 py-1.5 text-sm hover:bg-muted disabled:opacity-50"
            >
              {t('taskList.loadMore')}
            </button>
            {moreStatus === 'error' && (
              <p role="alert" data-testid="operator-task-list-more-error" className="mt-1 text-xs text-destructive">
                {t('taskList.loadMoreFailed')}
              </p>
            )}
          </div>
        )}
      </div>
    );
  };

  // The filters stay in place while the list below it loads, fails or is empty.
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex h-10 w-full items-center rounded-md border bg-background px-3 focus-within:ring-2 focus-within:ring-ring sm:w-96">
          <SearchBox
            value={searchText}
            onChange={(text) => setSearch(searchable(text))}
            scope={t('taskList.search')}
            maxLength={OPERATOR_TASK_SEARCH_MAX}
            testId="operator-task-list-search"
          />
        </div>
        <FilterSelect
          label={t('operatorTaskDetail.state.label')}
          value={stateFilter}
          onChange={(e) => setStateFilter(e.target.value)}
          className="w-full sm:w-48"
          data-testid="operator-task-list-state"
        >
          <option value="">{t('taskList.allStates')}</option>
          {AI_OPERATOR_TASK_STATES.map((state) => <option key={state} value={state}>{taskStateLabel(t, state)}</option>)}
        </FilterSelect>
        <FilterSelect
          label={t('operatorTaskDetail.waitReason.label')}
          value={waiting}
          onChange={(e) => setWaiting(e.target.value)}
          className="w-full sm:w-64"
          data-testid="operator-task-list-waiting"
        >
          <option value="">{t('taskList.waitingAny')}</option>
          {WAITING_CHOICES.map((choice) => <option key={choice} value={choice}>{waitingChoiceLabel(t, choice)}</option>)}
        </FilterSelect>
        <OrganizationFilter value={orgFilter} onChange={setOrgFilter} className="w-full sm:w-56" testId="operator-task-list-org" />
      </div>
      <LinkOrganizationNotice orgId={orgParam ?? ''} onStay={() => setOrgFilter('')} testId="operator-task-list-link-org" />
      {status === 'ready' && refreshFailed && readAt && (
        <ReadFailed
          variant="warning"
          message={t('taskList.refreshFailed', { time: formatDateTime(readAt) })}
          onRetry={refresh}
          testId="operator-task-list-refresh-failed"
          retryTestId="operator-task-list-refresh-retry"
        />
      )}
      {rows()}
    </div>
  );
}
