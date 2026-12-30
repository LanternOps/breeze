import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import BaselineOverviewTab from './BaselineOverviewTab';
import type { Baseline } from './BaselineFormModal';

const baseline: Baseline = {
  id: 'baseline-1',
  orgId: 'org-1',
  name: 'Windows CIS L1',
  osType: 'windows',
  profile: 'cis_l1',
  settings: {},
  isActive: true,
  createdBy: null,
  createdAt: '2026-08-01T00:00:00.000Z',
  updatedAt: '2026-08-01T00:00:00.000Z',
};

describe('BaselineOverviewTab', () => {
  it('says nothing of a limit to a caller who may change baselines', () => {
    render(<BaselineOverviewTab baseline={baseline} limit={null} />);
    expect(screen.queryByTestId('audit-baseline-read-only')).toBeNull();
  });

  it('says why there is no Edit for a caller limited to some sites', () => {
    render(<BaselineOverviewTab baseline={baseline} limit="Your access is limited to some sites" />);
    expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull();
    expect(screen.getByTestId('audit-baseline-read-only')).toHaveTextContent('Your access is limited to some sites');
  });
});
