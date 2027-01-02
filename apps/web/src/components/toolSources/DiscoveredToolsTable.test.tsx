/**
 * Tool catalog W01 PR C (#5216) — the discovered-tools table.
 *
 * This is the surface where a tech decides what the assistant may call and at
 * what approval bar, so the assertions are about REFUSALS as much as actions:
 * a tool removed upstream cannot be re-enabled, and only a Tier-1 (read-only)
 * tool offers the test call — the API rejects a test on anything else with a
 * 403, and an offered-then-refused button is a worse lie than no button.
 */
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
const patchSourceTool = vi.hoisted(() => vi.fn());
const bulkTools = vi.hoisted(() => vi.fn());
// Before a tier is saved the tools are read again: the server has what the page shows.
const listSourceTools = vi.hoisted(() => vi.fn());
vi.mock('./api', () => ({ patchSourceTool, bulkTools, listSourceTools }));
vi.mock('../../stores/auth', () => ({ useAuthStore: (select: (state: unknown) => unknown) => select({ user: null }), fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn() }));

import { DiscoveredToolsTable } from './DiscoveredToolsTable';
import { ActionError } from '../../lib/runAction';
import type { ToolSourceToolDto } from './api';

function tool(overrides: Partial<ToolSourceToolDto> = {}): ToolSourceToolDto {
  return {
    id: 't-1',
    sourceId: 's-1',
    name: 'get_asset',
    qualifiedName: 'hudu__get_asset',
    description: 'Fetch one asset',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    annotations: {},
    proposedTier: 1,
    tier: 1,
    enabled: false,
    reviewNeeded: false,
    revision: 'rev-1',
    discoveredAt: '2026-10-16T00:00:00.000Z',
    removedAt: null,
    lastError: null,
    ...overrides,
  };
}

function renderTable(tools: ToolSourceToolDto[], onChanged = vi.fn()) {
  render(<DiscoveredToolsTable sourceId="s-1" tools={tools} onChanged={onChanged} onTest={vi.fn()} />);
  return onChanged;
}

beforeEach(() => {
  vi.clearAllMocks();
  patchSourceTool.mockImplementation(async (_f, _s, _t, body) => tool({ ...body }));
  bulkTools.mockResolvedValue({ mode: 'enable_reads', updated: 3 });
});

describe('DiscoveredToolsTable', () => {
  it('enabling a tool PATCHes { enabled: true }', async () => {
    const user = userEvent.setup();
    renderTable([tool()]);
    await user.click(screen.getByTestId('tool-row-t-1-enabled'));
    await waitFor(() => expect(patchSourceTool).toHaveBeenCalled());
    expect(patchSourceTool.mock.calls[0]!.slice(1)).toEqual(['s-1', 't-1', { enabled: true }]);
  });

  it('saving a changed risk tier PATCHes { tier }', async () => {
    const user = userEvent.setup();
    listSourceTools.mockResolvedValue([tool()]);
    renderTable([tool()]);
    await user.selectOptions(screen.getByTestId('tool-row-t-1-tier'), '2');
    expect(patchSourceTool).not.toHaveBeenCalled();
    await user.click(screen.getByTestId('tool-row-t-1-tier-save'));
    await waitFor(() => expect(patchSourceTool).toHaveBeenCalled());
    expect(patchSourceTool.mock.calls[0]!.slice(1)).toEqual(['s-1', 't-1', { tier: 2 }]);
  });

  it.each([
    ['a tool that is off', { enabled: false }, true, 'Only an enabled tool can be tested'],
    ['a tool of a source that is not active', { enabled: true }, false, 'The source is not active, so its tools cannot be tested'],
  ])('Test of %s can be reached, says why it is off, and opens nothing', async (_what, overrides, sourceActive, reason) => {
    const user = userEvent.setup();
    const onTest = vi.fn();
    const table = (row: ToolSourceToolDto, active: boolean) => (
      <DiscoveredToolsTable sourceId="s-1" tools={[row]} sourceActive={active} onChanged={vi.fn()} onTest={onTest} />
    );
    const { rerender } = render(table(tool(overrides), sourceActive));
    for (const surface of ['row', 'card']) {
      const button = screen.getByTestId(`tool-${surface}-t-1-test`);
      expect(button).toHaveAttribute('aria-disabled', 'true');
      expect(button).toHaveAccessibleName('Test: hudu__get_asset');
      expect(button).toHaveAccessibleDescription(reason);
      button.focus();
      expect(button).toHaveFocus();
      await user.keyboard('{Enter}');
      await user.click(button);
    }
    expect(onTest).not.toHaveBeenCalled();
    // A phone shows no title: the card says the reason in words.
    expect(screen.getByTestId('tool-card-t-1-test-off')).toHaveTextContent(reason);

    rerender(table(tool({ enabled: true }), true));
    expect(screen.queryByTestId('tool-card-t-1-test-off')).toBeNull();
    const button = screen.getByTestId('tool-row-t-1-test');
    expect(button).not.toHaveAttribute('aria-disabled');
    expect(button).not.toHaveAttribute('title');
    await user.click(button);
    expect(onTest).toHaveBeenCalledTimes(1);
  });

  it('offers the test call for a Tier-1 tool only', () => {
    renderTable([tool(), tool({ id: 't-2', qualifiedName: 'hudu__create_asset', tier: 3 })]);
    expect(screen.getByTestId('tool-row-t-1-test')).toBeTruthy();
    expect(screen.queryByTestId('tool-row-t-2-test')).toBeNull();
    expect(screen.queryByTestId('tool-card-t-2-test-off')).toBeNull();
  });

  it('a tool removed upstream cannot be enabled or re-tiered', () => {
    renderTable([tool({ removedAt: '2026-10-16T01:00:00.000Z' })]);
    expect((screen.getByTestId('tool-row-t-1-enabled') as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId('tool-row-t-1-tier') as HTMLSelectElement).disabled).toBe(true);
    expect(screen.getByTestId('tool-row-t-1-flag-removed')).toBeTruthy();
  });

  it('an unaddressable name cannot be enabled — it can never resolve', () => {
    renderTable([tool({ lastError: 'name_not_addressable' })]);
    expect((screen.getByTestId('tool-row-t-1-enabled') as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId('tool-row-t-1-flag-not-addressable')).toBeTruthy();
  });

  it('flags a tool whose upstream definition changed as needing review', () => {
    renderTable([tool({ reviewNeeded: true })]);
    expect(screen.getByTestId('tool-row-t-1-flag-review')).toBeTruthy();
  });

  it('a tool still flagged reviewNeeded cannot be enabled from its own switch — the tier select is the review', () => {
    renderTable([tool({ reviewNeeded: true })]);
    expect((screen.getByTestId('tool-row-t-1-enabled') as HTMLButtonElement).disabled).toBe(true);
    // Setting the tier IS the review (matches the API contract), and stays enabled.
    expect((screen.getByTestId('tool-row-t-1-tier') as HTMLSelectElement).disabled).toBe(false);
  });

  it('a reviewNeeded tool that is already enabled can still be turned off', () => {
    renderTable([tool({ reviewNeeded: true, enabled: true })]);
    expect((screen.getByTestId('tool-row-t-1-enabled') as HTMLButtonElement).disabled).toBe(false);
  });

  it('shows the tier the discovery PROPOSED next to the effective one', () => {
    renderTable([tool({ proposedTier: 3, tier: 1 })]);
    const row = screen.getByTestId('tool-row-t-1');
    // The proposal is what the server judged from the tool's own annotations;
    // an operator lowering it below that is a decision they should see.
    expect(within(row).getByTestId('tool-row-t-1-proposed').textContent).toContain('3');
  });

  it('bulk actions call the bulk route, not a per-row fan-out', async () => {
    const user = userEvent.setup();
    renderTable([tool(), tool({ id: 't-2' })]);
    await user.click(screen.getByTestId('tools-enable-reads'));
    await user.click(screen.getByTestId('tools-enable-reads-confirm'));
    await waitFor(() => expect(bulkTools).toHaveBeenCalled());
    expect(bulkTools.mock.calls[0]!.slice(1)).toEqual(['s-1', 'enable_reads']);
    expect(patchSourceTool).not.toHaveBeenCalled();

    await user.click(screen.getByTestId('tools-disable-all'));
    await waitFor(() => expect(bulkTools).toHaveBeenCalledTimes(2));
    expect(bulkTools.mock.calls[1]!.slice(1)).toEqual(['s-1', 'disable_all']);
  });

  it('Enable Reads asks for confirmation and enumerates exactly the tools it will enable', async () => {
    const user = userEvent.setup();
    renderTable([
      tool({ id: 't-1', qualifiedName: 'hudu__get_asset' }),
      // Already enabled — not part of what this action WOULD change.
      tool({ id: 't-2', qualifiedName: 'hudu__list_assets', enabled: true }),
      // Still needs human review — must not be offered for auto-enable.
      tool({ id: 't-3', qualifiedName: 'hudu__get_secret', reviewNeeded: true }),
      // Tier 3 — enable_reads only ever touches tier-1 tools server-side.
      tool({ id: 't-4', qualifiedName: 'hudu__delete_asset', tier: 3 }),
    ]);

    await user.click(screen.getByTestId('tools-enable-reads'));

    expect(bulkTools).not.toHaveBeenCalled();
    const dialog = screen.getByTestId('tools-enable-reads-dialog');
    expect(within(dialog).getByText('hudu__get_asset')).toBeTruthy();
    expect(within(dialog).queryByText('hudu__list_assets')).toBeNull();
    expect(within(dialog).queryByText('hudu__get_secret')).toBeNull();
    expect(within(dialog).queryByText('hudu__delete_asset')).toBeNull();

    await user.click(screen.getByTestId('tools-enable-reads-confirm'));
    await waitFor(() => expect(bulkTools).toHaveBeenCalled());
  });

  it('Enable Reads confirmation can be cancelled without calling the bulk route', async () => {
    const user = userEvent.setup();
    renderTable([tool()]);
    await user.click(screen.getByTestId('tools-enable-reads'));
    expect(screen.getByTestId('tools-enable-reads-dialog')).toBeTruthy();
    await user.click(screen.getByText('Cancel'));
    expect(screen.queryByTestId('tools-enable-reads-dialog')).toBeNull();
    expect(bulkTools).not.toHaveBeenCalled();
  });

  it('Enable Reads confirmation disables the confirm button with nothing eligible', async () => {
    const user = userEvent.setup();
    renderTable([tool({ enabled: true })]);
    await user.click(screen.getByTestId('tools-enable-reads'));
    const confirmButton = screen.getByTestId('tools-enable-reads-confirm') as HTMLButtonElement;
    expect(confirmButton.getAttribute('aria-disabled')).toBe('true');
  });

  it('clicking Test hands the tool to the drawer instead of calling the API itself', async () => {
    const user = userEvent.setup();
    const onTest = vi.fn();
    render(<DiscoveredToolsTable sourceId="s-1" tools={[tool({ enabled: true })]} onChanged={vi.fn()} onTest={onTest} />);
    await user.click(screen.getByTestId('tool-row-t-1-test'));
    expect(onTest).toHaveBeenCalledWith(expect.objectContaining({ id: 't-1' }));
    expect(patchSourceTool).not.toHaveBeenCalled();
  });

  it('a FAILED patch does not report a change, and leaves the row usable again', async () => {
    const user = userEvent.setup();
    patchSourceTool.mockRejectedValueOnce(new ActionError('Forbidden', 403));
    const onChanged = renderTable([tool()]);

    await user.click(screen.getByTestId('tool-row-t-1-enabled'));

    await waitFor(() => expect(patchSourceTool).toHaveBeenCalled());
    // The caller must not refetch as if it worked…
    expect(onChanged).not.toHaveBeenCalled();
    // …and the control must not be left permanently disabled by the busy flag.
    await waitFor(() =>
      expect((screen.getByTestId('tool-row-t-1-enabled') as HTMLButtonElement).disabled).toBe(false),
    );
  });

  it('a FAILED bulk action does not report a change either', async () => {
    const user = userEvent.setup();
    bulkTools.mockRejectedValueOnce(new ActionError('Forbidden', 403));
    const onChanged = renderTable([tool()]);

    await user.click(screen.getByTestId('tools-enable-reads'));
    await user.click(screen.getByTestId('tools-enable-reads-confirm'));

    await waitFor(() => expect(bulkTools).toHaveBeenCalled());
    expect(onChanged).not.toHaveBeenCalled();
  });

  it('renders the empty state rather than a headerless table', () => {
    renderTable([]);
    expect(screen.getByTestId('tools-empty')).toBeTruthy();
  });
});

describe('DiscoveredToolsTable — openapi columns (#5217)', () => {
  const opTool = (id: string, annotations: Record<string, unknown>) =>
    tool({ id, qualifiedName: `v__${id}`, annotations });

  it('shows Method and Path columns for an openapi source', () => {
    render(
      <DiscoveredToolsTable
        sourceId="s-1"
        kind="openapi"
        tools={[
          opTool('t-1', { operation: { method: 'get', path: '/assets/{id}', operationId: 'getAsset', params: [], body: null, declaredServer: null } }),
          opTool('t-2', {}),
        ]}
        onChanged={vi.fn()}
        onTest={vi.fn()}
      />,
    );
    expect(screen.getAllByText('Method').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Path').length).toBeGreaterThan(0);
    expect(screen.getByTestId('tool-row-t-1-method').textContent).toBe('GET');
    const path = screen.getByTestId('tool-row-t-1-path');
    expect(path.textContent).toBe('/assets/{id}');
    expect(path.getAttribute('title')).toBe('/assets/{id}');
    // A row from before this wave has no binding: empty cells, no crash.
    expect(screen.getByTestId('tool-row-t-2-method').textContent).toBe('');
    expect(screen.getByTestId('tool-row-t-2-path').textContent).toBe('');
  });

  it('ignores a malformed binding', () => {
    render(
      <DiscoveredToolsTable
        sourceId="s-1"
        kind="openapi"
        tools={[opTool('t-3', { operation: { method: 42, path: null } })]}
        onChanged={vi.fn()}
        onTest={vi.fn()}
      />,
    );
    expect(screen.getByTestId('tool-row-t-3-method').textContent).toBe('');
  });

  it('renders neither column for an mcp source', () => {
    renderTable([tool()]);
    expect(screen.queryByText('Method')).toBeNull();
    expect(screen.queryByTestId('tool-row-t-1-method')).toBeNull();
    expect(screen.queryByTestId('tool-row-t-1-path')).toBeNull();
  });

  // jsdom measures nothing: these hold what lets a narrow window fit the controls.
  describe('a narrow window', () => {
    it('lets the list of tiers shrink, and its row and the buttons above the list wrap', () => {
      renderTable([tool()]);
      const select = screen.getByTestId('tool-card-t-1-tier');
      expect(select).toHaveClass('min-w-0', 'max-w-full');
      expect(select.parentElement).toHaveClass('min-w-0', 'max-w-full', 'flex-wrap');
      expect(select.parentElement!.parentElement).toHaveClass('flex-wrap');
      expect(screen.getByTestId('tools-enable-reads').parentElement).toHaveClass('flex-wrap');
    });

    it('keeps the switch and the actions of the table in view at its right edge, and the name wraps', () => {
      renderTable([tool()]);
      const row = screen.getByTestId('tool-row-t-1');
      const [flags, enabled, actions] = within(row).getAllByRole('cell').slice(-3);
      const [flagsHead, enabledHead, actionsHead] = screen.getAllByRole('columnheader').slice(-3);
      expect(flags).not.toHaveClass('sticky');
      expect(flagsHead).toHaveTextContent('Flags');
      expect(enabled).toContainElement(screen.getByTestId('tool-row-t-1-enabled'));
      expect(enabledHead).toHaveTextContent('Enabled');
      expect(actions).toContainElement(screen.getByTestId('tool-row-t-1-test'));
      expect(actionsHead).toHaveTextContent('Actions');
      // The switch stands beside the actions: as far from the edge as these are wide.
      for (const cell of [actions, actionsHead]) expect(cell).toHaveClass('sticky', 'right-0', 'w-24', 'min-w-24', 'bg-card');
      for (const cell of [enabled, enabledHead]) expect(cell).toHaveClass('sticky', 'right-24', 'bg-card');
      expect(within(row).getByText('hudu__get_asset')).toHaveClass('break-all');
    });

    it('pans a button beside the tier out from under the columns that stay, for the keyboard only', async () => {
      const user = userEvent.setup();
      renderTable([tool()]);
      await user.selectOptions(screen.getByTestId('tool-row-t-1-tier'), '2');
      const save = screen.getByTestId('tool-row-t-1-tier-save');
      const discard = screen.getByTestId('tool-row-t-1-tier-discard');
      const scroller = screen.getByTestId('responsive-table-desktop');
      // "Discard" ends 30 px after the switch begins; "Save" is clear of it.
      const at = (el: Element, left: number, right: number) => vi.spyOn(el, 'getBoundingClientRect').mockReturnValue({ left, right } as DOMRect);
      at(screen.getByTestId('tool-row-t-1-enabled').closest('td')!, 100, 180);
      at(save, 20, 60);
      at(discard, 70, 130);
      const byKeyboard = vi.spyOn(Element.prototype, 'matches');
      try {
        // A button that moves while it is pressed gets no click.
        byKeyboard.mockReturnValue(false);
        act(() => discard.focus());
        expect(scroller.scrollLeft).toBe(0);
        byKeyboard.mockReturnValue(true);
        act(() => save.focus());
        expect(scroller.scrollLeft).toBe(0);
        act(() => discard.focus());
        expect(scroller.scrollLeft).toBe(38);
      } finally {
        byKeyboard.mockRestore();
      }
    });
  });

  describe('sorting and pages', () => {
    beforeEach(() => window.history.replaceState({}, '', '/settings/tool-sources/s-1'));
    const shown = () => screen.getAllByTestId(/^tool-row-[^-]+$/).map((row) => row.getAttribute('data-testid')!.replace('tool-row-', ''));

    it('sorts by name, tier and whether a tool is on, and keeps the order in the address', async () => {
      const user = userEvent.setup();
      renderTable([
        tool({ id: 'b', qualifiedName: 'x__bravo', tier: 1, enabled: false }),
        tool({ id: 'a', qualifiedName: 'x__alpha', tier: 3, enabled: true }),
        tool({ id: 'c', qualifiedName: 'x__charlie', tier: 2, enabled: false }),
      ]);
      await user.click(screen.getByTestId('tools-sort-name'));
      expect(shown()).toEqual(['a', 'b', 'c']);
      expect(window.location.hash).toBe('#sort=name');
      await user.click(screen.getByTestId('tools-sort-tier'));
      expect(shown()).toEqual(['b', 'c', 'a']);
      // The tools that are on stand first.
      await user.click(screen.getByTestId('tools-sort-enabled'));
      expect(shown()).toEqual(['a', 'b', 'c']);
      // The cards of a narrow page have no headers.
      await user.selectOptions(screen.getByTestId('tools-sort'), 'name:desc');
      expect(shown()).toEqual(['c', 'b', 'a']);
    });

    it('has pages, and the box above the list selects the page on screen only', async () => {
      const user = userEvent.setup();
      renderTable(Array.from({ length: 60 }, (_, i) => tool({ id: `t${i}`, qualifiedName: `x__${i}` })));
      expect(shown()).toHaveLength(50);
      await user.click(screen.getByTestId('tools-pager-next'));
      expect(shown()).toHaveLength(10);
      await user.click(screen.getByTestId('tools-select-all'));
      expect(screen.getByTestId('tool-row-t59-select')).toBeChecked();
      await user.click(screen.getByTestId('tools-pager-prev'));
      expect(screen.getByTestId('tool-row-t0-select')).not.toBeChecked();
    });
  });
});
