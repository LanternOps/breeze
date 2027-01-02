import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '../../lib/i18n';

const h = vi.hoisted(() => ({
  mode: 'external' as string | undefined,
  ticketsWrite: true,
  fetch: vi.fn(),
  toast: vi.fn(),
  navigate: vi.fn(),
}));
vi.mock('../remediation/RemediationSuggestionsPanel', () => ({ default: () => null }));
vi.mock('../../lib/permissions', () => ({
  usePermissions: () => ({ can: (resource: string, action: string) => resource === 'tickets' && action === 'write' && h.ticketsWrite }),
  hasPermission: () => false,
}));
vi.mock('@/stores/orgStore', () => ({ useOrgStore: (selector: (state: unknown) => unknown) => selector({ serviceManagementMode: h.mode, currentOrgId: null, allOrgs: true, organizationsLoaded: true, organizations: [], error: null }) }));
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: (...args: unknown[]) => h.fetch(...args),
  registerOrgIdProvider: vi.fn(),
}));
vi.mock('../shared/Toast', () => ({ showToast: h.toast }));
vi.mock('@/lib/navigation', () => ({ navigateTo: h.navigate }));
import AlertDetailPage from './AlertDetailPage';
import { recordAction } from './alertRecordActions.testHost';

const alert: Record<string, unknown> & { id: string; title: string } = { id: 'alert-1', orgId: 'org-1', title: 'CPU high', message: 'CPU over 90%', severity: 'critical', status: 'acknowledged', deviceId: 'device-1', deviceName: 'web-01', triggeredAt: '2026-10-29T00:00:00Z' };
const psaTicket = { source: 'psa', partnerServicePrincipalId: null, externalId: '42', externalNumber: 'CW-42', externalUrl: 'https://psa.example/42', state: 'created' };
const response = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
let refs: unknown[];
let status: string;
let post: () => Promise<Response>;

beforeEach(() => {
  vi.clearAllMocks();
  h.mode = 'external';
  h.ticketsWrite = true;
  refs = [];
  status = 'acknowledged';
  post = async () => { refs = [psaTicket]; return response({ result: 'admitted', data: { createState: 'never_attempted', externalTicketNumber: null } }, 202); };
  h.fetch.mockImplementation(async (url: string, options?: RequestInit) => {
    if (options?.method === 'POST') return post();
    if (url.endsWith('/external-tickets')) return response({ data: refs });
    if (url.endsWith('/tickets')) return response({ data: [] });
    return response({ ...alert, status });
  });
});

const psaAction = async () => {
  await screen.findByRole('heading', { name: alert.title });
  return recordAction('Create PSA ticket')!;
};

describe('AlertDetailPage manual PSA ticket', () => {
  it.each(['native', 'off', undefined])('hides the action in %s mode', async mode => {
    h.mode = mode;
    render(<AlertDetailPage alertId={alert.id} />);
    await screen.findByRole('heading', { name: alert.title });
    expect(recordAction('Create PSA ticket')).toBeNull();
  });

  // POST /alerts/:id/psa-ticket takes only an open alert.
  it.each([['active', true], ['acknowledged', true], ['suppressed', false], ['resolved', false], ['dismissed', false]])(
    'an alert that is %s: offered = %s', async (now, offered) => {
      status = now;
      render(<AlertDetailPage alertId={alert.id} />);
      await screen.findByRole('heading', { name: alert.title });
      expect(recordAction('Create PSA ticket') !== null).toBe(offered);
    });

  it('requires tickets:write in external mode', async () => {
    h.ticketsWrite = false;
    render(<AlertDetailPage alertId={alert.id} />);
    await screen.findByRole('heading', { name: alert.title });
    expect(recordAction('Create PSA ticket')).toBeNull();
  });

  it('requests a PSA ticket and refreshes the existing chip with its number and link', async () => {
    render(<AlertDetailPage alertId={alert.id} />);
    fireEvent.click(await psaAction());
    await waitFor(() => expect(h.fetch).toHaveBeenCalledWith('/alerts/alert-1/psa-ticket', { method: 'POST' }));
    const chip = await screen.findByTestId('alert-external-ticket-link');
    expect(chip).toHaveTextContent('CW-42');
    expect(chip).toHaveAttribute('href', psaTicket.externalUrl);
    expect(screen.getByTestId('alert-external-ticket-state')).toHaveTextContent('Created');
    expect(h.fetch.mock.calls.filter(([url]) => url === '/alerts/alert-1/external-tickets')).toHaveLength(2);
    expect(h.toast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
  });

  it('says that there is a PSA ticket already, and shows it', async () => {
    post = async () => { refs = [psaTicket]; return response({ result: 'exists', data: { createState: 'created', externalTicketNumber: 'CW-42' } }); };
    render(<AlertDetailPage alertId={alert.id} />);
    fireEvent.click(await psaAction());
    expect(await screen.findByTestId('alert-external-ticket-link')).toHaveTextContent('CW-42');
    expect(h.toast).toHaveBeenCalledExactlyOnceWith({ type: 'info', message: 'This alert already has a PSA ticket: CW-42.' });
  });

  it('does not read the tickets again when the request failed', async () => {
    post = async () => response({ error: 'Broken' }, 500);
    render(<AlertDetailPage alertId={alert.id} />);
    fireEvent.click(await psaAction());
    await waitFor(() => expect(h.toast).toHaveBeenCalledWith({ message: 'Broken', type: 'error' }));
    expect(h.fetch.mock.calls.filter(([url]) => url === '/alerts/alert-1/external-tickets')).toHaveLength(1);
  });

  it('refreshes the chip after a 409 so a mapping admitted elsewhere becomes visible', async () => {
    post = async () => { refs = [psaTicket]; return response({ error: 'The PSA binding changed during admission.' }, 409); };
    render(<AlertDetailPage alertId={alert.id} />);
    fireEvent.click(await psaAction());
    expect(await screen.findByTestId('alert-external-ticket-link')).toHaveTextContent('CW-42');
    expect(h.fetch.mock.calls.filter(([url]) => url === '/alerts/alert-1/external-tickets')).toHaveLength(2);
  });

  it('disables the button while admission is pending', async () => {
    let finish!: (value: Response) => void;
    post = () => new Promise(resolve => { finish = resolve; });
    render(<AlertDetailPage alertId={alert.id} />);
    fireEvent.click(await psaAction());
    const entry = await psaAction();
    expect(entry).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(entry);
    expect(h.fetch.mock.calls.filter(([, options]) => options?.method === 'POST')).toHaveLength(1);
    finish(response({ result: 'exists', data: { createState: 'created', externalTicketNumber: 'CW-42' } }));
    await waitFor(async () => expect(await psaAction()).not.toHaveAttribute('aria-disabled', 'true'));
  });

  it('toasts a conflict exactly once', async () => {
    post = async () => response({ error: 'Alert ticketing is inactive' }, 409);
    render(<AlertDetailPage alertId={alert.id} />);
    fireEvent.click(await psaAction());
    await waitFor(() => expect(h.toast).toHaveBeenCalledWith({ message: 'Alert ticketing is inactive', type: 'error' }));
    expect(h.toast).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('heading', { name: alert.title })).toBeInTheDocument();
  });

  it('redirects on 401 without an error toast', async () => {
    post = async () => response({ error: 'Unauthorized' }, 401);
    render(<AlertDetailPage alertId={alert.id} />);
    fireEvent.click(await psaAction());
    await waitFor(() => expect(h.navigate).toHaveBeenCalledWith('/login', { replace: true }));
    expect(h.toast).not.toHaveBeenCalled();
  });
});
