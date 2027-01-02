import { useTranslation } from 'react-i18next';
import { useOpensRecords } from '../../../hooks/useOpensRecords';
import { useOrgScope } from '../../../hooks/useOrgScope';
import { deviceSecondaryHostname } from '../../../lib/deviceDisplayLabel';
import { cn } from '../../../lib/utils';
import { EntityLink } from '../EntityLink';
import { RowActions, type RowActionsProps } from './RowActions';
import type { RowFacts } from './types';

/** What a row that mentions a device knows about it. Only `id` and `name` are required. */
export interface DeviceCellDevice {
  id: string;
  name: string;
  /** `devices.hostname`; a second line, drawn when `name` is something else. */
  hostname?: string | null;
  /** `devices.status`; no dot is drawn when absent. */
  status?: string | null;
  orgId?: string | null;
  orgName?: string | null;
}

/**
 * The registry actions for the device, in the form the list's row menu takes:
 * `row` is what each action's `appliesTo` and `visibleFor` read, so it is the
 * device row the registry was built for.
 */
export interface DeviceCellRowActions<Row, Q> {
  row: Row;
  actions: RowActionsProps<Row, Q>['actions'];
  permits: RowActionsProps<Row, Q>['permits'];
  getRowFacts?: (row: Row) => RowFacts;
}

export interface DeviceCellProps<Row = unknown, Q = unknown> {
  device: DeviceCellDevice;
  /** Row actions for the device (rule 3); with none left for the viewer no menu is drawn. */
  rowActions?: DeviceCellRowActions<Row, Q>;
  /** Overrides the organization line; by default it shows in the all-organizations view. */
  showOrg?: boolean;
  /** -1 inside a row that already opens its record on Enter, so the row costs one tab stop. */
  linkTabIndex?: number;
  className?: string;
}

const DOT_CLASS: Record<string, string> = {
  online: 'bg-success',
  offline: 'bg-destructive',
  maintenance: 'bg-warning',
  quarantined: 'bg-warning',
  updating: 'bg-info',
};
const DOT_FALLBACK = 'bg-muted-foreground';

/**
 * The standard device cell for a table whose rows mention a device without
 * being devices (a run, an alert, a deployment result): the device name as a
 * link, a status dot, the hostname under a display name, the organization in
 * the all-organizations view, and the same row menu a device list row has. Group C of the shared list feature
 * (docs/superpowers/specs/web-ui/2026-12-11-shared-list-component-spec.md §3.11).
 */
export function DeviceCell<Row = unknown, Q = unknown>({ device, rowActions, showOrg, linkTabIndex, className }: DeviceCellProps<Row, Q>) {
  const { t } = useTranslation(['devices', 'common']);
  const scope = useOrgScope();
  const opens = useOpensRecords();
  const orgVisible = (showOrg ?? scope.scope === 'all') && Boolean(device.orgName) && Boolean(device.orgId);
  const status = device.status ?? null;
  const secondaryHostname = deviceSecondaryHostname(device.name, device.hostname);

  return (
    <div className={cn('flex min-w-0 items-center justify-between gap-2', className)}>
      <div className="min-w-0">
        <div className="flex min-w-0 items-center gap-2">
          {status && (
            <span
              data-testid={`device-cell-status-${device.id}`}
              data-status={status}
              className="inline-flex shrink-0 items-center"
            >
              <span aria-hidden="true" className={cn('h-2 w-2 rounded-full', DOT_CLASS[status] ?? DOT_FALLBACK)} />
              <span className="sr-only">{t(/* i18n-dynamic */ `devices:deviceList.statuses.full.${status}`, { defaultValue: status })}</span>
            </span>
          )}
          <span className="min-w-0 truncate text-sm font-medium">
            <EntityLink kind="device" id={device.id} name={device.name} tabIndex={linkTabIndex} />
          </span>
        </div>
        {secondaryHostname && (
          <span className="block truncate text-xs text-muted-foreground" title={secondaryHostname}>
            {secondaryHostname}
          </span>
        )}
        {orgVisible && (
          <div className="truncate text-xs">
            <EntityLink kind="org" id={opens.org ? device.orgId! : ''} name={device.orgName!} tone="muted" tabIndex={linkTabIndex} />
          </div>
        )}
      </div>
      {rowActions && (
        // The menu and its button belong to the device, not the row: a row that opens on a click leaves
        // out `[data-row-menu], [role="menu"]`. The click itself goes on, for the page's router.
        <span data-row-menu="">
          <RowActions
            row={rowActions.row}
            rowId={device.id}
            rowLabel={device.name}
            actions={rowActions.actions}
            permits={rowActions.permits}
            getRowFacts={rowActions.getRowFacts}
            testId="device-cell"
          />
        </span>
      )}
    </div>
  );
}
