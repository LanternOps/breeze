import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import type { FilterConditionGroup } from '@breeze/shared';
import { Host, IMPORTED, OPEN, PRINTER, and, newSeen, or } from './testHost';
import type { FilterBarProps, FilterSupports } from './types';

function show(filter: FilterConditionGroup, props: Partial<FilterBarProps> = {}) {
  const seen = newSeen();
  render(<Host seen={seen} initial={{ filter }} {...props} />);
  return seen;
}
const get = (id: string) => screen.getByTestId(`bar-${id}`);

describe('ActiveChips', () => {
  it('removing a chip in an OR group keeps OR', async () => {
    const seen = show(or(OPEN, PRINTER, IMPORTED));
    // The row says that any one is enough.
    expect(within(get('active')).getAllByText('or')).toHaveLength(2);
    await userEvent.click(get('chip-subject-remove'));
    expect(seen.filter).toEqual(or(OPEN, IMPORTED));
  });

  it('editing a chip in an OR group keeps OR', async () => {
    const seen = show(or(OPEN, PRINTER));
    await userEvent.click(get('chip-stage'));
    await userEvent.selectOptions(screen.getByTestId('value-enum-select'), 'closed');
    await userEvent.click(get('chip-stage-apply'));
    expect(seen.filter).toEqual(or({ ...OPEN, value: 'closed' }, PRINTER));
  });

  it('removing a chip with its editor open does not bring it back', async () => {
    const seen = show(and(OPEN, PRINTER));
    await userEvent.click(get('chip-stage'));
    await userEvent.selectOptions(screen.getByTestId('value-enum-select'), 'closed');
    await userEvent.click(get('chip-stage-remove'));
    await userEvent.click(document.body);
    expect(seen.filter).toEqual(and(PRINTER));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('a value that cannot be applied cannot be sent, and says so on the button', async () => {
    const seen = show(and(PRINTER));
    await userEvent.click(get('chip-subject'));
    await userEvent.clear(within(get('chip-subject-editor')).getByRole('textbox'));
    expect(get('chip-subject-apply')).toBeDisabled();
    await userEvent.click(document.body);
    expect(seen.filter).toEqual(and(PRINTER));
  });

  it.each([
    ['a chip', and(PRINTER), async () => userEvent.click(get('chip-subject'))],
    ['a field just added', and(OPEN), async () => {
      await userEvent.click(get('add'));
      await userEvent.click(get('field-subject'));
    }],
  ])('Apply is off while supports refuses the value of %s, with the reason; nothing applies it', async (_name, filter, start) => {
    const supports: FilterSupports = (group) => {
      const unsupported = group.conditions.flatMap((c, i) => ('value' in c && String(c.value).includes('no') ? [{ path: [i], reason: 'Not that one' }] : []));
      return unsupported.length === 0 ? { ok: true } : { ok: false, unsupported };
    };
    const seen = show(filter, { supports });
    await start();
    const editor = within(get('chip-subject-editor'));
    await userEvent.clear(editor.getByRole('textbox'));
    expect(editor.queryByText('Not that one')).toBeNull();
    await userEvent.type(editor.getByRole('textbox'), 'no');
    expect(get('chip-subject-apply')).toBeDisabled();
    expect(get('chip-subject-apply')).toHaveAccessibleDescription('Not that one');
    await userEvent.click(document.body);
    expect(seen.filter).toEqual(filter);
  });

  it('a nested group is one chip that opens Advanced', async () => {
    const seen = show(and(PRINTER, or(OPEN, and(IMPORTED, PRINTER))));
    expect(get('chip-1')).toHaveTextContent('Group with 3 conditions');
    expect(screen.queryByTestId('bar-advanced-panel')).toBeNull();
    await userEvent.click(get('chip-1'));
    expect(get('advanced-panel')).toBeInTheDocument();
    await userEvent.click(get('chip-1-remove'));
    expect(seen.filter).toEqual(and(PRINTER));
  });

  it('removing a chip moves focus to the next chip, or to Add filter', async () => {
    show(and(OPEN, PRINTER, IMPORTED));
    await userEvent.click(get('chip-stage-remove'));
    expect(get('chip-subject')).toHaveFocus();
    await userEvent.click(get('chip-imported-remove'));
    expect(get('chip-subject')).toHaveFocus();
    await userEvent.click(get('chip-subject-remove'));
    expect(get('add')).toHaveFocus();
  });

  it('marks the chips supports refuses and gives the reason', () => {
    show(and(OPEN, PRINTER, or(OPEN, IMPORTED)), {
      supports: () => ({
        ok: false,
        unsupported: [
          { path: [1], reason: 'Subject cannot be sent.' },
          { path: [2, 1], reason: 'Imported cannot be sent.' },
        ],
      }),
    });
    expect(get('chip-stage')).not.toHaveAccessibleDescription();
    for (const id of ['chip-subject', 'chip-2']) {
      expect(get(id)).toHaveAccessibleDescription('Subject cannot be sent. Imported cannot be sent.');
      expect(get(id).parentElement).toHaveTextContent('Not available here:');
    }
    expect(get('chip-stage').parentElement).not.toHaveTextContent('Not available here:');
    expect(get('reasons')).toHaveTextContent('Subject cannot be sent. Imported cannot be sent.');
  });

  it('a field the list does not know is named and can be removed', async () => {
    const seen = show(and({ field: 'hostname', operator: 'contains', value: 'web' }, PRINTER));
    expect(get('chip-hostname')).toHaveTextContent('Unknown field: hostname');
    await userEvent.click(get('chip-hostname-remove'));
    expect(seen.filter).toEqual(and(PRINTER));
  });

  it('a condition with no value reads as not applied', () => {
    show(and({ ...PRINTER, value: '' }));
    expect(get('chip-subject')).toHaveTextContent('Subject: no value yet');
  });

  it.each([
    ['with a lock', {}],
    ['that can be removed', { onRemove: () => {} }],
  ])('a long preset %s is cut inside the page, and says its whole text', (_what, more) => {
    show(and(PRINTER), { presetChip: { label: 'A long preset', ...more } });
    const text = within(get('preset')).getByTitle('A long preset');
    expect(text).toHaveClass('min-w-0', 'truncate');
    expect(get('preset')).toHaveClass('max-w-full');
    // The button, and what the lock means, are beside the text that is cut.
    if ('onRemove' in more) expect(within(get('preset')).getByRole('button')).toHaveClass('shrink-0');
    else expect(get('preset')).toHaveTextContent('cannot be removed');
  });

  it('a long name of an unknown field is cut inside the page', () => {
    show(and({ field: 'x'.repeat(99), operator: 'contains', value: 'web' }));
    expect(get(`chip-${'x'.repeat(99)}`)).toHaveClass('min-w-0', 'truncate');
  });
});
