/**
 * The reads behind the device-acting automation reach gates (#13622, Strix
 * finding round 2 on #13626), against real Postgres and RLS. Links are written
 * through addFeatureLink, so the automation rows are decomposed the way the
 * worker reads them and listFeatureLinks assembles them back.
 *
 * Same seeding pattern as oemUpdatesResolver.integration.test.ts: rows are
 * written under system scope, then read under an org-scoped context carrying
 * the org's partner (`currentPartnerId`), the field the SELECT-only
 * `*_partner_wide_select` policies read.
 */
import './setup';
import { afterEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'crypto';
import { eq } from 'drizzle-orm';
import { db, withDbAccessContext, type DbAccessContext } from '../../db';
import { configurationPolicies } from '../../db/schema';
import {
  addFeatureLink,
  parentPolicyRunsDeviceActingAutomation,
  policyEffectivelyRunsDeviceActingAutomation,
} from '../../services/configurationPolicy';
import { createPartner, createOrganization } from './db-utils';

const SYSTEM_CTX: DbAccessContext = {
  scope: 'system',
  orgId: null,
  accessibleOrgIds: null,
  accessiblePartnerIds: null,
  userId: null,
};

function orgContext(orgId: string, partnerId: string | null): DbAccessContext {
  return {
    scope: 'organization',
    orgId,
    accessibleOrgIds: [orgId],
    accessiblePartnerIds: [],
    userId: null,
    currentPartnerId: partnerId,
  };
}

const createdPolicies: string[] = [];

afterEach(async () => {
  await withDbAccessContext(SYSTEM_CTX, async () => {
    for (const id of createdPolicies) await db.delete(configurationPolicies).where(eq(configurationPolicies.id, id));
  });
  createdPolicies.length = 0;
});

const item = (actions: unknown[], over: Record<string, unknown> = {}) => ({
  name: `A ${randomUUID().slice(0, 8)}`, enabled: true, triggerType: 'schedule', cronExpression: '0 2 * * *', timezone: 'UTC',
  actions, onFailure: 'stop', ...over,
});
const COMMAND = { type: 'execute_command', command: 'whoami', shell: 'powershell' };
const RUNS = { items: [item([COMMAND])] };
const DISABLED = { items: [item([COMMAND], { enabled: false })] };
const ALERT_ONLY = { items: [item([{ type: 'create_alert', alertSeverity: 'high', alertMessage: 'Disk is low' }])] };

type Owner = { orgId: string | null; partnerId: string | null };

async function seedPolicy(owner: Owner, automation: Record<string, unknown> | null, parentPolicyId?: string): Promise<string> {
  return withDbAccessContext(SYSTEM_CTX, async () => {
    const [policy] = await db.insert(configurationPolicies).values({
      orgId: owner.orgId,
      partnerId: owner.partnerId,
      name: `automation reach ${randomUUID()}`,
      status: 'active',
      ...(parentPolicyId ? { parentPolicyId } : {}),
    }).returning();
    // Children first so the afterEach delete never trips the parent FK.
    if (parentPolicyId) createdPolicies.unshift(policy!.id);
    else createdPolicies.push(policy!.id);
    // The shared write path checks the writer's authority for code an
    // automation runs; this seed writes as a writer who holds it.
    if (automation) {
      await addFeatureLink(policy!.id, 'automation', null, automation, undefined, undefined, {
        codeAuthority: { scriptsExecute: true, devicesExecute: true, mfaSatisfied: true, canAccessOrg: () => true },
      });
    }
    return policy!.id;
  });
}

describe('device-acting automation reads (#13622)', () => {
  it('parentPolicyRunsDeviceActingAutomation reads the decomposed automation rows', async () => {
    const partner = await createPartner();
    const org = await createOrganization({ partnerId: partner.id });
    const runs = await seedPolicy({ orgId: org.id, partnerId: null }, RUNS);
    const disabled = await seedPolicy({ orgId: org.id, partnerId: null }, DISABLED);
    const alertOnly = await seedPolicy({ orgId: org.id, partnerId: null }, ALERT_ONLY);
    const none = await seedPolicy({ orgId: org.id, partnerId: null }, null);
    await withDbAccessContext(orgContext(org.id, partner.id), async () => {
      expect(await parentPolicyRunsDeviceActingAutomation(runs)).toBe(true);
      expect(await parentPolicyRunsDeviceActingAutomation(disabled)).toBe(false);
      expect(await parentPolicyRunsDeviceActingAutomation(alertOnly)).toBe(false);
      expect(await parentPolicyRunsDeviceActingAutomation(none)).toBe(false);
    });
  });

  it('policyEffectivelyRunsDeviceActingAutomation: own link first, else the parent whole', async () => {
    const partner = await createPartner();
    const org = await createOrganization({ partnerId: partner.id });
    const owner = { orgId: org.id, partnerId: null };
    const parent = await seedPolicy(owner, RUNS);
    const inherits = await seedPolicy(owner, null, parent);
    const overrides = await seedPolicy(owner, ALERT_ONLY, parent);
    const plain = await seedPolicy(owner, null);
    await withDbAccessContext(orgContext(org.id, partner.id), async () => {
      expect(await policyEffectivelyRunsDeviceActingAutomation(parent)).toBe(true);
      expect(await policyEffectivelyRunsDeviceActingAutomation(inherits)).toBe(true);
      expect(await policyEffectivelyRunsDeviceActingAutomation(overrides)).toBe(false);
      expect(await policyEffectivelyRunsDeviceActingAutomation(plain)).toBe(false);
    });
  });

  it('policyEffectivelyRunsDeviceActingAutomation fails closed on a policy or parent this context cannot see', async () => {
    const partner = await createPartner();
    const orgA = await createOrganization({ partnerId: partner.id });
    const orgB = await createOrganization({ partnerId: partner.id });
    const partnerWideParent = await seedPolicy({ orgId: null, partnerId: partner.id }, ALERT_ONLY);
    const child = await seedPolicy({ orgId: orgA.id, partnerId: null }, null, partnerWideParent);
    // Visible parent that runs nothing on devices: not gated.
    await withDbAccessContext(orgContext(orgA.id, partner.id), async () => {
      expect(await policyEffectivelyRunsDeviceActingAutomation(child)).toBe(false);
    });
    // Same child, parent invisible (no current partner): "can't tell" reads as running one.
    await withDbAccessContext(orgContext(orgA.id, null), async () => {
      expect(await policyEffectivelyRunsDeviceActingAutomation(child)).toBe(true);
    });
    // A policy of another org is invisible: never "nothing here".
    await withDbAccessContext(orgContext(orgB.id, partner.id), async () => {
      expect(await policyEffectivelyRunsDeviceActingAutomation(child)).toBe(true);
    });
  });
});
