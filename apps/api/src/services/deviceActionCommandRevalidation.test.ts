import { describe, expect, it, vi } from 'vitest';

import {
  DEVICE_ACTION_REVALIDATED_TYPES,
  revalidateCisRemediation,
  revalidateDeviceActionAuthority,
  revalidateSoftwareInstall,
  revalidateSoftwareUninstall,
} from './deviceActionCommandRevalidation';
import {
  commandRevalidations,
  REVALIDATION_REQUIRED_TYPES,
  revalidateCommandForDelivery,
} from './commandClaimEligibility';

const deviceId = '00000000-0000-4000-8000-000000000001';
const userId = '00000000-0000-4000-8000-000000000002';
const orgId = '00000000-0000-4000-8000-000000000003';
const siteId = '00000000-0000-4000-8000-000000000004';
const otherSiteId = '00000000-0000-4000-8000-000000000005';

/** Same reader shape the claim passes: a device read and the savepointed read of both authority resolvers. */
function readerFor(device: { orgId: string; siteId: string } | undefined, authority: Record<string, unknown> | null) {
  return {
    select: () => ({ from: () => ({ where: () => ({ limit: async () => (device ? [device] : []) }) }) }),
    execute: () => {
      throw new Error('the resolver must run inside a savepoint');
    },
    transaction: async (fn: (sp: unknown) => Promise<unknown>) =>
      fn({
        execute: async () => [{
          authority,
          requesters: { [userId]: { platformAdmin: false, memberships: authority ? [authority] : [] } },
        }],
      }),
  } as never;
}

const authority = (permissions: Array<{ resource: string; action: string }>, over: Record<string, unknown> = {}) => ({
  scope: 'organization',
  roleId: 'r',
  orgAccess: null,
  allowedOrgIds: null,
  allowedSiteIds: null,
  permissions,
  ...over,
});
const DEVICES_EXECUTE = [{ resource: 'devices', action: 'execute' }];
const DEVICES_READ = [{ resource: 'devices', action: 'read' }];

function rowOf(type: string, createdBy: string | null = userId) {
  return { id: 'cmd-1', type, deviceId, payload: {}, createdBy };
}

describe('claim-time authority for device actions and software installs', () => {
  it('covers reboot, shutdown, safe-mode reboot, forced reboot, containment, software install, uninstall and update, and service restart', () => {
    expect([...DEVICE_ACTION_REVALIDATED_TYPES].sort()).toEqual(
      [
        'apply_cis_remediation', 'cancel_reboot', 'execute_containment', 'force_reboot', 'lock', 'reboot', 'reboot_safe_mode', 'repair_package', 'restart_service',
        'shutdown', 'software_install', 'software_uninstall', 'software_update', 'verify_packages',
      ],
    );
    for (const type of DEVICE_ACTION_REVALIDATED_TYPES) {
      // An uninstall is also judged by its policy when nobody asked for it (softwareUninstallClaimRecheck.integration.test.ts).
      // An install is also judged by its deployment (softwareInstallClaimRecheck.integration.test.ts).
      // A CIS fix is also judged by its approver (cisRemediationSettles.integration.test.ts).
      const own: Record<string, unknown> = { software_install: revalidateSoftwareInstall, software_uninstall: revalidateSoftwareUninstall, apply_cis_remediation: revalidateCisRemediation };
      expect(commandRevalidations[type]).toBe(own[type] ?? revalidateDeviceActionAuthority);
      // A lost registration cancels the row instead of delivering it unchecked.
      expect(REVALIDATION_REQUIRED_TYPES.has(type)).toBe(true);
    }
  });

  it('refuses at claim a reboot whose requester lost devices:execute', async () => {
    const reader = readerFor({ orgId, siteId }, authority(DEVICES_READ));
    await expect(revalidateCommandForDelivery(reader, rowOf('reboot'))).resolves.toBe('scope_changed');
  });

  it.each([
    'shutdown', 'reboot_safe_mode', 'force_reboot', 'execute_containment', 'software_install', 'restart_service',
    // #12848: the cancel-restart route queues it on devices:execute.
    'cancel_reboot',
    'software_uninstall', 'software_update',
    // #14129: the broken-install Repair and Re-check routes queue these on devices:execute.
    'repair_package', 'verify_packages',
    // #15470: the CIS fix routes and the assistant's tool queue it on devices:execute.
    'apply_cis_remediation',
  ])(
    'refuses %s for a requester without devices:execute',
    async (type) => {
      const reader = readerFor({ orgId, siteId }, authority(DEVICES_READ));
      await expect(revalidateCommandForDelivery(reader, rowOf(type))).resolves.toBe('scope_changed');
    },
  );

  it.each(['repair_package', 'verify_packages', 'cancel_reboot'])('delivers %s whose requester still holds devices:execute (#14129, #12848)', async (type) => {
    const reader = readerFor({ orgId, siteId }, authority(DEVICES_EXECUTE));
    await expect(revalidateCommandForDelivery(reader, rowOf(type))).resolves.toBeNull();
  });

  it('delivers a verify_packages with no requester (the broken-install sweep) unchecked (#14129)', async () => {
    const reader = readerFor({ orgId, siteId }, authority(DEVICES_READ));
    await expect(revalidateCommandForDelivery(reader, rowOf('verify_packages', null))).resolves.toBeNull();
  });

  it('delivers a reboot whose requester still holds devices:execute for the device', async () => {
    const reader = readerFor({ orgId, siteId }, authority(DEVICES_EXECUTE));
    await expect(revalidateCommandForDelivery(reader, rowOf('reboot'))).resolves.toBeNull();
  });

  // A fleet remediation (and the system-tools route, the fix-memory built-in
  // action and the assistant's service tool) queues a service restart on
  // devices:execute; it is re-checked like a reboot.
  it('delivers a service restart whose requester still holds devices:execute', async () => {
    const reader = readerFor({ orgId, siteId }, authority(DEVICES_EXECUTE));
    await expect(revalidateCommandForDelivery(reader, rowOf('restart_service'))).resolves.toBeNull();
  });

  it('leaves a service restart with no requester alone', async () => {
    const reader = readerFor({ orgId, siteId }, null);
    await expect(revalidateCommandForDelivery(reader, rowOf('restart_service', null))).resolves.toBeNull();
  });

  // The device software tab and the assistant queue an uninstall or an update
  // on devices:execute (a manual software policy remediation queues its
  // uninstall the same way); either can wait for an offline device, and is
  // re-checked like an install.
  it.each(['software_uninstall', 'software_update'])(
    'delivers %s whose requester still holds devices:execute',
    async (type) => {
      const reader = readerFor({ orgId, siteId }, authority(DEVICES_EXECUTE));
      await expect(revalidateCommandForDelivery(reader, rowOf(type))).resolves.toBeNull();
    },
  );

  it.each(['software_uninstall', 'software_update'])(
    'leaves %s with no requester alone (an automatic software policy remediation)',
    async (type) => {
      const reader = readerFor({ orgId, siteId }, null);
      await expect(revalidateCommandForDelivery(reader, rowOf(type, null))).resolves.toBeNull();
    },
  );

  it('refuses when the device site is outside the requester\'s site allowlist', async () => {
    const reader = readerFor({ orgId, siteId }, authority(DEVICES_EXECUTE, { allowedSiteIds: [otherSiteId] }));
    await expect(revalidateCommandForDelivery(reader, rowOf('software_install'))).resolves.toBe('scope_changed');
  });

  it('refuses when a partner requester no longer reaches the device org', async () => {
    const reader = readerFor(
      { orgId, siteId },
      authority(DEVICES_EXECUTE, { scope: 'partner', orgAccess: 'selected', allowedOrgIds: [] }),
    );
    await expect(revalidateCommandForDelivery(reader, rowOf('execute_containment'))).resolves.toBe('scope_changed');
  });

  it('refuses when the resolver finds no membership', async () => {
    const reader = readerFor({ orgId, siteId }, null);
    await expect(revalidateCommandForDelivery(reader, rowOf('shutdown'))).resolves.toBe('scope_changed');
  });

  it('leaves a row with no requester alone (maintenance sweep, policy-owned install)', async () => {
    const reader = readerFor({ orgId, siteId }, null);
    await expect(revalidateCommandForDelivery(reader, rowOf('reboot', null))).resolves.toBeNull();
    await expect(revalidateCommandForDelivery(reader, rowOf('software_install', null))).resolves.toBeNull();
  });
});

/** The database cases are in cisRemediationSettles.integration.test.ts. */
describe('the approver of a CIS fix (#15470)', () => {
  const approverId = '00000000-0000-4000-8000-000000000006';
  const row = { ...rowOf('apply_cis_remediation'), payload: { actionId: '00000000-0000-4000-8000-000000000007' } };

  /** The action read has `approvedBy`; everything else is a device both people qualify for. Counts resolver statements. */
  function reads(approvedBy: string) {
    const execute = vi.fn(async () => [{
      active: true,
      authority: authority(DEVICES_EXECUTE),
      requesters: { [userId]: { platformAdmin: false, memberships: [authority(DEVICES_EXECUTE)] } },
    }]);
    return {
      execute,
      reader: {
        select: () => ({ from: () => ({ where: () => ({ limit: async () => [{ orgId, siteId, approvedBy }] }) }) }),
        transaction: async (fn: (sp: unknown) => Promise<unknown>) => fn({ execute }),
      } as never,
    };
  }

  it('reads one person once when they requested and approved it', async () => {
    const { reader, execute } = reads(userId);
    await expect(revalidateCommandForDelivery(reader, row)).resolves.toBeNull();
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('reads the approver as well when it is someone else', async () => {
    const { reader, execute } = reads(approverId);
    await expect(revalidateCommandForDelivery(reader, row)).resolves.toBeNull();
    // The requester's authority, whether the approver is active, the approver's authority.
    expect(execute).toHaveBeenCalledTimes(3);
  });

  it('throws on a failed read, so the claim holds the command', async () => {
    const { reader, execute } = reads(approverId);
    execute.mockResolvedValueOnce([{ active: true, authority: authority(DEVICES_EXECUTE), requesters: {} }] as never)
      .mockRejectedValueOnce(new Error('db down'));
    await expect(revalidateCommandForDelivery(reader, row)).rejects.toThrow('db down');
  });
});

describe('an install whose deployment was cancelled', () => {
  const install = (payload: unknown) => ({ ...rowOf('software_install', null), payload });
  const deploymentId = '00000000-0000-4000-8000-000000000006';
  const results = (read: () => Promise<Array<{ id: string }>>) =>
    ({ select: () => ({ from: () => ({ where: () => ({ limit: read }) }) }) }) as never;

  it('is cancelled at the claim with a reason of its own', async () => {
    await expect(revalidateSoftwareInstall(results(async () => [{ id: 'r' }]), install({ deploymentId })))
      .resolves.toMatchObject({ cancel: 'deployment_cancelled', error: expect.stringMatching(/deployment was cancelled/) });
  });

  it('is delivered when the deployment was not cancelled for the device', async () => {
    await expect(revalidateSoftwareInstall(results(async () => []), install({ deploymentId }))).resolves.toBeNull();
  });

  it('does not decide when the read fails, so the claim holds the command', async () => {
    await expect(revalidateSoftwareInstall(results(async () => { throw new Error('no read'); }), install({ deploymentId })))
      .rejects.toThrow('no read');
  });

  it.each([null, {}, { deploymentId: 7 }, { deploymentId: 'not-an-id' }])('reads nothing for the payload %j', async (payload) => {
    await expect(revalidateSoftwareInstall(results(async () => { throw new Error('read'); }), install(payload))).resolves.toBeNull();
  });
});
