/**
 * Tool catalog W01 PR C (#5216) — the detail page's lifecycle actions.
 *
 * The one behaviour that cannot be inferred from the components below it:
 * discovery is an async BullMQ job, so queuing it and stopping there would
 * leave a stale tool list under a button that looks like it worked. The page
 * polls the source row until `lastDiscoveredAt` moves, bounded.
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
const api = vi.hoisted(() => ({
  getToolSource: vi.fn(),
  listSourceTools: vi.fn(),
  discoverToolSource: vi.fn(),
  deleteToolSource: vi.fn(),
  patchSourceTool: vi.fn(),
  bulkTools: vi.fn(),
  testSourceTool: vi.fn(),
  createToolSource: vi.fn(),
  updateToolSource: vi.fn(),
}));
vi.mock('./api', () => api);
const viewer = vi.hoisted(() => ({ user: { canManagePartnerWide: true, permissions: [] as Array<{ resource: string; action: string }> }, tokens: null }));
vi.mock('../../stores/auth', () => ({
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth: vi.fn(),
  useAuthStore: (selector: (s: typeof viewer) => unknown) => selector(viewer),
}));
vi.mock('../../stores/orgStore', () => ({
  useOrgStore: (selector: (s: { currentOrgId: string | null; organizations: unknown[] }) => unknown) =>
    selector({ currentOrgId: 'org-1', organizations: [] }),
}));
const navigateTo = vi.hoisted(() => vi.fn());
vi.mock('@/lib/navigation', () => ({ navigateTo }));
vi.mock('../../hooks/useDefaultOwnerScope', () => ({
  useDefaultOwnerScope: () => ({ isPartnerScope: true, defaultOwnerScope: 'partner' }),
}));

import { showToast } from '../shared/Toast';
import { ActionError } from '@/lib/runAction';
import ToolSourceDetail from './ToolSourceDetail';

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
    toolCount: 1,
    enabledToolCount: 0,
    createdAt: '2026-10-16T00:00:00.000Z',
    updatedAt: '2026-10-16T00:00:00.000Z',
    ...overrides,
  };
}

const WRITE = [{ resource: 'tool_sources', action: 'write' }, { resource: 'external_tools', action: 'use' }];

beforeEach(() => {
  vi.clearAllMocks();
  viewer.user = { canManagePartnerWide: true, permissions: WRITE };
  api.getToolSource.mockResolvedValue(source());
  api.listSourceTools.mockResolvedValue([]);
  api.discoverToolSource.mockResolvedValue(undefined);
  api.deleteToolSource.mockResolvedValue(undefined);
});

afterEach(() => vi.useRealTimers());

describe('ToolSourceDetail', () => {
  it.each([
    ['may change every organization', true, null, true],
    ['may not change a partner-wide source', false, null, false],
    ['may change the source of an organization', false, 'org-1', true],
  ])('offers to select tools to a person who %s: %s', async (_who, partnerWide, orgId, offered) => {
    viewer.user = { canManagePartnerWide: partnerWide, permissions: WRITE };
    api.getToolSource.mockResolvedValue(source({ orgId }));
    api.listSourceTools.mockResolvedValue([{
      id: 't-1', sourceId: 's-1', name: 'get', qualifiedName: 'hudu__get', description: '', annotations: {}, proposedTier: 1, tier: 1,
      enabled: false, reviewNeeded: false, removedAt: null, lastError: null,
    }]);
    render(<ToolSourceDetail sourceId="s-1" />);
    await screen.findByTestId('tool-row-t-1');
    expect(screen.queryByTestId('tool-row-t-1-select') !== null).toBe(offered);
  });

  it('shows enabled tools as on, and only the refused one ticked, when the read after it fails', async () => {
    const row = (id: string, enabled = false) => ({
      id, sourceId: 's-1', name: id, qualifiedName: `hudu__${id}`, description: '', annotations: {}, proposedTier: 1, tier: 1,
      revision: 'r', enabled, reviewNeeded: false, removedAt: null, lastError: null,
    });
    const ids = ['a', 'b', 'c', 'd', 'e'];
    api.listSourceTools.mockResolvedValue(ids.map((id) => row(id)));
    api.patchSourceTool.mockImplementation(async (_f: unknown, _s: string, id: string) => {
      if (id === 'c') throw new Error('refused');
      return row(id, true);
    });
    render(<ToolSourceDetail sourceId="s-1" />);
    fireEvent.click(await screen.findByTestId('tools-select-all'));
    fireEvent.click(screen.getByTestId('tools-bulk-action-enable'));
    // The page reads the source and its tools again when the requests are done.
    api.getToolSource.mockRejectedValue(new Error('down'));
    fireEvent.click(screen.getByTestId('tools-enable-selected-confirm'));
    await screen.findByTestId('tool-source-refresh-failed');
    await waitFor(() => expect(screen.getByTestId('tools-bulk-count')).toHaveTextContent('1 selected'));
    for (const id of ids) {
      const on = id !== 'c';
      expect(screen.getByTestId(`tool-row-${id}-enabled`)).toHaveAttribute('aria-checked', String(on));
      expect((screen.getByTestId(`tool-row-${id}-select`) as HTMLInputElement).checked).toBe(!on);
    }
  });

  it('warns without polling when re-discovery was not queued', async () => {
    api.discoverToolSource.mockResolvedValueOnce({ warning: 'discovery_not_queued' });
    render(<ToolSourceDetail sourceId="s-1" />);
    await screen.findByTestId('tool-source-detail');
    vi.useFakeTimers();
    fireEvent.click(screen.getByTestId('tool-source-rediscover'));
    await vi.advanceTimersByTimeAsync(0);
    expect(showToast).toHaveBeenCalledExactlyOnceWith({
      type: 'warning', message: 'Discovery could not be queued. Try again.',
    });
    await vi.advanceTimersByTimeAsync(61000);
    expect(api.getToolSource).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('tool-source-rediscover')).not.toHaveAttribute('aria-disabled');
  });

  it('renders the source facts and its partner-wide badge', async () => {
    render(<ToolSourceDetail sourceId="s-1" />);
    await screen.findByTestId('tool-source-detail');
    expect(screen.getByTestId('scope-badge')).toBeTruthy();
    expect(screen.getByTestId('tool-source-status-active')).toBeTruthy();
  });

  it('surfaces the discovery failure reason when the source is in error', async () => {
    api.getToolSource.mockResolvedValue(source({ status: 'error', lastError: 'connect ECONNREFUSED' }));
    render(<ToolSourceDetail sourceId="s-1" />);
    expect((await screen.findByTestId('tool-source-last-error')).textContent).toContain('ECONNREFUSED');
  });

  it('re-discover queues the job and then POLLS until lastDiscoveredAt moves', async () => {
    // fireEvent + manual timer advances, not userEvent: userEvent's own
    // waiting interacts badly with fake timers here, and the thing under test
    // IS the timer loop.
    api.getToolSource
      .mockResolvedValueOnce(source())
      .mockResolvedValueOnce(source())
      .mockResolvedValue(source({ lastDiscoveredAt: '2026-10-16T02:00:00.000Z' }));

    render(<ToolSourceDetail sourceId="s-1" />);
    await screen.findByTestId('tool-source-detail');

    vi.useFakeTimers();
    fireEvent.click(screen.getByTestId('tool-source-rediscover'));
    await vi.advanceTimersByTimeAsync(0);
    expect(api.discoverToolSource).toHaveBeenCalledWith(expect.anything(), 's-1');

    const callsAfterQueue = api.getToolSource.mock.calls.length;
    await vi.advanceTimersByTimeAsync(3100);
    await vi.advanceTimersByTimeAsync(3100);
    // It kept asking rather than leaving a stale list under a button that
    // looked like it worked.
    expect(api.getToolSource.mock.calls.length).toBeGreaterThan(callsAfterQueue);
    // …and it STOPS once the timestamp moves (bounded, not a forever-spin).
    const callsAfterMove = api.getToolSource.mock.calls.length;
    await vi.advanceTimersByTimeAsync(9300);
    expect(api.getToolSource.mock.calls.length).toBe(callsAfterMove);
  });

  it('stops polling when the page is unmounted mid-loop', async () => {
    api.getToolSource.mockResolvedValue(source()); // never moves
    const { unmount } = render(<ToolSourceDetail sourceId="s-1" />);
    await screen.findByTestId('tool-source-detail');

    vi.useFakeTimers();
    fireEvent.click(screen.getByTestId('tool-source-rediscover'));
    await vi.advanceTimersByTimeAsync(3100);
    const callsBeforeUnmount = api.getToolSource.mock.calls.length;

    unmount();
    await vi.advanceTimersByTimeAsync(12000);

    expect(api.getToolSource.mock.calls.length).toBe(callsBeforeUnmount);
  });

  it('delete asks for confirmation first, and only then calls the API', async () => {
    const user = userEvent.setup();
    render(<ToolSourceDetail sourceId="s-1" />);
    await screen.findByTestId('tool-source-detail');

    await user.click(screen.getByTestId('tool-source-more'));
    await user.click(screen.getByTestId('tool-source-delete'));
    expect(api.deleteToolSource).not.toHaveBeenCalled();
    expect(screen.getByTestId('tool-source-confirm-dialog')).toHaveTextContent('Delete the tool source “Hudu”?');

    await user.click(screen.getByTestId('tool-source-confirm'));
    await waitFor(() => expect(api.deleteToolSource).toHaveBeenCalledWith(expect.anything(), 's-1'));
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/settings/tool-sources'));
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
  });

  it.each([
    ['deleted: nothing is asked', undefined, false],
    ['not deleted: the page still asks', new ActionError('boom', 500), true],
  ])('a risk tier that is not saved, and the source is %s', async (_what, failure, asks) => {
    const leave = () => {
      const event = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    };
    api.listSourceTools.mockResolvedValue([{
      id: 't-1', sourceId: 's-1', name: 'get', qualifiedName: 'hudu__get', description: '', annotations: {}, proposedTier: 1, tier: 1,
      enabled: false, reviewNeeded: false, revision: 'rev-1', removedAt: null, lastError: null,
    }]);
    if (failure) api.deleteToolSource.mockRejectedValue(failure);
    // What the guard would do at the moment the page is left, not some renders later.
    const askedOnLeaving: boolean[] = [];
    navigateTo.mockImplementation(() => { askedOnLeaving.push(leave()); });
    const user = userEvent.setup();
    render(<ToolSourceDetail sourceId="s-1" />);
    await user.selectOptions(await screen.findByTestId('tool-row-t-1-tier'), '2');
    expect(leave()).toBe(true);

    await user.click(screen.getByTestId('tool-source-more'));
    await user.click(screen.getByTestId('tool-source-delete'));
    await user.click(screen.getByTestId('tool-source-confirm'));
    await waitFor(() => expect(screen.queryByTestId('tool-source-confirm-dialog')).toBeNull());
    expect(askedOnLeaving).toEqual(failure ? [] : [false]);
    expect(leave()).toBe(asks);
    navigateTo.mockReset();
  });
  it.each([['active', false], ['error', true], ['disabled', true]])('a source with the status %s: Test of an enabled tool is off: %s', async (status, off) => {
    api.getToolSource.mockResolvedValue(source({ status }));
    api.listSourceTools.mockResolvedValue([{
      id: 't-1', sourceId: 's-1', name: 'get', qualifiedName: 'hudu__get', description: '', annotations: {}, proposedTier: 1, tier: 1,
      enabled: true, reviewNeeded: false, revision: 'rev-1', removedAt: null, lastError: null,
    }]);
    render(<ToolSourceDetail sourceId="s-1" />);
    expect((await screen.findByTestId('tool-row-t-1-test')).getAttribute('aria-disabled')).toBe(off ? 'true' : null);
  });
  it('deleting a source that was just discovered says nothing about its tools, and a late answer does not bring them back', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const TOOL = {
      id: 't-1', sourceId: 's-1', name: 'get', qualifiedName: 'hudu__get', description: '', annotations: {}, proposedTier: 1, tier: 1,
      enabled: true, reviewNeeded: false, revision: 'rev-1', removedAt: null, lastError: null,
    };
    api.getToolSource.mockResolvedValue(source({ lastDiscoveredAt: null, updatedAt: new Date().toISOString() }));
    render(<ToolSourceDetail sourceId="s-1" />);
    await screen.findByTestId('tools-looking');
    api.getToolSource.mockResolvedValue(source());
    api.listSourceTools.mockResolvedValue([TOOL]);
    await act(() => vi.advanceTimersByTimeAsync(2_100));
    const region = screen.getByTestId('tools-announcement');
    expect(region).toHaveTextContent('1 tool found.');

    // A switch is saved, and the list that is read after it is still on its way when the source is deleted.
    let late: (tools: unknown[]) => void = () => {};
    api.patchSourceTool.mockResolvedValue({ ...TOOL, enabled: false });
    api.listSourceTools.mockImplementation(() => new Promise((resolve) => { late = resolve; }));
    fireEvent.click(screen.getByTestId('tool-row-t-1-enabled'));
    await act(() => vi.advanceTimersByTimeAsync(0));
    fireEvent.click(screen.getByTestId('tool-source-more'));
    fireEvent.click(screen.getByTestId('tool-source-delete'));
    fireEvent.click(screen.getByTestId('tool-source-confirm'));
    await waitFor(() => expect(navigateTo).toHaveBeenCalled());
    expect(region).toBeEmptyDOMElement();
    await act(async () => late([TOOL]));
    expect(screen.queryByTestId('tool-row-t-1')).toBeNull();
  });
  it('a delete that fails stays on the page', async () => {
    api.deleteToolSource.mockRejectedValue(new ActionError('boom', 500));
    const user = userEvent.setup();
    render(<ToolSourceDetail sourceId="s-1" />);
    await user.click(await screen.findByTestId('tool-source-more'));
    await user.click(screen.getByTestId('tool-source-delete'));
    await user.click(screen.getByTestId('tool-source-confirm'));
    await waitFor(() => expect(screen.queryByTestId('tool-source-confirm-dialog')).toBeNull());
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
    expect(navigateTo).not.toHaveBeenCalled();
    expect(screen.getByTestId('tool-source-detail')).toBeTruthy();
  });

  it('reads the source and its tools once, and not again by itself', async () => {
    render(<ToolSourceDetail sourceId="s-1" />);
    await screen.findByTestId('tool-source-detail');
    vi.useFakeTimers();
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(api.getToolSource.mock.calls).toEqual([[expect.anything(), 's-1']]);
    expect(api.listSourceTools.mock.calls).toEqual([[expect.anything(), 's-1']]);
  });

  it('is headed by the name of the source, with a way back to the list', async () => {
    render(<ToolSourceDetail sourceId="s-1" />);
    expect(await screen.findByRole('heading', { level: 1, name: 'Hudu' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Tool Sources' })).toHaveAttribute('href', '/settings/tool-sources');
    const header = screen.getByTestId('tool-source-header');
    expect(header).toHaveTextContent('hudu');
    expect(header).toHaveTextContent('https://hudu.example.test/mcp');
    expect(header).toHaveTextContent(/Last discovered: .*2026/);
  });

  it.each([
    ['tool_sources:write', true, WRITE, 'p-1', true],
    ['no right to change tool sources', true, [], 'p-1', false],
    ['no right to manage every organization, for a partner-wide source', false, WRITE, 'p-1', false],
    ['no right to manage every organization, for the source of an organization', false, WRITE, null, true],
  ])('offers Re-discover, Edit and Delete to a person with %s: %s', async (_who, canManagePartnerWide, permissions, partnerId, offered) => {
    viewer.user = { canManagePartnerWide, permissions };
    api.getToolSource.mockResolvedValue(source({ partnerId, orgId: partnerId ? null : 'org-1' }));
    render(<ToolSourceDetail sourceId="s-1" />);
    await screen.findByTestId('tool-source-detail');
    expect(screen.queryByTestId('tool-source-rediscover') !== null).toBe(offered);
    expect(screen.queryByTestId('tool-source-more') !== null).toBe(offered);
    if (!offered) return;
    await userEvent.setup().click(screen.getByTestId('tool-source-more'));
    expect(screen.getByTestId('tool-source-edit')).toBeTruthy();
    expect(screen.getByTestId('tool-source-delete')).toBeTruthy();
  });

  it.each<[string, () => void]>([
    ['Cancel', () => fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))],
    ['Escape', () => fireEvent.keyDown(screen.getByLabelText('Display name'), { key: 'Escape' })],
    ['a click beside it', () => fireEvent.click(document.querySelector('.dialog-backdrop')!)],
  ])('%s asks before what was typed in the edit form is lost, and closes an untouched form at once', async (_way, close) => {
    const user = userEvent.setup();
    render(<ToolSourceDetail sourceId="s-1" />);
    await user.click(await screen.findByTestId('tool-source-more'));
    await user.click(screen.getByTestId('tool-source-edit'));
    close();
    await waitFor(() => expect(screen.queryByLabelText('Display name')).toBeNull());
    await user.click(await screen.findByTestId('tool-source-more'));
    await user.click(screen.getByTestId('tool-source-edit'));
    await user.type(screen.getByLabelText('Display name'), ' two');
    close();
    const question = await screen.findByRole('dialog', { name: 'Discard unsaved changes?' });
    await user.click(within(question).getByRole('button', { name: 'Cancel' }));
    expect(screen.getByLabelText('Display name')).toHaveValue('Hudu two');
    close();
    await user.click(await screen.findByTestId('settings-discard-confirm'));
    await waitFor(() => expect(screen.queryByLabelText('Display name')).toBeNull());
  });

  it('an answer from before an edit does not take the edit back', async () => {
    const user = userEvent.setup();
    render(<ToolSourceDetail sourceId="s-1" />);
    await user.click(await screen.findByTestId('tool-source-more'));
    await user.click(screen.getByTestId('tool-source-edit'));
    // A discovery reads the source while the form is open.
    let late: (value: unknown) => void = () => {};
    vi.useFakeTimers();
    fireEvent.click(screen.getByTestId('tool-source-rediscover'));
    await act(() => vi.advanceTimersByTimeAsync(0));
    api.getToolSource.mockImplementationOnce(() => new Promise((resolve) => { late = resolve; }));
    await act(() => vi.advanceTimersByTimeAsync(3_100));
    api.updateToolSource.mockResolvedValue(source({ name: 'Renamed' }));
    fireEvent.change(screen.getByLabelText('Display name'), { target: { value: 'Renamed' } });
    fireEvent.submit(screen.getByLabelText('Display name').closest('form')!);
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Renamed');
    await act(async () => late(source()));
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Renamed');
  });

  it('shows a load failure instead of an empty page', async () => {
    api.getToolSource.mockRejectedValue(new Error('boom'));
    render(<ToolSourceDetail sourceId="s-1" />);
    expect(await screen.findByTestId('tool-source-error')).toHaveTextContent('Could not load this tool source.');
    api.getToolSource.mockResolvedValue(source());
    fireEvent.click(screen.getByTestId('tool-source-error-action'));
    expect(await screen.findByTestId('tool-source-detail')).toBeTruthy();
  });

  it.each([
    [404, 'tool-source-not-found', 'tool-source-not-found-home'],
    [403, 'tool-source-forbidden', 'tool-source-forbidden-action'],
  ])('an answer of %i is its own state, with a way back to the list', async (status, state, home) => {
    api.getToolSource.mockRejectedValue(new ActionError('no', status));
    render(<ToolSourceDetail sourceId="s-1" />);
    expect(await screen.findByTestId(state)).toBeTruthy();
    expect(screen.queryByTestId('tool-source-error')).toBeNull();
    expect(screen.getByTestId(home)).toHaveAttribute('href', '/settings/tool-sources');
  });

  it.each([[404, 'tool-source-not-found'], [403, 'tool-source-forbidden']])(
    'a source that answers %i when it is read again goes from the screen', async (status, state) => {
      render(<ToolSourceDetail sourceId="s-1" />);
      await screen.findByTestId('tool-source-detail');
      vi.useFakeTimers();
      fireEvent.click(screen.getByTestId('tool-source-rediscover'));
      await act(() => vi.advanceTimersByTimeAsync(0));
      api.getToolSource.mockRejectedValue(new ActionError('no', status));
      await act(() => vi.advanceTimersByTimeAsync(3_100));
      expect(screen.getByTestId(state)).toBeTruthy();
      expect(screen.queryByTestId('tool-source-detail')).toBeNull();
      // It is an answer: there is nothing more to wait for.
      const calls = api.getToolSource.mock.calls.length;
      await act(() => vi.advanceTimersByTimeAsync(30_000));
      expect(api.getToolSource.mock.calls.length).toBe(calls);
    });
});

describe('ToolSourceDetail — openapi diagnostics (#5217)', () => {
  const summary = (overrides: Record<string, unknown> = {}) => ({
    version: 1,
    at: '2026-10-16T00:00:00.000Z',
    operationCount: 10,
    skipped: [],
    skippedTotal: 0,
    warnings: [],
    ...overrides,
  });

  it('shows the spec URL next to the endpoint for an openapi source', async () => {
    api.getToolSource.mockResolvedValue(
      source({ kind: 'openapi', specUrl: 'https://api.example.test/openapi.json', lastDiscoverySummary: null }),
    );
    render(<ToolSourceDetail sourceId="s-1" />);
    const el = await screen.findByTestId('tool-source-spec-url');
    expect(el.textContent).toContain('https://api.example.test/openapi.json');
  });

  it('renders no spec URL, skipped or warnings for an mcp source with no summary', async () => {
    api.getToolSource.mockResolvedValue(source({ specUrl: null, lastDiscoverySummary: null }));
    render(<ToolSourceDetail sourceId="s-1" />);
    await screen.findByTestId('tool-source-detail');
    expect(screen.queryByTestId('tool-source-spec-url')).toBeNull();
    expect(screen.queryByTestId('tool-source-skipped')).toBeNull();
    expect(screen.queryByTestId('tool-source-warnings')).toBeNull();
  });

  it('renders nothing for a summary with empty lists', async () => {
    api.getToolSource.mockResolvedValue(source({ kind: 'openapi', specUrl: 'https://a.test/o.json', lastDiscoverySummary: summary() }));
    render(<ToolSourceDetail sourceId="s-1" />);
    await screen.findByTestId('tool-source-detail');
    expect(screen.queryByTestId('tool-source-skipped')).toBeNull();
    expect(screen.queryByTestId('tool-source-warnings')).toBeNull();
  });

  it('lists skipped operations with method, path and a localized reason, and the truncation line', async () => {
    api.getToolSource.mockResolvedValue(
      source({
        kind: 'openapi',
        specUrl: 'https://a.test/o.json',
        lastDiscoverySummary: summary({
          skipped: [
            { name: 'uploadFile', method: 'POST', path: '/files', reason: 'unsupported_request_body' },
            { name: 'weird', reason: 'name_not_addressable' },
          ],
          skippedTotal: 7,
        }),
      }),
    );
    render(<ToolSourceDetail sourceId="s-1" />);
    const box = await screen.findByTestId('tool-source-skipped');
    expect(box.textContent).toContain('uploadFile');
    expect(box.textContent).toContain('POST');
    expect(box.textContent).toContain('/files');
    expect(box.textContent).toContain('Request body is not JSON');
    expect(box.textContent).toContain('weird');
    expect(box.textContent).toContain('Name does not fit the 64-character tool-name limit');
    expect(box.textContent).toContain('Showing 2 of 7');
  });

  it('omits the "Showing" line when nothing is truncated', async () => {
    api.getToolSource.mockResolvedValue(
      source({
        kind: 'openapi',
        specUrl: 'https://a.test/o.json',
        lastDiscoverySummary: summary({
          skipped: [{ name: 'a', reason: 'unsupported_method' }],
          skippedTotal: 1,
        }),
      }),
    );
    render(<ToolSourceDetail sourceId="s-1" />);
    const box = await screen.findByTestId('tool-source-skipped');
    expect(box.textContent).not.toContain('Showing');
  });

  it('renders the origin-mismatch warning with its origins, even when the source is not in error', async () => {
    api.getToolSource.mockResolvedValue(
      source({
        kind: 'openapi',
        status: 'active',
        specUrl: 'https://a.test/o.json',
        lastDiscoverySummary: summary({
          warnings: [{ code: 'server_origin_mismatch', origins: ['https://evil.example.test', 'https://other.example.test'] }],
        }),
      }),
    );
    render(<ToolSourceDetail sourceId="s-1" />);
    const box = await screen.findByTestId('tool-source-warnings');
    expect(box.textContent).toContain('other origins');
    expect(box.textContent).toContain('https://evil.example.test');
    expect(box.textContent).toContain('https://other.example.test');
  });

  it('treats summary strings as plain text, never markup', async () => {
    api.getToolSource.mockResolvedValue(
      source({
        kind: 'openapi',
        specUrl: 'https://a.test/o.json',
        lastDiscoverySummary: summary({
          skipped: [{ name: '<img src=x onerror=alert(1)>', reason: 'unsupported_method' }],
          skippedTotal: 1,
        }),
      }),
    );
    render(<ToolSourceDetail sourceId="s-1" />);
    const box = await screen.findByTestId('tool-source-skipped');
    expect(box.querySelector('img')).toBeNull();
    expect(box.textContent).toContain('<img src=x onerror=alert(1)>');
  });

  it('says which discovery run the skips and warnings come from (a failed run keeps the old summary)', async () => {
    api.getToolSource.mockResolvedValue(
      source({
        kind: 'openapi',
        status: 'error',
        lastError: 'spec_fetch_failed: HTTP 503',
        specUrl: 'https://a.test/o.json',
        lastDiscoverySummary: summary({
          skipped: [{ name: 'a', reason: 'unsupported_method' }],
          skippedTotal: 1,
          warnings: [{ code: 'server_origin_mismatch', origins: ['https://x.example.test'] }],
        }),
      }),
    );
    render(<ToolSourceDetail sourceId="s-1" />);
    expect((await screen.findByTestId('tool-source-skipped-at')).textContent).toMatch(/^From the discovery run at .+\.$/);
    expect(screen.getByTestId('tool-source-warnings-at').textContent).toMatch(/^From the discovery run at /);
  });

  it('falls back to the raw code for a skip reason or warning this build does not know', async () => {
    api.getToolSource.mockResolvedValue(
      source({
        kind: 'openapi',
        specUrl: 'https://a.test/o.json',
        lastDiscoverySummary: summary({
          skipped: [{ name: 'a', reason: 'some_future_reason' }],
          skippedTotal: 1,
          warnings: [{ code: 'some_future_warning', origins: [] }],
        }),
      }),
    );
    render(<ToolSourceDetail sourceId="s-1" />);
    expect((await screen.findByTestId('tool-source-skipped')).textContent).toContain('some_future_reason');
    expect(screen.getByTestId('tool-source-warnings').textContent).toContain('some_future_warning');
  });
});

describe('ToolSourceDetail — a discovery that takes its time', () => {
  async function startDiscovery() {
    render(<ToolSourceDetail sourceId="s-1" />);
    await screen.findByTestId('tool-source-detail');
    vi.useFakeTimers();
    fireEvent.click(screen.getByTestId('tool-source-rediscover'));
    await act(() => vi.advanceTimersByTimeAsync(0));
  }
  const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

  it('keeps the page when one read fails, says so, and drops the note with the next answer', async () => {
    api.getToolSource.mockResolvedValueOnce(source()).mockRejectedValueOnce(new Error('boom')).mockResolvedValue(source());
    await startDiscovery();
    await pass(3100);
    expect(screen.getByTestId('tool-source-detail')).toBeInTheDocument();
    expect(screen.getByTestId('tool-source-refresh-failed')).toBeInTheDocument();
    await pass(3100);
    expect(screen.queryByTestId('tool-source-refresh-failed')).toBeNull();
  });

  it('says after a minute that it goes on, and can be asked again', async () => {
    await startDiscovery();
    await pass(61_000);
    const note = screen.getByTestId('tool-source-still-discovering');
    expect(note).toHaveTextContent('Discovery is taking longer than a minute and goes on in the background.');
    api.getToolSource.mockResolvedValue(source({ lastDiscoveredAt: '2026-10-16T02:00:00.000Z' }));
    fireEvent.click(screen.getByTestId('tool-source-check-again'));
    await pass(0);
    expect(screen.queryByTestId('tool-source-still-discovering')).toBeNull();
  });

  it('stops, and does not say that it goes on, when the discovery failed', async () => {
    await startDiscovery();
    api.getToolSource.mockResolvedValue(source({ status: 'error', lastError: 'refused', updatedAt: '2026-10-16T02:00:00.000Z' }));
    await pass(3100);
    const calls = api.getToolSource.mock.calls.length;
    await pass(61_000);
    expect(api.getToolSource.mock.calls.length).toBe(calls);
    expect(screen.queryByTestId('tool-source-still-discovering')).toBeNull();
    expect(screen.getByTestId('tool-source-last-error')).toHaveTextContent('refused');
  });
});

describe('ToolSourceDetail — after a refusal', () => {
  const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
  const TOOL = {
    id: 't-1', sourceId: 's-1', name: 'get', qualifiedName: 'hudu__get', description: '', annotations: {}, proposedTier: 1, tier: 1,
    revision: 'r', enabled: true, reviewNeeded: false, removedAt: null, lastError: null, inputSchema: {},
  };
  /** The source is on screen, and a discovery reads it every three seconds. */
  async function discovering() {
    api.listSourceTools.mockResolvedValue([TOOL]);
    render(<ToolSourceDetail sourceId="s-1" />);
    await screen.findByTestId('tool-row-t-1');
    vi.useFakeTimers();
    fireEvent.click(screen.getByTestId('tool-source-rediscover'));
    await pass(0);
  }
  const openEdit = () => {
    fireEvent.click(screen.getByTestId('tool-source-more'));
    fireEvent.click(screen.getByTestId('tool-source-edit'));
  };
  const refuse = (status: number) => api.getToolSource.mockRejectedValue(new ActionError('no', status));

  it.each([404, 403])('an answer of %i closes the edit form, and a save that comes back late changes nothing', async (status) => {
    await discovering();
    openEdit();
    let saved: (value: unknown) => void = () => {};
    api.updateToolSource.mockImplementation(() => new Promise((resolve) => { saved = resolve; }));
    fireEvent.submit(screen.getByLabelText('Display name').closest('form')!);
    await pass(0);
    expect(api.updateToolSource).toHaveBeenCalledTimes(1);
    refuse(status);
    await pass(3_100);
    expect(screen.queryByRole('dialog')).toBeNull();
    await act(async () => saved(source({ name: 'Renamed' })));
    expect(screen.queryByTestId('tool-source-detail')).toBeNull();
    expect(screen.getByTestId(status === 404 ? 'tool-source-not-found' : 'tool-source-forbidden')).toBeTruthy();
  });

  it('closes the test drawer', async () => {
    await discovering();
    fireEvent.click(screen.getByTestId('tool-row-t-1-test'));
    expect(screen.getByTestId('tool-test-drawer')).toBeTruthy();
    refuse(404);
    await pass(3_100);
    expect(screen.queryByTestId('tool-test-drawer')).toBeNull();
  });

  it('a switch of a tool that is answered late reads nothing again', async () => {
    await discovering();
    let saved: (value: unknown) => void = () => {};
    api.patchSourceTool.mockImplementation(() => new Promise((resolve) => { saved = resolve; }));
    fireEvent.click(screen.getByTestId('tool-row-t-1-enabled'));
    await pass(0);
    expect(api.patchSourceTool).toHaveBeenCalledTimes(1);
    refuse(403);
    await pass(3_100);
    api.getToolSource.mockResolvedValue(source());
    const reads = api.getToolSource.mock.calls.length;
    await act(async () => saved({ ...TOOL, enabled: false }));
    await pass(0);
    expect(api.getToolSource.mock.calls.length).toBe(reads);
    expect(screen.getByTestId('tool-source-forbidden')).toBeTruthy();
  });

  it('ends the wait for a discovery, also when another read was refused and Retry brought the source back', async () => {
    await discovering();
    api.patchSourceTool.mockResolvedValue({ ...TOOL, enabled: false });
    refuse(403);
    fireEvent.click(screen.getByTestId('tool-row-t-1-enabled'));
    await pass(0);
    expect(screen.getByTestId('tool-source-forbidden')).toBeTruthy();
    api.getToolSource.mockResolvedValue(source());
    fireEvent.click(screen.getByTestId('tool-source-forbidden-retry'));
    await pass(0);
    expect(screen.getByTestId('tool-source-rediscover')).not.toHaveAttribute('aria-busy');
    const reads = api.getToolSource.mock.calls.length;
    await pass(61_000);
    expect(api.getToolSource.mock.calls.length).toBe(reads);
    expect(screen.queryByTestId('tool-source-still-discovering')).toBeNull();
  });

  it('a discovery that is queued after the refusal is not waited for', async () => {
    api.listSourceTools.mockResolvedValue([TOOL]);
    render(<ToolSourceDetail sourceId="s-1" />);
    await screen.findByTestId('tool-row-t-1');
    vi.useFakeTimers();
    let queued: (value: unknown) => void = () => {};
    api.discoverToolSource.mockImplementation(() => new Promise((resolve) => { queued = resolve; }));
    fireEvent.click(screen.getByTestId('tool-source-rediscover'));
    api.patchSourceTool.mockResolvedValue({ ...TOOL, enabled: false });
    refuse(404);
    fireEvent.click(screen.getByTestId('tool-row-t-1-enabled'));
    await pass(0);
    expect(screen.getByTestId('tool-source-not-found')).toBeTruthy();
    const reads = api.getToolSource.mock.calls.length;
    await act(async () => queued(undefined));
    await pass(61_000);
    expect(api.getToolSource.mock.calls.length).toBe(reads);
  });
});

it('reads out that a source went into error, and says nothing when it is first shown', async () => {
  render(<ToolSourceDetail sourceId="s-1" />);
  await screen.findByTestId('tool-source-detail');
  expect(document.querySelector('[data-status-change]')).toBeEmptyDOMElement();
  vi.useFakeTimers();
  fireEvent.click(screen.getByTestId('tool-source-rediscover'));
  await act(() => vi.advanceTimersByTimeAsync(0));
  api.getToolSource.mockResolvedValue(source({ status: 'error', lastError: 'refused', updatedAt: '2026-10-16T02:00:00.000Z' }));
  await act(() => vi.advanceTimersByTimeAsync(3_100));
  expect(document.querySelector('[data-status-change]')!.textContent).toBe(
    screen.getByTestId('tool-source-status-error').lastChild!.textContent,
  );
});

describe('ToolSourceDetail — a source that was just added', () => {
  const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
  const TOOL = {
    id: 't-1', sourceId: 's-1', name: 'get', qualifiedName: 'hudu__get', description: '', annotations: {}, proposedTier: 1, tier: 1,
    revision: 'r', enabled: false, reviewNeeded: true, removedAt: null, lastError: null, inputSchema: {},
  };
  const NOW = new Date('2026-10-16T00:00:05.000Z');
  const added = (overrides: Record<string, unknown> = {}) => source({ lastDiscoveredAt: null, toolCount: 0, ...overrides });
  const DONE = { lastDiscoveredAt: '2026-10-16T00:00:20.000Z', toolCount: 1 };
  async function open(row = added()) {
    vi.useFakeTimers({ now: NOW });
    api.getToolSource.mockResolvedValue(row);
    render(<ToolSourceDetail sourceId="s-1" />);
    await pass(0);
  }
  const reads = () => api.getToolSource.mock.calls.length;

  it('says that it looks for tools, and shows them when they come', async () => {
    await open();
    expect(screen.getByTestId('tools-looking')).toHaveTextContent('Looking for tools…');
    expect(screen.queryByTestId('tools-empty')).toBeNull();
    api.getToolSource.mockResolvedValue(source(DONE));
    api.listSourceTools.mockResolvedValue([TOOL]);
    await pass(3_000);
    expect(screen.getByTestId('tool-row-t-1')).toBeTruthy();
    expect(screen.queryByTestId('tools-looking')).toBeNull();
    expect(screen.getByTestId('tools-announcement')).toHaveTextContent('1 tool found');
    const after = reads();
    await pass(600_000);
    expect(reads()).toBe(after);
  });

  it('reads the tools once more when they were answered before the discovery ended', async () => {
    await open();
    api.getToolSource.mockResolvedValue(source(DONE));
    api.listSourceTools.mockResolvedValueOnce([]).mockResolvedValue([TOOL]);
    await pass(3_000);
    expect(screen.getByTestId('tool-row-t-1')).toBeTruthy();
  });

  it('asks less and less often, and ends after some minutes with a way to look again', async () => {
    await open();
    const at: number[] = [];
    const start = Date.now();
    api.getToolSource.mockImplementation(async () => { at.push(Date.now() - start); return added(); });
    await pass(600_000);
    const pauses = at.map((time, i) => time - (at[i - 1] ?? 0));
    expect(pauses).toEqual([...pauses].sort((a, b) => a - b));
    expect(pauses.at(-1)!).toBeGreaterThan(pauses[0]!);
    expect(at.at(-1)!).toBeGreaterThan(120_000);
    expect(at.at(-1)!).toBeLessThan(360_000);
    expect(screen.getByTestId('tools-unfinished')).toHaveTextContent('Not finished yet');
    expect(screen.queryByTestId('tool-source-still-discovering')).toBeNull();

    const again = screen.getByRole('button', { name: 'Look again' });
    again.focus();
    fireEvent.click(again);
    await pass(0);
    expect(screen.getByTestId('tools-looking')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Discovered tools' })).toHaveFocus();
    api.getToolSource.mockResolvedValue(source(DONE));
    api.listSourceTools.mockResolvedValue([TOOL]);
    await pass(3_000);
    expect(screen.getByTestId('tool-row-t-1')).toBeTruthy();
  });

  it('does not claim to look for the tools of a source that was added long ago', async () => {
    await open(added({ updatedAt: '2026-10-01T00:00:00.000Z' }));
    expect(screen.getByTestId('tools-unfinished')).toBeTruthy();
    const after = reads();
    await pass(600_000);
    expect(reads()).toBe(after);
  });

  it('shows the reason when the discovery failed, and stops', async () => {
    await open();
    api.getToolSource.mockResolvedValue(added({ status: 'error', lastError: 'refused', updatedAt: '2026-10-16T00:00:09.000Z' }));
    await pass(3_000);
    expect(screen.getByTestId('tool-source-last-error')).toHaveTextContent('refused');
    expect(screen.queryByTestId('tools-looking')).toBeNull();
    const after = reads();
    await pass(600_000);
    expect(reads()).toBe(after);
  });

  it('looks again after an edit that starts a discovery', async () => {
    const failed = added({ status: 'error', lastError: 'refused', updatedAt: '2026-10-16T00:00:02.000Z' });
    await open(failed);
    fireEvent.click(screen.getByTestId('tool-source-more'));
    fireEvent.click(screen.getByTestId('tool-source-edit'));
    await pass(0);
    fireEvent.change(screen.getByLabelText('MCP server URL'), { target: { value: 'https://hudu.example.test/v2' } });
    const saved = { ...failed, endpointUrl: 'https://hudu.example.test/v2', updatedAt: '2026-10-16T00:00:06.000Z' };
    api.updateToolSource.mockResolvedValue(saved);
    api.getToolSource.mockResolvedValue(saved);
    fireEvent.submit(screen.getByLabelText('Display name').closest('form')!);
    await pass(0);
    expect(screen.getByTestId('tools-looking')).toBeTruthy();
    api.getToolSource.mockResolvedValue(source(DONE));
    api.listSourceTools.mockResolvedValueOnce([]).mockResolvedValue([TOOL]);
    await pass(3_000);
    expect(screen.getByTestId('tool-row-t-1')).toBeTruthy();
    expect(screen.getByTestId('tools-announcement')).toHaveTextContent('1 tool found');
  });

  it('offers to look again when the next discovery of a source that never worked takes longer than the wait', async () => {
    const failed = added({ status: 'error', lastError: 'refused', updatedAt: '2026-10-16T00:00:02.000Z' });
    await open(failed);
    fireEvent.click(screen.getByTestId('tool-source-rediscover'));
    await pass(0);
    expect(screen.getByTestId('tools-looking')).toBeTruthy();
    await pass(61_000);
    fireEvent.click(screen.getByRole('button', { name: 'Look again' }));
    api.getToolSource.mockResolvedValue({ ...failed, lastError: 'refused again', updatedAt: '2026-10-16T00:02:00.000Z' });
    await pass(3_000);
    expect(screen.getByTestId('tool-source-last-error')).toHaveTextContent('refused again');
    expect(screen.queryByTestId('tools-looking')).toBeNull();
    expect(screen.queryByTestId('tools-unfinished')).toBeNull();
  });

  it('looks for the tools of a source that was added just now although the clock here is some minutes ahead', async () => {
    await open(added({ updatedAt: new Date(NOW.getTime() - 6 * 60_000).toISOString() }));
    expect(screen.getByTestId('tools-looking')).toBeTruthy();
  });

  it('goes on looking when a second discovery could not be queued', async () => {
    await open();
    api.discoverToolSource.mockResolvedValue({ warning: 'discovery_not_queued' });
    fireEvent.click(screen.getByTestId('tool-source-rediscover'));
    await pass(0);
    expect(screen.getByTestId('tools-looking')).toBeTruthy();
    api.getToolSource.mockResolvedValue(source(DONE));
    api.listSourceTools.mockResolvedValue([TOOL]);
    await pass(3_000);
    expect(screen.getByTestId('tool-row-t-1')).toBeTruthy();
  });

  it('stops when the page is left', async () => {
    await open();
    cleanup();
    const after = reads();
    await pass(600_000);
    expect(reads()).toBe(after);
  });
});

describe('ToolSourceDetail — enabled tools that are gone at the provider', () => {
  it('names them on a source that goes on working, as plain text', async () => {
    api.getToolSource.mockResolvedValue(source({ lastError: 'enabled tools removed by re-discovery: get_asset, list_assets' }));
    render(<ToolSourceDetail sourceId="s-1" />);
    const note = await screen.findByTestId('tool-source-removed-tools');
    expect(note).toHaveTextContent('2 enabled tools are no longer offered by the provider and were switched off. The source itself still works.');
    expect(within(note).getAllByRole('listitem').map((item) => item.textContent)).toEqual(['get_asset', 'list_assets']);
    expect(screen.getByTestId('tool-source-status-active')).toBeTruthy();
    expect(screen.queryByTestId('tool-source-last-error')).toBeNull();
  });

  it('shows a source from before this change as the server left it', async () => {
    api.getToolSource.mockResolvedValue(source({ status: 'error', lastError: 'enabled tools removed by re-discovery: get_asset' }));
    render(<ToolSourceDetail sourceId="s-1" />);
    expect(await screen.findByTestId('tool-source-last-error')).toHaveTextContent('get_asset');
    expect(screen.queryByTestId('tool-source-removed-tools')).toBeNull();
  });
});
