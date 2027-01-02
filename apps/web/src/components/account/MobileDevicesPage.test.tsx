import { applyLocale } from '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn(), handleSessionExpired: vi.fn(), registerOrgIdProvider: vi.fn(), resolveApiOrigin: () => 'https://breeze.example.com' }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

import MobileDevicesPage from './MobileDevicesPage';
import { fetchWithAuth, handleSessionExpired } from '../../stores/auth';
import { showToast } from '../shared/Toast';
import { useFeaturesStore } from '../../stores/featuresStore';

const fetchMock = vi.mocked(fetchWithAuth);
const toastMock = vi.mocked(showToast);
const answer = (payload: unknown, status = 200): Response =>
  ({ ok: status < 400, status, statusText: 'X', json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

// The JSON of GET /me/mobile-devices (routes/lifecycle.ts).
const phone = (id: string, over: Record<string, unknown> = {}) => ({
  id, deviceId: `hw-${id}`, platform: 'ios', model: `Phone ${id}`, osVersion: '18.1', appVersion: '1.4.0',
  lastActiveAt: null, status: 'active', blockedAt: null, blockedReason: null, createdAt: '2026-11-01T00:00:00.000Z', isCurrent: false, ...over,
});
const isGet = (init?: RequestInit) => (init?.method ?? 'GET') === 'GET';
const posts = () => fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST');
const gets = () => fetchMock.mock.calls.filter(([, init]) => isGet(init));
function serve(devices: unknown[], block: () => Response | Promise<Response> = () => answer(null, 204)) {
  fetchMock.mockImplementation(async (_url, init) => (isGet(init) ? answer({ devices }) : block()));
}
const row = (name: string) => screen.getByText(name).closest('li')!;
const openQuestion = async (name: string) => {
  await screen.findByText(name);
  fireEvent.click(within(row(name)).getByRole('button', { name: 'Revoke' }));
  return screen.findByRole('dialog');
};
const reason = () => screen.getByLabelText('Reason (optional)') as HTMLTextAreaElement;

beforeEach(() => vi.clearAllMocks());
afterEach(async () => { await applyLocale('en'); });

describe('MobileDevicesPage', () => {
  it('names the phone in the question, sends the reason, and says which phone was revoked', async () => {
    serve([phone('a'), phone('b')]);
    render(<MobileDevicesPage />);
    const dialog = await openQuestion('Phone a');
    expect(dialog).toHaveTextContent('Revoke Phone a?');
    expect(dialog).not.toHaveTextContent('This is your only trusted device.');
    fireEvent.change(reason(), { target: { value: '  lost it ' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Revoke device' }));

    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(posts()[0]![0]).toBe('/me/mobile-devices/a/block');
    expect(JSON.parse(String(posts()[0]![1]!.body))).toEqual({ reason: 'lost it' });
    await waitFor(() => expect(toastMock).toHaveBeenCalledWith({ type: 'success', message: 'Phone a revoked.' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('says when it is the only phone', async () => {
    serve([phone('a'), phone('b', { status: 'blocked' })]);
    render(<MobileDevicesPage />);
    expect(await openQuestion('Phone a')).toHaveTextContent('This is your only trusted device.');
  });

  it('keeps a typed reason on Escape until the person discards it', async () => {
    serve([phone('a')]);
    render(<MobileDevicesPage />);
    const dialog = await openQuestion('Phone a');
    fireEvent.change(reason(), { target: { value: 'stolen' } });
    fireEvent.keyDown(reason(), { key: 'Escape' });
    expect(reason().value).toBe('stolen');
    expect(dialog).toBeInTheDocument();
    fireEvent.click(await screen.findByTestId('settings-discard-confirm'));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(posts()).toHaveLength(0);
  });

  it('closes on Escape when nothing was typed', async () => {
    serve([phone('a')]);
    render(<MobileDevicesPage />);
    fireEvent.keyDown(await openQuestion('Phone a'), { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('keeps the list on screen while it is read again', async () => {
    let finish: (r: Response) => void = () => {};
    serve([phone('a'), phone('b')]);
    render(<MobileDevicesPage />);
    const dialog = await openQuestion('Phone a');
    fetchMock.mockImplementation((_url, init) =>
      (isGet(init) ? new Promise<Response>((resolve) => { finish = resolve; }) : Promise.resolve(answer(null, 204))));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Revoke device' }));
    await waitFor(() => expect(gets()).toHaveLength(2));
    expect(screen.getByText('Phone b')).toBeInTheDocument();
    await act(async () => finish(answer({ devices: [phone('b')] })));
    expect(screen.queryByText('Phone a')).toBeNull();
  });

  it('keeps the question and the reason when the server refuses, and shows why', async () => {
    serve([phone('a')], () => answer({ error: 'Too many requests. Please try again later.' }, 429));
    render(<MobileDevicesPage />);
    const dialog = await openQuestion('Phone a');
    fireEvent.change(reason(), { target: { value: 'stolen' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Revoke device' }));
    await waitFor(() => expect(toastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: 'Too many requests. Please try again later.' })));
    expect(reason().value).toBe('stolen');
    expect(gets()).toHaveLength(1);
  });

  it('reads the list again when the phone was revoked elsewhere, and closes the question', async () => {
    serve([phone('a')], () => answer({ error: 'Device is already blocked' }, 409));
    render(<MobileDevicesPage />);
    const dialog = await openQuestion('Phone a');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Revoke device' }));
    await waitFor(() => expect(gets()).toHaveLength(2));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('reads the list again when no answer came: the phone may be revoked', async () => {
    serve([phone('a')], () => Promise.reject(new Error('Failed to fetch')));
    render(<MobileDevicesPage />);
    const dialog = await openQuestion('Phone a');
    fireEvent.change(reason(), { target: { value: 'lost it' } });
    serve([phone('b')], () => Promise.reject(new Error('Failed to fetch')));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Revoke device' }));
    expect(await screen.findByText('Phone b')).toBeInTheDocument();
    expect(gets()).toHaveLength(2);
    expect(screen.getByRole('dialog')).toHaveTextContent('Revoke Phone a?');
    expect(reason()).toHaveValue('lost it');
    expect(toastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
    expect(toastMock).not.toHaveBeenCalledWith(expect.objectContaining({ message: 'Failed to fetch' }));
  });

  it('hands an ended session to the sign-in page', async () => {
    serve([phone('a')], () => answer({}, 401));
    render(<MobileDevicesPage />);
    const dialog = await openQuestion('Phone a');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Revoke device' }));
    await waitFor(() => expect(handleSessionExpired).toHaveBeenCalled());
    expect(toastMock).not.toHaveBeenCalled();
  });

  it('has no English left in German, also for a phone without a model', async () => {
    await applyLocale('de-DE');
    serve([phone('a', { model: null, platform: null })]);
    render(<MobileDevicesPage />);
    expect((await screen.findAllByText(/Unbekanntes Gerät/)).length).toBeGreaterThan(0);
    expect(screen.getByText('Nie')).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent(/Unknown device|Never|· app /);
  });

  it('offers a retry when the list could not be read', async () => {
    serve([phone('a')]);
    fetchMock.mockResolvedValueOnce(answer({}, 500));
    render(<MobileDevicesPage />);
    expect(await screen.findByText('Your trusted devices could not be loaded')).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent('Request failed');
    fireEvent.click(screen.getByRole('button', { name: /try again|retry/i }));
    expect(await screen.findByText('Phone a')).toBeInTheDocument();
  });

  it.each(['late', 'not at all'])('takes a revoked phone out at once when the list is read %s, and says that the next one is the last', async (when) => {
    serve([phone('a'), phone('b')]);
    render(<MobileDevicesPage />);
    const dialog = await openQuestion('Phone a');
    fetchMock.mockImplementation((_url, init) => (isGet(init)
      ? (when === 'late' ? new Promise(() => {}) : Promise.resolve(answer({}, 500)))
      : Promise.resolve(answer(null, 204))));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Revoke device' }));
    await waitFor(() => expect(gets()).toHaveLength(2));
    if (when !== 'late') await screen.findByTestId('account-devices-stale');
    expect(screen.queryByText('Phone a')).toBeNull();
    expect(await openQuestion('Phone b')).toHaveTextContent('This is your only trusted device.');
  });

  it('shows the revoked phone as revoked once the list was read', async () => {
    serve([phone('a')]);
    render(<MobileDevicesPage />);
    const dialog = await openQuestion('Phone a');
    serve([phone('a', { status: 'blocked' })]);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Revoke device' }));
    await waitFor(() => expect(gets()).toHaveLength(2));
    expect(await screen.findByText('Phone a')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Revoke' })).toBeNull();
  });

  it('does not say that there is no phone after the only one was revoked and the list could not be read again', async () => {
    serve([phone('a')]);
    render(<MobileDevicesPage />);
    const dialog = await openQuestion('Phone a');
    fetchMock.mockImplementation(async (_url, init) => (isGet(init) ? answer({}, 500) : answer(null, 204)));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Revoke device' }));
    expect(await screen.findByTestId('account-devices-stale')).toBeInTheDocument();
    expect(screen.queryByText('Phone a')).toBeNull();
    expect(screen.queryByRole('heading', { level: 2 })).toBeNull();
  });
});

describe('MobileDevicesPage without a phone: the way to the app (#14905)', () => {
  const config = (answerConfig: () => Response | Promise<Response>) =>
    fetchMock.mockImplementation(async (url) => (url === '/config' ? answerConfig() : answer({ devices: [] })));
  const address = () => screen.queryByText('https://breeze.example.com');
  beforeEach(() => useFeaturesStore.setState((s) => ({ loaded: false, configOk: false, features: { ...s.features, billing: false } })));

  it('links the App Store and says that Android has no published app', async () => {
    config(() => answer({ features: { billing: true } }));
    render(<MobileDevicesPage />);
    expect(await screen.findByRole('link', { name: /^Install Breeze RMM from the App Store/ }))
      .toHaveAttribute('href', 'https://apps.apple.com/app/breeze-rmm/id6789370762');
    expect(screen.getByText('Android: not published to Google Play yet.')).toBeInTheDocument();
  });

  it('gives the address to enter for a server of one\'s own', async () => {
    config(() => answer({ features: { billing: false } }));
    render(<MobileDevicesPage />);
    await waitFor(() => expect(address()).toBeInTheDocument());
    expect(screen.getByText(/choose “Custom server” in the app/)).toBeInTheDocument();
  });

  it('leaves the address out on the hosted service, and until that is known', async () => {
    let send: (r: Response) => void = () => {};
    config(() => new Promise<Response>((resolve) => { send = resolve; }));
    render(<MobileDevicesPage />);
    await screen.findByText('No paired devices');
    expect(address()).toBeNull();
    await act(async () => send(answer({ features: { billing: true } })));
    expect(address()).toBeNull();
  });

  it('gives the address when the kind of server could not be read: the sentence says for whom it is', async () => {
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    config(() => answer({}, 500));
    render(<MobileDevicesPage />);
    await waitFor(() => expect(address()).toBeInTheDocument());
    quiet.mockRestore();
  });

  it('asks nothing about the server while a phone is listed', async () => {
    serve([phone('a')]);
    render(<MobileDevicesPage />);
    await screen.findByText('Phone a');
    expect(gets().map(([url]) => url)).toEqual(['/me/mobile-devices']);
  });
});
