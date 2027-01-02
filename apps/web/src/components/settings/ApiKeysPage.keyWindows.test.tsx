/** The window of a new key, and who created a key. */
import { i18n, loadLocale } from '@/lib/i18n';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const auth = vi.hoisted(() => ({
  user: { id: 'me', permissions: [{ resource: 'users', action: 'read' }] as Array<{ resource: string; action: string }> },
}));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  handleSessionExpired: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: Object.assign((selector: (s: typeof auth) => unknown) => selector(auth), { getState: () => auth }),
}));
vi.mock('../../stores/orgStore', () => ({
  useOrgStore: (selector: (s: object) => unknown) =>
    selector({ currentOrgId: 'org-1', allOrgs: false, organizationsLoaded: true, error: null, organizations: [] }),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('../shared/ResponsiveTable', async (orig) => ({...(await orig<typeof import('../shared/ResponsiveTable')>()), ResponsiveTable: ({ table }: { table: ReactNode }) => table }));

import ApiKeysPage from './ApiKeysPage';
import { CreatedKeyModal } from './ApiKeyForm';
import { fetchWithAuth } from '../../stores/auth';
import { showToast } from '../shared/Toast';
import { openMenu } from './settingsListTestKit';

const fetchMock = vi.mocked(fetchWithAuth);
const ONE_TIME = 'one-time-value';
/** Noon on 1 September 2026 where the test runs: the page writes the reader's own day. */
const CREATED_AT = new Date(2026, 8, 1, 12).toISOString();

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

async function renderPage(createdBy: string, userAnswer = () => json({ id: 'u2', name: 'Pat Example' })) {
  fetchMock.mockImplementation(async (input) => {
    const url = String(input);
    if (url.startsWith('/api-keys?')) {
      return json({
        data: [{
          id: 'key-1', name: 'CI deploy key', keyPrefix: 'brz_abc', scopes: ['devices:read'], status: 'active',
          createdAt: CREATED_AT, lastUsedAt: null, expiresAt: null, rateLimit: null, createdBy,
        }],
        pagination: { page: 1, limit: 20, total: 1 },
      });
    }
    if (url.startsWith('/users/')) return userAnswer();
    return json({ key: ONE_TIME });
  });
  render(<ApiKeysPage />);
  await screen.findByText('CI deploy key');
}

const userReads = () => fetchMock.mock.calls.filter(([url]) => String(url).startsWith('/users'));

async function rotate() {
  await renderPage('me');
  openMenu('api-keys-menu-key-1');
  fireEvent.click(screen.getByRole('menuitem', { name: 'Rotate' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Rotate Key' }));
  return screen.findByDisplayValue(ONE_TIME);
}

let writeText: ReturnType<typeof vi.fn>;
beforeEach(() => {
  fetchMock.mockReset();
  vi.mocked(showToast).mockReset();
  auth.user.permissions = [{ resource: 'users', action: 'read' }, { resource: 'organizations', action: 'write' }];
  writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
});
afterEach(() => { vi.restoreAllMocks(); });

describe('the window of a new key', () => {
  it('says after a rotate which key has a new value, not that one was created', async () => {
    await rotate();
    expect(screen.getByRole('dialog', { name: 'API Key Rotated' })).toHaveTextContent(
      '"CI deploy key" has a new key. The old one no longer works.',
    );
    expect(screen.queryByText(/has been created/)).toBeNull();
  });

  it.each([
    ['is refused', () => writeText.mockRejectedValue(new Error('denied'))],
    ['is missing', () => Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true })],
  ])('says that the key was not copied, and keeps and selects it, when the clipboard %s', async (_label, breakIt) => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const field = (await rotate()) as HTMLInputElement;
    breakIt();
    fireEvent.click(screen.getByRole('button', { name: 'Copy' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('The key was not copied');
    expect(alert.textContent).not.toContain(ONE_TIME);
    expect(field).toBeInTheDocument();
    expect([field.selectionStart, field.selectionEnd]).toEqual([0, ONE_TIME.length]);
    expect(JSON.stringify([log.mock.calls, vi.mocked(showToast).mock.calls])).not.toContain(ONE_TIME);
  });

  it('takes the message away once a copy works', async () => {
    await rotate();
    writeText.mockRejectedValueOnce(new Error('denied'));
    fireEvent.click(screen.getByRole('button', { name: 'Copy' }));
    await screen.findByRole('alert');
    fireEvent.click(screen.getByRole('button', { name: 'Copy' }));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect(screen.getByRole('button', { name: 'Copied' })).toBeInTheDocument();
  });
});

describe('a new key after its window was closed', () => {
  it('is forgotten, also that it was copied', async () => {
    // The same value again is the only way to see from outside what was kept.
    const onClose = vi.fn();
    const { rerender } = render(<CreatedKeyModal isOpen apiKey={ONE_TIME} onClose={onClose} />);
    fireEvent.click(screen.getByRole('button', { name: 'Copy' }));
    await screen.findByRole('button', { name: 'Copied' });
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(onClose).toHaveBeenCalledTimes(1);
    rerender(<CreatedKeyModal isOpen={false} apiKey="" onClose={onClose} />);
    rerender(<CreatedKeyModal isOpen apiKey={ONE_TIME} onClose={onClose} />);
    expect(screen.getByRole('button', { name: 'Copy' })).toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(await screen.findByTestId('settings-discard-dialog')).toBeInTheDocument();
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('who created a key', () => {
  const open = async () => {
    fireEvent.click(screen.getByTestId('api-keys-inline-view-key-1'));
    await screen.findByRole('dialog');
  };

  it('names the user who created it', async () => {
    await renderPage('u2');
    await open();
    await waitFor(() => expect(screen.getByTestId('api-key-creator')).toHaveTextContent('Pat Example'));
    expect(screen.getByRole('link', { name: 'Pat Example' })).toHaveAttribute('href', expect.stringMatching(/^\/settings\/users#.+/));
    expect(userReads()).toHaveLength(1);
  });

  it('writes the dates of a key like every other date, and its state in words', async () => {
    await loadLocale('de-DE');
    await i18n.changeLanguage('de-DE');
    try {
      await renderPage('me');
      await open();
      const window = within(screen.getByRole('dialog'));
      expect(window.getByText('1.9.2026')).toBeInTheDocument();
      expect(window.getByText('Aktiv')).toBeInTheDocument();
    } finally {
      await i18n.changeLanguage('en');
    }
  });

  it('says "You" for a key of the person, without a read', async () => {
    await renderPage('me');
    await open();
    expect(screen.getByTestId('api-key-creator')).toHaveTextContent('You');
    expect(userReads()).toHaveLength(0);
  });

  it('says that the name is not available when the user cannot be read', async () => {
    await renderPage('u2', () => json({ error: 'User not found' }, 404));
    await open();
    await waitFor(() => expect(screen.getByTestId('api-key-creator')).toHaveTextContent('Another user (name not available)'));
    expect(screen.getByTestId('api-key-creator').querySelector('a')).toBeNull();
    expect(document.body.textContent).not.toContain('u2');
  });

  it('asks for no name when the person may not read users', async () => {
    auth.user.permissions = [{ resource: 'organizations', action: 'write' }];
    await renderPage('u2');
    await open();
    expect(screen.getByTestId('api-key-creator')).toHaveTextContent('Another user (name not available)');
    expect(userReads()).toHaveLength(0);
  });
});
