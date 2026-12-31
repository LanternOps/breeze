import '@/lib/i18n';
import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchWithAuth, stream } = vi.hoisted(() => ({ fetchWithAuth: vi.fn(), stream: { connected: false } }));
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth,
}));
vi.mock('../../hooks/useEventStream', () => ({
  useEventStream: () => ({ connected: stream.connected, subscribe: vi.fn(), unsubscribe: vi.fn() }),
}));

import PamPage from './PamPage';
import { answer, refuse, type Handler } from '../security/readStatesTestKit';

const good: Handler = () => answer({ active: [], requests: [], rules: [], signerGroups: [], data: [], pagination: { page: 1, limit: 50, total: 0 } });
let handler: Handler;
const flush = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const badge = () => screen.getByTestId('pam-live-indicator');

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-06-10T12:00:00Z') });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  window.location.hash = '';
  stream.connected = false;
  handler = good;
  fetchWithAuth.mockReset();
  fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => handler(url, init));
});
afterEach(() => vi.useRealTimers());

const lastRead = () => badge().querySelector('time')?.getAttribute('dateTime');

describe.each(['overview', 'requests', 'rules', 'signer-groups', 'audit'])('The state of the page on %s', (tab) => {
  beforeEach(() => { window.location.hash = `#${tab}`; });

  it('is not Offline while it reads every 10 seconds without the live connection, and says when it read last', async () => {
    render(<PamPage />);
    await flush(1);
    expect(badge()).not.toHaveTextContent('Offline');
    expect(badge()).toHaveTextContent('every 10 seconds');
    expect(lastRead()).toBe('2026-06-10T12:00:00.000Z');
    await flush(10_000);
    expect(lastRead()).toMatch(/^2026-06-10T12:00:10/);
  });

  it('is Offline when a read fails, with the time of the last one that worked, and recovers', async () => {
    render(<PamPage />);
    await flush(1);
    handler = () => Promise.reject(new TypeError('Failed to fetch'));
    await flush(10_000);
    expect(badge()).toHaveTextContent('Offline');
    expect(lastRead()).toBe('2026-06-10T12:00:00.000Z');
    handler = good;
    await flush(10_000);
    expect(badge()).not.toHaveTextContent('Offline');
  });

  it('is Offline when the answers stop coming', async () => {
    render(<PamPage />);
    await flush(1);
    handler = () => new Promise<Response>(() => {});
    await flush(10_000);
    expect(badge()).not.toHaveTextContent('Offline');
    await flush(20_000);
    expect(badge()).toHaveTextContent('Offline');
    expect(lastRead()).toBe('2026-06-10T12:00:00.000Z');
  });
});

it('does not call old data live because the connection stands', async () => {
  stream.connected = true;
  render(<PamPage />);
  await flush(1);
  expect(badge()).toHaveTextContent('Live');
  handler = () => answer({}, 500);
  await flush(30_000);
  expect(badge()).not.toHaveTextContent('Live');
  expect(badge()).toHaveTextContent('Offline');
});

it('does not wait for the next refresh to say that no answer came', async () => {
  stream.connected = true;
  render(<PamPage />);
  await flush(1);
  handler = () => new Promise<Response>(() => {});
  await flush(30_000);
  expect(badge()).toHaveTextContent('Live');
  await flush(20_000);
  expect(badge()).toHaveTextContent('Offline');
});

it('is neither Live nor Offline when a part of the overview could not be read', async () => {
  stream.connected = true;
  render(<PamPage />);
  await flush(1);
  handler = (url, init) => (url.includes('status=approved') ? answer({}, 500) : good(url, init));
  await flush(30_000);
  expect(badge()).toHaveTextContent('Partly out of date');
  expect(badge()).not.toHaveTextContent(/Live|Offline/);
  expect(lastRead()).toBe('2026-06-10T12:00:00.000Z');
  handler = good;
  await flush(30_000);
  expect(badge()).toHaveTextContent('Live');
});

it('a read of a tab that was left says nothing once that tab is open again', async () => {
  const goTo = (tab: string) => act(() => { window.location.hash = `#${tab}`; window.dispatchEvent(new HashChangeEvent('hashchange')); });
  const left: ((response: Response) => void)[] = [];
  handler = () => new Promise<Response>((resolve) => { left.push(resolve); });
  render(<PamPage />);
  await flush(1);
  handler = good;
  goTo('requests');
  await flush(1);
  handler = () => new Promise<Response>(() => {});
  goTo('overview');
  await flush(1);
  left.forEach((resolve) => resolve(answer({}, 500)));
  await flush(1);
  expect(badge()).not.toHaveTextContent('Offline');
});

it('a refusal is an answer, not Offline', async () => {
  window.location.hash = '#requests';
  handler = refuse;
  render(<PamPage />);
  await flush(1);
  expect(screen.getByTestId('pam-requests-denied')).toBeInTheDocument();
  expect(badge()).not.toHaveTextContent('Offline');
});

it('does not give one tab the time at which another was read', async () => {
  render(<PamPage />);
  await flush(1);
  handler = () => answer({}, 500);
  act(() => { window.location.hash = '#requests'; window.dispatchEvent(new HashChangeEvent('hashchange')); });
  await flush(1);
  expect(badge()).toHaveTextContent('Offline');
  expect(lastRead()).toBeUndefined();
});
