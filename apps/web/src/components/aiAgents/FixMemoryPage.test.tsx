import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import FixMemoryPage from './FixMemoryPage';
import { fetchWithAuth } from '../../stores/auth';
import { orgSwitchKeptHash } from '@/lib/orgSwitch';
import { useOrgStore, type Organization } from '../../stores/orgStore';

const ALL = [{ resource: '*', action: '*' }];
const authState = vi.hoisted(() => ({ canManagePartnerWide: true as boolean | undefined, permissions: undefined as Array<{ resource: string; action: string }> | undefined }));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: (sel: (s: unknown) => unknown) => sel({ user: { canManagePartnerWide: authState.canManagePartnerWide, permissions: authState.permissions } }),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
const f = vi.mocked(fetchWithAuth);
const json = (body: unknown, ok = true, status = 200) => ({ ok, status, json: async () => body }) as unknown as Response;

const row = { id: 'm-1', scope: 'all_clients', orgId: null, fixKind: 'builtin_action', label: 'Restart service', osType: 'windows', attempts: 8, verified: 7, failed: 1, recurred: 0, successRate: 0.875, status: 'active', stale: false, lastVerifiedAt: '2026-11-01T00:00:00Z', condition: 'rule:service_stopped', signatureKeyPrefix: 'abcdef01' };
const orgRow = { ...row, id: 'm-2', scope: 'this_client', orgId: 'org-1', label: 'Clear cache', condition: null };

// jsdom has no layout: without a width the tab strip puts its tabs behind "More".
Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, value: 1000 });

describe('FixMemoryPage', () => {
  beforeEach(() => { f.mockReset(); window.location.hash = ''; authState.canManagePartnerWide = true; authState.permissions = ALL; });

  it('lists entries with track record, scope and signature', async () => {
    f.mockResolvedValue(json({ data: [row, orgRow], total: 2 }));
    render(<FixMemoryPage />);
    const r = await screen.findByTestId('fix-memory-row-m-1');
    expect(within(r).getByText('Restart service')).toBeTruthy();
    expect(within(r).getByText('7/8')).toBeTruthy();
    expect(within(r).getByText('All clients')).toBeTruthy();
    expect(within(r).getByText('rule:service_stopped')).toBeTruthy();
    expect(within(screen.getByTestId('fix-memory-row-m-2')).getByText('Signature abcdef01')).toBeTruthy();
  });

  it('filters by OS and condition through the query string', async () => {
    f.mockResolvedValue(json({ data: [], total: 0 }));
    render(<FixMemoryPage />);
    fireEvent.change(await screen.findByTestId('fix-memory-filter-os'), { target: { value: 'linux' } });
    fireEvent.change(screen.getByTestId('fix-memory-filter-condition'), { target: { value: 'disk' } });
    await waitFor(() => expect(f).toHaveBeenLastCalledWith(expect.stringMatching(/^\/fix-memory\?.*osType=linux.*condition=disk/)));
  });

  it('Retire goes through runAction and marks the row retired', async () => {
    f.mockImplementation(async (url, init) => {
      if (String(url) === '/fix-memory/m-1/retire' && init?.method === 'POST') return json({ data: { id: 'm-1', status: 'retired', changed: true } });
      return json({ data: [row], total: 1 });
    });
    render(<FixMemoryPage />);
    fireEvent.click(await screen.findByTestId('fix-memory-retire-m-1'));
    fireEvent.click(await screen.findByTestId('fix-memory-retire-confirm'));
    await waitFor(() => expect(within(screen.getByTestId('fix-memory-row-m-1')).getByText('Retired')).toBeTruthy());
    expect(screen.queryByTestId('fix-memory-retire-m-1')).toBeNull();
  });

  it('does not offer Retire on an all-clients row without partner-wide rights, but does for a client row', async () => {
    authState.canManagePartnerWide = false;
    f.mockResolvedValue(json({ data: [row, orgRow], total: 2 }));
    render(<FixMemoryPage />);
    await screen.findByTestId('fix-memory-row-m-1');
    expect(screen.queryByTestId('fix-memory-retire-m-1')).toBeNull();
    expect(screen.getByTestId('fix-memory-retire-m-2')).toBeTruthy();
  });

  const may = (...grants: string[]) => {
    authState.permissions = grants.map((g) => ({ resource: g.split(':')[0]!, action: g.split(':')[1]! }));
  };

  it('offers Retire for a fix only to a person who may change AI agents', async () => {
    may('ai_agents:read', 'devices:read');
    f.mockResolvedValue(json({ data: [row, orgRow], total: 2 }));
    const { unmount } = render(<FixMemoryPage />);
    await screen.findByTestId('fix-memory-row-m-1');
    expect(screen.queryByTestId('fix-memory-retire-m-1')).toBeNull();
    expect(screen.queryByTestId('fix-memory-retire-m-2')).toBeNull();
    unmount();
    may('ai_agents:read', 'ai_agents:write');
    render(<FixMemoryPage />);
    expect(await screen.findByTestId('fix-memory-retire-m-2')).toBeTruthy();
  });

  it('shows the steps only to a person who may read devices, and never asks for them otherwise', async () => {
    may('ai_agents:read');
    window.location.hash = '#steps';
    f.mockResolvedValue(json({ data: [row], total: 1 }));
    render(<FixMemoryPage />);
    expect(await screen.findByTestId('fix-memory-row-m-1')).toBeTruthy();
    expect(screen.queryByTestId('fix-memory-tab-steps')).toBeNull();
    expect(f.mock.calls.every(([url]) => !String(url).includes('instructions'))).toBe(true);
  });

  it('opens on the steps for a person who may read devices but not AI agents', async () => {
    may('devices:read');
    f.mockResolvedValue(json({ data: [] }));
    render(<FixMemoryPage />);
    expect(await screen.findByTestId('fix-steps-empty')).toBeTruthy();
    expect(screen.queryByTestId('fix-memory-tab-fixes')).toBeNull();
    expect(f.mock.calls.every(([url]) => url === '/fix-memory/instructions')).toBe(true);
  });

  it('offers Retire for steps only to a person who may change scripts for every client', async () => {
    window.location.hash = '#steps';
    f.mockResolvedValue(json({ data: [{ id: 'fi-1', title: 'Clear print queue', steps: ['a'], osType: null, reviewedAt: '2026-11-01T00:00:00Z' }] }));
    may('devices:read', 'ai_agents:read', 'ai_agents:write');
    const { unmount } = render(<FixMemoryPage />);
    await screen.findByTestId('fix-steps-row-fi-1');
    expect(screen.queryByTestId('fix-steps-retire-fi-1')).toBeNull();
    unmount();
    may('devices:read', 'scripts:write');
    render(<FixMemoryPage />);
    expect(await screen.findByTestId('fix-steps-retire-fi-1')).toBeTruthy();
  });

  it('a change of the organization keeps the tab, the filters and the search', async () => {
    window.location.hash = '#steps&q=disk&status=demoted';
    f.mockResolvedValue(json({ data: [] }));
    const { unmount } = render(<FixMemoryPage />);
    await screen.findByTestId('fix-steps-empty');
    expect(orgSwitchKeptHash()).toBe('steps&q=disk&status=demoted');
    unmount();
    expect(orgSwitchKeptHash()).toBeNull();
  });

  it('an empty list says so (never a blank table)', async () => {
    f.mockResolvedValue(json({ data: [], total: 0 }));
    render(<FixMemoryPage />);
    expect(await screen.findByTestId('fix-memory-empty')).toBeTruthy();
  });

  it('a failed load shows an error with retry', async () => {
    f.mockResolvedValueOnce(json({ error: 'boom' }, false, 500));
    f.mockResolvedValue(json({ data: [row], total: 1 }));
    render(<FixMemoryPage />);
    fireEvent.click(await screen.findByTestId('fix-memory-retry'));
    expect(await screen.findByTestId('fix-memory-row-m-1')).toBeTruthy();
  });

  it('the Reviewed steps tab is hash-addressed and retires steps', async () => {
    window.location.hash = '#steps';
    f.mockImplementation(async (url, init) => {
      if (String(url) === '/fix-memory/instructions/fi-1/retire' && init?.method === 'POST') return json({ data: { id: 'fi-1', retired: true } });
      return json({ data: [{ id: 'fi-1', title: 'Clear print queue', steps: ['a'], osType: null, reviewedAt: '2026-11-01T00:00:00Z' }] });
    });
    render(<FixMemoryPage />);
    expect(await screen.findByTestId('fix-steps-row-fi-1')).toBeTruthy();
    fireEvent.click(screen.getByTestId('fix-steps-retire-fi-1'));
    fireEvent.click(await screen.findByTestId('fix-memory-retire-confirm'));
    await waitFor(() => expect(screen.queryByTestId('fix-steps-row-fi-1')).toBeNull());
  });

  it('a failed Load more keeps the loaded rows and tries again from there', async () => {
    let fail = true;
    f.mockImplementation(async (url) => {
      if (String(url).includes('offset=0')) return json({ data: [row], total: 2 });
      if (fail) return json({ error: 'boom' }, false, 500);
      return json({ data: [orgRow], total: 2 });
    });
    render(<FixMemoryPage />);
    fireEvent.click(await screen.findByTestId('fix-memory-load-more'));
    const retry = await screen.findByTestId('fix-memory-more-retry');
    expect(screen.getByTestId('fix-memory-row-m-1')).toBeTruthy();
    fail = false;
    fireEvent.click(retry);
    expect(await screen.findByTestId('fix-memory-row-m-2')).toBeTruthy();
    expect(screen.getByTestId('fix-memory-row-m-1')).toBeTruthy();
    expect(f).toHaveBeenLastCalledWith(expect.stringContaining('offset=1'));
    expect(screen.queryByTestId('fix-memory-more-error')).toBeNull();
  });

  it('says when the reviewed steps stop at the newest ones, and only then', async () => {
    window.location.hash = '#steps';
    const steps = [{ id: 'fi-1', title: 'Clear print queue', steps: ['a'], osType: null, reviewedAt: '2026-11-01T00:00:00Z' }];
    f.mockResolvedValue(json({ data: steps, truncated: true }));
    const { unmount } = render(<FixMemoryPage />);
    expect((await screen.findByTestId('fix-steps-truncated')).textContent).toContain('newest');
    unmount();
    f.mockResolvedValue(json({ data: steps, truncated: false }));
    render(<FixMemoryPage />);
    await screen.findByTestId('fix-steps-row-fi-1');
    expect(screen.queryByTestId('fix-steps-truncated')).toBeNull();
  });

  it('asks about steps, not about a fix, when steps are retired', async () => {
    window.location.hash = '#steps';
    f.mockResolvedValue(json({ data: [{ id: 'fi-1', title: 'Clear print queue', steps: ['a'], osType: null, reviewedAt: '2026-11-01T00:00:00Z' }] }));
    render(<FixMemoryPage />);
    fireEvent.click(await screen.findByTestId('fix-steps-retire-fi-1'));
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toContain('Retire these steps?');
    expect(dialog.textContent).not.toMatch(/fix/i);
  });

  it('links a fix to its script when the script was sent, and leaves the rest as text', async () => {
    f.mockResolvedValue(json({ data: [{ ...row, fixKind: 'script', label: 'Restart spooler', scriptId: 's-1' }, orgRow], total: 2 }));
    render(<FixMemoryPage />);
    const r = await screen.findByTestId('fix-memory-row-m-1');
    expect(within(r).getByRole('link', { name: 'Restart spooler' }).getAttribute('href')).toBe('/scripts/s-1');
    expect(within(screen.getByTestId('fix-memory-row-m-2')).queryByRole('link')).toBeNull();
  });

  it('its tabs are the shared strip: the arrow keys move between them', async () => {
    f.mockResolvedValue(json({ data: [], total: 0 }));
    render(<FixMemoryPage />);
    await screen.findByTestId('fix-memory-empty');
    fireEvent.keyDown(screen.getByTestId('fix-memory-tab-fixes'), { key: 'ArrowRight' });
    expect(screen.getByTestId('fix-memory-tab-steps')).toHaveAttribute('aria-selected', 'true');
    const panel = screen.getByRole('tabpanel');
    expect(panel).toHaveAttribute('aria-labelledby', 'fix-memory-tab-steps');
    expect(screen.getByTestId('fix-memory-tab-steps')).toHaveAttribute('aria-controls', panel.id);
  });

  it('keeps the filters and the search in the address, also behind the other tab', async () => {
    f.mockResolvedValue(json({ data: [row], total: 1 }));
    render(<FixMemoryPage />);
    await screen.findByTestId('fix-memory-row-m-1');
    fireEvent.change(screen.getByTestId('fix-memory-filter-status'), { target: { value: 'demoted' } });
    fireEvent.change(screen.getByTestId('fix-memory-filter-condition'), { target: { value: 'disk' } });
    await waitFor(() => expect(window.location.hash).toBe('#q=disk&status=demoted'));
    fireEvent.click(screen.getByTestId('fix-memory-tab-steps'));
    expect(window.location.hash).toBe('#steps&q=disk&status=demoted');
    fireEvent.click(screen.getByTestId('fix-memory-tab-fixes'));
    expect(window.location.hash).toBe('#q=disk&status=demoted');
    expect(screen.getByTestId('fix-memory-filter-status')).toHaveValue('demoted');
  });

  it('a shared link opens with its filters, and never asks for the unfiltered list first', async () => {
    window.location.hash = '#osType=linux&scope=this_client&q=disk';
    f.mockResolvedValue(json({ data: [orgRow], total: 1 }));
    render(<FixMemoryPage />);
    await screen.findByTestId('fix-memory-row-m-2');
    expect(screen.getByTestId('fix-memory-filter-os')).toHaveValue('linux');
    expect(screen.getByTestId('fix-memory-filter-scope')).toHaveValue('this_client');
    expect(screen.getByTestId('fix-memory-filter-condition')).toHaveValue('disk');
    expect(f.mock.calls.map(([url]) => String(url))).toEqual([
      '/fix-memory?osType=linux&scope=this_client&condition=disk&limit=50&offset=0',
    ]);
  });

  it('says that nothing matches the filters, not that no fix is remembered, and clears them', async () => {
    window.location.hash = '#status=demoted';
    f.mockImplementation(async (url) => (String(url).includes('status=') ? json({ data: [], total: 0 }) : json({ data: [row], total: 1 })));
    render(<FixMemoryPage />);
    expect(await screen.findByTestId('fix-memory-no-match')).toHaveTextContent('No fixes match');
    expect(screen.queryByTestId('fix-memory-empty')).toBeNull();
    fireEvent.click(screen.getByTestId('fix-memory-no-match-clear-filters'));
    expect(await screen.findByTestId('fix-memory-row-m-1')).toBeTruthy();
    expect(window.location.hash).toBe('');
  });

  it('names and links the organization of a fix that is for one client only', async () => {
    useOrgStore.setState({ organizations: [{ id: 'org-1', name: 'Example Dental' } as Organization] });
    f.mockResolvedValue(json({ data: [row, orgRow], total: 2 }));
    render(<FixMemoryPage />);
    const link = within(await screen.findByTestId('fix-memory-row-m-2')).getByRole('link', { name: 'Example Dental' });
    expect(link).toHaveAttribute('href', '/organizations/org-1');
    // A long name is cut, not the last columns; the whole of it is the title.
    expect(link.closest('[title="Example Dental"]')).toHaveClass('max-w-48');
    expect(within(screen.getByTestId('fix-memory-row-m-1')).queryByTestId('org-record-link')).toBeNull();
  });

  it('writes operating systems by their names', async () => {
    f.mockResolvedValue(json({ data: [{ ...row, osType: 'macos' }], total: 1 }));
    const { unmount } = render(<FixMemoryPage />);
    expect(within(await screen.findByTestId('fix-memory-row-m-1')).getByText('macOS')).toBeTruthy();
    unmount();
    window.location.hash = '#steps';
    f.mockResolvedValue(json({ data: [{ id: 'fi-1', title: 'Clear print queue', steps: ['a'], osType: 'macos', reviewedAt: '2026-11-01T00:00:00Z' }] }));
    render(<FixMemoryPage />);
    expect(await screen.findByTestId('fix-steps-row-fi-1')).toHaveTextContent('macOS');
  });

  describe('sorting', () => {
    const shown = () => screen.getAllByTestId(/^fix-memory-row-/).map((r) => r.getAttribute('data-testid')!.replace('fix-memory-row-', ''));
    const fix = (id: string, over: Partial<typeof row>) => ({ ...row, id, ...over });
    /** Answers as the route does: a slice by limit and offset, newest check first. */
    const serve = (all: Array<ReturnType<typeof fix>>) => f.mockImplementation(async (url) => {
      const q = new URL(String(url), 'http://x').searchParams;
      const offset = Number(q.get('offset'));
      return json({ data: all.slice(offset, offset + Number(q.get('limit'))), total: all.length });
    });

    it('brings the fixes that fail most to the top, those beyond the first page too', async () => {
      const many = Array.from({ length: 120 }, (_, i) => fix(`ok-${i}`, { label: `Fix ${i}`, successRate: 0.9, attempts: 10 }));
      serve([...many, fix('few', { successRate: 0, attempts: 2 }), fix('worst', { successRate: 0, attempts: 30 })]);
      render(<FixMemoryPage />);
      await screen.findByTestId('fix-memory-row-ok-0');
      expect(screen.queryByTestId('fix-memory-row-worst')).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Sort by Success rate' }));
      await waitFor(() => expect(shown().slice(0, 3)).toEqual(['worst', 'few', 'ok-0']));
      expect(shown()).toHaveLength(122);
      expect(screen.queryByTestId('fix-memory-load-more')).toBeNull();
      expect(screen.getByRole('columnheader', { name: /Success rate/ })).toHaveAttribute('aria-sort', 'ascending');
      expect(window.location.hash).toBe('#sort=rate.asc');
    });

    it('turns the order round without another request, and sorts by name and by last check', async () => {
      serve([
        fix('b', { label: 'beta', successRate: 0.5, lastVerifiedAt: '2026-11-03T00:00:00Z' }),
        fix('a', { label: 'Alpha', successRate: 0.1, lastVerifiedAt: null as never }),
        fix('c', { label: 'Gamma', successRate: 0.9, lastVerifiedAt: '2026-11-01T00:00:00Z' }),
      ]);
      render(<FixMemoryPage />);
      await screen.findByTestId('fix-memory-row-a');
      fireEvent.click(screen.getByTestId('fix-memory-sort-rate'));
      await waitFor(() => expect(shown()).toEqual(['a', 'b', 'c']));
      const asked = f.mock.calls.length;
      fireEvent.click(screen.getByTestId('fix-memory-sort-rate'));
      expect(shown()).toEqual(['c', 'b', 'a']);
      fireEvent.click(screen.getByTestId('fix-memory-sort-fix'));
      expect(shown()).toEqual(['a', 'b', 'c']);
      fireEvent.click(screen.getByTestId('fix-memory-sort-verified'));
      // A fix that was never checked stands last in both directions.
      expect(shown()).toEqual(['b', 'c', 'a']);
      fireEvent.click(screen.getByTestId('fix-memory-sort-verified'));
      expect(shown()).toEqual(['c', 'b', 'a']);
      expect(f.mock.calls.length).toBe(asked);
    });

    it('a shared link opens sorted, with its filter, and a change of the organization keeps the order', async () => {
      window.location.hash = '#status=active&sort=rate.asc';
      serve([fix('good', { successRate: 1 }), fix('bad', { successRate: 0.2 })]);
      render(<FixMemoryPage />);
      await waitFor(() => expect(shown()).toEqual(['bad', 'good']));
      expect(f.mock.calls.map(([url]) => String(url))).toEqual(['/fix-memory?status=active&limit=100&offset=0']);
      fireEvent.change(screen.getByTestId('fix-memory-filter-os'), { target: { value: 'linux' } });
      await waitFor(() => expect(f).toHaveBeenLastCalledWith('/fix-memory?osType=linux&status=active&limit=100&offset=0'));
      expect(new URLSearchParams(orgSwitchKeptHash()!).get('sort')).toBe('rate.asc');
    });

    it('takes no column from the address that cannot be sorted', async () => {
      window.location.hash = '#sort=scope.asc';
      serve([fix('good', { successRate: 1 }), fix('bad', { successRate: 0.2 })]);
      render(<FixMemoryPage />);
      await screen.findByTestId('fix-memory-row-bad');
      expect(shown()).toEqual(['good', 'bad']);
      expect(f.mock.calls.map(([url]) => String(url))).toEqual(['/fix-memory?limit=50&offset=0']);
    });

    it('says it when there are more fixes than it sorted', async () => {
      window.location.hash = '#sort=rate.asc';
      serve(Array.from({ length: 2100 }, (_, i) => fix(`x-${i}`, {})));
      render(<FixMemoryPage />);
      expect(await screen.findByTestId('fix-memory-sort-partial', undefined, { timeout: 5000 }))
        .toHaveTextContent('Only 2,000 of 2,100 fixes were read and sorted. Filter the list to sort the rest.');
      // It would put unsorted rows below sorted ones.
      expect(screen.queryByTestId('fix-memory-load-more')).toBeNull();
    }, 15000);

    it('says it when the list changed while it was read, and reads it again on demand', async () => {
      window.location.hash = '#sort=rate.asc';
      let total = 3;
      f.mockImplementation(async () => json({ data: [fix('one', {})], total: total-- > 1 ? 3 : 1 }));
      render(<FixMemoryPage />);
      expect(await screen.findByTestId('fix-memory-sort-changed')).toHaveTextContent('changed while it was read');
      f.mockImplementation(async () => json({ data: [fix('one', {})], total: 1 }));
      fireEvent.click(screen.getByTestId('fix-memory-sort-changed-retry'));
      await waitFor(() => expect(screen.queryByTestId('fix-memory-sort-changed')).toBeNull());
      expect(shown()).toEqual(['one']);
    });

    it('says that the fixes are being read, and drops an answer for filters no longer chosen', async () => {
      window.location.hash = '#sort=rate.asc';
      let late: (r: Response) => void = () => {};
      f.mockImplementation((url) => (String(url).includes('osType')
        ? Promise.resolve(json({ data: [fix('linux', {})], total: 1 }))
        : new Promise((resolve) => { late = resolve; })));
      render(<FixMemoryPage />);
      expect(await screen.findByTestId('fix-memory-sort-reading')).toHaveTextContent('Reading all fixes to sort them');
      fireEvent.change(screen.getByTestId('fix-memory-filter-os'), { target: { value: 'linux' } });
      await screen.findByTestId('fix-memory-row-linux');
      late(json({ data: [fix('old', {})], total: 1 }));
      await new Promise((resolve) => { setTimeout(resolve, 20); });
      expect(shown()).toEqual(['linux']);
      expect(screen.queryByTestId('fix-memory-sort-reading')).toBeNull();
    });

    it('a fix retired while the list is read stays retired when the answer comes', async () => {
      const first = [fix('m-1', {}), fix('m-2', { successRate: 0.1 })];
      let answer: (r: Response) => void = () => {};
      f.mockImplementation((url, init) => {
        if (init?.method === 'POST') return Promise.resolve(json({ data: { id: 'm-1', status: 'retired', changed: true } }));
        if (String(url).includes('limit=100')) return new Promise((resolve) => { answer = resolve; });
        return Promise.resolve(json({ data: first, total: 2 }));
      });
      render(<FixMemoryPage />);
      await screen.findByTestId('fix-memory-row-m-1');
      fireEvent.click(screen.getByTestId('fix-memory-sort-rate'));
      fireEvent.click(screen.getByTestId('fix-memory-retire-m-1'));
      fireEvent.click(await screen.findByTestId('fix-memory-retire-confirm'));
      await waitFor(() => expect(screen.getByTestId('fix-memory-status-m-1')).toHaveTextContent('Retired'));
      // Read before the fix was retired.
      answer(json({ data: first, total: 2 }));
      await waitFor(() => expect(shown()).toEqual(['m-2', 'm-1']));
      expect(screen.getByTestId('fix-memory-status-m-1')).toHaveTextContent('Retired');
      expect(screen.queryByTestId('fix-memory-retire-m-1')).toBeNull();
    });

    it('a third press on a column ends the sorting', async () => {
      window.location.hash = '#sort=rate.desc';
      serve([fix('new', { successRate: 0.2 }), fix('old', { successRate: 0.9 })]);
      render(<FixMemoryPage />);
      await waitFor(() => expect(shown()).toEqual(['old', 'new']));
      fireEvent.click(screen.getByTestId('fix-memory-sort-rate'));
      await waitFor(() => expect(shown()).toEqual(['new', 'old']));
      expect(window.location.hash).toBe('');
      expect(f).toHaveBeenLastCalledWith('/fix-memory?limit=50&offset=0');
    });

    it('when the whole list cannot be read, it can still be shown without sorting', async () => {
      window.location.hash = '#sort=rate.asc';
      f.mockImplementation(async (url) => (String(url).includes('limit=100')
        ? json({ error: 'boom' }, false, 500)
        : json({ data: [row], total: 1 })));
      render(<FixMemoryPage />);
      fireEvent.click(await screen.findByRole('button', { name: 'Show without sorting' }));
      expect(await screen.findByTestId('fix-memory-row-m-1')).toBeTruthy();
      expect(window.location.hash).toBe('');
    });

    it('stops reading when the page is left', async () => {
      window.location.hash = '#sort=rate.asc';
      const held: Array<() => void> = [];
      const all = Array.from({ length: 1000 }, (_, i) => fix(`x-${i}`, {}));
      f.mockImplementation((url) => {
        const q = new URL(String(url), 'http://x').searchParams;
        const offset = Number(q.get('offset'));
        const limit = Number(q.get('limit'));
        const answer = json({ data: all.slice(offset, offset + limit), total: all.length });
        // The ends of the pages, read once more after the walk.
        return limit === 1 ? new Promise((resolve) => { held.push(() => resolve(answer)); }) : Promise.resolve(answer);
      });
      const { unmount } = render(<FixMemoryPage />);
      await waitFor(() => expect(held.length).toBeGreaterThan(0));
      const asked = f.mock.calls.length;
      unmount();
      held.forEach((release) => release());
      await new Promise((resolve) => { setTimeout(resolve, 30); });
      expect(f.mock.calls.length).toBe(asked);
    });

    it('stops between two pages when the page is left', async () => {
      window.location.hash = '#sort=rate.asc';
      let answer: (r: Response) => void = () => {};
      f.mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
      const { unmount } = render(<FixMemoryPage />);
      await waitFor(() => expect(f).toHaveBeenCalledTimes(1));
      unmount();
      answer(json({ data: Array.from({ length: 100 }, (_, i) => fix(`x-${i}`, {})), total: 2000 }));
      await new Promise((resolve) => { setTimeout(resolve, 30); });
      expect(f).toHaveBeenCalledTimes(1);
    });

    it('shows the chosen direction while the fixes are read, so a second press is no surprise', async () => {
      const all = [fix('good', { successRate: 1 }), fix('bad', { successRate: 0.2 })];
      let answer: (r: Response) => void = () => {};
      f.mockImplementation((url) => (String(url).includes('limit=100')
        ? new Promise((resolve) => { answer = resolve; })
        : Promise.resolve(json({ data: all, total: 2 }))));
      render(<FixMemoryPage />);
      await screen.findByTestId('fix-memory-row-good');
      const header = () => screen.getByRole('columnheader', { name: /Success rate/ });
      fireEvent.click(screen.getByTestId('fix-memory-sort-rate'));
      expect(header()).toHaveAttribute('aria-sort', 'ascending');
      expect(screen.getByTestId('fix-memory-sort-reading')).toBeTruthy();
      fireEvent.click(screen.getByTestId('fix-memory-sort-rate'));
      expect(header()).toHaveAttribute('aria-sort', 'descending');
      answer(json({ data: [...all].reverse(), total: 2 }));
      await waitFor(() => expect(screen.queryByTestId('fix-memory-sort-reading')).toBeNull());
      expect(shown()).toEqual(['good', 'bad']);
    });

    it('a failed read for sorting keeps the rows in their order, and the next press reads again', async () => {
      const all = [fix('good', { successRate: 1 }), fix('bad', { successRate: 0.2 })];
      let refuse = true;
      f.mockImplementation(async (url) => (String(url).includes('limit=100') && refuse
        ? json({ error: 'slow down' }, false, 429)
        : json({ data: all, total: 2 })));
      render(<FixMemoryPage />);
      await screen.findByTestId('fix-memory-row-good');
      fireEvent.click(screen.getByTestId('fix-memory-sort-rate'));
      expect(await screen.findByTestId('fix-memory-error')).toHaveTextContent('The fixes could not all be read, so they are not sorted.');
      expect(shown()).toEqual(['good', 'bad']);
      // Not pressed: the rows do not stand in that order.
      expect(screen.getByRole('columnheader', { name: /Success rate/ })).toHaveAttribute('aria-sort', 'none');
      refuse = false;
      fireEvent.click(screen.getByTestId('fix-memory-sort-rate'));
      await waitFor(() => expect(shown()).toEqual(['bad', 'good']));
      expect(screen.queryByTestId('fix-memory-error')).toBeNull();
      expect(window.location.hash).toBe('#sort=rate.asc');
    });

    it('after a failed read, a press on another column reads for that one', async () => {
      const all = [fix('b', { label: 'beta', successRate: 0.1 }), fix('a', { label: 'Alpha' })];
      let refuse = true;
      f.mockImplementation(async (url) => (String(url).includes('limit=100') && refuse
        ? json({}, false, 429) : json({ data: all, total: 2 })));
      render(<FixMemoryPage />);
      await screen.findByTestId('fix-memory-row-a');
      fireEvent.click(screen.getByTestId('fix-memory-sort-rate'));
      await screen.findByTestId('fix-memory-error');
      refuse = false;
      fireEvent.click(screen.getByTestId('fix-memory-sort-fix'));
      await waitFor(() => expect(shown()).toEqual(['a', 'b']));
      expect(screen.queryByTestId('fix-memory-error')).toBeNull();
    });

    it('a failed read for other filters leaves no row of the filters before', async () => {
      window.location.hash = '#sort=rate.asc';
      f.mockImplementation(async (url) => (String(url).includes('osType')
        ? json({}, false, 500) : json({ data: [fix('win', {})], total: 1 })));
      render(<FixMemoryPage />);
      await screen.findByTestId('fix-memory-row-win');
      fireEvent.change(screen.getByTestId('fix-memory-filter-os'), { target: { value: 'linux' } });
      expect(await screen.findByTestId('fix-memory-error')).toHaveTextContent('Could not load fix memory.');
      expect(screen.queryByTestId('fix-memory-row-win')).toBeNull();
    });

    it('sorted again after the sorting was ended, the first page alone is not shown as the sorted list', async () => {
      const all = [fix('good', { successRate: 1 }), fix('bad', { successRate: 0.2 })];
      let hold = false;
      f.mockImplementation((url) => (String(url).includes('limit=100') && hold
        ? new Promise(() => {}) : Promise.resolve(json({ data: all, total: 2 }))));
      window.location.hash = '#sort=rate.desc';
      render(<FixMemoryPage />);
      await waitFor(() => expect(shown()).toEqual(['good', 'bad']));
      fireEvent.click(screen.getByTestId('fix-memory-sort-rate')); // off
      await waitFor(() => expect(f).toHaveBeenLastCalledWith('/fix-memory?limit=50&offset=0'));
      await new Promise((resolve) => { setTimeout(resolve, 10); });
      hold = true;
      fireEvent.click(screen.getByTestId('fix-memory-sort-rate')); // on, still reading
      expect(screen.getByTestId('fix-memory-sort-reading')).toBeTruthy();
      expect(shown()).toEqual(['good', 'bad']);
    });

    it('a fix retired while a filtered page is read stays retired too', async () => {
      let answer: (r: Response) => void = () => {};
      f.mockImplementation((url, init) => {
        if (init?.method === 'POST') return Promise.resolve(json({ data: { id: 'm-1', status: 'retired', changed: true } }));
        if (String(url).includes('osType')) return new Promise((resolve) => { answer = resolve; });
        return Promise.resolve(json({ data: [row], total: 1 }));
      });
      render(<FixMemoryPage />);
      await screen.findByTestId('fix-memory-row-m-1');
      fireEvent.change(screen.getByTestId('fix-memory-filter-os'), { target: { value: 'windows' } });
      fireEvent.click(screen.getByTestId('fix-memory-retire-m-1'));
      fireEvent.click(await screen.findByTestId('fix-memory-retire-confirm'));
      await waitFor(() => expect(screen.getByTestId('fix-memory-status-m-1')).toHaveTextContent('Retired'));
      answer(json({ data: [row, fix('m-9', {})], total: 2 }));
      await screen.findByTestId('fix-memory-row-m-9');
      expect(screen.getByTestId('fix-memory-status-m-1')).toHaveTextContent('Retired');
    });

    it('a failed read says so and tries again', async () => {
      window.location.hash = '#sort=rate.asc';
      f.mockResolvedValueOnce(json({ error: 'boom' }, false, 500));
      f.mockResolvedValue(json({ data: [row], total: 1 }));
      render(<FixMemoryPage />);
      fireEvent.click(await screen.findByTestId('fix-memory-retry'));
      expect(await screen.findByTestId('fix-memory-row-m-1')).toBeTruthy();
    });
  });
});
