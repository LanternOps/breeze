import { describe, expect, it } from 'vitest';
import '../../../lib/i18n';
import { exportColumns, exportPlan } from './deviceListExport';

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
