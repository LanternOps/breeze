import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';

import ReportEditPage from './ReportEditPage';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('../../stores/auth', () => ({
  useAuthStore: (selector: (s: unknown) => unknown) => selector({ user: { permissions: [{ resource: '*', action: '*' }] } }),
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
}));

vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

const fetchWithAuthMock = vi.mocked(fetchWithAuth);

const makeJsonResponse = (
  payload: unknown,
  ok = true,
  status = ok ? 200 : 500,
): Response =>
  ({
    ok,
    status,
    statusText: ok ? 'OK' : 'ERROR',
    json: vi.fn().mockResolvedValue(payload),
  }) as unknown as Response;

describe('ReportEditPage back link (#7158)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('names the way back when the report is not found', async () => {
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({}, false, 404));
    render(<ReportEditPage reportId="missing-report" />);
    expect(await screen.findByTestId('report-edit-not-found')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Back to Reports' })).toHaveAttribute('href', '/reports');
  });
});
