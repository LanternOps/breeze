import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { postScriptExecute, type ScriptExecuteResult, type ScriptRunTarget } from '@/lib/scriptExecute';
import { useTranslation } from 'react-i18next';
import { Play } from 'lucide-react';
import ExecutionHistory, { EXECUTION_STATUS_FILTERS, type ExecutionStatusFilter, type ScriptExecution } from './ExecutionHistory';
import ExecutionDetails, { type ExecutionOutputState } from './ExecutionDetails';
import { FINISHED_STATUSES, isExecutionFinished } from './executionStatus';
import ScriptExecutionModal from './ScriptExecutionModal';
import { ScriptScope } from './ScriptScope';
import { useRunSites } from './useRunSites';
import { followRun } from './followRun';
import type { Script } from './ScriptList';
import type { ScriptParameter } from './ScriptForm';
import { fetchWithAuth, getAmbientOrgId } from '../../stores/auth';
import { navigateTo } from '@/lib/navigation';
import Breadcrumbs from '../layout/Breadcrumbs';
import { asList } from '@/lib/asList';
import { parseHashGrammar, writeHashKeys } from '@/lib/hashParams';
import { useHashState } from '@/lib/useHashState';
import { replaceUrl } from '@/lib/replaceUrl';
import { LIST_PAGE_SIZES, type ExecutionStatus, type ListPageSize } from '@breeze/shared';
import ReadFailed from '../shared/ReadFailed';
import { PageHeader } from '../shared/PageHeader';
import { RecordState } from '../shared/record';
import { showToast } from '../shared/Toast';
import { LoadErrorState, loadErrorFromThrown, LoadingState, readBody, StateRegion, type LoadError } from '../shared/states';
import { handleActionError } from '@/lib/runAction';
import { requestScriptExecutionCancel, requestScriptExecutionCancels } from '@/lib/cancelScriptExecution';
import { usePermissions } from '@/lib/permissions';
import { UnknownOutcomeError } from '@/lib/unknownOutcome';
// Initializes the shared i18next singleton. Islands hydrate independently, so
// an island that hydrates before whichever other island happens to pull i18n in
// would otherwise render raw keys (and mismatch the SSR markup).
import '../../lib/i18n';
import { usePageItemName } from '../layout/usePageItemName';

type ScriptExecutionsPageProps = {
  scriptId: string;
};

type ScriptWithDetails = Script & {
  parameters?: ScriptParameter[];
  content?: string;
};

// #4767 — mirrors the ScriptTestRunner.tsx poll cadence. While any execution
// is `running` or `cancelling` the list can go stale (a stop resolving, or a
// run simply finishing) with nothing else on this page to re-trigger a fetch.
const POLL_INTERVAL_MS = 2000;
// While every unfinished run waits for its device (offline, or not picked up
// yet) nothing changes soon, so the list is only looked at now and then.
const WAITING_POLL_INTERVAL_MS = 30_000;
// After a start without an answer: the server can still be at work on it, and
// the runs only show once it is done. So the list is followed for a while.
const NOT_KNOWN_POLL_INTERVAL_MS = 10_000;
const NOT_KNOWN_FOLLOW_MS = 2 * 60_000;

/** The part of the runs on screen. It lives in the hash: `#page=2&status=failed`. */
type RunsView = { page: number; pageSize: ListPageSize; status: ExecutionStatusFilter };
const FIRST_RUNS: RunsView = { page: 1, pageSize: 50, status: 'all' };
const NO_RUNS: ScriptExecution[] = [];

function parseRunsView(hash: string): RunsView {
  const { params } = parseHashGrammar(hash, []);
  const page = Number(params.page?.[0]);
  return {
    page: Number.isInteger(page) && page > 0 ? page : FIRST_RUNS.page,
    pageSize: LIST_PAGE_SIZES.find((size) => String(size) === params.size?.[0] && size <= 100) ?? FIRST_RUNS.pageSize,
    status: EXECUTION_STATUS_FILTERS.find((status) => status === params.status?.[0]) ?? FIRST_RUNS.status,
  };
}

const parseOpenRun = (hash: string): string | null => parseHashGrammar(hash, []).params.run?.[0] ?? null;

/** What the server is asked for. It does not take `cancelling`: that filter looks only at the page. */
function runsPath(scriptId: string, { page, pageSize, status }: RunsView): string {
  const filter = status === 'all' || status === 'cancelling' ? '' : `&status=${status}`;
  return `/scripts/${scriptId}/executions?page=${page}&limit=${pageSize}${filter}`;
}

/**
 * Can a run of the script still change? The route filters by every status but
 * `cancelling`, so the open runs are all runs less the finished ones. "All" is
 * counted last: a run that starts or ends in between then counts as open. A
 * count that cannot be read says nothing, and the page goes on reading.
 */
async function hasOpenRuns(scriptId: string): Promise<boolean> {
  const count = async (status?: string): Promise<number> => {
    const response = await fetchWithAuth(`/scripts/${scriptId}/executions?page=1&limit=1${status ? `&status=${status}` : ''}`);
    const total = response.ok ? (await response.json())?.pagination?.total : undefined;
    if (typeof total !== 'number') throw new Error(`counting the runs answered ${response.status}`);
    return total;
  };
  try {
    const finished = await Promise.all(FINISHED_STATUSES.map(count));
    return (await count()) > finished.reduce((sum, n) => sum + n, 0);
  } catch (err) {
    console.warn('[ScriptExecutionsPage] could not count the open runs', err);
    return true;
  }
}

/** Another script is another page: nothing of the one before stays. */
export default function ScriptExecutionsPage({ scriptId }: ScriptExecutionsPageProps) {
  const { t } = useTranslation('scripts');
  return (
    <StateRegion key={scriptId} label={t('scriptExecutionsPage.title')}>
      <ScriptExecutions scriptId={scriptId} />
    </StateRegion>
  );
}

function ScriptExecutions({ scriptId }: ScriptExecutionsPageProps) {
  const { t } = useTranslation('scripts');
  const { permissions, can } = usePermissions();
  const canRun = can('scripts', 'execute'); // UX gate; the API enforces it
  const [script, setScript] = useState<ScriptWithDetails | null>(null);
  const [view, setView] = useHashState<RunsView>(FIRST_RUNS, parseRunsView);
  const changeView = (next: RunsView) => {
    setView(next);
    const hash = writeHashKeys(window.location.hash, {
      page: next.page === FIRST_RUNS.page ? null : [String(next.page)],
      size: next.pageSize === FIRST_RUNS.pageSize ? null : [String(next.pageSize)],
      status: next.status === FIRST_RUNS.status ? null : [next.status],
    }, []);
    replaceUrl(`${window.location.pathname}${window.location.search}${hash}`);
  };
  const path = runsPath(scriptId, view);
  // The page and filter on screen now: an answer for another one is for nobody.
  const pathRef = useRef(path);
  pathRef.current = path;
  const viewRef = useRef(view);
  viewRef.current = view;
  const [runs, setRuns] = useState<{ path: string; status: ExecutionStatusFilter; pageSize: number; rows: ScriptExecution[]; total: number } | null>(null);
  const known = runs?.path === path;
  const executions = known ? runs.rows : NO_RUNS;
  // While another page of the same runs is read, their count stays.
  const total = runs && (known || (runs.status === view.status && runs.pageSize === view.pageSize)) ? runs.total : null;
  // This page is gone, and the pager steps back to the last one.
  const pastEnd = known && runs.total > 0 && view.page > Math.ceil(runs.total / view.pageSize);
  // The read of the script itself; what the page shows of it is `script`.
  const [scriptRead, setScriptRead] = useState<'loading' | 'ready' | LoadError>('loading');
  // Once runs were read, their filter and pager stay in reach, also when a page of them is empty or fails.
  const [hadRuns, setHadRuns] = useState(false);
  const [listFailure, setListFailure] = useState<{ path: string; error: LoadError } | null>(null);
  const listError = listFailure?.path === path ? listFailure.error : null;
  const [selectedExecution, setSelectedExecution] = useState<ScriptExecution | null>(null);
  // The open run is in the address too (`#run=…`), so its window can be linked to and survives a reload.
  const [runInHash, setRunInHash] = useHashState<string | null>(null, parseOpenRun);
  const [linkFailed, setLinkFailed] = useState(false);
  // The read of the opened run's full record. `ended`: the record was read
  // after the run ended, so its output is complete.
  const [detailRead, setDetailRead] = useState<{ id: string; state: ExecutionOutputState; ended: boolean } | null>(null);
  const detailReadSeq = useRef(0);
  const [showExecuteModal, setShowExecuteModal] = useState(false);
  const runSites = useRunSites(showExecuteModal ? script : null);
  // #4885 "Run again" — carries the clicked execution's device + parameters
  // into the next open of the execute modal. Cleared on close so a later
  // "Run Script" from the toolbar (not tied to any past execution) opens
  // blank again.
  const [runAgainSeed, setRunAgainSeed] = useState<{
    deviceIds: string[];
    parameters: Record<string, string | number | boolean>;
  } | null>(null);

  const fetchScript = useCallback(async () => {
    try {
      const response = await fetchWithAuth(`/scripts/${scriptId}`);
      if (response.status === 401) {
        void navigateTo('/login', { replace: true });
        return;
      }
      const data = await readBody<any>(response);
      setScript(data.script ?? data);
      setScriptRead('ready');
    } catch (err) {
      const failure = loadErrorFromThrown(err);
      if (failure) setScriptRead(failure); // none: the session ended, and the auth redirect handles it
    }
  }, [scriptId]);

  // Reads can overlap (the poll, a Stop, a tab that comes back) and answer in another order.
  // `failed` is the one whose error is on screen (0 is none): it goes when a newer one answers.
  const listSeq = useRef({ asked: 0, shown: 0, failed: 0 });
  // The list on screen is from an older read than the newest one: the polling goes on.
  const [listBehind, setListBehind] = useState(false);
  /** True when the list on screen is the one that this read brought. */
  const fetchExecutions = useCallback(async (): Promise<boolean> => {
    const mine = ++listSeq.current.asked;
    const asked = pathRef.current;
    try {
      const response = await fetchWithAuth(asked);
      if (response.status === 401) {
        void navigateTo('/login', { replace: true });
        return false;
      }
      const data = await readBody<unknown>(response);
      const { data: rows, executions: named } = (data ?? {}) as { data?: unknown; executions?: unknown };
      if (![data, rows, named].some(Array.isArray)) throw new Error('The runs came without a list');
      const list = asList(data, 'executions') as ScriptExecution[];
      if (asked !== pathRef.current || mine < listSeq.current.shown) return false;
      listSeq.current.shown = mine;
      setListBehind(mine !== listSeq.current.asked);
      if (listSeq.current.failed > 0 && listSeq.current.failed < mine) {
        listSeq.current.failed = 0;
        setListFailure(null);
      }
      const counted = (data as { pagination?: { total?: unknown } } | null)?.pagination?.total;
      if (list.length > 0) setHadRuns(true);
      const { status, pageSize } = viewRef.current;
      setRuns({ path: asked, status, pageSize, rows: list, total: typeof counted === 'number' ? counted : list.length });
      // #4767 review: the details modal holds its own snapshot
      // (selectedExecution), so without this a Stop/Force-stop clicked from
      // INSIDE the modal never reflects back into it — the header would keep
      // reading "Running" and stay clickable after a successful cancel,
      // inviting a second request that only ever gets a 409.
      setSelectedExecution((prev) => {
        if (!prev) return prev;
        const updated = list.find((e) => e.id === prev.id);
        return updated ? { ...prev, ...updated } : prev;
      });
      return true;
    } catch (err) {
      if (asked !== pathRef.current || mine < listSeq.current.shown) return false;
      const error = loadErrorFromThrown(err);
      if (!error) return false;
      listSeq.current.failed = mine;
      setListFailure({ path: asked, error });
      // The runs on screen stay under a notice, unless the person may no longer see them.
      if (error.kind === 'forbidden') setRuns(null);
      return false;
    }
  }, []);
  /** Retry in the place of the list: the failure gives way to the loading state. */
  const retryList = () => {
    listSeq.current.failed = 0;
    setListFailure(null);
    void fetchExecutions();
  };

  useEffect(() => {
    fetchScript();
  }, [fetchScript]);
  useEffect(() => { void fetchExecutions(); }, [fetchExecutions, path]);

  // #4767 — poll while a Stop is in flight (or a run is simply still going) so
  // "Stopping…" doesn't freeze forever once the device (or the reaper) settles
  // it. Keyed on a boolean rather than the executions array itself so the
  // interval isn't torn down and recreated on every poll tick.
  // The run in the details window counts while it waits for its device too: the
  // window reads its output when it ends.
  const selectedId = selectedExecution?.id;
  const selectedFinished = selectedExecution !== null && isExecutionFinished(selectedExecution.status);
  const selectedUnfinished = selectedExecution !== null && !selectedFinished;
  const hasActiveExecutions = useMemo(
    () => selectedUnfinished
      || executions.some((execution) => execution.status === 'running' || execution.status === 'cancelling'),
    [executions, selectedUnfinished],
  );
  const hasWaitingExecutions = useMemo(
    () => executions.some((execution) => execution.status === 'queued' || execution.status === 'pending'),
    [executions],
  );
  // With a status chosen the rows do not say whether other runs go on. Until it
  // is known that none does, one can still end in the chosen status.
  const byStatus = view.status !== 'all' && view.status !== 'cancelling';
  const [othersOpen, setOthersOpen] = useState(true);
  useEffect(() => { setOthersOpen(true); }, [path]);
  // The number of the last start whose outcome is not known, while the list is followed for it.
  const [startNotKnown, setStartNotKnown] = useState<number | null>(null);
  useEffect(() => {
    if (startNotKnown === null) return;
    const timer = setTimeout(() => setStartNotKnown(null), NOT_KNOWN_FOLLOW_MS);
    return () => clearTimeout(timer);
  }, [startNotKnown]);
  const pollInterval = hasActiveExecutions || (listBehind && !hasWaitingExecutions)
    ? POLL_INTERVAL_MS
    : startNotKnown !== null ? NOT_KNOWN_POLL_INTERVAL_MS
    : hasWaitingExecutions || (byStatus && othersOpen) ? WAITING_POLL_INTERVAL_MS : null;
  // Goes up when a run is started here: a count from before knows nothing of it.
  const startedHere = useRef(0);
  const poll = useCallback(async () => {
    if (pollInterval !== WAITING_POLL_INTERVAL_MS || !byStatus) {
      await fetchExecutions();
      return;
    }
    const startedBefore = startedHere.current;
    const asked = pathRef.current;
    const open = await hasOpenRuns(scriptId);
    // Another page or filter by now: it reads for itself.
    if (asked !== pathRef.current) return;
    // The list is read after the question, so it has the run that ended last.
    const read = await fetchExecutions();
    if (read && asked === pathRef.current && startedBefore === startedHere.current) setOthersOpen(open);
  }, [byStatus, fetchExecutions, pollInterval, scriptId]);
  // Nobody reads a hidden tab: it asks nothing, and reads at once when it is back.
  useEffect(() => {
    if (pollInterval === null) return;
    let timer: ReturnType<typeof setInterval> | undefined;
    const start = () => {
      clearInterval(timer);
      timer = document.hidden ? undefined : setInterval(() => void poll(), pollInterval);
    };
    const onVisibilityChange = () => {
      if (!document.hidden) void fetchExecutions();
      start();
    };
    start();
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [pollInterval, poll, fetchExecutions]);

  const handleCancel = useCallback(async (execution: ScriptExecution, graceSeconds: number) => {
    try {
      await requestScriptExecutionCancel({
        executionId: execution.id,
        graceSeconds,
        errorFallback: t('executionHistory.errors.cancelFailed'),
        noLongerCancellableMessage: t('executionHistory.errors.noLongerCancellable'),
        onUnauthorized: () => void navigateTo('/login', { replace: true }),
      });
      await fetchExecutions();
    } catch (err) {
      handleActionError(err, t('executionHistory.errors.cancelFailed'));
    }
  }, [t, fetchExecutions]);

  const onPage = useRef(true);
  useEffect(() => {
    onPage.current = true;
    return () => { onPage.current = false; };
  }, []);
  const handleCancelMany = useCallback(async (
    toStop: ScriptExecution[], graceSeconds: number, statusNow: (id: string) => ExecutionStatus | undefined,
  ) => {
    // The page can be left before the last request: they all go out for the organization that the question was asked in.
    const orgId = getAmbientOrgId();
    const result = await requestScriptExecutionCancels(toStop.map((run) => run.id), {
      graceSeconds,
      orgId,
      statusNow,
      errorFallback: t('executionHistory.errors.cancelFailed'),
      deviceFailedMessage: t('executionHistory.status.cancelFailed'),
      noLongerCancellableMessage: t('executionHistory.errors.noLongerCancellable'),
      onUnauthorized: () => void navigateTo('/login', { replace: true }),
    });
    if (result.unauthorized) return;
    const parts = [
      result.asked > 0 && t('executionHistory.stopMany.asked', { count: result.asked }),
      result.stopped > 0 && t('executionHistory.stopMany.stopped', { count: result.stopped }),
      result.alreadyStopping > 0 && t('executionHistory.stopMany.alreadyStopping', { count: result.alreadyStopping }),
      result.ended > 0 && t('executionHistory.stopMany.ended', { count: result.ended }),
      result.unconfirmed > 0 && t('executionHistory.stopMany.unconfirmed', { count: result.unconfirmed }),
      result.failed > 0 && t('executionHistory.stopMany.failed', { count: result.failed, reason: result.reasons.join('; ') }),
      result.noAnswer > 0 && t('executionHistory.stopMany.noAnswer', { count: result.noAnswer }),
    ].filter(Boolean).join(' ');
    // It can be read on another page by now, so it says which script it is about.
    const message = t('executionHistory.stopMany.result', {
      script: toStop[0]?.scriptName ?? t('scriptExecutionsPage.breadcrumb.script'),
      result: parts,
    });
    const onTheWay = result.asked + result.stopped + result.alreadyStopping;
    const notStopped = result.unconfirmed + result.failed + result.noAnswer;
    showToast({ type: result.ended + notStopped === 0 ? 'success' : onTheWay + result.ended === 0 ? 'error' : 'warning', message });
    if (onPage.current) await fetchExecutions();
  }, [t, fetchExecutions]);

  // The list omits stdout/stderr to keep its payload small, so the details
  // window reads the full record itself. A background read leaves what the
  // window shows alone until it has an answer.
  const readDetails = useCallback(async (id: string, background = false) => {
    const mine = ++detailReadSeq.current;
    if (!background) setDetailRead({ id, state: 'loading', ended: false });
    try {
      const response = await fetchWithAuth(`/scripts/executions/${id}`);
      if (response.status === 401) {
        void navigateTo('/login', { replace: true });
        return;
      }
      if (!response.ok) throw new Error(`details read answered ${response.status}`);
      const detail = (await response.json()) as ScriptExecution;
      if (mine !== detailReadSeq.current) return;
      setSelectedExecution((prev) => (prev && prev.id === id ? { ...prev, ...detail } : prev));
      setDetailRead({ id, state: 'ready', ended: isExecutionFinished(detail.status) });
    } catch (err) {
      if (mine !== detailReadSeq.current) return;
      console.warn('[ScriptExecutionsPage] could not read the details of a run', err);
      if (!background) setDetailRead({ id, state: 'error', ended: false });
    }
  }, []);

  // Read when the window opens, and again when a run that was still going ends.
  // A read that already saw the run ended is not repeated.
  const completeRecordId = detailRead?.ended ? detailRead.id : undefined;
  const completeRecordIdRef = useRef(completeRecordId);
  completeRecordIdRef.current = completeRecordId;
  useEffect(() => {
    if (!selectedId) return;
    if (selectedFinished && completeRecordIdRef.current === selectedId) return;
    void readDetails(selectedId);
  }, [selectedId, selectedFinished, readDetails]);

  // The list holds one page. Once newer runs have pushed the open run off it, its own record is the one place that says that it ended.
  useEffect(() => {
    if (!selectedId || !selectedUnfinished || executions.some((execution) => execution.id === selectedId)) return;
    void readDetails(selectedId, true);
  }, [executions, selectedId, selectedUnfinished, readDetails]);

  // Between the end of a run and its second read the output is not known yet.
  const outputState: ExecutionOutputState =
    !detailRead || detailRead.id !== selectedId || (detailRead.state === 'ready' && selectedFinished && !detailRead.ended)
      ? 'loading'
      : detailRead.state;

  const writeOpenRun = (id: string | null) => {
    setLinkFailed(false);
    setRunInHash(id);
    const hash = writeHashKeys(window.location.hash, { run: id === null ? null : [id] }, []);
    replaceUrl(`${window.location.pathname}${window.location.search}${hash}`);
  };

  const handleViewDetails = (execution: ScriptExecution) => {
    setSelectedExecution(execution);
    writeOpenRun(execution.id);
  };

  const closeDetails = useCallback(() => {
    detailReadSeq.current += 1; // an answer still under way is for nobody
    setDetailRead(null);
    setSelectedExecution(null);
  }, []);

  const handleCloseDetails = () => {
    closeDetails();
    writeOpenRun(null);
  };

  // A link to a run: it can be on any page of the list, so its own record is read.
  const openLinkedRun = useCallback(async (id: string) => {
    const mine = ++detailReadSeq.current;
    setLinkFailed(false);
    try {
      const response = await fetchWithAuth(`/scripts/executions/${encodeURIComponent(id)}`);
      if (response.status === 401) {
        void navigateTo('/login', { replace: true });
        return;
      }
      const detail = await readBody<ScriptExecution>(response);
      if (detail.scriptId !== scriptId) throw new Error('The run is of another script');
      if (mine !== detailReadSeq.current) return;
      setSelectedExecution(detail);
      setDetailRead({ id, state: 'ready', ended: isExecutionFinished(detail.status) });
    } catch (err) {
      if (mine !== detailReadSeq.current) return;
      console.warn('[ScriptExecutionsPage] could not open the run of the link', err);
      setLinkFailed(true);
    }
  }, [scriptId]);

  const selectedIdRef = useRef(selectedId);
  selectedIdRef.current = selectedId;
  useEffect(() => {
    if (runInHash === (selectedIdRef.current ?? null)) return;
    closeDetails();
    if (runInHash === null) setLinkFailed(false);
    else void openLinkedRun(runInHash);
  }, [runInHash, closeDetails, openLinkedRun]);

  // #4885 — re-open the execute flow pre-filled with this execution's device
  // and the runtime parameters it was submitted with, instead of the operator
  // re-picking both from scratch.
  const handleRunAgain = (execution: ScriptExecution) => {
    handleCloseDetails();
    setRunAgainSeed({
      deviceIds: [execution.deviceId],
      parameters: execution.parameters ?? {}
    });
    setShowExecuteModal(true);
  };

  const handleCloseExecuteModal = () => {
    setShowExecuteModal(false);
    setRunAgainSeed(null);
  };

  const handleExecute = async (
    _scriptId: string,
    target: ScriptRunTarget,
    parameters: Record<string, string | number | boolean>,
    runAs: 'system' | 'user'
  ): Promise<ScriptExecuteResult> => {
    // Failures throw an ActionError (toast suppressed) to ScriptExecutionModal,
    // which renders them, or the per-target admission result, inline.
    let admission: ScriptExecuteResult;
    try {
      admission = await postScriptExecute(
        scriptId,
        target,
        parameters,
        runAs,
        t('scriptExecutionsPage.errors.execute'),
      );
    } catch (err) {
      // The script may have started: the list says whether it did.
      if (err instanceof UnknownOutcomeError) {
        startedHere.current += 1;
        setStartNotKnown(startedHere.current);
        setOthersOpen(true);
        void fetchExecutions();
      }
      throw err;
    }
    const admittedTargets = admission.targets.filter(target => target.admission === 'admitted');
    if (admittedTargets.length > 0) {
      startedHere.current += 1;
      setOthersOpen(true);
      await fetchExecutions();
      followRun(scriptId, target, admission);
    }
    return admission;
  };

  usePageItemName(script?.name);

  const scriptFailure = typeof scriptRead === 'object' ? scriptRead : null;
  // Runs that were read stay on screen without the script; with neither, the page is about the script.
  if (!script && !hadRuns) {
    return (
      <RecordState
        id={scriptId}
        object={t('scriptEditPage.object')}
        home={{ href: '/scripts', label: t('scriptExecutionsPage.actions.backToScripts') }}
        copy={{ errorTitle: t('scriptExecutionsPage.errors.fetchScript') }}
        status={scriptRead}
        onRetry={scriptFailure?.kind === 'forbidden' ? undefined : () => {
          setScriptRead('loading');
          void fetchScript();
          if (listError) retryList();
        }}
        testId="script"
      />
    );
  }

  return (
    <div className="space-y-6">
      <Breadcrumbs items={[
        { label: t('scriptExecutionsPage.breadcrumb.scripts'), href: '/scripts' },
        { label: script?.name || t('scriptExecutionsPage.breadcrumb.script'), href: `/scripts/${scriptId}` },
        { label: t('scriptExecutionsPage.breadcrumb.executions') }
      ]} />
      <PageHeader
        title={t('scriptExecutionsPage.title')}
        badge={script && <ScriptScope orgId={script.orgId ?? null} partnerId={script.partnerId ?? null} isSystem={script.isSystem ?? false} />}
        description={script?.name || (scriptRead === 'loading' ? t('common:states.loading') : undefined)}
        actions={script && canRun && (
          <button
            type="button"
            onClick={() => { setRunAgainSeed(null); setShowExecuteModal(true); }}
            className="inline-flex h-10 items-center justify-center gap-2 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground transition hover:bg-primary/90"
          >
            <Play className="h-4 w-4" />
            {t('scriptExecutionsPage.actions.runScript')}
          </button>
        )}
      />

      {scriptFailure && !script && (scriptFailure.retryable ? (
        <ReadFailed
          variant="warning"
          message={t('scriptExecutionsPage.errors.fetchScript')}
          onRetry={fetchScript}
          testId="script-unread"
        />
      ) : (
        <p role="alert" className="text-sm text-muted-foreground" data-testid="script-unread">
          {t('scriptExecutionsPage.errors.fetchScript')}
          {scriptFailure.kind === 'forbidden' && <>. {t('common:shared.accessDenied.message')}</>}
        </p>
      ))}
      {linkFailed && runInHash && (
        <ReadFailed
          variant="warning"
          message={t('scriptExecutionsPage.errors.openRun')}
          onRetry={() => openLinkedRun(runInHash)}
          testId="script-run-unread"
        />
      )}
      {listError && known && (
        <ReadFailed
          variant="warning"
          message={t('scriptExecutionsPage.errors.fetchExecutions')}
          onRetry={fetchExecutions}
          testId="script-runs-stale"
        />
      )}

      {script && (
        <div className="rounded-md border bg-muted/20 p-4">
          <div className="grid gap-4 sm:grid-cols-4">
            <div>
              <p className="text-xs font-medium text-muted-foreground">{t('scriptExecutionsPage.fields.language')}</p>
              <p className="text-sm font-medium capitalize">{t(/* i18n-dynamic */ `scriptExecutionsPage.languages.${script.language}`)}</p>
            </div>
            <div>
              <p className="text-xs font-medium text-muted-foreground">{t('scriptExecutionsPage.fields.category')}</p>
              <p className="text-sm font-medium">{script.category}</p>
            </div>
            <div>
              <p className="text-xs font-medium text-muted-foreground">{t('scriptExecutionsPage.fields.targetOs')}</p>
              <p className="text-sm font-medium">{script.osTypes.map(os => t(/* i18n-dynamic */ `scriptExecutionsPage.os.${os}`)).join(', ')}</p>
            </div>
            <div>
              <p className="text-xs font-medium text-muted-foreground">{t('common:labels.status')}</p>
              <p className="text-sm font-medium capitalize">{t(/* i18n-dynamic */ `scriptExecutionsPage.status.${script.status ?? 'active'}`)}</p>
            </div>
          </div>
          {script.description && (
            <p className="mt-3 text-sm text-muted-foreground">{script.description}</p>
          )}
        </div>
      )}

      <ExecutionHistory
        executions={executions}
        onViewDetails={handleViewDetails}
        onCancel={handleCancel}
        onCancelMany={handleCancelMany}
        onRunAgain={canRun && script ? handleRunAgain : undefined}
        permissions={permissions}
        showScriptName={false}
        page={view.page}
        pageSize={view.pageSize}
        total={total}
        status={view.status}
        onPageChange={(page) => changeView({ ...view, page })}
        onPageSizeChange={(pageSize) => changeView({ ...view, page: 1, pageSize })}
        onStatusChange={(status) => changeView({ ...view, page: 1, status })}
        insteadOfRows={known && !pastEnd ? undefined : listError ? (
          <LoadErrorState error={listError} onRetry={retryList} title={t('scriptExecutionsPage.errors.fetchExecutions')} testId="script-runs-failed" />
        ) : (
          <LoadingState layout="rows" columns={6} label={t('scriptExecutionsPage.loading')} testId="script-runs-loading" />
        )}
      />

      {/* Execution Details Modal */}
      {selectedExecution && (
        <ExecutionDetails
          execution={selectedExecution}
          isOpen={true}
          onClose={handleCloseDetails}
          onRunAgain={canRun && script ? handleRunAgain : undefined}
          onCancel={handleCancel}
          permissions={permissions}
          outputState={outputState}
          onRetryOutput={() => void readDetails(selectedExecution.id)}
        />
      )}

      {/* Execute Modal */}
      {showExecuteModal && script && (
        <ScriptExecutionModal
          script={script}
          {...runSites}
          isOpen={true}
          onClose={handleCloseExecuteModal}
          onExecute={handleExecute}
          initialDeviceIds={runAgainSeed?.deviceIds}
          initialParameters={runAgainSeed?.parameters}
        />
      )}
    </div>
  );
}
