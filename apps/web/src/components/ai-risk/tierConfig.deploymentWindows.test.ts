import { describe, expect, it } from 'vitest';
import { RBAC_MAPPINGS, TIER_DEFINITIONS } from './tierConfig';

/** #15461: the preview of the maintenance windows is a read that needs the permission of its route. */
describe('tierConfig lists preview_windows of manage_software_deployments', () => {
  it('shows it with the Tier 1 reads', () => {
    const names = TIER_DEFINITIONS.find((t) => t.tier === 1)!.tools.map((entry) => entry.name);
    expect(names).toContain('manage_software_deployments (list/get/summary/results/preview_windows)');
  });

  it('maps RBAC per action', () => {
    expect(RBAC_MAPPINGS.manage_software_deployments).toEqual({
      list: 'devices.read', get: 'devices.read', summary: 'devices.read', results: 'devices.read',
      preview_windows: 'devices.execute', create: 'devices.execute', cancel: 'devices.execute', retry: 'devices.execute',
    });
  });
});
