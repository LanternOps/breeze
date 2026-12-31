import { act } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { hydrateFromServer } from '@/__tests__/hydrateFromServer';
import { densityTableClasses, writeDensity } from '../../lib/density';

vi.mock('../../lib/api/vulnerabilities', () => ({ fetchSoftwareGroups: () => new Promise(() => {}) }));

import type { VulnFleetFilters } from '../../lib/api/vulnerabilities';
import { SoftwareGroupTable } from './SoftwareGroupTable';

const FILTERS: VulnFleetFilters = { search: '', severity: '', status: 'open', kevOnly: false, patchAvailable: false };
const originalMatchMedia = window.matchMedia;
afterEach(() => {
  window.matchMedia = originalMatchMedia;
  localStorage.clear();
});

describe('SoftwareGroupTable after a page load', () => {
  // The server draws the default density. React keeps the server's class when
  // the first browser render asks for another, so a stored density read at once
  // never reached the table.
  it.each(['compact', 'dense'] as const)('a stored %s density reaches the table', async (density) => {
    const page = await hydrateFromServer(
      <SoftwareGroupTable filters={FILTERS} refreshKey={0} emptyVariant="clean" onSelectGroup={() => {}} onClearFilters={() => {}} />,
      1440,
      () => writeDensity(density),
    );
    expect(page.mismatches).toEqual([]);
    const table = page.container.querySelector('table');
    expect(table).toHaveClass(...densityTableClasses(density).split(' '));
    // And it still follows a change made in the display menu.
    act(() => writeDensity('comfortable'));
    expect(table).not.toHaveClass(...densityTableClasses(density).split(' '));
    page.unmount();
  });
});
