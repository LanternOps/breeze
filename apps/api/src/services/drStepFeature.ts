/**
 * DR step types that belong to a feature the feature maturity registry hides by
 * default. One predicate for every place that reads or writes a group's step
 * type: execution start and dispatch (drExecutionService.ts) and plan group
 * writes (drPlanWrites.ts, used by the REST routes and the manage_dr_plan tool).
 */
import type { HiddenFeatureKey } from '@breeze/shared';
import { normalizeDrStepType, type DrStepType } from '@breeze/shared/constants';
import { isFeatureVisible } from './featureMaturity';

/** Step type → the hidden feature it belongs to (canonical spellings, see normalizeDrStepType). */
export const DR_STEP_FEATURE: Partial<Record<string, HiddenFeatureKey>> = {
  vm_restore_from_backup: 'backup_vm_restore_new',
  vm_instant_boot: 'backup_instant_boot',
};

/** The code a start or a group write answers when a step type's feature is not visible (HTTP 400). */
export const DR_STEP_TYPE_UNAVAILABLE = 'step_type_unavailable' as const;

/** The canonical step type of a group's restoreConfig, or null when it has none or an unknown one. */
export function drStepTypeOf(restoreConfig: unknown): DrStepType | null {
  if (!restoreConfig || typeof restoreConfig !== 'object' || Array.isArray(restoreConfig)) return null;
  return normalizeDrStepType((restoreConfig as Record<string, unknown>).commandType);
}

/** True when the restoreConfig's step type belongs to a hidden feature this server does not preview. */
export function isDrStepTypeHidden(restoreConfig: unknown): boolean {
  const stepType = drStepTypeOf(restoreConfig);
  const feature = stepType ? DR_STEP_FEATURE[stepType] : undefined;
  return feature !== undefined && !isFeatureVisible(feature);
}
