import '@/lib/i18n';

import { createElement } from 'react';
import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseReportSelection, REPORT_ROW_FIELDS, REPORT_SELECTION_TYPES } from '@breeze/shared';
import type { FilterCondition, FilterConditionGroup, FilterFieldDefinition, FilterOperator, ReportRowField } from '@breeze/shared';
import { REPORT_FILTER_CASES } from '@breeze/shared/testing/reportFilterCases';
import { heldDateTimeInstant } from '../../../lib/filterDateTime';
import { defaultFilterValue } from '../../filters/defaultFilterValue';
import { operatorLabel } from '../../filters/OperatorSelector';
import { ValueInput } from '../../filters/ValueInput';
import { conditionIsReady } from './conditionIsReady';

/**
 * The API filters a report's rows; the web never does. This holds the web's
 * reading of a condition to the one table that also tests the API's evaluator
 * and the Devices list's SQL (#15370).
 */
const forWeb = (field: ReportRowField): FilterFieldDefinition => ({ ...field, category: 'core' });
const conditionsOf = (group: FilterConditionGroup): FilterCondition[] =>
  group.conditions.flatMap((entry) => ('conditions' in entry ? conditionsOf(entry) : [entry]));
const asked = REPORT_FILTER_CASES.flatMap((c) => conditionsOf(c.filter).map((condition) => ({
  name: `${c.type}: ${c.name}`,
  condition,
  field: forWeb(REPORT_ROW_FIELDS[c.type].find((field) => field.key === condition.field)!),
})));

/** The part of the value editor that must be drawn for a field and an operator; null when it takes no value. */
function editorOf(field: FilterFieldDefinition, operator: FilterOperator): string | null {
  if (['isNull', 'isNotNull', 'isEmpty', 'isNotEmpty'].includes(operator)) return null;
  if (operator === 'withinLast' || operator === 'notWithinLast') return 'input[type="number"] + select';
  if (operator === 'between') return '[data-testid="value-range-from"]';
  if (operator === 'in' || operator === 'notIn') return '[data-testid="value-multi-input"]';
  switch (field.type) {
    case 'enum': return '[data-testid="value-enum-select"]';
    case 'boolean': return '[data-testid="value-boolean-select"]';
    case 'number': return '[data-testid="value-number-input"]';
    case 'date': return 'input[type="date"]';
    case 'datetime': return 'input[type="datetime-local"]';
    default: return '[data-testid="value-text-input"]';
  }
}

afterEach(cleanup);

describe('the cases of a report filter in the filter bar', () => {
  it('every case is a complete condition', () => {
    expect(asked.length).toBeGreaterThan(REPORT_FILTER_CASES.length);
    expect(asked.filter(({ condition, field }) => !conditionIsReady(condition, field)).map(({ name }) => name)).toEqual([]);
  });

  it('every offered operator has a label and a value editor', () => {
    const offered = REPORT_SELECTION_TYPES.flatMap((type) =>
      REPORT_ROW_FIELDS[type].flatMap((field) => field.operators.map((operator) => ({ type, field: forWeb(field), operator }))));
    expect(offered.length).toBeGreaterThan(100);
    for (const { type, field, operator } of offered) {
      const name = `${type} ${field.key} ${operator}`;
      expect(operatorLabel(operator), name).not.toBe('');
      expect(operatorLabel(operator), name).not.toContain('filters.operators');
      const { container, unmount } = render(createElement(ValueInput, {
        field, operator, value: defaultFilterValue(field, operator), onChange: vi.fn(),
      }));
      const editor = editorOf(field, operator);
      if (editor) expect(container.querySelector(editor), name).not.toBeNull();
      else expect(container.querySelector('input, select'), name).toBeNull();
      unmount();
    }
  });

  it('a date text gives the same instant', () => {
    const texts = asked.flatMap(({ condition: { value } }) =>
      (typeof value === 'object' && value !== null && 'from' in value ? [value.from, value.to] : [value]))
      .filter((value): value is string => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}/.test(value));
    expect(texts.some((text) => text.length === 10)).toBe(true);
    // The table holds values as they are stored; these are ways a script may write them.
    const written = ['2026-03-01', '2026-03-01T10:00', '2026-03-01 10:00:00', '2026-03-01T10:00:00.5Z', '2026-03-01T12:00:00+02:00', '2026-03-01T04:30:00-0530', '2026-03-01T12:00:00+02'];
    for (const text of [...texts, ...written]) {
      // As the API stores it, and so reads it.
      const parsed = parseReportSelection('alert_summary', {
        version: 1, filter: { operator: 'AND', conditions: [{ field: 'triggeredAt', operator: 'after', value: text }] },
      });
      const stored = parsed.ok ? (parsed.selection.filter!.conditions[0] as FilterCondition).value : parsed.issues;
      expect(heldDateTimeInstant(text)?.toISOString(), text).toBe(stored);
    }
    for (const text of ['2026-02-31', '2026-13-01', 'yesterday']) expect(heldDateTimeInstant(text), text).toBeNull();
  });
});
