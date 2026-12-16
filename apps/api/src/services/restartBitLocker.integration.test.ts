/**
 * #13202 against real Postgres: the restart decision reads the device's
 * effective patch policy in the CALLER'S context (resolvePatchConfigPolicyForDevice
 * inside withDbTransaction). A partner-wide patch policy (org_id NULL,
 * partner_id = P) that turns the switch on must be visible to an org-scoped
 * user's request (`currentPartnerId` set as middleware/auth.ts does), or a
 * console restart would silently skip the suspend while the scheduler's
 * restart (system context) would not.
 */
import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { sql } from 'drizzle-orm';
import { withDbAccessContext, type DbAccessContext } from '../db';
import { createOrganization, createPartner, createUser } from '../__tests__/integration/db-utils';
import { getTestDb } from '../__tests__/integration/setup';

// The shipped minimum is null until the agent side releases; the decision is
// then always `unchanged`. Stand in a minimum so the policy read is exercised.
vi.mock('@breeze/shared', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@breeze/shared')>();
  return { ...actual, BITLOCKER_SUSPEND_MIN_AGENT_VERSION: '0.140.0' };
});

const { decideRestartBitLocker, readRestartBitLockerPolicy } = await import('./restartBitLocker');

type Fixture = { partnerId: string; orgId: string; userId: string; device: { id: string; orgId: string; osType: string; agentVersion: string } };

async function createFixture(): Promise<Fixture> {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const user = await createUser({ partnerId: partner.id, orgId: org.id, email: `bitlocker-${randomUUID()}@example.com` });
  const [device] = await getTestDb().execute(sql`
    WITH site AS (
      INSERT INTO sites (org_id, name) VALUES (${org.id}, ${`BitLocker policy ${randomUUID()}`}) RETURNING id
    )
    INSERT INTO devices (org_id, site_id, agent_id, hostname, os_type, os_version, architecture, agent_version)
    SELECT ${org.id}, id, ${`agent-${randomUUID()}`}, ${`host-${randomUUID()}`}, 'windows', '11', 'amd64', '0.140.0'
    FROM site RETURNING id
  `) as unknown as Array<{ id: string }>;
  return {
    partnerId: partner.id,
    orgId: org.id,
    userId: user.id,
    device: { id: device!.id, orgId: org.id, osType: 'windows', agentVersion: '0.140.0' },
  };
}

/** A partner-wide policy with a patch link, assigned to the organization. */
async function createPartnerWidePatchPolicy(f: Fixture, suspend: boolean): Promise<string> {
  const [policy] = await getTestDb().execute(sql`
    INSERT INTO configuration_policies (org_id, partner_id, name, status)
    VALUES (NULL, ${f.partnerId}, ${`Partner patching ${randomUUID()}`}, 'active') RETURNING id
  `) as unknown as Array<{ id: string }>;
  const [link] = await getTestDb().execute(sql`
    INSERT INTO config_policy_feature_links (config_policy_id, feature_type)
    VALUES (${policy!.id}, 'patch') RETURNING id
  `) as unknown as Array<{ id: string }>;
  await getTestDb().execute(sql`
    INSERT INTO config_policy_patch_settings (feature_link_id, reboot_suspend_bitlocker)
    VALUES (${link!.id}, ${suspend})
  `);
  await getTestDb().execute(sql`
    INSERT INTO config_policy_assignments (config_policy_id, level, target_id)
    VALUES (${policy!.id}, 'organization', ${f.orgId})
  `);
  return policy!.id;
}

/** An org user's request context, as buildDbAccessContext (middleware/auth.ts) builds it. */
function orgUserContext(f: Fixture): DbAccessContext {
  return {
    scope: 'organization',
    orgId: f.orgId,
    accessibleOrgIds: [f.orgId],
    accessiblePartnerIds: [],
    userId: f.userId,
    currentPartnerId: f.partnerId,
  };
}

describe('restart BitLocker policy read (real Postgres)', () => {
  it('an org user sees the partner-wide patch policy that turns the suspend on', async () => {
    const f = await createFixture();
    await createPartnerWidePatchPolicy(f, true);

    await withDbAccessContext(orgUserContext(f), async () => {
      await expect(readRestartBitLockerPolicy(f.device.id)).resolves.toBe(true);
      await expect(decideRestartBitLocker(f.device, 'reboot', {})).resolves.toEqual({ kind: 'suspend' });
    });
  });

  it('a partner-wide policy with the switch off reads off', async () => {
    const f = await createFixture();
    await createPartnerWidePatchPolicy(f, false);

    await withDbAccessContext(orgUserContext(f), async () => {
      await expect(readRestartBitLockerPolicy(f.device.id)).resolves.toBe(false);
      await expect(decideRestartBitLocker(f.device, 'reboot', {})).resolves.toEqual({ kind: 'unchanged' });
    });
  });
});
