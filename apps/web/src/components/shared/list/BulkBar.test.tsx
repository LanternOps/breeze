import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { BulkBar, gateBulkAction, type BulkBarProps, type BulkGate } from './BulkBar';
import type { ObjectAction, RowFacts } from './types';
import type { TickedRow } from './useListSelection';
import { ActionError } from '../../../lib/runAction';

const { showToast } = vi.hoisted(() => ({ showToast: vi.fn() }));
vi.mock('../Toast', () => ({ showToast }));

interface Fruit {
  id: string;
  name: string;
  kind: 'apple' | 'rock';
}

const facts = (kind: Fruit['kind']): RowFacts => ({
  class: kind === 'apple' ? 'agent' : 'network',
  status: 'online',
  orgId: 'org-a',
  siteId: null,
  decommissioned: false,
});

function ticked(count: number, kind: Fruit['kind'] = 'apple'): Map<string, TickedRow<Fruit>> {
  const rows = new Map<string, TickedRow<Fruit>>();
  for (let i = 0; i < count; i += 1) {
    const row: Fruit = { id: `${kind}-${i}`, name: `${kind} ${i}`, kind };
    rows.set(row.id, { row, facts: facts(kind) });
  }
  return rows;
}

function action(overrides: Partial<ObjectAction<Fruit, unknown>> & { id: string }): ObjectAction<Fruit, unknown> {
  return {
    label: overrides.id,
    appliesTo: (row) => (row.kind === 'apple' ? true : { reason: 'Apples only' }),
    run: vi.fn().mockResolvedValue(undefined),
    surfaces: ['bulk'],
    ...overrides,
  };
}

describe('gateBulkAction (ids mode, from row facts)', () => {
  it('gates on the eligible count, not the selected count', () => {
    const rows = new Map([...ticked(450), ...ticked(150, 'rock')]);
    const run = action({ id: 'Run script', maxTargets: 500 });
    expect(gateBulkAction(run, { mode: 'ids', rows })).toEqual({ eligible: 450, selected: 600, reason: null });
  });

  it('above maxTargets the action is disabled with its reason', () => {
    const run = action({ id: 'Run script', maxTargets: 500 });
    expect(gateBulkAction(run, { mode: 'ids', rows: ticked(3214) }).reason).toBe(
      'Run script takes up to 500; 3,214 are eligible. Narrow the filter.',
    );
  });

  it('with nothing eligible, explainIneligible shows the rows\' shared reason, and the generic one when they differ', () => {
    const rocks = { mode: 'ids' as const, rows: ticked(2, 'rock') };
    expect(gateBulkAction(action({ id: 'Peel', explainIneligible: true }), rocks)).toEqual({ eligible: 0, selected: 2, reason: 'Apples only' });
    const generic = gateBulkAction(action({ id: 'Peel' }), rocks).reason;
    expect(generic).not.toBe('Apples only');
    const each = action({ id: 'Peel', explainIneligible: true, appliesTo: (row) => ({ reason: `Not ${row.id}` }) });
    expect(gateBulkAction(each, rocks).reason).toBe(generic);
  });

  it('below minTargets, or with nothing eligible, the action is disabled', () => {
    expect(gateBulkAction(action({ id: 'Compare', minTargets: 2 }), { mode: 'ids', rows: ticked(1) }).reason).toBe(
      'Compare needs at least 2 eligible.',
    );
    expect(gateBulkAction(action({ id: 'Peel' }), { mode: 'ids', rows: ticked(3, 'rock') }).reason).toBe(
      'Peel does not apply to any selected row.',
    );
  });

  it('prefers appliesToFacts when the action sets it', () => {
    const peel = action({ id: 'Peel', appliesTo: () => ({ reason: 'never' }), appliesToFacts: (f) => (f.class === 'network' ? true : { reason: 'no' }) });
    expect(gateBulkAction(peel, { mode: 'ids', rows: ticked(2, 'rock') }).eligible).toBe(2);
  });

  it('in matching mode uses the server’s preflight count', () => {
    const run = action({ id: 'Run script', maxTargets: 500 });
    expect(gateBulkAction(run, { mode: 'matching', selected: 3214, count: { eligible: 3000, overCap: true, blockReason: null } }).reason).toBe(
      'Run script takes up to 500; 3,000 are eligible. Narrow the filter.',
    );
    expect(gateBulkAction(run, { mode: 'matching', selected: 30, count: { eligible: 30, overCap: false, blockReason: 'mixedOrg' } }).reason).toBe(
      'The selection spans more than one organization.',
    );
    expect(gateBulkAction(run, { mode: 'matching', selected: 30, count: { eligible: 30, overCap: false, blockReason: null } }).reason).toBeNull();
  });

  it('an action blocked for this session says why, whatever is selected', () => {
    const admit = action({ id: 'Admit', blockedReason: 'MFA required' });
    expect(gateBulkAction(admit, { mode: 'ids', rows: ticked(2) }).reason).toBe('MFA required');
    expect(gateBulkAction(admit, { mode: 'matching', selected: 9, count: { eligible: 9, overCap: false, blockReason: null } }).reason).toBe('MFA required');
  });

  it('in matching mode while the count is pending the action waits', () => {
    const run = action({ id: 'Run script', maxTargets: 500 });
    expect(gateBulkAction(run, { mode: 'matching', selected: 40, count: 'pending' }).reason).toBe('Counting eligible rows…');
  });

  it('in matching mode a failed or missing count keeps the action disabled', () => {
    const run = action({ id: 'Export' });
    expect(gateBulkAction(run, { mode: 'matching', selected: 40, count: 'unavailable' })).toEqual({
      eligible: 0,
      selected: 40,
      reason: 'The eligible count could not be loaded. Clear the selection and choose it again.',
    });
  });

  it('in matching mode without a preflight, only the cap is checked against the selected count', () => {
    expect(gateBulkAction(action({ id: 'Export' }), { mode: 'matching', selected: 9000, count: null }).reason).toBeNull();
    expect(gateBulkAction(action({ id: 'Run script', maxTargets: 500 }), { mode: 'matching', selected: 9000, count: null }).reason).toBe(
      'Run script takes up to 500; 9,000 are eligible. Narrow the filter.',
    );
  });
});

describe('gateBulkAction: an action that names its own cap reason', () => {
  it('shows overCapReason in place of the generic cap message, in both modes', () => {
    const one = action({ id: 'Remove', maxTargets: 1, overCapReason: 'One at a time' });
    expect(gateBulkAction(one, { mode: 'ids', rows: ticked(1) }).reason).toBeNull();
    expect(gateBulkAction(one, { mode: 'ids', rows: ticked(2) }).reason).toBe('One at a time');
    expect(gateBulkAction(one, { mode: 'matching', selected: 2, count: null }).reason).toBe('One at a time');
    expect(gateBulkAction(one, { mode: 'matching', selected: 2, count: { eligible: 2, overCap: true, blockReason: null } }).reason).toBe(
      'One at a time',
    );
  });
});

describe('gateBulkAction: sameOrg, matching and visibleFor on ticked rows', () => {
  const inOrg = (orgId: string, count: number, kind: Fruit['kind'] = 'apple', from = 0) => {
    const rows = new Map<string, TickedRow<Fruit>>();
    for (let i = 0; i < count; i += 1) {
      const row: Fruit = { id: `${orgId}-${kind}-${from + i}`, name: `${kind} ${i}`, kind };
      rows.set(row.id, { row, facts: { ...facts(kind), orgId } });
    }
    return rows;
  };

  it('a sameOrg action is disabled with the mixed-organization reason when eligible rows span two organizations', () => {
    const move = action({ id: 'Move', sameOrg: true });
    const rows = new Map([...inOrg('org-a', 2), ...inOrg('org-b', 1)]);
    expect(gateBulkAction(move, { mode: 'ids', rows })).toEqual({
      eligible: 3,
      selected: 3,
      reason: 'The selection spans more than one organization.',
    });
  });

  it('a sameOrg action counts eligible rows only: an ineligible row in another organization does not block it', () => {
    const move = action({ id: 'Move', sameOrg: true });
    const rows = new Map([...inOrg('org-a', 2), ...inOrg('org-b', 1, 'rock')]);
    expect(gateBulkAction(move, { mode: 'ids', rows })).toEqual({ eligible: 2, selected: 3, reason: null });
  });

  it('the mixed-organization block comes before the cap and the minimum', () => {
    const rows = new Map([...inOrg('org-a', 3), ...inOrg('org-b', 3)]);
    expect(gateBulkAction(action({ id: 'Move', sameOrg: true, maxTargets: 2 }), { mode: 'ids', rows }).reason).toBe(
      'The selection spans more than one organization.',
    );
    expect(gateBulkAction(action({ id: 'Move', sameOrg: true, minTargets: 10 }), { mode: 'ids', rows }).reason).toBe(
      'The selection spans more than one organization.',
    );
  });

  it('without sameOrg, rows from two organizations are fine', () => {
    const rows = new Map([...inOrg('org-a', 2), ...inOrg('org-b', 1)]);
    expect(gateBulkAction(action({ id: 'Reboot' }), { mode: 'ids', rows }).reason).toBeNull();
  });

  it('a sameOrg action blocks ticked rows whose organization is unknown (no row facts), and warns once in development', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const rows = new Map<string, TickedRow<Fruit>>([
      ['a', { row: { id: 'a', name: 'a', kind: 'apple' }, facts: null }],
      ['b', { row: { id: 'b', name: 'b', kind: 'apple' }, facts: null }],
    ]);
    expect(gateBulkAction(action({ id: 'Move', sameOrg: true }), { mode: 'ids', rows }).reason).toBe(
      'The selection spans more than one organization.',
    );
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toContain('"Move" sets sameOrg');
    gateBulkAction(action({ id: 'Move', sameOrg: true }), { mode: 'ids', rows });
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
    const one = new Map([...rows].slice(0, 1));
    expect(gateBulkAction(action({ id: 'Move', sameOrg: true }), { mode: 'ids', rows: one }).reason).toBeNull();
  });

  it('matching: false does not change how ticked rows are gated', () => {
    expect(gateBulkAction(action({ id: 'Compare', matching: false, minTargets: 2 }), { mode: 'ids', rows: ticked(3) })).toEqual({
      eligible: 3,
      selected: 3,
      reason: null,
    });
  });

  it('visibleFor does not gate the bulk bar: eligibility comes from appliesTo / appliesToFacts', () => {
    const connect = action({ id: 'Connect', visibleFor: () => false });
    expect(gateBulkAction(connect, { mode: 'ids', rows: ticked(2) })).toEqual({ eligible: 2, selected: 2, reason: null });
  });
});

function renderBar(overrides: Partial<BulkBarProps<Fruit, unknown>> = {}) {
  const actions = overrides.actions ?? [action({ id: 'Peel' }), action({ id: 'Wash' }), action({ id: 'Slice' }), action({ id: 'Compost', confirm: 'destructive' })];
  const gates = new Map<string, BulkGate>(actions.map((a) => [a.id, { eligible: 3, selected: 3, reason: null }]));
  const props: BulkBarProps<Fruit, unknown> = {
    selectedLabel: '3 selected',
    actions,
    gateFor: (a) => gates.get(a.id)!,
    onRun: vi.fn().mockResolvedValue(undefined),
    onClear: vi.fn(),
    testId: 'fruit-bulk',
    ...overrides,
  };
  return { ...render(<BulkBar {...props} />), props };
}

describe('BulkBar', () => {
  it('is a labelled toolbar with the selected count', () => {
    renderBar();
    const bar = screen.getByRole('toolbar', { name: 'Bulk actions' });
    expect(bar).toHaveTextContent('3 selected');
  });

  // #14316: from `sm` up the bar sat in the page flow, so ticking a row below the
  // fold left the count off screen. It sticks to the top of the scroller with an
  // opaque background (jsdom has no layout; the browser check measured it).
  it('from sm up, sticks to the top of the scrolling page above the rows', () => {
    renderBar();
    const bar = screen.getByRole('toolbar', { name: 'Bulk actions' });
    expect(bar).toHaveClass('z-20', 'sm:sticky', 'sm:top-0', 'bg-card');
    expect(bar).not.toHaveClass('sm:static');
  });

  // A disabled action's reason makes the bar two lines tall. The reason must be
  // a full-width line inside the sticky bar, so the bar keeps its own place in
  // the flow (it pushes the header row down rather than covering it), and the
  // line moves with the bar when it sticks.
  it('a disabled reason line is part of the sticky bar, not laid over the rows', () => {
    renderBar({ gateFor: () => ({ eligible: 0, selected: 3, reason: 'Nothing selected can be peeled.' }) });
    const bar = screen.getByRole('toolbar', { name: 'Bulk actions' });
    const [reason] = screen.getAllByTestId('fruit-bulk-disabled-reason');
    expect(bar).toContainElement(reason);
    expect(reason).toHaveClass('w-full');
    expect(reason.className).not.toMatch(/(^|\s)(sm:)?(absolute|fixed|sticky)(\s|$)/);
    expect(bar).toHaveClass('sm:sticky', 'flex-wrap');
  });

  it('shows the first actions inline and the rest in an ActionMenu overflow', async () => {
    const user = userEvent.setup();
    renderBar();
    expect(screen.getByTestId('fruit-bulk-action-Peel')).toBeInTheDocument();
    expect(screen.queryByTestId('fruit-bulk-action-Compost')).toBeNull();
    const more = screen.getByTestId('fruit-bulk-more');
    expect(more).toHaveAttribute('aria-haspopup', 'menu');
    await user.click(more);
    expect(screen.getByRole('menuitem', { name: 'Compost' })).toHaveClass('text-destructive');
  });

  it('inlineCount sets how many actions are buttons; the rest stay in the overflow, in order', async () => {
    const user = userEvent.setup();
    renderBar({ inlineCount: 2 });
    expect(screen.getByTestId('fruit-bulk-action-Peel')).toBeInTheDocument();
    expect(screen.getByTestId('fruit-bulk-action-Wash')).toBeInTheDocument();
    expect(screen.queryByTestId('fruit-bulk-action-Slice')).toBeNull();
    await user.click(screen.getByTestId('fruit-bulk-more'));
    expect(screen.getAllByRole('menuitem').map((item) => item.textContent)).toEqual(['Slice', 'Compost']);
  });

  it('with inlineCount covering every action there is no overflow menu', () => {
    renderBar({ inlineCount: 4 });
    for (const id of ['Peel', 'Wash', 'Slice', 'Compost']) expect(screen.getByTestId(`fruit-bulk-action-${id}`)).toBeInTheDocument();
    expect(screen.queryByTestId('fruit-bulk-more')).toBeNull();
  });

  it('a gated action is disabled with its reason and does not run', () => {
    const peel = action({ id: 'Peel' });
    const { props } = renderBar({
      actions: [peel],
      gateFor: () => ({ eligible: 3214, selected: 3214, reason: 'Run script takes up to 500; 3,214 are eligible. Narrow the filter.' }),
    });
    const button = screen.getByTestId('fruit-bulk-action-Peel');
    expect(button).toHaveAttribute('aria-disabled', 'true');
    expect(button).toHaveAttribute('title', 'Run script takes up to 500; 3,214 are eligible. Narrow the filter.');
    fireEvent.click(button);
    expect(props.onRun).not.toHaveBeenCalled();
  });

  it('a disabled action\'s reason is visible text its button is described by, not only a hover title (#14316)', () => {
    renderBar({
      actions: [action({ id: 'Peel' }), action({ id: 'Wash' })],
      gateFor: () => ({ eligible: 0, selected: 2, reason: 'Nothing selected can be peeled.' }),
    });
    const reason = screen.getAllByText('Nothing selected can be peeled.');
    expect(reason).toHaveLength(1);
    for (const id of ['Peel', 'Wash']) {
      expect(screen.getByTestId(`fruit-bulk-action-${id}`)).toHaveAccessibleDescription('Nothing selected can be peeled.');
    }
  });

  it('every action is unavailable with the given reason', () => {
    renderBar({ unavailable: 'Bulk actions are unavailable until the list loads.' });
    expect(screen.getByTestId('fruit-bulk-action-Peel')).toHaveAttribute('title', 'Bulk actions are unavailable until the list loads.');
  });

  it('focus returns to the bulk trigger after an action', async () => {
    const user = userEvent.setup();
    let release: () => void = () => {};
    const onRun = vi.fn(() => new Promise<void>((resolve) => { release = resolve; }));
    renderBar({ onRun });
    const peel = screen.getByTestId('fruit-bulk-action-Peel');
    await user.click(peel);
    expect(onRun).toHaveBeenCalledWith(expect.objectContaining({ id: 'Peel' }));
    // The action's dialog took focus; when it is done, focus comes back.
    (document.activeElement as HTMLElement | null)?.blur();
    release();
    await vi.waitFor(() => expect(peel).toHaveFocus());
  });

  it('focus returns to the overflow trigger after an overflow action', async () => {
    const user = userEvent.setup();
    const { props } = renderBar();
    await user.click(screen.getByTestId('fruit-bulk-more'));
    await user.click(screen.getByRole('menuitem', { name: 'Compost' }));
    expect(props.onRun).toHaveBeenCalledWith(expect.objectContaining({ id: 'Compost' }));
    await vi.waitFor(() => expect(screen.getByTestId('fruit-bulk-more')).toHaveFocus());
  });

  it('Clear selection calls onClear', async () => {
    const user = userEvent.setup();
    const { props } = renderBar();
    await user.click(screen.getByTestId('fruit-bulk-clear'));
    expect(props.onClear).toHaveBeenCalled();
  });

  it('arrow keys move between the toolbar’s controls', () => {
    renderBar();
    const peel = screen.getByTestId('fruit-bulk-action-Peel');
    peel.focus();
    fireEvent.keyDown(peel, { key: 'ArrowRight' });
    expect(screen.getByTestId('fruit-bulk-action-Wash')).toHaveFocus();
    fireEvent.keyDown(screen.getByTestId('fruit-bulk-action-Wash'), { key: 'End' });
    expect(screen.getByTestId('fruit-bulk-clear')).toHaveFocus();
    fireEvent.keyDown(screen.getByTestId('fruit-bulk-clear'), { key: 'Home' });
    expect(peel).toHaveFocus();
  });

  it('docks to the bottom of the viewport on a phone', () => {
    renderBar();
    const bar = screen.getByRole('toolbar');
    expect(bar.className).toMatch(/(^|\s)fixed(\s|$)/);
    expect(bar.className).toMatch(/bottom-0/);
    // At the edge itself, whatever spacing its list gives its parts: a message looks for it there.
    expect(bar).toHaveClass('max-sm:m-0');
  });

  // Several lists on one page: docked bars would cover each other.
  it('stays in the flow of its list at every width when asked', () => {
    renderBar({ inList: true });
    const bar = screen.getByRole('toolbar');
    expect(bar).toHaveClass('sticky', 'top-0', 'bg-card', 'flex-wrap');
    expect(bar.className).not.toMatch(/fixed|bottom-0/);
  });
});

describe('BulkBar: a reason the lines of the overflow menu share', () => {
  const OVER = 'Actions that are off take up to 500; 5,000 are eligible. Narrow the filter.';
  const capped = (id: string, maxTargets = 500) => action({ id, maxTargets });
  async function openMenu(actions: ObjectAction<Fruit, unknown>[], eligible: (id: string) => number = () => 5000) {
    renderBar({
      actions,
      inlineCount: 0,
      gateFor: (one) => gateBulkAction(one, { mode: 'matching', selected: 5000, count: { eligible: eligible(one.id), overCap: false, blockReason: null } }),
    });
    await userEvent.setup().click(screen.getByTestId('fruit-bulk-more'));
  }

  it('the limit is said once at the top, and every line it holds for is described by it', async () => {
    await openMenu([capped('Peel'), capped('Wash'), action({ id: 'Export' })]);
    expect(screen.getAllByText(/take.* up to 500/)).toHaveLength(1);
    const menu = screen.getByRole('menu');
    expect(menu.firstElementChild).toHaveTextContent(OVER);
    for (const name of ['Peel', 'Wash']) {
      const line = screen.getByRole('menuitem', { name });
      expect(line).toHaveAttribute('aria-disabled', 'true');
      expect(line).toHaveAccessibleDescription(OVER);
    }
    expect(screen.getByRole('menuitem', { name: 'Export' })).not.toHaveAccessibleDescription();
  });

  it('a line with a reason of its own keeps it, and the note says that it speaks of the others', async () => {
    await openMenu([capped('Peel'), capped('Wash'), capped('Wake', 200), action({ id: 'Compare', minTargets: 1 })], (id) => (id === 'Compare' ? 0 : 5000));
    const note = 'Actions that are off without a reason beside them take up to 500; 5,000 are eligible. Narrow the filter.';
    expect(screen.getByRole('menuitem', { name: 'Peel' })).toHaveAccessibleDescription(note);
    const wake = screen.getByTestId('fruit-bulk-action-Wake');
    expect(wake).toHaveTextContent('Wake takes up to 200; 5,000 are eligible. Narrow the filter.');
    expect(wake).not.toHaveAccessibleDescription();
    expect(screen.getByTestId('fruit-bulk-action-Compare')).toHaveTextContent('Compare needs at least 1 eligible.');
  });

  it('a reason that is the same word for word is said once too', async () => {
    renderBar({ inlineCount: 0, unavailable: 'The list did not load.' });
    await userEvent.setup().click(screen.getByTestId('fruit-bulk-more'));
    expect(screen.getAllByText('The list did not load.')).toHaveLength(1);
  });

  it('a shared reason says that it is about the actions that are off when others are on', async () => {
    await openMenu([action({ id: 'Peel', blockedReason: 'MFA required.' }), action({ id: 'Wash', blockedReason: 'MFA required.' }), action({ id: 'Export' })]);
    expect(screen.getByRole('menu').firstElementChild).toHaveTextContent('Actions that are off: MFA required.');
    expect(screen.getByRole('menuitem', { name: 'Peel' })).toHaveAccessibleDescription('Actions that are off: MFA required.');
  });

  it('a single line that is off keeps its reason at the line', async () => {
    await openMenu([capped('Peel'), action({ id: 'Export' })]);
    expect(screen.getByTestId('fruit-bulk-action-Peel')).toHaveTextContent('Peel takes up to 500; 5,000 are eligible. Narrow the filter.');
  });
});

describe('BulkBar: a failed action', () => {
  it('toasts an unexpected failure and leaves an ActionError to runAction', async () => {
    const user = userEvent.setup();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    showToast.mockClear();
    renderBar({ onRun: vi.fn().mockRejectedValueOnce(new TypeError('x')).mockRejectedValueOnce(new ActionError('Peel failed', 500)) });
    await user.click(screen.getByTestId('fruit-bulk-action-Peel'));
    await vi.waitFor(() => expect(showToast).toHaveBeenCalledWith({ message: 'The action could not be completed.', type: 'error' }));
    await user.click(screen.getByTestId('fruit-bulk-action-Peel'));
    await vi.waitFor(() => expect(error).toHaveBeenCalledTimes(2));
    expect(showToast).toHaveBeenCalledTimes(1);
    error.mockRestore();
  });
});
