import { describe, expect, it, vi } from 'vitest';

import { insertQueuedCommandInTransaction } from './commandQueueInsert';
import { TenantInactiveCommandRefusedError } from './tenantWorkEligibility';
import { ParkedDeviceCommandRefusedError } from './unassignedPool/deliveryEligibility';
import { RestartSuspendKeyRefusedError } from './restartSuspendFence';
import { tenantStateByDevice } from '../__tests__/tenantWorkFixture';

/** A transaction whose eligibility resolver answers `parked` and whose insert echoes the row. */
function fakeTx(orgType: string) {
  const execute = vi.fn().mockResolvedValue([{ parked: orgType === 'unassigned_pool' }]);
  const returning = vi.fn(async () => [{ id: 'cmd-1', status: 'pending' }]);
  const values = vi.fn(() => ({ returning }));
  const insert = vi.fn(() => ({ values }));
  return { tx: { execute, insert } as never, insert, values };
}

const base = { id: 'cmd-1', deviceId: 'device-1', payload: {}, createdBy: null } as const;

describe('insertQueuedCommandInTransaction', () => {
  it.each([null, 'draining'] as const)(
    'refuses a non-removal command when the tenant state is %s and writes nothing',
    async (state) => {
      tenantStateByDevice.set('device-1', state);
      const { tx, insert } = fakeTx('customer');
      await expect(
        insertQueuedCommandInTransaction(tx, { ...base, type: 'script' }),
      ).rejects.toBeInstanceOf(TenantInactiveCommandRefusedError);
      expect(insert).not.toHaveBeenCalled();
    },
  );

  it('persists removal and teardown for a tenant that is not active', async () => {
    tenantStateByDevice.set('device-1', null);
    for (const type of ['self_uninstall', 'script_cancel', 'backup_stop'] as const) {
      const { tx, values } = fakeTx('customer');
      await insertQueuedCommandInTransaction(tx, { ...base, type });
      expect(values).toHaveBeenCalledWith(expect.objectContaining({ type }));
    }
  });

  it('refuses a non-removal command for a parked device and writes nothing', async () => {
    const { tx, insert } = fakeTx('unassigned_pool');
    await expect(
      insertQueuedCommandInTransaction(tx, { ...base, type: 'script' }),
    ).rejects.toBeInstanceOf(ParkedDeviceCommandRefusedError);
    expect(insert).not.toHaveBeenCalled();
  });

  it('#12321: refuses a payload carrying suspendBitLocker and writes nothing', async () => {
    const { tx, insert } = fakeTx('customer');
    await expect(
      insertQueuedCommandInTransaction(tx, { ...base, type: 'reboot_safe_mode', payload: { suspendBitLocker: true } }),
    ).rejects.toBeInstanceOf(RestartSuspendKeyRefusedError);
    expect(insert).not.toHaveBeenCalled();
  });

  it('persists lifecycle removal for a parked device', async () => {
    const { tx, values } = fakeTx('unassigned_pool');
    await expect(
      insertQueuedCommandInTransaction(tx, { ...base, type: 'self_uninstall' }),
    ).resolves.toMatchObject({ id: 'cmd-1' });
    expect(values).toHaveBeenCalledWith(expect.objectContaining({ type: 'self_uninstall' }));
  });

  it('persists any command for a device in an ordinary org', async () => {
    const { tx, values } = fakeTx('customer');
    await insertQueuedCommandInTransaction(tx, { ...base, type: 'script' });
    expect(values).toHaveBeenCalledWith(expect.objectContaining({ type: 'script', deviceId: 'device-1' }));
  });

  it('carries a delivery deadline and the submitting org when given, and omits them otherwise', async () => {
    const deliverBy = new Date('2026-10-12T10:02:00Z');
    const { tx, values } = fakeTx('customer');
    await insertQueuedCommandInTransaction(tx, { ...base, type: 'caller_verify', deliverBy, submittedOrgId: 'org-1' });
    expect(values).toHaveBeenCalledWith(expect.objectContaining({ deliverBy, submittedOrgId: 'org-1' }));

    const plain = fakeTx('customer');
    await insertQueuedCommandInTransaction(plain.tx, { ...base, type: 'script' });
    const row = (plain.values.mock.calls[0] as unknown as [Record<string, unknown>])[0];
    expect(row).not.toHaveProperty('deliverBy');
    expect(row).not.toHaveProperty('submittedOrgId');
  });
});
