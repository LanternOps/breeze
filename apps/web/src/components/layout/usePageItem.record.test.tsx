// A ticket, an alert and a site are remembered with their name and organization, from what their page has read.
import { act, render, renderHook, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';

vi.mock('@/lib/permissions', async (orig) => ({
  ...(await orig<typeof import('@/lib/permissions')>()),
  usePermissions: () => ({ permissions: [], can: () => true }),
}));
vi.mock('@/stores/auth', async (orig) => ({
  ...(await orig<typeof import('@/stores/auth')>()), fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn(),
}));
vi.mock('../remediation/RemediationSuggestionsPanel', () => ({ default: () => null }));
// The panels beside the thread read answers of their own.
vi.mock('../tickets/TicketPartsCard', () => ({ default: () => null }));
vi.mock('../tickets/TicketChecklistCard', () => ({ default: () => null }));
vi.mock('../tickets/TicketLinksCard', () => ({ default: () => null }));
vi.mock('../tickets/TicketEndpointPanel', () => ({ default: () => null }));
vi.mock('../tickets/useTicketEndpoint', () => ({ useTicketEndpoint: () => ({ state: { kind: 'loading' }, session: null, alerts: null }) }));
vi.mock('@/components/wisp/WispTalkButton', () => ({ default: () => null }));
vi.mock('../../lib/ticketConfigApi', async (orig) => ({
  ...(await orig<typeof import('../../lib/ticketConfigApi')>()), fetchTicketConfig: vi.fn().mockResolvedValue(null),
}));

import { fetchWithAuth } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';
import { selectRecentEntries, useRecentsStore } from '@/stores/recentsStore';
import AlertDetailPage from '../alerts/AlertDetailPage';
import RecentlyViewedCard from '../dashboard/RecentlyViewedCard';
import SiteRecordPage from '../sites/record/SiteRecordPage';
import { makeTicketDetail } from '../tickets/ticketRecordTestHelpers';
import TicketWorkbench from '../tickets/TicketWorkbench';
import { usePageItem, usePageItemName } from './usePageItemName';

const ORG = '11111111-2222-4333-8444-555566667777';
const ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const entries = () => selectRecentEntries(useRecentsStore.getState(), '/');

/** Answers the read of the record itself; every other read is empty. */
function answer(path: string, record: unknown) {
  vi.mocked(fetchWithAuth).mockImplementation(async (url) => new Response(JSON.stringify(url === path ? record : { success: true }), { status: 200 }));
}
function visit(path: string) {
  window.history.replaceState(null, '', path);
  document.dispatchEvent(new Event('astro:after-swap'));
  useRecentsStore.getState().recordPage({ path, title: 'Record' });
}

beforeEach(() => {
  localStorage.clear();
  vi.mocked(fetchWithAuth).mockReset();
  useOrgStore.setState({ allOrgs: true, currentOrgId: null, organizationsLoaded: true, organizations: [{ id: ORG, name: 'Acme Dental' }] as never });
  useRecentsStore.getState().hydrate(null);
  useRecentsStore.getState().hydrate('u1');
});

/** Back: the browser shows the address of the page it goes to at once, while this one is still on screen. */
function back(path: string) {
  window.history.replaceState(null, '', path);
  window.dispatchEvent(new PopStateEvent('popstate'));
}

describe('usePageItem', () => {
  const nothing = { name: undefined as string | undefined, orgId: undefined as string | undefined };

  it('remembers nothing until the page knows the item, then its name and its organization together', () => {
    visit('/alerts/a1');
    const { rerender } = renderHook((item) => usePageItem(item.name, item.orgId), { initialProps: nothing });
    expect(entries()).toEqual([]);
    const seen: unknown[] = [];
    const stop = useRecentsStore.subscribe((s) => seen.push(s.pages[0]));
    rerender({ name: 'CPU high', orgId: ORG });
    stop();
    expect(seen).toEqual([expect.objectContaining({ name: 'CPU high', orgId: ORG })]);
    expect(entries()[0]).toMatchObject({ kind: 'alert', label: 'CPU high', orgId: ORG });
  });

  const OTHER = '99999999-2222-4333-8444-555566667777';
  const former = `/alerts/${OTHER}`;
  const remembered = { label: 'Disk full', orgId: OTHER };
  /** An alert that is remembered already, then another one that is still loading when Back is pressed. */
  function leaveWhileLoading() {
    visit(former);
    useRecentsStore.getState().namePage(former, 'Disk full', OTHER);
    visit(`/alerts/${ID}`);
  }

  it('gives neither to the page that Back leads to while the item was still loading', () => {
    leaveWhileLoading();
    const { rerender } = renderHook((item) => { usePageItemName(item.name); usePageItem(item.name, item.orgId); }, { initialProps: nothing });
    back(former);
    rerender({ name: 'CPU high', orgId: ORG });
    expect(entries()).toEqual([expect.objectContaining(remembered)]);
    expect(useRecentsStore.getState().pendingPage).toBeNull();
  });

  it('holds for a part of the page that is drawn only once the item is read, as the page of a device does', () => {
    leaveWhileLoading();
    back(former);
    renderHook(() => usePageItemName('FRONT-DESK-01'));
    expect(entries()).toEqual([expect.objectContaining(remembered)]);
  });

  it('takes the name again when Forward returns to the page before it was replaced', () => {
    leaveWhileLoading();
    const { rerender } = renderHook((item) => usePageItem(item.name, item.orgId), { initialProps: nothing });
    back(former);
    back(`/alerts/${ID}`);
    rerender({ name: 'CPU high', orgId: ORG });
    expect(entries()[0]).toMatchObject({ href: `/alerts/${ID}`, label: 'CPU high', orgId: ORG });
  });

  it('holds on the page of an alert, whose frame reports the name', async () => {
    leaveWhileLoading();
    let give = (_: Response) => {};
    vi.mocked(fetchWithAuth).mockImplementation((url) => (url === `/alerts/${ID}`
      ? new Promise((resolve) => { give = resolve; })
      : Promise.resolve(new Response(JSON.stringify({ success: true }), { status: 200 }))));
    render(<AlertDetailPage alertId={ID} />);
    back(former);
    await act(async () => give(new Response(JSON.stringify({ id: ID, orgId: ORG, title: 'CPU high', severity: 'high', status: 'active', triggeredAt: '2026-08-24T16:00:00Z' }), { status: 200 })));
    expect(await screen.findAllByText('CPU high')).not.toHaveLength(0);
    expect(entries()).toEqual([expect.objectContaining(remembered)]);
  });

  it('keeps the name of a page that gave itself another address, as a new script does when it is saved, for its visit', () => {
    visit('/scripts/new');
    const { rerender } = renderHook(({ name }) => usePageItemName(name), { initialProps: { name: undefined as string | undefined } });
    window.history.replaceState(null, '', '/scripts/s1');
    rerender({ name: 'Disk cleanup' });
    expect(useRecentsStore.getState().pendingPage).toEqual({ path: '/scripts/s1', name: 'Disk cleanup' });
    visit('/scripts/s1');
    expect(entries()).toEqual([expect.objectContaining({ href: '/scripts/s1', label: 'Disk cleanup' })]);
  });
});

describe('recently viewed names the organization of', () => {
  const expectRemembered = async (kind: string, label: RegExp) => {
    await waitFor(() => expect(entries()).toEqual([expect.objectContaining({ kind, label: expect.stringMatching(label), orgId: ORG })]));
    render(<RecentlyViewedCard entries={entries()} />);
    expect(screen.getByTestId('dashboard-recently-viewed')).toHaveTextContent('Acme Dental');
  };

  it('an alert', async () => {
    visit(`/alerts/${ID}`);
    answer(`/alerts/${ID}`, { id: ID, orgId: ORG, title: 'CPU high', severity: 'high', status: 'active', triggeredAt: '2026-08-24T16:00:00Z' });
    render(<AlertDetailPage alertId={ID} />);
    await expectRemembered('alert', /^CPU high$/);
  });

  it('a site', async () => {
    visit(`/sites/${ID}`);
    answer(`/orgs/sites/${ID}`, { id: ID, orgId: ORG, name: 'Main office', timezone: 'UTC', deviceCount: 0 });
    render(<SiteRecordPage siteId={ID} />);
    await expectRemembered('site', /^Main office$/);
  });
});

describe('a ticket', () => {
  const ticket = makeTicketDetail({ id: ID, orgId: ORG, internalNumber: 'T-0042', subject: 'Printer jam' });
  beforeEach(() => {
    visit(`/tickets/${ID}`);
    answer(`/tickets/${ID}`, { data: ticket });
  });

  it('on its own page is remembered with its organization', async () => {
    render(<TicketWorkbench ticketId={ID} namesPage />);
    await waitFor(() => expect(entries()).toEqual([expect.objectContaining({ kind: 'ticket', label: 'T-0042 Printer jam', orgId: ORG })]));
  });

  describe('opened on the board', () => {
    const SECOND = 'bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const OTHER_ORG = '99999999-2222-4333-8444-555566667777';
    const second = makeTicketDetail({ id: SECOND, orgId: OTHER_ORG, internalNumber: 'T-0043', subject: 'No dial tone' });
    const answerBoth = () => vi.mocked(fetchWithAuth).mockImplementation(async (url) => new Response(JSON.stringify(
      url === `/tickets/${ID}` ? { data: ticket } : url === `/tickets/${SECOND}` ? { data: second } : { success: true }), { status: 200 }));
    const first = { href: `/tickets/${ID}`, label: 'T-0042 Printer jam', orgId: ORG };
    const next = { href: `/tickets/${SECOND}`, label: 'T-0043 No dial tone', orgId: OTHER_ORG };
    const board = () => useRecentsStore.getState().pages.find((p) => p.path === '/tickets');
    beforeEach(() => {
      useRecentsStore.setState({ pages: [] });
      visit('/tickets');
      answerBoth();
    });

    it('each is remembered under its own address, with its own name and organization, and the board as the board', async () => {
      window.history.replaceState(null, '', '/tickets#T-0042');
      const { rerender } = render(<TicketWorkbench ticketId={ID} namesPage />);
      await waitFor(() => expect(entries()).toEqual([expect.objectContaining(first)]));
      // J and K replace the address.
      window.history.replaceState(null, '', '/tickets#T-0043');
      rerender(<TicketWorkbench ticketId={SECOND} namesPage />);
      await waitFor(() => expect(entries()).toEqual([expect.objectContaining(next), expect.objectContaining(first)]));
      expect(board()).toEqual({ path: '/tickets', title: 'Record', visitedAt: expect.any(Number) });
      expect(document.title).toMatch(/^T-0043 No dial tone/);
    });

    it('from the page of another ticket, whose organization and name stay', async () => {
      visit(`/tickets/${ID}`);
      const { rerender } = render(<TicketWorkbench ticketId={ID} namesPage />);
      await waitFor(() => expect(entries()).toEqual([expect.objectContaining(first)]));
      window.history.replaceState(null, '', '/tickets#T-0043');
      rerender(<TicketWorkbench ticketId={SECOND} namesPage />);
      await waitFor(() => expect(entries()).toEqual([expect.objectContaining(next), expect.objectContaining(first)]));
    });

    it('stands once when it was opened by its number', async () => {
      visit('/tickets/T-0042');
      render(<TicketWorkbench ticketId={ID} namesPage />);
      await waitFor(() => expect(entries()).toEqual([expect.objectContaining(first)]));
      expect(useRecentsStore.getState().pages.map((p) => p.path)).toEqual([`/tickets/${ID}`, '/tickets']);
    });

    it('a change of its subject is no further visit', async () => {
      const { rerender } = render(<TicketWorkbench ticketId={ID} namesPage />);
      await waitFor(() => expect(entries()).toHaveLength(1));
      visit('/scripts');
      window.history.replaceState(null, '', '/tickets#T-0042');
      answer(`/tickets/${ID}`, { data: { ...ticket, subject: 'Paper jam' } });
      rerender(<TicketWorkbench ticketId={ID} namesPage refreshToken={1} />);
      await waitFor(() => expect(entries()[0]!.label).toBe('T-0042 Paper jam'));
      expect(useRecentsStore.getState().pages[0]!.path).toBe('/scripts');
    });
  });

  it('shown inside another page changes nothing of what is remembered of that page', async () => {
    render(<TicketWorkbench ticketId={ID} namesPage={false} />);
    await screen.findAllByText('Printer jam');
    expect(useRecentsStore.getState()).toMatchObject({ pages: [], unnamedVisit: { path: `/tickets/${ID}`, title: 'Record', visitedAt: expect.any(Number) } });
    expect(useRecentsStore.getState().unnamedVisit).not.toHaveProperty('name');
  });
});
