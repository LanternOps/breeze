import '@/lib/i18n';

import { render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FilterCondition, FilterFieldDefinition } from '@breeze/shared';

import { i18n, loadLocale } from '@/lib/i18n';
import { FILTER_FIELDS } from './filterFields';
import { filterValueLabel, hasFixedValueLabel } from './filterValueLabels';
import { ValueInput } from './ValueInput';
import { summarizeCondition } from '../devices/FilterValueEditor';
import { describeFilterConditions } from '../devices/filterMigration';

const and = (...conditions: FilterCondition[]) => ({ operator: 'AND' as const, conditions });
const FIXED_VALUE_FIELDS = FILTER_FIELDS.filter((f) => (f.enumValues?.length ?? 0) > 0);
const YES_NO_FIELDS = FILTER_FIELDS.filter((f) => f.type === 'boolean');
const field = (key: string) => FILTER_FIELDS.find((f) => f.key === key)!;
/** The value the chip or card shows: what follows the field label and the operator. */
const shown = (text: string, f: FilterFieldDefinition) => text.slice(text.indexOf(f.label) + f.label.length);

afterEach(async () => {
  await i18n.changeLanguage('en');
});

// #14387: one test walks every field with fixed values in the catalog, so a
// value added there without a label fails here instead of reaching a chip or a
// group card as its raw text ("Status is online", "OS Type is macos").
describe('every fixed value of the filter catalog reads as a label', () => {
  it('the catalog has fields with fixed values to walk', () => {
    expect(FIXED_VALUE_FIELDS.map((f) => f.key)).toEqual(expect.arrayContaining(['status', 'osType', 'deviceRole', 'watchdogStatus']));
  });

  for (const f of FIXED_VALUE_FIELDS) {
    describe(f.key, () => {
      it.each(f.enumValues!)('%s has a label of its own', (value) => {
        expect(hasFixedValueLabel(f, value)).toBe(true);
        const label = filterValueLabel(f, value);
        expect(label).not.toBe('');
        // The label is a word for people, not the stored value (identifiers
        // such as x64 and containerd read as themselves).
        if (label === value) expect(['x64', 'x86', 'containerd']).toContain(value);
      });

      it.each(f.enumValues!)('the chip and the group card show %s by its label', (value) => {
        const label = filterValueLabel(f, value);
        const operator = f.operators.includes('equals') ? 'equals' : 'hasAny';
        const condition: FilterCondition = { field: f.key, operator, value: operator === 'equals' ? value : [value] };
        expect(shown(summarizeCondition(f, condition), f)).toContain(label);
        expect(shown(describeFilterConditions(and(condition))[0]!, f)).toContain(label);
        if (label !== value) {
          expect(shown(summarizeCondition(f, condition), f).split(/[ ,]+/)).not.toContain(value);
          expect(shown(describeFilterConditions(and(condition))[0]!, f).split(/[ ,]+/)).not.toContain(value);
        }
      });
    });
  }

  it('reads Status and OS as the Devices list does', () => {
    expect(summarizeCondition(field('status'), { field: 'status', operator: 'equals', value: 'online' })).toBe('Status is Online');
    expect(summarizeCondition(field('osType'), { field: 'osType', operator: 'equals', value: 'windows' })).toBe('OS Type is Windows');
    expect(summarizeCondition(field('osType'), { field: 'osType', operator: 'in', value: ['macos', 'linux'] })).toBe('OS Type is any of macOS, Linux');
    expect(describeFilterConditions(and({ field: 'osType', operator: 'equals', value: 'macos' }))).toEqual(['OS Type equals macOS']);
  });

  it('a field’s own labels come first, and a value no label covers reads as it is', () => {
    const page: FilterFieldDefinition = { key: 'bitlocker.method', label: 'Method', category: 'custom', type: 'enum', operators: ['equals'], enumValues: ['aes'], enumLabels: { aes: 'AES' } };
    expect(filterValueLabel(page, 'aes')).toBe('AES');
    expect(filterValueLabel(field('hostname'), 'srv-01')).toBe('srv-01');
    expect(filterValueLabel(field('status'), 'retired')).toBe('retired');
  });

  it('labels are translated', async () => {
    await loadLocale('fr-FR');
    await i18n.changeLanguage('fr-FR');
    const online = i18n.t('devices:deviceList.statuses.full.online');
    expect(online).not.toBe('Online');
    expect(summarizeCondition(field('status'), { field: 'status', operator: 'equals', value: 'online' })).toContain(online);
    expect(filterValueLabel(field('watchdogStatus'), 'connected')).toBe('Connecté');
    expect(filterValueLabel(field('isHeadless'), 'yes')).toBe(i18n.t('common:labels.yes'));
  });
});

describe('the value picker shows the same labels', () => {
  it('the single select reads macOS, not Macos', () => {
    render(<ValueInput field={field('osType')} operator="equals" value="macos" onChange={vi.fn()} />);
    const select = screen.getByTestId('value-enum-select') as HTMLSelectElement;
    expect(within(select).getByRole('option', { name: 'macOS' })).toBeInTheDocument();
    expect(within(select).queryByRole('option', { name: 'Macos' })).toBeNull();
    expect(select.selectedOptions[0]!.textContent).toBe('macOS');
  });

  it('the multi select reads the Devices list’s status words', () => {
    render(<ValueInput field={field('status')} operator="in" value={['decommissioned']} onChange={vi.fn()} />);
    const multi = screen.getByTestId('value-multi-input');
    expect(within(multi).getByText('Online')).toBeInTheDocument();
    expect(within(multi).getByText('Removed')).toBeInTheDocument();
  });

  it('every fixed value reads as its label in the picker', () => {
    for (const f of FIXED_VALUE_FIELDS.filter((x) => x.operators.includes('equals'))) {
      const { unmount } = render(<ValueInput field={f} operator="equals" value="" onChange={vi.fn()} />);
      const options = within(screen.getByTestId('value-enum-select')).getAllByRole('option').map((o) => o.textContent);
      for (const value of f.enumValues!) expect(options, `${f.key} ${value}`).toContain(filterValueLabel(f, value));
      unmount();
    }
  });
});

// #14387 item 3: a quick chip stores the text 'yes'; links and older rules
// hold 'true' / 'false' / 'no'. All of them read as Yes or No, and opening one
// does not rewrite what is stored.
describe('yes/no values held as text', () => {
  it.each<[unknown, 'Yes' | 'No']>([[true, 'Yes'], ['true', 'Yes'], ['yes', 'Yes'], [false, 'No'], ['false', 'No'], ['no', 'No']])(
    '%j reads as %s on every yes/no field, in the chip and on the group card',
    (value, word) => {
      for (const f of YES_NO_FIELDS) {
        const condition = { field: f.key, operator: 'equals', value } as FilterCondition;
        expect(summarizeCondition(f, condition)).toBe(`${f.label} is ${word}`);
        expect(describeFilterConditions(and(condition))).toEqual([`${f.label} equals ${word}`]);
      }
    },
  );

  it.each<[unknown, 'true' | 'false']>([['yes', 'true'], ['no', 'false'], ['true', 'true'], ['false', 'false'], [true, 'true'], [false, 'false']])(
    'the select shows %j as chosen and leaves it as stored',
    (value, option) => {
      const onChange = vi.fn();
      render(<ValueInput field={field('patches.pending')} operator="equals" value={value as never} onChange={onChange} />);
      const select = screen.getByTestId('value-boolean-select') as HTMLSelectElement;
      expect(select.value).toBe(option);
      expect(select.selectedOptions[0]!.textContent).toBe(option === 'true' ? 'Yes' : 'No');
      expect(within(select).queryByText('Select a value')).toBeNull();
      expect(onChange).not.toHaveBeenCalled();
    },
  );

  it('a value that is not yes or no still asks for one', () => {
    render(<ValueInput field={field('patches.pending')} operator="equals" value="" onChange={vi.fn()} />);
    expect((screen.getByTestId('value-boolean-select') as HTMLSelectElement).value).toBe('');
  });
});
