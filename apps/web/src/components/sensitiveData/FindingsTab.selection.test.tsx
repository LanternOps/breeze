/**
 * What a removal is sent for: only rows that are ticked AND on screen. A change of the search,
 * of a filter, of the page or of its size takes every tick away.
 */
import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchWithAuth } = vi.hoisted(() => ({ fetchWithAuth: vi.fn() }));
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth,
}));

import { useAuthStore } from '../../stores/auth';
import { answer, deferred, serve, settle, type Handler } from '../security/readStatesTestKit';
import FindingsTab from './FindingsTab';

const finding = (id: string, status = 'open') => ({
  id, orgId: 'org-1', deviceId: 'dev-1', deviceName: 'pc', filePath: `/tmp/${id}.txt`, dataType: 'credential', patternId: 'p', risk: 'high',
  confidence: 0.9, status, lastSeenAt: '2026-05-21T00:00:00Z', createdAt: '2026-05-21T00:00:00Z',
});
/** Page 1 holds a1, a2, a3 and page 2 holds b1, b2. */
const page = (ids: string[], total = 300) => answer({ data: ids.map((id) => finding(id)), pagination: { page: 1, limit: 50, total, totalPages: 6 } });
const byPage: Handler = (url) => page(new URL(url, 'http://x').searchParams.get('page') === '2' ? ['b1', 'b2'] : ['a1', 'a2', 'a3']);

let routes: Record<string, Handler>;
const sent = () => fetchWithAuth.mock.calls.filter(([url]) => url === '/sensitive-data/remediate').map(([, init]) => JSON.parse(String(init!.body)).findingIds);
const row = (id: string) => within(screen.getByRole('table')).getByText(`/tmp/${id}.txt`).closest('tr')!;
const box = (id: string) => within(row(id)).getByRole('checkbox');
const remediate = () => screen.queryByRole('button', { name: /^Remediate/ });
const shows = (id: string) => waitFor(() => expect(row(id)).toBeInTheDocument());
const startAt = async (hash = '') => {
  window.location.hash = hash;
  render(<FindingsTab />);
  await waitFor(() => expect(screen.getByRole('table')).toBeInTheDocument());
};
const quarantine = () => {
  fireEvent.click(remediate()!);
  fireEvent.click(screen.getByRole('button', { name: /Quarantine/ }));
  fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
  fireEvent.click(screen.getByRole('button', { name: 'Confirm' }));
};

beforeEach(() => {
  useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: 'devices', action: 'execute' }] }, preferencesUnread: false } as never);
  localStorage.clear();
  routes = {
    '/sensitive-data/report': byPage,
    '/sensitive-data/remediate': () => answer({ data: { queued: [], failed: [], updated: 0 } }, 202),
  };
  serve(fetchWithAuth, routes);
});
afterEach(() => { window.location.hash = ''; });

const CHANGES: Array<[string, () => void]> = [
  ['the search', () => fireEvent.change(screen.getByRole('textbox'), { target: { value: 'a' } })],
  ['a filter', () => fireEvent.change(screen.getByRole('combobox', { name: 'Risk' }), { target: { value: 'high' } })],
  ['the page', () => fireEvent.click(screen.getByRole('button', { name: 'Next page' }))],
];

describe('the choice of rows for a removal', () => {
  it.each(CHANGES)('is dropped at once when %s changes', async (_name, change) => {
    await startAt();
    fireEvent.click(box('a1'));
    fireEvent.click(box('a2'));
    expect(remediate()).toBeInTheDocument();
    change();
    expect(remediate()).toBeNull();
    await settle();
    expect(remediate()).toBeNull();
  });

  it('is dropped when the number of rows on a page changes', async () => {
    await startAt();
    fireEvent.click(box('a1'));
    expect(remediate()).toBeInTheDocument();
    fireEvent.change(screen.getByRole('combobox', { name: 'Rows per page' }), { target: { value: '25' } });
    expect(remediate()).toBeNull();
  });

  it('does not come back with the page it was made on', async () => {
    await startAt();
    fireEvent.click(box('a1'));
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
    await shows('b1');
    fireEvent.click(screen.getByRole('button', { name: 'Previous page' }));
    await shows('a1');
    expect(box('a1')).not.toBeChecked();
    expect(remediate()).toBeNull();
  });

  it('sends only what was ticked on the page on screen', async () => {
    await startAt();
    fireEvent.click(box('a1'));
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
    await shows('b1');
    fireEvent.click(box('b2'));
    quarantine();
    await waitFor(() => expect(sent()).toEqual([['b2']]));
  });

  it('loses a tick that was set on the old rows while the next page was on its way', async () => {
    const slow = deferred<Response>();
    routes['/sensitive-data/report'] = (url) => (url.includes('page=2') ? slow.promise : byPage(url));
    await startAt();
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
    await settle();
    fireEvent.click(box('a1'));
    expect(box('a1')).toBeChecked();
    await act(async () => slow.resolve(page(['b1', 'b2'])));
    await shows('b1');
    await settle();
    expect(remediate()).toBeNull();
  });

  it('loses a finding that left the list when it is read again, and keeps the others', async () => {
    let reads = 0;
    routes['/sensitive-data/report'] = () => { reads += 1; return page(reads === 1 ? ['a1', 'a2', 'a3'] : ['a2', 'a3'], 3); };
    routes['/sensitive-data/remediate'] = () => answer({ data: { queued: [], failed: [{ findingId: 'a1', error: 'x' }, { findingId: 'a2', error: 'x' }], updated: 2 } });
    await startAt();
    fireEvent.click(box('a1'));
    fireEvent.click(box('a2'));
    quarantine();
    await screen.findByTestId('remediation-result');
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    await waitFor(() => expect(within(screen.getByRole('table')).queryByText('/tmp/a1.txt')).toBeNull());
    await settle();
    expect(box('a2')).toBeChecked();
    quarantine();
    await waitFor(() => expect(sent()).toEqual([['a1', 'a2'], ['a2']]));
  });

  it('is kept when it is made again on the page it was lost on, and the dialog is closed without a removal', async () => {
    await startAt();
    fireEvent.click(box('a1'));
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
    await shows('b1');
    fireEvent.click(screen.getByRole('button', { name: 'Previous page' }));
    await shows('a1');
    fireEvent.click(box('a1'));
    fireEvent.click(remediate()!);
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    await settle();
    expect(box('a1')).toBeChecked();
  });

  it('offers no "all matching": the page is the most that one press ticks', async () => {
    await startAt();
    fireEvent.click(within(screen.getByRole('table')).getAllByRole('checkbox')[0]!);
    expect(screen.queryByText(/Select all .* matching/)).toBeNull();
    quarantine();
    await waitFor(() => expect(sent()).toEqual([['a1', 'a2', 'a3']]));
  });
});
