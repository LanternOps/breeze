import type { ReactElement } from 'react';
import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { i18n } from '@/lib/i18n';
import type { DeviceRow } from '@/lib/deviceList/types';
import { findingMemberColumns } from './findingMembers';

const columns = findingMemberColumns(i18n.getFixedT('en', 'common'));
const row = (fleetFinding: object | null, rowClass = 'agent') =>
  ({ id: 'd1', class: rowClass, projections: fleetFinding ? { fleetFinding } : undefined }) as unknown as DeviceRow;
/** Source and last seen in the finding, as read. */
const texts = (r: DeviceRow) => columns.map((col) => render(col.cell(r) as ReactElement).container.textContent);

describe('a finding member cell without a value says why', () => {
  it('a device outside the finding, or of another class, has no source and no time in it', () => {
    expect(texts(row({ member: false, sourceKind: null, lastSeenAt: null }))).toEqual(['—Not applicable', '—Not applicable']);
    expect(texts(row(null, 'network'))).toEqual(['—Not applicable', '—Not applicable']);
  });

  it('a time it cannot read is unknown, never an invalid date', () => {
    expect(texts(row({ member: true, sourceKind: 'log_correlation', lastSeenAt: 'not-a-date' }))).toEqual(['Log correlation', 'Unknown']);
  });
});
