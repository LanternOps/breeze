import { describe, expect, it } from 'vitest';
import { buildReportPdf } from './reportPdf';

describe('buildReportPdf compression', () => {
  it('compresses page streams, so large reports stay attachable to email', () => {
    const rows = Array.from({ length: 200 }, (_, i) => ({ hostname: `host-${i}`, status: 'online' }));
    const out = buildReportPdf(rows, { reportType: 'device_inventory', generatedAt: '2026-01-01T00:00:00Z', timezone: 'UTC' }).output();

    expect(out).toContain('/Filter /FlateDecode');
    expect(out).not.toContain('host-199');
  });
});
