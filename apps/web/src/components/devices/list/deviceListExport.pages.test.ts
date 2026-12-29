/**
 * #14311: a page that mounts the shared list with its own columns exports them.
 * Every visible column of a registered page is either a standard device column
 * the server writes or names the projection value the server writes; one with
 * neither would be dropped from the file, so this fails for it.
 */
import { describe, expect, it } from 'vitest';
import { DEVICE_LIST_COLUMN_IDS } from '@breeze/shared';
import type { ListColumn } from '../../shared/list/types';
import type { DeviceRow } from '../../../lib/deviceList/types';
import { onedriveColumns } from '../../onedrive/onedriveDeviceList';
import { patchComplianceColumns } from '../../patches/patchDeviceList';
import { vendorUpdatesColumns } from '../../patches/vendorUpdatesList';
import { missingAppsColumns } from '../../patches/missingAppsList';
import { SECURITY_FACT_COLUMNS } from '../facts/security';
import { postureColumns } from '../fleetPostureList';
import { findingMemberColumns } from '../../fleet/findingMembers';
import { softwareVersionColumn } from '../../software/softwareDeviceList';
import { exportPlan } from './deviceListExport';

const t = ((key: string) => key) as never;
const standard = new Set<string>(DEVICE_LIST_COLUMN_IDS);

const PAGES: Record<string, () => ListColumn<DeviceRow>[]> = {
  onedrive: () => onedriveColumns(t),
  // The four security pages, and every device list that shows the facts (#15690).
  securityFacts: () => SECURITY_FACT_COLUMNS.columns(t),
  patchCompliance: () => patchComplianceColumns(t),
  vendorUpdates: () => vendorUpdatesColumns(t),
  missingApps: () => missingAppsColumns(t),
  fleetPosture: () => postureColumns(t),
  findingMembers: () => findingMemberColumns(t),
  softwareDrawer: () => [softwareVersionColumn()],
};

describe('page columns of the shared device list export', () => {
  for (const [page, columns] of Object.entries(PAGES)) {
    it(`${page}: every column is a standard column or names its projection value`, () => {
      const cols = columns();
      expect(cols.length).toBeGreaterThan(0);
      const unmapped = cols.filter((col) => !standard.has(col.id) && !col.exportProjection).map((col) => col.id);
      expect(unmapped).toEqual([]);
      const visible = cols.map((col) => col.id);
      expect(exportPlan(visible, cols).omitted).toEqual([]);
    });
  }

  // A column id is a saved choice: two meanings of one id would show the wrong column (#15690).
  it('no page column has the id of a security fact, which any list can show', () => {
    const facts = new Set(SECURITY_FACT_COLUMNS.columns(t).map((col) => col.id));
    const taken = Object.entries(PAGES).flatMap(([page, columns]) =>
      (page === 'securityFacts' ? [] : columns().filter((col) => facts.has(col.id)).map((col) => `${page}: ${col.id}`)));
    expect(taken).toEqual([]);
    expect([...facts].filter((id) => standard.has(id))).toEqual([]);
  });

  it('plans the page column under the header the page shows, after the standard ones', () => {
    const cols = onedriveColumns(t);
    const plan = exportPlan(['hostname', 'onedriveSignedIn', 'onedriveMounted'], cols);
    expect(plan.columns).toEqual(['hostname']);
    expect(plan.projectionColumns).toEqual([
      { header: cols[1]!.label, projection: 'onedrive', field: 'signedIn' },
      { header: cols.find((c) => c.id === 'onedriveMounted')!.label, projection: 'onedrive', field: 'mountedCount' },
    ]);
    expect(plan.omitted).toEqual([]);
  });

  it('reports a page column that cannot be exported instead of dropping it silently', () => {
    const cols: ListColumn<DeviceRow>[] = [{ id: 'pageOnly', label: 'Page only', cell: () => null }];
    expect(exportPlan(['hostname', 'pageOnly'], cols).omitted).toEqual(['Page only']);
  });

  it('sends a visible custom-field column beside the page columns (#14305)', () => {
    const cols = [{ id: 'pageVersion', label: 'Version', exportProjection: { projection: 'software', field: 'version' } }];
    expect(exportPlan(['hostname', 'custom.qa_tag', 'pageVersion'], cols)).toEqual({
      columns: ['hostname', 'custom.qa_tag'],
      projectionColumns: [{ header: 'Version', projection: 'software', field: 'version' }],
      omitted: [],
    });
  });
});
