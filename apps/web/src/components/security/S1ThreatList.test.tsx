import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fetchWithAuth = vi.fn();
const navigateTo = vi.fn();

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: (...args: unknown[]) => fetchWithAuth(...args) }));
const showToast = vi.hoisted(() => vi.fn());
vi.mock('../shared/Toast', () => ({ showToast }));
vi.mock('@/lib/navigation', () => ({ navigateTo: (...args: unknown[]) => navigateTo(...args) }));

import { i18n, loadLocale } from '@/lib/i18n';
import { useAuthStore } from '../../stores/auth';
import S1ThreatList from './S1ThreatList';
import { hasThreatRequest } from './threatRequests';

const signIn = (...permissions: Array<[string, string]>) =>
  useAuthStore.setState({ user: { id: 'u1', permissions: permissions.map(([resource, action]) => ({ resource, action })) } } as never);

function ok(body: unknown) {
  return { ok: true, status: 200, statusText: 'OK', json: async () => body } as Response;
}

type ThreatFixture = {
  id: string;
  orgId: string;
  deviceId?: string | null;
  deviceName?: string | null;
  deviceDisplayName?: string | null;
  threatName?: string | null;
  severity?: string | null;
  status: string;
  detectedAt?: string | null;
  integrationDisconnected?: boolean;
};

function routeFetch(rows: ThreatFixture[] = [], total = rows.length) {
  fetchWithAuth.mockImplementation((url: string, init?: RequestInit) => {
    if (url.startsWith('/s1/threats')) {
      return Promise.resolve(ok({ data: rows, pagination: { total, limit: 100, offset: 0 } }));
    }
    if (url === '/s1/threat-action' && init?.method === 'POST') {
      return Promise.resolve(ok({ success: true }));
    }
    return Promise.resolve(ok({ data: [] }));
  });
}

function getS1ThreatUrls() {
  return fetchWithAuth.mock.calls
    .map(([url]) => String(url))
    .filter((url) => url.startsWith('/s1/threats'));
}

beforeEach(() => {
  fetchWithAuth.mockReset();
  navigateTo.mockReset();
  showToast.mockReset();
  signIn(['*', '*']);
});

describe('S1ThreatList filter selects accessible name (#7156)', () => {
  it('gives the severity and status filter selects a real accessible name', async () => {
    routeFetch([]);
    render(<S1ThreatList />);

    await waitFor(() => expect(getS1ThreatUrls().length).toBeGreaterThan(0));

    expect(screen.getByRole('combobox', { name: 'Severity' })).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Status' })).toBeInTheDocument();
  });
});

describe('S1ThreatList', () => {
  it('fetches fleet threats without orgId and navigates rows to the device', async () => {
    routeFetch([
      {
        id: 't1',
        orgId: 'org-1',
        deviceId: 'dev-1',
        deviceName: 'Workstation 1',
        threatName: 'Emotet',
        severity: 'critical',
        status: 'active',
        detectedAt: '2026-06-20T00:00:00Z',
      },
    ]);

    render(<S1ThreatList />);

    const desktop = within(await screen.findByTestId('responsive-table-desktop'));
    fireEvent.click(await desktop.findByTestId('s1-row-t1'));

    expect(navigateTo).toHaveBeenCalledWith('/devices/dev-1');
    const firstUrl = getS1ThreatUrls()[0];
    expect(firstUrl).toContain('/s1/threats');
    expect(firstUrl).toContain('limit=100');
    expect(firstUrl).not.toContain('orgId=');
  });

  it('lets the date-range row wrap instead of overflowing on narrow screens (#7155)', async () => {
    routeFetch([]);
    render(<S1ThreatList />);
    await waitFor(() => expect(getS1ThreatUrls().length).toBeGreaterThan(0));

    const dateRangeRow = screen.getByLabelText('Start date').closest('div')!;
    expect(dateRangeRow.className).toContain('flex-wrap');
  });

  it('re-runs reads with non-empty filters and omits all/empty filters', async () => {
    routeFetch([
      {
        id: 't2',
        orgId: 'org-2',
        deviceId: 'dev-2',
        threatName: 'Blocked script',
        severity: 'medium',
        status: 'in_progress',
        detectedAt: '2026-06-21T00:00:00Z',
      },
    ]);

    render(<S1ThreatList />);
    await waitFor(() => expect(getS1ThreatUrls().length).toBeGreaterThan(0));
    fetchWithAuth.mockClear();

    fireEvent.change(screen.getByTestId('s1-filter-search'), { target: { value: 'script' } });
    fireEvent.change(screen.getByTestId('s1-filter-severity'), { target: { value: 'high' } });
    fireEvent.change(screen.getByTestId('s1-filter-status'), { target: { value: 'active' } });
    fireEvent.change(screen.getByLabelText('Start date'), { target: { value: '2026-06-01' } });
    fireEvent.change(screen.getByLabelText('End date'), { target: { value: '2026-06-25' } });

    await waitFor(() => {
      const latestUrl = getS1ThreatUrls().at(-1) ?? '';
      const params = new URL(latestUrl, 'http://localhost').searchParams;
      expect(params.get('search')).toBe('script');
      expect(params.get('severity')).toBe('high');
      expect(params.get('status')).toBe('active');
      expect(params.get('start')).toBeTruthy();
      expect(params.get('end')).toBeTruthy();
      expect(params.get('orgId')).toBeNull();
    });

    fireEvent.change(screen.getByTestId('s1-filter-severity'), { target: { value: 'all' } });

    await waitFor(() => {
      const latestUrl = getS1ThreatUrls().at(-1) ?? '';
      const params = new URL(latestUrl, 'http://localhost').searchParams;
      expect(params.get('severity')).toBeNull();
      expect(params.get('search')).toBe('script');
    });
  });

  it('POSTs a threat action with the threat row orgId', async () => {
    let body: unknown;
    fetchWithAuth.mockImplementation((url: string, init?: RequestInit) => {
      if (url.startsWith('/s1/threats')) {
        return Promise.resolve(ok({
          data: [
            {
              id: 't1',
              orgId: 'org-7',
              deviceId: 'dev-9',
              threatName: 'X',
              severity: 'high',
              status: 'active',
              detectedAt: '2026-06-20T00:00:00Z',
            },
          ],
          pagination: { total: 1, limit: 100, offset: 0 },
        }));
      }
      if (url === '/s1/threat-action' && init?.method === 'POST') {
        body = JSON.parse(String(init.body));
        return Promise.resolve(ok({ success: true }));
      }
      return Promise.resolve(ok({ data: [] }));
    });

    render(<S1ThreatList />);

    const desktop = within(await screen.findByTestId('responsive-table-desktop'));
    fireEvent.click(await desktop.findByTestId('s1-threat-quarantine-t1'));
    fireEvent.click(screen.getByTestId('threat-action-confirm'));

    await waitFor(() =>
      expect(body).toEqual({ orgId: 'org-7', action: 'quarantine', threatIds: ['t1'] }),
    );
    expect(navigateTo).not.toHaveBeenCalled();
  });

  it('asks before it promotes a threat, then stays on the list and links to the incident', async () => {
    let body: unknown;
    fetchWithAuth.mockImplementation((url: string, init?: RequestInit) => {
      if (url.startsWith('/s1/threats')) {
        return Promise.resolve(ok({
          data: [
            {
              id: 't1',
              orgId: 'org-7',
              deviceId: 'dev-9',
              deviceName: 'WS-9',
              deviceDisplayName: 'Front desk',
              threatName: 'Emotet',
              severity: 'high',
              status: 'active',
              detectedAt: '2026-06-20T00:00:00Z',
            },
          ],
          pagination: { total: 1, limit: 100, offset: 0 },
        }));
      }
      if (url === '/incidents') {
        body = JSON.parse(String(init?.body));
        return Promise.resolve({ ok: true, status: 201, json: async () => ({ id: 'inc-2' }) } as Response);
      }
      return Promise.resolve(ok({ data: [] }));
    });

    render(<S1ThreatList />);

    const desktop = within(await screen.findByTestId('responsive-table-desktop'));
    fireEvent.click(await desktop.findByTestId('s1-promote-t1'));

    expect(screen.getByTestId('promotion-dialog')).toHaveTextContent('Front desk');
    expect(screen.getByTestId('promotion-dialog')).toHaveTextContent('Emotet');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByTestId('promotion-dialog')).toBeNull();
    expect(body).toBeUndefined();

    fireEvent.click(desktop.getByTestId('s1-promote-t1'));
    fireEvent.click(screen.getByTestId('promotion-confirm'));

    expect(await desktop.findByTestId('s1-promoted-t1')).toHaveAttribute('href', '/incidents/inc-2');
    expect(desktop.queryByTestId('s1-promote-t1')).toBeNull();
    expect((body as any).orgId).toBe('org-7');
    expect((body as any).classification).toBe('sentinelone-threat');
    expect(navigateTo).not.toHaveBeenCalled();
    expect(showToast).toHaveBeenCalledTimes(1);
    showToast.mock.calls[0]![0].action.onClick();
    expect(navigateTo).toHaveBeenCalledWith('/incidents/inc-2');
  });

  it('renders no remediation buttons for non-active threats', async () => {
    routeFetch([
      {
        id: 't9',
        orgId: 'org-9',
        deviceId: 'dev-9',
        threatName: 'Resolved item',
        severity: 'low',
        status: 'resolved',
        detectedAt: '2026-06-20T00:00:00Z',
      },
    ]);

    render(<S1ThreatList />);

    const desktop = within(await screen.findByTestId('responsive-table-desktop'));
    await desktop.findByTestId('s1-row-t9');
    expect(desktop.queryByTestId('s1-threat-kill-t9')).toBeNull();
    expect(desktop.queryByTestId('s1-threat-quarantine-t9')).toBeNull();
    expect(desktop.queryByTestId('s1-threat-rollback-t9')).toBeNull();
    expect(desktop.getByTestId('s1-promote-t9')).toBeInTheDocument();
  });

  it('shows empty and error states', async () => {
    routeFetch([]);
    const { unmount } = render(<S1ThreatList />);
    expect(await screen.findByText('No SentinelOne threats found.')).toBeInTheDocument();
    unmount();

    fetchWithAuth.mockReset();
    fetchWithAuth.mockResolvedValue({
      ok: false,
      status: 500,
      statusText: 'Server Error',
      json: async () => ({}),
    } as Response);

    render(<S1ThreatList />);
    expect(await screen.findByTestId('s1-error')).toHaveTextContent('Server error');
  });
  it('badges rows from a disconnected integration and hides threat actions but keeps promote', async () => {
    routeFetch([
      {
        id: 'td',
        orgId: 'org-1',
        deviceId: 'dev-1',
        threatName: 'Old threat',
        severity: 'high',
        status: 'active',
        integrationDisconnected: true,
      },
      {
        id: 'tc',
        orgId: 'org-1',
        deviceId: 'dev-2',
        threatName: 'Live threat',
        severity: 'high',
        status: 'active',
        integrationDisconnected: false,
      },
    ]);

    render(<S1ThreatList />);

    for (const layout of ['responsive-table-desktop', 'responsive-table-cards']) {
      const view = within(await screen.findByTestId(layout));
      await waitFor(() => expect(view.getAllByText('Old threat')).toHaveLength(1));
      const badges = view.getAllByTestId('s1-threat-disconnected-badge');
      expect(badges).toHaveLength(1);
      expect(badges[0]).toHaveTextContent('Disconnected integration');
      expect(badges[0]).toHaveAttribute(
        'title',
        'Synced from an integration that is no longer connected',
      );
      expect(view.queryByTestId('s1-threat-kill-td')).toBeNull();
      expect(view.queryByTestId('s1-threat-quarantine-td')).toBeNull();
      expect(view.queryByTestId('s1-threat-rollback-td')).toBeNull();
      expect(view.getByTestId('s1-promote-td')).toBeInTheDocument();
      expect(view.getByTestId('s1-threat-quarantine-tc')).toBeInTheDocument();
    }
  });
});

describe('S1ThreatList device cell', () => {
  it('links the device, without the click reaching the row, and keeps plain text with no device id', async () => {
    routeFetch([
      { id: 't1', orgId: 'org-1', deviceId: 'dev-1', deviceName: 'Workstation 1', threatName: 'Emotet', status: 'active' },
      { id: 't2', orgId: 'org-1', deviceId: null, deviceName: 'UNLINKED-1', threatName: 'Other', status: 'active' },
    ]);

    render(<S1ThreatList />);

    for (const layout of ['responsive-table-desktop', 'responsive-table-cards']) {
      const view = within(await screen.findByTestId(layout));
      const link = await view.findByRole('link', { name: 'Workstation 1' });
      expect(link).toHaveAttribute('href', '/devices/dev-1');
      expect(view.getByText('UNLINKED-1')).toBeInTheDocument();
      expect(view.queryByRole('link', { name: 'UNLINKED-1' })).toBeNull();
      navigateTo.mockClear();
      fireEvent.click(link);
      expect(navigateTo).toHaveBeenCalledTimes(1);
      expect(navigateTo).toHaveBeenCalledWith('/devices/dev-1');
    }
  });
});

describe('S1ThreatList device display name (#14589)', () => {
  it('shows the display name, the hostname when none is set, and the snapshot text for a row with no device id', async () => {
    routeFetch([
      { id: 't1', orgId: 'org-1', deviceId: 'dev-1', deviceName: 'Workstation 1', deviceDisplayName: 'Front desk', threatName: 'Emotet', status: 'active' },
      { id: 't2', orgId: 'org-1', deviceId: 'dev-2', deviceName: 'Workstation 2', deviceDisplayName: null, threatName: 'Other', status: 'active' },
      { id: 't3', orgId: 'org-1', deviceId: null, deviceName: null, deviceDisplayName: null, threatName: 'Gone', status: 'active' },
    ]);

    render(<S1ThreatList />);

    const view = within(await screen.findByTestId('responsive-table-desktop'));
    expect(await view.findByRole('link', { name: 'Front desk' })).toHaveAttribute('href', '/devices/dev-1');
    expect(view.getByRole('link', { name: 'Workstation 2' })).toHaveAttribute('href', '/devices/dev-2');
    expect(view.queryByRole('link', { name: 'Workstation 1' })).toBeNull();
    expect(view.getByText('Workstation 1')).toHaveAttribute('title', 'Workstation 1');
    expect(view.queryByText('-')).toBeNull();
    expect(within(view.getByTestId('s1-row-t3')).getAllByText('Not reported').length).toBeGreaterThan(0);
  });
});

describe('S1ThreatList asks before it acts on a device', () => {
  const row = (id: string, deviceId: string | null, extra: Partial<ThreatFixture> = {}): ThreatFixture => ({
    id, orgId: 'org-1', deviceId, deviceName: deviceId, threatName: `Threat ${id}`, severity: 'high', status: 'active', ...extra,
  });
  const actionCalls = () => fetchWithAuth.mock.calls.filter(([url]) => url === '/s1/threat-action');

  it.each([
    ['kill', /stops the running process/i],
    ['quarantine', /moves the file into quarantine/i],
    ['rollback', /earlier copies/i],
  ] as const)('%s: names the device, the threat and what happens, and sends nothing before the answer', async (action, effect) => {
    routeFetch([row('t1', 'dev-1', { deviceName: 'WS-1', deviceDisplayName: 'Front desk', threatName: 'Emotet' })]);
    render(<S1ThreatList />);
    const desktop = within(await screen.findByTestId('responsive-table-desktop'));
    fireEvent.click(await desktop.findByTestId(`s1-threat-${action}-t1`));

    const dialog = screen.getByTestId('threat-action-dialog');
    expect(dialog).toHaveTextContent('Front desk');
    expect(dialog).toHaveTextContent('Emotet');
    expect(dialog).toHaveTextContent(effect);
    expect(actionCalls()).toHaveLength(0);

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByTestId('threat-action-dialog')).toBeNull();
    expect(actionCalls()).toHaveLength(0);
  });

  it('takes no second click for a device with a request in flight, on any of its threats, and leaves other devices free', async () => {
    const rows = [row('t1', 'dev-1'), row('t2', 'dev-1'), row('t3', 'dev-2')];
    const settle: Array<(r: Response) => void> = [];
    fetchWithAuth.mockImplementation((url: string) => {
      if (url === '/s1/threat-action') return new Promise<Response>((resolve) => settle.push(resolve));
      return Promise.resolve(ok({ data: rows, pagination: { total: 3, limit: 100, offset: 0 } }));
    });
    render(<S1ThreatList />);
    const desktop = within(await screen.findByTestId('responsive-table-desktop'));
    fireEvent.click(await desktop.findByTestId('s1-threat-kill-t1'));
    fireEvent.click(screen.getByTestId('threat-action-confirm'));
    await waitFor(() => expect(actionCalls()).toHaveLength(1));

    for (const id of ['s1-threat-kill-t1', 's1-threat-rollback-t1', 's1-threat-quarantine-t2']) {
      expect(desktop.getByTestId(id)).toHaveAttribute('aria-disabled', 'true');
      expect(desktop.getByTestId(id)).toHaveAttribute('title', 'A request for this device is still being sent');
      // The button keeps its focus and says why; a click opens no question.
      fireEvent.click(desktop.getByTestId(id));
      expect(screen.queryByTestId('threat-action-dialog')).toBeNull();
    }
    expect(actionCalls()).toHaveLength(1);

    // Another device is independent, and its request does not free the first one.
    expect(desktop.getByTestId('s1-threat-kill-t3')).toHaveAttribute('aria-disabled', 'false');
    fireEvent.click(desktop.getByTestId('s1-threat-kill-t3'));
    fireEvent.click(screen.getByTestId('threat-action-confirm'));
    await waitFor(() => expect(actionCalls()).toHaveLength(2));
    expect(desktop.getByTestId('s1-threat-kill-t1')).toHaveAttribute('aria-disabled', 'true');
    settle[1](ok({ success: true }));
    await waitFor(() => expect(desktop.getByTestId('s1-threat-kill-t3')).toHaveAttribute('aria-disabled', 'false'));
    expect(desktop.getByTestId('s1-threat-kill-t1')).toHaveAttribute('aria-disabled', 'true');

    settle[0](ok({ success: true }));
    await waitFor(() => expect(desktop.getByTestId('s1-threat-kill-t1')).toHaveAttribute('aria-disabled', 'false'));
    expect(desktop.getByTestId('s1-threat-quarantine-t2')).toHaveAttribute('aria-disabled', 'false');
  });

  it('frees the device again when the request fails', async () => {
    fetchWithAuth.mockImplementation((url: string) =>
      Promise.resolve(url === '/s1/threat-action'
        ? ({ ok: false, status: 500, statusText: 'Server Error', json: async () => ({ error: 'nope' }) } as Response)
        : ok({ data: [row('t1', 'dev-1')], pagination: { total: 1, limit: 100, offset: 0 } })));
    render(<S1ThreatList />);
    const desktop = within(await screen.findByTestId('responsive-table-desktop'));
    fireEvent.click(await desktop.findByTestId('s1-threat-kill-t1'));
    fireEvent.click(screen.getByTestId('threat-action-confirm'));
    await waitFor(() => expect(actionCalls()).toHaveLength(1));
    await waitFor(() => expect(desktop.getByTestId('s1-threat-kill-t1')).toBeEnabled());
  });
});

describe('S1ThreatList reads and answers (round 2)', () => {
  const row = (id: string): ThreatFixture => ({ id, orgId: 'org-1', deviceId: `dev-${id}`, deviceName: `WS-${id}`, threatName: `Threat ${id}`, severity: 'high', status: 'active' });
  const list = (...ids: string[]) => ok({ data: ids.map(row), pagination: { total: ids.length, limit: 100, offset: 0 } });
  const desktop = () => within(screen.getByTestId('responsive-table-desktop'));

  it('an older answer never replaces a newer one', async () => {
    const reads: Array<{ url: string; settle: (r: Response) => void }> = [];
    fetchWithAuth.mockImplementation((url: string) => new Promise<Response>((settle) => reads.push({ url, settle })));
    render(<S1ThreatList />);
    await waitFor(() => expect(reads).toHaveLength(1));
    fireEvent.change(screen.getByTestId('s1-filter-severity'), { target: { value: 'high' } });
    await waitFor(() => expect(reads).toHaveLength(2));
    reads[1].settle(list('new'));
    expect(await desktop().findByText('Threat new')).toBeInTheDocument();
    reads[0].settle(list('old'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(desktop().queryByText('Threat old')).toBeNull();
    expect(desktop().getByText('Threat new')).toBeInTheDocument();
  });

  it('a late failure of an older read says nothing about the newer one', async () => {
    const reads: Array<(r: Response) => void> = [];
    fetchWithAuth.mockImplementation(() => new Promise<Response>((settle) => reads.push(settle)));
    render(<S1ThreatList />);
    await waitFor(() => expect(reads).toHaveLength(1));
    fireEvent.change(screen.getByTestId('s1-filter-severity'), { target: { value: 'high' } });
    await waitFor(() => expect(reads).toHaveLength(2));
    reads[1](list('new'));
    await desktop().findByText('Threat new');
    reads[0]({ ok: false, status: 403, statusText: 'Forbidden', json: async () => ({}) } as Response);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.queryByTestId('s1-denied')).toBeNull();
    expect(desktop().getByText('Threat new')).toBeInTheDocument();
  });

  it('reads the list after an action with the filters that are on screen then', async () => {
    let settle!: (r: Response) => void;
    fetchWithAuth.mockImplementation((url: string) =>
      url === '/s1/threat-action' ? new Promise<Response>((resolve) => { settle = resolve; }) : Promise.resolve(list('1')));
    render(<S1ThreatList />);
    fireEvent.click(await within(await screen.findByTestId('responsive-table-desktop')).findByTestId('s1-threat-kill-1'));
    fireEvent.click(screen.getByTestId('threat-action-confirm'));
    await waitFor(() => expect(settle).toBeDefined());
    fireEvent.change(screen.getByTestId('s1-filter-severity'), { target: { value: 'high' } });
    await waitFor(() => expect(getS1ThreatUrls().at(-1)).toContain('severity=high'));
    const before = getS1ThreatUrls().length;
    settle(ok({ data: {} }));
    await waitFor(() => expect(getS1ThreatUrls()).toHaveLength(before + 1));
    expect(getS1ThreatUrls().at(-1)).toContain('severity=high');
  });

  it('frees the device once the request is sent, not only when the list was read again', async () => {
    let held = false;
    fetchWithAuth.mockImplementation((url: string) => {
      if (url === '/s1/threat-action') { held = true; return Promise.resolve(ok({ data: {} })); }
      return held ? new Promise<Response>(() => {}) : Promise.resolve(list('1'));
    });
    render(<S1ThreatList />);
    fireEvent.click(await within(await screen.findByTestId('responsive-table-desktop')).findByTestId('s1-threat-kill-1'));
    fireEvent.click(screen.getByTestId('threat-action-confirm'));
    await waitFor(() => expect(showToast).toHaveBeenCalled());
    await waitFor(() => expect(hasThreatRequest('s1:device:dev-1')).toBe(false));
  });

  it('shows the warnings of an answer, and does not call the request a plain success', async () => {
    fetchWithAuth.mockImplementation((url: string) =>
      Promise.resolve(url === '/s1/threat-action' ? ok({ data: {}, warnings: ['It cannot be tracked.'] }) : list('1')));
    render(<S1ThreatList />);
    fireEvent.click(await within(await screen.findByTestId('responsive-table-desktop')).findByTestId('s1-threat-kill-1'));
    fireEvent.click(screen.getByTestId('threat-action-confirm'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({
      type: 'warning', message: 'Kill: request sent to SentinelOne, with a warning', detail: 'It cannot be tracked.',
    }));
    expect(showToast).toHaveBeenCalledTimes(1);
  });
});

describe('S1ThreatList in another language', () => {
  afterEach(async () => { await i18n.changeLanguage('en'); });

  it('starts with the value "all", not the translated word, so the first list is not filtered', async () => {
    await loadLocale('de-DE');
    await i18n.changeLanguage('de-DE');
    expect(i18n.t('security:securityS1ThreatList.all')).not.toMatch(/^all$/i);
    routeFetch([]);
    render(<S1ThreatList />);
    await waitFor(() => expect(getS1ThreatUrls().length).toBeGreaterThan(0));
    for (const url of getS1ThreatUrls()) expect(url).not.toMatch(/severity=|status=/);
    expect(screen.getByTestId('s1-filter-severity')).toHaveValue('all');
    expect(screen.getByTestId('s1-filter-status')).toHaveValue('all');
  });
});

describe('S1ThreatList shows only the actions the user may take', () => {
  const threat = { id: 't1', orgId: 'org-1', deviceId: 'dev-1', deviceName: 'WS-1', threatName: 'Emotet', severity: 'high', status: 'active' };
  const ACTIONS = ['s1-threat-kill-t1', 's1-threat-quarantine-t1', 's1-threat-rollback-t1'];

  it.each([
    ['a viewer: none', [['devices', 'read'], ['alerts', 'read']], []],
    ['devices:execute: Kill, Quarantine and Roll back', [['devices', 'execute']], ACTIONS],
    ['alerts:write: Promote', [['alerts', 'write']], ['s1-promote-t1']],
  ] as Array<[string, Array<[string, string]>, string[]]>)('%s', async (_name, permissions, offered) => {
    signIn(...permissions);
    routeFetch([threat]);
    render(<S1ThreatList />);
    const row = within(await within(await screen.findByTestId('responsive-table-desktop')).findByTestId('s1-row-t1'));
    for (const id of [...ACTIONS, 's1-promote-t1']) {
      if (offered.includes(id)) expect(row.getByTestId(id)).toBeInTheDocument();
      else expect(row.queryByTestId(id)).toBeNull();
    }
  });
});

describe('S1ThreatList words', () => {
  afterEach(async () => { await i18n.changeLanguage('en'); });

  it('shows the severity and the status in the language of the console', async () => {
    await loadLocale('de-DE');
    await i18n.changeLanguage('de-DE');
    routeFetch([
      { id: 't1', orgId: 'org-1', deviceId: 'dev-1', threatName: 'Emotet', severity: 'high', status: 'in_progress' },
      { id: 't2', orgId: 'org-1', deviceId: 'dev-1', threatName: 'Other', severity: null, status: 'active' },
    ]);
    render(<S1ThreatList />);
    const view = within(await screen.findByTestId('responsive-table-desktop'));
    const first = await view.findByTestId('s1-row-t1');
    expect(first).toHaveTextContent('Hoch');
    expect(first).toHaveTextContent('In Bearbeitung');
    expect(first).not.toHaveTextContent('in_progress');
    expect(view.getByTestId('s1-row-t2')).toHaveTextContent('Unbekannt');
  });
});
