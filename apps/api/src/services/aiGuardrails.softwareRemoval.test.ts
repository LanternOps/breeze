/**
 * #8959 W7: the guardrail class, permissions and MFA of the removal actions of
 * `manage_software_inventory`. Removing an application from devices is Tier 3
 * with ONE approver (supervised, OD-6 ruled A; no two-person rule), needs
 * devices.execute like POST /software-inventory/remove, and devices.write as
 * well when it also turns on keep removing (POST /keep-removing's gate). The
 * preview is a read that needs devices.execute, as its route does.
 */
import { describe, expect, it } from 'vitest';
import { checkGuardrails, isReadOnlyResolution, requiredPermissionsForTool } from './aiGuardrails';
import { isMfaGatedToolAction } from './aiToolMfaGate';
import { requiresPinnedEffectDigest } from './actionIntents/pinnedEffectPolicy';

const TOOL = 'manage_software_inventory';
const EXECUTE = { resource: 'devices', action: 'execute' };
const WRITE = { resource: 'devices', action: 'write' };

describe('manage_software_inventory removal guardrails (#8959 W7)', () => {
  it('remove is Tier 3 supervised, not four-eyes, and its pin is mandatory', () => {
    const result = checkGuardrails(TOOL, { action: 'remove', orgId: 'o', softwareName: 'Zoom', deviceIds: ['d'] });
    expect(result).toMatchObject({ tier: 3, allowed: true, requiresApproval: true, approvalScope: 'supervised' });
    expect(isReadOnlyResolution(TOOL, result)).toBe(false);
    expect(requiresPinnedEffectDigest(TOOL, { action: 'remove' })).toBe(true);
  });

  it('remove with keepRemoving stays supervised', () => {
    const result = checkGuardrails(TOOL, { action: 'remove', orgId: 'o', softwareName: 'Zoom', deviceIds: ['d'], keepRemoving: true });
    expect(result).toMatchObject({ tier: 3, requiresApproval: true, approvalScope: 'supervised' });
  });

  it('stop_removal is Tier 3 supervised', () => {
    const result = checkGuardrails(TOOL, { action: 'stop_removal', orgId: 'o', softwareName: 'Zoom' });
    expect(result).toMatchObject({ tier: 3, allowed: true, requiresApproval: true, approvalScope: 'supervised' });
  });

  it('keep_removing_off is Tier 3 supervised, needs both grants of POST /stop-removing, and MFA (#14640)', () => {
    const result = checkGuardrails(TOOL, { action: 'keep_removing_off', orgId: 'o', softwareName: 'Zoom' });
    expect(result).toMatchObject({ tier: 3, allowed: true, requiresApproval: true, approvalScope: 'supervised' });
    expect(isReadOnlyResolution(TOOL, result)).toBe(false);
    expect(requiredPermissionsForTool(TOOL, { action: 'keep_removing_off' })).toEqual([WRITE, EXECUTE]);
    expect(isMfaGatedToolAction(TOOL, 'keep_removing_off')).toBe(true);
  });

  it('remove_preview is a Tier 1 read', () => {
    const result = checkGuardrails(TOOL, { action: 'remove_preview', softwareName: 'Zoom' });
    expect(result).toMatchObject({ tier: 1, allowed: true, requiresApproval: false });
    expect(isReadOnlyResolution(TOOL, result)).toBe(true);
  });

  it('remove needs devices.execute, and devices.write as well with keepRemoving', () => {
    expect(requiredPermissionsForTool(TOOL, { action: 'remove' })).toEqual([EXECUTE]);
    expect(requiredPermissionsForTool(TOOL, { action: 'remove', keepRemoving: false })).toEqual([EXECUTE]);
    expect(requiredPermissionsForTool(TOOL, { action: 'remove', keepRemoving: true })).toEqual([EXECUTE, WRITE]);
  });

  it('stop_removal and remove_preview need devices.execute', () => {
    expect(requiredPermissionsForTool(TOOL, { action: 'stop_removal' })).toEqual([EXECUTE]);
    expect(requiredPermissionsForTool(TOOL, { action: 'remove_preview' })).toEqual([EXECUTE]);
    // keepRemoving means nothing outside remove.
    expect(requiredPermissionsForTool(TOOL, { action: 'stop_removal', keepRemoving: true })).toEqual([EXECUTE]);
  });

  it('remove and stop_removal need MFA; the preview does not', () => {
    expect(isMfaGatedToolAction(TOOL, 'remove')).toBe(true);
    expect(isMfaGatedToolAction(TOOL, 'stop_removal')).toBe(true);
    expect(isMfaGatedToolAction(TOOL, 'remove_preview')).toBe(false);
  });
});

describe('software policy tool descriptions (#8959 W7)', () => {
  it('no longer offer maintenanceWindowOnly, which does nothing (OD-4)', async () => {
    const { aiTools } = await import('./aiTools');
    for (const name of ['manage_software_policy', 'manage_software_policies']) {
      const props = (aiTools.get(name)?.definition.input_schema as { properties: Record<string, { description?: string }> }).properties;
      expect(props.remediationOptions?.description, name).toBeDefined();
      expect(props.remediationOptions?.description, name).not.toContain('maintenanceWindowOnly');
    }
  });
});
