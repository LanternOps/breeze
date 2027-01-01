import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
// Initializes the shared i18next singleton: islands hydrate independently.
import '../../lib/i18n';
import { ObjectList, type ObjectAction, type ObjectListProps } from '../shared/list';
import { isPastDeadline } from './executionStatus';
import { executionDeviceName, isStoppable, runDateTime, type ScriptExecution } from './scriptRun';
import { scriptRunColumns, type RunColumnId, type RunColumnsOptions } from './scriptRunColumns';
import type { StopRuns } from './useStopRuns';

/** What a list of runs asks its server for: the address of one page. */
export type RunsQuery = { path: string };

type ListProps = ObjectListProps<ScriptExecution, RunsQuery>;

interface ExecutionHistoryProps
  extends Pick<ListProps,
      | 'listId' | 'hashPrefix' | 'source' | 'toolbar' | 'states' | 'filterState' | 'legacySortKeys' | 'sortsPageOnly' | 'sourceKey'
      | 'refreshToken' | 'selectionKey' | 'arrangeRows' | 'nothingDrawn' | 'pageSizes' | 'testId'>,
    Pick<RunColumnsOptions, 'besideScript' | 'isNested' | 'lastOutput' | 'loadOrigin' | 'startedLabel'> {
  /** The runs of one script, each on its device, or those of one device, each of its script. */
  listOf: 'script' | 'device';
  /** The runs as they were read last. */
  rows: readonly ScriptExecution[];
  columns: RunColumnId[];
  timezone?: string;
  onViewDetails(run: ScriptExecution): void;
  stop: StopRuns;
  /** Opens the run dialog with the device and parameters of the run. Left out where there is no script to run. */
  onRunAgain?(run: ScriptExecution): void;
}

const runId = (run: ScriptExecution) => run.id;

/**
 * The list of script runs: on the page of a script and on a device. A row
 * opens its details, and its menu stops or repeats the run; ticked runs are
 * stopped together.
 */
export default function ExecutionHistory({
  listOf, rows, columns: shown, timezone, onViewDetails, stop, onRunAgain,
  besideScript, isNested, lastOutput, loadOrigin, startedLabel, sortsPageOnly = false, ...list
}: ExecutionHistoryProps) {
  const { t } = useTranslation('scripts');
  const columns = useMemo(
    () => scriptRunColumns(listOf === 'script' ? 'device' : 'script', {
      t, timezone, sortable: sortsPageOnly, startedLabel, besideScript, isNested, lastOutput, loadOrigin,
    }),
    [listOf, t, timezone, sortsPageOnly, startedLabel, besideScript, isNested, lastOutput, loadOrigin],
  );
  const nameOf = (run: ScriptExecution) => {
    const at = run.startedAt ?? run.createdAt;
    const name = listOf === 'script' ? executionDeviceName(run) : run.scriptName;
    // One device, or one script, can have many runs in the list.
    return at ? `${name}, ${runDateTime(at, timezone)}` : name;
  };
  const stoppable = (run: ScriptExecution) => isStoppable(run)
    || {
      reason: run.status === 'cancelling' ? t('executionHistory.status.cancelling')
        : isPastDeadline(run.status, run.deliverBy) ? t('executionDetails.statusDescription.notPickedUp')
        : t('executionHistory.stopMany.hasEnded'),
    };

  const byId = (ids: readonly string[]) => ids.flatMap((id) => rows.find((run) => run.id === id) ?? []);
  const onOne = (run: (row: ScriptExecution) => void): ObjectAction<ScriptExecution, RunsQuery>['run'] => async (targets) => {
    const row = targets.mode === 'ids' ? byId(targets.ids)[0] : undefined;
    if (row) run(row);
  };
  const actions: ObjectAction<ScriptExecution, RunsQuery>[] = [
    {
      id: 'view', label: t('executionHistory.actions.viewDetails'), primary: true, surfaces: ['row'],
      accessibleName: (run) => `${t('executionHistory.actions.viewDetails')}, ${nameOf(run)}`,
      appliesTo: () => true,
      run: onOne(onViewDetails),
    },
    {
      id: 'stop', label: t('executionHistory.actions.stop'), permission: 'scripts:execute', surfaces: ['row'],
      // A run that has ended has nothing to stop; one that is being stopped says so.
      visibleFor: (run) => isStoppable(run) || run.status === 'cancelling',
      appliesTo: stoppable,
      confirm: 'destructive',
      run: onOne((run) => stop.ask([run], 'one')),
    },
    ...(onRunAgain ? [{
      id: 'run-again', label: t('executionDetails.actions.runAgain'), permission: 'scripts:execute', surfaces: ['row'],
      visibleFor: (run) => Boolean(run.scriptId),
      appliesTo: () => true,
      run: onOne(onRunAgain),
    } satisfies ObjectAction<ScriptExecution, RunsQuery>] : []),
    {
      id: 'stop-runs', label: t('executionHistory.stopMany.action'), permission: 'scripts:execute', surfaces: ['bulk'],
      matching: false,
      appliesTo: stoppable,
      confirm: 'destructive',
      run: async (targets) => {
        if (targets.mode === 'ids') stop.ask(byId(targets.ids).filter(isStoppable), 'many');
      },
    },
  ];

  // Only what is on screen and can still be stopped is ticked: a run that ends, or that newer runs push off the page, is unticked.
  const before = useRef<readonly ScriptExecution[]>(rows);
  const [settledRows, setSettledRows] = useState<{ rowIds: string[] } | null>(null);
  useEffect(() => {
    const open = new Set(rows.filter(isStoppable).map(runId));
    const rowIds = [...before.current, ...rows].map(runId).filter((id) => !open.has(id));
    before.current = rows;
    if (rowIds.length > 0) setSettledRows({ rowIds });
  }, [rows]);

  return (
    <ObjectList<ScriptExecution, RunsQuery>
      {...list}
      label={t('scriptExecutionsPage.title')}
      object={t('executionHistory.object')}
      columns={columns}
      defaultColumns={shown}
      getRowId={runId}
      getRowLabel={nameOf}
      isSelectable={stoppable}
      rowSelection={stop.allowed}
      allMatching={false}
      settledRows={settledRows}
      actions={actions}
      sortsPageOnly={sortsPageOnly}
    />
  );
}
