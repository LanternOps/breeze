/**
 * A threat-action result against real PostgreSQL as breeze_app: the result of
 * a command changes a threat only on the device the command ran on, even when
 * the command's stored payload names a threat of another device of the same
 * organization (where row-level security alone does not separate them).
 *
 * Run (needs `pnpm test-stack up`):
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts --maxWorkers 1 \
 *     src/__tests__/integration/threatActionResultDevice.integration.test.ts
 */
import './setup';
import { describe, expect, it } from 'vitest';
import { eq, inArray } from 'drizzle-orm';
import { withDbAccessContext, type DbAccessContext } from '../../db';
import { securityThreats } from '../../db/schema';
import { handleSecurityCommandResult } from '../../routes/agents/helpers';
import { createDevice, createOrganization, createPartner, createSite } from './db-utils';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);

function agentOrgContext(orgId: string, partnerId: string): DbAccessContext {
  return {
    scope: 'organization',
    orgId,
    accessibleOrgIds: [orgId],
    accessiblePartnerIds: [partnerId],
    currentPartnerId: partnerId,
  };
}

async function seedThreat(orgId: string, deviceId: string, name: string) {
  const [row] = await getTestDb().insert(securityThreats).values({
    orgId,
    deviceId,
    provider: 'windows_defender',
    threatName: name,
    severity: 'high',
    status: 'detected',
    filePath: `/synthetic/${name}`,
    detectedAt: new Date(),
  }).returning({ id: securityThreats.id });
  return row!.id;
}

describe('threat-action results (real PostgreSQL, breeze_app)', () => {
  runDb.each([
    ['security_threat_quarantine', 'quarantined'],
    ['security_threat_remove', 'removed'],
    ['security_threat_restore', 'allowed'],
  ] as const)('a completed %s changes its own device\'s threat and never another device\'s', async (type, status) => {
    const partner = await createPartner();
    const org = await createOrganization({ partnerId: partner.id });
    const site = await createSite({ orgId: org.id });
    const reporting = await createDevice({ orgId: org.id, siteId: site.id });
    const other = await createDevice({ orgId: org.id, siteId: site.id });
    const ownThreat = await seedThreat(org.id, reporting.id, `own-${type}`);
    const otherThreat = await seedThreat(org.id, other.id, `other-${type}`);

    const command = (threatId: string) => ({
      id: '00000000-0000-4000-8000-000000000001',
      deviceId: reporting.id,
      type,
      payload: { threatId },
      status: 'sent',
    }) as never;
    const completed = { status: 'completed', stdout: '' } as never;

    await withDbAccessContext(agentOrgContext(org.id, partner.id), async () => {
      // The stored payload names the other device's threat: nothing changes.
      await handleSecurityCommandResult(command(otherThreat), completed);
      // The honest result for its own threat applies.
      await handleSecurityCommandResult(command(ownThreat), completed);
    });

    const rows = await getTestDb()
      .select({ id: securityThreats.id, status: securityThreats.status })
      .from(securityThreats)
      .where(inArray(securityThreats.id, [ownThreat, otherThreat]));
    const byId = Object.fromEntries(rows.map((row) => [row.id, row.status]));
    expect(byId[otherThreat]).toBe('detected');
    expect(byId[ownThreat]).toBe(status);
    expect((await getTestDb().select().from(securityThreats).where(eq(securityThreats.id, otherThreat)))[0]!.resolvedAt).toBeNull();
  });
});
