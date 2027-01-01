/** Groups of sweeps: across the pages of the list, and cancelled beside their own sweeps. */
import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SweepSummary } from '@breeze/shared';

const { fetchWithAuth, showToast } = vi.hoisted(() => ({ fetchWithAuth: vi.fn(), showToast: vi.fn() }));
vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth,
}));
vi.mock('../../shared/Toast', () => ({ showToast }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../../filters/DeviceTargetSelector', () => ({ DeviceTargetSelector: () => null }));

import { useAuthStore } from '@/stores/auth';
import { answer, deferred, reads, serve, settle, type Handler } from '../readStatesTestKit';
import SecurityScansPage from '../SecurityScansPage';
import { follow } from '../threatFilterTestKit';

const GROUP = '7c1f9a52-6d0b-4c3e-8a45-1b2c3d4e5f60';
const OTHER = '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
const NONE = { queued: 0, running: 0, completed: 0, timedOut: 0, failed: 0, cancelled: 0, expired: 0, degraded: 0, ruleSetChanged: 0, threatsFound: 0 };
const sweep = (n: number, over: Partial<SweepSummary> = {}): SweepSummary => ({
  id: `sw-${n}`, groupId: OTHER, orgId: `org-${n}`, orgName: `Org ${n}`, ruleSets: [{ id: 'set-1', name: 'EICAR set', version: 1 }],
  scanType: 'quick', paths: null, state: 'completed', targeted: 2, skipped: { agent_too_old: 1 }, progress: { ...NONE, completed: 2 },
  origin: 'web', createdBy: { id: 'u1', name: 'Me' }, createdAt: '2026-10-24T10:00:00.000Z', expiresAt: '2026-10-25T10:00:00.000Z', completedAt: null, ...over,
} as SweepSummary);
const inGroup = (n: number) => sweep(n, { groupId: GROUP, state: 'active', progress: { ...NONE, queued: 2 } });

let all: SweepSummary[];
let cancel: Handler;
/** Holds the answer of the list for a page. */
let gates: Record<string, Promise<void>>;
const posts = () => fetchWithAuth.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === 'POST').map(([url]) => url);
const sweepsRoute: Handler = async (url, init) => {
  if (init?.method === 'POST') return cancel(url, init);
  if (url.startsWith('/security/sweeps/groups/')) {
    return answer({ data: { groupId: GROUP, sweeps: all.filter((s) => url.includes(s.groupId)), targeted: 0, progress: NONE } });
  }
  const query = new URL(url, 'http://x').searchParams;
  const [page, limit] = [Number(query.get('page')), Number(query.get('limit'))];
  await gates[page];
  return answer({ data: all.slice((page - 1) * limit, page * limit), pagination: { page, limit, total: all.length } });
};
const show = async (hash: string) => {
  window.location.hash = hash;
  render(<SecurityScansPage />);
  await settle();
};
const done = () => answer({ data: { sweeps: [], cancelledQueued: 2, cancelledUndelivered: 0, stillRunning: 0 } });
const confirm = async () => { fireEvent.click(screen.getByTestId('sweep-cancel-confirm')); await settle(); };
const held = (testId: string) => expect(screen.getByTestId(testId)).toHaveAttribute('aria-disabled', 'true');
const free = (testId: string) => expect(screen.getByTestId(testId)).not.toHaveAttribute('aria-disabled', 'true');

beforeEach(() => {
  showToast.mockReset();
  gates = {};
  cancel = done;
  useAuthStore.setState({ user: { id: 'u1', permissions: ['read', 'execute'].map((action) => ({ resource: 'devices', action })) } } as never);
  // The group lies on both sides of the end of page 1.
  all = Array.from({ length: 60 }, (_, i) => (i + 1 === 50 || i + 1 === 51 ? inGroup(i + 1) : sweep(i + 1)));
  serve(fetchWithAuth, { '/security/sweeps': sweepsRoute });
});
afterEach(() => { window.history.replaceState(null, '', window.location.pathname); });

describe('A group over several pages of the list', () => {
  it('shows and names all of its sweeps, and leads back to the page it was opened from', async () => {
    await show('#sweeps&sweeps.page=2');
    expect(screen.queryByTestId('sweep-row-sw-50')).toBeNull();
    fireEvent.click(screen.getByTestId('sweep-open-group-sw-51'));
    await settle();
    expect(screen.getByTestId('sweep-row-sw-50')).toBeInTheDocument();
    expect(screen.getByTestId('sweep-row-sw-51')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('sweep-group-cancel-all'));
    expect(screen.getByTestId('sweep-cancel-dialog')).toHaveTextContent('Cancel 2 sweeps?');
    fireEvent.click(screen.getByRole('button', { name: 'Keep it running' }));

    fireEvent.click(screen.getByTestId('sweep-group-back'));
    await settle();
    expect(screen.getByTestId('sweep-row-sw-60')).toBeInTheDocument();
    expect(window.location.hash).toBe('#sweeps&sweeps.page=2');
  });

  it('Back and Forward go between two pages of the sweeps', async () => {
    await show('#sweeps');
    fireEvent.click(screen.getByTestId('sweeps-pager-next'));
    await settle();
    expect(screen.getByTestId('sweep-row-sw-60')).toBeInTheDocument();
    act(() => window.history.back());
    await waitFor(() => expect(screen.getByTestId('sweep-row-sw-1')).toBeInTheDocument());
    act(() => window.history.forward());
    await waitFor(() => expect(screen.getByTestId('sweep-row-sw-60')).toBeInTheDocument());
  });
});

describe('While another page or view of the sweeps is read', () => {
  it('nothing can be done with the rows of the former page', async () => {
    await show('#sweeps');
    fireEvent.click(screen.getByTestId('sweep-cancel-sw-50'));
    const gate = deferred<void>();
    gates[2] = gate.promise;
    follow('#sweeps&sweeps.page=2');
    await settle();
    expect(screen.queryByTestId('sweep-cancel-dialog')).toBeNull();
    held('sweep-cancel-sw-50');
    held('sweep-open-group-sw-50');
    fireEvent.click(screen.getByTestId('sweep-cancel-sw-50'));
    expect(screen.queryByTestId('sweep-cancel-dialog')).toBeNull();
    fireEvent.click(screen.getByTestId('sweep-open-group-sw-50'));
    expect(window.location.hash).toBe('#sweeps&sweeps.page=2');
    await act(async () => { gate.resolve(); });
    await settle();
    free('sweep-cancel-sw-51');
  });

  it('a mere refresh of the same page holds nothing', async () => {
    await show('#sweeps');
    gates[1] = new Promise(() => {});
    const before = reads(fetchWithAuth, '/security/sweeps?');
    cancel = () => answer({ error: 'boom' }, 500);
    fireEvent.click(screen.getByTestId('sweep-cancel-sw-50'));
    await confirm();
    expect(reads(fetchWithAuth, '/security/sweeps?')).toBe(before + 1);
    held('sweep-cancel-sw-50');
    free('sweep-open-group-sw-50');
  });
});

describe('Overlapping cancels', () => {
  it('one sweep under way holds its whole group, and another sweep of the group stays free', async () => {
    const gate = deferred<Response>();
    cancel = () => gate.promise;
    await show(`#sweeps&group=${GROUP}`);
    fireEvent.click(screen.getByTestId('sweep-cancel-sw-50'));
    await confirm();
    held('sweep-group-cancel-all');
    free('sweep-cancel-sw-51');
    fireEvent.click(screen.getByTestId('sweep-group-cancel-all'));
    expect(screen.queryByTestId('sweep-cancel-dialog')).toBeNull();
    await act(async () => { gate.resolve(done()); });
    await settle();
    free('sweep-group-cancel-all');
    expect(posts()).toEqual(['/security/sweeps/sw-50/cancel']);
  });

  it('a group under way holds each of its sweeps, also in the list', async () => {
    const gate = deferred<Response>();
    cancel = () => gate.promise;
    await show(`#sweeps&group=${GROUP}`);
    fireEvent.click(screen.getByTestId('sweep-group-cancel-all'));
    await confirm();
    held('sweep-cancel-sw-50');
    held('sweep-cancel-sw-51');
    fireEvent.click(screen.getByTestId('sweep-group-back'));
    await settle();
    held('sweep-cancel-sw-50');
    fireEvent.click(screen.getByTestId('sweep-cancel-sw-50'));
    expect(screen.queryByTestId('sweep-cancel-dialog')).toBeNull();
    await act(async () => { gate.resolve(done()); });
    await settle();
    free('sweep-cancel-sw-50');
    expect(posts()).toEqual([`/security/sweeps/groups/${GROUP}/cancel`]);
  });
});

describe('A group the server refuses to cancel', () => {
  it('says that nothing was cancelled and why, and leaves the list as it is', async () => {
    cancel = () => answer({ error: 'Permission denied' }, 403);
    await show(`#sweeps&group=${GROUP}`);
    const before = reads(fetchWithAuth, '/security/sweeps/groups/');
    fireEvent.click(screen.getByTestId('sweep-group-cancel-all'));
    await confirm();
    expect(showToast).toHaveBeenCalledTimes(1);
    expect(showToast).toHaveBeenCalledWith({
      type: 'error',
      message: 'Nothing was cancelled. A group is cancelled only as a whole, and you may not cancel every sweep in it. You can cancel the others one by one.',
    });
    expect(reads(fetchWithAuth, '/security/sweeps/groups/')).toBe(before);
    expect(screen.getByTestId('sweep-state-sw-50')).toHaveTextContent('Active');
    expect(screen.getByTestId('sweep-state-sw-51')).toHaveTextContent('Active');
    free('sweep-group-cancel-all');
    free('sweep-cancel-sw-50');
  });
});
