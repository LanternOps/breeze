/**
 * The categories of a device's activity: what each one is called in an answer
 * (`category`, which the web translates), and how the codes of its actions start.
 * The feed's filter and the name of a row both read this table, so a row that a
 * filter finds also carries its name. The longest start decides:
 * `device.patch.` wins over `device.`.
 */
export const DEVICE_EVENT_CATEGORY_TABLE = [
  { category: 'device', starts: ['device.', 'device_', 'admin.device.', 'mobile.device.action'] },
  { category: 'agent', starts: ['agent.', 'agent_version.'] },
  { category: 'script', starts: ['script.', 'script_', 'agent.command.script'] },
  {
    category: 'patch',
    starts: [
      'patch.', 'patch_', 'update_ring.', 'device.patch.',
      'agent.command.patch_', 'agent.command.install_patches', 'agent.command.rollback_patches',
      'agent.command.verify_packages', 'agent.command.repair_package',
    ],
  },
  { category: 'alert', starts: ['alert.', 'alert_', 'mobile.alert.'] },
  { category: 'policy', starts: ['config_policy.', 'policy.', 'policy_'] },
  { category: 'deployment', starts: ['deployment.', 'deployment_', 'software.deployment.', 'software.deployment_'] },
  {
    category: 'backup',
    starts: [
      'backup.', 'backup_', 'bmr.', 'device.backup_', 'hyperv.backup', 'hyperv.restore', 'mssql.backup', 'mssql.restore',
      'agent.command.backup_', 'agent.command.bmr_', 'agent.command.bare_metal_rebuild', 'agent.command.vault_',
      'agent.command.vm_restore_', 'agent.command.vm_instant_boot', 'agent.command.hyperv_backup', 'agent.command.hyperv_restore',
      'agent.command.mssql_backup', 'agent.command.mssql_restore', 'agent.command.mssql_verify',
    ],
  },
  { category: 'discovery', starts: ['discovery.'] },
  { category: 'automation', starts: ['automation.', 'flow.'] },
  { category: 'maintenance', starts: ['maintenance_', 'device.maintenance.'] },
  { category: 'monitoring', starts: ['monitor.', 'monitor_', 'monitoring.', 'network_check.', 'snmp.'] },
  { category: 'ai', starts: ['ai.', 'ai_'] },
  { category: 'software', starts: ['software.', 'software_', 'device.software.', 'agent.command.software_'] },
  // Every action that no start above fits.
  { category: 'system', starts: [] },
] as const satisfies ReadonlyArray<{ category: string; starts: readonly string[] }>;

export type DeviceEventCategory = (typeof DEVICE_EVENT_CATEGORY_TABLE)[number]['category'];

/** Other names under which a filter may ask for a category. */
export const CATEGORY_ALIASES = { config_policy: 'policy', monitor: 'monitoring' } as const satisfies Record<string, DeviceEventCategory>;

const STARTS: ReadonlyArray<{ category: DeviceEventCategory; start: string }> = DEVICE_EVENT_CATEGORY_TABLE
  .flatMap(({ category, starts }) => starts.map((start) => ({ category, start })))
  .sort((a, b) => b.start.length - a.start.length);

/** The category that a filter names, or null when there is none of that name. */
export function resolveEventCategory(name: string): DeviceEventCategory | null {
  const category = Object.hasOwn(CATEGORY_ALIASES, name) ? CATEGORY_ALIASES[name as keyof typeof CATEGORY_ALIASES] : name;
  return DEVICE_EVENT_CATEGORY_TABLE.find((row) => row.category === category)?.category ?? null;
}

export function categoryOfAction(action: string): DeviceEventCategory {
  return STARTS.find(({ start }) => action.startsWith(start))?.category ?? 'system';
}

/**
 * What a filter tests: the action begins with one of `any` (null: with anything)
 * and with none of `none`, the longer starts that belong to another category.
 */
export function startsToRead(category: DeviceEventCategory): { any: string[] | null; none: string[] } {
  if (category === 'system') return { any: null, none: STARTS.map(({ start }) => start) };
  const any = STARTS.filter((row) => row.category === category).map(({ start }) => start);
  const none = STARTS
    .filter((row) => row.category !== category && any.some((own) => row.start.startsWith(own)))
    .map(({ start }) => start);
  return { any, none };
}
