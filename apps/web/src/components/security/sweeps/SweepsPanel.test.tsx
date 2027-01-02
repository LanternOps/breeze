import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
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
import { parseDetectionRulesHash } from '../detectionRules/DetectionRulesPage';
import { parseFailedOf } from '../useFleetScans';
import SweepsPanel from './SweepsPanel';

const signIn = (...actions: string[]) =>
  useAuthStore.setState({ user: { id: 'u1', permissions: actions.map((action) => ({ resource: 'devices', action })) } } as never);

const json = (status: number, payload: unknown) =>
  ({
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 403 ? 'Forbidden' : String(status),
    json: async () => payload,
    text: async () => JSON.stringify(payload),
  }) as unknown as Response;

const progress = (over: Record<string, number> = {}) => ({
  queued: 0, running: 0, completed: 0, timedOut: 0, failed: 0, cancelled: 0, expired: 0, degraded: 0, ruleSetChanged: 0, threatsFound: 0,
  ...over,
});

function sweep(over: Partial<SweepSummary> = {}): SweepSummary {
  return {
    id: 'sw-1',
    groupId: 'grp-1',
    orgId: 'org-1',
    orgName: 'Acme',
    ruleSets: [{ id: 'set-1', name: 'EICAR set', version: 1 }],
    scanType: 'quick',
    paths: null,
    state: 'active',
    targeted: 10,
    skipped: { agent_too_old: 2 },
    progress: progress({ queued: 6, completed: 4, threatsFound: 1 }),
    origin: 'web',
    createdBy: { id: 'u1', name: 'Pat Admin' },
    createdAt: '2026-10-24T10:00:00.000Z',
    expiresAt: '2026-10-25T10:00:00.000Z',
    completedAt: null,
    ...over,
  };
}

let listRows: SweepSummary[];
let groupRows: SweepSummary[];
let publishedVersions: Record<string, number>;
let cancelResponse: Response;

function route() {
  fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
    const u = String(url);
    if (init?.method === 'POST' && u.endsWith('/cancel')) return cancelResponse;
    if (u.startsWith('/security/sweeps/groups/')) {
      return json(200, { data: { groupId: 'grp-1', sweeps: groupRows, targeted: 10, progress: progress() } });
    }
    if (u.startsWith('/security/sweeps')) {
      const query = new URL(u, 'http://x').searchParams;
      const [page, limit] = [Number(query.get('page')), Number(query.get('limit'))];
      return json(200, { data: listRows.slice((page - 1) * limit, page * limit), pagination: { page, limit, total: listRows.length } });
    }
    if (u === '/security/yara/rule-sets') {
      return json(200, {
        data: Object.entries(publishedVersions).map(([id, publishedVersion]) => ({ id, publishedVersion, name: id })),
      });
    }
    return json(200, { data: [] });
  });
}

const settle = async () => {
  for (let i = 0; i < 6; i += 1) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
};

const renderPanel = async (group: string | null = null, onSelectGroup = vi.fn()) => {
  const view = render(<SweepsPanel group={group} onSelectGroup={onSelectGroup} />);
  await settle();
  return { ...view, onSelectGroup };
};

const bar = () => within(screen.getByTestId('sweep-progress-sw-1')).getByRole('progressbar');

describe('SweepsPanel', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.location.hash = '';
    signIn('read', 'execute');
    listRows = [sweep()];
    groupRows = [sweep()];
    publishedVersions = { 'set-1': 1 };
    cancelResponse = json(200, {
      data: { sweeps: [], cancelledQueued: 6, cancelledUndelivered: 0, stillRunning: 2 },
    });
    route();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('lists sweeps with sets and versions, progress, threats, creator and state', async () => {
    await renderPanel();
    const row = screen.getByTestId('sweep-row-sw-1');
    expect(row.textContent).toContain('EICAR set');
    expect(row.textContent).toContain('Version 1');
    expect(row.textContent).toContain('Pat Admin');
    expect(screen.getByTestId('sweep-state-sw-1').textContent).toBe('Active');
    expect(bar().getAttribute('aria-valuenow')).toBe('40');
    expect(screen.queryByTestId('sweep-rules-changed-sw-1')).toBeNull();
  });

  it('an active sweep shows running devices beside queued ones (#10078)', async () => {
    listRows = [sweep({ targeted: 2, progress: progress({ queued: 1, running: 1 }) })];
    await renderPanel();
    const cell = screen.getByTestId('sweep-progress-sw-1');
    expect(cell.textContent).toContain('0 of 2 devices finished');
    expect(cell.textContent).toContain('Queued: 1');
    expect(cell.textContent).toContain('Running: 1');
  });

  it('a cancelled sweep reads as cancelled, not "100% … devices done" (#10078)', async () => {
    listRows = [sweep({ state: 'cancelled', targeted: 2, progress: progress({ completed: 1, cancelled: 1 }) })];
    await renderPanel();
    const cell = screen.getByTestId('sweep-progress-sw-1');
    expect(bar().getAttribute('aria-valuenow')).toBe('100');
    expect(cell.textContent).toContain('2 of 2 devices finished · 1 completed · 1 cancelled');
    expect(cell.textContent).not.toMatch(/100%|done/);
    expect(cell.textContent).not.toContain('Running');
  });

  it('shows an empty state', async () => {
    listRows = [];
    await renderPanel();
    expect(screen.getByTestId('sweeps-empty')).toBeInTheDocument();
  });

  it('renders — for skipped when the caller is restricted (empty skipped), never zeros', async () => {
    listRows = [sweep({ skipped: {} })];
    await renderPanel();
    const row = screen.getByTestId('sweep-row-sw-1');
    const cells = row.querySelectorAll('td');
    expect(cells[3].textContent).toBe('—');
  });

  it('cancel goes through runAction, toasts the still-running count and refreshes the list', async () => {
    await renderPanel();
    listRows = [sweep({ state: 'cancelled', progress: progress({ cancelled: 6, completed: 4 }) })];
    fireEvent.click(screen.getByTestId('sweep-cancel-sw-1'));
    fireEvent.click(screen.getByTestId('sweep-cancel-confirm'));
    await settle();

    const post = fetchWithAuth.mock.calls.find(([, init]) => (init as RequestInit | undefined)?.method === 'POST');
    expect(post?.[0]).toBe('/security/sweeps/sw-1/cancel');
    const toast = showToast.mock.calls.find(([t]) => t.type === 'success');
    expect(toast?.[0].message).toMatch(/6/);
    expect(toast?.[0].message).toMatch(/2/);
    expect(screen.getByTestId('sweep-state-sw-1').textContent).toBe('Cancelled');
    expect(screen.queryByTestId('sweep-cancel-sw-1')).toBeNull();
  });

  it('a failed cancel leaves the row unchanged', async () => {
    cancelResponse = json(403, { error: 'Permission denied' });
    await renderPanel();
    fireEvent.click(screen.getByTestId('sweep-cancel-sw-1'));
    fireEvent.click(screen.getByTestId('sweep-cancel-confirm'));
    await settle();
    expect(screen.getByTestId('sweep-state-sw-1').textContent).toBe('Active');
    expect(showToast.mock.calls.some(([t]) => t.type === 'error')).toBe(true);
  });

  it('offers a re-sweep when children failed with rule_set_changed, and opens the dialog with the set (#10049)', async () => {
    listRows = [sweep({ progress: progress({ queued: 3, completed: 4, failed: 3, ruleSetChanged: 3 }) })];
    await renderPanel();
    expect(screen.getByTestId('sweep-rules-changed-sw-1').textContent).toMatch(/rules changed/i);
    fireEvent.click(screen.getByTestId('sweep-resweep-sw-1'));
    expect(screen.getByTestId('sweep-dialog')).toBeInTheDocument();
    expect(screen.getByTestId('sweep-dialog-rescope-note')).toBeInTheDocument();
    expect(screen.getByTestId('sweep-dialog').textContent).toContain('EICAR set');
  });

  it('a re-sweep of a custom-paths sweep carries the original paths into the dialog (#10079)', async () => {
    listRows = [sweep({
      scanType: 'custom',
      paths: ['C:\\Users\\Public', '/tmp/drop'],
      progress: progress({ failed: 1, ruleSetChanged: 1 }),
    })];
    await renderPanel();
    fireEvent.click(screen.getByTestId('sweep-resweep-sw-1'));
    expect(screen.getByTestId('sweep-dialog-rescope-note').textContent).toMatch(/paths/i);
    fireEvent.click(screen.getByTestId('sweep-dialog-scope-all'));
    fireEvent.click(screen.getByTestId('sweep-dialog-next'));
    expect((screen.getByTestId('sweep-dialog-scan-type') as HTMLSelectElement).value).toBe('custom');
    expect((screen.getByTestId('sweep-dialog-paths') as HTMLTextAreaElement).value).toBe('C:\\Users\\Public\n/tmp/drop');
  });

  it('never reads rule-set versions to infer a rules change (#10049)', async () => {
    listRows = [sweep(), sweep({ id: 'sw-2' }), sweep({ id: 'sw-3' })];
    await renderPanel();
    expect(fetchWithAuth.mock.calls.filter(([u]) => u === '/security/yara/rule-sets')).toHaveLength(0);
  });

  it('a republished pinned set with no rule_set_changed child shows neither hint nor re-sweep (#10049)', async () => {
    publishedVersions = { 'set-1': 3 };
    listRows = [sweep({ state: 'completed', progress: progress({ completed: 10 }) })];
    await renderPanel();
    expect(screen.queryByTestId('sweep-rules-changed-sw-1')).toBeNull();
    expect(screen.queryByTestId('sweep-resweep-sw-1')).toBeNull();
  });

  it('children failed for another reason do not read as a rules change (#10049)', async () => {
    publishedVersions = { 'set-1': 3 };
    listRows = [sweep({ state: 'completed', progress: progress({ completed: 6, failed: 4 }) })];
    await renderPanel();
    expect(screen.queryByTestId('sweep-rules-changed-sw-1')).toBeNull();
    expect(screen.queryByTestId('sweep-resweep-sw-1')).toBeNull();
  });

  it('a finished sweep with rule_set_changed children still offers the re-sweep', async () => {
    listRows = [sweep({ state: 'completed', progress: progress({ completed: 6, failed: 4, ruleSetChanged: 4 }) })];
    await renderPanel();
    expect(screen.getByTestId('sweep-rules-changed-sw-1')).toBeInTheDocument();
    expect(screen.getByTestId('sweep-resweep-sw-1')).toBeInTheDocument();
  });

  it('"3 failed" opens the failed scans of that sweep', async () => {
    const id = '7c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f';
    listRows = [sweep({ id, state: 'completed', progress: progress({ completed: 5, failed: 3, cancelled: 2 }) }), sweep({ id: 'sw-2', progress: progress({ completed: 4 }) })];
    await renderPanel();
    const cell = screen.getByTestId(`sweep-progress-${id}`);
    expect(cell).toHaveTextContent('10 of 10 devices finished · 5 completed · 3 failed · 2 cancelled');
    const link = within(cell).getByRole('link', { name: '3 failed' });
    expect(link).toHaveAttribute('href', `#scans&scans.failedOf=${id}`);
    // A bar has no links in it: they would not be announced.
    expect(within(within(cell).getByRole('progressbar')).queryByRole('link')).toBeNull();
    expect(within(screen.getByTestId('sweep-progress-sw-2')).queryByRole('link')).toBeNull();
    fireEvent.click(link);
    expect(parseFailedOf(window.location.hash)).toBe(id);
  });

  it.each([['execute', true], ['read', false]])('without sweeps, a person who may %s is led to where one starts: %s', async (action, led) => {
    signIn(action);
    listRows = [];
    await renderPanel();
    const empty = screen.getByTestId('sweeps-empty');
    expect(empty).toHaveTextContent('No IOC sweeps yet.');
    const link = within(empty).queryByRole('link', { name: 'Detection Rules' });
    if (led) expect(link).toHaveAttribute('href', '/security/detection-rules');
    else expect(link).toBeNull();
  });

  it('shows the group detail with Cancel all, which cancels the group and refreshes', async () => {
    groupRows = [sweep(), sweep({ id: 'sw-2', orgId: 'org-2', orgName: 'Globex' })];
    await renderPanel('grp-1');
    expect(screen.getByTestId('sweep-group-detail')).toBeInTheDocument();
    expect(screen.getByTestId('sweep-row-sw-2').textContent).toContain('Globex');
    fireEvent.click(screen.getByTestId('sweep-group-cancel-all'));
    fireEvent.click(screen.getByTestId('sweep-cancel-confirm'));
    await settle();
    const post = fetchWithAuth.mock.calls.find(([, init]) => (init as RequestInit | undefined)?.method === 'POST');
    expect(post?.[0]).toBe('/security/sweeps/groups/grp-1/cancel');
  });

  it('the group back button clears the selection', async () => {
    const { onSelectGroup } = await renderPanel('grp-1');
    fireEvent.click(screen.getByTestId('sweep-group-back'));
    expect(onSelectGroup).toHaveBeenCalledWith(null);
  });

  it('a row opens its group from the list', async () => {
    const { onSelectGroup } = await renderPanel();
    fireEvent.click(screen.getByTestId('sweep-open-group-sw-1'));
    expect(onSelectGroup).toHaveBeenCalledWith('grp-1');
  });

  it('a 403 renders AccessDenied with no retry', async () => {
    fetchWithAuth.mockImplementation(async () => json(403, { error: 'forbidden' }));
    await renderPanel();
    expect(screen.getByTestId('sweeps-denied')).toBeInTheDocument();
    expect(screen.queryByTestId('sweeps-retry')).toBeNull();
  });

  it('a transient failure renders an error with retry', async () => {
    fetchWithAuth.mockImplementation(async () => json(500, { error: 'boom' }));
    await renderPanel();
    expect(screen.getByTestId('sweeps-retry')).toBeInTheDocument();
  });

  it('polls every 10 s while a visible sweep is active, and stops when none is', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await renderPanel();
    const lists = () => fetchWithAuth.mock.calls.filter(([u]) => String(u).startsWith('/security/sweeps?')).length;
    expect(lists()).toBe(1);
    listRows = [sweep({ state: 'completed', progress: progress({ completed: 10 }) })];
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(lists()).toBe(2);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(lists()).toBe(2);
  });

  const posts = () => fetchWithAuth.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === 'POST');

  describe('the question before a cancel', () => {
    it('names the sweep and the devices that are not done, says what a started device does, and sends nothing until confirmed', async () => {
      listRows = [sweep({ progress: progress({ queued: 6, running: 2, completed: 2 }) })];
      await renderPanel();
      fireEvent.click(screen.getByTestId('sweep-cancel-sw-1'));
      const question = screen.getByTestId('sweep-cancel-dialog');
      expect(question).toHaveTextContent('Cancel this sweep on 8 devices?');
      expect(question).toHaveTextContent('EICAR set · Acme');
      expect(question).toHaveTextContent('Waiting: 6 · Handed out or running: 2');
      expect(question).toHaveTextContent('A device that already received its scan finishes it');
      expect(posts()).toHaveLength(0);
      fireEvent.click(screen.getByRole('button', { name: 'Keep it running' }));
      expect(screen.queryByTestId('sweep-cancel-dialog')).toBeNull();
      expect(posts()).toHaveLength(0);
    });

    it('holds Cancel until the list has been read again, also after a failure', async () => {
      await renderPanel();
      let open = () => {};
      const gate = new Promise<void>((resolve) => { open = resolve; });
      cancelResponse = json(500, { error: 'boom' });
      fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
        if (init?.method === 'POST') return cancelResponse;
        await gate;
        return json(200, { data: [sweep({ state: 'cancelled' })], pagination: { page: 1, limit: 50, total: 1 } });
      });
      fireEvent.click(screen.getByTestId('sweep-cancel-sw-1'));
      fireEvent.click(screen.getByTestId('sweep-cancel-confirm'));
      await settle();
      expect(screen.getByTestId('sweep-cancel-sw-1')).toHaveAttribute('aria-disabled', 'true');
      await act(async () => { open(); });
      await settle();
      expect(screen.getByTestId('sweep-state-sw-1')).toHaveTextContent('Cancelled');
    });

    it('is offered to a person limited to some sites only for the sweeps they started', async () => {
      listRows = [sweep({ skipped: {}, createdBy: { id: 'u1', name: 'Me' } }), sweep({ id: 'sw-2', skipped: {}, createdBy: { id: 'u2', name: 'Other' } })];
      groupRows = listRows;
      const { unmount } = await renderPanel();
      expect(screen.getByTestId('sweep-cancel-sw-1')).toBeInTheDocument();
      expect(screen.queryByTestId('sweep-cancel-sw-2')).toBeNull();
      unmount();
      await renderPanel('grp-1');
      expect(screen.queryByTestId('sweep-group-cancel-all')).toBeNull();
    });

    it('counts and names every active sweep of a group, and leaves the ended ones out', async () => {
      groupRows = [
        sweep(),
        sweep({ id: 'sw-2', orgId: 'org-2', orgName: 'Globex', progress: progress({ running: 3 }) }),
        sweep({ id: 'sw-3', orgId: 'org-3', orgName: 'Initech', state: 'completed', progress: progress({ completed: 5 }) }),
      ];
      await renderPanel('grp-1');
      fireEvent.click(screen.getByTestId('sweep-group-cancel-all'));
      const question = screen.getByTestId('sweep-cancel-dialog');
      expect(question).toHaveTextContent('Cancel 2 sweeps?');
      expect(question).toHaveTextContent('On 9 devices.');
      expect(question).toHaveTextContent('Globex');
      expect(question).not.toHaveTextContent('Initech');
    });

    it('stays about the sweep it was opened for when the list is read again', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      await renderPanel();
      fireEvent.click(screen.getByTestId('sweep-cancel-sw-1'));
      listRows = [sweep({ id: 'sw-new', orgName: 'Globex' }), ...listRows];
      await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
      expect(screen.getByTestId('sweep-row-sw-new')).toBeInTheDocument();
      expect(screen.getByTestId('sweep-cancel-dialog')).toHaveTextContent('EICAR set · Acme');
      fireEvent.click(screen.getByTestId('sweep-cancel-confirm'));
      await settle();
      expect(posts().map(([url]) => url)).toEqual(['/security/sweeps/sw-1/cancel']);
    });

    it('is not offered to a person who may not run commands on devices', async () => {
      signIn('read');
      listRows = [sweep({ progress: progress({ queued: 1, failed: 1, ruleSetChanged: 1 }) })];
      const { unmount } = await renderPanel();
      expect(screen.getByTestId('sweep-row-sw-1')).toBeInTheDocument();
      expect(screen.queryByTestId('sweep-cancel-sw-1')).toBeNull();
      expect(screen.queryByTestId('sweep-resweep-sw-1')).toBeNull();
      unmount();
      await renderPanel('grp-1');
      expect(screen.queryByTestId('sweep-group-cancel-all')).toBeNull();
    });
  });

  describe('more sweeps than one page', () => {
    const many = (count: number) => Array.from({ length: count }, (_, i) => sweep({ id: `sw-${i + 1}`, state: 'completed' }));

    it('says how many there are, and leads to the older ones and back', async () => {
      listRows = many(60);
      await renderPanel();
      expect(screen.getByTestId('sweeps-pager-range')).toHaveTextContent('1–50 of 60');
      expect(screen.queryByTestId('sweep-row-sw-60')).toBeNull();
      fireEvent.click(screen.getByTestId('sweeps-pager-next'));
      await settle();
      expect(screen.getByTestId('sweep-row-sw-60')).toBeInTheDocument();
      expect(screen.queryByTestId('sweep-row-sw-1')).toBeNull();
      expect(window.location.hash).toContain('sweeps.page=2');
      fireEvent.click(screen.getByTestId('sweeps-pager-first'));
      await settle();
      expect(screen.getByTestId('sweep-row-sw-1')).toBeInTheDocument();
      expect(window.location.hash).not.toContain('sweeps.page');
    });

    it('opens on the page of its address, and a page that is gone leads to the last one', async () => {
      listRows = many(60);
      window.location.hash = '#sweeps&sweeps.page=9';
      const entries = window.history.length;
      await renderPanel();
      // No entry for the page that is gone: Back would only lead here again.
      expect(window.history.length).toBe(entries);
      expect(screen.getByTestId('sweep-row-sw-60')).toBeInTheDocument();
      expect(screen.queryByTestId('sweeps-empty')).toBeNull();
      expect(window.location.hash).toBe('#sweeps&sweeps.page=2');
    });

    it('a page that cannot be read shows no rows of the other page, and the way back stays', async () => {
      listRows = many(60);
      await renderPanel();
      fetchWithAuth.mockImplementation(async () => json(500, { error: 'boom' }));
      fireEvent.click(screen.getByTestId('sweeps-pager-next'));
      await settle();
      expect(screen.getByTestId('sweeps-retry')).toBeInTheDocument();
      expect(screen.queryByTestId('sweep-row-sw-1')).toBeNull();
      route();
      fireEvent.click(screen.getByTestId('sweeps-pager-prev'));
      await settle();
      expect(screen.getByTestId('sweep-row-sw-1')).toBeInTheDocument();
    });

    it('never shows the rows of the list as those of a group', async () => {
      const { rerender } = await renderPanel();
      expect(screen.getByTestId('sweep-row-sw-1')).toBeInTheDocument();
      fetchWithAuth.mockImplementation(() => new Promise(() => {}));
      rerender(<SweepsPanel group="grp-1" onSelectGroup={vi.fn()} />);
      await settle();
      expect(screen.queryByTestId('sweep-row-sw-1')).toBeNull();
    });
  });

  it('writes out why devices were skipped, with the number for each reason', async () => {
    listRows = [sweep({ skipped: { agent_too_old: 2, busy_same_sweep: 1, rule_set_not_eligible: 0 } })];
    await renderPanel();
    const cell = screen.getByTestId('sweep-skipped-sw-1');
    expect(cell).toHaveTextContent('3');
    expect(cell).toHaveTextContent('2 devices with an agent that is too old');
    expect(cell).toHaveTextContent('1 device already running this sweep');
    expect(cell).not.toHaveTextContent('do not apply');
    expect(cell).not.toHaveTextContent('agent_too_old');
    expect(cell).not.toHaveAttribute('title');
  });

  it('links each rule set to its editor, and leaves one that cannot be opened as text', async () => {
    listRows = [sweep({ ruleSets: [{ id: 'set-1', name: 'EICAR set', version: 1 }, { id: 'set-gone', name: null, version: 4 }] })];
    await renderPanel();
    const link = screen.getByRole('link', { name: 'EICAR set' });
    const [path, hash] = link.getAttribute('href')!.split('#');
    expect(path).toBe('/security/detection-rules');
    expect(parseDetectionRulesHash(hash!)).toEqual({ setId: 'set-1', tab: 'rules' });
    expect(screen.getByTestId('sweep-row-sw-1')).toHaveTextContent('set-gone');
    expect(screen.queryByRole('link', { name: /set-gone/ })).toBeNull();
  });
});
