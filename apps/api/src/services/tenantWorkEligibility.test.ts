import { beforeEach, describe, expect, it, vi } from 'vitest';

// The unit-test setup replaces this module's tenant read; this file tests the real one.
vi.unmock('./tenantWorkEligibility');

vi.mock('./tenantStatus', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./tenantStatus')>()),
  readAgentTenantStateForDevice: vi.fn(),
  readAgentTenantStatesForDevices: vi.fn(),
}));

import { readAgentTenantStateForDevice, readAgentTenantStatesForDevices } from './tenantStatus';
import { DRAIN_CLAIM_TYPE_ALLOWLIST } from './drainClaimAllowlist';
import { LIFECYCLE_COMMAND_TYPES } from './partnerTrust';
import { Hono } from 'hono';
import {
  CANCEL_ONLY_NON_LIFECYCLE_COMMAND_TYPES,
  REMOVAL_AND_TEARDOWN_COMMAND_TYPES,
  TENANT_INACTIVE_COMMAND_REFUSAL_MESSAGE,
  TenantInactiveCommandRefusedError,
  assertDeviceTenantAcceptsCommand,
  deviceTenantAcceptsCommand,
  devicesOfTenantsRefusingCommand,
  isRemovalOrTeardownCommandType,
  isTenantInactiveRefusal,
  tenantInactiveRefusalBody,
  tenantInactiveRefusalResponse,
} from './tenantWorkEligibility';
import { insertQueuedCommandInTransaction } from './commandQueueInsert';

const REMOVAL_AND_TEARDOWN_REASONS: Record<string, string> = {
  self_uninstall: 'removes the agent; the uninstall offboarding needs',
  backup_stop: 'stops a backup that is already running',
  cancel_reboot: 'cancels a reboot that is already scheduled',
  chat_close: 'closes a chat conversation that is already open',
  desktop_stream_stop: 'stops a desktop stream that is already running',
  pam_cleanup_v2: 'ends an elevation that is already active',
  retract_message: 'withdraws a message already shown to the user',
  script_cancel: 'cancels a script that is already running',
  stop_desktop: 'ends a desktop session that is already running',
  support_end: 'ends a support session that is already running',
  terminal_stop: 'ends a terminal session that is already running',
  tunnel_close: 'closes a tunnel that is already open',
  network_diagnostic_cancel: 'cancels a network diagnostic that is already running',
};

const CANCEL_ONLY_NON_LIFECYCLE = ['network_diagnostic_cancel'];

const REFUSED_LIFECYCLE_TYPES = [
  'refresh_inventory',
  'collect_software',
  'patch_scan',
  'update_agent',
  'update_watchdog',
  'agent_rollback_v1',
  'restart_agent',
  'release_containment',
  'wake_on_lan',
  'backup_list',
  'get_reboot_status',
  'list_sessions',
  'script_list_running',
  'security_collect_status',
];

describe('removal and teardown command types', () => {
  it('is exactly the types named, each with its reason', () => {
    expect([...REMOVAL_AND_TEARDOWN_COMMAND_TYPES].sort()).toEqual(Object.keys(REMOVAL_AND_TEARDOWN_REASONS).sort());
  });

  it('contains the drain allowlist', () => {
    for (const type of DRAIN_CLAIM_TYPE_ALLOWLIST) expect(REMOVAL_AND_TEARDOWN_COMMAND_TYPES).toContain(type);
  });

  it('takes every member from the lifecycle types or the one named cancel-only list', () => {
    expect([...CANCEL_ONLY_NON_LIFECYCLE_COMMAND_TYPES]).toEqual(CANCEL_ONLY_NON_LIFECYCLE);
    for (const type of CANCEL_ONLY_NON_LIFECYCLE_COMMAND_TYPES) {
      expect(LIFECYCLE_COMMAND_TYPES as readonly string[]).not.toContain(type);
    }
    for (const type of REMOVAL_AND_TEARDOWN_COMMAND_TYPES) {
      const fromLifecycle = (LIFECYCLE_COMMAND_TYPES as readonly string[]).includes(type);
      const cancelOnly = CANCEL_ONLY_NON_LIFECYCLE_COMMAND_TYPES.includes(type);
      expect(fromLifecycle || cancelOnly).toBe(true);
    }
  });

  it('refuses every type that starts or changes something', () => {
    for (const type of [...REFUSED_LIFECYCLE_TYPES, 'script', 'reboot', 'network_diagnostic', 'topology_interface_poll', 'stop_service']) {
      expect(isRemovalOrTeardownCommandType(type)).toBe(false);
    }
  });

  it('leaves every other lifecycle type refused', () => {
    const rest = (LIFECYCLE_COMMAND_TYPES as readonly string[]).filter((t) => !isRemovalOrTeardownCommandType(t));
    expect(rest.sort()).toEqual([...REFUSED_LIFECYCLE_TYPES].sort());
  });
});

describe('deviceTenantAcceptsCommand', () => {
  const read = vi.mocked(readAgentTenantStateForDevice);
  beforeEach(() => read.mockReset());

  it('accepts a command for a device of an active tenant', async () => {
    read.mockResolvedValue({ found: true, orgId: 'org-1', state: 'active' });
    await expect(deviceTenantAcceptsCommand({ deviceId: 'd-1', commandType: 'script' })).resolves.toBe(true);
  });

  it.each([
    ['not active', null],
    ['draining', 'draining'],
  ] as const)('refuses a non-removal command when the tenant is %s', async (_label, state) => {
    read.mockResolvedValue({ found: true, orgId: 'org-1', state });
    await expect(deviceTenantAcceptsCommand({ deviceId: 'd-1', commandType: 'script' })).resolves.toBe(false);
    await expect(deviceTenantAcceptsCommand({ deviceId: 'd-1', commandType: 'refresh_inventory' })).resolves.toBe(false);
    await expect(deviceTenantAcceptsCommand({ deviceId: 'd-1', commandType: 'update_agent' })).resolves.toBe(false);
  });

  it('accepts removal and teardown types without reading the tenant', async () => {
    for (const commandType of REMOVAL_AND_TEARDOWN_COMMAND_TYPES) {
      await expect(deviceTenantAcceptsCommand({ deviceId: 'd-1', commandType })).resolves.toBe(true);
    }
    expect(read).not.toHaveBeenCalled();
  });

  it('leaves the not-found answer to the caller when no device row exists', async () => {
    read.mockResolvedValue({ found: false });
    await expect(deviceTenantAcceptsCommand({ deviceId: 'missing', commandType: 'script' })).resolves.toBe(true);
  });

  it('answers for many devices in one read as it does for each alone', async () => {
    const readMany = vi.mocked(readAgentTenantStatesForDevices);
    readMany.mockResolvedValue(new Map([['active', 'active'], ['draining', 'draining'], ['inactive', null]]));
    const deviceIds = ['active', 'draining', 'inactive', 'missing'];
    await expect(devicesOfTenantsRefusingCommand({ deviceIds, commandType: 'script' })).resolves.toEqual(new Set(['draining', 'inactive']));
    await expect(devicesOfTenantsRefusingCommand({ deviceIds, commandType: 'script_cancel' })).resolves.toEqual(new Set());
    expect(readMany).toHaveBeenCalledTimes(1);
  });

  it('rejects when the tenant read fails, and the insert chokepoint writes no row', async () => {
    read.mockImplementationOnce(async () => {
      throw new Error('status read failed');
    });
    await expect(deviceTenantAcceptsCommand({ deviceId: 'd-1', commandType: 'script' })).rejects.toThrow('status read failed');

    read.mockImplementationOnce(async () => {
      throw new Error('status read failed');
    });
    const insert = vi.fn();
    const tx = { execute: vi.fn().mockResolvedValue([{ parked: false }]), insert } as never;
    await expect(
      insertQueuedCommandInTransaction(tx, { id: 'cmd-1', deviceId: 'd-1', type: 'script', payload: {}, createdBy: null }),
    ).rejects.toThrow('status read failed');
    expect(insert).not.toHaveBeenCalled();
  });

  it('throws a 409 TENANT_INACTIVE refusal from the assert form', async () => {
    read.mockResolvedValue({ found: true, orgId: 'org-1', state: null });
    const error = await assertDeviceTenantAcceptsCommand({ deviceId: 'd-1', commandType: 'script' }).catch((e) => e);
    expect(error).toBeInstanceOf(TenantInactiveCommandRefusedError);
    const response = (error as TenantInactiveCommandRefusedError).getResponse();
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'TENANT_INACTIVE' });
  });
});

describe('the answer for a command refused because the tenant is not active', () => {
  // Seam results are wider than the fields the check reads.
  const seamResult = (value: Record<string, unknown>) => value;

  it('recognises the refusal from each result-returning seam', () => {
    expect(isTenantInactiveRefusal(seamResult({ status: 'failed', error: 'x', refusal: 'tenant_inactive' }))).toBe(true);
    expect(isTenantInactiveRefusal(seamResult({ error: 'x', refusal: 'tenant_inactive' }))).toBe(true);
    expect(isTenantInactiveRefusal(seamResult({ ok: false, code: 'tenant_inactive', error: 'x' }))).toBe(true);
  });

  it('does not take any other refusal or failure for it', () => {
    expect(isTenantInactiveRefusal(undefined)).toBe(false);
    expect(isTenantInactiveRefusal(null)).toBe(false);
    expect(isTenantInactiveRefusal(seamResult({ status: 'failed', error: TENANT_INACTIVE_COMMAND_REFUSAL_MESSAGE }))).toBe(false);
    expect(isTenantInactiveRefusal(seamResult({ error: 'x', refusal: 'device_pending_assignment' }))).toBe(false);
    expect(isTenantInactiveRefusal(seamResult({ ok: false, code: 'trust_denied', error: 'x' }))).toBe(false);
    expect(isTenantInactiveRefusal(seamResult({ status: 'completed' }))).toBe(false);
  });

  it('answers 409 with the same body the throwing chokepoints produce', async () => {
    const app = new Hono();
    app.get('/refused', (c) => tenantInactiveRefusalResponse(c));
    const res = await app.request('/refused');
    expect(res.status).toBe(409);
    const thrown = new TenantInactiveCommandRefusedError('d-1', 'reboot').getResponse();
    expect(await res.json()).toEqual(await thrown.json());
    expect(tenantInactiveRefusalBody()).toEqual({
      error: TENANT_INACTIVE_COMMAND_REFUSAL_MESSAGE,
      message: TENANT_INACTIVE_COMMAND_REFUSAL_MESSAGE,
      code: 'TENANT_INACTIVE',
    });
  });
});
