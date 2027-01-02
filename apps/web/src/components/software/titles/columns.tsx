import { useState, type ReactNode } from 'react';
import { i18n } from '../../../lib/i18n';
import { formatNumber } from '../../../lib/i18n/format';
import { formatDateTime } from '../../../lib/dateTimeFormat';
import type { ListColumn } from '../../shared/list/types';
import { versionsWithDeviceList } from '../softwareDeviceList';
import { titleRowId, type PolicyStatus, type SoftwareTitleRow } from './types';

export interface SoftwareTitleColumnOptions {
  /** Opens the devices drawer for the title, or for one version of it. */
  onOpen(row: SoftwareTitleRow, version?: string): void;
  /** Extra lines under the policy badge (the registry's SOFTWARE_TITLE_STATUS_LINES); null entries draw nothing. */
  statusLines: ReadonlyArray<(row: SoftwareTitleRow) => ReactNode | null>;
}

export const SOFTWARE_TITLE_DEFAULT_COLUMNS: string[] = ['name', 'vendor', 'deviceCount', 'versions', 'policyStatus'];

const BADGE_CLASS: Record<PolicyStatus, string> = {
  allowed: 'bg-green-100 text-green-700 border-green-300',
  blocked: 'bg-red-100 text-red-700 border-red-300',
  audit: 'bg-yellow-100 text-yellow-700 border-yellow-300',
  no_policy: 'bg-muted text-muted-foreground border-muted',
};

function statusLabel(status: PolicyStatus, allowedRequired = false): string {
  switch (status) {
    case 'allowed':
      if (allowedRequired) return i18n.t('policies:software.softwareInventory.allowedRequired');
      return i18n.t('policies:software.softwareInventory.allowed');
    case 'blocked':
      return i18n.t('policies:software.softwareInventory.blocked');
    case 'audit':
      return i18n.t('policies:software.softwareInventory.audit');
    default:
      return i18n.t('policies:software.softwareInventory.noPolicy');
  }
}

function knownStatus(status: string): PolicyStatus {
  return status === 'allowed' || status === 'blocked' || status === 'audit' ? status : 'no_policy';
}

const VERSIONS_SHOWN = 3;
const VERSION_CLASS = 'inline-flex items-center rounded-full border bg-muted/30 px-2 py-0.5 text-xs';

/** The most frequent versions, and on request all of them; each opens the devices that have it. */
function VersionsCell({ row, onOpen }: { row: SoftwareTitleRow; onOpen: SoftwareTitleColumnOptions['onOpen'] }) {
  const [all, setAll] = useState(false);
  const { versions } = row;
  if (versions.length === 0) return <span className="text-xs text-muted-foreground">-</span>;
  const withList = versionsWithDeviceList(versions);
  return (
    <div className="flex flex-wrap gap-1">
      {(all ? versions : versions.slice(0, VERSIONS_SHOWN)).map(({ version, count }) => {
        const formatted = formatNumber(count);
        const text = <>{version}<span className="ml-1 text-muted-foreground">({formatted})</span></>;
        return withList.has(version) ? (
          <button
            key={version}
            type="button"
            onClick={() => onOpen(row, version)}
            aria-label={i18n.t('policies:software.softwareInventory.showVersionDevices', { version, formatted })}
            className={`${VERSION_CLASS} hover:bg-muted`}
          >
            {text}
          </button>
        ) : (
          <span key={version} className={VERSION_CLASS}>{text}</span>
        );
      })}
      {versions.length > VERSIONS_SHOWN && (
        <button
          type="button"
          aria-expanded={all}
          onClick={() => setAll(!all)}
          className="inline-flex items-center px-1 text-xs text-primary hover:underline"
        >
          {all
            ? i18n.t('policies:software.softwareInventory.fewerVersions')
            : i18n.t('policies:software.softwareInventory.moreVersions', { formatted: formatNumber(versions.length - VERSIONS_SHOWN) })}
        </button>
      )}
    </div>
  );
}

export function softwareTitleColumns(opts: SoftwareTitleColumnOptions): ListColumn<SoftwareTitleRow>[] {
  const { onOpen, statusLines } = opts;
  return [
    {
      id: 'name',
      label: i18n.t('common:labels.name'),
      sortKey: 'name',
      locked: true,
      card: 'title',
      exportValue: (row) => row.name,
      cell: (row) => (
        <>
          <button
            type="button"
            onClick={() => onOpen(row)}
            className="font-medium text-primary hover:underline text-left"
            data-testid={`software-title-name-${titleRowId(row)}`}
          >
            {row.name}
          </button>
          {!!row.perUserDeviceCount && (
            <span
              className="ml-2 inline-flex rounded-full border px-2 py-0.5 text-xs text-muted-foreground"
              title={i18n.t('policies:software.softwareInventory.perUserTitle')}
              data-testid={`software-title-per-user-${titleRowId(row)}`}
            >
              {i18n.t('policies:software.softwareInventory.perUser', { count: row.perUserDeviceCount, formatted: formatNumber(row.perUserDeviceCount) })}
            </span>
          )}
          {row.storeApp && (
            <span
              className="ml-2 inline-flex rounded-full border px-2 py-0.5 text-xs text-muted-foreground"
              title={i18n.t('policies:software.softwareInventory.storeAppTitle')}
              data-testid={`software-title-store-app-${titleRowId(row)}`}
            >
              {i18n.t('policies:software.softwareInventory.storeApp')}
            </span>
          )}
        </>
      ),
    },
    {
      id: 'vendor',
      label: i18n.t('policies:software.softwareInventory.vendor'),
      sortKey: 'vendor',
      card: 'subtitle',
      exportValue: (row) => row.vendor,
      cell: (row) => row.vendor || '-',
    },
    {
      id: 'deviceCount',
      label: i18n.t('policies:software.softwareInventory.devices'),
      sortKey: 'deviceCount',
      card: 'field',
      exportValue: (row) => row.deviceCount,
      cell: (row) => (
        <button
          type="button"
          onClick={() => onOpen(row)}
          className="inline-flex items-center rounded-full border bg-muted/50 px-2.5 py-0.5 text-xs font-medium hover:bg-muted"
          data-testid={`software-title-devices-${titleRowId(row)}`}
        >
          {formatNumber(row.deviceCount)}
        </button>
      ),
    },
    {
      id: 'versions',
      label: i18n.t('policies:software.softwareInventory.versions'),
      card: 'field',
      exportValue: (row) => (row.versions.length > 0 ? row.versions.map((v) => v.version).join(', ') : null),
      cell: (row) => <VersionsCell row={row} onOpen={onOpen} />,
    },
    {
      id: 'firstSeen',
      label: i18n.t('policies:software.softwareInventory.firstSeen'),
      defaultVisible: false,
      card: 'field',
      exportValue: (row) => row.firstSeen,
      cell: (row) => formatDateTime(row.firstSeen, { fallback: '-' }),
    },
    {
      id: 'lastSeen',
      label: i18n.t('policies:software.deviceDrawer.lastSeen'),
      sortKey: 'lastSeen',
      defaultVisible: false,
      card: 'field',
      exportValue: (row) => row.lastSeen,
      cell: (row) => formatDateTime(row.lastSeen, { fallback: '-' }),
    },
    {
      id: 'policyStatus',
      label: i18n.t('policies:software.softwareInventory.policyStatus'),
      card: 'field',
      exportValue: (row) => row.policyStatus,
      cell: (row) => {
        const status = knownStatus(row.policyStatus);
        return (
          <div className="flex flex-col items-start gap-1" data-testid={`software-title-status-${titleRowId(row)}`}>
            <span
              className={`inline-flex items-center rounded-full border px-2.5 py-0.5 text-xs font-medium ${BADGE_CLASS[status]}`}
            >
              {statusLabel(status, row.allowedRequired === true)}
            </span>
            {statusLines.map((line, i) => {
              const node = line(row);
              // `empty:hidden`: a line whose component draws nothing takes no room under the badge.
              return node == null ? null : <div key={i} className="empty:hidden">{node}</div>;
            })}
          </div>
        );
      },
    },
  ];
}
