import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { makerServer } from './lostAnswer.testkit';

const held = vi.hoisted(() => ({ fetch: (..._args: never[]): unknown => undefined, auth: { user: { id: 'me', permissions: [{ resource: '*', action: '*' }] }, tokens: null } }));
vi.mock('@/lib/lostAnswerPause', () => ({ SECOND_LOOK_MS: 0 }));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: (...args: never[]) => held.fetch(...args),
  handleSessionExpired: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: Object.assign((sel: (s: unknown) => unknown) => sel(held.auth), { getState: () => held.auth }),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../../stores/orgStore', () => {
  const state = { currentOrgId: 'org-1', currentSiteId: null, sites: [], organizations: [], isLoading: false };
  return { useOrgStore: Object.assign((sel?: (s: unknown) => unknown) => (sel ? sel(state) : state), { getState: () => state }) };
});
import EnrollmentKeyManager from './EnrollmentKeyManager';
import { showToast } from '../shared/Toast';

const toast = vi.mocked(showToast);
const row = (id: string, createdAt: string) => ({ id, orgId: 'org-1', siteId: 'site-a', siteName: 'Site A', name: 'Office key', usageCount: 0, maxUsage: null, expiresAt: null, createdBy: null, createdAt });
const OLD = row('old', '2026-01-01T00:00:00Z');
const made = () => ({ ...row('new', new Date().toISOString()), createdBy: 'me' });
let server: ReturnType<typeof makerServer>;
const nameField = () => screen.getByLabelText('Name');
const submit = () => fireEvent.submit(nameField().closest('form')!);

async function send(maxUsage = '') {
  render(<EnrollmentKeyManager />);
  await screen.findAllByText('Office key');
  fireEvent.click(screen.getAllByRole('button', { name: /create key/i })[0]!);
  fireEvent.change(await screen.findByLabelText('Name'), { target: { value: 'Office key' } });
  await waitFor(() => expect(screen.getByTestId('enrollment-key-site-select')).toHaveValue('site-a'));
  if (maxUsage) fireEvent.change(screen.getByLabelText(/max/i), { target: { value: maxUsage } });
  submit();
  await waitFor(() => expect(server.posts()).toBe(1));
}

describe('EnrollmentKeyManager: a new key without an answer', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    window.location.hash = '';
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    server = makerServer('/enrollment-keys', (path) => path.startsWith('/enrollment-keys?'),
      (path) => (path.startsWith('/orgs/sites') ? { data: [{ id: 'site-a', orgId: 'org-1', name: 'Site A' }], pagination: { total: 1 } } : { data: [] }));
    server.list = [OLD];
    held.fetch = server.fetch as never;
  });

  it('lost after the server: says that the key is there, and that its value is lost', async () => {
    server.losesAfter(made());
    await send();
    await waitFor(() => expect(toast).toHaveBeenCalledWith({ type: 'warning', duration: 0, message: expect.stringMatching(/"Office key" was created.*rotate the key/) }));
    expect(toast).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('enrollment-key-site-select')).toBeNull();
  });

  it('is found by the number of uses that was sent, however it was typed', async () => {
    server.create = async () => {
      const { maxUsage } = JSON.parse(String(server.fetch.mock.calls.find(([, init]) => init?.method === 'POST')![1]!.body));
      server.list = [{ ...made(), maxUsage }, OLD];
      throw new TypeError('Failed to fetch');
    };
    await send('12.5');
    await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringMatching(/"Office key" was created/) })));
  });

  it('lost before the server: an older key of that name proves nothing, and the person decides', async () => {
    server.losesBefore();
    await send();
    expect(await screen.findByText(/the new entry is not in the list/)).toBeInTheDocument();
    expect(toast).not.toHaveBeenCalled();
    expect(nameField()).toHaveValue('Office key');
    server.create = async () => server.json({ id: 'new', key: 'SECRET-1' }, 201);
    submit();
    await waitFor(() => expect(screen.queryByTestId('enrollment-key-site-select')).toBeNull());
    expect(server.posts()).toBe(2);
  });

  it('a row that came after the look is found by the next press, which makes no second one', async () => {
    server.losesBefore();
    await send();
    await screen.findByText(/the new entry is not in the list yet/);
    server.list = [made(), ...server.list];
    submit();
    await waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
    expect(server.posts()).toBe(1);
  });

  it('found after the form was changed: the form stays with the change; the next one is another key', async () => {
    server.losesBefore();
    await send();
    await screen.findByText(/the new entry is not in the list yet/);
    server.list = [made(), ...server.list];
    fireEvent.change(nameField(), { target: { value: 'Branch key' } });
    submit();
    expect(await screen.findByText(/"Office key" was saved as you sent it before/)).toBeInTheDocument();
    expect(nameField()).toHaveValue('Branch key');
    expect(toast).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Close without my change' }));
    await waitFor(() => expect(toast).toHaveBeenCalledWith({ type: 'warning', duration: 0, message: expect.stringMatching(/"Office key" was created/) }));
    expect(screen.queryByTestId('enrollment-key-site-select')).toBeNull();
    expect(server.posts()).toBe(1);
  });

  it('an entry of the same name that a colleague made at this moment is not this one', async () => {
    server.losesBefore();
    server.list = [{ ...made(), createdBy: 'colleague' }, ...server.list];
    await send();
    expect(await screen.findByText(/the new entry is not in the list yet/)).toBeInTheDocument();
    expect(toast).not.toHaveBeenCalled();
  });

  it('holds the button, with the reason, until the list could be read', async () => {
    server.losesAfter(made(), () => { server.listFails = true; });
    await send();
    const notice = await screen.findByText(/and the list could not be read/);
    const button = notice.closest('form')!.querySelector('button[type=submit]')!;
    expect(button).toHaveAttribute('aria-disabled', 'true');
    expect(button).toHaveAccessibleDescription(/No answer came back/);
    expect(nameField()).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeEnabled();
    submit();
    await act(async () => {});
    expect(server.posts()).toBe(1);
    server.listFails = false;
    fireEvent.click(screen.getByTestId('enrollment-key-lost-retry'));
    await waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
  });

  it('closed while it is not known: says so once, and reads the list again', async () => {
    server.losesAfter(made(), () => { server.listFails = true; });
    await send();
    await screen.findByText(/and the list could not be read/);
    const reads = server.fetch.mock.calls.filter(([path]) => path.startsWith('/enrollment-keys?')).length;
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(toast).toHaveBeenCalledWith({ type: 'warning', message: expect.stringMatching(/not known whether "Office key" was saved/) }));
    expect(toast).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(server.fetch.mock.calls.filter(([path]) => path.startsWith('/enrollment-keys?')).length).toBe(reads + 1));
  });

  it('a refusal stays as it was', async () => {
    server.create = async () => server.json({ error: 'Key limit reached' }, 403);
    await send();
    await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: 'Key limit reached' })));
    expect(toast).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('enrollment-key-lost')).toBeNull();
  });

  it('a slow answer is waited for', async () => {
    let answer!: (response: Response) => void;
    server.create = () => new Promise((resolve) => { answer = resolve; });
    await send();
    submit();
    expect(server.posts()).toBe(1);
    expect(screen.queryByTestId('enrollment-key-lost')).toBeNull();
    await act(async () => answer(server.json({ id: 'new', key: 'SECRET-1' }, 201)));
    await waitFor(() => expect(screen.queryByTestId('enrollment-key-site-select')).toBeNull());
  });
});
