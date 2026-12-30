/**
 * Whether a group rule may hold a condition on a device fact (#15690). The one
 * answer for the save (`filterEngine.validateFilter`) and for the text a person
 * approves before it (`deviceGroupRuleText.ts`). No database import, here or in
 * what it reads: approval text is built where there is none.
 */
import { DEVICE_FACTS, deviceFactFamilyOf } from '@breeze/shared';
import type { FilterCondition } from '@breeze/shared/types/filters';
import { DEVICE_FACTS_GROUP_USE } from './open';
import { readyDeviceFactField } from './ready';

/**
 * Why a rule may not hold the condition, or null; null too for a field that is
 * no fact. A rule waits until every server can evaluate it (`open.ts`), a
 * family can be for lists alone, and a fact can take fewer operators in a
 * group. An unready fact is an unknown field and an operator the fact does not
 * have at all is an invalid one: the definition check reports both. The value
 * is not read here.
 */
export function deviceFactGroupRefusal({ field, operator }: Pick<FilterCondition, 'field' | 'operator'>): string | null {
  const fact = readyDeviceFactField(field);
  const family = deviceFactFamilyOf(field);
  if (!fact || !family) return null;
  if (!DEVICE_FACTS_GROUP_USE || !DEVICE_FACTS[family].groupUse) {
    return `Groups cannot use '${fact.label}' yet. Remove it to save this filter.`;
  }
  return fact.groupOperators && fact.operators.includes(operator) && !fact.groupOperators.includes(operator)
    ? `Operator ${operator} not valid for field ${field}`
    : null;
}
