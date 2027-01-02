import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchWithAuth } = vi.hoisted(() => ({ fetchWithAuth: vi.fn() }));
const scope = { ready: true, status: 'resolved', scope: 'org', orgId: 'org-1', org: null, error: null };
vi.mock('@/hooks/useOrgScope', () => ({ useOrgScope: () => scope, getOrgScope: () => scope }));
vi.mock('../../stores/auth', () => ({
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth: (...args: unknown[]) => fetchWithAuth(...args),
  useAuthStore: (sel: (s: { user: unknown }) => unknown) => sel({ user: {} }),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('../../lib/authScope', () => ({ getJwtClaims: () => ({ scope: 'organization', partnerId: null, orgId: 'org-1' }) }));

import SsoProvidersPage from './SsoProvidersPage';

type Row = { id: string; name: string; status: string };
const json = (body: unknown, status = 200) =>
  ({ ok: status < 400, status, json: async () => body }) as unknown as Response;
let rows: Row[];
let held: Record<string, Promise<Response>>;
const calls = (method: string, url: string) =>
  fetchWithAuth.mock.calls.filter(([to, init]) => to === url && ((init as RequestInit)?.method ?? 'GET') === method);
/** Holds an answer back until the returned function is called. */
const hold = (key: string) => {
  let answer = (_: Response) => {};
  held[key] = new Promise((resolve) => { answer = resolve; });
  return (body: unknown, status = 200) => act(async () => { answer(json(body, status)); });
};
const button = (name: string) => screen.getByRole('button', { name });

beforeEach(() => {
  window.history.replaceState(null, '', '/settings/sso');
  held = {};
  rows = ['Alpha', 'Bravo', 'Charlie'].map((name) => ({ id: name.toLowerCase(), name, status: 'inactive' }));
  fetchWithAuth.mockReset();
  fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const waiting = held[`${method} ${url}`];
    if (waiting) return waiting;
    const full = (row: Row) => ({
      ...row, type: 'oidc', autoProvision: true, enforceSSO: false, createdAt: '2026-01-01T12:00:00Z',
      issuer: 'https://login.example.com', attributeMapping: { email: 'email', name: 'name' },
    });
    if (url === '/sso/providers') return json({ data: rows.map(full) });
    const found = rows.find(({ id }) => url === `/sso/providers/${id}`);
    if (method === 'DELETE') {
      rows = rows.filter((row) => row !== found);
      return json({ success: true });
    }
    return json({ data: found ? full(found) : [] });
  });
});

const open = async () => {
  const user = userEvent.setup();
  render(<SsoProvidersPage />);
  await screen.findByText('Alpha');
  return user;
};
const remove = async (user: ReturnType<typeof userEvent.setup>, name: string) => {
  button(`Delete: ${name}`).focus();
  await user.keyboard('{Enter}');
  const confirm = await screen.findByTestId('sso-delete-confirm');
  confirm.focus();
  await user.keyboard('{Enter}');
  await waitFor(() => expect(screen.queryByTestId('sso-delete-confirm')).toBeNull());
};

describe('SSO providers by keyboard', () => {
  it('names in every button of a row the provider it acts on', async () => {
    rows[1]!.status = 'active';
    await open();
    const row = (name: string) => within(screen.getByText(name).closest('tr')!).getAllByRole('button').map((b) => b.getAttribute('aria-label'));
    expect(row('Alpha')).toEqual(['Edit: Alpha', 'Test: Alpha', 'Activate: Alpha', 'Delete: Alpha']);
    expect(row('Bravo')).toEqual(['Edit: Bravo', 'Test: Bravo', 'Deactivate: Bravo', 'Delete: Bravo']);
  });

  it('after Delete the focus is in the row that took the place', async () => {
    const user = await open();
    await remove(user, 'Bravo');
    await waitFor(() => expect(button('Edit: Charlie')).toHaveFocus());
  });

  it('after Delete of the last row in the list the focus is in the row before it', async () => {
    const user = await open();
    await remove(user, 'Charlie');
    await waitFor(() => expect(button('Edit: Bravo')).toHaveFocus());
  });

  it('after Delete of the only provider the focus is on the heading of the list', async () => {
    rows = rows.slice(0, 1);
    const user = await open();
    await remove(user, 'Alpha');
    await waitFor(() => expect(screen.getByRole('heading', { name: 'SSO Providers' })).toHaveFocus());
  });

  it('a refused Delete keeps the question, and Cancel goes back to its button', async () => {
    held['DELETE /sso/providers/bravo'] = Promise.resolve(json({ error: 'refused' }, 409));
    const user = await open();
    button('Delete: Bravo').focus();
    await user.keyboard('{Enter}');
    (await screen.findByTestId('sso-delete-confirm')).focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(screen.getByTestId('sso-delete-confirm')).toHaveAttribute('aria-busy', 'false'));
    expect(screen.getByTestId('sso-delete-confirm')).toHaveFocus();
    await user.keyboard('{Escape}');
    await waitFor(() => expect(button('Delete: Bravo')).toHaveFocus());
  });

  it('the switch keeps the focus while it is sent, and a second press sends nothing', async () => {
    const answer = hold('POST /sso/providers/alpha/status');
    const user = await open();
    const toggle = button('Activate: Alpha');
    toggle.focus();
    await user.keyboard('{Enter}');
    expect(toggle).toBeEnabled();
    expect(toggle).toHaveAttribute('aria-disabled', 'true');
    expect(button('Activate: Bravo')).toHaveAttribute('aria-disabled', 'true');
    await user.keyboard('{Enter}');
    expect(calls('POST', '/sso/providers/alpha/status')).toHaveLength(1);
    rows[0]!.status = 'active';
    await answer({ data: {} });
    await waitFor(() => expect(button('Deactivate: Alpha')).toHaveFocus());
    expect(toggle).toHaveAttribute('aria-disabled', 'false');
  });

  it('Save keeps the focus while it is sent and after a refusal, and is sent once', async () => {
    const user = await open();
    button('Edit: Alpha').focus();
    await user.keyboard('{Enter}');
    const name = await screen.findByLabelText('Provider name');
    await user.clear(name);
    await user.type(name, 'Renamed');
    const answer = hold('PATCH /sso/providers/alpha');
    const save = screen.getByTestId('provider-save');
    save.focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(save).toHaveAttribute('aria-disabled', 'true'));
    expect(save).toBeEnabled();
    await user.keyboard('{Enter}');
    name.focus();
    await user.keyboard('{Enter}');
    save.focus();
    await answer({ error: 'refused' }, 500);
    expect(calls('PATCH', '/sso/providers/alpha')).toHaveLength(1);
    await waitFor(() => expect(save).toHaveAttribute('aria-disabled', 'false'));
    expect(save).toHaveFocus();
  });
});
