import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { makerServer } from './lostAnswer.testkit';

const held = vi.hoisted(() => ({ fetch: (..._args: never[]): unknown => undefined }));
vi.mock('@/lib/lostAnswerPause', () => ({ SECOND_LOOK_MS: 0 }));
vi.mock('@/lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: () => true }) }));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: (...args: never[]) => held.fetch(...args),
  handleSessionExpired: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: Object.assign((selector: (s: object) => unknown) => selector({ user: { id: 'me' } }), { getState: () => ({ user: { id: 'me' } }) }),
}));
vi.mock('../../stores/orgStore', () => ({
  useOrgStore: (selector: (s: object) => unknown) =>
    selector({ currentOrgId: 'org-1', allOrgs: false, organizationsLoaded: true, error: null, organizations: [] }),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
import ApiKeysPage from './ApiKeysPage';
import { showToast } from '../shared/Toast';

const toast = vi.mocked(showToast);
const row = (id: string, createdAt: string) => ({ id, orgId: 'org-1', name: 'CI key', keyPrefix: 'brz_a', scopes: ['devices:read'], status: 'active', createdAt, lastUsedAt: null, expiresAt: null, rateLimit: null });
// An older key of the same name does not prove that the new one was made.
const OLD = row('old', '2026-01-01T00:00:00Z');
const made = () => ({ ...row('new', new Date().toISOString()), createdBy: 'me' });
let server: ReturnType<typeof makerServer>;

async function send() {
  render(<ApiKeysPage />);
  await screen.findAllByText('CI key');
  fireEvent.click(screen.getAllByRole('button', { name: /create key/i })[0]!);
  fireEvent.change(await screen.findByLabelText(/^Name/), { target: { value: 'CI key' } });
  fireEvent.click(screen.getByRole('checkbox', { name: /devices: read|read devices|devices read/i }));
  fireEvent.submit(screen.getByLabelText(/^Name/).closest('form')!);
  await waitFor(() => expect(server.posts()).toBe(1));
}

describe('ApiKeysPage: a new key without an answer', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    window.history.replaceState(null, '', '/settings/api-keys');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    server = makerServer('/api-keys', (path) => path.startsWith('/api-keys?'));
    server.list = [OLD];
    held.fetch = server.fetch as never;
  });

  it('lost after the server: says that the key is there, and that its value is lost', async () => {
    server.losesAfter(made());
    await send();
    await waitFor(() => expect(toast).toHaveBeenCalledWith({ type: 'warning', duration: 0, message: expect.stringMatching(/"CI key" \(brz_a…\) was created.*rotate the key/) }));
    expect(toast).toHaveBeenCalledTimes(1);
    expect(screen.queryByLabelText(/^Name/)).toBeNull();
    expect(server.posts()).toBe(1);
  });

  it('lost before the server: an older key of that name proves nothing, and the person decides', async () => {
    server.losesBefore();
    await send();
    expect(await screen.findByText(/the new entry is not in the list/)).toBeInTheDocument();
    expect(toast).not.toHaveBeenCalled();
    expect(screen.getByLabelText(/^Name/)).toHaveValue('CI key');
    server.create = async () => server.json({ key: 'brz_secret' }, 201);
    fireEvent.submit(screen.getByLabelText(/^Name/).closest('form')!);
    expect(await screen.findByDisplayValue('brz_secret')).toBeInTheDocument();
  });

  it('found after the form was changed: the form stays with the change; the next one is another key', async () => {
    server.losesBefore();
    await send();
    await screen.findByText(/the new entry is not in the list yet/);
    server.list = [made(), OLD];
    const name = screen.getByLabelText(/^Name/);
    fireEvent.change(screen.getByLabelText(/rate limit/i), { target: { value: '50' } });
    fireEvent.submit(name.closest('form')!);
    expect(await screen.findByText(/"CI key" was saved as you sent it before/)).toBeInTheDocument();
    expect(toast).not.toHaveBeenCalled();
    // Lost again: the key that was found is not the answer to this one.
    fireEvent.submit(name.closest('form')!);
    await waitFor(() => expect(server.posts()).toBe(2));
    expect(await screen.findByText(/the new entry is not in the list yet/)).toBeInTheDocument();
    expect(toast).not.toHaveBeenCalled();
  });

  it('a row that came after the look is found by the next press, which makes no second one', async () => {
    server.losesBefore();
    await send();
    await screen.findByText(/the new entry is not in the list yet/);
    server.list = [made(), ...server.list];
    fireEvent.submit(screen.getByLabelText(/^Name/).closest('form')!);
    await waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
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
    expect(screen.getByLabelText(/^Name/)).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeEnabled();
    fireEvent.click(button);
    await act(async () => {});
    expect(server.posts()).toBe(1);
    server.listFails = false;
    await act(async () => { window.dispatchEvent(new Event('online')); });
    await waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
  });

  it('closed while it is not known: says so once, and reads the list again', async () => {
    server.losesAfter(made(), () => { server.listFails = true; });
    await send();
    await screen.findByText(/and the list could not be read/);
    const reads = server.fetch.mock.calls.filter(([path]) => path.startsWith('/api-keys?')).length;
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(toast).toHaveBeenCalledWith({ type: 'warning', message: expect.stringMatching(/not known whether "CI key" was saved/) }));
    expect(toast).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(server.fetch.mock.calls.filter(([path]) => path.startsWith('/api-keys?')).length).toBe(reads + 1));
  });

  it('a refusal stays as it was', async () => {
    server.create = async () => server.json({ error: 'Scope not allowed' }, 403);
    await send();
    await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: 'Scope not allowed' })));
    expect(toast).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('api-key-form-lost')).toBeNull();
  });

  it('a slow answer is waited for, and the window stays', async () => {
    let answer!: (response: Response) => void;
    server.create = () => new Promise((resolve) => { answer = resolve; });
    await send();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled();
    expect(screen.queryByTestId('api-key-form-lost')).toBeNull();
    await act(async () => answer(server.json({ key: 'brz_secret' }, 201)));
    expect(await screen.findByDisplayValue('brz_secret')).toBeInTheDocument();
  });
});
