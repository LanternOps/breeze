import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import ContactsCard from './ContactsCard';
import { expectNoRowAction, findRowAction } from './contactsRowActions';

const fetchWithAuthMock = vi.fn();
vi.mock('@/hooks/useScopeChange', () => ({ useScopeChange: () => {} }));
vi.mock('@/lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: () => true }) }));
vi.mock('../../stores/auth', () => ({ registerOrgIdProvider: vi.fn(),
  fetchWithAuth: (...a: unknown[]) => fetchWithAuthMock(...a),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

const ORG = '11111111-1111-4111-8111-111111111111';

function jsonResponse(body: unknown, status = 200) {
  return Promise.resolve(
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }),
  );
}

function contact(id: string, createdVia: string | null, confirmedBy: string | null = null) {
  return {
    id, orgId: ORG, siteId: null, name: `Name ${id}`, email: `${id}@acme.test`, phone: null, mobile: null,
    title: null, roles: [], isPrimary: false, notes: null,
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    createdVia, requesterConfirmedBy: confirmedBy, requesterConfirmedAt: confirmedBy ? '2026-01-02T00:00:00.000Z' : null,
  };
}

const CONTACTS = [
  contact('c-staff', 'staff'),
  contact('c-import', 'import'),
  contact('c-portal', 'portal'),
  contact('c-email', 'email'),
  contact('c-ai', 'ai'),
  contact('c-unknown', 'unknown'),
  contact('c-email-ok', 'email', 'user-1'),
];

function mockApi() {
  fetchWithAuthMock.mockImplementation((url: string, init?: RequestInit) => {
    const method = init?.method?.toUpperCase() ?? 'GET';
    if (method === 'POST' && url.endsWith('/confirm-requester')) {
      return jsonResponse({ data: { confirmed: ['x'], alreadyConfirmed: [], notFound: [] } });
    }
    if (url.startsWith('/orgs/sites')) return jsonResponse({ data: [] });
    if (url.startsWith(`/orgs/organizations/${ORG}/contacts`)) {
      return jsonResponse({ data: CONTACTS, pagination: { page: 1, limit: 25, total: CONTACTS.length } });
    }
    return jsonResponse({ data: [] });
  });
}

function confirmPosts() {
  return fetchWithAuthMock.mock.calls
    .filter((c) => (c[1] as RequestInit | undefined)?.method === 'POST' && (c[0] as string).endsWith('/confirm-requester'))
    .map((c) => ({ url: c[0] as string, body: (c[1] as RequestInit).body ? JSON.parse((c[1] as RequestInit).body as string) : null }));
}

beforeEach(() => {
  vi.clearAllMocks();
  window.location.hash = '';
  mockApi();
});

describe('ContactsCard requester confirmation', () => {
  it('shows Unconfirmed and Confirm only for email, ai and unknown contacts that are not confirmed', async () => {
    render(<ContactsCard orgId={ORG} />);
    await waitFor(() => expect(screen.getByTestId('org-contacts-table')).toBeInTheDocument());
    for (const id of ['c-email', 'c-ai', 'c-unknown']) {
      const row = screen.getByTestId(`org-contacts-row-${id}`);
      expect(row.querySelector('[data-testid="contact-requester-unconfirmed"]')).not.toBeNull();
      // The Confirm action lives in the row menu now, so offering it is only
      // provable by opening that menu.
      await findRowAction(id, 'confirm-requester');
    }
    for (const id of ['c-staff', 'c-import', 'c-portal', 'c-email-ok']) {
      const row = screen.getByTestId(`org-contacts-row-${id}`);
      expect(row.querySelector('[data-testid="contact-requester-unconfirmed"]')).toBeNull();
      await expectNoRowAction(id, 'confirm-requester');
    }
  });

  it('Confirm posts to the contact confirm-requester URL and reloads the list', async () => {
    render(<ContactsCard orgId={ORG} />);
    await waitFor(() => expect(screen.getByTestId('org-contacts-table')).toBeInTheDocument());
    const listCalls = () => fetchWithAuthMock.mock.calls.filter((c) => String(c[0]).startsWith(`/orgs/organizations/${ORG}/contacts?`)).length;
    const before = listCalls();
    fireEvent.click(await findRowAction('c-email', 'confirm-requester'));
    await waitFor(() => expect(confirmPosts()).toHaveLength(1));
    expect(confirmPosts()[0]!.url).toBe('/orgs/contacts/c-email/confirm-requester');
    await waitFor(() => expect(listCalls()).toBe(before + 1));
  });

  it('Confirm selected posts only the selected unconfirmed ids', async () => {
    render(<ContactsCard orgId={ORG} />);
    await waitFor(() => expect(screen.getByTestId('org-contacts-table')).toBeInTheDocument());
    fireEvent.click(await screen.findByTestId('org-contacts-select-c-email'));
    fireEvent.click(screen.getByTestId('org-contacts-select-c-staff'));
    fireEvent.click(screen.getByTestId('contacts-requester-confirm-selected'));
    await waitFor(() => expect(confirmPosts()).toHaveLength(1));
    expect(confirmPosts()[0]!.url).toBe(`/orgs/organizations/${ORG}/contacts/confirm-requester`);
    expect(confirmPosts()[0]!.body).toEqual({ contactIds: ['c-email'] });
  });
});
