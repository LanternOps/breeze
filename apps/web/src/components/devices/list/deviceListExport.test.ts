import { describe, expect, it } from 'vitest';
import { exportColumns } from './deviceListExport';

describe('exportColumns', () => {
  it('keeps visible custom-field columns and drops Disk usage and unknown ids (#14305)', () => {
    expect(exportColumns(['hostname', 'diskUsage', 'custom.qa_tag', 'nonsense', 'status'])).toEqual(['hostname', 'custom.qa_tag', 'status']);
  });
});
