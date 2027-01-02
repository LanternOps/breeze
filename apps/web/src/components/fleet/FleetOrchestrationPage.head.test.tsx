import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import '@/lib/i18n';

// The page names itself once, and one Refresh reads both the figures and the findings.

const { listFindingsMock, fetchMock } = vi.hoisted(() => ({ listFindingsMock: vi.fn(), fetchMock: vi.fn() }));
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: fetchMock,
  useAuthStore: (selector: (s: unknown) => unknown) => selector({ user: { permissions: [{ resource: '*', action: '*' }] } }),
}));
vi.mock('@/hooks/useOrgScope', () => ({
  getOrgScope: () => ({ scope: 'all' }),
  useOrgScope: () => ({ ready: true, status: 'resolved', scope: 'all', orgId: null, org: null, error: null }),
  orgScopeKey: () => 'scope:all',
}));
vi.mock('@/stores/aiStore', () => ({ useAiStore: { getState: () => ({ setPageContext: vi.fn() }) } }));
vi.mock('@/services/fleetFindings', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/fleetFindings')>()),
  listFindings: listFindingsMock,
}));

import FleetOrchestrationPage from './FleetOrchestrationPage';

const finding = { id: 'f1', orgId: 'o1', orgName: 'Org One', kind: 'reliability_offenders', status: 'open', severity: 'error', title: 'Repeat crashers', deviceCount: 3, lastSeenAt: '2026-12-07T10:00:00.000Z' };

describe('the head of the fleet page', () => {
  beforeEach(() => {
    window.history.replaceState(null, '', '/fleet');
    listFindingsMock.mockReset();
    listFindingsMock.mockResolvedValue({ findings: [finding], total: 1 });
    fetchMock.mockReset();
    fetchMock.mockImplementation(async () => new Response('{"data":[]}', { status: 200 }));
  });

  it('has one heading that names the findings and one Refresh', async () => {
    render(<FleetOrchestrationPage />);
    await screen.findByTestId('finding-row-f1');
    expect(screen.getAllByRole('heading', { name: /findings/i }).map((h) => h.textContent)).toEqual(['Findings']);
    expect(screen.getAllByRole('button', { name: 'Refresh' })).toHaveLength(1);
  });

  it('its Refresh reads the findings and the figures, and shows that it reads until both have answered', async () => {
    render(<FleetOrchestrationPage />);
    await screen.findByTestId('finding-row-f1');
    await waitFor(() => expect(screen.queryByTestId('fleet-stats-loading')).toBeNull());
    expect(listFindingsMock).toHaveBeenCalledTimes(1);
    const figures = fetchMock.mock.calls.length;

    let answer!: (v: unknown) => void;
    listFindingsMock.mockImplementationOnce(() => new Promise((r) => { answer = r; }));
    const refresh = screen.getAllByRole('button', { name: 'Refresh' })[0]!;
    const turning = () => refresh.querySelector('svg')!.classList.contains('animate-spin');
    expect(turning()).toBe(false);
    fireEvent.click(refresh);
    await waitFor(() => expect(listFindingsMock).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(fetchMock.mock.calls).toHaveLength(2 * figures));
    await waitFor(() => expect(screen.queryByTestId('fleet-stats-loading')).toBeNull());
    expect(turning()).toBe(true);
    await act(async () => { answer({ findings: [{ ...finding, id: 'f2' }], total: 1 }); });
    expect(await screen.findByTestId('finding-row-f2')).toBeInTheDocument();
    expect(turning()).toBe(false);
  });
});
