/**
 * Real-Postgres proof for the partner trust admission that console device
 * provisioning shares with agent enrollment: it refuses a restricted partner,
 * counts probation enrollments under the partner row lock, and never admits
 * more than the probation cap when requests race.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { db, withSystemDbAccessContext } from '../../db';
import { partners } from '../../db/schema';
import { admitAgentEnrollTrust, PROBATION_ENROLLMENT_CAP } from '../../services/partnerTrust';
import { createOrganization, createPartner } from './db-utils';

const runDb = it.runIf(!!process.env.DATABASE_URL);

async function setTrust(partnerId: string, trustState: 'probation' | 'trusted' | 'restricted', probationEnrollments = 0) {
  await withSystemDbAccessContext(async () => {
    await db.update(partners).set({ trustState, probationEnrollments }).where(eq(partners.id, partnerId));
  });
}

async function probationCount(partnerId: string): Promise<number> {
  return withSystemDbAccessContext(async () => {
    const [row] = await db
      .select({ n: partners.probationEnrollments })
      .from(partners)
      .where(eq(partners.id, partnerId));
    return row?.n ?? -1;
  });
}

/** One admission in its own system transaction, the way the provision route runs it. */
async function admitOnce(partnerId: string, orgId: string) {
  return withSystemDbAccessContext(() => db.transaction((tx) => admitAgentEnrollTrust(tx, { partnerId, orgId })));
}

describe('console provisioning trust admission — real Postgres', () => {
  const originalIsHosted = process.env.IS_HOSTED;
  const originalTrustMode = process.env.PARTNER_TRUST_MODE;

  beforeEach(() => {
    // Partner trust is a hosted-only control; self-hosted resolves it to off.
    process.env.IS_HOSTED = 'true';
    process.env.PARTNER_TRUST_MODE = 'enforce';
  });

  afterEach(() => {
    if (originalIsHosted === undefined) delete process.env.IS_HOSTED;
    else process.env.IS_HOSTED = originalIsHosted;
    if (originalTrustMode === undefined) delete process.env.PARTNER_TRUST_MODE;
    else process.env.PARTNER_TRUST_MODE = originalTrustMode;
  });

  runDb('refuses a restricted partner and leaves its probation count unchanged', async () => {
    const partner = await createPartner({ slug: `prov-restricted-${randomUUID()}` });
    const org = await createOrganization({ partnerId: partner.id });
    await setTrust(partner.id, 'restricted');

    const decision = await admitOnce(partner.id, org.id);

    expect(decision).toMatchObject({ allow: false, code: 'TRUST_RESTRICTED', reason: 'restricted' });
    expect(await probationCount(partner.id)).toBe(0);
  });

  runDb('admits a trusted partner without counting', async () => {
    const partner = await createPartner({ slug: `prov-trusted-${randomUUID()}` });
    const org = await createOrganization({ partnerId: partner.id });
    await setTrust(partner.id, 'trusted');

    expect(await admitOnce(partner.id, org.id)).toEqual({ allow: true });
    expect(await probationCount(partner.id)).toBe(0);
  });

  runDb('admits exactly the probation cap when admissions race', async () => {
    const partner = await createPartner({ slug: `prov-probation-${randomUUID()}` });
    const org = await createOrganization({ partnerId: partner.id });
    await setTrust(partner.id, 'probation', 0);

    const decisions = await Promise.all(
      Array.from({ length: PROBATION_ENROLLMENT_CAP + 3 }, () => admitOnce(partner.id, org.id)),
    );

    expect(decisions.filter((d) => d.allow)).toHaveLength(PROBATION_ENROLLMENT_CAP);
    expect(decisions.filter((d) => !d.allow)).toHaveLength(3);
    expect(await probationCount(partner.id)).toBe(PROBATION_ENROLLMENT_CAP);
  });
});
