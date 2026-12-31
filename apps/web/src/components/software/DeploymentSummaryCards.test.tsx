import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';

const fleet = vi.hoisted(() => ({ value: { eligible: false, active: false, pending: false } }));
vi.mock('./fleetDeployment/useFleetDeploymentMode', () => ({ useFleetDeploymentMode: () => fleet.value }));
vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

import { installAstroClientRouterStandIn } from '@/__tests__/astroClientRouterStandIn';
import { fetchWithAuth } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import DeploymentList from './DeploymentList';
import DeploymentSummaryCards from './DeploymentSummaryCards';
import { dayBefore } from './deploymentLinks';

const fetchMock = vi.mocked(fetchWithAuth);
const TOTALS: Record<string, number> = { in_progress: 2, pending: 5, completed: 3, completed_with_errors: 1, failed: 4 };
const asked = (url: unknown) => new URL(String(url), 'https://example.test');

beforeEach(() => {
  fetchMock.mockReset();
  fleet.value = { eligible: false, active: false, pending: false };
  window.history.replaceState(null, '', '/software#deployments');
  useOrgStore.setState({ currentOrgId: 'org-1', allOrgs: false, organizations: [{ id: 'org-1', name: 'One' }], organizationsLoaded: true, organizationsFailure: null } as never);
  fetchMock.mockImplementation(async (url) => {
    const status = asked(url).searchParams.get('status') ?? '';
    return new Response(JSON.stringify({ data: [], pagination: { page: 1, limit: 1, total: TOTALS[status] ?? 15 } }), { status: 200 });
  });
});

/** The filters of a list request, without its page. */
const filtersOf = (url: unknown) => {
  const { pathname, searchParams } = asked(url);
  searchParams.delete('page');
  searchParams.delete('limit');
  searchParams.sort();
  return `${pathname}?${searchParams}`;
};

describe('the numbers above the deployments', () => {
  it.each([
    ['in_progress', 'In progress', '2'],
    ['pending', 'Pending', '5'],
    ['completed', 'Completed', '3'],
    ['completed_with_errors', 'Completed with errors', '1'],
    ['failed', 'Failed', '4'],
  ])('%s: the number is a link, and the list it opens asks for exactly the deployments counted', async (status, label, number) => {
    const { unmount } = render(<DeploymentSummaryCards />);
    const card = await screen.findByTestId(`deployment-summary-${status}`);
    expect(card).toHaveTextContent(label);
    expect(card).toHaveTextContent(number);
    const counted = fetchMock.mock.calls.map(([url]) => filtersOf(url)).find((url) => url.includes(`status=${status}`) && !url.includes(`status=${status}_`));
    const href = card.closest('a')!.getAttribute('href')!;
    unmount();

    fetchMock.mockClear();
    window.history.replaceState(null, '', href);
    render(<DeploymentList />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(filtersOf(fetchMock.mock.calls[0]![0])).toBe(counted);
    expect(screen.getByTestId('deployment-status-filter')).toHaveValue(status);
    expect(await screen.findByTestId('deployment-list-count')).toHaveTextContent(new RegExp(`^${number} `));
  });

  it('finished deployments are those created in the last 7 days, today included, and the number says so', async () => {
    render(<DeploymentSummaryCards />);
    const card = await screen.findByTestId('deployment-summary-failed');
    expect(card).toHaveTextContent('Created in the last 7 days');
    expect(card.getAttribute('href')).toBe(`/software#deployments&status=failed&from=${dayBefore(6)}`);
    expect(screen.getByTestId('deployment-summary-pending')).not.toHaveTextContent('last 7 days');
  });

  it('are not shown above the requests to several organizations: they count single deployments', async () => {
    // One organization, and all of them in view: the list has one row for each request.
    useOrgStore.setState({ currentOrgId: null, allOrgs: true } as never);
    fleet.value = { eligible: true, active: false, pending: true };
    const { rerender } = render(<DeploymentSummaryCards />);
    await act(async () => {});
    fleet.value = { eligible: true, active: true, pending: false };
    rerender(<DeploymentSummaryCards />);
    await act(async () => {});
    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.queryByTestId('deployment-summary-cards')).toBeNull();
  });

  it('are shown at once for one organization, also before the account is known', async () => {
    fleet.value = { eligible: false, active: false, pending: true };
    render(<DeploymentSummaryCards />);
    expect(await screen.findByTestId('deployment-summary-cards')).toBeInTheDocument();
  });

  it('marks the number whose deployments the list shows', async () => {
    render(<DeploymentSummaryCards />);
    const card = await screen.findByTestId('deployment-summary-pending');
    expect(card).not.toHaveAttribute('aria-current');
    act(() => {
      window.location.hash = 'deployments&status=pending';
      fireEvent(window, new HashChangeEvent('hashchange'));
    });
    await waitFor(() => expect(card).toHaveAttribute('aria-current', 'true'));
    expect(screen.getByTestId('deployment-summary-failed')).not.toHaveAttribute('aria-current');
  });

  it('a click filters the list that is on the page already', async () => {
    window.history.replaceState(null, '', '/software#deployments');
    const router = installAstroClientRouterStandIn();
    try {
      render(<><DeploymentSummaryCards /><DeploymentList /></>);
      fireEvent.click(await screen.findByTestId('deployment-summary-failed'));
      await waitFor(() => expect(screen.getByTestId('deployment-status-filter')).toHaveValue('failed'));
      expect(screen.getByTestId('deployment-summary-failed')).toHaveAttribute('aria-current', 'true');
    } finally {
      router.uninstall();
    }
  });

  it('is no longer marked once the filter of the list is changed', async () => {
    window.history.replaceState(null, '', '/software#deployments&status=pending');
    render(<><DeploymentSummaryCards /><DeploymentList /></>);
    const card = await screen.findByTestId('deployment-summary-pending');
    expect(card).toHaveAttribute('aria-current', 'true');
    fireEvent.change(screen.getByTestId('deployment-status-filter'), { target: { value: 'all' } });
    await waitFor(() => expect(card).not.toHaveAttribute('aria-current'));
  });

  it('are read again when a deployment was cancelled in the list, and stay meanwhile', async () => {
    const { rerender } = render(<DeploymentSummaryCards refreshToken={0} />);
    await screen.findByTestId('deployment-summary-pending');
    TOTALS.pending = 4;
    rerender(<DeploymentSummaryCards refreshToken={1} />);
    expect(screen.getByTestId('deployment-summary-pending')).toHaveTextContent('5');
    await waitFor(() => expect(screen.getByTestId('deployment-summary-pending')).toHaveTextContent('4'));
    TOTALS.pending = 5;
  });

  it('an answer without its total is a failed read, never a zero', async () => {
    fetchMock.mockImplementation(async () => new Response(JSON.stringify({ data: [] }), { status: 200 }));
    render(<DeploymentSummaryCards />);
    expect(await screen.findByTestId('deployment-summary-failed-read')).toBeInTheDocument();
    expect(screen.queryByTestId('deployment-summary-cards')).toBeNull();
  });
});

describe('dayBefore', () => {
  it('counts days of the calendar across a month', () => {
    expect(dayBefore(6, new Date(2026, 2, 3, 0, 30))).toBe('2026-02-25');
  });
});
