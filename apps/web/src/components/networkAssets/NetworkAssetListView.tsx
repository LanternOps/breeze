// The one list of network assets, for Discovery, Monitoring and Printers. A page
// gives it a source, its filter and a starting order; the columns, the row menu
// and the selection are the same on all three.
import '@/lib/i18n';
import { useCallback, useMemo, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { NetworkAssetListRow, PermissionAction, PermissionResource } from '@breeze/shared';
import { useOrgScope } from '@/hooks/useOrgScope';
import { usePermissions } from '@/lib/permissions';
import { NetworkAssetRowActions } from '../devices/networkDevice/NetworkAssetRowActions';
import type { ListFilterHashState } from '../shared/filter/useListFilterHash';
import type { LegacySortKeys } from '../shared/list/legacySortKeys';
import type { ListStateOverrides } from '../shared/list/ListStates';
import { ObjectList } from '../shared/list/ObjectList';
import type { ListSort } from '../shared/list/parts';
import type { ListSource, ObjectAction } from '../shared/list/types';
import { networkAssetRowFacts } from './networkAssetBulkActions';
import { assetRowLabel, DEFAULT_ASSET_COLUMNS, networkAssetColumns, type NetworkAssetPage } from './networkAssetColumns';
import type { NetworkAssetQuery } from './networkAssetSource';
import { NetworkAssetTiles, type AssetTile } from './NetworkAssetTiles';

export type { AssetTile };

export interface NetworkAssetListViewProps {
  page: NetworkAssetPage;
  /** `network-assets.discovery`, `.monitoring` or `.printers`. */
  listId: string;
  hashPrefix?: string;
  source: ListSource<NetworkAssetListRow, NetworkAssetQuery>;
  sourceKey?: string;
  defaultSort: ListSort;
  legacySortKeys: LegacySortKeys;
  /** The page holds filter and search: `useListFilterHash` with the same `hashPrefix`, the source's `supports` and the old filter keys. */
  filterState: ListFilterHashState;
  tiles?: AssetTile[];
  filterBar: ReactNode;
  bulkActions?: ObjectAction<NetworkAssetListRow, NetworkAssetQuery>[];
  onViewDetails?(row: NetworkAssetListRow): void;
  /** After a change from a row's menu: read the list (`refreshToken`) and the numbers again. */
  onChanged(): void;
  refreshToken?: number;
  /** A change clears the ticks: raise it when a bulk action is done, since the list keeps them. */
  selectionKey?: string;
  onSortedRows?(rows: NetworkAssetListRow[]): void;
  /** Printers: no run-out date is known, because the supply history could not be read. */
  supplyHistoryMissing?: boolean;
  states?: ListStateOverrides;
}

const TEST_ID = 'network-assets';
const NO_ACTIONS: ObjectAction<NetworkAssetListRow, NetworkAssetQuery>[] = [];

/** What the row menu knows of the polling. */
function snmpOf({ facts, printer }: NetworkAssetListRow): { configured: boolean; isActive: boolean } | undefined {
  if (facts) return { configured: facts.snmp !== null, isActive: facts.snmp?.isActive === true };
  // "Not monitored" also stands for a paused printer that never reported, so the
  // row cannot tell which it is: its menu leaves polling to the settings.
  return printer && { configured: printer.state !== 'not_monitored', isActive: printer.stateReason !== 'paused' };
}

export default function NetworkAssetListView({
  page, listId, hashPrefix, source, sourceKey, defaultSort, legacySortKeys, filterState, tiles, filterBar,
  bulkActions = NO_ACTIONS, onViewDetails, onChanged, refreshToken, selectionKey, onSortedRows, supplyHistoryMissing, states,
}: NetworkAssetListViewProps) {
  const { t } = useTranslation(['networkAssets', 'common', 'monitoring', 'discovery']);
  const { can } = usePermissions();
  const allOrgs = useOrgScope().scope !== 'org';
  const [forbidden, setForbidden] = useState(false);

  const columns = useMemo(
    () => networkAssetColumns(t, page, { supplyHistoryMissing, allOrgs }),
    [t, page, supplyHistoryMissing, allOrgs],
  );
  // One organization has no Organization column, so an order by it would not be seen anywhere.
  const sortKeys = useMemo(
    () => new Set(columns.flatMap(({ sortKey }) => (sortKey && (allOrgs || sortKey !== 'organization') ? [sortKey] : []))),
    [columns, allOrgs],
  );
  const rowLabel = useCallback((row: NetworkAssetListRow) => assetRowLabel(row, allOrgs), [allOrgs]);
  // Without an action to run on them, rows are not ticked.
  const mayRun = ({ permission }: ObjectAction<NetworkAssetListRow, NetworkAssetQuery>) => {
    if (!permission) return true;
    const [resource, action] = permission.split(':');
    return can(resource as PermissionResource, action as PermissionAction);
  };

  return (
    <div className="space-y-4">
      {tiles && tiles.length > 0 && !forbidden && <NetworkAssetTiles tiles={tiles} filterState={filterState} />}
      <ObjectList<NetworkAssetListRow, NetworkAssetQuery>
        listId={listId}
        hashPrefix={hashPrefix}
        label={t('networkAssets:tableLabel')}
        object={t('networkAssets:object')}
        columns={columns}
        defaultColumns={DEFAULT_ASSET_COLUMNS[page]}
        source={source}
        sourceKey={sourceKey}
        getRowId={(row) => row.id}
        getRowLabel={rowLabel}
        getRowFacts={networkAssetRowFacts}
        rowSelection={bulkActions.some((action) => action.surfaces.includes('bulk') && mayRun(action))}
        actions={bulkActions}
        toolbar={filterBar}
        states={states}
        filterState={filterState}
        legacySortKeys={legacySortKeys}
        defaultSort={defaultSort}
        sortAllowed={(key) => sortKeys.has(key)}
        refreshToken={refreshToken}
        selectionKey={selectionKey}
        onSortedRows={onSortedRows}
        onForbiddenChange={setForbidden}
        openRowOnEnter
        renderRowActions={(row) => (
          <NetworkAssetRowActions
            asset={{ id: row.id, name: rowLabel(row), ipAddress: row.ipAddress }}
            // Ports that were not checked say nothing: the button then finds out on a press.
            webPages={row.facts?.webPages.state === 'unchecked' ? undefined : row.facts?.webPages.pages}
            snmp={snmpOf(row)}
            approvalStatus={row.facts?.approvalStatus}
            onViewDetails={onViewDetails && (() => onViewDetails(row))}
            onChanged={onChanged}
          />
        )}
        testId={TEST_ID}
      />
    </div>
  );
}
