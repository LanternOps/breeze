import '@/lib/i18n';
import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn().mockResolvedValue({
    ok: true,
    status: 200,
    statusText: 'OK',
    json: vi.fn().mockResolvedValue({ data: [] }),
  }),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: (selector: (state: unknown) => unknown) => selector({ user: { permissions: [] } }),
}));

import AnalyticsPage from './AnalyticsPage';

describe('AnalyticsPage date-range select accessible name (#7156)', () => {
  it('gives the date-range select a real accessible name', async () => {
    render(<AnalyticsPage />);
    expect(await screen.findByRole('combobox', { name: 'Date range' })).toBeInTheDocument();
  });
});

describe('AnalyticsPage maturity label', () => {
  it('the heading carries the analytics Beta badge', async () => {
    render(<AnalyticsPage />);
    const badge = await screen.findByTestId('maturity-badge-analytics');
    expect(screen.getByRole('heading', { level: 1 })).toContainElement(badge);
  });
});
