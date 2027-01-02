import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ devices: vi.fn(), row: vi.fn() }));
vi.mock('../sentry', () => ({ captureException: vi.fn() }));
vi.mock('./intentRowTarget', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./intentRowTarget')>()),
  resolveIntentRowTarget: h.row,
}));
vi.mock('./intentDeviceTarget', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./intentDeviceTarget')>()),
  resolveIntentDeviceTarget: h.devices,
}));

import { TARGET_ORG_CHANGED, TARGET_ORG_CHECK_FAILED, refuseForeignTargetRelease } from './intentTargetRelease';

const ORG_A = '00000000-0000-4000-8000-0000000000a1';
const ORG_B = '00000000-0000-4000-8000-0000000000b1';
const check = (actionName: string, args: Record<string, unknown>, approvalScope = 'four_eyes') =>
  refuseForeignTargetRelease({ actionName, arguments: args, orgId: ORG_A, approvalScope } as never);

beforeEach(() => {
  h.devices.mockReset().mockResolvedValue(null);
  h.row.mockReset().mockResolvedValue(null);
});

describe('refuseForeignTargetRelease', () => {
  it('an org argument must be the intent\'s org, for registry and chat-only tools alike', async () => {
    expect(await check('run_patch_plan', { orgId: ORG_A.toUpperCase() })).toBeNull();
    expect(await check('run_patch_plan', { orgId: ORG_B })).toMatchObject({ ok: false, errorCode: TARGET_ORG_CHANGED });
    expect(await check('m365_revoke_sessions', { orgId: ORG_B })).toMatchObject({ errorCode: TARGET_ORG_CHANGED });
    expect(await check('m365_revoke_sessions', {})).toBeNull();
  });

  it('a device in the intent\'s org passes; one elsewhere does not', async () => {
    h.devices.mockResolvedValue({ kind: 'one', orgId: ORG_A });
    expect(await check('edr_endpoint_action', {})).toBeNull();
    h.devices.mockResolvedValue({ kind: 'one', orgId: ORG_B });
    expect(await check('edr_endpoint_action', {})).toMatchObject({ errorCode: TARGET_ORG_CHANGED });
    expect(await check('edr_endpoint_action', {}, 'supervised')).toMatchObject({ errorCode: TARGET_ORG_CHANGED });
  });

  it('several orgs pass for a supervised call only, and never against a named org', async () => {
    h.devices.mockResolvedValue({ kind: 'many', orgIds: [ORG_A, ORG_B] });
    expect(await check('run_script', {}, 'supervised')).toBeNull();
    expect(await check('run_script', {})).toMatchObject({ errorCode: TARGET_ORG_CHANGED });
    expect(await check('s1_isolate_device', { orgId: ORG_A }, 'supervised')).toMatchObject({ errorCode: TARGET_ORG_CHANGED });
  });

  it('a device that is gone does not hide one that is elsewhere', async () => {
    h.devices.mockResolvedValue({ kind: 'unknown', orgIds: [ORG_B] });
    expect(await check('trigger_agent_restart', {})).toMatchObject({ errorCode: TARGET_ORG_CHANGED });
    h.devices.mockResolvedValue({ kind: 'unknown', orgIds: [ORG_A] });
    expect(await check('trigger_agent_restart', {})).toBeNull();
    h.devices.mockResolvedValue({ kind: 'unknown', orgIds: [] });
    expect(await check('trigger_agent_restart', {})).toBeNull();
  });

  it('a row that has an org answers for itself: the devices are not read', async () => {
    h.row.mockResolvedValue({ orgId: ORG_A, partnerId: null });
    expect(await check('execute_containment', { incidentId: ORG_A })).toBeNull();
    expect(h.devices).not.toHaveBeenCalled();
  });

  it('a row that moved to another org does not run, supervised or not', async () => {
    h.row.mockResolvedValue({ orgId: ORG_B, partnerId: null });
    expect(await check('restore_as_vm', { snapshotId: ORG_A })).toMatchObject({ errorCode: TARGET_ORG_CHANGED });
    expect(await check('manage_invoices', { action: 'void' }, 'supervised')).toMatchObject({ errorCode: TARGET_ORG_CHANGED });
  });

  it('a row that is gone, or partner-wide, names no org', async () => {
    h.row.mockResolvedValue({ orgId: null, partnerId: null });
    expect(await check('manage_invoices', { action: 'void' })).toBeNull();
    h.row.mockResolvedValue({ orgId: null, partnerId: 'p' });
    expect(await check('manage_peripheral_policy', { action: 'update' })).toBeNull();
    h.devices.mockResolvedValue({ kind: 'one', orgId: ORG_B });
    expect(await check('manage_peripheral_policy', { action: 'update' })).toMatchObject({ errorCode: TARGET_ORG_CHANGED });
  });

  it('a row that cannot be read refuses', async () => {
    h.row.mockRejectedValue(new Error('connection reset'));
    expect(await check('manage_peripheral_policy', { action: 'update' }, 'supervised')).toMatchObject({ errorCode: TARGET_ORG_CHECK_FAILED });
  });

  it('a failed read refuses with its own code', async () => {
    h.devices.mockResolvedValue({ kind: 'unreadable' });
    expect(await check('edr_endpoint_action', {})).toMatchObject({ ok: false, errorCode: TARGET_ORG_CHECK_FAILED });
    h.devices.mockRejectedValue(new Error('boom'));
    expect(await check('edr_endpoint_action', {})).toMatchObject({ errorCode: TARGET_ORG_CHECK_FAILED });
  });
});
