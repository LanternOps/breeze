// A part of the Delivery page that could not be read, and one that was refused.
import '@/lib/i18n';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
vi.mock('../../stores/auth', () => ({ useAuthStore: (select: (state: unknown) => unknown) => select({ user: { permissions: [{ resource: 'alerts', action: 'write' }] } }), fetchWithAuth: vi.fn() }));
vi.mock('../../stores/orgStore', () => {
  const state = { currentOrgId: 'org-1' };
  return { useOrgStore: Object.assign((select?: (s: typeof state) => unknown) => (select ? select(state) : state), { getState: () => state }) };
});
vi.mock('@/hooks/useDefaultOwnerScope', () => ({ useDefaultOwnerScope: () => ({ isPartnerScope: false, defaultOwnerScope: 'organization' }) }));
vi.mock('./AlertsTabStrip', () => ({ default: () => null }));
vi.mock('./delivery/ChannelsSection', () => ({ default: () => <div data-testid="channels-ready" /> }));
vi.mock('./delivery/RoutingSection', () => ({ default: () => <div data-testid="routing-ready" /> }));
vi.mock('./delivery/DeliveryRuleSetPreview', () => ({ default: () => null }));
import { fetchWithAuth } from '../../stores/auth';
import DeliveryPage from './DeliveryPage';

const fetchMock = vi.mocked(fetchWithAuth);
const json = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body }) as Response;
const FAILED = 'Could not load delivery settings.';
const NO_POLICIES = /No escalation policies yet/;
const calls = (rail: string) => fetchMock.mock.calls.filter(([url]) => String(url).includes(`rail=${rail}`)).length;

let escalation: () => Response;
beforeEach(() => {
  vi.clearAllMocks();
  fetchMock.mockImplementation(async (url) => (String(url).includes('rail=escalation') ? escalation() : json({ data: [] })));
});

it.each([
  ['a 500', () => json({}, 500)],
  ['a network error', () => { throw new TypeError('Failed to fetch'); }],
])('%s is not "no policies"; Retry reads only that part and keeps focus', async (_name, fault) => {
  escalation = fault;
  render(<DeliveryPage />);
  expect(await screen.findByText(FAILED)).toBeInTheDocument();
  expect(screen.queryByText(NO_POLICIES)).toBeNull();
  escalation = () => json({ data: [] });
  const retry = screen.getByRole('button', { name: 'Retry' });
  retry.focus();
  fireEvent.click(retry);
  expect(await screen.findByText(NO_POLICIES)).toBeInTheDocument();
  expect(screen.queryByText(FAILED)).toBeNull();
  expect([calls('channels'), calls('routing'), calls('escalation')]).toEqual([1, 1, 2]);
  await waitFor(() => expect(document.activeElement).not.toBe(document.body));
});

it('a refused part says that access is missing, under its heading, with no Retry', async () => {
  escalation = () => json({ error: 'Forbidden' }, 403);
  render(<DeliveryPage />);
  expect(await screen.findByText('Access denied')).toBeInTheDocument();
  expect(screen.getByRole('heading', { name: 'Escalation policies' })).toBeInTheDocument();
  expect(screen.getByTestId('channels-ready')).toBeInTheDocument();
  expect(screen.queryByText(FAILED)).toBeNull();
  expect(screen.queryByText(NO_POLICIES)).toBeNull();
  expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
});

it('a page refused as a whole says so once', async () => {
  fetchMock.mockImplementation(async () => json({ error: 'Forbidden' }, 403));
  render(<DeliveryPage />);
  await screen.findByTestId('delivery-denied');
  expect(screen.getAllByText('Access denied')).toHaveLength(1);
  expect(screen.queryByText(FAILED)).toBeNull();
  expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
});

it('no escalation policies: the empty state opens the form of a new one', async () => {
  escalation = () => json({ data: [] });
  render(<DeliveryPage />);
  const empty = await screen.findByTestId('escalation-empty');
  fireEvent.click(within(empty).getByRole('button', { name: 'New escalation policy' }));
  expect(await screen.findByTestId('escalation-policy-drawer')).toBeInTheDocument();
});
