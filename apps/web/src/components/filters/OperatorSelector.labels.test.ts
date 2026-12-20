import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, it, expect } from 'vitest';
import type { FilterOperator } from '@breeze/shared';
import { operatorLabel } from './OperatorSelector';
import { OperatorSelector } from './OperatorSelector';
import { FILTER_FIELDS } from './filterFields';
import { operatorLabel as listOperatorLabel } from '../devices/filterFields';
import { describeFilterConditions } from '../devices/filterMigration';

const decode = (s: string) => s.replace(/&gt;/g, '>').replace(/&lt;/g, '<').replace(/&amp;/g, '&');

function dialogLabels(operators: FilterOperator[], fieldType: Parameters<typeof OperatorSelector>[0]['fieldType']) {
  const html = renderToStaticMarkup(
    createElement(OperatorSelector, { value: operators[0], onChange: () => {}, operators, fieldType }),
  );
  return [...html.matchAll(/<option value="([^"]+)"[^>]*>([^<]*)<\/option>/g)].map(m => [m[1], decode(m[2])]);
}

describe('operator labels', () => {
  it('gives the null operators labels distinct from the array-empty operators', () => {
    expect(operatorLabel('isNull')).toBe('is null');
    expect(operatorLabel('isNotNull')).toBe('is not null');
    expect(operatorLabel('isNull')).not.toBe(operatorLabel('isEmpty'));
    expect(operatorLabel('isNotNull')).not.toBe(operatorLabel('isNotEmpty'));
  });

  it('uses the list wording', () => {
    expect(operatorLabel('equals')).toBe('is');
    expect(operatorLabel('notEquals')).toBe('is not');
    expect(operatorLabel('in')).toBe('is any of');
    expect(operatorLabel('notIn')).toBe('is none of');
    expect(operatorLabel('greaterThan')).toBe('>');
    expect(operatorLabel('before')).toBe('before');
  });

  it('is the same word in the group dialog and the list for every operator of every field', () => {
    for (const field of FILTER_FIELDS) {
      const ops = field.operators.filter(op => field.type !== 'boolean' || ['equals', 'notEquals'].includes(op));
      if (ops.length === 0) continue;
      for (const [op, text] of dialogLabels(field.operators, field.type)) {
        if (!ops.includes(op as FilterOperator)) continue;
        expect(text, `${field.key} ${op}`).toBe(listOperatorLabel(op as FilterOperator));
      }
    }
  });

  it('is the same word on the group card', () => {
    const ops: FilterOperator[] = ['equals', 'notEquals', 'in', 'notIn', 'greaterThan', 'before'];
    for (const operator of ops) {
      const [line] = describeFilterConditions({
        operator: 'AND',
        conditions: [{ field: 'hostname', operator, value: 'x' }],
      });
      expect(line).toBe(`Hostname ${listOperatorLabel(operator)} x`);
    }
  });

  it('reads an operator the table does not define as its own text', () => {
    for (const op of ['__proto__', 'constructor', 'toString', 'nope']) {
      expect(operatorLabel(op as never)).toBe(op);
    }
  });
});
