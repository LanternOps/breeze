import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';

vi.mock('./SoftwareInventory', () => ({ default: () => <div data-testid="inventory-tab" /> }));
vi.mock('./ComplianceDashboard', () => ({ default: () => <div data-testid="policies-tab" /> }));

import SoftwarePage from './SoftwarePage';

describe('SoftwarePage tab from the hash', () => {
  beforeEach(() => window.history.replaceState(null, '', '/software'));

  it.each([
    ['#inventory&app=Edge', 'inventory-tab'],
    ['#policies&app=Edge', 'policies-tab'],
    ['#policies', 'policies-tab'],
    ['#bogus&app=Edge', 'inventory-tab'],
    ['#deploy=@abc', 'inventory-tab'],
  ])('%s opens %s', async (hash, tab) => {
    window.history.replaceState(null, '', `/software${hash}`);
    render(<SoftwarePage />);
    expect(await screen.findByTestId(tab)).toBeInTheDocument();
  });
});
