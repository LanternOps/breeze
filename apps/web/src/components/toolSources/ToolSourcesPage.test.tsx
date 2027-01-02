/**
 * Tool catalog W01 PR C (#5216) — the list page.
 *
 * The behaviours worth pinning are the two failure-adjacent ones: a failed
 * LIST must say so rather than render as "you have no tool sources" (an empty
 * state is a claim about the tenant, not about the request), and creating a
 * source must land on its detail page — a freshly created source has a
 * discovery job queued and nothing to show in the list yet.
 */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const showToast = vi.hoisted(() => vi.fn());
vi.mock('../shared/Toast', () => ({ showToast }));
const navigateTo = vi.hoisted(() => vi.fn());
vi.mock('@/lib/navigation', () => ({ navigateTo }));
const api = vi.hoisted(() => ({
  listToolSources: vi.fn(),
  createToolSource: vi.fn(),
  updateToolSource: vi.fn(),
  deleteToolSource: vi.fn(),
  getToolSource: vi.fn(),
  discoverToolSource: vi.fn(),
}));
const viewer = vi.hoisted(() => ({ user: { canManagePartnerWide: true, permissions: [] as { resource: string; action: string }[] } }));
vi.mock('./api', () => api);
vi.mock('../../stores/auth', () => ({
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth: vi.fn(),
  useAuthStore: (selector: (s: typeof viewer) => unknown) => selector(viewer),
}));
vi.mock('../../stores/orgStore', () => ({
  useOrgStore: (selector: (s: { currentOrgId: string | null }) => unknown) => selector({ currentOrgId: 'org-1' }),
}));
vi.mock('../../hooks/useDefaultOwnerScope', () => ({
  useDefaultOwnerScope: () => ({ isPartnerScope: true, defaultOwnerScope: 'partner' }),
}));

import { ActionError } from '@/lib/runAction';
import ToolSourcesPage from './ToolSourcesPage';
import { leavingAsks } from '@/__tests__/leavingAsks';

function source(overrides: Record<string, unknown> = {}) {
  return {
    id: 's-1',
    orgId: null,
    partnerId: 'p-1',
    slug: 'hudu',
    name: 'Hudu',
    kind: 'mcp',
    endpointUrl: 'https://hudu.example.test/mcp',
    credentialOrigin: 'https://hudu.example.test',
    authKind: 'bearer',
    hasCredential: true,
    status: 'active',
    lastDiscoveredAt: '2026-10-16T00:00:00.000Z',
    lastError: null,
    rateLimitPerMinute: 120,
    toolCount: 4,
    enabledToolCount: 2,
    createdAt: '2026-10-16T00:00:00.000Z',
    updatedAt: '2026-10-16T00:00:00.000Z',
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  viewer.user = { canManagePartnerWide: true, permissions: [{ resource: 'tool_sources', action: 'write' }] };
  api.deleteToolSource.mockResolvedValue(undefined);
  api.getToolSource.mockImplementation(async (_f: unknown, id: string) =>
    (await api.listToolSources()).find((row: { id: string }) => row.id === id));
  api.discoverToolSource.mockResolvedValue({});
  api.listToolSources.mockResolvedValue([source()]);
  api.createToolSource.mockResolvedValue(source({ id: 's-new' }));
});

describe('ToolSourcesPage', () => {
  it('lists sources with their scope badge and enabled/total counts', async () => {
    render(<ToolSourcesPage />);
    await screen.findByTestId('tool-source-row-s-1');
    // ResponsiveTable renders the desktop table AND the mobile cards, so the
    // shared ScopeBadge id legitimately appears once per surface.
    expect(screen.getAllByTestId('scope-badge').length).toBeGreaterThan(0);
    expect(screen.getByTestId('tool-source-row-s-1').textContent).toContain('2');
    expect(screen.getByTestId('tool-source-row-s-1').textContent).toContain('4');
    expect(screen.queryByTestId('tool-sources-empty')).toBeNull();
  });

  it('shows the empty state only when the tenant genuinely has none', async () => {
    api.listToolSources.mockResolvedValue([]);
    render(<ToolSourcesPage />);
    expect(await screen.findByTestId('tool-sources-empty')).toBeTruthy();
    expect(screen.queryByTestId('tool-sources-error')).toBeNull();
  });

  it('a FAILED load says so instead of claiming the tenant has no sources', async () => {
    api.listToolSources.mockRejectedValue(new Error('network'));
    render(<ToolSourcesPage />);
    expect(await screen.findByTestId('tool-sources-error')).toBeTruthy();
    expect(screen.queryByTestId('tool-sources-empty')).toBeNull();
    expect(screen.queryByRole('table')).toBeNull();

    api.listToolSources.mockResolvedValue([source()]);
    await userEvent.setup().click(screen.getByTestId('tool-sources-error-retry'));
    expect((await screen.findAllByText('Hudu')).length).toBeGreaterThan(0);
    expect(screen.queryByTestId('tool-sources-error')).toBeNull();
  });

  it('says that access is missing when the list is refused', async () => {
    api.listToolSources.mockRejectedValue(new ActionError('HTTP 403', 403));
    render(<ToolSourcesPage />);
    expect(await screen.findByTestId('tool-sources-error')).toHaveTextContent('Access denied');
  });

  describe('the actions of a row', () => {
    const openMenu = async (user: ReturnType<typeof userEvent.setup>, id = 's-1') => {
      const row = await screen.findByTestId(`tool-source-row-${id}`);
      await user.click(within(row).getByRole('button'));
    };

    it('re-discovers the source of the row and says so', async () => {
      const user = userEvent.setup();
      render(<ToolSourcesPage />);
      await openMenu(user);
      await user.click(screen.getByRole('menuitem', { name: /Re-discover tools/ }));
      await waitFor(() => expect(api.discoverToolSource).toHaveBeenCalledTimes(1));
      expect(api.discoverToolSource.mock.calls[0]![1]).toBe('s-1');
      await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message: 'Discovery queued.' })));
    });

    it('warns, and claims no success, when the discovery could not be queued', async () => {
      api.discoverToolSource.mockResolvedValue({ warning: 'discovery_not_queued' });
      const user = userEvent.setup();
      render(<ToolSourcesPage />);
      await openMenu(user);
      await user.click(screen.getByRole('menuitem', { name: /Re-discover tools/ }));
      await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning', message: 'Discovery could not be queued. Try again.' })));
      expect(showToast).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
    });

    it('edits the source here, and the row shows what was saved', async () => {
      api.updateToolSource.mockResolvedValue(source({ name: 'Hudu EU', toolCount: 0, enabledToolCount: 0 }));
      const user = userEvent.setup();
      render(<ToolSourcesPage />);
      await openMenu(user);
      await user.click(screen.getByRole('menuitem', { name: 'Edit' }));
      expect(await screen.findByTestId('tool-source-name')).toHaveValue('Hudu');
      await user.type(screen.getByTestId('tool-source-name'), ' EU');
      await user.click(screen.getByTestId('tool-source-submit'));
      await waitFor(() => expect(screen.getByTestId('tool-source-row-s-1')).toHaveTextContent('Hudu EU'));
      expect(screen.getByTestId('tool-source-row-s-1')).toHaveTextContent('2 of 4 enabled');
      expect(screen.queryByTestId('tool-source-name')).toBeNull();
    });

    it('asks before it deletes, naming the source, and then takes its row away', async () => {
      api.listToolSources.mockResolvedValue([source(), source({ id: 's-2', name: 'Docs' })]);
      const user = userEvent.setup();
      render(<ToolSourcesPage />);
      await openMenu(user);
      await user.click(screen.getByRole('menuitem', { name: 'Delete' }));
      const dialog = await screen.findByTestId('tool-source-delete-dialog');
      expect(dialog).toHaveTextContent('Hudu');
      expect(api.deleteToolSource).not.toHaveBeenCalled();
      await user.click(screen.getByTestId('tool-source-delete-confirm'));
      await waitFor(() => expect(screen.queryByTestId('tool-source-row-s-1')).toBeNull());
      expect(api.deleteToolSource.mock.calls[0]![1]).toBe('s-1');
      expect(screen.getByTestId('tool-source-row-s-2')).toBeInTheDocument();
    });

    it('keeps the row when the deletion is refused', async () => {
      api.deleteToolSource.mockRejectedValue(new ActionError('HTTP 403', 403));
      const user = userEvent.setup();
      render(<ToolSourcesPage />);
      await openMenu(user);
      await user.click(screen.getByRole('menuitem', { name: 'Delete' }));
      await user.click(await screen.findByTestId('tool-source-delete-confirm'));
      await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
      expect(screen.getByTestId('tool-source-row-s-1')).toBeInTheDocument();
    });

    it('edits the source as it is now, not as the list read it', async () => {
      api.getToolSource.mockResolvedValue(source({ endpointUrl: 'https://hudu.example.test/newer' }));
      api.updateToolSource.mockResolvedValue(source({ name: 'Hudu EU', endpointUrl: 'https://hudu.example.test/newer' }));
      const user = userEvent.setup();
      render(<ToolSourcesPage />);
      await openMenu(user);
      await user.click(screen.getByRole('menuitem', { name: 'Edit' }));
      expect(await screen.findByTestId('tool-source-endpoint')).toHaveValue('https://hudu.example.test/newer');
      await user.type(screen.getByTestId('tool-source-name'), ' EU');
      await user.click(screen.getByTestId('tool-source-submit'));
      await waitFor(() => expect(api.updateToolSource).toHaveBeenCalledTimes(1));
      expect(api.updateToolSource.mock.calls[0]![2]).toEqual({ name: 'Hudu EU' });
    });

    it('says when the source to edit cannot be read, and reads it again', async () => {
      api.getToolSource.mockRejectedValueOnce(new ActionError('HTTP 500', 500));
      const user = userEvent.setup();
      render(<ToolSourcesPage />);
      await openMenu(user);
      await user.click(screen.getByRole('menuitem', { name: 'Edit' }));
      await user.click(await screen.findByTestId('tool-source-edit-error-retry'));
      expect(await screen.findByTestId('tool-source-name')).toHaveValue('Hudu');
    });

    it('takes out the row of a source that was deleted already, and says so', async () => {
      api.deleteToolSource.mockRejectedValue(new ActionError('Tool source not found', 404));
      const user = userEvent.setup();
      render(<ToolSourcesPage />);
      await openMenu(user);
      await user.click(screen.getByRole('menuitem', { name: 'Delete' }));
      await user.click(await screen.findByTestId('tool-source-delete-confirm'));
      await waitFor(() => expect(screen.queryByTestId('tool-source-row-s-1')).toBeNull());
      expect(screen.queryByTestId('tool-source-delete-dialog')).toBeNull();
      expect(showToast.mock.calls.map(([toast]) => toast.message)).toEqual(['This tool source had already been deleted.']);
    });

    it('the question stays open until the deletion has answered, and the next one is about the other source', async () => {
      api.listToolSources.mockResolvedValue([source(), source({ id: 's-2', name: 'Docs' })]);
      let release = () => {};
      api.deleteToolSource.mockReturnValue(new Promise<void>((resolve) => { release = resolve; }));
      const user = userEvent.setup();
      render(<ToolSourcesPage />);
      await openMenu(user);
      await user.click(screen.getByRole('menuitem', { name: 'Delete' }));
      await user.click(await screen.findByTestId('tool-source-delete-confirm'));
      await user.keyboard('{Escape}');
      expect(screen.getByTestId('tool-source-delete-dialog')).toBeInTheDocument();
      await act(async () => { release(); });
      await waitFor(() => expect(screen.queryByTestId('tool-source-delete-dialog')).toBeNull());
      await waitFor(() => expect(screen.queryByTestId('tool-source-row-s-1')).toBeNull());
      await openMenu(user, 's-2');
      await user.click(screen.getByRole('menuitem', { name: 'Delete' }));
      expect(await screen.findByTestId('tool-source-delete-confirm')).not.toHaveAttribute('aria-disabled', 'true');
      expect(screen.getByRole('heading', { name: /Docs/ })).toBeInTheDocument();
    });

    describe('while a discovery runs', () => {
      afterEach(() => vi.useRealTimers());
      const row = () => screen.getByTestId('tool-source-row-s-1');
      const reads = () => api.getToolSource.mock.calls.length;
      const saveEdit = async (field: string, value: string) => {
        fireEvent.click(within(row()).getByRole('button'));
        fireEvent.click(screen.getByRole('menuitem', { name: 'Edit' }));
        await act(() => vi.advanceTimersByTimeAsync(0));
        fireEvent.change(screen.getByTestId(field), { target: { value } });
        fireEvent.click(screen.getByTestId('tool-source-submit'));
        await act(() => vi.advanceTimersByTimeAsync(0));
      };
      const start = async () => {
        const page = render(<ToolSourcesPage />);
        await begin();
        return page;
      };
      const begin = async () => {
        const row = await screen.findByTestId('tool-source-row-s-1');
        fireEvent.click(within(row).getByRole('button'));
        const item = await screen.findByRole('menuitem', { name: /Re-discover tools/ });
        vi.useFakeTimers();
        fireEvent.click(item);
        await act(() => vi.advanceTimersByTimeAsync(0));
      };

      it('does not take a discovery that ended before it for its own end', async () => {
        const earlier = source({ lastDiscoveredAt: '2026-11-01T00:00:00.000Z' });
        api.getToolSource.mockResolvedValue(earlier);
        await start();
        await act(() => vi.advanceTimersByTimeAsync(3100));
        expect(row()).toHaveTextContent('Discovering tools…');
        api.getToolSource.mockResolvedValue({ ...earlier, toolCount: 9, lastDiscoveredAt: '2026-12-01T00:00:00.000Z' });
        await act(() => vi.advanceTimersByTimeAsync(3100));
        expect(row()).toHaveTextContent('2 of 9 enabled');
      });

      it('starts no discovery it could not follow, when the source cannot be read', async () => {
        api.getToolSource.mockRejectedValue(new ActionError('HTTP 500', 500));
        await start();
        expect(api.discoverToolSource).not.toHaveBeenCalled();
        expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
        expect(row()).not.toHaveTextContent('Discovering tools…');
      });

      it('follows the discovery that an edit starts, and does not take the edit for its end', async () => {
        const broken = source({ status: 'error', lastError: 'refused' });
        api.listToolSources.mockResolvedValue([broken]);
        render(<ToolSourcesPage />);
        await screen.findByTestId('tool-source-row-s-1');
        vi.useFakeTimers();
        const saved = { ...broken, endpointUrl: 'https://hudu.example.test/v2', updatedAt: '2026-11-01T00:00:00.000Z' };
        api.updateToolSource.mockResolvedValue(saved);
        await saveEdit('tool-source-endpoint', saved.endpointUrl);
        expect(row()).toHaveTextContent('Discovering tools…');
        api.getToolSource.mockResolvedValue(saved);
        await act(() => vi.advanceTimersByTimeAsync(3100));
        expect(row()).toHaveTextContent('Discovering tools…');
        api.getToolSource.mockResolvedValue({ ...saved, status: 'active', toolCount: 7, lastDiscoveredAt: '2026-12-01T00:00:00.000Z' });
        await act(() => vi.advanceTimersByTimeAsync(3100));
        expect(row()).toHaveTextContent('2 of 7 enabled');
        expect(row()).not.toHaveTextContent('Discovering tools…');
      });

      it('follows nothing after an edit that starts no discovery', async () => {
        render(<ToolSourcesPage />);
        await screen.findByTestId('tool-source-row-s-1');
        vi.useFakeTimers();
        api.updateToolSource.mockResolvedValue(source({ name: 'Hudu EU' }));
        await saveEdit('tool-source-name', 'Hudu EU');
        expect(row()).toHaveTextContent('Hudu EU');
        expect(row()).not.toHaveTextContent('Discovering tools…');
      });

      it('follows nothing when the discovery of an edit could not be queued', async () => {
        render(<ToolSourcesPage />);
        await screen.findByTestId('tool-source-row-s-1');
        vi.useFakeTimers();
        api.updateToolSource.mockResolvedValue(source({ endpointUrl: 'https://hudu.example.test/v2', warning: 'discovery_not_queued' }));
        await saveEdit('tool-source-endpoint', 'https://hudu.example.test/v2');
        expect(row()).not.toHaveTextContent('Discovering tools…');
      });

      it('a new name saved meanwhile is not the end of it, and stays', async () => {
        const broken = source({ status: 'error', lastError: 'refused' });
        api.listToolSources.mockResolvedValue([broken]);
        await start();
        const saved = { ...broken, name: 'Hudu EU', updatedAt: '2026-11-01T00:00:00.000Z' };
        api.updateToolSource.mockResolvedValue(saved);
        await saveEdit('tool-source-name', 'Hudu EU');
        api.getToolSource.mockResolvedValue(saved);
        await act(() => vi.advanceTimersByTimeAsync(3100));
        expect(row()).toHaveTextContent('Discovering tools…');
        expect(row()).toHaveTextContent('Hudu EU');
      });

      it('an answer from before a saved edit does not bring the old source back', async () => {
        const broken = source({ status: 'error', lastError: 'refused' });
        api.listToolSources.mockResolvedValue([broken]);
        await start();
        let release: (read: unknown) => void = () => {};
        api.getToolSource.mockReturnValueOnce(new Promise((resolve) => { release = resolve; }));
        await act(() => vi.advanceTimersByTimeAsync(3100));
        api.updateToolSource.mockResolvedValue({ ...broken, name: 'Hudu EU', updatedAt: '2026-11-01T00:00:00.000Z' });
        await saveEdit('tool-source-name', 'Hudu EU');
        await act(async () => { release(broken); });
        expect(row()).toHaveTextContent('Hudu EU');
        expect(row()).toHaveTextContent('Discovering tools…');
      });

      it('offers no second discovery', async () => {
        await start();
        fireEvent.click(within(row()).getByRole('button'));
        const item = screen.getByRole('menuitem', { name: /Re-discover tools/ });
        expect(item).toHaveAttribute('aria-disabled', 'true');
        fireEvent.click(item);
        await act(() => vi.advanceTimersByTimeAsync(0));
        expect(api.discoverToolSource).toHaveBeenCalledTimes(1);
      });

      it('reads no more once the page is left', async () => {
        const { unmount } = await start();
        await act(() => vi.advanceTimersByTimeAsync(3100));
        const before = reads();
        unmount();
        await vi.advanceTimersByTimeAsync(61000);
        expect(reads()).toBe(before);
        expect(showToast).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'info' }));
      });

      it('reads no more once the source is deleted', async () => {
        await start();
        fireEvent.click(within(row()).getByRole('button'));
        fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }));
        fireEvent.click(screen.getByTestId('tool-source-delete-confirm'));
        await act(() => vi.advanceTimersByTimeAsync(0));
        expect(screen.queryByTestId('tool-source-row-s-1')).toBeNull();
        const before = reads();
        await act(() => vi.advanceTimersByTimeAsync(61000));
        expect(reads()).toBe(before);
        expect(showToast).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'info' }));
      });

      it('says so on the row, and then shows what was found', async () => {
        await start();
        expect(screen.getByTestId('tool-source-row-s-1')).toHaveTextContent('Discovering tools…');
        api.getToolSource.mockResolvedValue(source({ toolCount: 9, enabledToolCount: 2, lastDiscoveredAt: '2026-12-01T00:00:00.000Z' }));
        await act(() => vi.advanceTimersByTimeAsync(3100));
        expect(screen.getByTestId('tool-source-row-s-1')).toHaveTextContent('2 of 9 enabled');
        expect(screen.getByTestId('tool-source-row-s-1')).not.toHaveTextContent('Discovering tools…');
      });

      it('says after a minute that it goes on', async () => {
        await start();
        await act(() => vi.advanceTimersByTimeAsync(61000));
        expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ message: 'Discovery is taking longer than a minute and goes on in the background.' }));
        expect(screen.getByTestId('tool-source-row-s-1')).not.toHaveTextContent('Discovering tools…');
      });
    });

    it('a save that answers late leaves the form of another source open', async () => {
      api.listToolSources.mockResolvedValue([source(), source({ id: 's-2', name: 'Docs' })]);
      let release: (saved: unknown) => void = () => {};
      api.updateToolSource.mockReturnValue(new Promise((resolve) => { release = resolve; }));
      const user = userEvent.setup();
      render(<ToolSourcesPage />);
      await openMenu(user);
      await user.click(screen.getByRole('menuitem', { name: 'Edit' }));
      await user.click(await screen.findByTestId('tool-source-submit'));
      await user.keyboard('{Escape}');
      await waitFor(() => expect(screen.queryByTestId('tool-source-name')).toBeNull());
      await openMenu(user, 's-2');
      await user.click(screen.getByRole('menuitem', { name: 'Edit' }));
      await user.type(await screen.findByTestId('tool-source-name'), ' new');
      await act(async () => { release(source()); });
      expect(screen.getByTestId('tool-source-name')).toHaveValue('Docs new');
    });

    it('offers them only to someone who may change the source', async () => {
      api.listToolSources.mockResolvedValue([source(), source({ id: 's-2', name: 'Docs', orgId: 'org-1', partnerId: null })]);
      viewer.user = { ...viewer.user, canManagePartnerWide: false };
      const { unmount } = render(<ToolSourcesPage />);
      expect(within(await screen.findByTestId('tool-source-row-s-1')).queryByRole('button')).toBeNull();
      expect(within(screen.getByTestId('tool-source-row-s-2')).getByRole('button')).toBeInTheDocument();
      unmount();
      viewer.user = { canManagePartnerWide: true, permissions: [{ resource: 'tool_sources', action: 'read' }] };
      render(<ToolSourcesPage />);
      expect(within(await screen.findByTestId('tool-source-row-s-2')).queryByRole('button')).toBeNull();
    });
  });

  describe('sorting and pages', () => {
    beforeEach(() => window.history.replaceState({}, '', '/settings/tool-sources'));
    const shown = () => screen.getAllByTestId(/^tool-source-row-/).map((row) => row.getAttribute('data-testid')!.replace('tool-source-row-', ''));

    it('sorts by every column', async () => {
      api.listToolSources.mockResolvedValue([
        source({ id: 'b', name: 'Bravo', kind: 'openapi', toolCount: 10, lastDiscoveredAt: null }),
        source({ id: 'a', name: 'Alpha', toolCount: 9, lastDiscoveredAt: '2026-10-16T00:00:00.000Z' }),
        source({ id: 'c', name: 'Charlie', toolCount: 1, lastDiscoveredAt: '2026-10-15T00:00:00.000Z' }),
      ]);
      render(<ToolSourcesPage />);
      fireEvent.click(await screen.findByTestId('tool-sources-sort-name'));
      expect(shown()).toEqual(['a', 'b', 'c']);
      expect(window.location.hash).toBe('#sort=name');
      fireEvent.click(screen.getByTestId('tool-sources-sort-tools'));
      expect(shown()).toEqual(['c', 'a', 'b']);
      fireEvent.click(screen.getByTestId('tool-sources-sort-discovered'));
      expect(shown()).toEqual(['c', 'a', 'b']);
      // The cards of a narrow page have no headers.
      fireEvent.change(screen.getByTestId('tool-sources-sort'), { target: { value: 'name:desc' } });
      expect(shown()).toEqual(['c', 'b', 'a']);
    });

    it('has pages', async () => {
      api.listToolSources.mockResolvedValue(Array.from({ length: 60 }, (_, i) => source({ id: `s${i}`, name: `Source ${i}` })));
      render(<ToolSourcesPage />);
      fireEvent.click(await screen.findByTestId('tool-sources-pager-next'));
      expect(shown()).toHaveLength(10);
    });
  });

  describe('an active source with a tool that is missing', () => {
    const note = { lastError: 'enabled tools removed by re-discovery: search' };

    it('has a mark beside "Active", in the table and on the card, that leads to the page that names it', async () => {
      api.listToolSources.mockResolvedValue([source(note), source({ id: 's-2', name: 'Docs' })]);
      render(<ToolSourcesPage />);
      await screen.findByTestId('tool-source-row-s-1');
      const marks = screen.getAllByRole('link', { name: 'Tool missing' });
      expect(marks).toHaveLength(2);
      for (const mark of marks) {
        expect(mark).toHaveAttribute('href', '/settings/tool-sources/s-1');
        expect(mark.parentElement).toHaveTextContent('Active');
      }
    });

    it.each(['error', 'disabled'])('is not said of a source in the state %s', async (status) => {
      api.listToolSources.mockResolvedValue([source({ ...note, status })]);
      render(<ToolSourcesPage />);
      await screen.findByTestId('tool-source-row-s-1');
      expect(screen.queryByText('Tool missing')).toBeNull();
    });
  });

  it('creating a source navigates to its detail page, where discovery becomes visible', async () => {
    const user = userEvent.setup();
    const asked: boolean[] = [];
    navigateTo.mockImplementation(async () => { asked.push(leavingAsks()); return 'soft'; });

    render(<ToolSourcesPage />);
    await screen.findByTestId('tool-source-row-s-1');
    await user.click(screen.getByTestId('tool-sources-add'));

    await user.type(screen.getByTestId('tool-source-name'), 'Hudu');
    await user.type(screen.getByTestId('tool-source-endpoint'), 'https://hudu.example.test/mcp');
    expect(leavingAsks()).toBe(true);
    await user.click(screen.getByTestId('tool-source-submit'));

    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/settings/tool-sources/s-new'));
    expect(asked).toEqual([false]);
  });
});

describe('New tool source, with something typed', () => {
  const ways: Array<[string, () => void]> = [
    ['Cancel', () => fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))],
    ['Escape', () => fireEvent.keyDown(screen.getByTestId('tool-source-name'), { key: 'Escape' })],
    ['a click beside the window', () => fireEvent.click(document.querySelector('.dialog-backdrop')!)],
  ];

  it.each(ways)('%s asks before the text is lost, and No keeps it', async (_way, close) => {
    render(<ToolSourcesPage />);
    await screen.findByTestId('tool-source-row-s-1');
    fireEvent.click(screen.getByTestId('tool-sources-add'));
    fireEvent.change(screen.getByTestId('tool-source-name'), { target: { value: 'Docs' } });
    close();
    const question = await screen.findByRole('dialog', { name: 'Discard unsaved changes?' });
    fireEvent.click(within(question).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByTestId('settings-discard-dialog')).toBeNull());
    expect(screen.getByTestId('tool-source-name')).toHaveValue('Docs');
    close();
    fireEvent.click(await screen.findByTestId('settings-discard-confirm'));
    await waitFor(() => expect(screen.queryByTestId('tool-source-name')).toBeNull());
  });

  it.each(ways)('%s closes at once when nothing was typed', async (_way, close) => {
    render(<ToolSourcesPage />);
    await screen.findByTestId('tool-source-row-s-1');
    fireEvent.click(screen.getByTestId('tool-sources-add'));
    close();
    await waitFor(() => expect(screen.queryByTestId('tool-source-name')).toBeNull());
    expect(screen.queryByTestId('settings-discard-dialog')).toBeNull();
  });
});

describe('Edit tool source from the list, with something typed', () => {
  const ways: Array<[string, () => void]> = [
    ['Cancel', () => fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))],
    ['Escape', () => fireEvent.keyDown(screen.getByTestId('tool-source-name'), { key: 'Escape' })],
    ['a click beside the window', () => fireEvent.click(document.querySelector('.dialog-backdrop')!)],
  ];

  it.each(ways)('%s asks before the text is lost, and No keeps it', async (_way, close) => {
    render(<ToolSourcesPage />);
    fireEvent.click(within(await screen.findByTestId('tool-source-row-s-1')).getByRole('button'));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Edit' }));
    await screen.findByTestId('tool-source-name');
    fireEvent.change(screen.getByTestId('tool-source-name'), { target: { value: 'Hudu EU' } });
    close();
    const question = await screen.findByRole('dialog', { name: 'Discard unsaved changes?' });
    fireEvent.click(within(question).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByTestId('settings-discard-dialog')).toBeNull());
    expect(screen.getByTestId('tool-source-name')).toHaveValue('Hudu EU');
    close();
    fireEvent.click(await screen.findByTestId('settings-discard-confirm'));
    await waitFor(() => expect(screen.queryByTestId('tool-source-name')).toBeNull());
  });

  it.each(ways)('%s closes at once when nothing was typed', async (_way, close) => {
    render(<ToolSourcesPage />);
    fireEvent.click(within(await screen.findByTestId('tool-source-row-s-1')).getByRole('button'));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Edit' }));
    await screen.findByTestId('tool-source-name');
    close();
    await waitFor(() => expect(screen.queryByTestId('tool-source-name')).toBeNull());
    expect(screen.queryByTestId('settings-discard-dialog')).toBeNull();
  });
});

it('a tool source that is being created keeps its window, and Cancel waits', async () => {
  api.createToolSource.mockReturnValue(new Promise(() => {}));
  render(<ToolSourcesPage />);
  await screen.findByTestId('tool-source-row-s-1');
  fireEvent.click(screen.getByTestId('tool-sources-add'));
  fireEvent.change(screen.getByTestId('tool-source-name'), { target: { value: 'Docs' } });
  fireEvent.change(screen.getByTestId('tool-source-endpoint'), { target: { value: 'https://docs.example.test/mcp' } });
  fireEvent.submit(screen.getByTestId('tool-source-form'));
  await waitFor(() => expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled());
  fireEvent.keyDown(screen.getByTestId('tool-source-name'), { key: 'Escape' });
  expect(screen.queryByTestId('settings-discard-dialog')).toBeNull();
  expect(screen.getByTestId('tool-source-name')).toHaveValue('Docs');
});
