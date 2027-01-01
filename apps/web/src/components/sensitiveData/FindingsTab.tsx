import '@/lib/i18n';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { runAction, handleActionError, ActionError } from '@/lib/runAction';
import { writeHashKeys } from '@/lib/hashParams';
import { useHashParam } from '@/lib/useHashParam';
import { readChoice, readId, useHashParams } from '@/lib/useHashParams';
import { fetchWithAuth, handleSessionExpired } from '../../stores/auth';
import { useDeviceFacts } from '../incidents/useDeviceNames';
import { useDeviceConnect } from '../remote/useDeviceConnect';
import { useShowRowOrganization } from '../security/RowOrganization';
import { FilterSelect } from '../shared/FilterSelect';
import { SearchBox } from '../shared/filter/SearchBox';
import { ObjectList, type ListToolbarApi } from '../shared/list/ObjectList';
import type { ObjectAction } from '../shared/list/types';
import { LoadingState } from '../shared/states';
import { DETECTION_CLASSES, FINDING_STATUSES, RISK_LEVELS } from './constants';
import { useFindingColumns, type Finding } from './findingColumns';
import FindingsEmpty, { FindingsNoMatch } from './FindingsEmpty';
import RemediationModal from './RemediationModal';
import { readNotQueued, stampOf, storeNotQueued, waitingFor, type NotQueued, type RemovalAction } from './removalState';
import SensitiveDataAccessDenied from './SensitiveDataAccessDenied';
import { SENSITIVE_TABS, shortScanId, useMayRunActions } from './sensitiveDataView';
import { SEARCH_MAX, useFindingsSource } from './useFindingsSource';
import { useSensitiveDataLabels } from './useSensitiveDataLabels';

const useIsomorphicLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect;
const DATA_TYPES = DETECTION_CLASSES.map((c) => c.value);
const NO_FINDINGS: Finding[] = [];
const NONE_REFUSED: Record<string, NotQueued> = {};
const always = () => true as const;
const idOf = (finding: Finding) => finding.id;

export default function FindingsTab() {
  const { t } = useTranslation('security');
  const labels = useSensitiveDataLabels();
  const { riskLabel, findingStatusLabel, dataTypeLabel } = labels;
  // Why the last change was refused; a failed read is said in the list's place.
  const [error, setError] = useState<string>();

  const showOrg = useShowRowOrganization();
  const connect = useDeviceConnect();
  const { mayRun, refused } = useMayRunActions();

  // The filters are in the address: `#findings&risk=critical&scan=<id>`. The list keeps
  // its own search, page and page size there, as `q`, `page` and `size`.
  const [params, setParams] = useHashParams(SENSITIVE_TABS);
  const dataType = readChoice(params, 'type', DATA_TYPES) ?? '';
  const risk = readChoice(params, 'risk', RISK_LEVELS) ?? '';
  const status = readChoice(params, 'status', FINDING_STATUSES) ?? '';
  const scanId = readId(params, 'scan') ?? '';
  const filterKey = new URLSearchParams(Object.entries({ dataType, risk, status, scanId }).filter(([, value]) => value)).toString();

  const [search] = useHashParam('q');
  const { source, answer, current, failed, readBefore, forbidden } = useFindingsSource(filterKey, search);
  const [refreshToken, setRefreshToken] = useState(0);
  const readAgain = () => setRefreshToken((n) => n + 1);
  const findings = answer?.rows ?? NO_FINDINGS;
  const factsOf = useDeviceFacts(findings.map((f) => f.deviceId), null, answer, true);

  // A removal takes only what the person sees. The list itself drops the ticks with another
  // search or filter; here they go with another page, another page size, and for each row that
  // the newest answer no longer holds.
  const ticked = useRef<string[]>([]);
  const [settledRows, setSettledRows] = useState<{ rowIds: string[] } | null>(null);
  const untick = useCallback((rowIds: string[]) => {
    if (rowIds.length > 0) setSettledRows({ rowIds });
  }, []);
  const [page] = useHashParam('page');
  const [size] = useHashParam('size');
  useIsomorphicLayoutEffect(() => untick(ticked.current), [page, size, untick]);
  useIsomorphicLayoutEffect(() => {
    if (!answer) return;
    const here = new Set(answer.rows.map((f) => f.id));
    untick(ticked.current.filter((id) => !here.has(id)));
  }, [answer, untick]);

  // What the open dialog removes: the files it was opened for, whatever the list does meanwhile.
  const [removing, setRemoving] = useState<{ ids: string[]; paths: Record<string, string>; waiting: Record<string, RemovalAction> } | null>(null);
  // What the last answers said could not be queued; each is tied to the first state of its finding that is read after it.
  // Kept for the browser tab, because this tab of the page is taken down when another is opened.
  const [notQueued, setNotQueued] = useState(NONE_REFUSED);
  useIsomorphicLayoutEffect(() => setNotQueued(readNotQueued()), []);
  useEffect(() => { if (notQueued !== NONE_REFUSED) storeNotQueued(notQueued); }, [notQueued]);
  useIsomorphicLayoutEffect(() => {
    if (!answer) return;
    setNotQueued((known) => {
      const untied = answer.rows.filter((f) => known[f.id] && known[f.id]!.stamp === undefined);
      return untied.length === 0 ? known : { ...known, ...Object.fromEntries(untied.map((f) => [f.id, { ...known[f.id]!, stamp: stampOf(f) }])) };
    });
  }, [answer]);

  const list = useRef<ListToolbarApi | null>(null);
  const clearAll = () => {
    list.current?.clearFilters();
    setParams({ type: null, risk: null, status: null, scan: null });
  };

  const handleQuickAction = async (findingId: string, action: 'accept_risk' | 'false_positive') => {
    const fallback = t('sensitiveDataFindingsTab.errors.updateFinding');
    try {
      await runAction({
        request: () =>
          fetchWithAuth('/sensitive-data/remediate', {
            method: 'POST',
            body: JSON.stringify({ findingIds: [findingId], action }),
          }),
        errorFallback: fallback,
        successMessage:
          action === 'accept_risk'
            ? t('sensitiveDataFindingsTab.toasts.riskAccepted')
            : t('sensitiveDataFindingsTab.toasts.markedFalsePositive'),
        onUnauthorized: handleSessionExpired,
      });
      setError(undefined);
      untick(ticked.current);
      readAgain();
    } catch (err) {
      // ActionError already toasted (401 is handled by the auth redirect).
      if (err instanceof ActionError && err.status === 401) return;
      if (!(err instanceof ActionError)) handleActionError(err, fallback);
      setError(err instanceof Error ? err.message : fallback);
    }
  };

  const isOpen = (f: Finding) => f.status === 'open';
  const quick = (id: 'accept_risk' | 'false_positive', label: string, primary: boolean): ObjectAction<Finding, string> => ({
    id, label, primary, permission: 'devices:execute', surfaces: ['row'], appliesTo: always, visibleFor: isOpen,
    run: async (targets) => {
      if (targets.mode === 'ids' && targets.ids[0]) await handleQuickAction(targets.ids[0], id);
    },
  });
  const actions: ObjectAction<Finding, string>[] = [
    quick('accept_risk', t('sensitiveDataFindingsTab.actions.acceptRiskTitle'), true),
    quick('false_positive', t('sensitiveDataFindingsTab.actions.markFalsePositiveTitle'), false),
    {
      id: 'remediate', label: t('sensitiveDataFindingsTab.actions.remediate'), permission: 'devices:execute',
      surfaces: ['bulk'], matching: false, appliesTo: always,
      run: async (targets) => {
        if (targets.mode !== 'ids') return;
        setRemoving({
          ids: targets.ids,
          paths: Object.fromEntries(findings.map((f) => [f.id, f.filePath])),
          waiting: Object.fromEntries(findings.flatMap((f) => {
            const action = waitingFor(f, notQueued[f.id]);
            return action ? [[f.id, action]] : [];
          })),
        });
      },
    },
  ];

  // "There are none" is said only of what was asked for now.
  const reading = <LoadingState layout="rows" columns={6} testId="sensitive-findings-searching" />;
  const asked = search.trim();
  const none = !current ? reading
    : asked ? <FindingsNoMatch search={asked} onClearFilters={clearAll} />
      : <FindingsEmpty filtered={filterKey !== ''} onClearFilters={clearAll} />;
  const columns = useFindingColumns({ labels, showOrg, factsOf, onConnect: connect.open, notQueued });

  if (forbidden) return <SensitiveDataAccessDenied />;

  return (
    <div className="space-y-4">
      {refused && <p className="text-sm text-muted-foreground">{t('sensitiveDataFindingsTab.mayNotRun')}</p>}

      {scanId && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
          <span className="text-muted-foreground">{t('sensitiveDataFindingsTab.filters.ofScan', { scan: shortScanId(scanId) })}</span>
          <button type="button" onClick={() => setParams({ scan: null })} className="font-medium text-primary hover:underline">
            {t('sensitiveDataFindingsTab.filters.allScans')}
          </button>
        </div>
      )}

      {error && (
        <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">{error}</div>
      )}

      {/* Not before the address was read: the filters in it would count as a change and lose its page. */}
      {params === null ? <LoadingState layout="rows" columns={columns.length} testId="sensitive-findings-settling" /> : (
        <ObjectList<Finding, string>
          listId="sensitive-data.findings"
          label={t('sensitiveDataSensitiveDataPage.tabs.findings')}
          object={t('common:stateParts.objects.findings')}
          columns={columns}
          defaultColumns={columns.map((column) => column.id)}
          source={source}
          narrowKey={filterKey}
          sortAllowed={() => false}
          getRowId={idOf}
          getRowLabel={(f) => f.filePath}
          actions={actions}
          rowSelection={mayRun}
          allMatching={false}
          refreshToken={refreshToken}
          settledRows={settledRows}
          toolbar={(api) => {
            list.current = api;
            ticked.current = api.selection.mode === 'ids' ? api.selection.rowIds : [];
            return (
              <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
                <SearchBox
                  value={api.search}
                  onChange={api.setSearch}
                  wait={false}
                  maxLength={SEARCH_MAX}
                  scope={t('sensitiveDataFindingsTab.filters.searchAll')}
                  testId="sensitive-findings-search"
                  framed
                  className="sm:w-96"
                />
                <FilterSelect label={t('sensitiveDataFindingsTab.table.type')} value={dataType} onChange={(e) => setParams({ type: e.target.value || null })} className="max-sm:w-full">
                  <option value="">{t('sensitiveDataFindingsTab.filters.allTypes')}</option>
                  {DETECTION_CLASSES.map((c) => <option key={c.value} value={c.value}>{dataTypeLabel(c.value)}</option>)}
                </FilterSelect>
                <FilterSelect label={t('sensitiveDataFindingsTab.table.risk')} value={risk} onChange={(e) => setParams({ risk: e.target.value || null })} className="max-sm:w-full">
                  <option value="">{t('sensitiveDataFindingsTab.filters.allRisks')}</option>
                  {RISK_LEVELS.map((r) => <option key={r} value={r}>{riskLabel(r)}</option>)}
                </FilterSelect>
                <FilterSelect label={t('sensitiveDataFindingsTab.table.status')} value={status} onChange={(e) => setParams({ status: e.target.value || null })} className="max-sm:w-full">
                  <option value="">{t('sensitiveDataFindingsTab.filters.allStatuses')}</option>
                  {FINDING_STATUSES.map((s) => <option key={s} value={s}>{findingStatusLabel(s)}</option>)}
                </FilterSelect>
              </div>
            );
          }}
          states={{
            // Only spaces are no search, so the list's own "no match" is not one either.
            empty: none,
            noMatch: none,
          }}
          testId="sensitive-findings"
        />
      )}

      {/* The list draws no pages when its first read fails, so a link to such a page would have no way back. */}
      {failed && !readBefore && page !== '' && (
        // A step of its own: the list follows a change of the address, not a rewrite of it.
        <button type="button" onClick={() => { window.location.hash = writeHashKeys(window.location.hash, { page: null }, SENSITIVE_TABS); }} className="h-9 rounded-md border px-3 text-sm font-medium hover:bg-muted">
          {t('common:list.pager.first')}
        </button>
      )}

      {connect.dialog}
      {removing && (
        <RemediationModal
          findingIds={removing.ids}
          findingLabels={removing.paths}
          waiting={removing.waiting}
          onClose={() => setRemoving(null)}
          // Files that went through lose their tick, or the next removal would queue them
          // a second time; those that failed keep it.
          onComplete={(doneIds, failed) => {
            setRemoving(null);
            setNotQueued((known) => ({
              ...Object.fromEntries(Object.entries(known).filter(([id]) => !doneIds.includes(id))),
              ...failed,
            }));
            untick(doneIds);
            readAgain();
          }}
        />
      )}
    </div>
  );
}
