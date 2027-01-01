import type { ReactElement } from 'react';
import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { i18n } from '@/lib/i18n';
import type { DeviceRow } from '@/lib/deviceList/types';
import { postureColumns } from './fleetPostureList';

const columns = postureColumns(i18n.getFixedT('en', 'devices'));
const SCANNED = '2026-12-01T10:11:12.345Z';
const row = (managementPosture: object | null, rowClass = 'agent') =>
  ({ id: 'd1', class: rowClass, projections: managementPosture ? { managementPosture } : undefined }) as unknown as DeviceRow;
/** Detection status, detected version and last scan, as read. */
const texts = (r: DeviceRow) => columns.map((col) => render(col.cell(r) as ReactElement).container.textContent);

describe('a posture cell without a value says why', () => {
  it('a network or manual row has no posture scan', () => {
    expect(texts(row(null, 'network'))).toEqual(['—Not applicable', '—Not applicable', '—Not applicable']);
  });

  it('a device that was never scanned reported nothing', () => {
    expect(texts(row({ status: null, version: null, scannedAt: null }))).toEqual(['—Not reported', '—Not reported', '—Not reported']);
  });

  it('a scan that did not find the product says None, and its own time', () => {
    const [status, version, scanned] = texts(row({ status: null, version: null, scannedAt: SCANNED }));
    expect([status, version]).toEqual(['None', 'None']);
    expect(scanned).toMatch(/2026/);
  });

  it('a product found without its version says the version was not reported', () => {
    expect(texts(row({ status: 'active', version: null, scannedAt: SCANNED })).slice(0, 2)).toEqual(['Active', '—Not reported']);
  });

  it('a scan time it cannot read is unknown', () => {
    expect(texts(row({ status: 'active', version: '1', scannedAt: 'not-a-date' }))[2]).toBe('Unknown');
  });
});
