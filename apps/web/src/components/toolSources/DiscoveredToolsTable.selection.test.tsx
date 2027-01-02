import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useEffect, useState } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const showToast = vi.hoisted(() => vi.fn());
vi.mock('../shared/Toast', () => ({ showToast }));
const patchSourceTool = vi.hoisted(() => vi.fn());
const listSourceTools = vi.hoisted(() => vi.fn());
vi.mock('./api', () => ({ patchSourceTool, listSourceTools, bulkTools: vi.fn() }));
vi.mock('../../stores/auth', () => ({ useAuthStore: (select: (state: unknown) => unknown) => select({ user: null }), fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn() }));

import { DiscoveredToolsTable } from './DiscoveredToolsTable';
import { ActionError } from '../../lib/runAction';
import type { ToolSourceToolDto } from './api';
import { orgScopeChanged } from '../../lib/orgScopeStamp';

const tool = (id: string, over: Partial<ToolSourceToolDto> = {}): ToolSourceToolDto => ({
  id, sourceId: 's-1', name: id, qualifiedName: `hudu__${id}`, description: '', inputSchema: {}, annotations: {}, proposedTier: 1, tier: 1,
  enabled: false, reviewNeeded: false, revision: 'r', discoveredAt: '2026-10-16T00:00:00.000Z', removedAt: null, lastError: null, ...over,
});
const TOOLS = [
  tool('read_asset'),
  tool('create_asset', { tier: 2 }),
  tool('delete_asset', { tier: 3 }),
  tool('is_on', { enabled: true }),
  tool('changed', { reviewNeeded: true }),
  tool('gone', { removedAt: '2026-12-01T00:00:00Z' }),
];
/** The page around the table: it keeps the tools and takes in what the table learns. */
function Page({ tools, canChange, onChanged }: { tools: ToolSourceToolDto[]; canChange: boolean; onChanged: () => void }) {
  const [rows, setRows] = useState(tools);
  useEffect(() => setRows(tools), [tools]);
  return <DiscoveredToolsTable sourceId="s-1" tools={rows} canChange={canChange} updateTools={setRows} onChanged={onChanged} onTest={vi.fn()} />;
}
const show = (tools = TOOLS, canChange = true) => {
  const onChanged = vi.fn();
  listSourceTools.mockResolvedValue(tools);
  const view = render(<Page tools={tools} canChange={canChange} onChanged={onChanged} />);
  return { onChanged, leave: view.unmount, again: (next: ToolSourceToolDto[]) => {
    listSourceTools.mockResolvedValue(next);
    view.rerender(<Page tools={next} canChange={canChange} onChanged={onChanged} />);
  } };
};
const tick = (id: string) => fireEvent.click(screen.getByTestId(`tool-row-${id}-select`));
const ask = () => {
  fireEvent.click(screen.getByTestId('tools-bulk-action-enable'));
  return screen.getByTestId('tools-enable-selected-dialog');
};

describe('DiscoveredToolsTable selection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    patchSourceTool.mockImplementation(async (_f, _s, id) => tool(id, { enabled: true }));
  });

  it('asks once, says how many are enabled and which change something, then sends each', async () => {
    const { onChanged } = show();
    tick('read_asset');
    tick('create_asset');
    tick('delete_asset');
    const dialog = ask();
    expect(dialog).toHaveTextContent('Enable 3 tools?');
    expect(patchSourceTool).not.toHaveBeenCalled();
    const acts = within(dialog).getByTestId('tools-enable-selected-acts');
    expect(acts).toHaveTextContent('2 of them can change something');
    expect(acts).toHaveTextContent('hudu__create_asset');
    expect(acts).toHaveTextContent('hudu__delete_asset');
    expect(acts).not.toHaveTextContent('hudu__read_asset');
    expect(within(dialog).getByTestId('tools-enable-selected-reads')).toHaveTextContent('1 is set to read-only in Breeze');
    expect(within(dialog).getByTestId('tools-enable-selected-reads')).toHaveTextContent('hudu__read_asset');
    // Breeze knows the tier someone set, not what the provider does.
    expect(dialog).toHaveTextContent('Breeze does not check what a call does at the provider');

    fireEvent.click(screen.getByTestId('tools-enable-selected-confirm'));
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
    expect(patchSourceTool.mock.calls.map((c) => c.slice(1))).toEqual([
      ['s-1', 'read_asset', { enabled: true }], ['s-1', 'create_asset', { enabled: true }], ['s-1', 'delete_asset', { enabled: true }],
    ]);
    expect(showToast).toHaveBeenCalledTimes(1);
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message: '3 enabled' }));
    await waitFor(() => expect(screen.queryByTestId('tools-enable-selected-dialog')).not.toBeInTheDocument());
  });

  it('describes a selected tool as it is now, not as it was when ticked', () => {
    const { again } = show();
    tick('read_asset');
    tick('delete_asset');
    again(TOOLS.map((row) => (row.id === 'read_asset' ? { ...row, tier: 3 as const } : row.id === 'delete_asset' ? { ...row, tier: 1 as const } : row)));
    const dialog = ask();
    expect(within(dialog).getByTestId('tools-enable-selected-acts')).toHaveTextContent('hudu__read_asset');
    expect(within(dialog).getByTestId('tools-enable-selected-reads')).toHaveTextContent('hudu__delete_asset');
  });

  it('selects all from the cards of a phone too', () => {
    show();
    fireEvent.click(screen.getByTestId('tools-select-all-cards'));
    expect(screen.getByTestId('tools-bulk-count')).toHaveTextContent('3 selected');
  });

  it('sends nothing when the question is cancelled', () => {
    show();
    tick('create_asset');
    fireEvent.click(within(screen.getByRole('dialog', { name: (ask(), /Enable 1 tool\?/) })).getByRole('button', { name: 'Cancel' }));
    expect(patchSourceTool).not.toHaveBeenCalled();
    expect(screen.getByTestId('tool-row-create_asset-select')).toBeChecked();
  });

  it('selects all that can be enabled, and only those', () => {
    show();
    fireEvent.click(screen.getByTestId('tools-select-all'));
    expect(screen.getByTestId('tools-bulk-count')).toHaveTextContent('3 selected');
    for (const id of ['is_on', 'changed', 'gone']) expect(screen.getByTestId(`tool-row-${id}-select`)).toBeDisabled();
    expect(screen.getByTestId('tool-row-changed-select')).toHaveAttribute('title', expect.stringContaining('risk tier first'));
  });

  it('names the tools that were refused, and keeps them selected for another try', async () => {
    patchSourceTool.mockImplementation(async (_f, _s, id) => {
      if (id === 'create_asset') throw new ActionError('Review the tool first', 422);
      return tool(id, { enabled: true });
    });
    const { onChanged, again } = show();
    tick('read_asset');
    tick('create_asset');
    ask();
    fireEvent.click(screen.getByTestId('tools-enable-selected-confirm'));
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    expect(showToast).toHaveBeenCalledTimes(1);
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning', message: '1 of 2 enabled', detail: expect.stringContaining('hudu__create_asset') }));
    again(TOOLS.map((row) => (row.id === 'read_asset' ? { ...row, enabled: true } : row)));
    await waitFor(() => expect(screen.getByTestId('tools-bulk-count')).toHaveTextContent('1 selected'));
    expect(screen.getByTestId('tool-row-create_asset-select')).toBeChecked();
  });

  it('gives the reason when none could be enabled', async () => {
    patchSourceTool.mockRejectedValue(new ActionError('Verify with your second factor', 403));
    show();
    tick('read_asset');
    ask();
    fireEvent.click(screen.getByTestId('tools-enable-selected-confirm'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({ type: 'error', message: 'Verify with your second factor' }));
  });

  it('offers no selection to someone who may not change the source', () => {
    show(TOOLS, false);
    expect(screen.queryByRole('checkbox', { name: /^Select/ })).not.toBeInTheDocument();
  });

  const confirm = () => fireEvent.click(screen.getByTestId('tools-enable-selected-confirm'));
  const FIVE = ['one', 'two', 'three', 'four', 'five'].map((id) => tool(id));
  const askForAllFive = () => {
    fireEvent.click(screen.getByTestId('tools-select-all'));
    ask();
  };
  /** Holds the second request back until it is answered here. */
  const holdSecond = () => {
    let answer = () => {};
    patchSourceTool.mockImplementation((_f, _s, id) => id === 'two'
      ? new Promise((resolve) => { answer = () => resolve(tool('two', { enabled: true })); })
      : Promise.resolve(tool(id, { enabled: true })));
    return async () => { await act(async () => { answer(); await new Promise((r) => setTimeout(r, 20)); }); };
  };

  it('shows the method of a tool that is set to read-only', () => {
    show([tool('drop', { annotations: { operation: { method: 'delete', path: '/assets/{id}' } } })]);
    tick('drop');
    expect(within(ask()).getByTestId('tools-enable-selected-reads')).toHaveTextContent('DELETE /assets/{id}');
  });

  it.each([
    ['its tier', { tier: 3 as const }, 'Tier 1 — Reads → Tier 3 — Asks first'],
    ['its definition', { revision: 'r2' }, 'definition changed'],
    ['its definition, unreviewed', { revision: 'r2', reviewNeeded: true }, 'needs review'],
    ['that it is offered', { removedAt: '2026-12-27T00:00:00Z' }, 'no longer available'],
  ])('sends nothing and asks again when somebody changed %s after the question', async (_what, change, said) => {
    const { onChanged } = show();
    tick('read_asset');
    tick('create_asset');
    ask();
    listSourceTools.mockResolvedValue(TOOLS.map((row) => (row.id === 'read_asset' ? { ...row, ...change } : row)));
    confirm();
    const notice = await screen.findByTestId('tools-enable-selected-changed');
    expect(notice).toHaveTextContent('Nothing was enabled');
    expect(notice).toHaveTextContent('hudu__read_asset');
    expect(notice).toHaveTextContent(said);
    expect(patchSourceTool).not.toHaveBeenCalled();
    expect(onChanged).not.toHaveBeenCalled();
  });

  it('asks again with the new facts, and enables on the second answer', async () => {
    show();
    tick('read_asset');
    ask();
    listSourceTools.mockResolvedValue(TOOLS.map((row) => (row.id === 'read_asset' ? { ...row, tier: 3 as const } : row)));
    confirm();
    expect(await screen.findByTestId('tools-enable-selected-acts')).toHaveTextContent('hudu__read_asset');
    expect(screen.queryByTestId('tools-enable-selected-reads')).not.toBeInTheDocument();
    // The second press of a double click must not answer a question nobody read.
    confirm();
    expect(patchSourceTool).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.getByTestId('tools-enable-selected-confirm')).toHaveAttribute('aria-disabled', 'false'), { timeout: 2000 });
    confirm();
    await waitFor(() => expect(patchSourceTool).toHaveBeenCalledTimes(1));
  });

  it('has nothing to confirm when the only tool is gone', async () => {
    show();
    tick('read_asset');
    ask();
    listSourceTools.mockResolvedValue(TOOLS.filter((row) => row.id !== 'read_asset'));
    confirm();
    expect(await screen.findByTestId('tools-enable-selected-changed')).toHaveTextContent('no longer available');
    await new Promise((r) => setTimeout(r, 900));
    expect(screen.getByTestId('tools-enable-selected-confirm')).toHaveAttribute('aria-disabled', 'true');
  });

  it('sends nothing when the tools cannot be read again, and says so', async () => {
    show();
    tick('read_asset');
    ask();
    listSourceTools.mockRejectedValue(new ActionError('boom', 500));
    confirm();
    expect(await screen.findByTestId('tools-enable-selected-unread')).toHaveTextContent('nothing was enabled');
    expect(patchSourceTool).not.toHaveBeenCalled();
    listSourceTools.mockResolvedValue(TOOLS);
    confirm();
    await waitFor(() => expect(patchSourceTool).toHaveBeenCalledTimes(1));
  });

  it('sends each request once on a double click', async () => {
    const { onChanged } = show();
    tick('read_asset');
    tick('create_asset');
    ask();
    const button = screen.getByTestId('tools-enable-selected-confirm');
    act(() => { button.click(); button.click(); });
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
    expect(listSourceTools).toHaveBeenCalledTimes(1);
    expect(patchSourceTool).toHaveBeenCalledTimes(2);
    expect(showToast).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['the page is left', (leave: () => void) => leave()],
    ['another organization is chosen', () => act(() => orgScopeChanged())],
  ])('stops before the next request when %s, and says what was done', async (_when, go) => {
    const answerSecond = holdSecond();
    const { leave, onChanged } = show(FIVE);
    askForAllFive();
    confirm();
    await waitFor(() => expect(patchSourceTool).toHaveBeenCalledTimes(2));
    go(leave);
    await answerSecond();
    expect(patchSourceTool).toHaveBeenCalledTimes(2);
    expect(showToast).toHaveBeenCalledTimes(1);
    expect(showToast).toHaveBeenCalledWith({ type: 'warning', message: '2 of 5 enabled', detail: expect.stringContaining('3 skipped: the page was left') });
    expect(onChanged).not.toHaveBeenCalled();
  });

  it('says what was enabled before the session ended', async () => {
    patchSourceTool.mockImplementation(async (_f, _s, id) => {
      if (id === 'three') throw new ActionError('Unauthorized', 401);
      return tool(id, { enabled: true });
    });
    show(FIVE);
    askForAllFive();
    confirm();
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({ type: 'warning', message: '2 of 5 enabled', detail: expect.stringContaining('3 skipped: your session ended') }));
    expect(patchSourceTool).toHaveBeenCalledTimes(3);
  });

  it('gives the reason and keeps the tools ticked when a second factor is asked for', async () => {
    patchSourceTool.mockRejectedValue(new ActionError('MFA required', 403, undefined, { error: 'MFA required' }));
    show();
    tick('read_asset');
    tick('create_asset');
    ask();
    confirm();
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({ type: 'error', message: 'MFA required' }));
    expect(showToast).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('tools-bulk-count')).toHaveTextContent('2 selected');
    expect(screen.queryByTestId('tools-enable-selected-dialog')).not.toBeInTheDocument();
  });
});
