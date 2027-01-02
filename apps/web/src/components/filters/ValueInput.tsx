import { useState, useMemo } from 'react';
import { X, Plus } from 'lucide-react';
import type { FilterFieldDefinition, FilterOperator, FilterValue } from '@breeze/shared';
import { useTranslation } from 'react-i18next';
import { dateInputValue, dateTimeInputValue, heldDateTimeFromInput } from '../../lib/filterDateTime';
import { filterValueLabel, titleCaseValue, yesNoValue } from './filterValueLabels';
import { fieldBaseKey } from './fieldBaseKey';
import { SoftwareNameInput } from './SoftwareNameInput';

interface ValueInputProps {
  value: FilterValue;
  onChange: (value: FilterValue) => void;
  field: FilterFieldDefinition | undefined;
  operator: FilterOperator;
  className?: string;
}

export function ValueInput({
  value,
  onChange,
  field,
  operator,
  className = ''
}: ValueInputProps) {
  const { t } = useTranslation('common');
  // Operators that don't need a value input
  const noValueOperators: FilterOperator[] = ['isNull', 'isNotNull', 'isEmpty', 'isNotEmpty'];
  if (noValueOperators.includes(operator)) {
    return (
      <div className="flex items-center py-2 text-sm text-muted-foreground italic">
        {t('filters.value.noValue')}
      </div>
    );
  }

  if (field && fieldBaseKey(field) === 'software.version') {
    const software = value && typeof value === 'object' && 'name' in value && 'version' in value
      ? value
      : { name: '', version: '' };
    return (
      <div className={`flex flex-wrap gap-2 ${className}`}>
        <label className="flex min-w-0 flex-1 flex-col gap-1 text-xs text-muted-foreground">
          {t('filters.value.softwareName')}
          <SoftwareNameInput
            type="text"
            data-testid="software-version-name-input"
            value={software.name}
            maxLength={500}
            onChange={e => onChange({ ...software, name: e.target.value })}
            placeholder={t('filters.value.softwareFullNameExample')}
            className="w-full rounded-md border bg-background px-3 py-2 text-sm text-foreground focus:outline-hidden focus:ring-2 focus:ring-ring"
          />
        </label>
        <label className="flex min-w-0 flex-1 flex-col gap-1 text-xs text-muted-foreground">
          {t('filters.value.softwareVersion')}
          <input
            type="text"
            data-testid="software-version-value-input"
            data-enter-applies=""
            value={software.version}
            maxLength={100}
            onChange={e => onChange({ ...software, version: e.target.value })}
            className="w-full rounded-md border bg-background px-3 py-2 text-sm text-foreground focus:outline-hidden focus:ring-2 focus:ring-ring"
          />
        </label>
      </div>
    );
  }

  const name = t('filterBar.value', { field: field?.label ?? '' });

  // Duration input for withinLast/notWithinLast
  if (operator === 'withinLast' || operator === 'notWithinLast') {
    return (
      <DurationInput
        name={name}
        value={value as { amount: number; unit: string }}
        onChange={onChange}
        className={className}
      />
    );
  }

  // Date range input for between
  if (operator === 'between') {
    return (
      <DateRangeInput
        name={name}
        value={value as { from: Date; to: Date }}
        onChange={onChange}
        className={className}
      />
    );
  }

  // Multi-select for in/notIn/hasAny/hasAll
  if (['in', 'notIn', 'hasAny', 'hasAll'].includes(operator)) {
    const items = Array.isArray(value) ? value.map(v => String(v)) : [];
    // An edit leaves blank items out: they are no option, hold nothing alone, and add rows to "any of".
    // Beside the other texts of an exclusion or of "all of" one narrows the match, so it stays.
    const keepBlank = !field?.enumValues && ['notIn', 'hasAll'].includes(operator) && items.some((v) => v.trim() !== '');
    const edit = (next: string[]) => onChange(keepBlank ? next : next.filter((v) => v.trim() !== ''));
    return (
      <MultiValueInput
        name={name}
        value={items}
        onChange={edit}
        enumValues={field?.enumValues}
        labelOf={(v) => enumLabel(field, v, t)}
        className={className}
      />
    );
  }

  // Enum select for enum types
  if (field?.type === 'enum' && field.enumValues) {
    const current = String(value ?? '');
    return (
      <select
        data-testid="value-enum-select"
        aria-label={name}
        value={current}
        onChange={(e) => onChange(e.target.value)}
        className={`w-full rounded-md border bg-background px-3 py-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring ${className}`}
      >
        {!field.enumValues.includes(current) && (
          <option value={current} disabled>
            {current ? enumLabel(field, current, t) : t('filters.value.selectValue')}
          </option>
        )}
        {field.enumValues.map((enumValue) => (
          <option key={enumValue} value={enumValue}>
            {enumLabel(field, enumValue, t)}
          </option>
        ))}
      </select>
    );
  }

  // Boolean select
  if (field?.type === 'boolean') {
    // Show Yes or No only when the condition holds it; a select left on its
    // first option would show "Yes" for a value that is not there. The texts
    // the server also reads (a quick chip stores 'yes', #14387) show as Yes or
    // No too, and stay as stored until a choice is made.
    const yes = yesNoValue(value);
    const current = yes === null ? '' : String(yes);
    return (
      <select
        data-testid="value-boolean-select"
        aria-label={name}
        value={current}
        onChange={(e) => onChange(e.target.value === 'true')}
        className={`w-full rounded-md border bg-background px-3 py-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring ${className}`}
      >
        {current === '' && (
          <option value="" disabled>{t('filters.value.selectValue')}</option>
        )}
        <option value="true">{filterValueLabel(field, true)}</option>
        <option value="false">{filterValueLabel(field, false)}</option>
      </select>
    );
  }

  // Number input
  if (field?.type === 'number') {
    return (
      <input
        type="number"
        data-testid="value-number-input"
        aria-label={name}
        data-single-value=""
        value={numberInputValue(value)}
        // Empty is no number, not 0: the condition waits.
        onChange={(e) => onChange(Number.isNaN(e.target.valueAsNumber) ? '' : e.target.valueAsNumber)}
        className={`w-full rounded-md border bg-background px-3 py-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring ${className}`}
        placeholder={t('filters.value.enterNumber')}
      />
    );
  }

  // Date/datetime input. A date-time is shown in the user's zone and held as
  // UTC (lib/filterDateTime); a date is a calendar day, with no zone shift.
  if (field?.type === 'date' || field?.type === 'datetime') {
    const isDate = field.type === 'date';
    return (
      <input
        type={isDate ? 'date' : 'datetime-local'}
        data-testid="value-date-input"
        aria-label={name}
        value={isDate ? dateInputValue(value) : dateTimeInputValue(value)}
        onChange={(e) => onChange(isDate ? e.target.value : heldDateTimeFromInput(e.target.value))}
        className={`w-full rounded-md border bg-background px-3 py-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring ${className}`}
      />
    );
  }

  // Default text input
  return (
    <input
      type="text"
      data-testid="value-text-input"
      aria-label={name}
      data-single-value=""
      value={typeof value === 'string' ? value : ''}
      onChange={(e) => onChange(e.target.value)}
      className={`w-full rounded-md border bg-background px-3 py-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring ${className}`}
      placeholder={getPlaceholder(field, operator, t)}
    />
  );
}

// Sub-components

type DurationUnit = 'minutes' | 'hours' | 'days' | 'weeks' | 'months';

function DurationInput({
  name,
  value,
  onChange,
  className
}: {
  name: string;
  value: { amount: number; unit: string };
  onChange: (value: FilterValue) => void;
  className?: string;
}) {
  const { t } = useTranslation('common');
  const safeValue = value && typeof value === 'object' && 'amount' in value
    ? value
    : { amount: 7, unit: 'days' as DurationUnit };

  const handleUnitChange = (newUnit: string) => {
    const validUnit = newUnit as DurationUnit;
    onChange({ amount: safeValue.amount, unit: validUnit });
  };

  const handleAmountChange = (newAmount: number) => {
    const validUnit = safeValue.unit as DurationUnit;
    onChange({ amount: newAmount || 1, unit: validUnit });
  };

  return (
    <div className={`flex items-center gap-2 ${className}`}>
      <input
        type="number"
        aria-label={name}
        value={safeValue.amount}
        onChange={(e) => handleAmountChange(e.target.valueAsNumber)}
        min={1}
        className="w-20 rounded-md border bg-background px-3 py-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
      />
      <select
        aria-label={t('filterBar.valueUnit', { name })}
        value={safeValue.unit}
        onChange={(e) => handleUnitChange(e.target.value)}
        className="rounded-md border bg-background px-2 py-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
      >
        <option value="minutes">{t('filters.value.units.minutes')}</option>
        <option value="hours">{t('filters.value.units.hours')}</option>
        <option value="days">{t('filters.value.units.days')}</option>
        <option value="weeks">{t('filters.value.units.weeks')}</option>
        <option value="months">{t('filters.value.units.months')}</option>
      </select>
    </div>
  );
}

function DateRangeInput({
  name,
  value,
  onChange,
  className
}: {
  name: string;
  value: { from: Date; to: Date };
  onChange: (value: FilterValue) => void;
  className?: string;
}) {
  const { t } = useTranslation('common');
  // An empty value shows empty dates; the first date picked fills both ends,
  // so the range holds what the inputs show.
  const range = value && typeof value === 'object' && 'from' in value && 'to' in value ? value : null;
  const dateStr = (d: Date | string | undefined) => {
    if (d instanceof Date) return Number.isNaN(d.getTime()) ? '' : d.toISOString().slice(0, 10);
    return typeof d === 'string' ? d.slice(0, 10) : '';
  };
  const set = (end: 'from' | 'to', picked: string) => {
    if (!picked) return;
    const date = new Date(picked);
    onChange(range ? { ...range, [end]: date } : { from: date, to: date });
  };

  return (
    <div className={`flex items-center gap-2 ${className}`}>
      <input
        type="date"
        data-testid="value-range-from"
        aria-label={t('filterBar.valueFrom', { name })}
        value={dateStr(range?.from)}
        onChange={(e) => set('from', e.target.value)}
        className="rounded-md border bg-background px-2 py-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
      />
      <span className="text-sm text-muted-foreground">{t('filters.value.to')}</span>
      <input
        type="date"
        data-testid="value-range-to"
        aria-label={t('filterBar.valueTo', { name })}
        value={dateStr(range?.to)}
        onChange={(e) => set('to', e.target.value)}
        className="rounded-md border bg-background px-2 py-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
      />
    </div>
  );
}

function MultiValueInput({
  name,
  value,
  onChange,
  enumValues,
  labelOf,
  className
}: {
  name: string;
  value: string[];
  onChange: (value: string[]) => void;
  enumValues?: string[];
  labelOf: (value: string) => string;
  className?: string;
}) {
  const { t } = useTranslation('common');
  const [inputValue, setInputValue] = useState('');
  const label = (v: string) => enumValues ? labelOf(v) : v;

  const addValue = (newValue: string) => {
    const trimmed = newValue.trim();
    if (trimmed && !value.includes(trimmed)) {
      onChange([...value, trimmed]);
    }
    setInputValue('');
  };

  const removeValue = (valueToRemove: string) => {
    onChange(value.filter((v) => v !== valueToRemove));
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      addValue(inputValue);
    }
  };

  // If we have enum values, show checkboxes instead of free text
  if (enumValues && enumValues.length <= 10) {
    return (
      <div data-testid="value-multi-input" className={`flex flex-wrap gap-2 ${className}`}>
        {[...enumValues, ...value.filter((v) => !enumValues.includes(v))].map((enumValue) => {
          const isSelected = value.includes(enumValue);
          return (
            <label
              key={enumValue}
              className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs cursor-pointer transition ${
                isSelected
                  ? 'border-primary bg-primary/10 text-primary'
                  : 'hover:bg-muted'
              }`}
            >
              <input
                type="checkbox"
                checked={isSelected}
                onChange={() => {
                  if (isSelected) {
                    removeValue(enumValue);
                  } else {
                    onChange([...value, enumValue]);
                  }
                }}
                className="sr-only"
              />
              {label(enumValue)}
            </label>
          );
        })}
      </div>
    );
  }

  return (
    <div data-testid="value-multi-input" className={className}>
      <div className="flex flex-wrap gap-1 u-min-h-px-36 p-1 rounded-md border bg-background">
        {value.map((v) => (
          <span
            key={v}
            className="inline-flex items-center gap-1 rounded-full border bg-muted px-2 py-0.5 text-xs"
          >
            {label(v)}
            <button
              type="button"
              aria-label={`${t('actions.remove')}: ${label(v)}`}
              onClick={() => removeValue(v)}
              className="rounded-full p-0.5 hover:bg-background"
            >
              <X className="h-3 w-3" />
            </button>
          </span>
        ))}
        {enumValues ? (
          <select
            data-testid="value-multi-add"
            aria-label={name}
            value=""
            onChange={(e) => onChange([...value, e.target.value])}
            className="flex-1 min-w-[100px] h-7 bg-transparent px-2 text-sm outline-hidden"
          >
            <option value="" disabled>{t('actions.add')}</option>
            {enumValues.filter((v) => !value.includes(v)).map((v) => (
              <option key={v} value={v}>{label(v)}</option>
            ))}
          </select>
        ) : (
        <input
          type="text"
          aria-label={name}
          value={inputValue}
          onChange={(e) => setInputValue(e.target.value)}
          onKeyDown={handleKeyDown}
          onBlur={() => inputValue && addValue(inputValue)}
          placeholder={value.length === 0 ? t('filters.value.typeAndEnter') : ''}
          className="flex-1 min-w-[100px] h-7 bg-transparent px-2 text-sm outline-hidden"
        />
        )}
      </div>
    </div>
  );
}

// Helpers

// A number held as text ("14" in an old link) filters like the number, so it is shown too.
function numberInputValue(value: FilterValue): number | string {
  if (typeof value === 'number') return Number.isNaN(value) ? '' : value;
  return typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value)) ? value.trim() : '';
}

// Enum values whose Title-Cased raw value no longer matches the product's
// preferred wording get an explicit locale-key override here instead of a
// hard-coded English string — see filters.value.enumOverrides in common.json.
const ENUM_VALUE_OVERRIDE_KEYS: Record<string, string> = {
  decommissioned: 'filters.value.enumOverrides.decommissioned'
};

// A value reads as its label (#14387): the field's own labels first. A
// Device Group or Site id without one is a group or site that is not among the
// options (deleted, or of another organization) (#13448); any other value
// without one (an encryption method typed before it was a list) reads as it is,
// as on the chip. Then the labels the app uses for the catalog's fixed values ("Online", "macOS");
// a value none covers is Title-Cased.
function enumLabel(field: FilterFieldDefinition | undefined, value: string, t: (key: string) => string): string {
  if (field?.enumLabels) {
    if (Object.hasOwn(field.enumLabels, value)) return field.enumLabels[value];
    if (fieldBaseKey(field) === 'siteId') return t('filters.value.unknownSite');
    return fieldBaseKey(field) === 'groupId' ? t('filters.value.unknownGroup') : value;
  }
  return filterValueLabel(field, value, 'none') ?? formatEnumValue(value, t);
}

function formatEnumValue(value: string, t: (key: string) => string): string {
  if (Object.hasOwn(ENUM_VALUE_OVERRIDE_KEYS, value)) {
    return t(/* i18n-dynamic */ ENUM_VALUE_OVERRIDE_KEYS[value]);
  }
  return titleCaseValue(value);
}

function getPlaceholder(field: FilterFieldDefinition | undefined, operator: FilterOperator, t: (key: string) => string): string {
  if (operator === 'matches') {
    return t('filters.value.regex');
  }
  const key = field ? fieldBaseKey(field) : undefined;
  if (key?.includes('ip')) {
    return t('filters.value.ipExample');
  }
  if (key?.includes('mac')) {
    return t('filters.value.macExample');
  }
  if (key === 'hostname') {
    return t('filters.value.hostnameExample');
  }
  if (key === 'software.installed' || key === 'software.notInstalled') {
    return t('filters.value.softwareExample');
  }
  return t('filters.value.enterValue');
}

export default ValueInput;
