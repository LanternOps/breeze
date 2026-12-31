/**
 * What an automation's stored target says before any device is read.
 *
 * The run's resolver (`resolveAutomationTargetsDetailed` in
 * automationRuntime.ts) and the move to Flows
 * (`flows/conversion/convertAutomation.ts`) both read the target through these
 * functions, so the move judges a target the way the run does. In order:
 *
 *  1. a target config (`{ type: 'all' | 'devices' | 'groups' | 'filter' }`);
 *  2. a condition array, even an empty one. A condition with no type, no value
 *     or a type the run does not know selects every device;
 *  3. the trigger's device list;
 *  4. none of these: every device of the owner.
 */
import { LEGACY_CONDITION_TYPES, type DeploymentTargetConfig } from '@breeze/shared';

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** An object of any other shape (`{}`, an unknown type) is not a target config: the run reads on. */
export function isDeploymentTargetConfig(value: unknown): value is DeploymentTargetConfig {
  if (!isPlainRecord(value)) return false;
  const { type } = value;
  return type === 'all' || type === 'devices' || type === 'groups' || type === 'filter';
}

/** Whether the run applies this condition; one it does not apply selects every device. */
export function isEffectiveTargetCondition(condition: unknown): condition is Record<string, unknown> {
  if (!isPlainRecord(condition)) return false;
  const { type, value } = condition;
  return typeof type === 'string'
    && (LEGACY_CONDITION_TYPES as readonly string[]).includes(type)
    && typeof value === 'string'
    && value.length > 0;
}

/** The device ids of a trigger's own device list; read only when there is no target config and no condition array. */
export function triggerTargetDeviceIds(trigger: unknown): string[] {
  if (!isPlainRecord(trigger) || !Array.isArray(trigger.deviceIds)) return [];
  return trigger.deviceIds.filter((id): id is string => typeof id === 'string' && id.length > 0);
}

/**
 * The stored fields that limit the target, as names (never a value). Empty
 * exactly when the target is every device of the owner.
 */
export function automationTargetLimits(automation: { conditions: unknown; trigger: unknown }): string[] {
  const { conditions, trigger } = automation;
  if (isDeploymentTargetConfig(conditions)) return conditions.type === 'all' ? [] : [`conditions.type ${conditions.type}`];
  if (Array.isArray(conditions)) {
    return conditions.flatMap((c, n) => (isEffectiveTargetCondition(c) ? [`conditions[${n}].type ${String(c.type)}`] : []));
  }
  return triggerTargetDeviceIds(trigger).length > 0 ? ['trigger.deviceIds'] : [];
}
