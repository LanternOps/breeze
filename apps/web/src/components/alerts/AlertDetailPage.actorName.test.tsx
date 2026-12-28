import { render, screen, waitFor } from '@testing-library/react';
import '../../lib/i18n';
import { describe, it, expect, vi, beforeEach } from 'vitest';

// The page renders a remediation panel that fetches on mount; stub it so this
// suite stays focused on the "Acknowledged by / Resolved by" rendering.
vi.mock('../remediation/RemediationSuggestionsPanel', () => ({
  default: () => null,
}));

const fetchWithAuth = vi.fn();

const held = vi.hoisted(() => ({ permissions: null as string[] | null, users: [] as string[] }));
vi.mock('../../lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: (r: string, a: string) => held.permissions === null || held.permissions.includes(`${r}:${a}`) }),
  hasPermission: () => true,
}));

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: (...args: unknown[]) => fetchWithAuth(...args),
  registerOrgIdProvider: vi.fn(),
}));

import AlertDetailPage from './AlertDetailPage';
import { recordAction } from './alertRecordActions.testHost';
import { useOrgStore } from '@/stores/orgStore';

const ACK_USER_ID = '9cea2f85-2da1-445d-88cc-7c404d7504c4';
const RESOLVE_USER_ID = '1f0e3f2c-9a2b-4c7d-9f10-8f6a2b3c4d5e';

type RawAlert = {
  id: string;
  title: string;
  message: string;
  severity: string;
  status: string;
  deviceId: string;
  deviceName: string;
  triggeredAt: string;
  acknowledgedAt?: string;
  acknowledgedBy?: string;
  acknowledgedByName?: string | null;
  resolvedAt?: string;
  resolvedBy?: string;
  resolvedByName?: string | null;
  resolutionNote?: string | null;
  resolutionReason?: string | null;
};

const baseAlert: RawAlert = {
  id: 'a-1',
  title: 'CPU high',
  message: 'CPU over 90%',
  severity: 'critical',
  status: 'acknowledged',
  deviceId: 'd-1',
  deviceName: 'web-01',
  triggeredAt: '2026-08-24T16:00:00Z',
  acknowledgedAt: '2026-08-24T17:00:19Z',
};

function mockFetch(alert: RawAlert) {
  fetchWithAuth.mockImplementation((url: string) => {
    if (url === '/users') return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ data: held.users.map((id) => ({ id })) }) });
    if (url.endsWith('/tickets')) {
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ data: [] }),
      });
    }
    return Promise.resolve({
      ok: true,
      status: 200,
      json: () => Promise.resolve(alert),
    });
  });
}

function renderPage(alert: RawAlert) {
  mockFetch(alert);
  return render(<AlertDetailPage alertId={alert.id} />);
}

beforeEach(() => {
  held.permissions = null;
  held.users = [ACK_USER_ID, RESOLVE_USER_ID];
  fetchWithAuth.mockReset();
  useOrgStore.setState({ serviceManagementMode: 'native' });
});

describe('AlertDetailPage — acknowledged/resolved actor (#3966)', () => {
  it('shows the technician’s name instead of the raw user id', async () => {
    const { container } = renderPage({
      ...baseAlert,
      acknowledgedBy: ACK_USER_ID,
      acknowledgedByName: 'Breeze Admin',
    });

    await screen.findByText(/Breeze Admin/);
    expect(container.textContent).not.toContain(ACK_USER_ID);
  });

  it('keeps the raw id available as a tooltip for tooling', async () => {
    const { container } = renderPage({
      ...baseAlert,
      acknowledgedBy: ACK_USER_ID,
      acknowledgedByName: 'Breeze Admin',
    });

    await screen.findByText(/Breeze Admin/);
    expect(container.querySelector(`[title="${ACK_USER_ID}"]`)).toBeTruthy();
  });

  it('falls back to a generic label — never the UUID — when the name is unknown', async () => {
    const { container } = renderPage({
      ...baseAlert,
      acknowledgedBy: ACK_USER_ID,
      acknowledgedByName: null,
    });

    await screen.findByText(/Unknown user/);
    expect(container.textContent).not.toContain(ACK_USER_ID);
  });

  it('resolves the resolvedBy actor the same way', async () => {
    const { container } = renderPage({
      ...baseAlert,
      status: 'resolved',
      resolvedAt: '2026-08-24T18:00:00Z',
      resolvedBy: RESOLVE_USER_ID,
      resolvedByName: 'Dana Tech',
    });

    await screen.findByText(/Dana Tech/);
    await waitFor(() => expect(container.textContent).not.toContain(RESOLVE_USER_ID));
  });
});

describe('AlertDetailPage — the people are links', () => {
  const both = {
    ...baseAlert, status: 'resolved', resolvedAt: '2026-08-24T18:00:00Z',
    acknowledgedBy: ACK_USER_ID, acknowledgedByName: 'Breeze Admin', resolvedBy: RESOLVE_USER_ID, resolvedByName: 'Dana Tech',
  };

  it('opens the user from their name', async () => {
    held.permissions = ['alerts:read', 'users:read'];
    renderPage(both);
    expect(await screen.findByRole('link', { name: 'Breeze Admin' })).toHaveAttribute('href', `/settings/users#${ACK_USER_ID}`);
    expect(screen.getByRole('link', { name: 'Dana Tech' })).toHaveAttribute('href', `/settings/users#${RESOLVE_USER_ID}`);
  });

  it('shows the plain name of a person who is not among the users the reader can open', async () => {
    held.permissions = ['alerts:read', 'users:read'];
    held.users = [RESOLVE_USER_ID];
    renderPage(both);
    await screen.findByRole('link', { name: 'Dana Tech' });
    expect(screen.getByText('Breeze Admin')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Breeze Admin' })).toBeNull();
  });

  it('is plain text for a reader who may not open users, and for a user who is gone', async () => {
    held.permissions = ['alerts:read'];
    const { unmount } = renderPage(both);
    await screen.findByText('Breeze Admin');
    expect(screen.queryByRole('link', { name: 'Breeze Admin' })).toBeNull();
    unmount();
    held.permissions = ['alerts:read', 'users:read'];
    renderPage({ ...both, acknowledgedByName: null });
    await screen.findByText('Unknown user');
    expect(screen.queryByRole('link', { name: 'Unknown user' })).toBeNull();
  });
});

describe('AlertDetailPage — resolution reason (#13577)', () => {
  const resolved = { ...baseAlert, status: 'resolved', resolvedAt: '2026-08-24T18:00:00Z' };

  it('shows "Automatically" and a readable reason for a monitor-detached resolve', async () => {
    renderPage({ ...resolved, resolutionReason: 'source_retired', resolutionNote: 'Resolved automatically: raw text' });
    const info = await screen.findByTestId('alert-resolution-info');
    expect(info.textContent).toContain('Automatically');
    expect(info.textContent).toContain('monitor no longer applies');
  });

  it('shows the person and their note, not "Automatically", for a manual resolve', async () => {
    const { container } = renderPage({
      ...resolved, resolvedBy: RESOLVE_USER_ID, resolvedByName: 'Dana Tech',
      resolutionReason: 'manual', resolutionNote: 'Replaced the disk',
    });
    const info = await screen.findByTestId('alert-resolution-info');
    expect(info.textContent).toBe('Replaced the disk');
    expect(container.textContent).toContain('Dana Tech');
    expect(container.textContent).not.toContain('Automatically');
  });
});

describe('AlertDetailPage — Service Management mode gate (#5075 W04)', () => {
  it('shows the Create ticket action when the partner runs the native mode', async () => {
    useOrgStore.setState({ serviceManagementMode: 'native' });
    renderPage(baseAlert);

    await screen.findByRole('heading', { name: baseAlert.title });
    expect(recordAction('Create ticket')).not.toBeNull();
  });

  it('hides the Create ticket action when the partner runs Service Management off', async () => {
    useOrgStore.setState({ serviceManagementMode: 'off' });
    renderPage(baseAlert);

    // Something else from the page must render first, or a query that always
    // finds nothing (because the page never mounted) would pass vacuously.
    await screen.findByRole('heading', { name: baseAlert.title });
    expect(recordAction('Create ticket')).toBeNull();
  });
});
