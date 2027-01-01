import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';

const fetchWithAuth = vi.fn();
const AUTH = vi.hoisted(() => ({ user: { permissions: [{ resource: '*', action: '*' }] }, tokens: null }));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: (...a: unknown[]) => fetchWithAuth(...a),
  handleSessionExpired: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: Object.assign((sel: (s: unknown) => unknown) => sel(AUTH), { getState: () => AUTH }),
}));
// The phone cards draw every row a second time; here the table is enough.
vi.mock('../shared/ResponsiveTable', async (original) => ({
  ...(await original<typeof import('../shared/ResponsiveTable')>()),
  ResponsiveTable: ({ table }: { table: unknown }) => table,
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
const store = vi.hoisted(() => ({ state: {} as Record<string, unknown> }));
vi.mock('../../stores/orgStore', () => ({
  useOrgStore: Object.assign((sel?: (s: unknown) => unknown) => (sel ? sel(store.state) : store.state), { getState: () => store.state }),
}));

import EnrollmentKeyManager from './EnrollmentKeyManager';

const DAY = 86_400_000;
const CUTOFF = '2026-05-01T10:00:00.000Z';
const ALPHA = { orgId: 'org-1', name: 'Alpha', count: 2 };
const BETA = { orgId: 'org-2', name: 'Beta', count: 5 };

type Opts = { method?: string; body?: string; skipOrgIdInjection?: boolean };
let calls: { url: string; method: string; opts: Opts }[];
let preview: (url: string) => Promise<Response>;
let key: Record<string, unknown>;
const NEW_END = new Date(Date.now() + 30 * DAY).toISOString();

const res = (body: unknown, status = 200) =>
  ({ ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body), headers: new Headers() }) as unknown as Response;
const previewOf = (...organizations: (typeof ALPHA)[]) =>
  res({ total: organizations.reduce((n, o) => n + o.count, 0), expiredBefore: CUTOFF, organizations });
const purges = () => calls.filter((c) => c.url.startsWith('/enrollment-keys/purge-expired') && c.method === 'POST');
const orgOf = (url: string) => new URL(url, 'http://x').searchParams.get('orgId');

beforeEach(() => {
  calls = [];
  key = {
    id: 'k-1', orgId: 'org-1', siteId: null, name: 'Prod key', hasShortLink: true, shortCode: 'ABC', usageCount: 3,
    maxUsage: 10, expiresAt: new Date(Date.now() - DAY).toISOString(), createdBy: null, createdAt: new Date().toISOString(),
  };
  store.state = {
    currentOrgId: 'org-1', currentSiteId: null, sites: [], isLoading: false, enrollmentDefaults: null,
    organizations: [{ id: 'org-1', name: 'Alpha' }, { id: 'org-2', name: 'Beta' }],
  };
  preview = async (url) => (orgOf(url) ? previewOf(ALPHA) : previewOf(ALPHA, BETA));
  fetchWithAuth.mockReset().mockImplementation(async (url: string, opts: Opts = {}) => {
    const method = opts.method ?? 'GET';
    calls.push({ url, method, opts });
    if (url.startsWith('/enrollment-keys/purge-expired')) {
      return method === 'POST' ? res({ success: true, deletedCount: 2 }) : preview(url);
    }
    if (url.endsWith('/rotate')) return res({ ...key, key: 'NEWKEY', expiresAt: NEW_END });
    if (url.startsWith('/enrollment-keys')) return res({ data: [key], pagination: { total: 1, limit: 50, page: 1 } });
    return res({ data: [] });
  });
});

async function openPurge() {
  render(<EnrollmentKeyManager />);
  await screen.findByText('Prod key');
  fireEvent.click(screen.getByTestId('delete-expired-keys'));
  return screen.findByTestId('delete-expired-dialog');
}
const confirm = () => screen.getByTestId('confirm-delete-expired-keys') as HTMLButtonElement;

describe('Delete expired', () => {
  it('names the number and the organization in view, and deletes only its keys', async () => {
    const dialog = await openPurge();
    await waitFor(() => expect(dialog.textContent).toContain('2 expired enrollment keys of Alpha'));
    expect(dialog.textContent).not.toContain('5');
    fireEvent.click(confirm());
    await waitFor(() => expect(purges()).toHaveLength(1));
    expect(orgOf(purges()[0]!.url)).toBe('org-1');
    expect(new URL(purges()[0]!.url, 'http://x').searchParams.get('expiredBefore')).toBe(CUTOFF);
  });

  it('takes every organization only when that is chosen, and names each with its number', async () => {
    const dialog = await openPurge();
    fireEvent.click(within(dialog).getByTestId('delete-expired-scope-all'));
    const list = await screen.findByTestId('delete-expired-organizations');
    expect(list.textContent).toContain('Alpha (2)');
    expect(list.textContent).toContain('Beta (5)');
    expect(dialog.textContent).toContain('7 expired enrollment keys');
    fireEvent.click(confirm());
    await waitFor(() => expect(purges()).toHaveLength(1));
    expect(orgOf(purges()[0]!.url)).toBeNull();
    expect(purges()[0]!.opts.skipOrgIdInjection).toBe(true);
  });

  it('chooses nothing by itself while no organization is selected', async () => {
    store.state.currentOrgId = null;
    const dialog = await openPurge();
    expect(calls.some((c) => c.url.startsWith('/enrollment-keys/purge-expired'))).toBe(false);
    expect((within(dialog).getByTestId('delete-expired-scope-all') as HTMLInputElement).checked).toBe(false);
    fireEvent.click(confirm());
    expect(purges()).toHaveLength(0);
  });

  it('offers no choice when there is only one organization', async () => {
    store.state.organizations = [{ id: 'org-1', name: 'Alpha' }];
    const dialog = await openPurge();
    await waitFor(() => expect(dialog.textContent).toContain('2 expired enrollment keys of Alpha'));
    expect(within(dialog).queryByTestId('delete-expired-scope-all')).toBeNull();
  });

  it('cannot be confirmed while the number is unread, and offers Retry when it could not be read', async () => {
    preview = async () => res({ error: 'x' }, 500);
    await openPurge();
    fireEvent.click(await screen.findByTestId('delete-expired-load-error-retry'));
    await screen.findByTestId('delete-expired-load-error');
    fireEvent.click(confirm());
    expect(purges()).toHaveLength(0);
    preview = async () => previewOf(ALPHA);
    fireEvent.click(screen.getByTestId('delete-expired-load-error-retry'));
    await waitFor(() => expect(screen.getByTestId('delete-expired-dialog').textContent).toContain('2 expired'));
  });

  it('does not let a slow answer for one choice confirm the other', async () => {
    let answerOne!: (r: Response) => void;
    preview = (url) => (orgOf(url) ? new Promise((r) => { answerOne = r; }) : Promise.resolve(previewOf(ALPHA, BETA)));
    const dialog = await openPurge();
    fireEvent.click(within(dialog).getByTestId('delete-expired-scope-all'));
    await screen.findByTestId('delete-expired-organizations');
    answerOne(previewOf(ALPHA));
    await new Promise((r) => setTimeout(r, 20));
    expect(dialog.textContent).toContain('7 expired enrollment keys');
  });

  it('says so when there is nothing to delete', async () => {
    preview = async () => previewOf();
    const dialog = await openPurge();
    await waitFor(() => expect(dialog.textContent).toContain('no expired enrollment keys to delete'));
    fireEvent.click(confirm());
    expect(purges()).toHaveLength(0);
  });
});

describe('Rotate', () => {
  async function openRotate() {
    render(<EnrollmentKeyManager />);
    await screen.findByText('Prod key');
    fireEvent.click(screen.getByRole('button', { name: 'Actions for Prod key' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Rotate' }));
    return screen.findByTestId('rotate-key-dialog');
  }

  it('says what stops working, and that an expired key gets a new end date', async () => {
    const dialog = await openRotate();
    expect(dialog.textContent).toContain('The current key stops working');
    expect(dialog.textContent).toContain('Installers made from it that have not been used yet stop working');
    expect(dialog.textContent).toContain('The short link gets a new address');
    expect(dialog.textContent).toContain('use count goes back to 0');
    expect(dialog.textContent).toContain('This key has expired. The new one gets a new end date');
  });

  it('leaves out what does not apply', async () => {
    Object.assign(key, { hasShortLink: false, shortCode: null, expiresAt: new Date(Date.now() + DAY).toISOString() });
    const dialog = await openRotate();
    expect(dialog.textContent).not.toContain('short link');
    expect(dialog.textContent).not.toContain('new end date');
  });

  it('shows the new end date with the new key', async () => {
    await openRotate();
    fireEvent.click(screen.getByTestId('confirm-rotate-key'));
    const { formatDateTime } = await import('@/lib/dateTimeFormat');
    const banner = await screen.findByTestId('new-enrollment-key');
    expect(banner.textContent).toContain('NEWKEY');
    expect(banner.textContent).toContain(`Valid until ${formatDateTime(NEW_END)}`);
  });
});

describe('a key that is shown once', () => {
  const box = () => screen.findByTestId('new-enrollment-key');
  async function rotate() {
    fireEvent.click(screen.getByRole('button', { name: 'Actions for Prod key' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Rotate' }));
    fireEvent.click(await screen.findByTestId('confirm-rotate-key'));
  }

  it('takes the focus after a rotation, by name and without the key; Copy is the next stop', async () => {
    render(<EnrollmentKeyManager />);
    await screen.findByText('Prod key');
    await rotate();
    const shown = await box();
    await waitFor(() => expect(shown).toHaveFocus());
    expect(shown).toHaveAttribute('role', 'group');
    expect(shown).toHaveAccessibleName('New key, shown once');
    expect(shown).toHaveAccessibleDescription('Save this enrollment key now. It will not be shown again.');
    // In no live region: nothing may read the key aloud by itself.
    const key = within(shown).getByText('NEWKEY');
    expect(key.closest('[aria-live], [role="status"], [role="alert"], [role="log"]')).toBeNull();
    // Chromium makes a box that scrolls a Tab stop of its own.
    expect(key.className).not.toMatch(/overflow-/);
    expect(within(shown).getAllByRole('button')[0]).toHaveTextContent('Copy key');
  });

  it('takes the focus after a key was created, when the window has closed', async () => {
    const answer = fetchWithAuth.getMockImplementation()!;
    fetchWithAuth.mockImplementation(async (url: string, opts: Opts = {}) => {
      if (url === '/enrollment-keys' && opts.method === 'POST') return res({ id: 'k-2', key: 'MADEKEY', expiresAt: NEW_END });
      if (url.startsWith('/orgs/sites')) return res({ data: [{ id: 's-1', orgId: 'org-1', name: 'Main' }], pagination: { total: 1, page: 1, limit: 100 } });
      return answer(url, opts);
    });
    render(<EnrollmentKeyManager />);
    await screen.findByText('Prod key');
    const opener = screen.getByRole('button', { name: 'Create Key' });
    opener.focus();
    fireEvent.click(opener);
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Name'), { target: { value: 'New one' } });
    const submit = within(dialog).getByRole('button', { name: 'Create Key' });
    await waitFor(() => expect(submit).toBeEnabled());
    fireEvent.click(submit);
    const shown = await box();
    expect(shown).toHaveTextContent('MADEKEY');
    await waitFor(() => expect(shown).toHaveFocus());

    fireEvent.click(within(shown).getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByTestId('new-enrollment-key')).toBeNull();
    expect(opener).toHaveFocus();
  });

  it('waits for a window that was opened meanwhile', async () => {
    let answerRotation!: () => void;
    const answer = fetchWithAuth.getMockImplementation()!;
    fetchWithAuth.mockImplementation((url: string, opts: Opts = {}) => (url.endsWith('/rotate')
      ? new Promise((resolve) => { answerRotation = () => resolve(res({ ...key, key: 'NEWKEY', expiresAt: NEW_END })); })
      : answer(url, opts)));
    render(<EnrollmentKeyManager />);
    await screen.findByText('Prod key');
    await rotate();
    await waitFor(() => expect(answerRotation).toBeDefined());
    fireEvent.click(screen.getByRole('button', { name: 'Create Key' }));
    const dialog = await screen.findByRole('dialog');
    const name = within(dialog).getByLabelText('Name');
    name.focus();
    answerRotation();
    const shown = await box();
    expect(name).toHaveFocus();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(shown).toHaveFocus());
  });
});
