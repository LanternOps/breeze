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
  api.getToolSource.mockResolvedValue(source());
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
      expect(screen.getByTestId('tool-source-name')).toHaveValue('Hudu');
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

    describe('while a discovery runs', () => {
      afterEach(() => vi.useRealTimers());
      const start = async () => {
        render(<ToolSourcesPage />);
        const row = await screen.findByTestId('tool-source-row-s-1');
        fireEvent.click(within(row).getByRole('button'));
        const item = await screen.findByRole('menuitem', { name: /Re-discover tools/ });
        vi.useFakeTimers();
        fireEvent.click(item);
        await act(() => vi.advanceTimersByTimeAsync(0));
      };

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
      await user.click(screen.getByTestId('tool-source-submit'));
      await user.keyboard('{Escape}');
      await waitFor(() => expect(screen.queryByTestId('tool-source-name')).toBeNull());
      await openMenu(user, 's-2');
      await user.click(screen.getByRole('menuitem', { name: 'Edit' }));
      await user.type(screen.getByTestId('tool-source-name'), ' new');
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

  it('creating a source navigates to its detail page, where discovery becomes visible', async () => {
    const user = userEvent.setup();
    const assign = vi.fn();
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { get href() { return ''; }, set href(v: string) { assign(v); } },
    });

    render(<ToolSourcesPage />);
    await screen.findByTestId('tool-source-row-s-1');
    await user.click(screen.getByTestId('tool-sources-add'));

    await user.type(screen.getByTestId('tool-source-name'), 'Hudu');
    await user.type(screen.getByTestId('tool-source-endpoint'), 'https://hudu.example.test/mcp');
    await user.click(screen.getByTestId('tool-source-submit'));

    await waitFor(() => expect(assign).toHaveBeenCalledWith('/settings/tool-sources/s-new'));
  });
});
