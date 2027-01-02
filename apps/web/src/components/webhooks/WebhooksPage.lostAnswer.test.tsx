import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { makerServer } from '../settings/lostAnswer.testkit';

const held = vi.hoisted(() => ({ fetch: (..._args: never[]): unknown => undefined }));
vi.mock('@/lib/lostAnswerPause', () => ({ SECOND_LOOK_MS: 0 }));
vi.mock('../../lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: () => true }) }));
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: (...args: never[]) => held.fetch(...args),
  handleSessionExpired: vi.fn(),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
import WebhooksPage from './WebhooksPage';
import { showToast } from '../shared/Toast';
import { useAuthStore } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';

const toast = vi.mocked(showToast);
const hook = (id: string, createdAt: string) => ({ id, orgId: 'org-1', name: 'Relay', url: 'https://hooks.example.com/a', events: ['device.online'], headers: [], status: 'active', hasSecret: true, createdAt });
const OLD = hook('old', '2026-01-01T00:00:00Z');
const made = () => ({ ...hook('new', new Date().toISOString()), ownerScope: 'organization', createdBy: 'me' });
let server: ReturnType<typeof makerServer>;
const save = () => fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Create Webhook' }));

async function send(url = 'https://hooks.example.com/a') {
  render(<WebhooksPage />);
  await screen.findAllByText('Relay');
  fireEvent.click(screen.getByRole('button', { name: /new webhook|add webhook/i }));
  const dialog = await screen.findByRole('dialog');
  fireEvent.change(dialog.querySelector('#webhook-name')!, { target: { value: 'Relay' } });
  fireEvent.change(dialog.querySelector('#webhook-url')!, { target: { value: url } });
  fireEvent.change(dialog.querySelector('#webhook-secret')!, { target: { value: 'a-long-enough-secret' } });
  const event = within(dialog).getAllByRole('checkbox')[0]! as HTMLInputElement;
  if (!event.checked) fireEvent.click(event);
  save();
  await waitFor(() => expect(server.posts()).toBe(1));
}

describe('WebhooksPage: a new webhook without an answer', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.location.hash = '';
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    server = makerServer('/webhooks', (path) => path.startsWith('/webhooks?'), () => ({ data: [], pagination: { total: 0 } }));
    server.list = [OLD];
    held.fetch = server.fetch as never;
    useAuthStore.setState({ user: { id: 'me' } as never, tokens: null });
    useOrgStore.setState({ currentOrgId: 'org-1' });
  });

  it('lost after the server: says that it was saved, and closes as after a success', async () => {
    server.losesAfter(made());
    await send();
    await waitFor(() => expect(toast).toHaveBeenCalledWith({ type: 'success', message: expect.stringMatching(/"Relay" is in the list: it was saved/) }));
    expect(toast).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(server.posts()).toBe(1);
  });

  // The list answers an address without what can be a secret: apps/api notificationSenders/webhookSender.ts, redactUrlForLogs.
  it.each([
    ['a query', 'https://x.example.com/workflows/1/run?api-version=1', 'https://x.example.com/workflows/1/run'],
    ['a final slash', 'https://hooks.example.com/', 'https://hooks.example.com'],
    ['capital letters in the host', 'https://Hooks.example.com/a', 'https://hooks.example.com/a'],
    ['the usual port', 'https://hooks.example.com:443/a', 'https://hooks.example.com/a'],
    ['a login and a fragment', 'https://user:word@hooks.example.com/a/#part', 'https://hooks.example.com/a'],
  ])('an address with %s is found as the list answers it', async (_name, sent, listed) => {
    server.losesAfter({ ...made(), url: listed });
    await send(sent);
    await waitFor(() => expect(toast).toHaveBeenCalledWith({ type: 'success', message: expect.stringMatching(/it was saved/) }));
    expect(server.posts()).toBe(1);
  });

  it('another path is another address', async () => {
    server.losesAfter({ ...made(), url: 'https://hooks.example.com/b' });
    await send('https://hooks.example.com/a?b');
    expect(await screen.findByText(/the new entry is not in the list yet/)).toBeInTheDocument();
  });

  it('lost before the server: an older webhook of that name proves nothing, and the person decides', async () => {
    server.losesBefore();
    await send();
    expect(await screen.findByText(/the new entry is not in the list/)).toBeInTheDocument();
    expect(toast).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog').querySelector('#webhook-name')).toHaveValue('Relay');
    server.create = async () => server.json(made(), 201);
    save();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(server.posts()).toBe(2);
  });

  it('a row that came after the look is found by the next press, which makes no second one', async () => {
    server.losesBefore();
    await send();
    await screen.findByText(/the new entry is not in the list yet/);
    server.list = [made(), ...server.list];
    save();
    await waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
    expect(server.posts()).toBe(1);
  });

  it('found after the form was changed: the form stays with the change, and the next press changes that webhook', async () => {
    server.losesBefore();
    await send();
    await screen.findByText(/the new entry is not in the list yet/);
    server.list = [made(), ...server.list];
    fireEvent.change(screen.getByRole('dialog').querySelector('#webhook-url')!, { target: { value: 'https://hooks.example.com/b' } });
    save();
    expect(await screen.findByText(/"Relay" was saved as you sent it before/)).toBeInTheDocument();
    expect(toast).not.toHaveBeenCalled();
    save();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(server.posts()).toBe(1);
    const patch = server.fetch.mock.calls.find(([path, init]) => path === '/webhooks/new' && init?.method === 'PATCH');
    expect(JSON.parse(String(patch?.[1]?.body))).toMatchObject({ url: 'https://hooks.example.com/b' });
  });

  it('deleted by somebody after it was found: says so, keeps the text, and the next Save makes a new one', async () => {
    server.losesBefore();
    await send();
    await screen.findByText(/the new entry is not in the list yet/);
    server.list = [made(), ...server.list];
    fireEvent.change(screen.getByRole('dialog').querySelector('#webhook-url')!, { target: { value: 'https://hooks.example.com/b' } });
    save();
    await screen.findByText(/"Relay" was saved as you sent it before/);
    server.list = [OLD];
    held.fetch = ((path: string, init?: RequestInit) => (init?.method === 'PATCH' ? Promise.resolve(server.json({ error: 'Webhook not found' }, 404)) : server.fetch(path, init))) as never;
    save();
    expect(await screen.findByText(/"Relay" is no longer there. Saving now makes a new one/)).toBeInTheDocument();
    expect(toast.mock.calls).toEqual([[{ type: 'warning', message: expect.stringMatching(/"Relay" is no longer there/) }]]);
    expect(screen.queryByText(/Saving now changes that entry/)).toBeNull();
    expect(screen.getByRole('dialog').querySelector('#webhook-url')).toHaveValue('https://hooks.example.com/b');
    expect(server.posts()).toBe(1);
    server.create = async () => server.json({ ...made(), id: 'newer' }, 201);
    save();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(server.posts()).toBe(2);
  });

  it('another owner chosen after it was found: the notice says that Save makes another one', async () => {
    useAuthStore.setState({
      user: { id: 'me', canManagePartnerWide: true } as never,
      tokens: { accessToken: `header.${btoa(JSON.stringify({ scope: 'partner', partnerId: 'partner-1' }))}.signature`, expiresInSeconds: 3600 } as never,
    });
    server.losesBefore();
    await send();
    await screen.findByText(/the new entry is not in the list yet/);
    server.list = [made(), ...server.list];
    fireEvent.change(screen.getByRole('dialog').querySelector('#webhook-url')!, { target: { value: 'https://hooks.example.com/b' } });
    save();
    expect(await screen.findByText(/Saving now changes that entry/)).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('webhook-owner-partner'));
    expect(await screen.findByText(/Saving now makes another one/)).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('webhook-owner-org'));
    expect(await screen.findByText(/Saving now changes that entry/)).toBeInTheDocument();
  });

  it('two lost answers with the same name: the second is found as what it is', async () => {
    server.losesBefore();
    await send();
    await screen.findByText(/the new entry is not in the list yet/);
    fireEvent.change(screen.getByRole('dialog').querySelector('#webhook-url')!, { target: { value: 'https://hooks.example.com/b' } });
    server.losesAfter({ ...made(), url: 'https://hooks.example.com/b' });
    save();
    await waitFor(() => expect(toast).toHaveBeenCalledWith({ type: 'success', message: expect.stringMatching(/it was saved/) }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(server.posts()).toBe(2);
  });

  it('two lost answers, the second is found and the form was changed: closing says which one is still not known', async () => {
    server.losesBefore();
    await send();
    await screen.findByText(/the new entry is not in the list yet/);
    const fill = (selector: string, value: string) => fireEvent.change(screen.getByRole('dialog').querySelector(selector)!, { target: { value } });
    fill('#webhook-name', 'Second');
    save();
    await waitFor(() => expect(server.posts()).toBe(2));
    await screen.findByText(/the new entry is not in the list yet/);
    server.list = [{ ...made(), name: 'Second' }, ...server.list];
    fill('#webhook-url', 'https://hooks.example.com/b');
    save();
    await screen.findByText(/"Second" was saved as you sent it before/);
    expect(toast).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(toast.mock.calls).toEqual([[{ type: 'warning', message: expect.stringMatching(/not known whether "Relay" was saved/) }]]));
  });

  it('an entry of the same name that a colleague made at this moment is not this one', async () => {
    server.losesBefore();
    server.list = [{ ...made(), createdBy: 'colleague' }, ...server.list];
    await send();
    expect(await screen.findByText(/the new entry is not in the list yet/)).toBeInTheDocument();
    expect(toast).not.toHaveBeenCalled();
  });

  it('an entry of the same name for another organization is not this one', async () => {
    server.losesBefore();
    server.list = [{ ...made(), orgId: 'org-2' }, { ...made(), id: 'wide', orgId: null, ownerScope: 'partner' }, ...server.list];
    await send();
    expect(await screen.findByText(/the new entry is not in the list yet/)).toBeInTheDocument();
    expect(toast).not.toHaveBeenCalled();
  });

  it('holds the button, with the reason, until the list could be read', async () => {
    server.losesAfter(made(), () => { server.listFails = true; });
    await send();
    expect(await screen.findByText(/and the list could not be read/)).toBeInTheDocument();
    const button = within(screen.getByRole('dialog')).getByRole('button', { name: 'Create Webhook' });
    expect(button).toHaveAttribute('aria-disabled', 'true');
    expect(button).toHaveAccessibleDescription(/No answer came back/);
    expect(screen.getByRole('dialog').querySelector('#webhook-name')).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeEnabled();
    save();
    await act(async () => {});
    expect(server.posts()).toBe(1);
    server.listFails = false;
    await act(async () => { window.dispatchEvent(new Event('online')); });
    await waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
  });

  it('a window that was closed before the answer got lost: the person is told once', async () => {
    let lose!: () => void;
    server.create = () => new Promise((_, reject) => { lose = () => reject(new TypeError('Failed to fetch')); });
    await send();
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }));
    await act(async () => lose());
    await waitFor(() => expect(toast).toHaveBeenCalledWith({ type: 'warning', message: expect.stringMatching(/not known whether "Relay" was saved/) }));
    expect(toast).toHaveBeenCalledTimes(1);
  });

  it('closed while it is not known: says so once, and reads the list again', async () => {
    server.losesAfter(made(), () => { server.listFails = true; });
    await send();
    await screen.findByText(/and the list could not be read/);
    const reads = server.fetch.mock.calls.filter(([path]) => path.startsWith('/webhooks?')).length;
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(toast).toHaveBeenCalledWith({ type: 'warning', message: expect.stringMatching(/not known whether "Relay" was saved/) }));
    expect(toast).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(server.fetch.mock.calls.filter(([path]) => path.startsWith('/webhooks?')).length).toBe(reads + 1));
  });

  it('a refusal stays as it was', async () => {
    server.create = async () => server.json({ error: 'URL not allowed' }, 400);
    await send();
    await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: 'URL not allowed' })));
    expect(toast).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('webhook-form-lost')).toBeNull();
  });

  it('a slow answer is waited for', async () => {
    let answer!: (response: Response) => void;
    server.create = () => new Promise((resolve) => { answer = resolve; });
    await send();
    expect(screen.queryByTestId('webhook-form-lost')).toBeNull();
    await act(async () => answer(server.json(made(), 201)));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(server.posts()).toBe(1);
  });
});
