import '@/lib/i18n';
import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchWithAuth } = vi.hoisted(() => ({ fetchWithAuth: vi.fn() }));
vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth,
}));

import { useAuthStore } from '@/stores/auth';
import HuntressIncidentList from './HuntressIncidentList';
import S1ThreatListOfPage from './S1ThreatList';
import { useS1Quarantine } from './edr/useS1Quarantine';
import { answer, FAULTS, reads, refuse, serve, settle, type Handler } from './readStatesTestKit';

/** The list with what the page keeps for it. */
function S1ThreatList() {
  return <S1ThreatListOfPage quarantine={useS1Quarantine()} />;
}

const LISTS = [
  { name: 'SentinelOne', List: S1ThreatList, rows: '/s1/threats', status: '/s1/status', id: 's1', none: 'No SentinelOne threats found.', tab: '/integrations#sentinelone' },
  { name: 'Huntress', List: HuntressIncidentList, rows: '/huntress/incidents', status: '/huntress/status', id: 'huntress', none: 'No Huntress incidents found.', tab: '/integrations#huntress' },
];

describe.each(LISTS)('an empty $name list', ({ name, List, rows, status, id, none, tab }) => {
  let routes: Record<string, Handler>;
  beforeEach(() => {
    useAuthStore.setState({
      user: { id: 'u1', canManagePartnerWide: true, permissions: [{ resource: '*', action: '*' }] },
      tokens: { accessToken: `h.${btoa(JSON.stringify({ scope: 'partner', partnerId: 'partner-1' }))}.s` },
    } as never);
    window.history.replaceState(null, '', window.location.pathname);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    routes = { [rows]: () => answer({ data: [], total: 0, pagination: { total: 0 } }), [status]: () => answer({ integration: { id: 'i' } }) };
  });

  it('says "not connected" with a way to the integration, not that nothing was found', async () => {
    routes[status] = () => answer({ integration: null });
    serve(fetchWithAuth, routes);
    render(<List />);
    expect(await screen.findByTestId(`${id}-not-connected`)).toHaveTextContent(`${name} is not connected`);
    expect(screen.getByTestId(`${id}-connect`)).toHaveAttribute('href', tab);
    expect(screen.queryByText(none)).toBeNull();
  });

  it('says that nothing was found when it is connected', async () => {
    serve(fetchWithAuth, routes);
    render(<List />);
    expect(await screen.findByText(none)).toBeInTheDocument();
    expect(screen.queryByTestId(`${id}-not-connected`)).toBeNull();
  });

  it('a filter without a match offers Clear and asks for no connection', async () => {
    serve(fetchWithAuth, routes);
    render(<List />);
    await screen.findByText(none);
    const asked = reads(fetchWithAuth, status);
    fireEvent.click(screen.getByTestId(`${id}-filter-quick-high`));
    fireEvent.click(await screen.findByTestId(`${id}-no-match-clear-filters`));
    expect(await screen.findByText(none)).toBeInTheDocument();
    expect(screen.getByTestId(`${id}-filter-quick-high`)).toHaveAttribute('aria-pressed', 'false');
    expect(reads(fetchWithAuth, status)).toBe(asked + 1);
  });

  it.each(FAULTS)('says that the connection could not be checked after %s, and Retry checks only that', async (_name, fault) => {
    routes[status] = fault;
    serve(fetchWithAuth, routes);
    render(<List />);
    const retry = await screen.findByTestId(`${id}-connection-retry`);
    expect(screen.queryByTestId(`${id}-not-connected`)).toBeNull();
    routes[status] = () => answer({ integration: null });
    fireEvent.click(retry);
    expect(await screen.findByTestId(`${id}-not-connected`)).toBeInTheDocument();
    expect(reads(fetchWithAuth, rows)).toBe(1);
  });

  it('says that access to the connection is missing, without a Retry', async () => {
    routes[status] = refuse;
    serve(fetchWithAuth, routes);
    render(<List />);
    expect(await screen.findByText(none)).toBeInTheDocument();
    await settle();
    expect(screen.getByText(new RegExp(`do not have access to the ${name} status`))).toBeInTheDocument();
    expect(screen.queryByTestId(`${id}-connection-retry`)).toBeNull();
  });
});
