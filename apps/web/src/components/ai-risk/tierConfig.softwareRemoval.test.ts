import { describe, expect, it } from 'vitest';
import { RATE_LIMIT_CONFIGS, RBAC_MAPPINGS, TIER_DEFINITIONS } from './tierConfig';

/**
 * #14780: the three removal actions of manage_software_inventory (remove_preview,
 * remove, stop_removal) must show under the tier and permission
 * aiGuardrails.ts enforces (tier lists and the permission map at the time of
 * writing). The cross-package parity test proves tiers of rows that exist; this
 * suite pins the per-action entries and permissions as literals.
 */
function toolEntries(tier: number): string[] {
  return TIER_DEFINITIONS.find((t) => t.tier === tier)!.tools.map((entry) => entry.name);
}

describe('tierConfig lists the manage_software_inventory removal actions', () => {
  it('shows remove_preview with the Tier 1 reads', () => {
    expect(toolEntries(1)).toContain('manage_software_inventory (list/names/devices/remove_preview)');
  });

  it('shows remove, stop_removal and keep_removing_off with the Tier 3 entry', () => {
    expect(toolEntries(3)).toContain('manage_software_inventory (approve/deny/clear/keep_removing_off/remove/stop_removal)');
  });

  it('words stop_removal as stopping running removals, not turning keep removing off', () => {
    const entry = TIER_DEFINITIONS.find((t) => t.tier === 3)!.tools
      .find((tool) => tool.name.startsWith('manage_software_inventory'))!;
    expect(entry.description).toMatch(/stop_removal \(Stop removal\) stops the title's removals that have not finished/);
    expect(entry.description).toMatch(/does not end Keep removing; keep_removing_off \(not offered to AI agents\) ends it and leaves the application blocked, clear ends it and takes the application off the list/);
    expect(entry.description).not.toMatch(/stop_removing/);
  });

  it('says remove is not offered to AI agents (#14640)', () => {
    const entry = TIER_DEFINITIONS.find((t) => t.tier === 3)!.tools
      .find((tool) => tool.name.startsWith('manage_software_inventory'))!;
    expect(entry.description).toMatch(/remove uninstalls an application from devices \(not offered to AI agents/);
  });

  it('lists devices.execute on the tool row', () => {
    const row = RATE_LIMIT_CONFIGS.find((c) => c.toolName === 'manage_software_inventory');
    expect(row?.permission).toBe('devices.read / devices.write / devices.execute');
  });

  it('maps RBAC per action', () => {
    expect(RBAC_MAPPINGS.manage_software_inventory).toEqual({
      list: 'devices.read', names: 'devices.read', devices: 'devices.read',
      approve: 'devices.write', deny: 'devices.write', clear: 'devices.write',
      keep_removing_off: 'devices.write + devices.execute',
      remove_preview: 'devices.execute',
      remove: 'devices.execute',
      stop_removal: 'devices.execute',
    });
  });
});
