import { encryptedColumnRegistry, type EncryptedColumnSpec } from './encryptedColumnRegistry';
import { isAadV3FlagOn } from './encryptedColumnTransform';

/**
 * What ENABLE_AAD_V3=true does to a rotation run, per registered column. A
 * bound value opens only for a reader that passes the binding, so the walker
 * upgrades a column's unbound values only when its registry row says every
 * reader does (`readersPassBinding`). The rotation script prints this plan and
 * refuses to run with the flag on unless the operator allows the upgrade.
 */

export interface BindingUpgradePlan {
  flagOn: boolean;
  /** Unbound values are upgraded to bound with the flag on: every reader passes the binding. */
  upgrade: string[];
  /** Bound from the first write whatever the flag says (row-bound or always-bound columns). */
  alwaysBound: string[];
  /** Never upgraded: at least one reader opens the column without the binding. */
  keepUnbound: string[];
}

const location = (spec: EncryptedColumnSpec) => `${spec.table}.${spec.column}`;

export function bindingUpgradePlan(registry: readonly EncryptedColumnSpec[] = encryptedColumnRegistry): BindingUpgradePlan {
  const plan: BindingUpgradePlan = { flagOn: isAadV3FlagOn(), upgrade: [], alwaysBound: [], keepUnbound: [] };
  for (const spec of registry) {
    if (spec.ownKey) continue; // not sealed with the general key
    if (spec.aadBinding === 'row' || spec.alwaysAad) plan.alwaysBound.push(location(spec));
    else if (spec.readersPassBinding === true) plan.upgrade.push(location(spec));
    else plan.keepUnbound.push(location(spec));
  }
  return plan;
}

/** Why the run must not go ahead, or null. */
export function bindingFlagRefusal(plan: BindingUpgradePlan, allowUpgrade: boolean): string | null {
  if (!plan.flagOn || allowUpgrade) return null;
  return 'ENABLE_AAD_V3=true makes this run bind unbound values in the columns listed above, which cannot be undone '
    + 'without the old key. Unset ENABLE_AAD_V3, or re-run with --allow-binding-upgrade to go ahead.';
}

export function formatBindingUpgradePlan(plan: BindingUpgradePlan): string[] {
  if (!plan.flagOn) return [];
  return [
    `[secret-rotation] ENABLE_AAD_V3=true: will upgrade unbound values to bound in ${plan.upgrade.length} column(s) whose every reader passes the binding:`,
    ...plan.upgrade.map((l) => `  ${l}`),
    `[secret-rotation] will not upgrade ${plan.keepUnbound.length} column(s): a reader opens them without the binding:`,
    ...plan.keepUnbound.map((l) => `  ${l}`),
    `[secret-rotation] already bound whatever the flag says: ${plan.alwaysBound.length} column(s).`,
  ];
}
