import type { FilterCondition, FilterFieldDefinition } from '@breeze/shared';
import { conditionIsComplete } from '../../../lib/filterConditionCompleteness';
import { isLinkable } from '../list/listFilterCodec';

/** Whether the bar may apply a condition: it says something about its field, and the link can hold it. */
export const conditionIsReady = (condition: FilterCondition, field?: FilterFieldDefinition): boolean =>
  conditionIsComplete(condition, field) && isLinkable(condition);
