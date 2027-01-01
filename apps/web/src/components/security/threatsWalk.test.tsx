// The Threats page with all of its real parts, over a server that filters and
// pages: what a person does on the way through it, as far as that goes without
// a stack. Its parts have their own tests in `threats/`.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { FindingRow } from '@breeze/shared';
import { useAuthStore } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';
import { _forgetSentActionsForTests } from './threats/findingActions';
import { EXAMPLE_DEVICE, EXAMPLE_ORG, exampleAnswer, exampleDetail, exampleRow } from './threats/threatsTestKit';

const showToast = vi.hoisted(() => vi.fn());
vi.mock('../shared/Toast', () => ({ showToast }));
vi.mock('@/lib/listPreferences', () => ({ saveListPreferences: vi.fn(async (_id: string, prefs: unknown) => prefs) }));
vi.mock('@/lib/featureFlags', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/lib/featureFlags')>()), ENABLE_EDR_INTEGRATIONS: true }));

const SECOND = { id: '0a000000-0000-4000-8000-000000000002', name: 'Second Org' };
const id = (letter: string, n: number) => `${letter}0000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const on = (n: number) => ({ ...EXAMPLE_DEVICE, id: id('d', n), hostname: `pc-0${n}`, displayName: null });
const ROWS: FindingRow[] = [
  exampleRow('s1', { id: id('c', 1), title: 'Agent one', device: on(1), severity: 'critical' }),
  exampleRow('s1', { id: id('c', 2), title: 'Agent two', device: on(2), severity: 'critical', orgId: SECOND.id, orgName: SECOND.name }),
  exampleRow('breeze', { id: id('b', 1), title: 'File one', device: on(3) }),
  exampleRow('breeze', { id: id('b', 2), title: 'File two', device: on(4), orgId: SECOND.id, orgName: SECOND.name }),
  exampleRow('huntress', { id: id('e', 1), title: 'Foothold', device: on(5) }),
];
const PAGE = 3;
const asked: URL[] = [];
const sent: Array<{ path: string; orgId: unknown; body: unknown }> = [];

vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: async (path: string, init: { method?: string; body?: string; orgIdOverride?: string; beforeSend?(): void; onAnswer?(status: number): void } = {}) => {
    const url = new URL(path, 'http://x');
    const ok = (body: unknown) => { init.onAnswer?.(200); return { ok: true, status: 200, json: async () => body }; };
    if (init.method === 'POST') {
      init.beforeSend?.();
      const body = init.body ? JSON.parse(init.body) : null;
      sent.push({ path: url.pathname, orgId: init.orgIdOverride ?? body?.orgId, body });
      return ok(url.pathname === '/s1/threat-action' ? { data: { unmatchedThreatIds: [] } } : { data: { id: url.pathname.split('/')[3] } });
    }
    if (url.pathname === '/security/findings') {
      asked.push(url);
      const page = Number(url.searchParams.get('page'));
      const sources = url.searchParams.get('source')?.split(',');
      const rows = ROWS.filter((row) => !sources || sources.includes(row.source));
      return ok(exampleAnswer(rows.slice((page - 1) * PAGE, page * PAGE), { pagination: { page, limit: 50, total: rows.length + 50 } }));
    }
    const one = ROWS.find((row) => url.pathname === `/security/findings/${row.kind}/${row.id}`);
    return ok(one ? { data: exampleDetail(one) } : { data: [], pagination: { page: 1, limit: 50, total: 0 } });
  },
}));

import ThreatsPage from './threats/ThreatsPage';

const table = () => within(screen.getByTestId('findings-table'));
const shows = (title: string) => waitFor(() => expect(table().getByText(title)).toBeInTheDocument());
const tick = (title: string) => fireEvent.click(table().getByRole('checkbox', { name: new RegExp(title) }));
const signIn = (...permissions: Array<[string, string]>) => useAuthStore.setState({
  user: { id: 'u1', email: 'u@example.test', name: 'U', permissions: permissions.map(([resource, action]) => ({ resource, action })) }, preferencesUnread: false,
} as never);

beforeEach(() => {
  asked.length = 0;
  sent.length = 0;
  showToast.mockReset();
  window.localStorage.clear();
  window.history.replaceState(null, '', '/security/threats');
  signIn(['*', '*']);
  useOrgStore.setState({ currentOrgId: null, allOrgs: true, error: null, organizationsLoaded: true, organizations: [EXAMPLE_ORG, SECOND] } as never);
});
afterEach(() => {
  cleanup();
  _forgetSentActionsForTests();
});

it('five ticked rows of three sources over two pages: one question, each request to the organization of its row, one message', async () => {
  render(<ThreatsPage />);
  await shows('Agent one');
  for (const title of ['Agent one', 'Agent two', 'File one']) tick(title);
  fireEvent.click(screen.getByTestId('findings-pager-next'));
  await shows('Foothold');
  for (const title of ['File two', 'Foothold']) tick(title);

  fireEvent.click(screen.getByTestId('findings-bulk-action-quarantine'));
  const question = await screen.findByTestId('threat-action-dialog');
  // Huntress has no quarantine: the question says that one of the five is left out, and names the other four.
  expect(question).toHaveTextContent('This is for 4 of the 5 selected threats. The others are left out.');
  for (const title of ['Agent one', 'Agent two', 'File one', 'File two']) expect(question).toHaveTextContent(title);
  expect(question).not.toHaveTextContent('Foothold');
  expect(sent).toEqual([]);

  fireEvent.click(screen.getByTestId('threat-action-confirm'));
  await waitFor(() => expect(showToast).toHaveBeenCalledTimes(1));
  expect(showToast.mock.calls[0]![0]).toMatchObject({ type: 'success', message: 'Quarantine: request sent for 4 threats' });
  expect(sent.map(({ path, orgId }) => [path, orgId])).toEqual([
    [`/security/threats/${id('b', 1)}/quarantine`, EXAMPLE_ORG.id],
    [`/security/threats/${id('b', 2)}/quarantine`, SECOND.id],
    ['/s1/threat-action', EXAMPLE_ORG.id],
    ['/s1/threat-action', SECOND.id],
  ]);
});

it.each([['a Breeze', ROWS[2]!], ['a Huntress', ROWS[4]!]])('%s finding is open again after a reload, and closing it leaves the list', async (_name, row) => {
  window.history.replaceState(null, '', `/security/threats#open=${encodeURIComponent(row.key)}`);
  render(<ThreatsPage />);
  const drawer = await screen.findByRole('dialog');
  await waitFor(() => expect(drawer).toHaveTextContent('What was found.'));
  expect(drawer).toHaveTextContent(row.title);
  fireEvent.click(within(drawer).getByRole('button', { name: /close/i }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(window.location.hash).not.toContain('open=');
  await shows('Agent one');
});

it('without devices:execute the threats are there, with nothing to send', async () => {
  signIn(['devices', 'read']);
  render(<ThreatsPage />);
  await shows('Agent one');
  expect(table().queryAllByRole('checkbox')).toHaveLength(0);
  expect(screen.queryByTestId('findings-bulk-action-quarantine')).toBeNull();
});

it('the address of a bookmark of the old page, after the redirect, opens the same threats', async () => {
  window.history.replaceState(null, '', '/security/threats#status=active');
  render(<ThreatsPage />);
  await shows('File one');
  expect(asked).toHaveLength(1);
  expect(asked[0]!.searchParams.get('source')).toBe('breeze');
  expect(asked[0]!.searchParams.get('state')).toBe('open');
  expect(table().queryByText('Agent one')).toBeNull();
});
