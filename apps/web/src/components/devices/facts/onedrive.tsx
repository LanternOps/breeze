import type { ReactNode } from 'react';
import type { DeviceListOneDriveProjection } from '@breeze/shared';
import type { DeviceRow } from '../../../lib/deviceList/types';
import { formatNumber } from '../../../lib/i18n/format';
import { cn, formatRelativeTime } from '../../../lib/utils';
import type { ListColumn } from '../../shared/list/types';
import { CountValue, NotReported, Pill, Unknown } from './cells';
import type { DeviceFactColumns } from './types';

/** Saved column choices and links name these ids: they never change. */
export const ONEDRIVE_COLUMN_IDS = {
  signedIn: 'onedriveSignedIn',
  filesOnDemand: 'onedriveFilesOnDemand',
  kfm: 'onedriveKfm',
  mounted: 'onedriveMounted',
  entitled: 'onedriveEntitled',
  drift: 'onedriveDrift',
  lastReported: 'onedriveLastReported',
} as const;

type State = DeviceListOneDriveProjection;
type Count = 'mountedCount' | 'entitledCount' | 'driftCount';

/** The row's reported OneDrive state; null for a device that reported none. */
function onedriveOf(row: DeviceRow): State | null {
  if (row.class !== 'agent') return null;
  const state = row.projections?.onedrive as State | null | undefined;
  return state?.reported ? state : null;
}

const count = (value: number | null) => (typeof value === 'number' ? value : null);
const yesNo = (value: boolean | null) => (typeof value === 'boolean' ? String(value) : null);

/** One column over the reported state: a device without one reads "Not reported" in all of them. */
function column(
  key: keyof typeof ONEDRIVE_COLUMN_IDS,
  label: string,
  sortKey: string,
  field: keyof State,
  { testId, value, cell, align }: {
    testId: string;
    value(state: State): string | number | null;
    cell(state: State, testId: string): ReactNode;
    align?: 'right';
  },
): ListColumn<DeviceRow> {
  const id = ONEDRIVE_COLUMN_IDS[key];
  return {
    id,
    label,
    sortKey,
    card: 'field',
    ...(align ? { align } : {}),
    testId: `device-col-${id}`,
    exportProjection: { projection: 'onedrive', field },
    exportValue: (row) => {
      const state = onedriveOf(row);
      return state ? value(state) : null;
    },
    cell: (row) => {
      const state = onedriveOf(row);
      const cellId = `${testId}-${row.id}`;
      return state ? cell(state, cellId) : <NotReported testId={cellId} />;
    },
  };
}

const countColumn = (key: 'mounted' | 'entitled' | 'drift', label: string, field: Count, warnAbove?: number) =>
  column(key, label, `onedrive.${field}`, field, {
    testId: `onedrive-${key}`,
    align: 'right',
    value: (state) => count(state[field]),
    cell: (state, testId) => <CountValue value={state[field]} testId={testId} warnAbove={warnAbove} />,
  });

/** The OneDrive facts on every full device list; the OneDrive page shows the same columns. */
export const ONEDRIVE_FACT_COLUMNS: DeviceFactColumns = {
  columns: (t) => [
    column('signedIn', t('factsOnedrive:columns.signedIn'), 'onedrive.signedIn', 'signedIn', {
      testId: 'onedrive-signed-in',
      value: (state) => yesNo(state.signedIn),
      cell: ({ signedIn }, testId) => {
        if (typeof signedIn !== 'boolean') return <Unknown testId={testId} />;
        return signedIn
          ? <Pill tone="green" testId={testId}>{t('common:longTail.onedrive.values.signedIn')}</Pill>
          : <Pill tone="slate" testId={testId}>{t('common:longTail.onedrive.values.notSignedIn')}</Pill>;
      },
    }),
    column('filesOnDemand', t('factsOnedrive:columns.filesOnDemandOn'), 'onedrive.filesOnDemandOn', 'filesOnDemandOn', {
      testId: 'onedrive-fod',
      value: (state) => yesNo(state.filesOnDemandOn),
      cell: ({ filesOnDemandOn: on }, testId) => {
        if (typeof on !== 'boolean') return <Unknown testId={testId} />;
        return <span data-testid={testId}>{on ? t('factsOnedrive:values.on') : t('factsOnedrive:values.off')}</span>;
      },
    }),
    // Sorted by the share redirected, so 3 of 3 stands above 4 of 10. `onedrive.kfmRedirected`, the number, stays valid in old links.
    column('kfm', t('factsOnedrive:columns.kfmRedirected'), 'onedrive.kfmShare', 'kfmRedirected', {
      testId: 'onedrive-kfm',
      value: (state) => count(state.kfmRedirected),
      cell: ({ kfmFolders: folders, kfmRedirected: redirected, kfmProtected }, testId) => {
        if (typeof folders !== 'number' || typeof redirected !== 'number') return <Unknown testId={testId} />;
        if (folders === 0) return <span data-testid={testId} className="text-muted-foreground">{t('common:longTail.onedrive.values.noFolders')}</span>;
        return (
          <span data-testid={testId} className={cn('tabular-nums', kfmProtected === true ? 'text-success-ink' : 'text-warning-ink')}>
            {t('common:longTail.onedrive.values.redirected', { redirected: formatNumber(redirected), total: formatNumber(folders) })}
          </span>
        );
      },
    }),
    countColumn('mounted', t('factsOnedrive:columns.mountedCount'), 'mountedCount'),
    countColumn('entitled', t('factsOnedrive:columns.entitledCount'), 'entitledCount'),
    countColumn('drift', t('factsOnedrive:columns.driftCount'), 'driftCount', 0),
    column('lastReported', t('factsOnedrive:columns.lastReportedAt'), 'onedrive.lastReportedAt', 'lastReportedAt', {
      testId: 'onedrive-reported',
      value: (state) => state.lastReportedAt,
      cell: ({ lastReportedAt }, testId) => {
        const date = lastReportedAt ? new Date(lastReportedAt) : null;
        if (!date || Number.isNaN(date.getTime())) return <Unknown testId={testId} />;
        return <span data-testid={testId} className="whitespace-nowrap text-muted-foreground">{formatRelativeTime(date)}</span>;
      },
    }),
  ],
  defaultColumns: Object.values(ONEDRIVE_COLUMN_IDS),
  filterLabels: (t) => ({
    'onedrive.reported': { label: t('factsOnedrive:fields.reported') },
    'onedrive.signedIn': { label: t('factsOnedrive:fields.signedIn') },
    'onedrive.filesOnDemandOn': { label: t('factsOnedrive:fields.filesOnDemandOn') },
    'onedrive.kfmProtected': { label: t('factsOnedrive:fields.kfmProtected') },
    'onedrive.kfmFolders': { label: t('factsOnedrive:fields.kfmFolders') },
    'onedrive.kfmRedirected': { label: t('factsOnedrive:fields.kfmRedirected') },
    'onedrive.mountedCount': { label: t('factsOnedrive:fields.mountedCount') },
    'onedrive.entitledCount': { label: t('factsOnedrive:fields.entitledCount') },
    'onedrive.driftCount': { label: t('factsOnedrive:fields.driftCount') },
    'onedrive.lastReportedAt': { label: t('factsOnedrive:fields.lastReportedAt') },
  }),
};
