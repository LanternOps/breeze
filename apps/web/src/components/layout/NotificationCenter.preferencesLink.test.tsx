import '@/lib/i18n';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanup, createEvent, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * #15408 — "Notification preferences" led to a page that only redirects to the
 * organizations board. The href alone proves nothing, so these specs follow it:
 * the page file exists and is no redirect, and the profile page it mounts draws
 * the section the hash names, with both notification cards in it.
 */

const { fetchMock, scrollMock } = vi.hoisted(() => ({ fetchMock: vi.fn(), scrollMock: vi.fn() }));

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: fetchMock,
  registerOrgIdProvider: vi.fn(),
  createPasskeyCredential: vi.fn(),
  getPasskeyCredential: vi.fn(),
  useAuthStore: Object.assign(
    (selector: (s: unknown) => unknown) => selector({ updateUser: vi.fn() }),
    { getState: () => ({ user: { id: 'user-1' }, updateUser: vi.fn(), sessionGeneration: 0 }) },
  ),
}));
vi.mock('../../hooks/useEventStream', () => ({
  useEventStream: () => ({ subscribe: vi.fn(), unsubscribe: vi.fn() }),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('@/lib/scrollWithin', () => ({ scrollWithinNearest: scrollMock }));
vi.mock('@/lib/avatarBlobCache', () => ({ useAvatarBlobUrl: () => null }));
vi.mock('../settings/ApproverDevicesSection', () => ({ default: () => null }));
vi.mock('../settings/ConnectSsoCard', () => ({ default: () => null }));

import NotificationCenter from './NotificationCenter';
import ProfilePage from '../settings/ProfilePage';
import { navigateTo } from '@/lib/navigation';

const PAGES = resolve(dirname(fileURLToPath(import.meta.url)), '../../pages');

function pageSource(route: string): string {
  const file = [`${route}.astro`, `${route}/index.astro`].map((p) => resolve(PAGES, `.${p}`)).find((p) => existsSync(p));
  if (!file) throw new Error(`no page file for ${route}`);
  return readFileSync(file, 'utf8');
}

const json = (payload: unknown): Response =>
  ({ ok: true, status: 200, json: async () => payload }) as unknown as Response;

let notifications: unknown[] = [];

beforeEach(() => {
  notifications = [];
  scrollMock.mockReset();
  vi.mocked(navigateTo).mockReset();
  window.history.replaceState(null, '', '/devices');
  fetchMock.mockImplementation(async (url: string) => {
    if (url === '/users/me') return json({ id: 'user-1', name: 'Casey Admin', email: 'casey@example.com', hasPassword: true });
    if (url === '/users/me/ticket-pushover') return json({ userKeySet: false });
    if (url === '/users/me/email-preferences') return json({ connectionHealthDigest: true });
    if (url === '/auth/passkeys') return json({ passkeys: [] });
    return json({ notifications });
  });
});

afterEach(() => {
  cleanup();
  window.history.replaceState(null, '', '/');
});

async function openPanel() {
  render(<NotificationCenter />);
  await userEvent.click(await screen.findByRole('button', { name: /notifications/i }));
  return screen.findByRole('link', { name: 'Notification preferences' });
}

describe('NotificationCenter — "Notification preferences" (#15408)', () => {
  it('opens a real page, on the section that holds both notification cards', async () => {
    const target = new URL((await openPanel()).getAttribute('href')!, 'https://breeze.example');
    cleanup();

    const source = pageSource(target.pathname);
    expect(source).not.toContain('Astro.redirect(');
    expect(source).toContain('<ProfilePage');

    window.history.replaceState(null, '', target.pathname + target.hash);
    render(<ProfilePage />);
    const cards = [await screen.findByTestId('ticket-pushover-settings'), screen.getByTestId('email-notification-settings')];
    expect(target.hash).not.toBe('');
    const section = document.getElementById(target.hash.slice(1));
    expect(section).not.toBeNull();
    for (const card of cards) expect(section).toContainElement(card);

    // The page showed "Loading profile..." first; the scroll came with the content.
    await waitFor(() => expect(scrollMock).toHaveBeenCalledWith(section, { block: 'start' }));
  });

  it('on the profile page itself moves the hash with a hashchange and closes the panel', async () => {
    window.history.replaceState(null, '', '/settings/profile');
    const link = await openPanel();
    const onHashChange = vi.fn();
    window.addEventListener('hashchange', onHashChange);
    try {
      await userEvent.click(link);
      await waitFor(() => expect(onHashChange).toHaveBeenCalled());
    } finally {
      window.removeEventListener('hashchange', onHashChange);
    }
    expect(window.location.hash).toBe('#notifications');
    expect(screen.queryByRole('link', { name: 'Notification preferences' })).toBeNull();
  });

  // Setting location.hash to what it already is fires no hashchange, so the
  // second visit to the section needs a scroll of its own.
  it.each([
    ['for the first time', ''],
    ['again, with the section already in the address', '#notifications'],
  ])('scrolls the open profile page to the section %s', async (_when, hash) => {
    window.history.replaceState(null, '', `/settings/profile${hash}`);
    render(<ProfilePage />);
    await screen.findByTestId('email-notification-settings');
    const link = await openPanel();
    scrollMock.mockReset();
    await userEvent.click(link);
    await waitFor(() => expect(scrollMock).toHaveBeenCalledTimes(1));
    expect(scrollMock).toHaveBeenCalledWith(document.getElementById('notifications'), { block: 'start' });
  });

  it('on any other page leaves the click to the router and closes the panel', async () => {
    const link = await openPanel();
    const click = createEvent.click(link, { button: 0 });
    // Seen after React's root listener; stops jsdom from trying to navigate.
    let claimed: boolean | undefined;
    const spy = (event: Event) => { claimed = event.defaultPrevented; event.preventDefault(); };
    document.addEventListener('click', spy, { once: true });
    fireEvent(link, click);
    expect(claimed).toBe(false);
    expect(window.location.pathname + window.location.hash).toBe('/devices');
    expect(screen.queryByRole('link', { name: 'Notification preferences' })).toBeNull();
  });
});

describe('NotificationCenter — "Notification preferences" in a new tab', () => {
  it('keeps the panel open on a modified click', async () => {
    const link = await openPanel();
    document.addEventListener('click', (event) => event.preventDefault(), { once: true });
    fireEvent.click(link, { ctrlKey: true });
    expect(screen.getByRole('link', { name: 'Notification preferences' })).toBeInTheDocument();
  });
});

describe('NotificationCenter — a system notification (#15408)', () => {
  const row = { id: 'n1', type: 'system', title: 'A system notice', createdAt: '2026-09-10T00:00:00.000Z', read: true };

  it('follows its own link', async () => {
    notifications = [{ ...row, link: '/patches' }];
    await openPanel();
    await userEvent.click(await screen.findByText('A system notice'));
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/patches'));
  });

  it('opens nothing when it names no target', async () => {
    notifications = [row];
    await openPanel();
    await userEvent.click(await screen.findByText('A system notice'));
    expect(navigateTo).not.toHaveBeenCalled();
  });
});
