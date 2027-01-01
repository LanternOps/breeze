import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import AlertsPage from './AlertsPage';
import { fetchWithAuth } from '../../stores/auth';

const state = vi.hoisted(() => ({ org: null as string | null, granted: new Set<string>() }));
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth: vi.fn(),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../../lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: (r: string, a: string) => state.granted.has(`${r}:${a}`) }),
  hasPermission: () => true,
}));
vi.mock('../../stores/orgStore', () => ({
  useOrgStore: (selector: (s: Record<string, unknown>) => unknown) =>
    selector({
      currentOrgId: state.org, allOrgs: state.org === null, error: null,
      organizationsLoaded: true, organizations: [], serviceManagementMode: 'off',
    }),
}));

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, status = 200) =>
  ({ ok: status < 400, status, statusText: '', json: async () => payload }) as unknown as Response;
const coverage = (...watched: string[]) => json({ data: watched.map((w, i) => ({ orgId: `o${i}`, watched: w })) });
const coverageCalls = () => fetchMock.mock.calls.filter(([url]) => String(url).startsWith('/monitor-definitions/coverage'));

function serve(answer: () => Response | Promise<Response>, devices = 3) {
  fetchMock.mockImplementation(async (input) => {
    const url = String(input);
    if (url.startsWith('/monitor-definitions/coverage')) return answer();
    if (url.startsWith('/devices/options')) {
      return json({ data: devices ? [{ id: 'd1', label: 'PC-1' }] : [], page: { hasMore: false, total: devices } });
    }
    return json({ data: [] });
  });
}

const allClear = () => screen.queryByText('All clear');
const nothing = () => screen.queryByText('No monitor is watching these devices yet');

beforeEach(() => {
  fetchMock.mockReset();
  window.location.hash = '';
  state.org = null;
  state.granted = new Set(['organizations:write', 'alerts:write', 'devices:read']);
});

describe('an empty list of alerts says what is watched', () => {
  it('a monitor for every organization: all clear', async () => {
    serve(() => coverage('yes', 'yes'));
    render(<AlertsPage />);
    expect(await screen.findByText('All clear')).toBeInTheDocument();
  });

  it('devices and no monitor: says so and leads to the monitors', async () => {
    serve(() => coverage('no', 'no'));
    render(<AlertsPage />);
    expect(await screen.findByRole('heading', { name: 'No monitor is watching these devices yet' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Set up monitors' })).toHaveAttribute('href', '/alerts/monitors');
    expect(allClear()).toBeNull();
  });

  it('a person who may not change monitors gets no button, but whom to ask', async () => {
    state.granted.delete('alerts:write');
    serve(() => coverage('no'));
    render(<AlertsPage />);
    await screen.findByText('No monitor is watching these devices yet');
    expect(screen.queryByRole('link', { name: 'Set up monitors' })).toBeNull();
    expect(screen.getByText(/Ask an administrator to set up monitors/)).toBeInTheDocument();
  });

  it('a monitor for a part of the organizations: names how many have none', async () => {
    serve(() => coverage('no', 'yes', 'no', 'yes', 'no'));
    render(<AlertsPage />);
    expect(await screen.findByText('3 of 5 organizations have no monitor')).toBeInTheDocument();
    expect(allClear()).toBeNull();
    expect(nothing()).toBeNull();
  });

  it.each([
    ['not known for one organization', () => coverage('yes', 'unknown')],
    ['a refusal', () => json({ error: 'no' }, 403)],
    ['no row though there are devices', () => coverage()],
    ['an answer of another shape', () => json({})],
  ])('%s: claims neither', async (_label, answer) => {
    serve(answer);
    render(<AlertsPage />);
    expect(await screen.findByTestId('alerts-empty-coverage-unknown')).toHaveTextContent('No active alerts');
    expect(allClear()).toBeNull();
    expect(nothing()).toBeNull();
  });

  it('claims neither while it is read', async () => {
    let answer!: (r: Response) => void;
    serve(() => new Promise<Response>((resolve) => { answer = resolve; }));
    render(<AlertsPage />);
    await waitFor(() => expect(coverageCalls()).toHaveLength(1));
    expect(allClear()).toBeNull();
    expect(nothing()).toBeNull();
    expect(screen.queryByTestId('alerts-empty-coverage-unknown')).toBeNull();
    await act(async () => answer(coverage('yes')));
    expect(allClear()).toBeInTheDocument();
  });

  it('a failed read can be tried again', async () => {
    let status = 500;
    serve(() => (status === 500 ? json({}, 500) : coverage('yes')));
    render(<AlertsPage />);
    const again = within(await screen.findByTestId('alerts-empty-coverage-unknown')).getByRole('button', { name: 'Retry' });
    status = 200;
    fireEvent.click(again);
    expect(await screen.findByText('All clear')).toBeInTheDocument();
  });

  it('drops the late answer of the organization that was left', async () => {
    const answers: ((r: Response) => void)[] = [];
    serve(() => new Promise<Response>((resolve) => { answers.push(resolve); }));
    state.org = 'org-1';
    const { rerender } = render(<AlertsPage />);
    await waitFor(() => expect(answers).toHaveLength(1));
    state.org = 'org-2';
    rerender(<AlertsPage />);
    await waitFor(() => expect(answers.length).toBeGreaterThan(1));
    await act(async () => answers.at(-1)!(coverage('no')));
    await act(async () => answers[0]!(coverage('yes')));
    expect(await screen.findByText('No monitor is watching these devices yet')).toBeInTheDocument();
    expect(allClear()).toBeNull();
  });

  it('no devices: asks nothing and offers to add one', async () => {
    serve(() => coverage(), 0);
    render(<AlertsPage />);
    expect(await screen.findByRole('link', { name: 'Install your first device' })).toHaveAttribute('href', '/devices#add-device');
    expect(coverageCalls()).toHaveLength(0);
  });

  it('no devices, and the person may not add one: no button, and whom to ask', async () => {
    state.granted.delete('organizations:write');
    serve(() => coverage(), 0);
    render(<AlertsPage />);
    expect(await screen.findByText('No devices that you can see yet. Ask an administrator to add one.')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Install your first device' })).toBeNull();
  });
});
