// What the page of alert groups says when they cannot be read, when there are none, and when the feature is off.
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import '@/lib/i18n';

vi.mock('../../lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: () => true }),
  hasPermission: () => true,
}));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: (select: (state: { user: { canManagePartnerWide: boolean } }) => unknown) => select({ user: { canManagePartnerWide: true } }),
}));
vi.mock('../remediation/RemediationSuggestionsPanel', () => ({ default: () => null }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

import CorrelatedAlertGroups from './CorrelatedAlertGroups';
import { fetchWithAuth } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, status = 200) =>
  ({ ok: status < 400, status, statusText: '', json: () => Promise.resolve(payload) }) as unknown as Response;

const EMPTY = 'No correlated alert groups found.';
const FAILED = "Couldn't load the alert groups";
const rootCause = { id: 'a1', title: 'Alert a1', severity: 'high', status: 'active', device: 'SRV-1', deviceId: 'd1', ownerKind: 'device', triggeredAt: '2026-06-18T12:00:00.000Z' };
const GROUP = {
  id: 'g1', orgId: 'org-a', rootCause, relatedCount: 0, memberCount: 1, alerts: [rootCause], correlationScore: 0.9, noiseReductionPercent: 50,
  status: 'open', firstSeenAt: '2026-06-18T12:00:00.000Z', lastSeenAt: '2026-06-18T12:10:00.000Z',
};

let read: () => Response;
let correlationEnabled: boolean;
beforeEach(() => {
  vi.clearAllMocks();
  useOrgStore.setState({ currentOrgId: 'org-a' });
  correlationEnabled = true;
  fetchMock.mockImplementation(async (url) => {
    if (url === '/config/ml-feature-flags') {
      return json({ mlFeatureFlags: { 'ml.alert_correlation.enabled': { flag: 'ml.alert_correlation.enabled', enabled: correlationEnabled, defaultEnabled: false, source: 'org_settings' } } });
    }
    return url === '/alerts/correlations' ? read() : json({ data: [] });
  });
});

it.each([
  ['a 500', () => json({}, 500)],
  ['a network error', () => { throw new TypeError('Failed to fetch'); }],
])('%s is said in place of the empty text; Retry keeps focus and shows the groups', async (_name, fault) => {
  read = fault;
  render(<CorrelatedAlertGroups />);
  expect(await screen.findByText(FAILED)).toBeInTheDocument();
  expect(screen.queryByText(EMPTY)).toBeNull();
  read = () => json({ groups: [GROUP] });
  const retry = screen.getByRole('button', { name: 'Retry' });
  retry.focus();
  fireEvent.click(retry);
  expect((await screen.findAllByText('Alert a1')).length).toBeGreaterThan(0);
  expect(screen.queryByText(FAILED)).toBeNull();
  await waitFor(() => expect(document.activeElement).not.toBe(document.body));
});

it('a refusal says that access is missing and offers no Retry', async () => {
  read = () => json({ error: 'Forbidden' }, 403);
  render(<CorrelatedAlertGroups />);
  expect(await screen.findByText('Access denied')).toBeInTheDocument();
  expect(screen.queryByText(FAILED)).toBeNull();
  expect(screen.queryByText(EMPTY)).toBeNull();
  expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
});

it('a refresh that is refused takes the groups off the screen', async () => {
  read = () => json({ groups: [GROUP] });
  render(<CorrelatedAlertGroups />);
  await screen.findAllByText('Alert a1');
  read = () => json({ error: 'Forbidden' }, 403);
  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
  expect(await screen.findByText('Access denied')).toBeInTheDocument();
  expect(screen.queryByText('Alert a1')).toBeNull();
});

it('no groups: says when one appears and leads to the alerts', async () => {
  read = () => json({ groups: [] });
  render(<CorrelatedAlertGroups />);
  expect(await screen.findByText(EMPTY)).toBeInTheDocument();
  expect(screen.getByText(/A group appears when several alerts seem to share one cause\./)).toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'Go to alerts' })).toHaveAttribute('href', '/alerts');
});

it('switched off: says where it is switched on and leads to the alerts', async () => {
  correlationEnabled = false;
  read = () => json({ groups: [GROUP] });
  render(<CorrelatedAlertGroups />);
  expect(await screen.findByText('Alert correlation disabled')).toBeInTheDocument();
  expect(screen.getByText(/ml\.alert_correlation\.enabled/)).toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'Go to alerts' })).toHaveAttribute('href', '/alerts');
  expect(screen.queryByText(EMPTY)).toBeNull();
});
