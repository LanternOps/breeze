import './setup';

import { randomUUID } from 'node:crypto';

import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';

import { withDbAccessContext, type DbAccessContext } from '../../db';
import { auditLogs, deviceCommands, devices } from '../../db/schema';
import { claimPendingCommandForDelivery, claimPendingCommandsForDevice } from '../../services/commandDispatch';
import {
  assignUserToOrganization,
  createOrganization,
  createPartner,
  createRole,
  createSite,
  createUser,
  deviceAgentId,
  grantRolePermissions,
} from './db-utils';
import { getTestDb } from './setup';

/**
 * A device action or software install whose requester lost devices:execute is
 * cancelled when the device claims it. Each such cancel writes one audit row
 * naming the action, the device, the requester and the reason, once the claim
 * has committed. Both delivery legs: the heartbeat claim (agent context) and
 * the WebSocket push claim (system context). Real Postgres, as `breeze_app`.
 */

const AGENT_CAPS = {
  peripheralPolicyProtocolVersion: 2,
  rollbackProtocolVersion: 1,
  pamLifetimeProtocolVersion: 2,
} as const;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function agentContext(orgId: string, partnerId: string): DbAccessContext {
  return {
    scope: 'organization',
    orgId,
    accessibleOrgIds: [orgId],
    accessiblePartnerIds: [],
    currentPartnerId: partnerId,
  };
}

describe('claim-time cancel of a re-checked device action writes an audit row', () => {
  let partner: Awaited<ReturnType<typeof createPartner>>;
  let org: Awaited<ReturnType<typeof createOrganization>>;
  let device: { id: string };

  beforeEach(async () => {
    partner = await createPartner();
    org = await createOrganization({ partnerId: partner.id });
    const site = await createSite({ orgId: org.id });
    const [row] = await getTestDb()
      .insert(devices)
      .values({
        orgId: org.id,
        siteId: site.id,
        agentId: `claim-audit-${randomUUID()}`,
        hostname: `host-${randomUUID().slice(0, 8)}`,
        osType: 'windows',
        osVersion: 'test',
        architecture: 'x64',
        agentVersion: '0.0.0-test',
        status: 'online',
      })
      .returning();
    device = row!;
  });

  async function orgUser(perms: Array<{ resource: string; action: string }>) {
    const user = await createUser({ partnerId: partner.id, orgId: org.id, email: `u-${randomUUID()}@example.com` });
    const role = await createRole({ scope: 'organization', orgId: org.id, partnerId: partner.id });
    await grantRolePermissions(role!.id, perms);
    await assignUserToOrganization(user.id, org.id, role!.id);
    return user;
  }

  async function queue(type: string, createdBy: string | null) {
    const [row] = await getTestDb()
      .insert(deviceCommands)
      .values({
        deviceId: device.id,
        type,
        payload: {},
        status: 'pending',
        targetRole: 'agent',
        createdBy,
        submittedOrgId: org.id,
        deliverBy: new Date(Date.now() + 60 * 60 * 1000),
      })
      .returning();
    return row!;
  }

  async function claimAsAgent() {
    return withDbAccessContext(agentContext(org.id, partner.id), async () =>
      claimPendingCommandsForDevice(
        { deviceId: device.id, agentId: await deviceAgentId(device.id), installIncarnation: 1 },
        10,
        'agent',
        undefined,
        { ...AGENT_CAPS },
      ),
    );
  }

  /** The audit row is written after the claim commits, on its own connection. */
  async function auditRowsFor(commandId: string, waitMs = 3000) {
    const deadline = Date.now() + waitMs;
    for (;;) {
      const rows = await getTestDb().select().from(auditLogs).where(eq(auditLogs.resourceId, commandId));
      if (rows.length > 0 || Date.now() > deadline) return rows;
      await sleep(100);
    }
  }

  async function status(commandId: string) {
    const [row] = await getTestDb().select().from(deviceCommands).where(eq(deviceCommands.id, commandId));
    return row?.status;
  }

  it('heartbeat claim: a reboot whose requester lacks devices:execute is cancelled with one audit row', async () => {
    const requester = await orgUser([{ resource: 'devices', action: 'read' }]);
    const cmd = await queue('reboot', requester.id);

    const claimed = await claimAsAgent();

    expect(claimed).toHaveLength(0);
    expect(await status(cmd.id)).toBe('cancelled');
    const rows = await auditRowsFor(cmd.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      orgId: org.id,
      action: 'device_command.claim_cancelled',
      resourceType: 'device_command',
      resourceId: cmd.id,
      result: 'denied',
    });
    expect(rows[0]!.details).toMatchObject({
      commandType: 'reboot',
      deviceId: device.id,
      requesterId: requester.id,
      reason: 'scope_changed',
    });
  });

  it('push claim: a software install whose requester lacks devices:execute is cancelled with one audit row', async () => {
    const requester = await orgUser([{ resource: 'devices', action: 'read' }]);
    const cmd = await queue('software_install', requester.id);

    const outcome = await claimPendingCommandForDelivery(cmd.id);

    expect(outcome.status).toBe('cancelled');
    const rows = await auditRowsFor(cmd.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.details).toMatchObject({
      commandType: 'software_install',
      deviceId: device.id,
      requesterId: requester.id,
      reason: 'scope_changed',
    });
  });

  it('a reboot whose requester holds devices:execute is delivered and writes no cancel audit row', async () => {
    const requester = await orgUser([{ resource: 'devices', action: 'execute' }]);
    const cmd = await queue('reboot', requester.id);

    const claimed = await claimAsAgent();

    expect(claimed.map((c) => c.id)).toEqual([cmd.id]);
    expect(await auditRowsFor(cmd.id, 500)).toHaveLength(0);
  });

  // The device software tab and the assistant queue these on devices:execute,
  // and they wait for an offline device like an install.
  describe.each(['software_uninstall', 'software_update'])('%s', (type) => {
    it('heartbeat claim: cancelled with one audit row when its requester lacks devices:execute', async () => {
      const requester = await orgUser([{ resource: 'devices', action: 'read' }]);
      const cmd = await queue(type, requester.id);

      const claimed = await claimAsAgent();

      expect(claimed).toHaveLength(0);
      expect(await status(cmd.id)).toBe('cancelled');
      const rows = await auditRowsFor(cmd.id);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.details).toMatchObject({
        commandType: type,
        deviceId: device.id,
        requesterId: requester.id,
        reason: 'scope_changed',
      });
    });

    it('push claim: delivered when its requester holds devices:execute, with no cancel audit row', async () => {
      const requester = await orgUser([{ resource: 'devices', action: 'execute' }]);
      const cmd = await queue(type, requester.id);

      const outcome = await claimPendingCommandForDelivery(cmd.id);

      expect(outcome.status).toBe('claimed');
      expect(await status(cmd.id)).toBe('sent');
      expect(await auditRowsFor(cmd.id, 500)).toHaveLength(0);
    });

    it('heartbeat claim: delivered when it has no requester (an automatic policy remediation)', async () => {
      const cmd = await queue(type, null);

      const claimed = await claimAsAgent();

      expect(claimed.map((c) => c.id)).toEqual([cmd.id]);
      expect(await auditRowsFor(cmd.id, 500)).toHaveLength(0);
    });
  });
});
