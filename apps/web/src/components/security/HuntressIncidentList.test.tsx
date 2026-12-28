import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fetchWithAuth = vi.fn();
const navigateTo = vi.fn();

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: (...args: unknown[]) => fetchWithAuth(...args) }));
vi.mock('@/lib/navigation', () => ({ navigateTo: (...args: unknown[]) => navigateTo(...args) }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

import { i18n, loadLocale } from '@/lib/i18n';
import { useAuthStore } from '../../stores/auth';
import HuntressIncidentList from './HuntressIncidentList';

const signIn = (...permissions: Array<[string, string]>) =>
  useAuthStore.setState({ user: { id: 'u1', permissions: permissions.map(([resource, action]) => ({ resource, action })) } } as never);

function ok(body: unknown) {
  return { ok: true, status: 200, statusText: 'OK', json: async () => body } as Response;
}

type IncidentFixture = {
  id: string;
  orgId?: string;
  deviceId?: string | null;
  deviceHostname?: string | null;
  deviceDisplayName?: string | null;
  title: string;
  severity?: string | null;
  status: string;
  category?: string | null;
  reportedAt?: string | null;
  integrationDisconnected?: boolean;
};

function routeFetch(rows: IncidentFixture[] = [], total = rows.length) {
  fetchWithAuth.mockImplementation((url: string) => {
    if (url.startsWith('/huntress/incidents')) {
      return Promise.resolve(ok({ data: rows, total, limit: 100, offset: 0 }));
    }
    return Promise.resolve(ok({ data: [] }));
  });
}

function getHuntressUrls() {
  return fetchWithAuth.mock.calls
    .map(([url]) => String(url))
    .filter((url) => url.startsWith('/huntress/incidents'));
}

beforeEach(() => {
  fetchWithAuth.mockReset();
  navigateTo.mockReset();
  signIn(['*', '*']);
});

describe('HuntressIncidentList', () => {
  it('lists incidents from the flat envelope and navigates rows to the device', async () => {
    routeFetch([
      {
        id: 'i1',
        deviceId: 'dev-3',
        deviceHostname: 'SRV-2',
        title: 'Persistence',
        severity: 'critical',
        status: 'open',
        category: 'malware',
        reportedAt: '2026-06-21T00:00:00Z',
      },
    ]);

    render(<HuntressIncidentList />);

    const desktop = within(await screen.findByTestId('responsive-table-desktop'));
    expect(desktop.getByText('Persistence')).toBeInTheDocument();
    fireEvent.click(await desktop.findByTestId('huntress-row-i1'));

    expect(navigateTo).toHaveBeenCalledWith('/devices/dev-3');
    const firstUrl = getHuntressUrls()[0];
    expect(firstUrl).toContain('/huntress/incidents');
    expect(firstUrl).toContain('limit=100');
    expect(firstUrl).not.toContain('orgId=');
  });

  it('sends the status filter in the query', async () => {
    routeFetch([]);

    render(<HuntressIncidentList />);
    await waitFor(() => expect(getHuntressUrls().length).toBeGreaterThan(0));
    fetchWithAuth.mockClear();

    fireEvent.change(screen.getByTestId('huntress-filter-status'), { target: { value: 'open' } });

    await waitFor(() => {
      const latestUrl = getHuntressUrls().at(-1) ?? '';
      const params = new URL(latestUrl, 'http://localhost').searchParams;
      expect(params.get('status')).toBe('open');
      expect(params.get('orgId')).toBeNull();
    });
  });

  it('asks before it promotes an incident, then stays on the list and links to the record', async () => {
    let body: unknown;
    fetchWithAuth.mockImplementation((url: string, init?: RequestInit) => {
      if (url.startsWith('/huntress/incidents')) {
        return Promise.resolve(ok({
          data: [
            {
              id: 'i1',
              orgId: 'org-3',
              deviceId: 'dev-3',
              deviceHostname: 'SRV-2',
              title: 'Persistence',
              severity: 'critical',
              status: 'open',
              category: 'malware',
              reportedAt: '2026-06-21T00:00:00Z',
            },
          ],
          total: 1,
          limit: 100,
          offset: 0,
        }));
      }
      if (url === '/incidents') {
        body = JSON.parse(String(init?.body));
        return Promise.resolve({ ok: true, status: 201, json: async () => ({ id: 'inc-3' }) } as Response);
      }
      return Promise.resolve(ok({ data: [] }));
    });

    render(<HuntressIncidentList />);

    const desktop = within(await screen.findByTestId('responsive-table-desktop'));
    fireEvent.click(await desktop.findByTestId('huntress-promote-i1'));

    expect(screen.getByTestId('promotion-dialog')).toHaveTextContent('SRV-2');
    expect(screen.getByTestId('promotion-dialog')).toHaveTextContent('Persistence');
    expect(body).toBeUndefined();
    fireEvent.click(screen.getByTestId('promotion-confirm'));

    expect(await desktop.findByTestId('huntress-promoted-i1')).toHaveAttribute('href', '/incidents/inc-3');
    expect((body as any).orgId).toBe('org-3');
    expect((body as any).classification).toBe('huntress-incident');
    expect(navigateTo).not.toHaveBeenCalled();
  });
  it('badges incidents from a disconnected integration in table and card layouts only', async () => {
    routeFetch([
      { id: 'd1', title: 'Old incident', status: 'open', integrationDisconnected: true },
      { id: 'c1', title: 'Live incident', status: 'open', integrationDisconnected: false },
    ]);

    render(<HuntressIncidentList />);

    for (const layout of ['responsive-table-desktop', 'responsive-table-cards']) {
      const view = within(await screen.findByTestId(layout));
      await waitFor(() => expect(view.getByText('Old incident')).toBeInTheDocument());
      const badges = view.getAllByTestId('huntress-incident-disconnected-badge');
      expect(badges).toHaveLength(1);
      expect(badges[0]).toHaveTextContent('Disconnected integration');
      expect(badges[0]).toHaveAttribute(
        'title',
        'Synced from an integration that is no longer connected',
      );
      expect(badges[0].parentElement).toHaveTextContent('Old incident');
    }
  });
});

describe('HuntressIncidentList device cell', () => {
  it('links the device, without the click reaching the row, and keeps plain text with no device id', async () => {
    routeFetch([
      { id: 'i1', deviceId: 'dev-3', deviceHostname: 'SRV-2', title: 'Persistence', status: 'open' },
      { id: 'i2', deviceId: null, deviceHostname: 'UNLINKED-1', title: 'Beacon', status: 'open' },
    ]);

    render(<HuntressIncidentList />);

    for (const layout of ['responsive-table-desktop', 'responsive-table-cards']) {
      const view = within(await screen.findByTestId(layout));
      const link = await view.findByRole('link', { name: 'SRV-2' });
      expect(link).toHaveAttribute('href', '/devices/dev-3');
      expect(view.getByText('UNLINKED-1')).toBeInTheDocument();
      expect(view.queryByRole('link', { name: 'UNLINKED-1' })).toBeNull();
      navigateTo.mockClear();
      fireEvent.click(link);
      expect(navigateTo).toHaveBeenCalledTimes(1);
      expect(navigateTo).toHaveBeenCalledWith('/devices/dev-3');
    }
  });
});

describe('HuntressIncidentList device display name (#14589)', () => {
  it('shows the display name, the hostname when none is set, and the snapshot text for an unlinked row', async () => {
    routeFetch([
      { id: 'i1', deviceId: 'dev-3', deviceHostname: 'SRV-2', deviceDisplayName: 'Back office', title: 'Persistence', status: 'open' },
      { id: 'i2', deviceId: 'dev-4', deviceHostname: 'SRV-4', deviceDisplayName: null, title: 'Beacon', status: 'open' },
      { id: 'i3', deviceId: null, deviceHostname: null, deviceDisplayName: null, title: 'Orphan', status: 'open' },
    ]);

    render(<HuntressIncidentList />);

    const view = within(await screen.findByTestId('responsive-table-desktop'));
    expect(await view.findByRole('link', { name: 'Back office' })).toHaveAttribute('href', '/devices/dev-3');
    expect(view.getByRole('link', { name: 'SRV-4' })).toHaveAttribute('href', '/devices/dev-4');
    expect(view.queryByRole('link', { name: 'SRV-2' })).toBeNull();
    expect(view.getByText('SRV-2')).toHaveAttribute('title', 'SRV-2');
    expect(view.queryByText('-')).toBeNull();
    expect(within(view.getByTestId('huntress-row-i3')).getAllByText('Not reported').length).toBeGreaterThan(0);
  });
});

describe('HuntressIncidentList in another language', () => {
  afterEach(async () => { await i18n.changeLanguage('en'); });

  it('starts with the value "all", not the translated word, so the first list is not filtered', async () => {
    await loadLocale('de-DE');
    await i18n.changeLanguage('de-DE');
    expect(i18n.t('security:securityHuntressIncidentList.all')).not.toMatch(/^all$/i);
    routeFetch([]);
    render(<HuntressIncidentList />);
    await waitFor(() => expect(getHuntressUrls().length).toBeGreaterThan(0));
    for (const url of getHuntressUrls()) expect(url).not.toMatch(/severity=|status=/);
    expect(screen.getByTestId('huntress-filter-severity')).toHaveValue('all');
    expect(screen.getByTestId('huntress-filter-status')).toHaveValue('all');
  });
});

describe('HuntressIncidentList promotion permission', () => {
  it.each([
    ['is hidden without alerts:write', ['alerts', 'read'], 0],
    ['is offered with it', ['alerts', 'write'], 1],
  ] as Array<[string, [string, string], number]>)('Promote %s', async (_name, permission, count) => {
    signIn(permission);
    routeFetch([{ id: 'i1', deviceId: 'dev-3', deviceHostname: 'SRV-2', title: 'Persistence', status: 'open' }]);
    render(<HuntressIncidentList />);
    const row = within(await within(await screen.findByTestId('responsive-table-desktop')).findByTestId('huntress-row-i1'));
    expect(row.queryAllByTestId('huntress-promote-i1')).toHaveLength(count);
  });
});

describe('HuntressIncidentList words', () => {
  afterEach(async () => { await i18n.changeLanguage('en'); });

  it('shows severity, status and category in the language of the console', async () => {
    await loadLocale('de-DE');
    await i18n.changeLanguage('de-DE');
    routeFetch([{ id: 'i1', deviceId: 'dev-3', deviceHostname: 'SRV-2', title: 'Persistence', severity: 'critical', status: 'dismissed', category: 'malware' }]);
    render(<HuntressIncidentList />);
    const row = await within(await screen.findByTestId('responsive-table-desktop')).findByTestId('huntress-row-i1');
    expect(row).toHaveTextContent('Kritisch');
    expect(row).toHaveTextContent('Verworfen');
    expect(row).toHaveTextContent('Schadsoftware');
  });
});
