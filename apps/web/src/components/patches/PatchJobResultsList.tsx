import { useMemo } from 'react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { claimSamePageHashClick } from '@/lib/samePageHashClick';
import { ENTITY_LINK_CLASS, entityHref } from '../shared/EntityLink';
import { FilterBar } from '../shared/filter/FilterBar';
import HashLink from '../shared/HashLink';
import { DeviceCell, ObjectList, type ListColumn } from '../shared/list';
import { MissingValue } from '../shared/states';
import { JOB_RESULTS_HASH_PREFIX, encodePatchListHash } from './patchesHash';
import {
  RESULT_STATES, RESULT_STATE_CHIP, holdOncePerDevice, matchesResult, patchJobResultFilterFields, resultFilterSupports, resultQuickFilters,
  resultStateText, type PatchJobResult,
} from './patchJobResults';
import { patchFailureText, patchSkipReasonText } from './patchSkipReasons';
import '../../lib/i18n';

type T = TFunction<'patches'>;

const KNOWN_HOLDS: ReadonlySet<string> = new Set(['bitlocker_agent_too_old', 'bitlocker_suspend_failed', 'install_recorded_late']);

function holdText(t: T, reason: string): string {
  return KNOWN_HOLDS.has(reason) ? t(/* i18n-dynamic */ `patchJobDetail.restartHold.${reason}`) : t('patchJobDetail.restartHold.unknown');
}

function patchName(t: T, row: PatchJobResult): string {
  return row.patchTitle ?? (row.patchId === null ? t('patchJobDetail.noSinglePatch') : t('patchInstallHistory.unknownPatch'));
}

function DeviceOfResult({ row }: { row: PatchJobResult }) {
  const { t } = useTranslation('patches');
  return (
    <div className="min-w-0 space-y-0.5">
      <DeviceCell device={{ id: row.deviceId, name: row.deviceName }} showOrg={false} />
      <div className="text-xs">
        <a
          href={entityHref('device', row.deviceId, 'patches')}
          onClick={(event) => claimSamePageHashClick(event)}
          aria-label={t('patchJobDetail.patchesOf', { device: row.deviceName })}
          className={cn(ENTITY_LINK_CLASS, 'text-muted-foreground')}
        >
          {t('patchJobDetail.devicePatches')}
        </a>
      </div>
      {row.hold !== null && (
        <p data-testid={`patch-job-result-restart-hold-${row.deviceId}`} className="break-words text-xs text-warning-ink">{holdText(t, row.hold)}</p>
      )}
    </div>
  );
}

function StateOfResult({ row }: { row: PatchJobResult }) {
  const { t } = useTranslation('patches');
  return (
    <div className="min-w-0 space-y-1">
      <span data-testid={`patch-job-result-state-${row.id}`} className={cn('inline-block rounded-full border px-2 py-0.5 text-xs font-medium', RESULT_STATE_CHIP[row.state])}>
        {resultStateText(t, row)}
      </span>
      {row.state === 'failed' && row.errorMessage !== null && (
        <p data-testid={`patch-job-result-error-${row.id}`} className="break-words text-xs text-destructive-ink">{patchFailureText(t, row.errorMessage)}</p>
      )}
      {row.state === 'skipped' && (
        <p data-testid={`patch-job-result-skip-reason-${row.id}`} className="break-words text-xs text-muted-foreground">{patchSkipReasonText(t, row.errorMessage)}</p>
      )}
    </div>
  );
}

const timeOf = (value: string | null) => (value === null ? null : Date.parse(value) || null);
const timeCell = (value: string | null) => (value === null ? <MissingValue reason="notReported" /> : formatDateTime(value));

function columnsOf(t: T, jobId: string): ListColumn<PatchJobResult>[] {
  return [
    {
      id: 'device', sortKey: 'device', label: t('patchJobDetail.columns.device'), locked: true, card: 'title',
      exportValue: (row) => row.deviceName,
      cell: (row) => <DeviceOfResult row={row} />,
    },
    {
      id: 'patch', sortKey: 'patch', label: t('patchJobDetail.columns.patch'),
      exportValue: (row) => row.patchTitle,
      // A patch whose title did not come has no catalog entry to open.
      cell: (row) => (row.patchId !== null && row.patchTitle !== null
        ? <HashLink hash={encodePatchListHash({ patchId: row.patchId, fromJobId: jobId })} className={cn(ENTITY_LINK_CLASS, 'break-words')}>{row.patchTitle}</HashLink>
        : <span className="text-muted-foreground">{patchName(t, row)}</span>),
    },
    {
      id: 'status', sortKey: 'status', label: t('patchJobDetail.columns.status'),
      exportValue: (row) => RESULT_STATES.indexOf(row.state),
      cell: (row) => <StateOfResult row={row} />,
    },
    {
      id: 'started', sortKey: 'started', label: t('patchJobDetail.columns.started'),
      exportValue: (row) => timeOf(row.startedAt),
      cell: (row) => timeCell(row.startedAt),
    },
    {
      id: 'completed', sortKey: 'completed', label: t('patchJobDetail.columns.completed'),
      exportValue: (row) => timeOf(row.completedAt),
      cell: (row) => timeCell(row.completedAt),
    },
  ];
}

const DEFAULT_COLUMNS = ['device', 'patch', 'status', 'completed'];
const FAILED_FIRST = { key: 'status', dir: 'asc' } as const;
const getRowId = (row: PatchJobResult) => row.id;

/** What a patch job did: one row for each device and patch, the failed ones first. Not a list of devices. */
export function PatchJobResultsList({ jobId, rows }: { jobId: string; rows: PatchJobResult[] }) {
  const { t } = useTranslation('patches');
  const columns = useMemo(() => columnsOf(t, jobId), [t, jobId]);
  const fields = useMemo(() => patchJobResultFilterFields(t), [t]);
  const supports = useMemo(() => resultFilterSupports(t('patchJobDetail.filterNotHere')), [t]);
  return (
    <ObjectList<PatchJobResult>
      listId="patch-job-results"
      hashPrefix={JOB_RESULTS_HASH_PREFIX}
      label={t('patchJobDetail.resultsLabel')}
      object={t('patchJobDetail.resultsObject')}
      columns={columns}
      defaultColumns={DEFAULT_COLUMNS}
      defaultSort={FAILED_FIRST}
      source={{ kind: 'static', rows, matches: matchesResult, supports }}
      getRowId={getRowId}
      getRowLabel={(row) => `${row.deviceName}, ${patchName(t, row)}`}
      rowSelection={false}
      arrangeRows={holdOncePerDevice}
      toolbar={(api) => (
        <FilterBar
          state={api}
          fields={fields}
          quickFilters={resultQuickFilters(t, rows, api)}
          supports={supports}
          search={{ scope: t('patchJobDetail.searchScope'), wait: false }}
          testId="patch-job-detail-results-filter"
        />
      )}
      testId="patch-job-detail-results"
    />
  );
}
