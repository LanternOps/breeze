/**
 * Lookups that change nothing run without an approval card: the monitor type
 * catalogue, deliverables, key dates and a device's service list. Every write
 * of the same tools keeps the approval it had.
 *
 * NOTE: no vi.mock — needs the REAL aiTools registry for base tiers.
 */
import { describe, expect, it } from 'vitest';
import { checkGuardrails } from './aiGuardrails';

const DEVICE = '11111111-1111-4111-8111-111111111111';
const ORG = '22222222-2222-4222-8222-222222222222';

describe('pure lookups are Tier 2 read-only', () => {
  it.each([
    ['monitor types', 'manage_monitor_definitions', { action: 'describe' }],
    ['one monitor type', 'manage_monitor_definitions', { action: 'describe', kind: 'event_log' }],
    ['deliverables', 'list_deliverables', { orgId: ORG }],
    ['key dates', 'manage_key_dates', { action: 'list', orgId: ORG }],
    ['services, execute_command', 'execute_command', { deviceId: DEVICE, commandType: 'list_services' }],
    ['services, manage_services', 'manage_services', { deviceId: DEVICE, action: 'list' }],
  ])('%s', (_label, tool, input) => {
    expect(checkGuardrails(tool, input)).toMatchObject({ tier: 2, allowed: true, requiresApproval: false, readOnly: true });
  });
});

describe('every write of those tools keeps its approval', () => {
  it.each(['create', 'update', 'delete', 'enable', 'disable', 'attach', 'detach'])('manage_monitor_definitions %s', (action) => {
    const check = checkGuardrails('manage_monitor_definitions', { action });
    expect(check).toMatchObject({ tier: 3, requiresApproval: true });
    expect(check.readOnly).toBeUndefined();
  });

  it.each(['create', 'update', 'delete'])('manage_key_dates %s is not read-only', (action) => {
    const check = checkGuardrails('manage_key_dates', { action, orgId: ORG });
    expect(check.tier).toBeGreaterThanOrEqual(2);
    expect(check.readOnly).toBeUndefined();
  });

  it.each(['start_service', 'stop_service', 'restart_service', 'kill_process', 'file_read'])('execute_command %s', (commandType) => {
    expect(checkGuardrails('execute_command', { deviceId: DEVICE, commandType })).toMatchObject({ tier: 3, requiresApproval: true });
  });
});
