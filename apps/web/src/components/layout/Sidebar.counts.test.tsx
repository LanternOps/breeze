import { act, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  fetchWithAuth: vi.fn(),
  counts: {} as unknown,
  status: 200,
  user: { id: 'u1', isPlatformAdmin: false, permissions: [{ resource: '*', action: '*' }], preferences: undefined },
}));
vi.mock('../../stores/auth', () => ({
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth: h.fetchWithAuth,
  useAuthStore: Object.assign(
    (selector: (state: { user: typeof h.user }) => unknown) => selector({ user: h.user }),
    { getState: () => ({ tokens: null, user: h.user }) },
  ),
}));
vi.mock('../../lib/userPreferences', () => ({ saveUserPreferences: vi.fn() }));
vi.mock('../extensions/useExtensionNavigation', () => ({ useExtensionNavigation: () => [] }));
vi.mock('../../lib/authScope', () => ({ getJwtClaims: () => ({ scope: 'partner' }) }));
vi.mock('./BrandHeader', () => ({ default: () => null }));

import Sidebar from './Sidebar';
import { useOrgStore } from '../../stores/orgStore';
import { i18n } from '../../lib/i18n';
import { announceApprovalsChanged } from '../../lib/approvalsChanged';

const answer = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body }) as Response;
/** jsdom has no layout, so the space a browser puts before the count is missing here. */
const named = (page: string, count: string) => (name: string) => name.replace(page, '').trim() === count && name.startsWith(page);
const countCalls = () => h.fetchWithAuth.mock.calls.filter(([url]) => url === '/nav/counts');
const show = async (mode: 'open' | 'collapsed' = 'open', currentPath = '/') => {
  localStorage.setItem('sidebar-mode', mode);
  const view = render(<Sidebar currentPath={currentPath} />);
  await act(async () => { await Promise.resolve(); });
  return view;
};

beforeEach(async () => {
  localStorage.clear();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  h.counts = {};
  h.status = 200;
  h.user.permissions = [{ resource: '*', action: '*' }];
  h.fetchWithAuth.mockReset().mockImplementation(async (url: string) =>
    (url === '/nav/counts' ? answer(h.counts, h.status) : answer({}, 404)));
  useOrgStore.setState({ currentOrgId: 'org-a', allOrgs: false, serviceManagementMode: 'native' });
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: false, media: query, addEventListener: vi.fn(), removeEventListener: vi.fn(),
  })) as unknown as typeof window.matchMedia;
  await i18n.changeLanguage('en');
});
afterEach(() => {
  vi.restoreAllMocks();
  useOrgStore.setState({ currentOrgId: null, allOrgs: false });
});

describe('the counts on Alerts and Tickets', () => {
  it('shows both, and says what each one counts', async () => {
    h.counts = { alerts: 3, tickets: 1 };
    await show();
    const alerts = await screen.findByRole('link', { name: named('Alerts', '3 active alerts') });
    expect(within(alerts).getByText('3').title).toBe('3 active alerts');
    const tickets = screen.getByRole('link', { name: '1 open ticket assigned to you' });
    expect(within(tickets).getByText('1')).toBeTruthy();
  });

  it('stays neutral: only approvals wait for a decision', async () => {
    h.counts = { alerts: 3 };
    await show();
    const number = await screen.findByText('3');
    expect(number.className).toContain('text-muted-foreground');
    expect(number.className).not.toContain('warning');
  });

  it('is readable on the open page', async () => {
    h.counts = { alerts: 3 };
    await show('open', '/alerts');
    expect((await screen.findByText('3')).className).toContain('text-primary-foreground');
  });

  it('shows nothing for zero, or for a number the server left out', async () => {
    h.counts = { alerts: 0 };
    await show();
    expect(countCalls()).toHaveLength(1);
    expect(screen.getByRole('link', { name: 'Alerts' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Tickets' })).toBeTruthy();
  });

  it('writes 99+ above ninety-nine, also in the name', async () => {
    h.counts = { alerts: 100, tickets: 99 };
    await show();
    expect(await screen.findByRole('link', { name: named('Alerts', '99+ active alerts') })).toBeTruthy();
    expect(screen.getByRole('link', { name: '99 open tickets assigned to you' })).toBeTruthy();
  });

  it('puts the count in the tooltip and the name on the icon rail, without a dot', async () => {
    h.counts = { alerts: 3 };
    await show('collapsed');
    const alerts = await screen.findByRole('link', { name: 'Alerts: 3 active alerts' });
    expect(alerts.title).toBe('Alerts: 3 active alerts');
    // The same words, or a screen reader reads the tooltip after the name.
    expect(alerts.textContent).toBe(alerts.title);
    expect(alerts.querySelector('[data-testid^="nav-rail-badge"]')).toBeNull();
  });

  it('says that a count could not be read', async () => {
    h.status = 500;
    await show();
    expect(await screen.findByRole('link', { name: named('Alerts', 'Could not check for alerts') })).toBeTruthy();
    expect(screen.getByRole('link', { name: named('Tickets', 'Could not check for tickets') })).toBeTruthy();
  });

  it('says so too when the last number was zero, but not beside a number', async () => {
    vi.useFakeTimers();
    h.counts = { alerts: 0, tickets: 2 };
    await show();
    h.status = 500;
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    vi.useRealTimers();
    expect(screen.getByRole('link', { name: named('Alerts', 'Could not check for alerts') })).toBeTruthy();
    expect(screen.getByRole('link', { name: '2 open tickets assigned to you' })).toBeTruthy();
  });

  it('does not ask for a user who can open neither page', async () => {
    h.user.permissions = [{ resource: 'devices', action: 'read' }];
    await show();
    expect(screen.queryByRole('link', { name: /^(Alerts|Tickets)/ })).toBeNull();
    expect(countCalls()).toHaveLength(0);
  });

  it('waits until it is known which organization is chosen', async () => {
    useOrgStore.setState({ currentOrgId: null, allOrgs: false });
    await show();
    expect(countCalls()).toHaveLength(0);
    await act(async () => { useOrgStore.setState({ allOrgs: true }); });
    expect(countCalls()).toHaveLength(1);
  });
});

describe('the count on Approvals in a hidden tab', () => {
  const approvalCalls = () => h.fetchWithAuth.mock.calls.filter(([url]) => url === '/approvals/pending/count').length;
  let hidden = false;
  const setVisible = (visible: boolean) => act(async () => {
    hidden = !visible;
    document.dispatchEvent(new Event('visibilitychange'));
  });
  const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  beforeEach(() => {
    vi.useFakeTimers();
    hidden = false;
    vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden);
  });
  afterEach(() => { vi.useRealTimers(); });

  it('is not asked for; shown again, it is read once', async () => {
    await show();
    await setVisible(false);
    await wait(10 * 60_000);
    expect(approvalCalls()).toBe(1);
    await setVisible(true);
    expect(approvalCalls()).toBe(2);
  });

  it('keeps polling after a return with an expired session', async () => {
    await show();
    await setVisible(false);
    await wait(60_000);
    h.fetchWithAuth.mockImplementation(async () => answer({}, 401));
    await setVisible(true);
    expect(approvalCalls()).toBe(2);
    await wait(30_000);
    expect(approvalCalls()).toBe(3);
  });
});

describe('the count on Approvals after a decision', () => {
  const approvalCalls = () => h.fetchWithAuth.mock.calls.filter(([url]) => url === '/approvals/pending/count').length;
  const shown = (count: string) => waitFor(() => expect(document.querySelector('a[href="/approvals"]')).toHaveTextContent(new RegExp(`${count}$`)));
  let count: () => Promise<Response>;
  beforeEach(() => {
    count = async () => answer({ count: 3 });
    h.fetchWithAuth.mockImplementation(async (url: string) => (url === '/approvals/pending/count' ? count() : answer({}, 404)));
  });

  it('is read again at once', async () => {
    await show();
    await shown('3');
    count = async () => answer({ count: 2 });
    await act(async () => { announceApprovalsChanged(); });
    await shown('2');
    expect(approvalCalls()).toBe(2);
  });

  it('takes the number that the page has just read, without a read of its own', async () => {
    await show();
    await shown('3');
    await act(async () => { announceApprovalsChanged(1); });
    await shown('1');
    expect(approvalCalls()).toBe(1);
  });

  it('is not put back by a read from before the decision that answers later', async () => {
    let late: (response: Response) => void = () => {};
    count = () => new Promise((resolve) => { late = resolve; });
    await show();
    count = async () => answer({ count: 2 });
    await act(async () => { announceApprovalsChanged(); });
    await shown('2');
    await act(async () => { late(answer({ count: 3 })); });
    await shown('2');
  });

  it('keeps the number on screen when the new read fails', async () => {
    await show();
    await shown('3');
    count = async () => answer({}, 500);
    await act(async () => { announceApprovalsChanged(); });
    await shown('3');
  });
});
