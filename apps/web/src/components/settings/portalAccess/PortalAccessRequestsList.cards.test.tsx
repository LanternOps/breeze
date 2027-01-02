import '@/lib/i18n';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';

const fetchWithAuth = vi.fn();
vi.mock('../../../stores/auth', () => ({
  fetchWithAuth: (...a: unknown[]) => fetchWithAuth(...a),
  registerOrgIdProvider: vi.fn(),
  // Nobody, so the list saves no preferences among the requests counted here.
  useAuthStore: Object.assign((sel: (s: unknown) => unknown) => sel({ user: null }), { getState: () => ({ user: null }) }),
}));
const session = vi.hoisted(() => ({ grants: [] as string[] }));
vi.mock('@/lib/permissions', () => ({
  usePermissions: () => ({ can: (resource: string, action: string) => session.grants.includes(`${resource}:${action}`) }),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../../shared/Toast', () => ({ showToast: vi.fn() }));

import { PortalAccessRequestsList } from './PortalAccessRequestsList';

const BASE = '/orgs/organizations/org-1/portal-access-requests';
const request = (n: number, over: Record<string, unknown> = {}) => ({
  id: `r${n}`, orgId: 'org-1', email: `r${String(n).padStart(2, '0')}@acme.test`, name: `Person ${n}`, status: 'pending', source: 'self',
  entraTenantId: null, googleHostedDomain: null, domainVerified: true, accountExists: false,
  createdAt: '2026-09-01T10:00:00.000Z', lastRequestedAt: '2026-09-01T10:00:00.000Z', ...over,
});
let rows: ReturnType<typeof request>[];
let hasMore: boolean;
let down: boolean;
const sent = (path: string) => fetchWithAuth.mock.calls
  .filter(([url, init]) => url === `${BASE}/${path}` && init?.method === 'POST')
  .map(([, init]) => (init.body ? JSON.parse(init.body) : null));

beforeEach(() => {
  fetchWithAuth.mockReset();
  session.grants = ['organizations:read', 'organizations:write'];
  rows = [request(1), request(2), request(3)];
  hasMore = false;
  down = false;
  fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url.endsWith('/decide')) {
      const { requestIds, decision } = JSON.parse(String(init?.body));
      const result = decision === 'approve' ? 'approved' : 'denied';
      rows = rows.filter((r) => !requestIds.includes(r.id));
      return Response.json({ data: requestIds.map((requestId: string) => ({ requestId, result })) });
    }
    if (init?.method === 'POST') {
      rows = rows.filter((r) => !url.includes(`/${r.id}/`));
      return Response.json({ data: {} });
    }
    if (down) return Response.json({}, { status: 503 });
    return Response.json({ data: rows, hasMore });
  });
});

const cardOf = (id: string) => within(screen.getByTestId(`portal-access-requests-list-cards-card-${id}`));
const open = async () => { render(<PortalAccessRequestsList orgId="org-1" />); await screen.findByTestId('portal-access-requests'); };
const cards = () => screen.getAllByTestId(/^portal-access-requests-list-cards-card-r\d+$/).map((card) => card.getAttribute('data-testid')!.replace('portal-access-requests-list-cards-card-', ''));

describe('requests for portal access on a phone', () => {
  it('each request is a card with who asked, how, when, and both decisions', async () => {
    rows = [request(1, { source: 'google', googleHostedDomain: 'acme.test' }), request(2)];
    await open();
    const card = cardOf('r1');
    expect(card.getByText('r01@acme.test')).toBeInTheDocument();
    expect(card.getByText('Person 1')).toBeInTheDocument();
    expect(card.getByText('How they asked')).toBeInTheDocument();
    expect(card.getByText('Google · acme.test')).toBeInTheDocument();
    expect(card.getByText('Requested')).toBeInTheDocument();
    fireEvent.click(card.getByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(screen.queryByTestId('portal-access-requests-list-cards-card-r1')).toBeNull());
    expect(sent('r1/approve')).toHaveLength(1);
    fireEvent.click(cardOf('r2').getByRole('button', { name: 'Deny' }));
    expect(await screen.findByText('Deny the request from r02@acme.test? They get an email saying it was not approved.')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('portal-access-request-deny-confirm'));
    await waitFor(() => expect(sent('r2/deny')).toHaveLength(1));
  });

  it('a card says why Approve is off, in words that belong to it alone', async () => {
    rows = [request(1, { domainVerified: false })];
    await open();
    const approve = cardOf('r1').getByRole('button', { name: 'Approve' });
    expect(approve).toBeDisabled();
    expect(approve).toHaveAccessibleDescription('Approve is unavailable: invite this person directly if they should have access.');
    const ids = [...document.querySelectorAll('[id]')].map((node) => node.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('ticks requests on cards, one and all, and decides them together', async () => {
    await open();
    fireEvent.click(cardOf('r2').getByRole('checkbox', { name: 'Select r02@acme.test' }));
    expect(screen.getByTestId('portal-access-requests-list-bulk-count')).toHaveTextContent('1 selected');
    const phone = within(screen.getByTestId('responsive-table-cards'));
    fireEvent.click(phone.getByRole('checkbox', { name: 'Select all requests' }));
    expect(screen.getByTestId('portal-access-requests-list-bulk-count')).toHaveTextContent('3 selected');
    fireEvent.click(screen.getByTestId('portal-access-requests-list-bulk-action-approve'));
    await waitFor(() => expect(sent('decide')).toEqual([{ requestIds: ['r1', 'r2', 'r3'], decision: 'approve' }]));
  });

  it('a request that was not decided says so on its card', async () => {
    fetchWithAuth.mockImplementation(async (_url: string, init?: RequestInit) => (init?.method === 'POST'
      ? Response.json({ data: [{ requestId: 'r1', result: 'PORTAL_ACCESS_REQUEST_ACCOUNT_EXISTS' }] })
      : Response.json({ data: rows, hasMore: false })));
    await open();
    fireEvent.click(cardOf('r1').getByRole('checkbox'));
    fireEvent.click(screen.getByTestId('portal-access-requests-list-bulk-action-approve'));
    await waitFor(() => expect(cardOf('r1').getByRole('status')).toHaveTextContent('Already has an account'));
  });

  it('sorts the cards, and what is ticked stays ticked', async () => {
    await open();
    fireEvent.click(cardOf('r1').getByRole('checkbox'));
    fireEvent.change(screen.getByTestId('portal-access-requests-list-cards-sort'), { target: { value: 'person:desc' } });
    expect(cards()).toEqual(['r3', 'r2', 'r1']);
    expect(cardOf('r1').getByRole('checkbox')).toBeChecked();
    expect(window.location.hash).toBe('');
  });

  it('offers no order for a list that the server cut', async () => {
    hasMore = true;
    await open();
    expect(screen.queryByTestId('portal-access-requests-list-cards-sort')).toBeNull();
  });

  it('offers neither boxes nor decisions without organizations:write', async () => {
    session.grants = ['organizations:read'];
    await open();
    expect(cardOf('r1').getByText('r01@acme.test')).toBeInTheDocument();
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(cardOf('r1').queryByRole('button')).toBeNull();
  });
});

it('a ticked request that was decided by itself is no longer counted or sent, also when the list cannot be read again', async () => {
  await open();
  for (const n of [1, 2]) fireEvent.click(screen.getAllByRole('checkbox', { name: `Select r0${n}@acme.test` })[0]!);
  down = true;
  fireEvent.click(cardOf('r1').getByRole('button', { name: 'Approve' }));
  await screen.findByTestId('portal-access-requests-refresh-error');
  expect(screen.getByTestId('portal-access-requests-list-bulk-count')).toHaveTextContent('1 selected');
  fireEvent.click(screen.getByTestId('portal-access-requests-list-bulk-action-approve'));
  await waitFor(() => expect(sent('decide')).toEqual([{ requestIds: ['r2'], decision: 'approve' }]));
});
