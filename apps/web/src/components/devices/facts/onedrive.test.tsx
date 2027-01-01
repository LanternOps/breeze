import { cleanup, render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { TFunction } from 'i18next';
import { DEVICE_FACTS, DEVICE_LIST_COLUMN_IDS, DEVICE_LIST_PROJECTION_SORT_KEYS, type DeviceListOneDriveProjection } from '@breeze/shared';

import { i18n } from '../../../lib/i18n';
import type { DeviceRow } from '../../../lib/deviceList/types';
import { missingAppsColumns } from '../../patches/missingAppsList';
import { patchComplianceColumns } from '../../patches/patchDeviceList';
import { vendorUpdatesColumns } from '../../patches/vendorUpdatesList';
import { postureColumns } from '../fleetPostureList';
import { summary, uuid } from '../list/deviceListTestKit';
import { factFilterFields } from './factRequest';
import { DEVICE_FACT_COLUMNS } from './index';
import { ONEDRIVE_COLUMN_IDS, ONEDRIVE_FACT_COLUMNS } from './onedrive';

// The OneDrive facts on every device list (#15690).

const t = i18n.t.bind(i18n) as unknown as TFunction;
const columns = ONEDRIVE_FACT_COLUMNS.columns(t);
const REPORTED: DeviceListOneDriveProjection = {
  reported: true, signedIn: true, filesOnDemandOn: true, oneDriveVersion: null, kfmFolders: 3, kfmRedirected: 3, kfmProtected: true,
  mountedCount: 2, entitledCount: 4, driftCount: 0, lastReportedAt: new Date(Date.now() - 3 * 3_600_000).toISOString(),
};
const NOTHING: DeviceListOneDriveProjection = {
  reported: false, signedIn: null, filesOnDemandOn: null, oneDriveVersion: null, kfmFolders: null, kfmRedirected: null, kfmProtected: null,
  mountedCount: null, entitledCount: null, driftCount: null, lastReportedAt: null,
};
const row = (state: DeviceListOneDriveProjection | null) => summary(1, { projections: { onedrive: state } }) as DeviceRow;

/** Every column's text for a device in this state, by the column's id. */
function cellsOf(state: DeviceListOneDriveProjection | null): Record<string, string> {
  const texts = Object.fromEntries(columns.map((col) => {
    render(<>{col.cell(row(state))}</>);
    const text = document.body.textContent ?? '';
    cleanup();
    return [col.id, text];
  }));
  return texts;
}
const each = (text: string) => Object.fromEntries(Object.values(ONEDRIVE_COLUMN_IDS).map((id) => [id, text]));

describe('the OneDrive columns', () => {
  it('each column shows Not reported, Unknown, and its value, 0 as a number', () => {
    expect(cellsOf(NOTHING)).toEqual(each('Not reported'));
    expect(cellsOf(null)).toEqual(each('Not reported'));
    expect(cellsOf({ ...NOTHING, reported: true })).toEqual(each('Unknown'));
    expect(cellsOf(REPORTED)).toEqual({
      onedriveSignedIn: 'Signed in', onedriveFilesOnDemand: 'On', onedriveKfm: '3/3 redirected',
      onedriveMounted: '2', onedriveEntitled: '4', onedriveDrift: '0', onedriveLastReported: expect.stringMatching(/3.*ago/),
    });
    expect(cellsOf({ ...REPORTED, signedIn: false, filesOnDemandOn: false, kfmFolders: 0, kfmRedirected: 0, kfmProtected: false, mountedCount: 0, entitledCount: 0, driftCount: 2 }))
      .toMatchObject({
        onedriveSignedIn: 'Not signed in', onedriveFilesOnDemand: 'Off', onedriveKfm: 'No folders',
        onedriveMounted: '0', onedriveEntitled: '0', onedriveDrift: '2',
      });
  });

  it('folders are unknown when either count is, and a time that is no time is unknown', () => {
    expect(cellsOf({ ...REPORTED, kfmFolders: null }).onedriveKfm).toBe('Unknown');
    expect(cellsOf({ ...REPORTED, kfmRedirected: null }).onedriveKfm).toBe('Unknown');
    expect(cellsOf({ ...REPORTED, lastReportedAt: 'soon' }).onedriveLastReported).toBe('Unknown');
  });

  it('drift above 0 and folders not all redirected stand out', () => {
    const classOf = (id: string, state: DeviceListOneDriveProjection, testId: string) => {
      render(<>{columns.find((col) => col.id === id)!.cell(row(state))}</>);
      const { className } = screen.getByTestId(`${testId}-${uuid(1)}`);
      cleanup();
      return className;
    };
    expect(classOf('onedriveDrift', { ...REPORTED, driftCount: 1 }, 'onedrive-drift')).toContain('text-warning-ink');
    expect(classOf('onedriveDrift', REPORTED, 'onedrive-drift')).not.toContain('text-warning-ink');
    expect(classOf('onedriveKfm', { ...REPORTED, kfmRedirected: 1, kfmProtected: false }, 'onedrive-kfm')).toContain('text-warning-ink');
    expect(classOf('onedriveKfm', REPORTED, 'onedrive-kfm')).toContain('text-success-ink');
  });

  it('column ids are the ones people saved, all on by default, and no id is used by another list', () => {
    const ids = ['onedriveSignedIn', 'onedriveFilesOnDemand', 'onedriveKfm', 'onedriveMounted', 'onedriveEntitled', 'onedriveDrift', 'onedriveLastReported'];
    expect(columns.map((col) => col.id)).toEqual(ids);
    expect(ONEDRIVE_FACT_COLUMNS.defaultColumns).toEqual(ids);
    const others = [
      ...DEVICE_LIST_COLUMN_IDS,
      ...Object.values(DEVICE_FACT_COLUMNS).filter((family) => family !== ONEDRIVE_FACT_COLUMNS).flatMap((family) => family.columns(t).map((col) => col.id)),
      ...[missingAppsColumns, patchComplianceColumns, vendorUpdatesColumns, postureColumns].flatMap((page) => page(t as never).map((col) => col.id)),
    ];
    expect(others.filter((id) => ids.includes(id))).toEqual([]);
  });

  it('each column has a name of its own, a sort the server knows and a value for the file', () => {
    expect(columns.map((col) => col.label)).toEqual([
      'OneDrive sign-in', 'Files On-Demand', 'Folder backup', 'Mounted libraries', 'Entitled libraries', 'Library drift', 'OneDrive last report',
    ]);
    expect(columns.map((col) => col.sortKey)).toEqual([
      'onedrive.signedIn', 'onedrive.filesOnDemandOn', 'onedrive.kfmShare', 'onedrive.mountedCount', 'onedrive.entitledCount', 'onedrive.driftCount', 'onedrive.lastReportedAt',
    ]);
    for (const col of columns) expect(DEVICE_LIST_PROJECTION_SORT_KEYS as readonly string[]).toContain(col.sortKey);
    expect(columns.map((col) => col.exportProjection)).toEqual(
      ['signedIn', 'filesOnDemandOn', 'kfmRedirected', 'mountedCount', 'entitledCount', 'driftCount', 'lastReportedAt'].map((field) => ({ projection: 'onedrive', field })),
    );
  });

  it('no column takes the place of the Status on a phone card', () => {
    // A card has one second line, and Status holds it on the Devices page: another column asking for it would not be drawn at all.
    for (const col of columns) expect(col.card, col.id).toBe('field');
  });
});

it('filter fields equal the shared definitions', () => {
  const labels = ONEDRIVE_FACT_COLUMNS.filterLabels(t);
  const { fields } = DEVICE_FACTS.onedrive;
  expect(Object.keys(labels)).toEqual(fields.map((fact) => fact.key));
  const answer = { families: { onedrive: { list: true, group: false } }, searchAlso: [], limits: { projections: 3, exportProjectionColumns: 24, classAllSort: false } };
  const offered = factFilterFields('onedrive', { answer }, labels, 'OneDrive');
  expect(offered.map(({ key, type, operators }) => ({ key, type, operators }))).toEqual(fields.map(({ key, type, operators }) => ({ key, type, operators: [...operators] })));
  expect(Object.fromEntries(offered.map((field) => [field.key, field.label]))).toEqual({
    'onedrive.reported': 'OneDrive report', 'onedrive.signedIn': 'OneDrive sign-in', 'onedrive.filesOnDemandOn': 'Files On-Demand',
    'onedrive.kfmProtected': 'All folders protected', 'onedrive.kfmFolders': 'Folders found', 'onedrive.kfmRedirected': 'Folders redirected',
    'onedrive.mountedCount': 'Mounted libraries', 'onedrive.entitledCount': 'Entitled libraries', 'onedrive.driftCount': 'Library drift',
    'onedrive.lastReportedAt': 'OneDrive last report',
  });
});
