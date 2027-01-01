import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';

// What the policies page asks the server for: the packages when a form opens,
// the device numbers for the rows on screen and few at a time.

const ACME = '11111111-1111-4111-8111-111111111111';
vi.mock('../../stores/auth', () => {
  const state = { user: { permissions: [{ resource: 'devices', action: '*' }] } };
  return {
    fetchWithAuth: vi.fn(),
    registerOrgIdProvider: vi.fn(),
    useAuthStore: (sel?: (s: typeof state) => unknown) => (sel ? sel(state) : state),
  };
});
vi.mock('@/lib/authScope', async () => ({
  ...(await vi.importActual<typeof import('@/lib/authScope')>('@/lib/authScope')),
  useJwtClaims: () => ({ status: 'resolved', claims: { scope: 'partner', partnerId: 'p-1', orgId: null } }),
}));
vi.mock('../../stores/orgStore', () => {
  const state = { currentOrgId: null, allOrgs: true, organizations: [{ id: '11111111-1111-4111-8111-111111111111', name: 'Acme' }] };
  return { useOrgStore: (sel?: (s: typeof state) => unknown) => (sel ? sel(state) : state) };
});

import ComplianceDashboard from './ComplianceDashboard';
import { findPolicy, policyTable } from './policyListTestkit';
import { fetchWithAuth } from '../../stores/auth';

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown): Response =>
  ({ ok: true, status: 200, statusText: '', json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

/** Elements the browser would report as on screen. */
let onScreen: (el: Element) => boolean;
const observers = new Set<{ look(): void }>();
class FakeObserver {
  private seen = new Set<Element>();
  constructor(private readonly report: IntersectionObserverCallback) { observers.add(this); }
  observe(el: Element) { this.seen.add(el); queueMicrotask(() => this.look()); }
  unobserve(el: Element) { this.seen.delete(el); }
  disconnect() { this.seen.clear(); observers.delete(this); }
  look() {
    for (const target of this.seen) {
      if (onScreen(target)) this.report([{ target, isIntersecting: true } as IntersectionObserverEntry], this as never);
    }
  }
}

const POLICIES = 200;
const PACKAGES = 10_000;
let running = 0;
let most = 0;
let devices = 7;
let policies: Record<string, unknown>[];
let hold: Promise<void> | null = null;

beforeEach(() => {
  running = most = 0;
  devices = 7;
  hold = null;
  observers.clear();
  onScreen = () => true;
  fetchMock.mockReset();
  policies = Array.from({ length: POLICIES }, (_, i) => ({
    id: `pol-${i}`, name: `Policy ${String(i).padStart(3, '0')}`, mode: 'blocklist', isActive: true, enforceMode: false,
    orgId: ACME, managedByLinkId: null, rules: { software: [{ name: 'Tool' }] }, updatedAt: '2026-10-01T00:00:00Z',
  }));
  window.localStorage.clear();
  window.history.replaceState(null, '', '/software-policies#size=200');
  fetchMock.mockImplementation(async (url: string) => {
    const query = new URLSearchParams(url.split('?')[1]);
    if (url.startsWith('/software-policies/compliance/overview')) return json({ total: 0, compliant: 0, violations: 0, unknown: 0 });
    if (url.startsWith('/software-policies/violations')) return json({ data: [] });
    if (url.endsWith('/coverage')) {
      const count = devices;
      most = Math.max(most, ++running);
      await (hold ?? new Promise((resolve) => setTimeout(resolve, 1)));
      running -= 1;
      return json({ data: { assignedDeviceCount: count, appliesToDeviceCount: count, overriddenBy: [] } });
    }
    if (url.startsWith('/software-policies?')) return json({ data: policies, pagination: { total: policies.length } });
    const one = /^\/software-policies\/([\w-]+)$/.exec(url);
    if (one) return json({ data: policies.find((p) => p.id === one[1]) });
    if (url.startsWith('/software/catalog?')) {
      const start = (Number(query.get('page')) - 1) * 100;
      return json({
        data: Array.from({ length: Math.min(100, PACKAGES - start) }, (_, i) => ({ id: `c-${start + i}`, name: `Package ${start + i}`, orgId: ACME })),
        pagination: { total: PACKAGES },
      });
    }
    return json({ data: [] });
  });
});
afterEach(() => vi.unstubAllGlobals());

const asked = (part: string) => fetchMock.mock.calls.filter(([url]) => url.includes(part)).map(([url]) => url);
const rowIndex = (el: Element) => Number(/pol-(\d+)/.exec(el.closest('tr')?.innerHTML ?? '')?.[1] ?? Infinity);
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 60)); });

describe('requests of the policies page', () => {
  it('stays within its budget for 200 policies and 10,000 packages', async () => {
    onScreen = (el) => el.closest('table') !== null && rowIndex(el) < 12;
    vi.stubGlobal('IntersectionObserver', FakeObserver);
    render(<ComplianceDashboard />);
    await findPolicy('Policy 199');
    await waitFor(() => expect(asked('/coverage').filter((url) => url.startsWith('/software-policies/pol-'))).toHaveLength(12));
    await settle();
    expect(asked('/software/catalog')).toEqual([]);
    expect(fetchMock.mock.calls.length).toBe(16);
    expect(most).toBeLessThanOrEqual(4);
  });

  it('reads the number of a row when it comes on screen', async () => {
    let shown = 1;
    onScreen = (el) => el.closest('table') !== null && rowIndex(el) < shown;
    vi.stubGlobal('IntersectionObserver', FakeObserver);
    render(<ComplianceDashboard />);
    await findPolicy('Policy 000');
    await waitFor(() => expect(asked('pol-0/coverage')).toHaveLength(1));
    expect(asked('pol-1/coverage')).toHaveLength(0);
    shown = 2;
    act(() => observers.forEach((observer) => observer.look()));
    await waitFor(() => expect(asked('pol-1/coverage')).toHaveLength(1));
  });

  it('reads few device numbers at a time, and none for a row that left before its turn', async () => {
    let release!: () => void;
    hold = new Promise((resolve) => { release = resolve; });
    policies = policies.slice(0, 20);
    render(<ComplianceDashboard />);
    await findPolicy('Policy 000');
    await waitFor(() => expect(asked('/coverage').filter((url) => url.includes('pol-'))).toHaveLength(4));
    fireEvent.change(screen.getByTestId('software-policies-filter-search'), { target: { value: 'Policy 000' } });
    await waitFor(() => expect(policyTable().queryByText('Policy 010')).toBeNull());
    await act(async () => { release(); });
    await settle();
    expect(asked('/coverage').filter((url) => url.includes('pol-')).length).toBeLessThanOrEqual(5);
  });

  it('reads the packages when a form opens, and not again for the same owner', async () => {
    render(<ComplianceDashboard />);
    fireEvent.click(await findPolicy('Policy 000'));
    await screen.findByRole('dialog');
    await waitFor(() => expect(asked('/software/catalog')).toHaveLength(PACKAGES / 100));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    fireEvent.click(await findPolicy('Policy 001'));
    await screen.findByRole('dialog');
    await settle();
    expect(asked('/software/catalog')).toHaveLength(PACKAGES / 100);
  });

  it('shows the new device numbers after Refresh, and not the answer of a read before it', async () => {
    policies = policies.slice(0, 1);
    render(<ComplianceDashboard />);
    expect(await screen.findAllByText('Applies to 7 devices')).not.toHaveLength(0);
    let release!: () => void;
    hold = new Promise((resolve) => { release = resolve; });
    devices = 8;
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(asked('pol-0/coverage')).toHaveLength(2));
    hold = null;
    devices = 9;
    await waitFor(() => expect(screen.getByRole('button', { name: 'Refresh' })).toHaveAttribute('aria-busy', 'false'));
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(await screen.findAllByText('Applies to 9 devices')).not.toHaveLength(0);
    await act(async () => { release(); });
    await settle();
    expect(screen.queryByText('Applies to 8 devices')).toBeNull();
    expect(screen.getAllByText('Applies to 9 devices')).not.toHaveLength(0);
  });
});
