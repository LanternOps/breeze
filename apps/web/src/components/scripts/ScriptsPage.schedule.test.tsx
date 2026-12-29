import '@/lib/i18n';

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { FLOW_PREFILL_STORAGE_PREFIX, flowPrefillKeyOf, readFlowPrefill } from '@/lib/flowPrefill';
import { navigateTo } from '@/lib/navigation';
import { fetchWithAuth, useAuthStore } from '@/stores/auth';
import { useFeaturesStore } from '@/stores/featuresStore';
import { useOrgStore } from '@/stores/orgStore';
import ScriptsPage from './ScriptsPage';

vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
const navigateMock = vi.mocked(navigateTo);

const script = (id: string) => ({
  id, name: `Script ${id}`, language: 'bash', category: 'maintenance', osTypes: ['linux'], origin: 'human', runAs: 'system',
  createdAt: '2026-09-16T00:00:00Z', updatedAt: '2026-09-16T00:00:00Z', orgId: null, partnerId: 'p1', lastRunAt: null,
});
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
/** Holds the answer to `GET /devices/:id`: whose the device is. */
let gate: Promise<void> | null;
const ownerReads = () => vi.mocked(fetchWithAuth).mock.calls.filter(([url]) => url.startsWith('/devices/')).length;

async function serve(url: string): Promise<Response> {
  const { pathname } = new URL(url, 'http://x');
  if (pathname === '/scripts') return json({ data: ['one', 'two'].map(script), pagination: { total: 2 } });
  if (pathname.startsWith('/scripts/')) return json(script(pathname.split('/')[2]!));
  if (pathname === '/devices/options') {
    return json({
      data: [{ id: 'd-1', hostname: 'pc-1', displayName: null, osType: 'linux', status: 'online', siteId: 's-1', siteName: 'HQ' }],
      page: { nextCursor: null, returned: 1, total: 1, hasMore: false, observedAt: '' },
    });
  }
  if (pathname === '/devices/d-1') {
    await gate;
    return json({ id: 'd-1', orgId: 'org-b', siteId: 's-1' });
  }
  return json({ data: [] });
}

const run = () => new URLSearchParams(window.location.hash.slice(1)).get('run');
const slots = () => Object.keys(sessionStorage).filter((slot) => slot.startsWith(FLOW_PREFILL_STORAGE_PREFIX));
const button = () => screen.getByTestId('script-run-schedule');
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
/** The browser's own Back or Forward, with the events it sends. */
const travel = async (way: 'back' | 'forward') => {
  const arrived = new Promise((resolve) => window.addEventListener('popstate', resolve, { once: true }));
  await act(async () => { window.history[way](); await arrived; });
  await settle();
};

/** The list with the run dialog of script "one" open and a device ticked. */
async function openDialog() {
  render(<ScriptsPage />);
  await screen.findByTestId('script-table-row-one');
  act(() => { window.location.hash = '#run=one'; });
  fireEvent.click(await screen.findByText('pc-1'));
  await waitFor(() => expect(run()).toBe('one'));
}

beforeEach(() => {
  sessionStorage.clear();
  localStorage.clear();
  gate = null;
  window.history.pushState(null, '', '/scripts');
  vi.mocked(fetchWithAuth).mockReset().mockImplementation(serve as typeof fetchWithAuth);
  navigateMock.mockReset().mockResolvedValue('soft');
  useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: '*', action: '*' }], canManagePartnerWide: true }, tokens: null } as never);
  useFeaturesStore.setState((s) => ({ features: { ...s.features, flows: true }, loaded: true, load: async () => {} }));
  useOrgStore.setState({ currentOrgId: null, allOrgs: true, organizations: [], organizationsLoaded: true, error: null } as never);
});

describe('Schedule… from the Scripts list', () => {
  it("the browser's Back shows the list without a dialog, Forward the editor's address, and Back again the list", async () => {
    await openDialog();
    // The page goes and the editor's address comes, as the router does it.
    navigateMock.mockImplementation(async (path) => {
      cleanup();
      window.history.pushState(null, '', path);
      return 'soft';
    });
    fireEvent.click(button());
    await waitFor(() => expect(window.location.pathname).toBe('/flows/new'));
    const editor = window.location.href;
    const from = readFlowPrefill(flowPrefillKeyOf(window.location.hash)!, 'u1')!.prefill.from;

    await travel('back');
    expect(window.location.pathname).toBe('/scripts');
    expect(from).toBe(window.location.pathname + window.location.hash);
    render(<ScriptsPage />);
    await screen.findByTestId('script-table-row-one');
    await settle();
    expect(screen.queryByRole('dialog')).toBeNull();

    cleanup();
    await travel('forward');
    expect(window.location.href).toBe(editor);
    await travel('back');
    render(<ScriptsPage />);
    await screen.findByTestId('script-table-row-one');
    await settle();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it("the browser's Back during the read closes the dialog, and the answer opens nothing", async () => {
    let open!: () => void;
    gate = new Promise((resolve) => { open = resolve; });
    await openDialog();
    fireEvent.click(button());
    expect(run()).toBeNull();
    // From a list address that differs, so that the browser sends `hashchange` as well.
    await act(async () => { window.location.hash = '#q=one'; });
    await settle();
    expect(screen.queryByRole('dialog')).toBeNull();
    const before = ownerReads();
    await act(async () => { open(); });
    await waitFor(() => expect(ownerReads()).toBeGreaterThan(before));
    await settle();
    expect(navigateMock).not.toHaveBeenCalled();
    expect(slots()).toEqual([]);
    expect(run()).toBeNull();
  });

  it('a link to another script during the read ends the press: nothing is stored and no page opens', async () => {
    let open!: () => void;
    gate = new Promise((resolve) => { open = resolve; });
    await openDialog();
    fireEvent.click(button());
    expect(button().getAttribute('aria-disabled')).toBe('true');
    await act(async () => { window.location.hash = '#run=two'; });
    await settle();
    // What was chosen for the first script stays on screen, with its own address, and can be used again.
    expect(run()).toBe('one');
    expect(button().getAttribute('aria-disabled')).toBeNull();
    expect(screen.getByTestId('script-run-schedule-notices').textContent).toContain('Try again');
    const before = ownerReads();
    await act(async () => { open(); });
    await waitFor(() => expect(ownerReads()).toBeGreaterThan(before));
    await settle();
    expect(navigateMock).not.toHaveBeenCalled();
    expect(slots()).toEqual([]);
    expect(run()).toBe('one');
  });

  it('a new press after such a link hands over once, and its way back has no dialog in it', async () => {
    let first!: () => void;
    let second!: () => void;
    gate = new Promise((resolve) => { first = resolve; });
    await openDialog();
    fireEvent.click(button());
    await act(async () => { window.location.hash = '#run=two'; });
    await settle();
    gate = new Promise((resolve) => { second = resolve; });
    fireEvent.click(button());
    await act(async () => { first(); });
    await settle();
    expect(run()).toBeNull(); // the end of the first press does not touch the address of the second
    expect(navigateMock).not.toHaveBeenCalled();
    await act(async () => { second(); });
    await waitFor(() => expect(navigateMock).toHaveBeenCalledTimes(1));
    await settle();
    expect(navigateMock).toHaveBeenCalledTimes(1);
    expect(slots()).toHaveLength(1);
    const key = flowPrefillKeyOf(navigateMock.mock.calls[0]![0].split('#')[1]!)!;
    expect(readFlowPrefill(key, 'u1')!.prefill.from).not.toContain('run=');
  });

  it('the address is asked again when the answer comes, also when it changed without an event', async () => {
    let open!: () => void;
    gate = new Promise((resolve) => { open = resolve; });
    await openDialog();
    fireEvent.click(button());
    window.history.replaceState(null, '', '/scripts#run=two');
    await act(async () => { open(); });
    await waitFor(() => expect(button().getAttribute('aria-disabled')).toBeNull());
    await settle();
    expect(navigateMock).not.toHaveBeenCalled();
    expect(slots()).toEqual([]);
    expect(run()).toBe('two');
  });
});
