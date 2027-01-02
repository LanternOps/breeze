import { useCallback, useEffect, useState } from 'react';
import { postScriptExecute, type ScriptExecuteResult, type ScriptRunTarget } from '@/lib/scriptExecute';
import { useTranslation } from 'react-i18next';
import { Play } from 'lucide-react';
import ExecutionHistory from './ExecutionHistory';
import ExecutionDetails from './ExecutionDetails';
import { isExecutionFinished } from './executionStatus';
import ScriptExecutionModal from './ScriptExecutionModal';
import { ScriptScope } from './ScriptScope';
import type { ScriptExecution } from './scriptRun';
import type { RunColumnId } from './scriptRunColumns';
import { arrangePage, EXECUTION_STATUS_FILTERS, LEGACY_RUN_SORTS, RUN_PERIODS, useRunsLook, type ExecutionStatusFilter, type RunsPeriod } from './scriptRunsLook';
import { useOpenRun } from './useOpenRun';
import { useRunSites } from './useRunSites';
import { useScriptRuns } from './useScriptRuns';
import { useStopRuns } from './useStopRuns';
import { followRun } from './followRun';
import type { Script } from './ScriptList';
import type { ScriptParameter } from './ScriptForm';
import { fetchWithAuth } from '../../stores/auth';
import { navigateTo } from '@/lib/navigation';
import { useListAddress } from '@/lib/listAddress';
import Breadcrumbs from '../layout/Breadcrumbs';
import { parseHashGrammar, writeHashKeys } from '@/lib/hashParams';
import { useHashState } from '@/lib/useHashState';
import { usePageHistory } from '@/lib/usePageHistory';
import { replaceUrl } from '@/lib/replaceUrl';
import { EmptyState } from '../shared/EmptyState';
import { FilterSelect } from '../shared/FilterSelect';
import { SearchBox } from '../shared/filter/SearchBox';
import type { ListToolbarApi } from '../shared/list';
import ReadFailed from '../shared/ReadFailed';
import { PageHeader } from '../shared/PageHeader';
import { RecordState } from '../shared/record';
import { loadErrorFromThrown, readBody, StateRegion, type LoadError } from '../shared/states';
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

const parseOpenRun = (hash: string): string | null => parseHashGrammar(hash, []).params.run?.[0] ?? null;
const readRun = (path: string) => fetchWithAuth(path);
/** The route gives no more than 100 at once. */
const PAGE_SIZES = [10, 25, 50, 100] as const;
const COLUMNS: RunColumnId[] = ['device', 'status', 'started', 'duration', 'exitCode'];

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
  const { can } = usePermissions();
  const canRun = can('scripts', 'execute'); // UX gate; the API enforces it
  usePageHistory();
  const home = useListAddress('scripts');
  const [script, setScript] = useState<ScriptWithDetails | null>(null);
  // The read of the script itself; what the page shows of it is `script`.
  const [scriptRead, setScriptRead] = useState<'loading' | 'ready' | LoadError>('loading');
  const { look, change, filterState } = useRunsLook();
  const [openRunGoesOn, setOpenRunGoesOn] = useState(false);
  const runs = useScriptRuns(scriptId, look.status, openRunGoesOn);
  const { rows, refresh, started } = runs;
  const stop = useStopRuns({ listOf: 'script', newest: rows, onStopped: refresh });

  // The open run is in the address too (`#run=…`), so its window can be linked to and survives a reload.
  const [runInHash, setRunInHash] = useHashState<string | null>(null, parseOpenRun);
  const writeOpenRun = (id: string | null) => {
    setRunInHash(id);
    const hash = writeHashKeys(window.location.hash, { run: id === null ? null : [id] }, []);
    replaceUrl(`${window.location.pathname}${window.location.search}${hash}`);
  };
  const details = useOpenRun({ linkedId: runInHash, rows, read: readRun, isOurs: (run) => run.scriptId === scriptId });
  // The open run counts while it waits for its device too: the window reads its output when it ends.
  const goesOn = details.run !== null && !isExecutionFinished(details.run.status);
  useEffect(() => { setOpenRunGoesOn(goesOn); }, [goesOn]);
  const handleViewDetails = (run: ScriptExecution) => {
    details.open(run);
    writeOpenRun(run.id);
  };
  const handleCloseDetails = () => {
    details.close();
    writeOpenRun(null);
  };

  // A list that was never read is read from the start by Retry.
  const [attempt, setAttempt] = useState(0);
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

  useEffect(() => {
    void fetchScript();
  }, [fetchScript]);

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
        started(false);
      }
      throw err;
    }
    const admittedTargets = admission.targets.filter(target => target.admission === 'admitted');
    if (admittedTargets.length > 0) {
      started(true);
      followRun(scriptId, target, admission);
    }
    return admission;
  };

  usePageItemName(script?.name);

  const scriptFailure = typeof scriptRead === 'object' ? scriptRead : null;
  // Runs that were read stay on screen without the script; with neither, the page is about the script.
  const neither = !script && !runs.hadRuns;

  const toolbar = ({ sort }: ListToolbarApi) => {
    // The server filters by every status but `cancelling`.
    const pageOnly = (look.query.trim() !== '' || look.period !== 'all' || Boolean(sort) || look.status === 'cancelling')
      && runs.total !== null && runs.total > rows.length;
    return (
      <>
        <SearchBox
          framed
          value={look.query}
          onChange={(query) => change({ query })}
          scope={t('executionHistory.searchPlaceholder')}
          wait={false}
          testId="script-runs-search"
        />
        <FilterSelect
          label={t('executionHistory.filters.statusLabel')}
          value={look.status}
          onChange={(event) => change({ status: event.target.value as ExecutionStatusFilter })}
          className="w-full sm:w-36"
        >
          {EXECUTION_STATUS_FILTERS.map((status) => (
            <option key={status} value={status}>
              {status === 'all' ? t('executionHistory.filters.allStatus') : t(/* i18n-dynamic */ `executionHistory.status.${status}`)}
            </option>
          ))}
        </FilterSelect>
        <FilterSelect
          label={t('executionHistory.filters.dateLabel')}
          value={look.period}
          onChange={(event) => change({ period: event.target.value as RunsPeriod })}
          className="w-full sm:w-36"
        >
          {RUN_PERIODS.map((period) => <option key={period} value={period}>{periodLabels[period]}</option>)}
        </FilterSelect>
        {pageOnly && (
          <p role="status" data-testid="script-runs-page-only" className="order-last basis-full text-sm text-muted-foreground">
            {t('executionHistory.pageOnly.note', { shown: arrangePage(rows, look, null).length, count: rows.length })}
          </p>
        )}
      </>
    );
  };
  const periodLabels: Record<RunsPeriod, string> = {
    all: t('executionHistory.filters.allTime'),
    hour: t('executionHistory.filters.lastHour'),
    day: t('executionHistory.filters.lastDay'),
    week: t('executionHistory.filters.lastWeek'),
    month: t('executionHistory.filters.lastMonth'),
  };

  return (
    <div className="space-y-6">
      {neither ? (
        <RecordState
          id={scriptId}
          object={t('scriptEditPage.object')}
          home={{ href: home, label: t('scriptExecutionsPage.actions.backToScripts') }}
          copy={{ errorTitle: t('scriptExecutionsPage.errors.fetchScript') }}
          status={scriptRead}
          onRetry={scriptFailure?.kind === 'forbidden' ? undefined : () => {
            setScriptRead('loading');
            void fetchScript();
            setAttempt((n) => n + 1);
          }}
          testId="script"
        />
      ) : (
      <>
      <Breadcrumbs items={[
        { label: t('scriptExecutionsPage.breadcrumb.scripts'), href: home },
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
      {details.linkFailed && (
        <ReadFailed
          variant="warning"
          message={t('scriptExecutionsPage.errors.openRun')}
          onRetry={details.openLinkAgain}
          testId="script-run-unread"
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
              <p className="text-sm font-medium">{script.category || t('scriptForm.noCategory')}</p>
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

      </>
      )}

      {/* The list reads from the start, so the runs are asked for beside the script; it shows once there is something to show. */}
      <div hidden={neither}>
        <ExecutionHistory
          key={attempt}
          listOf="script"
          listId="script-runs"
          rows={rows}
          columns={COLUMNS}
          pageSizes={PAGE_SIZES}
          source={runs.source}
          sourceKey={runs.sourceKey}
          refreshToken={runs.refreshToken}
          selectionKey={runs.shownPath}
          filterState={filterState}
          legacySortKeys={LEGACY_RUN_SORTS}
          sortsPageOnly
          arrangeRows={(page, sort) => arrangePage(page, look, sort)}
          nothingDrawn={(
            <EmptyState
              size="sm"
              title={runs.total !== null && runs.total > rows.length ? t('executionHistory.pageOnly.empty') : t('executionHistory.empty')}
              action={(
                <button type="button" onClick={filterState.clearFilters} className="h-9 rounded-md border px-3 text-sm font-medium hover:bg-muted">
                  {t('common:list.states.clearFilters')}
                </button>
              )}
              testId="script-runs-empty"
            />
          )}
          states={{ empty: <EmptyState title={t('executionHistory.noneYet')} testId="script-runs-none" /> }}
          toolbar={toolbar}
          stop={stop}
          onViewDetails={handleViewDetails}
          onRunAgain={canRun && script ? handleRunAgain : undefined}
          testId="script-runs"
        />
      </div>

      {details.run && (
        <ExecutionDetails
          execution={details.run}
          onClose={handleCloseDetails}
          onRunAgain={canRun && script ? handleRunAgain : undefined}
          onStop={canRun ? (run) => stop.ask([run], 'one') : undefined}
          record={details.record}
          onReadAgain={details.readAgain}
          mayBeOld={details.mayBeOld}
        />
      )}
      {stop.question}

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
