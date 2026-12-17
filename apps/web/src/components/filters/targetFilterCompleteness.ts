/**
 * Whether a device target's filter may be saved (#14360): the editors that
 * take a target from `DeviceTargetSelector` (software deployments,
 * automations, flows) ask this before they send it. The rule itself is the
 * shared one in `lib/filterConditionCompleteness` (#14356); this module only
 * gives it the field list the target picker's builder shows and words the
 * answer.
 */
import {
  structurallyEqual,
  templateLeafKinds,
  type DeploymentTargetConfig,
  type FilterCondition,
  type FilterFieldDefinition,
} from '@breeze/shared';
import { conditionIsComplete, firstIncompleteRuleEntry } from '@/lib/filterConditionCompleteness';
import { i18n } from '@/lib/i18n';
import { FILTER_FIELDS } from './filterFields';

/** The fields `DeviceTargetSelector`'s filter builder offers, and so the ones its conditions are read against. */
export const TARGET_FILTER_FIELDS: FilterFieldDefinition[] = FILTER_FIELDS;

/** Whatever order its keys come in: a stored row's jsonb keys are not in the order the form builds them. */
export const sameTargetFilter = (a: DeploymentTargetConfig | null | undefined, b: DeploymentTargetConfig): boolean =>
  a?.type === 'filter' && structurallyEqual(a.filter ?? null, b.filter ?? null);

/**
 * A condition whose value holds a whole-value flow template (`{{inputs.cores}}`,
 * or one end of a range): the run renders it to the referenced value with its
 * type kept, and the server's save-time validation masks type issues under it.
 * Such a value is read by its shape only, as the shared rule reads a condition
 * without its field: nothing blank, every end and part present. A template
 * with text around it renders to text and is read as text.
 */
const isCompleteTemplatedCondition = (c: FilterCondition): boolean =>
  [...templateLeafKinds(c.value).values()].includes('exact') && conditionIsComplete(c);

export interface TargetFilterOptions {
  /** A flow document: a condition whose value holds a whole-value flow template is read by its shape. Nothing renders it elsewhere. */
  templateValues?: boolean;
  /** The button the message answers: Save (default) or Next. */
  action?: 'save' | 'next';
}

/**
 * Why the target cannot be saved or taken to the next step, or null when it
 * can. Only a filter target is read: it needs a condition, every condition at
 * any nesting level must be complete for its operator, and no nested group
 * may be empty. The message names the first incomplete condition by its field
 * label, in the order the builder shows it.
 *
 * `opened` is the target the editor opened with (a stored automation or
 * flow): a filter left exactly as it was is saved as it is, so a record whose
 * stored filter already holds a blank condition still takes other edits.
 */
export function targetFilterError(
  target: DeploymentTargetConfig,
  opened?: DeploymentTargetConfig | null,
  options: TargetFilterOptions = {},
): string | null {
  if (target.type !== 'filter') return null;
  if (sameTargetFilter(opened, target)) return null;
  const filter = target.filter;
  if (!filter || filter.conditions.length === 0) return i18n.t('common:filters.targets.conditionRequired');
  const entry = firstIncompleteRuleEntry(filter, TARGET_FILTER_FIELDS, {
    countsAsComplete: options.templateValues ? isCompleteTemplatedCondition : undefined,
  });
  if (!entry) return null;
  const next = options.action === 'next';
  if (entry.kind === 'emptyGroup') {
    return next ? i18n.t('common:filters.targets.conditionGroupEmptyNext') : i18n.t('devices:deviceGroupForm.conditionGroupEmpty');
  }
  const field = entry.field?.label || entry.condition.field;
  return next
    ? i18n.t('common:filters.targets.conditionIncompleteNext', { field })
    : i18n.t('devices:deviceGroupForm.conditionIncomplete', { field });
}
