import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { ArrowLeft } from 'lucide-react';
import { useHashState } from '@/lib/useHashState';
import { usePageHistory } from '@/lib/usePageHistory';
import { useJwtClaims } from '../../lib/authScope';
import SetupStepper from '../setup/SetupStepper';
import { useTicketImportAccess } from './importAccess';
import {
  DEFAULT_IMPORT_HASH,
  IMPORT_STEPS,
  formatImportHash,
  parseImportHash,
  type ImportHash,
  type ImportStep,
} from './ticketImportHash';
import {
  ImportReadError,
  isRunActive,
  readImport,
  windowsOfSource,
  type ImportModule,
  type ImportRun,
  type ImportSource,
  type ImportSourceDetail,
  type MigrationWindow,
  type Preflight,
  type ConnectReport,
} from './ticketImportApi';
import ConnectStep from './ConnectStep';
import PreflightStep, { connectWarningText } from './PreflightStep';
import MappingsStep from './MappingsStep';
import RunStep from './RunStep';
import WindowStep from './WindowStep';
import CloseStep from './CloseStep';
import MigrationWindowList from './MigrationWindows';
import { UnsavedFormsContext, useUnsavedForms } from '../settings/unsavedForms';
import { PageHeader } from '../shared/PageHeader';
import { StateRegion } from '../shared/states/StateRegion';
import { loadErrorFromThrown, type LoadError } from '../shared/states/loadError';
import { ImportReadFailed, Notice, Panel, buttonPrimary, buttonSecondary } from './importUi';
import { usePartnerOrgs } from './usePartnerOrgs';

/**
 * /tickets/import (#8313 W6; spec 2026-10-19 §5.11): the wizard that drives
 * the ticket import API end to end, and the cutover runbook (§7) step by
 * step — connect, preflight, mappings, dry run, window, bulk run, delta run,
 * close. Not a setting (settings rule 2: an import is an action), so it lives
 * beside the ticket list, not under /settings. Partner-scope, partner-wide
 * admins only; the server enforces every route.
 *
 * URL state is the hash: `#source=<id>&step=<step>` (CLAUDE.md URL state rule).
 */
const STEP_LABEL: Record<ImportStep, string> = {
  connect: 'steps.connect',
  preflight: 'steps.preflight',
  mappings: 'steps.mappings',
  'dry-run': 'steps.dryRun',
  window: 'steps.window',
  bulk: 'steps.bulk',
  delta: 'steps.delta',
  close: 'steps.close',
};

/** What the page shows for an address: another source or step takes the open step away. */
const importView = ({ sourceId, step }: ImportHash): string => formatImportHash({ sourceId, step: step ?? (sourceId ? 'preflight' : null) });

export default function TicketImportPage() {
  usePageHistory();
  const { t } = useTranslation('ticketImport');
  const access = useTicketImportAccess();
  const claims = useJwtClaims();
  const partnerId = claims.status === 'resolved' ? claims.claims.partnerId : null;
  const [hash, setHash] = useHashState<ImportHash>(DEFAULT_IMPORT_HASH, parseImportHash);
  const { nameOf, error: orgsError, reload: reloadOrgs } = usePartnerOrgs();

  const [modules, setModules] = useState<ImportModule[]>([]);
  const [modulesError, setModulesError] = useState<LoadError | null>(null);
  const [sources, setSources] = useState<ImportSource[] | null>(null);
  const [sourcesError, setSourcesError] = useState<LoadError | null>(null);
  const [detail, setDetail] = useState<ImportSourceDetail | null>(null);
  const [detailMissing, setDetailMissing] = useState(false);
  const [detailError, setDetailError] = useState<LoadError | null>(null);
  const [runs, setRuns] = useState<ImportRun[]>([]);
  const [runsError, setRunsError] = useState<LoadError | null>(null);
  const [windows, setWindows] = useState<MigrationWindow[]>([]);
  const [windowsRead, setWindowsRead] = useState(false);
  const [windowsError, setWindowsError] = useState<LoadError | null>(null);
  const [preflights, setPreflights] = useState<Record<string, Preflight>>({});
  // The live test's report from connecting a source here (token_not_read_only, ...), shown until dismissed.
  const [connectReport, setConnectReport] = useState<{ sourceId: string; report: ConnectReport } | null>(null);

  // One question for every way to leave mappings that are not saved.
  const { register, leaveView, leaveViewDialog } = useUnsavedForms({ view: importView(hash), viewOf: (raw) => importView(parseImportHash(raw)) });

  /** Without the question: after a save, a deletion, or a new source. */
  const goOn = useCallback((next: ImportHash) => {
    // On screen before the browser reports the new address, or the guard takes the saved step for one still open.
    flushSync(() => setHash(next));
    const formatted = formatImportHash(next);
    if (formatted) window.location.hash = formatted;
    else window.history.replaceState(window.history.state, '', window.location.pathname + window.location.search);
  }, [setHash]);

  const go = (next: ImportHash) => leaveView(() => goOn(next));

  const allowed = access === 'allowed';

  // Every read is numbered: only its newest answer lands, a failure too.
  const modulesSeq = useRef(0);
  const sourcesSeq = useRef(0);
  const windowsSeq = useRef(0);

  const loadModules = useCallback(async () => {
    const seq = ++modulesSeq.current;
    try {
      const { data } = await readImport<ImportModule[]>('/ticket-imports/modules');
      if (seq !== modulesSeq.current) return;
      setModules(data);
      setModulesError(null);
    } catch (error) {
      if (seq === modulesSeq.current) setModulesError(loadErrorFromThrown(error));
    }
  }, []);

  const loadSources = useCallback(async () => {
    const seq = ++sourcesSeq.current;
    try {
      const { data } = await readImport<ImportSource[]>('/ticket-imports/sources');
      if (seq !== sourcesSeq.current) return;
      setSources(data);
      setSourcesError(null);
    } catch (error) {
      if (seq === sourcesSeq.current) setSourcesError(loadErrorFromThrown(error));
    }
  }, []);

  const loadWindows = useCallback(async () => {
    const seq = ++windowsSeq.current;
    try {
      const { data } = await readImport<MigrationWindow[]>('/migration-windows');
      if (seq !== windowsSeq.current) return;
      setWindows(data);
      setWindowsRead(true);
      setWindowsError(null);
    } catch (error) {
      if (seq === windowsSeq.current) setWindowsError(loadErrorFromThrown(error));
    }
  }, []);

  const sourceId = hash.sourceId;
  const detailSeq = useRef(0);
  const runsSeq = useRef(0);
  const loadDetail = useCallback(async () => {
    const seq = ++detailSeq.current;
    if (!sourceId) { setDetail(null); return; }
    try {
      const { data } = await readImport<ImportSourceDetail>(`/ticket-imports/sources/${sourceId}`);
      if (seq !== detailSeq.current) return;
      setDetail(data);
      setDetailMissing(false);
      setDetailError(null);
    } catch (error) {
      if (seq !== detailSeq.current) return;
      if (error instanceof ImportReadError && error.status === 404) setDetailMissing(true);
      else setDetailError(loadErrorFromThrown(error));
    }
  }, [sourceId]);

  const loadRuns = useCallback(async () => {
    const seq = ++runsSeq.current;
    if (!sourceId) { setRuns([]); return; }
    try {
      const { data } = await readImport<ImportRun[]>(`/ticket-imports/sources/${sourceId}/runs`);
      if (seq !== runsSeq.current) return;
      setRuns(data);
      setRunsError(null);
    } catch (error) {
      // The steps keep the runs they have, under a notice.
      if (seq === runsSeq.current) setRunsError(loadErrorFromThrown(error));
    }
  }, [sourceId]);

  useEffect(() => {
    if (!allowed) return;
    void loadSources();
    void loadWindows();
    void loadModules();
  }, [allowed, loadModules, loadSources, loadWindows]);

  useEffect(() => {
    setDetail(null);
    setDetailMissing(false);
    setDetailError(null);
    setRuns([]);
    setRunsError(null);
    if (!allowed || !sourceId) return;
    void loadDetail();
    void loadRuns();
    // What is still on its way for a source left behind is dropped.
    return () => {
      detailSeq.current += 1;
      runsSeq.current += 1;
    };
  }, [allowed, sourceId, loadDetail, loadRuns]);

  const refreshSource = useCallback(() => {
    void loadDetail();
    void loadRuns();
    void loadSources();
  }, [loadDetail, loadRuns, loadSources]);

  const refreshAll = useCallback(() => {
    refreshSource();
    void loadWindows();
  }, [refreshSource, loadWindows]);

  const { open: openWindow, latest: latestWindow } = useMemo(() => windowsOfSource(windows, detail), [windows, detail]);
  const otherOpenWindow = windows.find((w) => w.status === 'open' && w.principalId !== detail?.principalId) ?? null;
  const step: ImportStep | null = hash.step ?? (sourceId ? 'preflight' : null);
  const runActive = runs.some((r) => isRunActive(r.state)) || (detail?.activeRunId ?? null) !== null;

  if (access === 'unknown') {
    return <p className="p-6 text-sm text-muted-foreground" data-testid="ticket-import-loading">{t('page.loading')}</p>;
  }
  if (access === 'denied') {
    return (
      <div className="mx-auto max-w-3xl space-y-4 p-6">
        <PageHeader title={t('page.title')} headingTestId="ticket-import-heading" />
        <Notice tone="warning" testId="ticket-import-denied">{t('page.denied')}</Notice>
        <a href="/tickets" className={buttonSecondary} data-testid="ticket-import-back">{t('page.back')}</a>
      </div>
    );
  }

  const header = (
    <>
      <PageHeader title={t('page.title')} description={t('page.subtitle')} headingTestId="ticket-import-heading" actions={(
        <>
          {(sourceId || step === 'connect') && (
            <button type="button" className={buttonSecondary} onClick={() => go(DEFAULT_IMPORT_HASH)} data-testid="ticket-import-all-sources">
              {t('page.allSources')}
            </button>
          )}
          <a href="/tickets" className={buttonSecondary} data-testid="ticket-import-back">
            <ArrowLeft className="h-4 w-4" aria-hidden="true" /> {t('page.back')}
          </a>
        </>
      )} />
      {/* Every step names organizations or offers them: without them ids and empty choices are all that is left. */}
      {orgsError && (
        <ImportReadFailed error={orgsError} message={t('page.orgsLoadFailed')} onRetry={reloadOrgs} testId="ticket-import-orgs-failed" />
      )}
    </>
  );

  const windowList = (
    <MigrationWindowList windows={windows} loadError={windowsError} onRetry={loadWindows} nameOfOrg={nameOf} onChanged={refreshAll} />
  );

  // The source list: no source chosen and not connecting a new one.
  if (!sourceId && step !== 'connect') {
    return (
      <div className="mx-auto max-w-5xl space-y-4 p-6">
        {header}
        <Panel
          title={t('sources.title')}
          testId="ticket-import-sources"
          actions={(
            <button type="button" className={buttonPrimary} onClick={() => go({ sourceId: null, step: 'connect' })}
              data-testid="ticket-import-connect-new">{t('sources.connectNew')}</button>
          )}
        >
          <StateRegion label={t('sources.title')} className="space-y-2">
          {sourcesError && <ImportReadFailed error={sourcesError} message={t('sources.loadFailed')} onRetry={loadSources} testId="ticket-import-sources-failed" />}
          {sources === null && !sourcesError && <p className="text-sm text-muted-foreground">{t('page.loading')}</p>}
          {!sourcesError && sources?.length === 0 && <p className="text-sm text-muted-foreground" data-testid="ticket-import-sources-empty">{t('sources.empty')}</p>}
          {sources && sources.length > 0 && (
            <ul className="divide-y" data-testid="ticket-import-sources-list">
              {sources.map((s) => (
                <li key={s.id} className="flex flex-wrap items-center justify-between gap-2 py-2" data-testid={`ticket-import-source-row-${s.id}`}>
                  <div className="min-w-0 text-sm">
                    <span className="font-medium">{s.label}</span>
                    <span className="block break-all text-xs text-muted-foreground">{s.baseUrl}</span>
                    <span className="block text-xs text-muted-foreground">
                      {!s.hasCredentials ? t('sources.revoked') : s.activeRunId ? t('sources.activeRun') : t('sources.ready')}
                    </span>
                  </div>
                  <button type="button" className={buttonSecondary} onClick={() => go({ sourceId: s.id, step: 'preflight' })}
                    data-testid={`ticket-import-source-open-${s.id}`}>{t('sources.open')}</button>
                </li>
              ))}
            </ul>
          )}
          </StateRegion>
        </Panel>
        {windowList}
      </div>
    );
  }

  const currentIndex = Math.max(0, IMPORT_STEPS.indexOf(step ?? 'connect'));
  const toStep = (next: ImportStep) => go({ sourceId, step: next });

  // Without the windows these steps would say that there is none.
  const windowsUnknown = !windowsRead && windowsError !== null;
  const needsRuns = step === 'dry-run' || step === 'bulk' || step === 'delta' || step === 'close';
  const needsWindows = step === 'window' || step === 'bulk' || step === 'delta' || step === 'close';

  let body: ReactNode;
  if (sourceId && detailMissing) {
    body = <Notice tone="error" testId="ticket-import-source-missing">{t('page.sourceMissing')}</Notice>;
  } else if (!sourceId) {
    body = (
      <ConnectStep
        modules={modules}
        modulesError={modulesError}
        onRetryModules={loadModules}
        sources={sources ?? []}
        source={null}
        onCreated={(id, report) => {
          if (report) setConnectReport({ sourceId: id, report });
          void loadSources();
          goOn({ sourceId: id, step: 'preflight' });
        }}
        onChanged={refreshSource}
        onDeleted={() => go(DEFAULT_IMPORT_HASH)}
      />
    );
  } else if (!detail && detailError) {
    body = (
      <ImportReadFailed error={detailError} message={t('page.sourceLoadFailed')} onRetry={loadDetail}
        testId="ticket-import-source-failed" retryTestId="ticket-import-source-retry" />
    );
  } else if (!detail) {
    body = <p className="text-sm text-muted-foreground" data-testid="ticket-import-source-loading">{t('page.loading')}</p>;
  } else if (needsWindows && windowsUnknown) {
    body = (
      <ImportReadFailed error={windowsError} message={t('windows.loadFailed')} onRetry={loadWindows}
        testId="ticket-import-step-windows-failed" />
    );
  } else {
    const nameOfOrg = nameOf;
    switch (step) {
      case 'connect':
        body = <ConnectStep modules={modules} sources={sources ?? []} source={detail} onCreated={() => undefined}
          onChanged={refreshSource} onDeleted={() => { void loadSources(); go(DEFAULT_IMPORT_HASH); }} />;
        break;
      case 'mappings':
        body = <MappingsStep source={detail} preflight={preflights[detail.id] ?? null}
          onPreflight={(p) => setPreflights((prev) => ({ ...prev, [detail.id]: p }))}
          onSaved={refreshSource} onContinue={() => goOn({ sourceId, step: 'dry-run' })} />;
        break;
      case 'dry-run':
      case 'bulk':
      case 'delta':
        body = <RunStep key={step} kind={step === 'dry-run' ? 'dry_run' : step} source={detail} runs={runs} openWindow={openWindow} latestWindow={latestWindow}
          nameOfOrg={nameOfOrg} onRunsChanged={refreshAll} onOpenWindowStep={() => toStep('window')}
          onOpenMappings={() => toStep('mappings')}
          onContinue={() => toStep(step === 'dry-run' ? 'window' : step === 'bulk' ? 'delta' : 'close')} />;
        break;
      case 'window':
        body = partnerId
          ? <WindowStep source={detail} openWindow={openWindow} otherOpenWindow={otherOpenWindow} partnerId={partnerId}
            nameOfOrg={nameOfOrg} onOpened={refreshAll} onContinue={() => toStep('bulk')} />
          : <Notice tone="error">{t('page.denied')}</Notice>;
        break;
      case 'close':
        body = <CloseStep source={detail} latestWindow={latestWindow} runActive={runActive} nameOfOrg={nameOfOrg}
          onClosed={refreshAll} onManageSource={() => toStep('connect')} />;
        break;
      case 'preflight':
      default:
        body = <PreflightStep source={detail} preflight={preflights[detail.id] ?? null}
          onPreflight={(p) => setPreflights((prev) => ({ ...prev, [detail.id]: p }))} onContinue={() => toStep('mappings')} />;
    }
  }

  return (
    <UnsavedFormsContext.Provider value={register}>
    <div className="mx-auto max-w-6xl space-y-4 p-6">
      {header}
      {detail && <p className="text-sm" data-testid="ticket-import-current-source">{t('page.currentSource', { label: detail.label })}</p>}
      <div className="grid gap-6 md:grid-cols-[220px_minmax(0,1fr)]">
        <div data-testid="ticket-import-stepper">
          <SetupStepper
            orientation="vertical"
            ariaLabel={t('steps.aria')}
            steps={IMPORT_STEPS.map((s) => ({ label: t(/* i18n-dynamic */ STEP_LABEL[s]) }))}
            currentStep={currentIndex}
            reachableStep={sourceId ? IMPORT_STEPS.length - 1 : 0}
            onStepClick={sourceId ? (i) => toStep(IMPORT_STEPS[i]!) : undefined}
          />
        </div>
        <div className="min-w-0 space-y-4" data-testid={`ticket-import-step-${step ?? 'connect'}`}>
          {connectReport && connectReport.sourceId === sourceId && connectReport.report.warnings.length > 0 && (
            <Notice tone="warning" testId="ticket-import-connect-report">
              <span className="font-medium">{t('connect.reportTitle')}</span>
              <ul className="mt-1 list-disc pl-5">
                {connectReport.report.warnings.map((w, i) => (
                  <li key={`${w.code}-${i}`} data-testid={`ticket-import-connect-report-${w.code}`}>{connectWarningText(t, w.code, w.detail)}</li>
                ))}
              </ul>
              <button type="button" className="mt-1 text-xs underline" onClick={() => setConnectReport(null)}
                data-testid="ticket-import-connect-report-dismiss">{t('connect.reportDismiss')}</button>
            </Notice>
          )}
          <StateRegion label={t(/* i18n-dynamic */ STEP_LABEL[step ?? 'connect'])} className="space-y-4">
            {detail && detailError && (
              <ImportReadFailed error={detailError} message={t('page.sourceLoadFailed')} onRetry={loadDetail}
                testId="ticket-import-source-refresh-failed" />
            )}
            {detail && needsRuns && runsError && (
              <ImportReadFailed error={runsError} message={t('run.listFailed')} onRetry={loadRuns} testId="ticket-import-runs-failed" />
            )}
            {body}
          </StateRegion>
        </div>
      </div>
      {windowList}
      {leaveViewDialog}
    </div>
    </UnsavedFormsContext.Provider>
  );
}
