import type { ReactElement } from 'react';
import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { i18n } from '@/lib/i18n';
import type { DeviceRow } from '@/lib/deviceList/types';
import { vendorUpdatesColumns } from './vendorUpdatesList';

const columns = vendorUpdatesColumns(i18n.getFixedT('en', 'patches'));
const base = { lane: null, state: 'not_supported', lastAttemptAt: null, lastSuccessAt: null, pendingRefresh: false, scheduleNotHandedBack: false };
const row = (oemUpdate: object | null, rowClass = 'agent') =>
  ({ id: 'd1', class: rowClass, projections: oemUpdate ? { oemUpdate } : undefined }) as unknown as DeviceRow;
/** Vendor, state, last run and last success, as read. */
const texts = (r: DeviceRow) => columns.map((col) => render(col.cell(r) as ReactElement).container.textContent);

describe('a vendor update cell without a value says why', () => {
  it('a network or manual row has no vendor updates', () => {
    expect(texts(row(null, 'network'))).toEqual(Array(4).fill('—Not applicable'));
  });

  it('tells a device no vendor tool is offered to from one still being evaluated', () => {
    expect(texts(row(base))[0]).toBe('—Not applicable');
    expect(texts(row({ ...base, pendingRefresh: true }))[0]).toBe('—Not reported');
  });

  it('keeps Never for a tool that has not run, and says Unknown for a time it cannot read', () => {
    expect(texts(row({ ...base, lane: 'dell', lastAttemptAt: 'not-a-date' })).slice(2)).toEqual(['Unknown', 'Never']);
  });
});
