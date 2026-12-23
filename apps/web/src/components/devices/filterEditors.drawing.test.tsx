import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { FilterCondition, FilterFieldDefinition, FilterOperator } from '@breeze/shared';

import '@/lib/i18n';
import { FilterValueEditor } from './FilterValueEditor';
import { getFieldDef } from './filterFields';
import { ConditionRow } from '../filters/ConditionRow';
import { operatorLabel } from '../filters/OperatorSelector';
import { ConditionEditor } from '../shared/filter/ConditionEditor';

// Only something a person does changes a filter; drawing a control never does. Every editor the bar, a
// chip or Advanced can mount, with a stored operator or value it does not offer. The row and the chip's
// editor never wrote on mount; their cases keep it so.

const ID = '11111111-1111-4111-8111-111111111111';
const NAMED = [{ id: ID, name: 'Main' }];
const c = (field: string, operator: string, value: unknown) => ({ field, operator, value }) as FilterCondition;
const def = (condition: FilterCondition): FilterFieldDefinition => getFieldDef(condition.field)!;

const PICKERS: FilterCondition[] = [
  c('orgId', 'notIn', [ID]),
  c('orgId', 'contains', 'x'),
  c('siteId', 'contains', 'x'),
  c('siteId', 'in', ['gone']),
  c('groupId', 'hasAll', [ID]),
  c('software.installed', 'startsWith', 'Chr'),
  c('software.notInstalled', 'hasAll', ['Chrome']),
  c('software.notInstalled', 'notContains', 'Chrome'),
];
const INPUTS: FilterCondition[] = [
  c('hostname', 'hasAny', ['web']),
  c('hostname', 'between', 'web'),
  c('osType', 'contains', 'win'),
  c('osType', 'equals', 'beos'),
  c('osType', 'in', ['beos']),
  c('hardware.cpuCores', 'contains', 'many'),
  c('patches.pending', 'in', ['maybe']),
  c('patches.pending', 'equals', 'maybe'),
  c('lastSeenAt', 'equals', 'yesterday'),
  c('lastSeenAt', 'withinLast', { amount: 2, unit: 'years' }),
  c('software.version', 'contains', 'Chrome'),
];
const operatorOf = (container: HTMLElement) =>
  [...container.querySelectorAll('select')].find((s) => within(s).queryAllByRole('option').some((o) => o.textContent === operatorLabel('in' as FilterOperator) || o.textContent === operatorLabel('equals')));

describe('drawing an editor changes nothing', () => {
  it.each([...PICKERS, ...INPUTS])('FilterValueEditor: %j', (condition) => {
    const onChange = vi.fn();
    const props = { condition, onChange, orgs: NAMED, sites: NAMED, groups: NAMED, softwareOptions: ['Slack'] };
    const view = render(<FilterValueEditor field={def(condition)} {...props} />);
    // The same editor, drawn for another field.
    view.rerender(<FilterValueEditor field={getFieldDef('hostname')!} {...props} />);
    view.rerender(<FilterValueEditor field={def(condition)} {...props} />);
    expect(onChange).not.toHaveBeenCalled();
  });

  it.each(INPUTS)('a row of Advanced and a chip’s editor: %j', (condition) => {
    const onChange = vi.fn();
    render(<ConditionRow value={condition} onChange={onChange} onRemove={vi.fn()} filterFields={[def(condition)]} />);
    render(<ConditionEditor field={def(condition)} condition={condition} onChange={onChange} onApply={vi.fn()} ready testId="apply" />);
    expect(onChange).not.toHaveBeenCalled();
  });
});

describe('an operator the field does not take reads as it is stored', () => {
  const draw = (condition: FilterCondition, onChange = vi.fn()) => {
    const { container } = render(<FilterValueEditor field={def(condition)} condition={condition} onChange={onChange} orgs={NAMED} sites={NAMED} groups={NAMED} softwareOptions={['Slack']} />);
    return { container, onChange };
  };

  it.each([c('siteId', 'contains', 'x'), c('orgId', 'notIn', [ID]), c('groupId', 'hasAll', [ID]), c('hostname', 'hasAny', ['web'])])('in the operator list: %j', (condition) => {
    draw(condition);
    expect(screen.getByTestId('filter-operator-select')).toHaveDisplayValue(operatorLabel(condition.operator));
  });

  it.each([c('osType', 'contains', 'win'), c('patches.pending', 'in', ['maybe'])])('in a row and a chip: %j', (condition) => {
    for (const editor of [
      <ConditionRow key="row" value={condition} onChange={vi.fn()} onRemove={vi.fn()} filterFields={[def(condition)]} />,
      <ConditionEditor key="chip" field={def(condition)} condition={condition} onChange={vi.fn()} onApply={vi.fn()} ready testId="apply" />,
    ]) {
      const { container, unmount } = render(editor);
      expect(operatorOf(container)).toHaveDisplayValue(operatorLabel(condition.operator));
      unmount();
    }
  });

  it('a software name match is not shown as "Any"', () => {
    draw(c('software.installed', 'notContains', 'Chrome'));
    expect(screen.getByTestId('filter-software-operator')).toHaveTextContent(operatorLabel('notContains'));
    expect(screen.getByTestId('filter-software-any')).toHaveAttribute('aria-pressed', 'false');
  });

  it.each([c('software.installed', 'isNull', ''), c('software.installed', 'startsWith', '')])('nor is one without a name that the field does not take: %j', (condition) => {
    draw(condition);
    expect(screen.getByTestId('filter-software-operator')).toHaveTextContent(operatorLabel(condition.operator));
    expect(screen.getByTestId('filter-software-any')).toHaveAttribute('aria-pressed', 'false');
  });

  it.each([c('software.installed', 'notContains', 'Chrome'), c('software.installed', 'startsWith', 'Chr')])('picking a program in place of a text match starts from that program: %j', (condition) => {
    const { onChange } = draw(condition);
    fireEvent.click(screen.getByTestId('filter-software-option-Slack'));
    expect(onChange).toHaveBeenLastCalledWith(c('software.installed', 'hasAny', ['Slack']));
    fireEvent.click(screen.getByTestId('filter-software-any'));
    expect(onChange).toHaveBeenLastCalledWith(c('software.installed', 'hasAny', []));
  });

  it('removing the name of a text match removes it', () => {
    const { onChange } = draw(c('software.installed', 'notContains', 'Chrome'));
    fireEvent.click(screen.getByTestId('filter-software-remove-Chrome'));
    expect(onChange).toHaveBeenCalledExactlyOnceWith(c('software.installed', 'hasAny', []));
  });

  it('a pick leaves out a blank item: the server takes none beside an id, an option or a name', () => {
    const { onChange } = draw(c('siteId', 'in', ['']));
    expect(screen.queryByTestId('filter-site-picker-selected')).toBeNull();
    fireEvent.click(screen.getByTestId(`filter-site-picker-option-${ID}`));
    expect(onChange).toHaveBeenLastCalledWith(c('siteId', 'in', [ID]));
    const software = draw(c('software.installed', 'hasAny', [' ']));
    fireEvent.click(screen.getByTestId('filter-software-option-Slack'));
    expect(software.onChange).toHaveBeenLastCalledWith(c('software.installed', 'hasAny', ['Slack']));
    const os = draw(c('osType', 'in', ['']));
    fireEvent.click(within(screen.getByTestId('value-multi-input')).getAllByRole('checkbox')[0]!);
    expect(os.onChange).toHaveBeenLastCalledWith(c('osType', 'in', ['windows']));
  });

  it('an edit of "any of" leaves out a blank item, and an edit of an exclusion keeps it', () => {
    const add = (operator: string) => {
      const { onChange } = draw(c('hostname', operator, ['web', '']));
      const input = screen.getByTestId('value-multi-input').querySelector('input')!;
      fireEvent.change(input, { target: { value: 'db' } });
      fireEvent.keyDown(input, { key: 'Enter' });
      cleanup();
      return onChange;
    };
    expect(add('in')).toHaveBeenLastCalledWith(c('hostname', 'in', ['web', 'db']));
    expect(add('notIn')).toHaveBeenLastCalledWith(c('hostname', 'notIn', ['web', '', 'db']));
  });

  it('an operator chosen in place of one the field does not take starts with a value of its own', () => {
    const condition = c('osType', 'contains', 'win');
    for (const editor of [
      (onChange: (next: FilterCondition) => void) => <ConditionRow value={condition} onChange={onChange} onRemove={vi.fn()} filterFields={[def(condition)]} />,
      (onChange: (next: FilterCondition) => void) => <ConditionEditor field={def(condition)} condition={condition} onChange={onChange} onApply={vi.fn()} ready testId="apply" />,
    ]) {
      const onChange = vi.fn();
      const { container, unmount } = render(editor(onChange));
      fireEvent.change(operatorOf(container)!, { target: { value: 'equals' } });
      expect(onChange).toHaveBeenCalledExactlyOnceWith(c('osType', 'equals', 'windows'));
      unmount();
    }
  });

  it('picking a site in place of a text match starts from that site', () => {
    const { onChange } = draw(c('siteId', 'contains', 'x'));
    fireEvent.click(screen.getByTestId(`filter-site-picker-option-${ID}`));
    expect(onChange).toHaveBeenCalledExactlyOnceWith(c('siteId', 'in', [ID]));
  });
});

describe('"All" on a software field', () => {
  const draw = (condition: FilterCondition) =>
    render(<FilterValueEditor field={def(condition)} condition={condition} onChange={vi.fn()} softwareOptions={['Chrome']} />);

  it('is offered only where the field takes it', () => {
    draw(c('software.installed', 'hasAny', ['Chrome'])).unmount();
    const { unmount } = draw(c('software.installed', 'hasAny', ['Chrome']));
    expect(screen.getByTestId('filter-software-all')).toBeInTheDocument();
    unmount();
    draw(c('software.notInstalled', 'hasAny', ['Chrome']));
    expect(screen.queryByTestId('filter-software-all')).toBeNull();
    expect(screen.getByTestId('filter-software-any')).toBeInTheDocument();
  });

  it('is shown where it is stored', () => {
    draw(c('software.notInstalled', 'hasAll', ['Chrome']));
    expect(screen.getByTestId('filter-software-all')).toHaveAttribute('aria-pressed', 'true');
  });
});
