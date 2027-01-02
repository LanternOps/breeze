import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '../../../lib/i18n';
import type { DeviceListQuery } from '@breeze/shared';
import { downloadBlob } from '../../../lib/downloadBlob';
import { useOrgStore } from '../../../stores/orgStore';
import { downloadDeviceListCsv, exportColumns, exportPlan } from './deviceListExport';

vi.mock('../../../lib/downloadBlob', () => ({ downloadBlob: vi.fn() }));
vi.mock('../../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../stores/auth')>()),
  fetchWithAuth: vi.fn(async () => new Response('"Device"', {
    headers: { 'Content-Type': 'text/csv', 'Content-Disposition': 'attachment; filename="devices-2027-01-03.csv"' },
  })),
}));

describe('the name of the file', () => {
  const zone = process.env.TZ;
  beforeEach(() => {
    vi.clearAllMocks();
    // 8 p.m. on Jan 2 in New York: Jan 3 in UTC, the day the server writes.
    process.env.TZ = 'America/New_York';
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2027-01-03T01:00:00Z') });
    useOrgStore.setState({ currentOrgId: 'org-2', organizations: [{ id: 'org-1', name: 'Acme Corp' }, { id: 'org-2', name: 'Globex' }] as never });
  });
  afterEach(() => {
    vi.useRealTimers();
    if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone;
  });
  const nameFor = async (orgIds?: string[]) => {
    await downloadDeviceListCsv({ query: { scope: { orgIds }, class: 'agent', page: 1, pageSize: 50 } as DeviceListQuery, columns: ['hostname'] });
    return vi.mocked(downloadBlob).mock.calls[0]![1];
  };

  it('starts with the one organization the list is of, and has the day of the person', async () => {
    expect(await nameFor(['org-1'])).toBe('acme-corp-devices-2027-01-02.csv');
  });

  it.each([[undefined], [['org-1', 'org-2']], [['unknown']]])('names no organization when the list is not of one it knows (%j)', async (orgIds) => {
    expect(await nameFor(orgIds)).toBe('devices-2027-01-02.csv');
  });
});

describe('exportColumns', () => {
  it('keeps visible custom-field columns and drops Disk usage and unknown ids (#14305)', () => {
    expect(exportColumns(['hostname', 'diskUsage', 'custom.qa_tag', 'nonsense', 'status'])).toEqual(['hostname', 'custom.qa_tag', 'status']);
  });
});

describe('exportPlan', () => {
  it('names Disk usage, a standard column the file cannot have, in the order of the list', () => {
    const own = [{ id: 'pageOnly', label: 'Page only' }];
    expect(exportPlan(['hostname', 'diskUsage', 'status', 'pageOnly'], own)).toEqual({
      columns: ['hostname', 'status'], projectionColumns: [], omitted: ['Disk Usage', 'Page only'],
    });
    expect(exportPlan(['hostname', 'status'], undefined).omitted).toEqual([]);
  });

  const cols = ['a', 'b', 'c'].map((id) => ({ id, label: id.toUpperCase(), exportProjection: { projection: id === 'c' ? 'other' : 'securityStatus', field: id } }));

  it('columns above the limit are left out and named', () => {
    const plan = exportPlan(['hostname', 'b', 'a', 'c'], cols, { projectionColumns: 2 });
    expect(plan.projectionColumns.map((col) => col.header)).toEqual(['B', 'A']);
    expect(plan.omitted).toEqual(['C']);
  });

  it('a column whose projection the query does not read is left out and named', () => {
    const plan = exportPlan(['a', 'c'], cols, { projections: new Set(['securityStatus']) });
    expect([plan.projectionColumns.map((col) => col.header), plan.omitted]).toEqual([['A'], ['C']]);
  });
});
