// The columns of the combined threat list.
import type { ReactNode } from 'react';
import type { FindingActionName, FindingRow, FindingSeverity, FindingState } from '@breeze/shared';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { deviceDisplayLabel } from '@/lib/deviceDisplayLabel';
import { CHIP_TONE, SEVERITY_CHIP } from '../../shared/chipTones';
import { ENTITY_LINK_CLASS, EntityLink } from '../../shared/EntityLink';
import { DeviceCell } from '../../shared/list/DeviceCell';
import type { ListColumn } from '../../shared/list/types';
import { MissingValue } from '../../shared/states/MissingValue';
import {
  findingCategoryLabel, findingFailureLabel, findingSeverityLabel, findingSourceLabel, findingStateLabel, findingStatusLabel, type FindingTranslate,
} from './findingLabels';

const SEVERITY_TONE: Record<FindingSeverity, string> = { ...SEVERITY_CHIP, unknown: CHIP_TONE.neutral };
const STATE_TONE: Record<FindingState, string> = {
  open: CHIP_TONE.danger,
  in_progress: CHIP_TONE.info,
  contained: CHIP_TONE.warning,
  closed: CHIP_TONE.success,
};

/** Shown until the person chooses columns; the rest are in the column chooser. */
export const DEFAULT_FINDING_COLUMNS = ['threat', 'severity', 'state', 'source', 'device', 'organization', 'incident', 'found'];
/** On the record of a device these two are the same in every row. */
export const DEVICE_FINDING_COLUMNS = DEFAULT_FINDING_COLUMNS.filter((id) => id !== 'device' && id !== 'organization');

export interface FindingColumnsOptions {
  t: FindingTranslate;
  onOpen(row: FindingRow): void;
  pendingOf(key: string): FindingActionName | null;
  incidentOf(row: FindingRow): { id: string } | null;
}

const Chip = ({ tone, children }: { tone: string; children: ReactNode }) => (
  <span className={`inline-flex whitespace-nowrap rounded-full border px-2.5 py-0.5 text-xs font-medium ${tone}`}>{children}</span>
);

const Below = ({ children, title }: { children: ReactNode; title?: string }) => (
  <span className="block truncate text-xs font-normal text-muted-foreground" title={title}>{children}</span>
);

export function findingColumns({ t, onOpen, pendingOf, incidentOf }: FindingColumnsOptions): ListColumn<FindingRow>[] {
  const state = (row: FindingRow) => {
    const label = findingStateLabel(row.state, t);
    const own = findingStatusLabel(row.status, t);
    const sent = pendingOf(row.key);
    return (
      <div data-testid={`finding-state-${row.key}`}>
        <Chip tone={STATE_TONE[row.state]}>{label}</Chip>
        {sent !== null ? <Below>{t(/* i18n-dynamic */ `threats:sent.${sent}`)}</Below> : (
          <>
            {own !== label && <Below>{own}</Below>}
            {row.lastActionFailure && <span className="block max-w-56 text-xs font-normal text-destructive-ink">{findingFailureLabel(row.lastActionFailure, t)}</span>}
          </>
        )}
      </div>
    );
  };
  const incident = (row: FindingRow) => {
    const known = incidentOf(row);
    if (known) return <EntityLink kind="incident" id={known.id} name={t('threats:incident.view')} />;
    return row.hasIncident ? t('threats:incident.exists') : <MissingValue reason="none" />;
  };

  return [
    {
      id: 'threat',
      label: t('threatFilters:fields.threat'),
      locked: true,
      card: 'title',
      cell: (row) => (
        <div className="min-w-0 max-w-xs">
          <button
            type="button"
            data-row-open=""
            aria-haspopup="dialog"
            onClick={() => onOpen(row)}
            className={`${ENTITY_LINK_CLASS} font-medium`}
            title={row.title}
            data-testid={`finding-open-${row.key}`}
          >
            <span className="truncate">{row.title}</span>
          </button>
          {row.filePath && <Below title={row.filePath}>{row.filePath}</Below>}
        </div>
      ),
    },
    {
      id: 'severity',
      label: t('threatFilters:fields.severity'),
      sortKey: 'severity',
      cell: (row) => <Chip tone={SEVERITY_TONE[row.severity]}>{findingSeverityLabel(row.severity, t)}</Chip>,
    },
    { id: 'state', label: t('threatFilters:fields.state'), cell: state },
    {
      id: 'source',
      label: t('threatFilters:fields.source'),
      cell: (row) => (
        <>
          {findingSourceLabel(row.source)}
          {row.disconnected && <Below>{t('threats:disconnected')}</Below>}
        </>
      ),
    },
    {
      id: 'device',
      label: t('threatFilters:fields.device'),
      cell: ({ device }) => device
        ? <DeviceCell device={{ id: device.id, name: deviceDisplayLabel(device.displayName, device.hostname, device.id), hostname: device.hostname }} showOrg={false} />
        : <MissingValue reason="none" hint={t('threatFilters:blocks.no_device')} />,
    },
    {
      id: 'organization',
      label: t('threatFilters:fields.organization'),
      available: (ctx) => ctx.scope === 'all',
      cell: (row) => <EntityLink kind="org" id={row.orgId} name={row.orgName} tone="muted" />,
    },
    { id: 'incident', label: t('threats:incident.column'), cell: incident },
    { id: 'found', label: t('threatFilters:fields.found'), sortKey: 'detectedAt', cell: (row) => formatDateTime(row.foundAt) },
    {
      id: 'category',
      label: t('threatFilters:fields.category'),
      cell: (row) => (row.category ? findingCategoryLabel(row.category, t) : <MissingValue reason="notReported" />),
    },
    { id: 'process', label: t('threats:columns.process'), cell: (row) => row.processName ?? <MissingValue reason="notReported" /> },
    {
      id: 'site',
      label: t('threats:columns.site'),
      cell: ({ device }) => device?.siteId && device.siteName
        ? <EntityLink kind="site" id={device.siteId} name={device.siteName} tone="muted" />
        : <MissingValue reason="none" />,
    },
    {
      id: 'closed',
      label: t('threats:columns.closed'),
      cell: (row) => (row.closedAt ? formatDateTime(row.closedAt) : <MissingValue reason={row.state === 'closed' ? 'notReported' : 'notApplicable'} />),
    },
  ];
}
