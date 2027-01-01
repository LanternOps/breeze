import { describe, expect, it } from 'vitest';
import { exportColumns, exportPlan } from './deviceListExport';

describe('exportColumns', () => {
  it('keeps visible custom-field columns and drops Disk usage and unknown ids (#14305)', () => {
    expect(exportColumns(['hostname', 'diskUsage', 'custom.qa_tag', 'nonsense', 'status'])).toEqual(['hostname', 'custom.qa_tag', 'status']);
  });
});

describe('exportPlan', () => {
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
