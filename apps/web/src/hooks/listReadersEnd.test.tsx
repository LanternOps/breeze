/**
 * Pages over a server list that note themselves whether a read is under way: when the list ends
 * one that gets no answer (`LIST_READ_LIMIT_MS`), nothing took its place, so they have to end it as well.
 */
import '@/lib/i18n';
import type { ReactElement } from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fetchWithAuth = vi.hoisted(() => vi.fn());
vi.mock('../stores/auth', async (original) => ({ ...(await original<typeof import('../stores/auth')>()), fetchWithAuth }));
vi.mock('../stores/featuresStore', () => ({
  useFlowsGate: () => ({ enabled: true, loaded: true }),
  useFeaturesStore: (select: (s: unknown) => unknown) => select({ loaded: true, configOk: true, reloading: false }),
}));
vi.mock('../components/shared/Toast', () => ({ showToast: vi.fn() }));

import { pressRowAction, listRow } from '../components/admin/adminPagesTestServer';
import PatchAdvisoriesAdmin from '../components/admin/PatchAdvisoriesAdmin';
import ThirdPartyCatalog from '../components/admin/ThirdPartyCatalog';
import FlowsPage from '../components/flows/FlowsPage';
import PatchInstallHistory from '../components/patches/PatchInstallHistory';
import PeripheralActivityLog from '../components/peripherals/PeripheralActivityLog';
import FindingsTab from '../components/sensitiveData/FindingsTab';
import { LIST_READ_LIMIT_MS } from '../components/shared/list/useListData';
import { useAuthStore } from '../stores/auth';
import { useOrgStore } from '../stores/orgStore';
import { wasReplaced } from './requestLimit';

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
/** As the network does: no answer, and an error once the signal says so. */
const silent = (init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
  init?.signal?.addEventListener('abort', () => reject(init.signal!.reason));
});

let path: string;
let body: (url: URL) => unknown;
/** Null answers nothing. */
let answers: ((url: URL, init?: RequestInit) => unknown) | null;
const asked = () => fetchWithAuth.mock.calls.filter(([url, init]) => String(url).startsWith(path) && !init?.method).length;
const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const open = (page: ReactElement, list: string, answer: (url: URL) => unknown, hash = '') => {
  path = list;
  body = answer;
  window.history.replaceState(null, '', `/page${hash}`);
  return render(page);
};
const goSilent = () => { answers = () => null; };

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  localStorage.clear();
  for (const level of ['error', 'warn'] as const) vi.spyOn(console, level).mockImplementation(() => {});
  useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: '*', action: '*' }] } as never, preferencesUnread: false });
  useOrgStore.setState({ currentOrgId: 'org-1', allOrgs: false, organizationsLoaded: true, error: null, organizations: [{ id: 'org-1', name: 'Northwind' }] } as never);
  answers = null;
  fetchWithAuth.mockReset().mockImplementation(async (input: string, init?: RequestInit) => {
    const url = new URL(input, 'http://x');
    if (init?.method) return json({ success: true, data: {} });
    if (!url.pathname.startsWith(path)) return json({ data: [] });
    const answer = answers ? answers(url, init) : body(url);
    return answer === null ? silent(init) : json(answer);
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('a list read that gets no answer', () => {
  it('leaves Refresh of the patch history usable', async () => {
    open(<PatchInstallHistory deviceId="d1" />, '/devices/d1/patches/history', () => ({
      history: [{ id: 'h1', type: 'install_patches', status: 'completed', createdAt: '2026-09-02T14:00:00Z', completedAt: '2026-09-02T14:05:00Z', result: {} }], total: 1,
    }));
    await screen.findByTestId('patch-history-table');
    const refresh = () => screen.getByTestId('patch-history-refresh');
    goSilent();
    fireEvent.click(refresh());
    await waitFor(() => expect(asked()).toBe(2));
    expect(refresh()).toBeDisabled();
    await pass(LIST_READ_LIMIT_MS);
    expect(refresh()).toBeEnabled();
    fireEvent.click(refresh());
    await waitFor(() => expect(asked()).toBe(3));
  });

  it('gives back the actions of the patch advisories after a change', async () => {
    open(<PatchAdvisoriesAdmin />, '/admin/patch-advisories', () => ({
      data: [{
        id: 'a1', origin: 'instance', provider: 'winget', packageId: 'Example.App', version: '1.0', severity: 'removes_app', state: 'candidate',
        publishState: 'none', expiresAt: null, counts: { windowDays: 14, partners: 4, devices: 37, attempts: 41 },
      }],
      pagination: { total: 1 },
    }));
    const activate = async () => within(await screen.findByTestId('patch-advisories-table-row-a1')).getByTestId('patch-advisories-inline-activate-a1');
    fireEvent.click(await activate());
    goSilent();
    fireEvent.click(await screen.findByTestId('patch-advisory-activate-confirm'));
    await waitFor(() => expect(asked()).toBe(2));
    expect(await activate()).toHaveAttribute('aria-disabled', 'true');
    await pass(LIST_READ_LIMIT_MS);
    expect(await activate()).not.toHaveAttribute('aria-disabled', 'true');
  });

  describe('of the third-party catalog', () => {
    const entry = { id: '1', source: 'third_party', packageId: 'Example.App', vendor: 'Example', friendlyName: 'Example App', category: 'application', defaultSeverity: 'low', breezeTested: true, lastTestedAt: null, lastTestedVersion: null, lastTestedResult: null, notes: null, homepageUrl: null };
    const catalog = () => ({ items: [entry], total: 1 });

    it('is a failure, with the Retry of the list', async () => {
      open(<ThirdPartyCatalog />, '/third-party-catalog', () => null);
      await waitFor(() => expect(asked()).toBe(1));
      await pass(LIST_READ_LIMIT_MS);
      expect(screen.getByTestId('catalog-total')).not.toBeEmptyDOMElement();
      expect(screen.queryByTestId('catalog-refresh')).toBeNull();
    });

    it('does not end the waiting for the result of a test', async () => {
      open(<ThirdPartyCatalog />, '/third-party-catalog', catalog);
      await listRow('catalog', '1');
      await pressRowAction('catalog', '1', 'retest');
      fireEvent.change(screen.getByLabelText('Version to test'), { target: { value: '1.1' } });
      fireEvent.click(screen.getByTestId('catalog-test-submit'));
      await screen.findByTestId('catalog-notice');
      goSilent();
      await pass(6_000);
      expect(asked()).toBe(2);
      await pass(LIST_READ_LIMIT_MS);
      await pass(6_000);
      expect(asked()).toBe(3);
    });
  });

  it('leaves Refresh of the peripheral events usable, and says what failed', async () => {
    open(<PeripheralActivityLog />, '/peripherals/activity', () => ({
      data: [{ id: 'e1', orgId: 'org-1', eventType: 'blocked', peripheralType: 'usb', vendor: 'Example', deviceId: 'd1', deviceName: 'WS-1', occurredAt: '2026-03-01T12:00:00.000Z' }],
      pagination: { total: 120 },
    }), '#activity');
    await screen.findByTestId('peripheral-activity-table-row-e1');
    goSilent();
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
    await waitFor(() => expect(asked()).toBe(2));
    await pass(LIST_READ_LIMIT_MS);
    expect(screen.getByTestId('peripheral-activity-error')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(asked()).toBe(3));
  });

  it('of the findings says what could not be read', async () => {
    open(<FindingsTab />, '/sensitive-data/report', () => null, '#findings');
    await waitFor(() => expect(asked()).toBe(1));
    await pass(LIST_READ_LIMIT_MS);
    expect(screen.getByTestId('sensitive-findings-state-timeout')).toHaveTextContent('Failed to fetch findings');
  });

  it('of the flows closes what was asked about a row of the filter before', async () => {
    const flow = { id: 'f1', slug: 'f1', name: 'Nightly', status: 'enabled', definitionVersion: 1, ownerScope: 'organization', orgId: 'org-1', partnerId: null, effectiveTier: 1, triggerType: 'schedule', triggerTypes: ['schedule'], updatedAt: '2026-10-20T02:00:00.000Z' };
    open(<FlowsPage />, '/flows', () => ({ flows: [flow], total: 300 }), '#size=200');
    await screen.findByTestId('flow-table-row-f1');
    // The first half of the page comes when the time for the whole of it is up.
    answers = () => new Promise(() => {});
    let arrive!: (answer: Response) => void;
    fetchWithAuth.mockImplementationOnce(() => new Promise<Response>((resolve) => { arrive = resolve; }));
    fireEvent.click(screen.getByTestId('flows-filter-bar-quick-paused'));
    await waitFor(() => expect(arrive).toBeDefined());
    fireEvent.click(within(screen.getByTestId('flow-table-row-f1')).getByTestId('flow-menu-f1'));
    fireEvent.click(await screen.findByTestId('flow-action-disable-f1'));
    expect(await screen.findByTestId('flow-disable-confirm')).toBeInTheDocument();
    await pass(LIST_READ_LIMIT_MS);
    await act(async () => { arrive(json({ flows: [flow], total: 300 })); });
    expect(await screen.findByTestId('flow-state-timeout')).toBeInTheDocument();
    expect(screen.queryByTestId('flow-disable-confirm')).toBeNull();
  });
});

describe('wasReplaced', () => {
  it('is true of a signal that a newer read ended, and false of one that the limit ended or that runs', () => {
    const newer = new AbortController();
    newer.abort();
    const limit = new AbortController();
    limit.abort(new DOMException('Request timed out after 60s', 'TimeoutError'));
    expect([newer.signal, limit.signal, new AbortController().signal].map(wasReplaced)).toEqual([true, false, false]);
  });
});
