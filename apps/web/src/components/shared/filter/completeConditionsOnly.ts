import type { FilterConditionGroup } from '@breeze/shared';
import { conditionIsComplete } from '../../../lib/filterConditionCompleteness';
import { isGroup } from './filterGroup';
import type { FilterSupports } from './types';

/**
 * For a list whose query leaves out a condition with no value: it takes a
 * filter only when every condition has one, so a link with `hostname contains ""`
 * holds the list instead of showing the rows of the rest. `reason` is
 * translated. A row still being built in the bar never reaches the list.
 */
export const completeConditionsOnly =
  (reason: string): FilterSupports =>
  (group) => {
    const unsupported: Array<{ path: number[]; reason: string }> = [];
    const walk = (g: FilterConditionGroup, path: number[]) =>
      g.conditions.forEach((entry, i) => {
        if (isGroup(entry)) walk(entry, [...path, i]);
        else if (!conditionIsComplete(entry)) unsupported.push({ path: [...path, i], reason });
      });
    walk(group, []);
    return unsupported.length === 0 ? { ok: true } : { ok: false, unsupported };
  };
