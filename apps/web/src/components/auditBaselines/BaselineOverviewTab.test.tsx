import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import BaselineOverviewTab from './BaselineOverviewTab';
import type { Baseline } from './BaselineFormModal';

vi.mock('./BaselineFormModal', () => ({ default: () => null }));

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
  it('offers Edit to a caller who may change baselines', () => {
    render(<BaselineOverviewTab baseline={baseline} canManage onUpdated={vi.fn()} />);
    expect(screen.getByRole('button', { name: 'Edit' })).toBeInTheDocument();
    expect(screen.queryByTestId('audit-baseline-read-only')).toBeNull();
  });

  it('says why there is no Edit for a caller limited to some sites', () => {
    render(<BaselineOverviewTab baseline={baseline} canManage={false} onUpdated={vi.fn()} />);
    expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull();
    expect(screen.getByTestId('audit-baseline-read-only')).toHaveTextContent('Your access is limited to some sites');
  });
});
