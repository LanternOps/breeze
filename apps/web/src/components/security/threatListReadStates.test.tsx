import '@/lib/i18n';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchWithAuth } = vi.hoisted(() => ({ fetchWithAuth: vi.fn() }));
vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth,
}));

import ThreatList from './ThreatList';
import VulnerabilitiesPage from './VulnerabilitiesPage';
import { answer, deferred, FAULTS, reads, refuse, serve, settle, type Handler } from './readStatesTestKit';

const threat = (name: string) => ({
  id: name, deviceId: 'dev-1', deviceName: 'WS-1', name, category: 'trojan', severity: 'critical',
  status: 'active', detectedAt: '2026-06-20T00:00:00Z', filePath: 'C:\\x.exe',
});
const rows = (names: string[], page = 1, totalPages = 1): Handler => () => answer({
  data: names.map(threat),
  pagination: { page, limit: 50, total: 7, totalPages },
  summary: { total: 7, active: 4, quarantined: 2, critical: 3 },
});
const URL_ = '/security/threats';

beforeEach(() => { vi.spyOn(console, 'error').mockImplementation(() => {}); });
afterEach(() => { window.history.replaceState(null, '', window.location.pathname); });

const LISTS = [
  { name: 'Threats page', id: 'security-vulnerabilities', List: VulnerabilitiesPage, denied: 'security-vulnerabilities-denied' },
  { name: 'Threats tab', id: 'security-threat-list', List: ThreatList, denied: 'security-threat-list-denied' },
];

describe.each(LISTS)('$name', ({ id, List, denied }) => {
  it.each(FAULTS)('shows only the failure after %s; Retry reads again and keeps the focus', async (_name, fault) => {
    const routes: Record<string, Handler> = { [URL_]: fault };
    serve(fetchWithAuth, routes);
    render(<List />);
    const retry = await screen.findByTestId(`${id}-error-retry`);
    expect(screen.queryByText(/No threats/)).toBeNull();
    expect(screen.queryByText(/match your filters|matches your filters/)).toBeNull();
    expect(screen.queryByRole('table')).toBeNull();
    routes[URL_] = rows(['Emotet']);
    retry.focus();
    fireEvent.click(retry);
    expect((await screen.findAllByText('Emotet')).length).toBeGreaterThan(0);
    expect(screen.queryByTestId(`${id}-error`)).toBeNull();
    expect(reads(fetchWithAuth, URL_)).toBe(2);
    await waitFor(() => expect(document.body).not.toHaveFocus());
  });

  it('a refusal says that access is missing, without a Retry', async () => {
    serve(fetchWithAuth, { [URL_]: refuse });
    render(<List />);
    expect(await screen.findByTestId(denied)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /retry/i })).toBeNull();
  });

  it('the rows of another filter do not stay under a failure', async () => {
    const routes: Record<string, Handler> = { [URL_]: rows(['Emotet']) };
    serve(fetchWithAuth, routes);
    render(<List />);
    await screen.findAllByText('Emotet');
    routes[URL_] = FAULTS[0]![1];
    fireEvent.change(screen.getByDisplayValue('All severities'), { target: { value: 'low' } });
    expect(await screen.findByTestId(`${id}-error`)).toBeInTheDocument();
    expect(screen.queryByText('Emotet')).toBeNull();
  });

  it('tells "none" from "none that match", and clears the filters', async () => {
    serve(fetchWithAuth, { [URL_]: rows([]) });
    render(<List />);
    expect(await screen.findByTestId(`${id}-none`)).toBeInTheDocument();
    fireEvent.change(screen.getByDisplayValue('All severities'), { target: { value: 'low' } });
    fireEvent.click(await screen.findByTestId(`${id}-no-match-clear-filters`));
    expect(await screen.findByTestId(`${id}-none`)).toBeInTheDocument();
    expect(screen.getByDisplayValue('All severities')).toBeInTheDocument();
  });
});

describe('Threats page', () => {
  it('keeps the rows under a notice when a refresh of the same list fails', async () => {
    const routes: Record<string, Handler> = { [URL_]: rows(['Emotet']) };
    serve(fetchWithAuth, routes);
    render(<VulnerabilitiesPage />);
    await screen.findAllByText('Emotet');
    routes[URL_] = FAULTS[1]![1];
    fireEvent.click(screen.getByRole('button', { name: /refresh/i }));
    const retry = await screen.findByTestId('security-vulnerabilities-stale-retry');
    expect(screen.getAllByText('Emotet').length).toBeGreaterThan(0);
    routes[URL_] = rows(['Trickbot']);
    fireEvent.click(retry);
    await screen.findAllByText('Trickbot');
    expect(screen.queryByTestId('security-vulnerabilities-stale')).toBeNull();
  });

  it('does not leave page 1 on screen when page 2 cannot be read; Retry reads page 2', async () => {
    const routes: Record<string, Handler> = { [URL_]: (url) => (url.includes('page=2') ? answer({}, 500) : rows(['Emotet'], 1, 2)(url)) };
    serve(fetchWithAuth, routes);
    render(<VulnerabilitiesPage />);
    await screen.findAllByText('Emotet');
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    const retry = await screen.findByTestId('security-vulnerabilities-error-retry');
    expect(screen.queryByText('Emotet')).toBeNull();
    routes[URL_] = rows(['Trickbot'], 2, 2);
    fireEvent.click(retry);
    await screen.findAllByText('Trickbot');
    expect(String(fetchWithAuth.mock.lastCall![0])).toContain('page=2');
  });

  it('an older answer does not replace a newer one', async () => {
    const first = deferred<Response>();
    serve(fetchWithAuth, { [`${URL_}?page=1&limit=50&severity=low`]: rows(['Newer']), [URL_]: () => first.promise });
    render(<VulnerabilitiesPage />);
    fireEvent.change(await screen.findByDisplayValue('All severities'), { target: { value: 'low' } });
    await screen.findAllByText('Newer');
    first.resolve(await rows(['Older'])(''));
    await settle();
    expect(screen.queryByText('Older')).toBeNull();
    expect(screen.getAllByText('Newer').length).toBeGreaterThan(0);
  });
});

describe('Threats page: another filter after a failure', () => {
  it('is loading, not failed', async () => {
    const slow = deferred<Response>();
    serve(fetchWithAuth, { [URL_]: (url) => (url.includes('severity=low') ? slow.promise : answer({}, 500)) });
    render(<VulnerabilitiesPage />);
    await screen.findByTestId('security-vulnerabilities-error');
    fireEvent.change(screen.getByDisplayValue('All severities'), { target: { value: 'low' } });
    await settle();
    expect(screen.queryByTestId('security-vulnerabilities-error')).toBeNull();
    slow.resolve(await rows(['Emotet'])(''));
    expect((await screen.findAllByText('Emotet')).length).toBeGreaterThan(0);
  });
});
