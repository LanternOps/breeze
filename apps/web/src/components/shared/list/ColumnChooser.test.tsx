import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';

import { ColumnChooser, type ColumnChooserItem, type ColumnChooserProps } from './ColumnChooser';

const ITEMS: ColumnChooserItem[] = [
  { id: 'name', label: 'Name', locked: true },
  { id: 'size', label: 'Size' },
  { id: 'owner', label: 'Owner' },
  { id: 'agentVersion', label: 'Agent version' },
  { id: 'osVersion', label: 'OS version' },
  { id: 'region', label: 'Region' },
];

function renderChooser(overrides: Partial<ColumnChooserProps> = {}) {
  const props: ColumnChooserProps = {
    items: ITEMS,
    visibleIds: new Set(['name', 'size', 'owner']),
    onToggle: vi.fn(),
    onMove: vi.fn(),
    onReset: vi.fn(),
    ...overrides,
  };
  const utils = render(
    <div>
      <button type="button" data-testid="outside">outside</button>
      <ColumnChooser {...props} />
    </div>,
  );
  return { ...utils, props };
}

const trigger = () => screen.getByTestId('column-chooser-trigger');
const open = () => fireEvent.click(trigger());
const panel = () => screen.getByRole('dialog', { name: 'Columns' });

describe('shared ColumnChooser', () => {
  it('is a dialog popover: trigger advertises it, panel is a labelled non-modal dialog', () => {
    renderChooser();
    expect(trigger()).toHaveAttribute('aria-haspopup', 'dialog');
    expect(trigger()).toHaveAttribute('aria-expanded', 'false');
    expect(trigger()).not.toHaveAttribute('aria-controls');
    open();
    expect(trigger()).toHaveAttribute('aria-expanded', 'true');
    expect(trigger()).toHaveAttribute('aria-controls', panel().id);
    expect(panel()).toHaveAttribute('aria-modal', 'false');
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('toggles closed when the trigger is clicked again', () => {
    renderChooser();
    open();
    open();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(trigger()).toHaveFocus();
  });

  it('moves focus to the search box on open', () => {
    renderChooser();
    open();
    expect(screen.getByTestId('column-chooser-search')).toHaveFocus();
    expect(screen.getByLabelText('Filter columns')).toBe(screen.getByTestId('column-chooser-search'));
  });

  it('closes on Escape and returns focus to the trigger', () => {
    renderChooser();
    open();
    fireEvent.keyDown(screen.getByTestId('column-chooser-search'), { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(trigger()).toHaveFocus();
  });

  it('closes on an outside click and returns focus to the trigger', async () => {
    renderChooser();
    open();
    fireEvent.mouseDown(document.body);
    expect(screen.queryByRole('dialog')).toBeNull();
    await waitFor(() => expect(trigger()).toHaveFocus());
  });

  it('does not steal focus from a focusable element clicked outside', async () => {
    renderChooser();
    open();
    const outside = screen.getByTestId('outside');
    fireEvent.mouseDown(outside);
    act(() => outside.focus());
    expect(screen.queryByRole('dialog')).toBeNull();
    await new Promise((r) => setTimeout(r, 10));
    expect(outside).toHaveFocus();
  });

  it('keeps Tab and Shift+Tab inside the panel', () => {
    renderChooser();
    open();
    const reset = screen.getByTestId('column-chooser-reset');
    act(() => reset.focus());
    fireEvent.keyDown(reset, { key: 'Tab' });
    expect(screen.getByTestId('column-chooser-search')).toHaveFocus();
    fireEvent.keyDown(screen.getByTestId('column-chooser-search'), { key: 'Tab', shiftKey: true });
    expect(reset).toHaveFocus();
  });

  it('filters column labels case-insensitively by substring', () => {
    renderChooser();
    open();
    fireEvent.change(screen.getByTestId('column-chooser-search'), { target: { value: 'VERSION' } });
    const ids = within(panel())
      .getAllByTestId(/^column-chooser-option-/)
      .map((el) => el.getAttribute('data-testid'));
    expect(ids).toEqual(
      expect.arrayContaining(['column-chooser-option-osVersion', 'column-chooser-option-agentVersion']),
    );
    expect(ids).not.toContain('column-chooser-option-size');
    expect(ids).not.toContain('column-chooser-option-name');
  });

  it('says so when nothing matches', () => {
    renderChooser();
    open();
    fireEvent.change(screen.getByTestId('column-chooser-search'), { target: { value: 'zzz' } });
    expect(screen.getByTestId('column-chooser-no-matches')).toHaveTextContent('zzz');
    expect(screen.queryByTestId('column-chooser-shown')).toBeNull();
    expect(screen.queryByTestId('column-chooser-hidden')).toBeNull();
  });

  it('splits Shown (in order) from Hidden, with headings no smaller than text-xs', () => {
    renderChooser();
    open();
    const shown = screen.getByTestId('column-chooser-shown');
    const hidden = screen.getByTestId('column-chooser-hidden');
    expect(within(shown).getByRole('heading', { name: 'Shown, in order' })).toBeInTheDocument();
    expect(within(hidden).getByRole('heading', { name: 'Hidden' })).toBeInTheDocument();
    expect(
      within(shown).getAllByTestId(/^column-chooser-option-/).map((el) => el.getAttribute('data-testid')),
    ).toEqual(['column-chooser-option-name', 'column-chooser-option-size', 'column-chooser-option-owner']);
    expect(within(hidden).getByTestId('column-chooser-option-agentVersion')).toBeInTheDocument();
    expect(within(hidden).queryByTestId('column-chooser-option-size')).toBeNull();
    expect(panel().innerHTML).not.toContain('text-[11px]');
    expect(panel().innerHTML).not.toContain('text-[10px]');
    expect(within(shown).getByRole('heading', { name: 'Shown, in order' }).className).toContain('text-xs');
  });

  it('renders an unavailable column disabled and unchecked with its reason, never in Shown', () => {
    renderChooser({
      items: ITEMS.map((i) => (i.id === 'owner' ? { ...i, unavailableReason: 'Hidden for single-site lists' } : i)),
    });
    open();
    const option = screen.getByTestId('column-chooser-option-owner');
    const box = within(option).getByRole('checkbox');
    expect(box).toBeDisabled();
    expect(box).not.toBeChecked();
    expect(option).toHaveTextContent('Hidden for single-site lists');
    // visible in preferences, yet not in the shown list
    expect(within(screen.getByTestId('column-chooser-shown')).queryByTestId('column-chooser-option-owner')).toBeNull();
    expect(within(screen.getByTestId('column-chooser-hidden')).getByTestId('column-chooser-option-owner')).toBeInTheDocument();
  });

  it('shows a reason for a hidden unavailable column too', () => {
    renderChooser({
      items: ITEMS.map((i) => (i.id === 'region' ? { ...i, unavailableReason: 'Only for all-org lists' } : i)),
    });
    open();
    const option = screen.getByTestId('column-chooser-option-region');
    expect(within(option).getByRole('checkbox')).toBeDisabled();
    expect(option).toHaveTextContent('Only for all-org lists');
  });

  it.each(['size', 'region'])('explains the column %s in words, shown or hidden', (id) => {
    renderChooser({ items: ITEMS.map((i) => (i.id === id ? { ...i, hint: 'What this column counts' } : i)) });
    open();
    const option = screen.getByTestId(`column-chooser-option-${id}`);
    expect(within(option).getByText('What this column counts')).toBeVisible();
    expect(within(option).getByRole('checkbox')).toHaveAccessibleDescription('What this column counts');
  });

  it('locks a column: checked, disabled, "Always shown", no "Hide Name"', () => {
    const onToggle = vi.fn();
    renderChooser({ onToggle });
    open();
    const option = screen.getByTestId('column-chooser-option-name');
    const box = within(option).getByRole('checkbox');
    expect(box).toBeChecked();
    expect(box).toBeDisabled();
    expect(box).toHaveAccessibleName('Name');
    expect(option).toHaveTextContent('Always shown');
    expect(screen.queryByLabelText('Hide Name')).toBeNull();
    fireEvent.click(box);
    expect(onToggle).not.toHaveBeenCalled();
  });

  it('toggles, reorders and resets through its callbacks', () => {
    const { props } = renderChooser();
    open();
    fireEvent.click(within(screen.getByTestId('column-chooser-option-size')).getByRole('checkbox', { name: 'Hide Size' }));
    expect(props.onToggle).toHaveBeenCalledWith('size');
    fireEvent.click(screen.getByTestId('column-chooser-move-up-owner'));
    expect(props.onMove).toHaveBeenCalledWith('owner', -1);
    fireEvent.click(screen.getByTestId('column-chooser-move-down-size'));
    expect(props.onMove).toHaveBeenCalledWith('size', 1);
    expect(screen.getByRole('button', { name: 'Move Owner up' })).toBe(screen.getByTestId('column-chooser-move-up-owner'));
    fireEvent.click(within(screen.getByTestId('column-chooser-option-agentVersion')).getByRole('checkbox', { name: 'Show Agent version' }));
    expect(props.onToggle).toHaveBeenCalledWith('agentVersion');
    fireEvent.click(screen.getByTestId('column-chooser-reset'));
    expect(props.onReset).toHaveBeenCalled();
  });

  it('disables Move up on the first shown column and Move down on the last', () => {
    renderChooser();
    open();
    expect(screen.getByTestId('column-chooser-move-up-name')).toBeDisabled();
    expect(screen.getByTestId('column-chooser-move-down-owner')).toBeDisabled();
    expect(screen.getByTestId('column-chooser-move-up-owner')).not.toBeDisabled();
  });

  describe('focus after a Show/Hide tick (#14316)', () => {
    function Harness() {
      const [visible, setVisible] = useState<ReadonlySet<string>>(new Set(['name', 'size', 'owner']));
      const toggle = (id: string) =>
        setVisible((prev) => {
          const next = new Set(prev);
          if (next.has(id)) next.delete(id);
          else next.add(id);
          return next;
        });
      return <ColumnChooser items={ITEMS} visibleIds={visible} onToggle={toggle} onMove={vi.fn()} onReset={vi.fn()} />;
    }

    it('hiding a column keeps focus on its checkbox, now under Hidden, and Escape still closes', async () => {
      const user = userEvent.setup();
      render(<Harness />);
      await user.click(trigger());
      await user.click(screen.getByRole('checkbox', { name: 'Hide Size' }));
      const moved = screen.getByRole('checkbox', { name: 'Show Size' });
      expect(within(screen.getByTestId('column-chooser-hidden')).getByRole('checkbox', { name: 'Show Size' })).toBe(moved);
      expect(document.activeElement).toBe(moved);
      await user.keyboard('{Escape}');
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(trigger()).toHaveFocus();
    });

    it('showing a column keeps focus on its checkbox, now under Shown, and Escape still closes', async () => {
      const user = userEvent.setup();
      render(<Harness />);
      await user.click(trigger());
      await user.click(screen.getByRole('checkbox', { name: 'Show Region' }));
      const moved = screen.getByRole('checkbox', { name: 'Hide Region' });
      expect(within(screen.getByTestId('column-chooser-shown')).getByRole('checkbox', { name: 'Hide Region' })).toBe(moved);
      expect(document.activeElement).toBe(moved);
      await user.keyboard('{Escape}');
      expect(screen.queryByRole('dialog')).toBeNull();
    });

    it('a tick with the keyboard (Space) keeps focus the same way', async () => {
      const user = userEvent.setup();
      render(<Harness />);
      await user.click(trigger());
      screen.getByRole('checkbox', { name: 'Hide Owner' }).focus();
      await user.keyboard(' ');
      expect(document.activeElement).toBe(screen.getByRole('checkbox', { name: 'Show Owner' }));
    });
  });

  describe('column groups (#15690)', () => {
    const security = { id: 'security', label: 'Security' };
    const onedrive = { id: 'onedrive', label: 'OneDrive' };
    const GROUPED: ColumnChooserItem[] = [
      { id: 'firewall', label: 'Firewall', group: security },
      ...ITEMS,
      { id: 'drift', label: 'Library drift', group: onedrive },
      { id: 'encryption', label: 'Encryption', group: security, unavailableReason: 'Not offered here' },
    ];
    const optionIds = (root: HTMLElement) =>
      within(root).getAllByTestId(/^column-chooser-option-/).map((el) => el.getAttribute('data-testid')!.replace('column-chooser-option-', ''));

    it('lists grouped columns under their heading, after the ungrouped ones', () => {
      renderChooser({ items: GROUPED });
      open();
      const groups = within(panel()).getAllByRole('group');
      expect(groups.map((g) => g.getAttribute('data-testid'))).toEqual([
        'column-chooser-shown', 'column-chooser-hidden', 'column-chooser-group-security', 'column-chooser-group-onedrive',
      ]);
      expect(screen.getByRole('group', { name: 'Security' })).toBe(groups[2]);
      expect(within(groups[2]!).getByRole('heading', { name: 'Security' })).toBeInTheDocument();
      expect(optionIds(groups[1]!)).toEqual(['agentVersion', 'osVersion', 'region']);
      expect(optionIds(groups[2]!)).toEqual(['firewall', 'encryption']);
      expect(optionIds(groups[3]!)).toEqual(['drift']);
      // An unavailable column keeps its reason under its group.
      const option = screen.getByTestId('column-chooser-option-encryption');
      expect(within(option).getByRole('checkbox')).toBeDisabled();
      expect(option).toHaveTextContent('Not offered here');
    });

    it('a shown column of a group stands in Shown, in the person\'s order', () => {
      renderChooser({ items: GROUPED, visibleIds: new Set(['name', 'firewall', 'drift']) });
      open();
      expect(optionIds(screen.getByTestId('column-chooser-shown'))).toEqual(['firewall', 'name', 'drift']);
      expect(optionIds(screen.getByTestId('column-chooser-group-security'))).toEqual(['encryption']);
      expect(screen.queryByTestId('column-chooser-group-onedrive')).toBeNull();
    });

    it('a search shows only groups with a match', () => {
      renderChooser({ items: GROUPED });
      open();
      fireEvent.change(screen.getByTestId('column-chooser-search'), { target: { value: 'drift' } });
      expect(within(panel()).getAllByRole('group').map((g) => g.getAttribute('data-testid'))).toEqual(['column-chooser-group-onedrive']);
      expect(screen.queryByTestId('column-chooser-no-matches')).toBeNull();
      fireEvent.change(screen.getByTestId('column-chooser-search'), { target: { value: 'zzz' } });
      expect(within(panel()).queryAllByRole('group')).toEqual([]);
      expect(screen.getByTestId('column-chooser-no-matches')).toBeInTheDocument();
    });

    it('without groups the panel is as before', () => {
      renderChooser();
      open();
      expect(within(panel()).getAllByRole('group').map((g) => g.getAttribute('data-testid'))).toEqual(['column-chooser-shown', 'column-chooser-hidden']);
      expect(optionIds(panel())).toEqual(['name', 'size', 'owner', 'agentVersion', 'osVersion', 'region']);
      expect(within(panel()).getAllByTestId(/^column-chooser-move-/)).toHaveLength(6);
    });

    it('Tab, Escape and focus after a tick work across groups', async () => {
      const user = userEvent.setup();
      function Harness() {
        const [visible, setVisible] = useState<ReadonlySet<string>>(new Set(['name', 'size']));
        const toggle = (id: string) =>
          setVisible((prev) => {
            const next = new Set(prev);
            if (!next.delete(id)) next.add(id);
            return next;
          });
        return <ColumnChooser items={GROUPED} visibleIds={visible} onToggle={toggle} onMove={vi.fn()} onReset={vi.fn()} />;
      }
      render(<Harness />);
      await user.click(trigger());
      // From the last ungrouped column through the groups to Reset, then round to the search box.
      screen.getByRole('checkbox', { name: 'Show Region' }).focus();
      await user.tab();
      expect(screen.getByRole('checkbox', { name: 'Show Firewall' })).toHaveFocus();
      await user.tab();
      expect(screen.getByRole('checkbox', { name: 'Show Library drift' })).toHaveFocus();
      await user.tab();
      expect(screen.getByTestId('column-chooser-reset')).toHaveFocus();
      await user.tab();
      expect(screen.getByTestId('column-chooser-search')).toHaveFocus();
      // A tick moves the column out of its group and back; focus goes with it.
      screen.getByRole('checkbox', { name: 'Show Firewall' }).focus();
      await user.keyboard(' ');
      const inShown = within(screen.getByTestId('column-chooser-shown')).getByRole('checkbox', { name: 'Hide Firewall' });
      expect(document.activeElement).toBe(inShown);
      await user.keyboard(' ');
      const inGroup = within(screen.getByTestId('column-chooser-group-security')).getByRole('checkbox', { name: 'Show Firewall' });
      expect(document.activeElement).toBe(inGroup);
      await user.keyboard('{Escape}');
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(trigger()).toHaveFocus();
    });
  });

  it('a column with a fixed place has no move buttons, and the last one that can move does not move past it (#15690)', () => {
    renderChooser({
      items: [...ITEMS, { id: 'firewall', label: 'Firewall', fixedPlace: true }],
      visibleIds: new Set(['name', 'size', 'firewall']),
    });
    open();
    expect(screen.queryByTestId('column-chooser-move-up-firewall')).toBeNull();
    expect(screen.queryByTestId('column-chooser-move-down-firewall')).toBeNull();
    expect(screen.getByRole('checkbox', { name: 'Hide Firewall' })).toBeChecked();
    expect(screen.getByTestId('column-chooser-move-down-size')).toBeDisabled();
    expect(screen.getByTestId('column-chooser-move-down-name')).not.toBeDisabled();
  });

  it('honours a custom testId prefix', () => {
    renderChooser({ testId: 'cols' });
    fireEvent.click(screen.getByTestId('cols-trigger'));
    expect(screen.getByTestId('cols')).toBeInTheDocument();
    expect(screen.getByTestId('cols-search')).toBeInTheDocument();
    expect(screen.getByTestId('cols-option-size')).toBeInTheDocument();
    expect(screen.getByTestId('cols-reset')).toBeInTheDocument();
  });
});
