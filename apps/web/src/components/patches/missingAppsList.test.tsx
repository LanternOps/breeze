import { render, screen } from '@testing-library/react';
import { useTranslation } from 'react-i18next';
import { describe, expect, it } from 'vitest';
import '@/lib/i18n';
import type { DeviceListBrokenInstallProjection } from '@breeze/shared';
import type { DeviceRow } from '../../lib/deviceList/types';
import {
  MISSING_APPS_DEFAULT_COLUMNS,
  MISSING_APPS_INCLUDE,
  missingAppsColumns,
} from './missingAppsList';

const projection = (over: Partial<DeviceListBrokenInstallProjection> = {}): DeviceListBrokenInstallProjection => ({
  count: 1,
  packages: 'Zoom.Zoom',
  packageId: 'Zoom.Zoom',
  fromVersion: '6.3.9.1100',
  failedVersion: '6.4.1.1234',
  ...over,
});
const row = (value: DeviceListBrokenInstallProjection | undefined, cls = 'agent') =>
  ({ id: 'd1', class: cls, projections: value ? { brokenInstall: value } : {} }) as unknown as DeviceRow;

/** Renders the Missing app cell with the real `patches` translations. */
function Cell({ device }: { device: DeviceRow }) {
  const { t } = useTranslation('patches');
  const column = missingAppsColumns(t).find((c) => c.id === 'missingApp')!;
  return <>{column.cell(device)}</>;
}

const cellText = (device: DeviceRow) => {
  render(<Cell device={device} />);
  return screen.getByTestId('missing-app-d1');
};

describe('Missing apps list (#14618 item 2)', () => {
  it('reads the brokenInstall projection and shows its column by default, after the device', () => {
    expect(MISSING_APPS_INCLUDE).toEqual([{ name: 'brokenInstall' }]);
    expect(MISSING_APPS_DEFAULT_COLUMNS).toContain('missingApp');
    expect(MISSING_APPS_DEFAULT_COLUMNS.indexOf('missingApp')).toBeGreaterThan(MISSING_APPS_DEFAULT_COLUMNS.indexOf('hostname'));
  });

  it('names the app and both versions for one missing app', () => {
    expect(cellText(row(projection())).textContent).toBe('Zoom.Zoom 6.3.9.1100 → 6.4.1.1234');
  });

  it('names the app and the failed version when the previous version is not known', () => {
    const cell = cellText(row(projection({ fromVersion: null })));
    expect(cell.textContent).toBe('Zoom.Zoom → 6.4.1.1234');
    expect(cell.textContent).not.toContain('null');
  });

  it('counts the apps when a device has more than one, and lists them in the title', () => {
    const cell = cellText(row(projection({ count: 3, packages: 'Git.Git, Mozilla.Firefox, Zoom.Zoom', packageId: 'Git.Git' })));
    expect(cell.textContent).toBe('3 apps');
    expect(cell.getAttribute('title')).toBe('Git.Git, Mozilla.Firefox, Zoom.Zoom');
  });

  it('shows a dash for a device with no open record', () => {
    expect(cellText(row(projection({ count: 0, packages: null, packageId: null, fromVersion: null, failedVersion: null }))).textContent).toBe('–');
  });

  it('dashes a network row, which has no broken installs', () => {
    expect(cellText(row(undefined, 'network')).textContent).toBe('–');
  });

  it('exports every open package of the device', () => {
    const column = missingAppsColumns(((key: string) => key) as never).find((c) => c.id === 'missingApp')!;
    expect(column.exportProjection).toEqual({ projection: 'brokenInstall', field: 'packages' });
    expect(column.exportValue!(row(projection({ count: 2, packages: 'Git.Git, Zoom.Zoom' })))).toBe('Git.Git, Zoom.Zoom');
    expect(column.exportValue!(row(undefined, 'network'))).toBeNull();
  });
});
