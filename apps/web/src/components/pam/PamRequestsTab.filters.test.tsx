import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchWithAuth } = vi.hoisted(() => ({ fetchWithAuth: vi.fn() }));
vi.mock('@/hooks/useOpensRecords', () => ({ useOpensRecords: () => ({ org: true, site: true }) }));
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth,
}));

import PamPage from './PamPage';
import PamRequestsTab from './PamRequestsTab';
import { useAuthStore } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { giveTabsRoom } from '../../testUtils/tabWidths';
import { answer, deferred, serve, settle, type Handler } from '../security/readStatesTestKit';

vi.mock('../../hooks/useEventStream', () => ({
  useEventStream: () => ({ connected: true, subscribe: vi.fn(), unsubscribe: vi.fn() }),
}));

const DEVICE = '11111111-1111-4111-8111-111111111111';
const LIST = '/pam/elevation-requests';
const row = (id: string, over: Record<string, unknown> = {}) => ({
  id, orgId: 'org-a', deviceId: DEVICE, deviceHostname: 'WS-1', deviceDisplayName: 'Front desk', flowType: 'uac_intercept',
  subjectUsername: 'jdoe', reason: 'Install', targetExecutablePath: 'C:\\setup.exe', status: 'pending', requestedAt: '2026-06-10T12:00:00Z', ...over,
});
const rows = [
  row('r1'),
  row('r2', { subjectUsername: 'asmith', orgId: 'org-b', deviceHostname: 'WS-2', deviceDisplayName: 'Till' }),
  row('r3', { subjectUsername: 'asmith', targetExecutablePath: 'C:\\printer.exe' }),
];
let routes: Record<string, Handler>;
const page = (requests: unknown[], total = requests.length): Handler => () => answer({ requests, pagination: { page: 1, limit: 50, total } });
const shown = () => screen.queryAllByTestId(/^pam-request-row-/).map((el) => el.getAttribute('data-testid')!.replace('pam-request-row-', ''));
const listReads = () => fetchWithAuth.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith(LIST));
const search = (text: string) => {
  const box = screen.getByTestId('pam-requests-search');
  fireEvent.change(box, { target: { value: text } });
  fireEvent.keyDown(box, { key: 'Enter' });
};

beforeEach(() => {
  window.location.hash = '#requests';
  routes = {
    [LIST]: page(rows),
    '/devices/options': () => answer({
      data: [{ id: DEVICE, hostname: 'WS-1', displayName: 'Front desk', osType: 'windows', status: 'online' }],
      page: { limit: 50, total: 1, hasMore: false, nextCursor: null },
    }),
  };
  serve(fetchWithAuth, routes);
  useAuthStore.setState({ user: { permissions: [{ resource: '*', action: '*' }] } } as never);
  useOrgStore.setState({ organizations: [{ id: 'org-a', name: 'Acme' }, { id: 'org-b', name: 'Globex' }], currentOrgId: null, allOrgs: true, organizationsLoaded: true } as never);
});

giveTabsRoom();

describe('Requests: search', () => {
  it.each([
    ['the user', 'ASMITH', ['r2', 'r3']],
    ['the program', 'printer', ['r3']],
    ['the display name of the device', 'till', ['r2']],
    ['the hostname of the device', 'ws-1', ['r1', 'r3']],
    ['the organization', 'globex', ['r2']],
  ])('finds a request by %s', async (_what, text, expected) => {
    render(<PamRequestsTab liveTick={0} />);
    await screen.findByTestId('pam-request-row-r1');
    search(text);
    expect(shown()).toEqual(expected);
    expect(screen.getByTestId('pam-requests-count')).toHaveTextContent(`${expected.length} of 3`);
  });

  it('says that it only looks at this page when there are more requests', async () => {
    routes[LIST] = page(rows, 340);
    render(<PamRequestsTab liveTick={0} />);
    await screen.findByTestId('pam-request-row-r1');
    expect(screen.queryByTestId('pam-requests-page-only')).toBeNull();
    search('printer');
    expect(screen.getByTestId('pam-requests-page-only')).toHaveTextContent('340');
    search('nobody');
    expect(await screen.findByTestId('pam-requests-no-match')).toBeInTheDocument();
    expect(screen.getByTestId('pam-requests-page-only')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('pam-requests-no-match-clear-filters'));
    await waitFor(() => expect(shown()).toHaveLength(3));
  });
});

describe('Requests: organization and device', () => {
  it('names the organization of a request and shows only one of them', async () => {
    render(<PamRequestsTab liveTick={0} />);
    expect(within(await screen.findByTestId('pam-request-row-r2')).getByRole('link', { name: 'Globex' })).toBeInTheDocument();
    fireEvent.change(screen.getByTestId('pam-filter-org'), { target: { value: 'org-b' } });
    expect(shown()).toEqual(['r2']);
  });

  it('offers no organizations to who has only one', async () => {
    useOrgStore.setState({ organizations: [{ id: 'org-a', name: 'Acme' }] } as never);
    render(<PamRequestsTab liveTick={0} />);
    await screen.findByTestId('pam-request-row-r1');
    expect(screen.queryByTestId('pam-filter-org')).toBeNull();
  });

  it('asks the server for the requests of one device, and takes the filter off again', async () => {
    render(<PamRequestsTab liveTick={0} />);
    await screen.findByTestId('pam-request-row-r1');
    fireEvent.click(screen.getByTestId('pam-filter-device'));
    fireEvent.click(await screen.findByRole('radio'));
    await waitFor(() => expect(listReads().at(-1)).toContain(`deviceId=${DEVICE}`));
    expect(screen.getByTestId('pam-filter-device')).toHaveTextContent('Front desk');
    // An arrow key chooses at once: the choice stays open for the next one.
    expect(screen.getByRole('radio')).toBeChecked();
    fireEvent.click(screen.getByTestId('pam-filter-device-clear'));
    await waitFor(() => expect(listReads().at(-1)).not.toContain('deviceId'));
  });
});

describe('Requests: who may not read devices, and one organization in view', () => {
  it('is not offered the choice of a device', async () => {
    useAuthStore.setState({ user: { permissions: [{ resource: 'pam', action: 'read' }] } } as never);
    render(<PamRequestsTab liveTick={0} />);
    await screen.findByTestId('pam-request-row-r1');
    expect(screen.queryByTestId('pam-filter-device')).toBeNull();
  });

  it('is not offered other organizations, and an address that names one hides nothing', async () => {
    useOrgStore.setState({ currentOrgId: 'org-a', allOrgs: false } as never);
    window.location.hash = '#requests&org=org-b';
    render(<PamRequestsTab liveTick={0} />);
    await waitFor(() => expect(shown()).toEqual(['r1', 'r2', 'r3']));
    expect(screen.queryByTestId('pam-filter-org')).toBeNull();
    const notice = screen.getByTestId('pam-requests-org-not-applied');
    expect(notice).toHaveTextContent('Globex');
    expect(notice).toHaveTextContent('Acme');
    fireEvent.click(within(notice).getByRole('button'));
    expect(screen.queryByTestId('pam-requests-org-not-applied')).toBeNull();
    expect(window.location.hash).toBe('#requests');
  });

  it('shows no row of the former organization after a switch, also when its answer comes late', async () => {
    useOrgStore.setState({ currentOrgId: 'org-a', allOrgs: false } as never);
    const { rerender } = render(<PamRequestsTab liveTick={0} />);
    await screen.findByTestId('pam-request-row-r1');
    const former = deferred<Response>();
    routes[LIST] = () => former.promise;
    rerender(<PamRequestsTab liveTick={1} />);
    const next = deferred<Response>();
    routes[LIST] = () => next.promise;
    act(() => useOrgStore.setState({ currentOrgId: 'org-b' } as never));
    expect(shown()).toEqual([]);
    former.resolve(await page(rows)(LIST));
    await settle();
    expect(shown()).toEqual([]);
    next.resolve(await page([row('r9', { orgId: 'org-b' })])(LIST));
    await waitFor(() => expect(shown()).toEqual(['r9']));
  });

  it('keeps the page while its rows are searched, and starts over for another status', async () => {
    routes[LIST] = page(rows, 340);
    window.location.hash = '#requests&page=3';
    render(<PamRequestsTab liveTick={0} />);
    await screen.findByTestId('pam-request-row-r1');
    search('printer');
    expect(window.location.hash).toBe('#requests&q=printer&page=3');
    fireEvent.change(screen.getByTestId('pam-filter-status'), { target: { value: 'denied' } });
    expect(window.location.hash).toBe('#requests&status=denied&q=printer');
  });
});

describe('Requests: the address', () => {
  it('opens the list that the address names', async () => {
    window.location.hash = `#requests&status=all&device=${DEVICE}&q=printer`;
    render(<PamPage />);
    await waitFor(() => expect(shown()).toEqual(['r3']));
    expect(listReads().at(-1)).toContain(`deviceId=${DEVICE}`);
    expect(listReads().at(-1)).not.toContain('status=');
    expect(screen.getByTestId('pam-filter-status')).toHaveValue('');
  });

  it('keeps the filters in the address, and Back to it shows the same list', async () => {
    render(<PamPage />);
    await screen.findByTestId('pam-request-row-r1');
    fireEvent.change(screen.getByTestId('pam-filter-status'), { target: { value: 'denied' } });
    expect(window.location.hash).toBe('#requests&status=denied');
    fireEvent.click(screen.getByTestId('pam-tab-requests'));
    expect(window.location.hash).toBe('#requests&status=denied');
    act(() => { window.location.hash = '#rules'; });
    await waitFor(() => expect(screen.queryByTestId('pam-filter-status')).toBeNull());
    act(() => { window.location.hash = '#requests&status=denied'; });
    await waitFor(() => expect(screen.getByTestId('pam-filter-status')).toHaveValue('denied'));
  });

  it('Back brings the filter that was chosen before, and Forward the later one', async () => {
    render(<PamPage />);
    await screen.findByTestId('pam-request-row-r1');
    const status = () => screen.getByTestId('pam-filter-status');
    fireEvent.change(status(), { target: { value: 'denied' } });
    fireEvent.change(screen.getByTestId('pam-filter-flow'), { target: { value: 'ai_tool_action' } });
    act(() => window.history.back());
    await waitFor(() => expect(screen.getByTestId('pam-filter-flow')).toHaveValue(''));
    expect(status()).toHaveValue('denied');
    act(() => window.history.back());
    await waitFor(() => expect(status()).toHaveValue('pending'));
    await waitFor(() => expect(listReads().at(-1)).toContain('status=pending'));
    act(() => window.history.forward());
    await waitFor(() => expect(status()).toHaveValue('denied'));
  });

  it('a question about a request of the former organization closes with a switch', async () => {
    routes[LIST] = page([row('r1', { status: 'approved' })]);
    useOrgStore.setState({ currentOrgId: 'org-a', allOrgs: false } as never);
    render(<PamPage />);
    fireEvent.click(await screen.findByTestId('pam-revoke-btn-r1'));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).not.toHaveTextContent('immediately');
    expect(dialog).toHaveTextContent('once the device confirms');
    routes[LIST] = page([]);
    act(() => useOrgStore.setState({ currentOrgId: 'org-b' } as never));
    await settle();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('a search is one step, however often its text changes', async () => {
    render(<PamPage />);
    await screen.findByTestId('pam-request-row-r1');
    const before = window.history.length;
    search('p');
    search('pri');
    search('printer');
    expect(window.location.hash).toBe('#requests&q=printer');
    expect(window.history.length).toBe(before + 1);
    act(() => window.history.back());
    await waitFor(() => expect(screen.getByTestId('pam-requests-search')).toHaveValue(''));
    expect(shown()).toHaveLength(3);
  });

  it('opens on what waits for a decision when the address names no filter or one it cannot read', async () => {
    window.location.hash = '#requests&status=nonsense&device=x';
    render(<PamPage />);
    await screen.findByTestId('pam-request-row-r1');
    expect(listReads().at(-1)).toContain('status=pending');
    expect(listReads().at(-1)).not.toContain('deviceId');
  });
});
