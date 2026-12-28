import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const showToast = vi.hoisted(() => vi.fn());
vi.mock('../shared/Toast', () => ({ showToast }));
const patchSourceTool = vi.hoisted(() => vi.fn());
vi.mock('./api', () => ({ patchSourceTool, bulkTools: vi.fn() }));
vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn() }));

import { DiscoveredToolsTable } from './DiscoveredToolsTable';
import { ActionError } from '../../lib/runAction';
import type { ToolSourceToolDto } from './api';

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
const show = (tools = TOOLS, canChange = true) => {
  const onChanged = vi.fn();
  const view = render(<DiscoveredToolsTable sourceId="s-1" tools={tools} canChange={canChange} onChanged={onChanged} onTest={vi.fn()} />);
  return { onChanged, again: (next: ToolSourceToolDto[]) => view.rerender(<DiscoveredToolsTable sourceId="s-1" tools={next} canChange={canChange} onChanged={onChanged} onTest={vi.fn()} />) };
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
    expect(within(dialog).getByTestId('tools-enable-selected-reads')).toHaveTextContent('hudu__read_asset');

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
});
