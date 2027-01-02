import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { applyLocale, i18n } from '@/lib/i18n';
import en from '@/locales/en/devices.json';
import { fieldLabel as labelOfKey, FILTER_FIELDS } from './filterFields';
import { FieldSelector } from './FieldSelector';
import { refusedTargetFilterMessage } from './refusedTargetFilter';
import { describeFilterConditions } from '../devices/filterMigration';

vi.mock('@/stores/auth', () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn() }));

const textAt = (path: string): unknown =>
  path.split('.').reduce<unknown>((at, step) => (at as Record<string, unknown> | undefined)?.[step], en.filterAddDropdown.fields);

afterEach(async () => { await act(() => applyLocale('en')); });

describe('the names of the filter fields', () => {
  it('are the English ones of the language file, word for word', () => {
    expect(FILTER_FIELDS.filter((field) => field.label !== textAt(field.key)).map((field) => field.key)).toEqual([]);
  });

  it('follow a language that is applied after the picker was drawn', async () => {
    render(<FieldSelector value="osVersion" onChange={() => {}} fields={FILTER_FIELDS} />);
    fireEvent.click(screen.getByTestId('condition-field-button'));
    expect(screen.getByTestId('condition-field-osVersion')).toHaveTextContent('OS Version');
    expect(screen.getByText('Operating System')).toBeInTheDocument();
    await act(async () => { await applyLocale('de-DE'); });
    expect(screen.getByTestId('condition-field-button')).toHaveTextContent('Betriebssystemversion');
    expect(screen.getByTestId('condition-field-osVersion')).toHaveTextContent('Betriebssystemversion');
    expect(screen.getByTestId('condition-field-groupId')).toHaveTextContent('Gruppenmitgliedschaft.');
    expect(screen.getByText('Betriebssystem')).toBeInTheDocument();
    expect(screen.queryByText('Operating System')).toBeNull();
  });

  it('are found by the word the person reads', async () => {
    await applyLocale('de-DE');
    render(<FieldSelector value="" onChange={() => {}} fields={FILTER_FIELDS} />);
    fireEvent.click(screen.getByTestId('condition-field-button'));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'betriebssystemv' } });
    expect(screen.getByTestId('condition-field-osVersion')).toBeInTheDocument();
    expect(screen.queryByTestId('condition-field-hostname')).toBeNull();
  });

  it('read the same where a saved filter is described and where one is refused', async () => {
    await applyLocale('de-DE');
    expect(labelOfKey('osVersion')).toBe('Betriebssystemversion');
    expect(labelOfKey('not.a.field')).toBe('not.a.field');
    expect(refusedTargetFilterMessage(['osVersion'])).toContain('Betriebssystemversion');
    expect(describeFilterConditions({ operator: 'AND', conditions: [{ field: 'osVersion', operator: 'isNull', value: '' }] })[0])
      .toMatch(/^Betriebssystemversion /);
  });

  it('keep the keys, the kinds and the order that a filter is sent with', async () => {
    const before = FILTER_FIELDS.map(({ key, type, operators }) => ({ key, type, operators }));
    await applyLocale('de-DE');
    expect(i18n.language).toBe('de-DE');
    expect(FILTER_FIELDS.map(({ key, type, operators }) => ({ key, type, operators }))).toEqual(before);
  });
});
