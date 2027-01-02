// How a condition on a device fact reads, on every surface (#15690): the chip,
// the operator list, the rows of the advanced editor and a group's rule text.
import '@/lib/i18n';

import { fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TFunction } from 'i18next';
import type { FilterCondition, FilterFieldDefinition } from '@breeze/shared';

import { i18n, loadLocale } from '@/lib/i18n';
import { factFamilyLabel } from '../devices/facts';
import { factFilterFields } from '../devices/facts/factRequest';
import { SECURITY_FACT_COLUMNS } from '../devices/facts/security';
import { FilterValueEditor, summarizeCondition } from '../devices/FilterValueEditor';
import { describeFilterConditions } from '../devices/filterMigration';
import { conditionText } from '../shared/filter/conditionText';
import { ConditionRow } from './ConditionRow';
import { operatorLabel } from './OperatorSelector';
import { ValueInput } from './ValueInput';

const LOCALES = ['en', 'de-DE', 'es-419', 'fr-CA', 'fr-FR', 'it-IT', 'pt-BR', 'tr-TR'] as const;
const facts = (): FilterFieldDefinition[] => {
  const t = i18n.getFixedT(i18n.language, ['factsSecurity', 'security']) as unknown as TFunction;
  return factFilterFields('security', { answer: null, own: 'security' }, SECURITY_FACT_COLUMNS.filterLabels(t), factFamilyLabel('security', t));
};
const fact = (name: string) => facts().find((field) => field.key === `securityStatus.${name}`)!;
const on = (field: FilterFieldDefinition, operator: FilterCondition['operator'], value: FilterCondition['value'] = ''): FilterCondition => ({ field: field.key, operator, value });
/** Not facts: a page's own yes/no field and a custom field. */
const PATCHED: FilterFieldDefinition = { key: 'patch.compliant', label: 'Compliant', category: 'computed', type: 'boolean', operators: ['equals', 'notEquals', 'isNull', 'isNotNull'] };
const CUSTOM: FilterFieldDefinition = { key: 'custom.rack', label: 'Rack', category: 'custom', type: 'string', operators: ['equals', 'isNull', 'isNotNull'] };

/** The condition's text on the devices chip, the shared chip and the group's card. */
const texts = (field: FilterFieldDefinition, condition: FilterCondition) => [
  summarizeCondition(field, condition),
  conditionText(field, condition),
  ...describeFilterConditions({ operator: 'AND', conditions: [condition] }, [field]),
];
const same = (text: string) => [text, text, text];
const options = (select: HTMLElement) => within(select).getAllByRole('option').map((option) => option.textContent);

const row = (field: FilterFieldDefinition, condition: FilterCondition, onChange = vi.fn()) => {
  render(<ConditionRow value={condition} onChange={onChange} onRemove={vi.fn()} filterFields={[field]} />);
  return onChange;
};

afterEach(async () => { await i18n.changeLanguage('en'); });

describe('"is unknown" and "is known"', () => {
  it('a fact without a value reads as unknown on every surface', () => {
    expect(texts(fact('firewallEnabled'), on(fact('firewallEnabled'), 'isNull'))).toEqual(same('Firewall is unknown'));
    expect(texts(fact('firewallEnabled'), on(fact('firewallEnabled'), 'isNotNull'))).toEqual(same('Firewall is known'));
    expect(texts(fact('passwordPolicyCompliant'), on(fact('passwordPolicyCompliant'), 'isNull'))).toEqual(same('Password policy is unknown'));
  });

  it('every other field keeps "is null" and "is not null"', () => {
    for (const field of [PATCHED, CUSTOM]) {
      expect(texts(field, on(field, 'isNull'))).toEqual(same(`${field.label} is null`));
      expect(texts(field, on(field, 'isNotNull'))).toEqual(same(`${field.label} is not null`));
    }
    // A value of the same report that is no fact, and a key that only looks like one.
    for (const key of ['securityStatus.riskLevel', 'constructor', undefined]) expect(operatorLabel('isNull', key), key).toBe('is null');
  });

  it('a stored rule whose fact this page does not know still says unknown', () => {
    expect(describeFilterConditions({ operator: 'AND', conditions: [{ field: 'securityStatus.adminAccounts', operator: 'isNull', value: '' }] }, []))
      .toEqual(['securityStatus.adminAccounts is unknown']);
  });

  it('the chip\'s operator list says it, for a fact alone', () => {
    const { rerender } = render(<FilterValueEditor field={fact('firewallEnabled')} condition={on(fact('firewallEnabled'), 'equals', true)} onChange={vi.fn()} />);
    expect(options(screen.getByTestId('filter-operator-select'))).toEqual(['is', 'is not', 'is unknown', 'is known']);
    rerender(<FilterValueEditor field={CUSTOM} condition={on(CUSTOM, 'equals', 'a')} onChange={vi.fn()} />);
    expect(options(screen.getByTestId('filter-operator-select'))).toEqual(['is', 'is null', 'is not null']);
  });

  it('the advanced editor offers and says it, for a yes/no fact too', () => {
    const onChange = row(fact('firewallEnabled'), on(fact('firewallEnabled'), 'equals', true));
    const select = screen.getAllByRole('combobox').find((box) => options(box).includes('is not'))!;
    expect(options(select)).toEqual(['is', 'is not', 'is unknown', 'is known']);
    fireEvent.change(select, { target: { value: 'isNull' } });
    expect(onChange).toHaveBeenCalledWith({ field: 'securityStatus.firewallEnabled', operator: 'isNull', value: '' });
  });

  it('the advanced editor offers another yes/no field what it did', () => {
    row(PATCHED, on(PATCHED, 'equals', true));
    expect(options(screen.getAllByRole('combobox').find((box) => options(box).includes('is not'))!)).toEqual(['is', 'is not']);
  });

  it.each(LOCALES)('%s has its own words for both', async (locale) => {
    await loadLocale(locale);
    const words = (['isUnknown', 'isKnown', 'isNull', 'isNotNull', 'isEmpty', 'isNotEmpty'] as const)
      .map((key) => i18n.getResource(locale, 'common', `filters.operators.${key}`) as string | undefined);
    for (const word of words) expect(word?.trim()).toBeTruthy();
    expect(new Set(words).size).toBe(words.length);
    if (locale !== 'en') expect(words[0]).not.toBe('is unknown');
  });
});

describe('On and Off', () => {
  it.each(['firewallEnabled', 'realTimeProtection'])('%s reads On and Off, however the link holds it', (name) => {
    const field = fact(name);
    for (const value of [true, 'true', 'yes']) expect(texts(field, on(field, 'equals', value))).toEqual(same(`${field.label} is On`));
    for (const value of [false, 'false', 'no']) expect(texts(field, on(field, 'equals', value))).toEqual(same(`${field.label} is Off`));
  });

  it('the value picker offers On and Off and stores true or false', () => {
    const onChange = vi.fn();
    render(<ValueInput field={fact('firewallEnabled')} operator="equals" value onChange={onChange} />);
    const select = screen.getByTestId('value-boolean-select');
    expect(options(select)).toEqual(['On', 'Off']);
    fireEvent.change(select, { target: { value: 'false' } });
    expect(onChange).toHaveBeenCalledWith(false);
  });

  it('every other yes/no field keeps Yes and No', () => {
    for (const field of [PATCHED, fact('passwordPolicyCompliant'), fact('recoveryKeyEscrowed'), fact('reported')]) {
      expect(summarizeCondition(field, on(field, 'equals', false)), field.key).toBe(`${field.label} is No`);
    }
    render(<ValueInput field={PATCHED} operator="equals" value onChange={vi.fn()} />);
    expect(options(screen.getByTestId('value-boolean-select'))).toEqual(['Yes', 'No']);
  });

  it('follows the language', async () => {
    await loadLocale('de-DE');
    await i18n.changeLanguage('de-DE');
    expect(summarizeCondition(fact('firewallEnabled'), on(fact('firewallEnabled'), 'equals', false))).toBe('Firewall ist Aus');
  });
});

describe('an encryption method nobody lists', () => {
  it('reads as it is on every surface, and stays what it was', () => {
    const field = fact('encryptionMethod');
    expect(field.type).toBe('enum');
    expect(texts(field, on(field, 'equals', 'BitLocker XTS'))).toEqual(same('Encryption method is BitLocker XTS'));
    expect(texts(field, on(field, 'in', ['bitlocker', 'dm-crypt']))).toEqual(same('Encryption method is any of BitLocker, dm-crypt'));
  });

  it('the pickers show it beside the list, not as a missing group', () => {
    const onChange = vi.fn();
    const { rerender } = render(<ValueInput field={fact('encryptionMethod')} operator="equals" value="BitLocker XTS" onChange={onChange} />);
    expect(screen.getByTestId('value-enum-select')).toHaveValue('BitLocker XTS');
    expect(options(screen.getByTestId('value-enum-select'))).toEqual(['BitLocker XTS', 'BitLocker', 'FileVault', 'LUKS', 'ZFS', 'None', 'Unknown']);
    rerender(<ValueInput field={fact('encryptionMethod')} operator="in" value={['bitlocker', 'dm-crypt']} onChange={onChange} />);
    expect(screen.getByRole('checkbox', { name: 'dm-crypt' })).toBeChecked();
    fireEvent.click(screen.getByRole('checkbox', { name: 'LUKS' }));
    expect(onChange).toHaveBeenCalledWith(['bitlocker', 'dm-crypt', 'luks']);
  });
});
