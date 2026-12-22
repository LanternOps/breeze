/**
 * Which config-policy automations act on devices (#13622). A leaf with no
 * imports, so the service layer and the route gates
 * (`routes/configurationPolicies/automationExecuteGate.ts`) share one answer
 * without the service pulling in the auth middleware.
 */

/**
 * Action types that act on a device. `send_notification` and `create_alert`
 * do not touch a device. `ai_triage` is refused at run time for policy
 * automations (they carry no managing agent), so it runs nothing.
 */
export const DEVICE_ACTING_AUTOMATION_ACTION_TYPES: ReadonlySet<string> = new Set([
  'run_script',
  'execute_command',
  'deploy_software',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/**
 * An automation item that is enabled (absent `enabled` reads as true, as the
 * write path decomposes it) and has at least one device-acting action. The
 * action list is not normalized here: a device-acting action that would not
 * normalize still counts. An item with no action array at all reads as
 * running nothing, which is also what the worker would do with it.
 */
export function isEnabledDeviceActingAutomationItem(item: unknown): item is Record<string, unknown> & { actions: unknown[] } {
  if (!isRecord(item)) return false;
  const enabled = typeof item.enabled === 'boolean' ? item.enabled : true;
  if (!enabled || !Array.isArray(item.actions)) return false;
  return item.actions.some(
    (action) => isRecord(action) && typeof action.type === 'string' && DEVICE_ACTING_AUTOMATION_ACTION_TYPES.has(action.type),
  );
}

/** True when `settings` (an automation link's inline settings) holds an enabled device-acting automation. */
export function automationSettingsActOnDevices(settings: unknown): boolean {
  return isRecord(settings) && Array.isArray(settings.items) && settings.items.some(isEnabledDeviceActingAutomationItem);
}
