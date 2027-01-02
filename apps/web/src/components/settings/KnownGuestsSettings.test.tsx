import '@/lib/i18n';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fetchWithAuth = vi.hoisted(() => vi.fn());
const session = vi.hoisted(() => ({ permissions: [] as Array<{ resource: string; action: string }> }));
vi.mock('../../stores/auth', () => ({
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth,
  useAuthStore: (select: (state: unknown) => unknown) => select({ user: { permissions: session.permissions } }),
}));
const showToast = vi.hoisted(() => vi.fn());
vi.mock('../shared/Toast', () => ({ showToast }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

import KnownGuestsSettings from './KnownGuestsSettings';

const json = (body: unknown, status = 200) =>
  ({ ok: status < 300, status, json: vi.fn().mockResolvedValue(body) }) as unknown as Response;
const GUEST = { id: 'g-1', macAddress: 'AA:BB:CC:DD:EE:FF', label: 'Tech laptop', notes: null, createdAt: '2026-10-01T00:00:00Z' };

function route(handlers: Record<string, () => Response>) {
  fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
    const key = `${(init?.method ?? 'GET').toUpperCase()} ${url}`;
    return handlers[key]?.() ?? json({ data: [GUEST] });
  });
}

async function addGuest(user: ReturnType<typeof userEvent.setup>) {
  await user.type(screen.getByLabelText('MAC Address'), '11:22:33:44:55:66');
  await user.type(screen.getByLabelText('Label'), 'Visitor');
  await user.click(screen.getByRole('button', { name: /^add/i }));
}

const loaded = () => screen.findByTestId('known-guests-row-AA:BB:CC:DD:EE:FF');

beforeEach(() => {
  vi.clearAllMocks();
  session.permissions = [{ resource: 'organizations', action: 'read' }, { resource: 'organizations', action: 'write' }];
  window.history.replaceState(null, '', '/settings/partner#known-guests');
});

describe('KnownGuestsSettings (list kind; mutations via runAction)', () => {
  it('add guest goes through runAction and toasts on failure', async () => {
    route({ 'POST /partner/known-guests': () => json({ error: 'Duplicate MAC address' }, 500) });
    render(<KnownGuestsSettings />);
    await loaded();
    await addGuest(userEvent.setup());
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: 'Duplicate MAC address' })));
    // The toast is the feedback: no inline-only copy of the server error.
    expect(screen.queryByText('Duplicate MAC address')).toBeNull();
    // The typed row stays so the user can correct it.
    expect((screen.getByLabelText('MAC Address') as HTMLInputElement).value).toBe('11:22:33:44:55:66');
  });

  it('a successful add toasts, clears the row and reloads the list', async () => {
    route({ 'POST /partner/known-guests': () => json({ data: { ...GUEST, id: 'g-2' } }, 201) });
    render(<KnownGuestsSettings />);
    await loaded();
    await addGuest(userEvent.setup());
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' })));
    const post = fetchWithAuth.mock.calls.find(([, init]) => init?.method === 'POST')!;
    expect(JSON.parse(post[1].body)).toEqual({ macAddress: '11:22:33:44:55:66', label: 'Visitor' });
    expect((screen.getByLabelText('MAC Address') as HTMLInputElement).value).toBe('');
    expect(fetchWithAuth.mock.calls.filter(([, init]) => !init?.method)).toHaveLength(2);
  });

  it('delete guest goes through runAction', async () => {
    route({ 'DELETE /partner/known-guests/g-1': () => json({ error: 'nope' }, 500) });
    render(<KnownGuestsSettings />);
    await loaded();
    const user = userEvent.setup();
    await user.click(screen.getByTitle('Remove'));
    await user.click(await screen.findByTestId('known-guests-remove-confirm'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
    expect(fetchWithAuth).toHaveBeenCalledWith('/partner/known-guests/g-1', expect.objectContaining({ method: 'DELETE' }));
  });

  // #9950: the trash icon deleted immediately, with no confirmation.
  it('remove asks for confirmation first; cancel sends no request', async () => {
    route({});
    render(<KnownGuestsSettings />);
    await loaded();
    const user = userEvent.setup();
    await user.click(screen.getByTitle('Remove'));
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toContain('Tech laptop');
    expect(dialog.textContent).toContain('AA:BB:CC:DD:EE:FF');
    expect(fetchWithAuth.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(false);
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(fetchWithAuth.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(false);
  });

  it('confirmed remove toasts success and reloads the list', async () => {
    route({ 'DELETE /partner/known-guests/g-1': () => json({ success: true }) });
    render(<KnownGuestsSettings />);
    await loaded();
    const user = userEvent.setup();
    await user.click(screen.getByTitle('Remove'));
    await user.click(await screen.findByTestId('known-guests-remove-confirm'));
    await waitFor(() =>
      expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message: 'Known guest removed' })),
    );
    expect(fetchWithAuth.mock.calls.filter(([, init]) => !init?.method)).toHaveLength(2);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('a first read that failed is tried again once per press, and the press is seen', async () => {
    fetchWithAuth.mockImplementation(async () => json({ error: 'down' }, 500));
    render(<KnownGuestsSettings />);
    const retry = await screen.findByTestId('known-guests-error-retry');
    let answer!: (r: Response) => void;
    fetchWithAuth.mockClear();
    fetchWithAuth.mockImplementation(() => new Promise<Response>((resolve) => { answer = resolve; }));
    fireEvent.click(retry);
    fireEvent.click(screen.getByTestId('known-guests-error-retry'));
    expect(fetchWithAuth).toHaveBeenCalledTimes(1);
    answer(json({ data: [GUEST] }));
    await loaded();
  });

  it('a refused list offers neither the form nor Retry', async () => {
    fetchWithAuth.mockImplementation(async () => json({ error: 'no' }, 403));
    render(<KnownGuestsSettings />);
    await screen.findByTestId('known-guests-error');
    expect(screen.queryByTestId('known-guests-add')).toBeNull();
    expect(screen.queryByTestId('known-guests-error-retry')).toBeNull();
  });

  it('client-side validation still blocks a malformed MAC without a request', async () => {
    route({});
    render(<KnownGuestsSettings />);
    await loaded();
    const user = userEvent.setup();
    await user.type(screen.getByLabelText('MAC Address'), 'nope');
    await user.type(screen.getByLabelText('Label'), 'Visitor');
    await user.click(screen.getByRole('button', { name: /^add/i }));
    expect(screen.getByText('Invalid MAC format (XX:XX:XX:XX:XX:XX)')).toBeTruthy();
    expect(fetchWithAuth.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);
  });
});

describe('finding a guest', () => {
  const ROWS = [
    { ...GUEST, notes: 'Front desk' },
    { ...GUEST, id: 'g-2', macAddress: '11:22:33:44:55:66', label: 'Auditor tablet' },
  ];
  const labels = () => screen.queryAllByTestId(/^known-guests-row-/).map((row) => row.querySelectorAll('td')[1]?.textContent);
  const search = (text: string) => fireEvent.change(screen.getByTestId('known-guests-search'), { target: { value: text } });

  it.each([['22:33', 'Auditor tablet'], ['AUDITOR', 'Auditor tablet'], ['front desk', 'Tech laptop']])(
    'by %s, in every guest and without a request',
    async (text, label) => {
      route({ 'GET /partner/known-guests': () => json({ data: ROWS }) });
      render(<KnownGuestsSettings />);
      await loaded();
      search(text);
      expect(labels()).toEqual([label]);
      expect(fetchWithAuth).toHaveBeenCalledTimes(1);
      // The address names the open tab of Partner settings and nothing else.
      expect(window.location.hash).toBe('#known-guests');
    },
  );

  it('says that none matches, and Clear filters brings them back', async () => {
    route({ 'GET /partner/known-guests': () => json({ data: ROWS }) });
    render(<KnownGuestsSettings />);
    await loaded();
    search('printer');
    expect(screen.getByTestId('known-guests-no-match')).toHaveTextContent('No known guests match');
    fireEvent.click(screen.getByTestId('known-guests-no-match-clear-filters'));
    expect(labels()).toHaveLength(2);
  });

  it('on a phone each guest is a card that asks the same question before it removes', async () => {
    route({});
    render(<KnownGuestsSettings />);
    const card = within(await screen.findByTestId('known-guests-card-AA:BB:CC:DD:EE:FF'));
    expect(card.getByText('Tech laptop')).toBeInTheDocument();
    fireEvent.click(card.getByRole('button', { name: 'Remove: Tech laptop' }));
    expect(await screen.findByRole('dialog')).toHaveTextContent('Remove Tech laptop (AA:BB:CC:DD:EE:FF)?');
  });
});

it('a person who may only read sees the guests, and neither the form nor Remove', async () => {
  session.permissions = [{ resource: 'organizations', action: 'read' }];
  route({});
  render(<KnownGuestsSettings />);
  await loaded();
  expect(screen.queryByTestId('known-guests-add')).toBeNull();
  expect(screen.queryByTitle('Remove')).toBeNull();
  expect(screen.queryByRole('button', { name: /^Remove/ })).toBeNull();
});

describe('KnownGuestsSettings: with a screen reader and the keyboard', () => {
  const posts = () => fetchWithAuth.mock.calls.filter(([, init]) => init?.method === 'POST');
  const mac = () => screen.getByLabelText('MAC Address');
  const label = () => screen.getByLabelText('Label');

  it('a refused Add puts the focus in the first wrong field, with the reason tied to it', async () => {
    route({});
    render(<KnownGuestsSettings />);
    await loaded();
    const user = userEvent.setup();
    screen.getByTestId('known-guests-add').focus();
    await user.keyboard('{Enter}');
    expect(mac()).toHaveFocus();
    expect(mac()).toBeInvalid();
    expect(mac()).toHaveAccessibleDescription('Invalid MAC format (XX:XX:XX:XX:XX:XX)');
    expect(label()).toBeInvalid();
    expect(label()).toHaveAccessibleDescription('Label is required');
    expect(screen.getAllByRole('alert').map((el) => el.textContent)).toEqual(['Invalid MAC format (XX:XX:XX:XX:XX:XX)', 'Label is required']);

    await user.keyboard('11:22:33:44:55:66{Enter}');
    expect(mac()).not.toBeInvalid();
    expect(label()).toHaveFocus();
    await user.keyboard('Visitor');
    expect(label()).not.toBeInvalid();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(posts()).toHaveLength(0);
  });

  it('a second press while the guest is added sends nothing, and the focus stays on Add', async () => {
    let answer!: (response: Response) => void;
    fetchWithAuth.mockImplementation((_url: string, init?: RequestInit) =>
      init?.method === 'POST' ? new Promise<Response>((resolve) => { answer = resolve; }) : Promise.resolve(json({ data: [GUEST] })));
    render(<KnownGuestsSettings />);
    await loaded();
    const user = userEvent.setup();
    await user.type(mac(), '11:22:33:44:55:66');
    await user.type(label(), 'Visitor');
    await user.tab();
    await user.tab();
    const add = screen.getByTestId('known-guests-add');
    expect(add).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(add).not.toBeDisabled();
    expect(add).toHaveAttribute('aria-disabled', 'true');
    await user.keyboard('{Enter}');
    expect(posts()).toHaveLength(1);
    answer(json({ data: GUEST }, 201));
    await waitFor(() => expect(mac()).toHaveValue(''));
    expect(add).toHaveFocus();
  });

  it('Remove names the guest, and after it the focus is on the guest that took its place', async () => {
    const OTHER = { ...GUEST, id: 'g-2', macAddress: '11:22:33:44:55:66', label: 'Auditor tablet' };
    let rows = [GUEST, OTHER];
    route({
      'GET /partner/known-guests': () => json({ data: rows }),
      'DELETE /partner/known-guests/g-1': () => { rows = [OTHER]; return json({ success: true }); },
    });
    render(<KnownGuestsSettings />);
    const row = within(await loaded());
    row.getByRole('button', { name: 'Remove: Tech laptop' }).focus();
    const user = userEvent.setup();
    await user.keyboard('{Enter}');
    (await screen.findByTestId('known-guests-remove-confirm')).focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(screen.queryByTestId('known-guests-row-AA:BB:CC:DD:EE:FF')).toBeNull());
    await waitFor(() => expect(document.activeElement).toHaveAccessibleName('Remove: Auditor tablet'));
  });
});
