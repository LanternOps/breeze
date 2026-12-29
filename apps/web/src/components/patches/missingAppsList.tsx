/**
 * What the Patches page's Missing apps tab gives the shared device list
 * (#14618 item 2): the `brokenInstall` projection and its Missing app column,
 * so the list says which app each device is missing after an update, and from
 * which version, without opening the device.
 */
import type { TFunction } from 'i18next';
import type { DeviceListBrokenInstallProjection, DeviceListQuery } from '@breeze/shared';
import type { DeviceRow } from '../../lib/deviceList/types';
import type { ListColumn } from '../shared/list/types';

// Keys are namespace-qualified (`patches:`) so the key-usage guard resolves them;
// this module has no useTranslation() of its own.
type T = TFunction<'patches'>;

/** The projection takes no arguments. */
export const MISSING_APPS_INCLUDE: NonNullable<DeviceListQuery['include']> = [{ name: 'brokenInstall' }];

/** The columns drawn until the user picks their own: the device, whose it is, and what it is missing. */
export const MISSING_APPS_DEFAULT_COLUMNS: readonly string[] = [
  'hostname',
  'organization',
  'site',
  'missingApp',
  'status',
  'lastSeen',
];

/** The row's open broken installs; null for a network or manual row, which has none. */
export function brokenInstallProjection(row: DeviceRow): DeviceListBrokenInstallProjection | null {
  if (row.class !== 'agent') return null;
  const value = row.projections?.brokenInstall as DeviceListBrokenInstallProjection | undefined;
  return value && value.count > 0 ? value : null;
}

/** One missing app: the package and versions, as the device's banner names them. */
function oneApp(projection: DeviceListBrokenInstallProjection, t: T): string {
  const name = projection.packageId ?? '?';
  const failedVersion = projection.failedVersion ?? '?';
  return projection.fromVersion
    ? t('patches:missingApps.app', { name, fromVersion: projection.fromVersion, failedVersion })
    : t('patches:missingApps.appNoPrevious', { name, failedVersion });
}

/** Missing app: the package and versions for one app, or how many when there are several (all named in the title). */
export function missingAppsColumns(t: T): ListColumn<DeviceRow>[] {
  return [
    {
      id: 'missingApp',
      label: t('patches:missingApps.columns.missingApp'),
      card: 'subtitle',
      testId: 'device-col-missingApp',
      exportProjection: { projection: 'brokenInstall', field: 'packages' },
      exportValue: (row) => brokenInstallProjection(row)?.packages ?? null,
      cell: (row) => {
        const projection = brokenInstallProjection(row);
        const testId = `missing-app-${row.id}`;
        if (!projection) {
          return <span className="text-muted-foreground" data-testid={testId}>–</span>;
        }
        if (projection.count > 1) {
          return (
            <span title={projection.packages ?? undefined} data-testid={testId}>
              {t('patches:missingApps.appCount', { count: projection.count })}
            </span>
          );
        }
        return <span data-testid={testId}>{oneApp(projection, t)}</span>;
      },
    },
  ];
}
