import { i18n } from '../../lib/i18n';
import germanTickets from '../../locales/de-DE/tickets.json';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ granted: new Set<string>() }));
vi.mock('../../lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: (r: string, a: string) => h.granted.has(`${r}:${a}`) }),
  hasPermission: () => true,
}));
vi.mock('../remediation/RemediationSuggestionsPanel', () => ({ default: () => null }));
const fetchWithAuth = vi.fn();
const showToast = vi.fn();
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: (...args: unknown[]) => fetchWithAuth(...args),
  registerOrgIdProvider: vi.fn(),
}));
vi.mock('../shared/Toast', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  showToast: (a: unknown) => showToast(a),
}));

vi.mock('@/lib/authScope', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/authScope')>()),
  useJwtClaims: () => ({ status: 'resolved', claims: { scope: 'partner', orgId: null, partnerId: 'p-1' } }),
}));

import AlertDetailPage from './AlertDetailPage';
import { recordAction } from './alertRecordActions.testHost';

const ALERT = {
  id: 'a-1', title: 'CPU high', message: 'CPU over 90%', severity: 'critical', status: 'active',
  deviceId: 'd-1', deviceName: 'web-01', orgId: 'org-1', triggeredAt: '2026-08-24T16:00:00Z',
};
const json = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body });
let stored: Record<string, unknown>;
let action: (url: string, init: RequestInit) => unknown;
const posts = () => fetchWithAuth.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === 'POST');

beforeEach(() => {
  h.granted = new Set(['alerts:write', 'alerts:acknowledge']);
  stored = { ...ALERT };
  showToast.mockReset();
  fetchWithAuth.mockReset();
  action = (url) => {
    if (url.endsWith('/suppress')) stored = { ...stored, status: 'suppressed', suppressedUntil: null };
    if (url.endsWith('/unsuppress')) stored = { ...stored, status: 'active', suppressedUntil: null };
    if (url.endsWith('/dismiss')) stored = { ...stored, status: 'dismissed' };
    if (url.endsWith('/resolve')) stored = { ...stored, status: 'resolved' };
    return json(stored);
  };
  fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST') return action(url, init);
    if (url !== '/alerts/a-1') return json({ data: [] });
    return json(stored);
  });
});

const open = async () => {
  render(<AlertDetailPage alertId="a-1" />);
  await screen.findByRole('heading', { name: 'CPU high' });
};
const btn = recordAction;

describe('AlertDetailPage: the same actions as in the list', () => {
  it.each([
    ['active', { suppress: true, dismiss: true, end: false }],
    ['acknowledged', { suppress: true, dismiss: true, end: false }],
    ['suppressed', { suppress: false, dismiss: true, end: true }],
    ['resolved', { suppress: false, dismiss: true, end: false }],
    ['dismissed', { suppress: false, dismiss: false, end: false }],
  ])('a %s alert offers %o', async (status, want) => {
    stored = { ...ALERT, status };
    await open();
    expect(!!btn('Suppress')).toBe(want.suppress);
    expect(!!btn('Dismiss')).toBe(want.dismiss);
    expect(!!btn('End suppression')).toBe(want.end);
  });

  it('needs alerts:write', async () => {
    h.granted = new Set(['alerts:acknowledge']);
    await open();
    expect(btn('Suppress')).toBeNull();
    expect(btn('Dismiss')).toBeNull();
  });

  it('Suppress asks how long, sends it, and the page then says there is no end', async () => {
    await open();
    fireEvent.click(btn('Suppress')!);
    expect(posts()).toHaveLength(0);
    fireEvent.click(await screen.findByTestId('suppress-duration-forever'));
    fireEvent.click(screen.getByTestId('suppress-confirm'));
    expect(await screen.findByTestId('alert-suppressed-until')).toHaveTextContent('Suppressed with no end date');
    expect(posts().map(([u]) => u)).toEqual(['/alerts/a-1/suppress']);
    expect(btn('End suppression')).not.toBeNull();
  });

  it('says that a suppression whose end has passed is over', async () => {
    stored = { ...ALERT, status: 'suppressed', suppressedUntil: '2020-05-06T07:08:00Z' };
    await open();
    expect(screen.getByTestId('alert-suppressed-until')).toHaveTextContent(/^The suppression ended on .*2020/);
  });

  it('says until when an alert is suppressed', async () => {
    stored = { ...ALERT, status: 'suppressed', suppressedUntil: '2030-05-06T07:08:00Z' };
    await open();
    expect(screen.getByTestId('alert-suppressed-until')).toHaveTextContent(/^Suppressed until .*2030/);
  });

  it('End suppression sends no status and shows the restored one', async () => {
    stored = { ...ALERT, status: 'suppressed', suppressedUntil: null };
    await open();
    fireEvent.click(btn('End suppression')!);
    await waitFor(() => expect(btn('Suppress')).not.toBeNull());
    expect(posts()).toHaveLength(1);
    expect(JSON.parse((posts()[0]![1] as RequestInit).body as string)).toEqual({});
    expect(screen.queryByTestId('alert-suppressed-until')).toBeNull();
  });

  it('Dismiss names the alert and asks; Cancel sends nothing', async () => {
    await open();
    fireEvent.click(btn('Dismiss')!);
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('CPU high');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(posts()).toHaveLength(0);

    fireEvent.click(btn('Dismiss')!);
    fireEvent.click(await screen.findByTestId('alert-dismiss-confirm'));
    await waitFor(() => expect(btn('Dismiss')).toBeNull());
    expect(posts().map(([u]) => u)).toEqual(['/alerts/a-1/dismiss']);
  });

  it.each([403, 409])('a Dismiss refused with %i keeps the page', async (status) => {
    action = () => json({ error: 'Refused by the server' }, status);
    await open();
    fireEvent.click(btn('Dismiss')!);
    fireEvent.click(await screen.findByTestId('alert-dismiss-confirm'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: 'Refused by the server' })));
    await waitFor(() => expect(btn('Dismiss')).not.toHaveAttribute('aria-disabled', 'true'));
    expect(screen.queryByText('Dismissed')).toBeNull();
  });

  it('Resolve names the alert and asks; the note is optional', async () => {
    await open();
    fireEvent.click(btn('Resolve')!);
    expect(await screen.findByRole('dialog', { name: 'Resolve this alert?' })).toHaveTextContent('CPU high');
    fireEvent.change(await screen.findByTestId('alert-resolve-note'), { target: { value: 'replaced the fan' } });
    expect(posts()).toHaveLength(0);
    fireEvent.click(screen.getByTestId('alert-resolve-confirm'));
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(JSON.parse((posts()[0]![1] as RequestInit).body as string)).toEqual({ note: 'replaced the fan' });
  });

  it('an answer for the previous alert does not change the one now shown', async () => {
    let answer!: (v: unknown) => void;
    action = () => new Promise((r) => { answer = r; });
    const view = render(<AlertDetailPage alertId="a-1" />);
    await screen.findByRole('heading', { name: 'CPU high' });
    fireEvent.click(btn('Resolve')!);
    fireEvent.click(await screen.findByTestId('alert-resolve-confirm'));
    fetchWithAuth.mockImplementation(async (url: string) =>
      json(url === '/alerts/b-1' ? { ...ALERT, id: 'b-1', title: 'Disk full' } : url === '/alerts/a-1' ? { ...ALERT, status: 'resolved' } : { data: [] }));
    view.rerender(<AlertDetailPage alertId="b-1" />);
    await screen.findByRole('heading', { name: 'Disk full' });
    // Held open, so that a re-read cannot repair a wrong status before the check.
    fetchWithAuth.mockImplementation(() => new Promise(() => {}));
    await act(async () => { answer(json({ status: 'resolved' })); });
    expect(screen.getByRole('heading', { name: 'Disk full' })).toBeInTheDocument();
    expect(btn('Resolve')).not.toHaveAttribute('aria-disabled', 'true');
  });
});

describe('AlertDetailPage: whose alert, and its tickets', () => {
  it('names the organization and the site as links', async () => {
    h.granted = new Set(['organizations:read', 'sites:read']);
    stored = { ...ALERT, orgName: 'Acme', siteId: 'site-1', siteName: 'Main office' };
    await open();
    expect(screen.getByRole('link', { name: 'Acme' })).toHaveAttribute('href', '/organizations/org-1');
    expect(screen.getByRole('link', { name: 'Main office' })).toHaveAttribute('href', '/sites/site-1');
  });

  it('shows neither line nor empty link when the server sent no names', async () => {
    await open();
    expect(screen.queryByTestId('alert-place')).toBeNull();
  });

  const withTickets = (tickets: unknown[]) =>
    fetchWithAuth.mockImplementation(async (url: string) =>
      url === '/alerts/a-1' ? json(stored) : json({ data: url.endsWith('/a-1/tickets') ? tickets : [] }));

  it('a linked ticket without a number still opens that ticket', async () => {
    withTickets([
      { id: 't-1', internalNumber: null, subject: 'Disk full', status: 'open', priority: 'normal' },
      { id: 't-2', internalNumber: 'T-7', subject: 'Slow', status: 'on_hold', priority: 'normal' },
    ]);
    await open();
    expect(await screen.findByRole('link', { name: 'Disk full' })).toHaveAttribute('href', '/tickets/t-1');
    expect(screen.getByRole('link', { name: 'T-7 — Slow' })).toHaveAttribute('href', '/tickets/t-2');
  });

  it('shows the status of a linked ticket in the language of the page', async () => {
    i18n.addResourceBundle('de-DE', 'tickets', germanTickets, true, true);
    await i18n.changeLanguage('de-DE');
    try {
      withTickets([{ id: 't-2', internalNumber: 'T-7', subject: 'Slow', status: 'closed', priority: 'normal' }]);
      await open();
      const list = await screen.findByTestId('alert-linked-tickets');
      expect(within(list).getByText('Geschlossen')).toBeInTheDocument();
      expect(within(list).queryByText('closed')).toBeNull();
    } finally {
      await act(() => i18n.changeLanguage('en'));
    }
  });
});
