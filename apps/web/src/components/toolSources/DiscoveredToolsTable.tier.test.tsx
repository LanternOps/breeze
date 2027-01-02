/**
 * The risk tier of a tool, by keyboard: looking through the list sends nothing,
 * "Save" beside it does, and the focus never falls out of the row.
 */
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const showToast = vi.hoisted(() => vi.fn());
vi.mock('../shared/Toast', () => ({ showToast }));
const patchSourceTool = vi.hoisted(() => vi.fn());
const listSourceTools = vi.hoisted(() => vi.fn());
vi.mock('./api', () => ({ patchSourceTool, listSourceTools, bulkTools: vi.fn() }));
vi.mock('../../stores/auth', () => ({ useAuthStore: (select: (state: unknown) => unknown) => select({ user: null }), fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn() }));

import { useState } from 'react';
import { DiscoveredToolsTable } from './DiscoveredToolsTable';
import { ActionError } from '../../lib/runAction';
import type { ToolSourceToolDto } from './api';

const tool = (id: string, overrides: Partial<ToolSourceToolDto> = {}): ToolSourceToolDto => ({
  id, sourceId: 's-1', name: id, qualifiedName: `hudu__${id}`, description: '', inputSchema: {}, annotations: {}, proposedTier: 1, tier: 1,
  enabled: false, reviewNeeded: false, revision: 'rev-1', discoveredAt: '2026-10-16T00:00:00.000Z', removedAt: null, lastError: null, ...overrides,
});

let setTools: (tools: ToolSourceToolDto[]) => void;
let onServer: ToolSourceToolDto[] | null = null;
function Page({ initial, canChange }: { initial: ToolSourceToolDto[]; canChange: boolean }) {
  const [tools, set] = useState(initial);
  setTools = set;
  // The server has what the page shows, unless a test says otherwise.
  listSourceTools.mockImplementation(async () => onServer ?? tools);
  return <DiscoveredToolsTable sourceId="s-1" tools={tools} canChange={canChange} updateTools={set} onChanged={vi.fn()} onTest={vi.fn()} />;
}
const show = (tools: ToolSourceToolDto[], canChange = true) => render(<Page initial={tools} canChange={canChange} />);

const tier = (id: string) => screen.getByTestId<HTMLSelectElement>(`tool-row-${id}-tier`);
const save = (id: string) => screen.getByTestId(`tool-row-${id}-tier-save`);
const discard = (id: string) => screen.getByTestId(`tool-row-${id}-tier-discard`);
const noSave = (id: string) => expect(screen.queryByTestId(`tool-row-${id}-tier-save`)).toBeNull();

function held() {
  let answer!: (value: ToolSourceToolDto) => void;
  let refuse!: (reason: unknown) => void;
  patchSourceTool.mockImplementationOnce(() => new Promise((resolve, reject) => { answer = resolve; refuse = reject; }));
  return { answer: (value: ToolSourceToolDto) => act(async () => answer(value)), refuse: (reason: unknown) => act(async () => refuse(reason)) };
}

beforeEach(() => {
  vi.clearAllMocks();
  onServer = null;
  patchSourceTool.mockImplementation(async (_f, _s, id, body) => tool(id, body));
});

describe('the risk tier of a tool', () => {
  it('sends nothing while somebody looks through the list, nor on Enter in it', async () => {
    const user = userEvent.setup();
    show([tool('a')]);
    await user.selectOptions(tier('a'), '2');
    await user.selectOptions(tier('a'), '3');
    tier('a').focus();
    await user.keyboard('{Enter}');

    expect(patchSourceTool).not.toHaveBeenCalled();
    expect(tier('a')).toHaveValue('3');
    expect(tier('a')).toHaveAccessibleDescription('Not saved');
    expect(screen.getByTestId('tools-tier-status')).toHaveTextContent('hudu__a: the risk tier is not saved yet');
  });

  it('has the status region in the page before there is something to say', () => {
    show([tool('a')]);
    expect(screen.getByTestId('tools-tier-status')).toHaveAttribute('role', 'status');
    expect(screen.getByTestId('tools-tier-status')).toBeEmptyDOMElement();
    noSave('a');
  });

  it('Tab goes from the list to Save, and Enter there saves once and gives the focus back to the list', async () => {
    const user = userEvent.setup();
    const request = held();
    show([tool('a')]);
    await user.selectOptions(tier('a'), '3');
    tier('a').focus();
    await user.tab();
    expect(save('a')).toHaveFocus();
    await user.keyboard('{Enter}{Enter}');

    expect(patchSourceTool).toHaveBeenCalledTimes(1);
    expect(patchSourceTool.mock.calls[0]!.slice(1)).toEqual(['s-1', 'a', { tier: 3 }]);
    expect(save('a')).toHaveAttribute('aria-disabled', 'true');
    expect(save('a')).toBeEnabled();
    expect(save('a')).toHaveFocus();

    // What is being saved stays as it is until the answer.
    await user.selectOptions(tier('a'), '2');
    expect(tier('a')).toHaveValue('3');
    save('a').focus();

    await request.answer(tool('a', { tier: 3 }));
    noSave('a');
    expect(tier('a')).toHaveValue('3');
    expect(tier('a')).toHaveFocus();
    expect(screen.getByTestId('tools-tier-status')).toBeEmptyDOMElement();
  });

  it('leaves the focus alone when the person went on before the answer', async () => {
    const user = userEvent.setup();
    const request = held();
    show([tool('a'), tool('b')]);
    await user.selectOptions(tier('a'), '2');
    await user.click(save('a'));
    tier('b').focus();
    await request.answer(tool('a', { tier: 2 }));
    expect(tier('b')).toHaveFocus();
  });

  it('keeps the choice and the focus on Save when the server refuses, for another try', async () => {
    const user = userEvent.setup();
    const request = held();
    show([tool('a')]);
    await user.selectOptions(tier('a'), '2');
    save('a').focus();
    await user.keyboard('{Enter}');
    await request.refuse(new ActionError('Forbidden', 403));

    expect(tier('a')).toHaveValue('2');
    expect(save('a')).toHaveFocus();
    expect(save('a')).not.toHaveAttribute('aria-disabled', 'true');
    await user.keyboard('{Enter}');
    await waitFor(() => expect(patchSourceTool).toHaveBeenCalledTimes(2));
  });

  it('Discard takes the choice back, sends nothing, and the focus goes to the list', async () => {
    const user = userEvent.setup();
    show([tool('a')]);
    await user.selectOptions(tier('a'), '2');
    discard('a').focus();
    await user.keyboard('{Enter}');

    expect(tier('a')).toHaveValue('1');
    expect(tier('a')).toHaveFocus();
    noSave('a');
    expect(patchSourceTool).not.toHaveBeenCalled();
  });

  it('two rows keep their own choice, and one answer does not free the other', async () => {
    const user = userEvent.setup();
    show([tool('a'), tool('b')]);
    await user.selectOptions(tier('a'), '2');
    await user.selectOptions(tier('b'), '3');
    const first = held();
    await user.click(save('a'));
    const second = held();
    await user.click(save('b'));
    await first.answer(tool('a', { tier: 2 }));
    noSave('a');
    await user.click(save('b'));
    expect(patchSourceTool).toHaveBeenCalledTimes(2);
    await second.answer(tool('b', { tier: 3 }));
    noSave('b');
  });

  it('does not turn a tool on while its new tier is not saved', async () => {
    const user = userEvent.setup();
    show([tool('a'), tool('on', { enabled: true })]);
    await user.selectOptions(tier('a'), '3');
    await user.selectOptions(tier('on'), '3');
    expect(screen.getByTestId('tool-row-a-enabled')).toBeDisabled();
    expect(screen.getByTestId('tool-row-a-enabled')).toHaveAttribute('title', 'Save or discard the risk tier first');
    expect(screen.getByTestId('tool-row-on-enabled')).toBeEnabled();
    await user.click(discard('a'));
    expect(screen.getByTestId('tool-row-a-enabled')).toBeEnabled();
  });

  it('can confirm the same tier for a tool that needs review', async () => {
    const user = userEvent.setup();
    show([tool('a', { reviewNeeded: true })]);
    await user.selectOptions(tier('a'), '2');
    await user.selectOptions(tier('a'), '1');
    await user.click(save('a'));
    expect(patchSourceTool.mock.calls[0]!.slice(1)).toEqual(['s-1', 'a', { tier: 1 }]);
  });

  describe('of a tool that needs review, when the tier that is shown is right', () => {
    const confirm = (id: string, surface = 'row') => screen.queryByTestId(`tool-${surface}-${id}-tier-confirm`);

    it.each(['row', 'card'])('is confirmed with one button in the %s, and the focus goes on at the list', async (surface) => {
      const user = userEvent.setup();
      const request = held();
      show([tool('a', { tier: 2, reviewNeeded: true })]);
      const button = confirm('a', surface)!;
      expect(button).toHaveTextContent('Confirm tier');
      expect(button).toHaveAccessibleName('Confirm tier: hudu__a');
      button.focus();
      await user.keyboard('{Enter}{Enter}');
      expect(patchSourceTool).toHaveBeenCalledTimes(1);
      expect(patchSourceTool.mock.calls[0]!.slice(1)).toEqual(['s-1', 'a', { tier: 2 }]);
      expect(button).toHaveAttribute('aria-disabled', 'true');
      expect(button).toHaveFocus();
      await request.answer(tool('a', { tier: 2 }));
      expect(confirm('a', surface)).toBeNull();
      expect(screen.getByTestId(`tool-${surface}-a-tier`)).toHaveFocus();
      expect(screen.getByTestId(`tool-${surface}-a-enabled`)).toBeEnabled();
    });

    it('keeps the button when the server refuses', async () => {
      const user = userEvent.setup();
      patchSourceTool.mockRejectedValueOnce(new ActionError('no', 500));
      show([tool('a', { reviewNeeded: true })]);
      await user.click(confirm('a')!);
      await waitFor(() => expect(confirm('a')).not.toHaveAttribute('aria-disabled'));
      expect(confirm('a')).toHaveFocus();
    });

    it.each([
      ['its definition', { revision: 'rev-2' }],
      ['its tier', { tier: 3 as const }],
      ['the tool, which is gone', { removedAt: '2026-10-17T00:00:00.000Z' }],
    ])('sends nothing when somebody changed %s meanwhile, and shows the tool as it is now', async (_what, now) => {
      const user = userEvent.setup();
      show([tool('a', { reviewNeeded: true })]);
      onServer = [tool('a', { reviewNeeded: true, ...now })];
      await user.click(confirm('a')!);
      await waitFor(() => expect(showToast).toHaveBeenCalledWith({ type: 'warning', message: 'hudu__a has changed meanwhile, so its risk tier was not saved. Look at it again.' }));
      expect(patchSourceTool).not.toHaveBeenCalled();
      expect(tier('a')).toHaveValue(String('tier' in now ? now.tier : 1));
    });

    it('sends nothing when the tool cannot be read again', async () => {
      const user = userEvent.setup();
      show([tool('a', { reviewNeeded: true })]);
      listSourceTools.mockRejectedValue(new ActionError('no', 500));
      await user.click(confirm('a')!);
      await waitFor(() => expect(confirm('a')).not.toHaveAttribute('aria-disabled'));
      expect(listSourceTools).toHaveBeenCalled();
      expect(patchSourceTool).not.toHaveBeenCalled();
    });

    it('gives way to Save while another tier is chosen', async () => {
      const user = userEvent.setup();
      show([tool('a', { reviewNeeded: true })]);
      await user.selectOptions(tier('a'), '2');
      expect(confirm('a')).toBeNull();
      await user.click(discard('a'));
      expect(confirm('a')).toBeInTheDocument();
    });

    it('is not offered for a tool without a review, a removed one, or to a person who may only look', () => {
      const { unmount } = show([tool('a'), tool('b', { reviewNeeded: true, removedAt: '2026-10-16T00:00:00.000Z' })]);
      expect(confirm('a')).toBeNull();
      expect(confirm('b')).toBeNull();
      unmount();
      show([tool('a', { reviewNeeded: true })], false);
      expect(confirm('a')).toBeNull();
    });
  });

  it('drops a choice that was made for an older definition of the tool', async () => {
    const user = userEvent.setup();
    show([tool('a')]);
    await user.selectOptions(tier('a'), '2');
    act(() => setTools([tool('a', { revision: 'rev-2', reviewNeeded: true })]));
    expect(tier('a')).toHaveValue('1');
    noSave('a');
  });

  it('says that a choice was dropped because the tool changed meanwhile, until the next choice', async () => {
    const user = userEvent.setup();
    show([tool('a')]);
    await user.selectOptions(tier('a'), '2');
    act(() => setTools([tool('a', { revision: 'rev-2', reviewNeeded: true })]));
    expect(screen.getByTestId('tools-tier-status')).toHaveTextContent('Changed meanwhile, so your choice of risk tier was not kept: hudu__a');
    expect(tier('a')).toHaveAccessibleDescription('Your choice was not kept: the tool has changed');
    await user.selectOptions(tier('a'), '3');
    expect(tier('a')).toHaveAccessibleDescription('Not saved');
  });

  it('reads out what happened last: a choice in another row, and then a choice that was dropped there', async () => {
    const user = userEvent.setup();
    const status = screen.getByTestId.bind(screen, 'tools-tier-status');
    const changed = (id: string) => tool(id, { revision: 'rev-2', reviewNeeded: true });
    show([tool('a'), tool('b'), tool('c')]);
    await user.selectOptions(tier('a'), '2');
    act(() => setTools([changed('a'), tool('b'), tool('c')]));
    expect(status()).toHaveTextContent('was not kept: hudu__a');

    await user.selectOptions(tier('b'), '2');
    expect(status()).toHaveTextContent('hudu__b: the risk tier is not saved yet');
    // The row itself still says it.
    expect(tier('a')).toHaveAccessibleDescription('Your choice was not kept: the tool has changed');

    act(() => setTools([changed('a'), changed('b'), tool('c')]));
    expect(status()).toHaveTextContent('Changed meanwhile, so your choice of risk tier was not kept: hudu__b');

    await user.selectOptions(tier('c'), '2');
    await user.click(discard('c'));
    expect(status()).toBeEmptyDOMElement();

    // Chosen anew and dropped anew, the first row is news again.
    await user.selectOptions(tier('a'), '3');
    expect(status()).toHaveTextContent('hudu__a: the risk tier is not saved yet');
    act(() => setTools([tool('a', { revision: 'rev-3', reviewNeeded: true }), changed('b'), tool('c')]));
    expect(status()).toHaveTextContent('Changed meanwhile, so your choice of risk tier was not kept: hudu__a');
  });

  it('does not put a choice over the tier that a colleague set meanwhile', async () => {
    const user = userEvent.setup();
    show([tool('a')]);
    await user.selectOptions(tier('a'), '2');
    act(() => setTools([tool('a', { tier: 3 })]));
    expect(tier('a')).toHaveValue('3');
    noSave('a');
  });

  it('forgets a choice that was taken back in the list', async () => {
    const user = userEvent.setup();
    show([tool('a')]);
    await user.selectOptions(tier('a'), '2');
    await user.selectOptions(tier('a'), '1');
    noSave('a');
    act(() => setTools([tool('a', { tier: 3 })]));
    expect(tier('a')).toHaveValue('3');
    noSave('a');
    expect(screen.getByTestId('tools-tier-status')).toBeEmptyDOMElement();
  });

  it('keeps a tool with a tier that is not saved out of the bulk actions', async () => {
    const user = userEvent.setup();
    show([tool('a'), tool('b')]);
    await user.click(screen.getByTestId('tool-row-a-select'));
    await user.selectOptions(tier('a'), '3');
    const box = screen.getByTestId('tool-row-a-select');
    expect(box).toBeDisabled();
    expect(box).not.toBeChecked();
    expect(box).toHaveAttribute('title', 'Save or discard the risk tier first');
    await user.click(screen.getByTestId('tools-select-all'));
    expect(box).not.toBeChecked();
    expect(screen.getByTestId('tool-row-b-select')).toBeChecked();

    await user.click(screen.getByTestId('tools-enable-reads'));
    expect(screen.getByTestId('tools-enable-reads-confirm')).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByTestId('tools-enable-reads-tier-first')).toHaveTextContent('Save or discard the risk tier first: hudu__a');
  });

  it('the switch of a tool waits while its tier is saved', async () => {
    const user = userEvent.setup();
    const request = held();
    show([tool('a', { enabled: true })]);
    await user.selectOptions(tier('a'), '2');
    await user.click(save('a'));
    const box = screen.getByTestId('tool-row-a-enabled');
    expect(box).toHaveAttribute('aria-disabled', 'true');
    // It keeps its place in the Tab order, and a press there sends nothing.
    await user.tab();
    await user.tab();
    expect(box).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(patchSourceTool).toHaveBeenCalledTimes(1);
    await request.answer(tool('a', { tier: 2, enabled: true }));
    expect(box).toHaveFocus();
    expect(box).not.toHaveAttribute('aria-disabled');
  });

  it('offers no Save to a person who may only look', () => {
    show([tool('a')], false);
    expect(tier('a')).toBeDisabled();
    noSave('a');
  });

  it('works the same in the card of a small screen', async () => {
    const user = userEvent.setup();
    show([tool('a')]);
    await user.selectOptions(screen.getByTestId('tool-card-a-tier'), '2');
    screen.getByTestId('tool-card-a-tier-save').focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(screen.queryByTestId('tool-card-a-tier-save')).toBeNull());
    expect(screen.getByTestId('tool-card-a-tier')).toHaveFocus();
  });

  it('asks before the page is left with a tier that is not saved', async () => {
    const user = userEvent.setup();
    show([tool('a')]);
    const leave = () => {
      const event = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    };
    expect(leave()).toBe(false);
    await user.selectOptions(tier('a'), '2');
    expect(leave()).toBe(true);
  });
});

describe('the controls of a row', () => {
  it('say which tool they act on', async () => {
    const user = userEvent.setup();
    show([tool('a'), tool('b')]);
    for (const id of ['a', 'b']) {
      const row = within(screen.getByTestId(`tool-row-${id}`));
      await user.selectOptions(tier(id), '2');
      expect(row.getByRole('combobox', { name: `Risk tier: hudu__${id}` })).toBe(tier(id));
      expect(row.getByRole('switch', { name: `Enabled: hudu__${id}` })).toBeTruthy();
      expect(row.getByRole('button', { name: `Test: hudu__${id}` })).toBeTruthy();
      expect(row.getByRole('button', { name: `Save: risk tier of hudu__${id}` })).toBe(save(id));
      expect(row.getByRole('button', { name: `Discard: risk tier of hudu__${id}` })).toBe(discard(id));
    }
  });

  it('the switch keeps the focus while it saves, and a second press sends nothing', async () => {
    const user = userEvent.setup();
    const request = held();
    show([tool('a')]);
    const box = screen.getByTestId('tool-row-a-enabled');
    box.focus();
    await user.keyboard('{Enter}{Enter}');
    expect(patchSourceTool).toHaveBeenCalledTimes(1);
    expect(box).toBeEnabled();
    expect(box).toHaveAttribute('aria-disabled', 'true');
    expect(box).toHaveFocus();
    await request.answer(tool('a', { enabled: true }));
    expect(box).toHaveFocus();
    expect(box).not.toHaveAttribute('aria-disabled');
  });

  it('a tool that needs review cannot be turned on again: the focus goes from its switch to its tier', async () => {
    const user = userEvent.setup();
    patchSourceTool.mockResolvedValueOnce(tool('a', { reviewNeeded: true, enabled: false }));
    show([tool('a', { reviewNeeded: true, enabled: true })]);
    screen.getByTestId('tool-row-a-enabled').focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(screen.getByTestId('tool-row-a-enabled')).toBeDisabled());
    expect(tier('a')).toHaveFocus();
  });
});
