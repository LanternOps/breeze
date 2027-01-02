import '@/lib/i18n';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

vi.mock('../../lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: () => true }) }));
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
  handleSessionExpired: vi.fn(),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

import NetworkBaselinesPanel from './NetworkBaselinesPanel';
import { fetchWithAuth } from '../../stores/auth';
import { showToast } from '../shared/Toast';
import { rowAction } from './rowActionsTestKit';

const fetchMock = vi.mocked(fetchWithAuth);
const toastMock = vi.mocked(showToast);

const jsonRes = (body: unknown, status = 200) =>
  ({ ok: status < 400, status, json: async () => body }) as unknown as Response;

const BASELINE = {
  id: 'bl-1',
  orgId: 'org-1',
  siteId: 'site-1',
  subnet: '192.0.2.0/24',
  knownDevices: [],
  scanSchedule: { enabled: true, intervalHours: 24 },
  alertSettings: { newDevice: true, disappeared: true, changed: true, rogueDevice: false },
  createdAt: '2026-09-01T00:00:00.000Z',
  updatedAt: '2026-09-01T00:00:00.000Z',
};

function routeFetch(del: { status: number; payload: unknown }) {
  fetchMock.mockImplementation(async (rawUrl: string | URL | Request, init?: RequestInit) => {
    const url = String(rawUrl);
    if (!init?.method && url.startsWith('/network/baselines?')) {
      return jsonRes({ data: [BASELINE] });
    }
    if (init?.method === 'DELETE' && url.startsWith('/network/baselines/bl-1')) {
      return jsonRes(del.payload, del.status);
    }
    return jsonRes({});
  });
}

const listFetches = () =>
  fetchMock.mock.calls.filter(([url, init]) => String(url).startsWith('/network/baselines?') && !init?.method).length;

async function openDeleteDialog() {
  render(
    <NetworkBaselinesPanel
      currentOrgId="org-1"
      currentSiteId="site-1"
      siteOptions={[{ id: 'site-1', name: 'HQ' }]}
     
    />,
  );
  await screen.findAllByText('192.0.2.0/24');
  fireEvent.click(rowAction('Delete'));
  return screen.findByRole('button', { name: 'Delete Baseline' });
}

beforeEach(() => {
  fetchMock.mockReset();
  toastMock.mockReset();
});

describe('NetworkBaselinesPanel delete confirmation (#3531)', () => {
  it('delete failure: toasts, keeps the dialog open, does not refetch the list', async () => {
    routeFetch({ status: 500, payload: { error: 'Delete blew up' } });
    const confirm = await openDeleteDialog();
    expect(listFetches()).toBe(1);

    fireEvent.click(confirm);

    await waitFor(() =>
      expect(toastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: 'Delete blew up' })),
    );
    expect(fetchMock).toHaveBeenCalledWith(
      '/network/baselines/bl-1?deleteChanges=true',
      expect.objectContaining({ method: 'DELETE' }),
    );
    expect(screen.getByText('Delete Network Baseline')).toBeInTheDocument();
    expect(listFetches()).toBe(1);
  });

  it('delete success: refetches and closes the dialog', async () => {
    routeFetch({ status: 200, payload: { success: true } });
    fireEvent.click(await openDeleteDialog());

    await waitFor(() => expect(screen.queryByText('Delete Network Baseline')).toBeNull());
    expect(listFetches()).toBe(2);
    expect(toastMock).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
  });
});

describe('NetworkBaselinesPanel topology note (site location W2)', () => {
  it('says the subnet also identifies the site\'s networks on the topology map', async () => {
    routeFetch({ status: 200, payload: { success: true } });
    render(<NetworkBaselinesPanel currentOrgId="org-1" currentSiteId="site-1" siteOptions={[{ id: 'site-1', name: 'HQ' }]} />);
    await screen.findAllByText('192.0.2.0/24');
    expect(screen.getByText("Subnets here also identify this site's networks on the topology map.")).toBeInTheDocument();
  });
});

it('a wide table scrolls in its own box, not the page', async () => {
  render(<NetworkBaselinesPanel currentOrgId="org-1" currentSiteId="site-1" siteOptions={[{ id: 'site-1', name: 'HQ' }]} />);
  // jsdom has no layout: a grid column grows to its content unless its minimum is taken away.
  expect((await screen.findByRole('heading', { name: 'Network Baselines' })).closest('.rounded-lg')).toHaveClass('min-w-0');
});

describe('baselines that could not be read', () => {
  const panel = () => render(
    <NetworkBaselinesPanel currentOrgId="org-1" currentSiteId={null} siteOptions={[{ id: 'site-1', name: 'HQ' }]} />,
  );

  it('draws the failure with Retry in place of the count and the list', async () => {
    fetchMock.mockResolvedValueOnce(jsonRes({ error: 'Database is down' }, 500));
    fetchMock.mockResolvedValue(jsonRes({ data: [BASELINE] }));
    panel();
    expect(await screen.findByTestId('baselines-load-error')).toHaveTextContent('Database is down');
    expect(screen.queryByText(/baselines? configured/)).toBeNull();
    expect(screen.queryByText(/No network baselines yet/)).toBeNull();
    fireEvent.click(screen.getByTestId('baselines-load-error-retry'));
    expect(await screen.findAllByText('192.0.2.0/24')).not.toHaveLength(0);
    expect(screen.getByText('1 baseline configured')).toBeInTheDocument();
    expect(screen.queryByTestId('baselines-load-error')).toBeNull();
  });

  it('says that access was refused, without Retry', async () => {
    fetchMock.mockResolvedValue(jsonRes({ error: 'Forbidden' }, 403));
    panel();
    expect(await screen.findByTestId('baselines-load-error')).toHaveTextContent('Access denied');
    expect(screen.queryByTestId('baselines-load-error-retry')).toBeNull();
  });

  it('keeps the rows when a refresh fails', async () => {
    fetchMock.mockResolvedValueOnce(jsonRes({ data: [BASELINE] }));
    fetchMock.mockResolvedValue(jsonRes({}, 500));
    panel();
    await screen.findAllByText('192.0.2.0/24');
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(await screen.findByTestId('network-baselines-stale-retry')).toBeInTheDocument();
    expect(screen.getAllByRole('alert')).toHaveLength(1);
    expect(screen.getAllByText('192.0.2.0/24')).not.toHaveLength(0);
  });

  it('says there are none only after a read that answered', async () => {
    fetchMock.mockResolvedValue(jsonRes({ data: [] }));
    panel();
    expect(screen.queryByText(/No network baselines yet/)).toBeNull();
    expect(await screen.findAllByText(/No network baselines yet/)).not.toHaveLength(0);
  });

  it('shows no rows of the organization before while the next one loads', async () => {
    routeFetch({ status: 200, payload: {} });
    const view = panel();
    await screen.findAllByText('192.0.2.0/24');
    vi.mocked(fetchWithAuth).mockImplementation(() => new Promise(() => {}));
    view.rerender(
      <NetworkBaselinesPanel currentOrgId="org-2" currentSiteId={null} siteOptions={[{ id: 'site-9', name: 'Depot' }]} />,
    );
    await waitFor(() => expect(screen.queryByText('192.0.2.0/24')).toBeNull());
  });
});

it('a site whose name the person may not see is said to be unknown, without its id', async () => {
  routeFetch({ status: 200, payload: { success: true } });
  const { container } = render(<NetworkBaselinesPanel currentOrgId="org-1" currentSiteId={null} siteOptions={[{ id: 'site-2', name: 'Branch' }]} />);
  expect((await screen.findAllByText('Unknown site')).length).toBeGreaterThan(0);
  const table = container.querySelector('table')!;
  expect(table).not.toBeNull();
  expect(table.textContent).not.toContain('site-1');
  // No link either: it leads to a page that is refused, and its address is the id.
  expect(table.querySelector('a[href*="site-1"]')).toBeNull();
});
