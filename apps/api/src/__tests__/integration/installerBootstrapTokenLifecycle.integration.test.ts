/**
 * Installer bootstrap tokens follow their tenant's enrollment keys through a
 * suspension, against real Postgres: outstanding tokens expire, exhausted ones
 * included (a cancelled install refunds a slot), so they cannot come back to
 * life on reactivation; other tenants' tokens are untouched; and a token minted in the same transaction
 * does not trip the `expires_at > created_at` CHECK.
 */
import './setup';
import { describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import { createOrganization, createPartner, createSite } from './db-utils';
import { revokeOrganizationTenantAccess, restoreOrganizationTenantAccess } from '../../services/tenantLifecycle';

function asSystem<T>(fn: () => Promise<T>): Promise<T> {
  return runOutsideDbContext(() => withSystemDbAccessContext(fn));
}

async function seedOrgWithKey(partnerId: string, label: string) {
  const org = await createOrganization({ partnerId });
  const site = await createSite({ orgId: org.id });
  const [key] = (await asSystem(() =>
    db.execute(sql`
      INSERT INTO enrollment_keys (org_id, site_id, name, key, expires_at)
      VALUES (${org.id}::uuid, ${site.id}::uuid, ${label}, ${`key-${label}-${org.id}`}, now() + interval '30 days')
      RETURNING id`),
  )) as unknown as Array<{ id: string }>;
  return { orgId: org.id, keyId: key!.id };
}

async function insertToken(orgId: string, keyId: string, hash: string, opts: { maxUsage: number; consumed: number }) {
  await asSystem(() =>
    db.execute(sql`
      INSERT INTO installer_bootstrap_tokens
        (token_hash, org_id, parent_enrollment_key_id, max_usage, consumed_count, created_at, expires_at)
      VALUES (${hash}, ${orgId}::uuid, ${keyId}::uuid, ${opts.maxUsage}, ${opts.consumed},
              now() - interval '1 day', now() + interval '5 days')`),
  );
}

async function tokenState(hash: string) {
  const [row] = (await asSystem(() =>
    db.execute(sql`
      SELECT expires_at <= now() AS expired, expires_at > created_at AS valid_window
        FROM installer_bootstrap_tokens WHERE token_hash = ${hash}`),
  )) as unknown as Array<{ expired: boolean; valid_window: boolean }>;
  return row;
}

describe('installer bootstrap tokens across a tenant suspension', () => {
  it('expires the suspended org\'s outstanding tokens, exhausted ones included, and leaves other tenants alone', async () => {
    const partner = await createPartner();
    const target = await seedOrgWithKey(partner.id, 'target');
    const other = await seedOrgWithKey(partner.id, 'other');
    await insertToken(target.orgId, target.keyId, `live-${target.orgId}`, { maxUsage: 3, consumed: 1 });
    await insertToken(target.orgId, target.keyId, `spent-${target.orgId}`, { maxUsage: 1, consumed: 1 });
    await insertToken(other.orgId, other.keyId, `other-${other.orgId}`, { maxUsage: 1, consumed: 0 });

    await revokeOrganizationTenantAccess(target.orgId);

    expect(await tokenState(`live-${target.orgId}`)).toEqual({ expired: true, valid_window: true });
    expect(await tokenState(`spent-${target.orgId}`)).toEqual({ expired: true, valid_window: true });
    expect(await tokenState(`other-${other.orgId}`)).toEqual({ expired: false, valid_window: true });

    // Reactivation restores agent credentials only; the token stays dead.
    await restoreOrganizationTenantAccess(target.orgId);
    expect(await tokenState(`live-${target.orgId}`)).toEqual({ expired: true, valid_window: true });
  });

  it('does not fail the suspension for a token minted in the same transaction', async () => {
    const partner = await createPartner();
    const target = await seedOrgWithKey(partner.id, 'fresh');

    // created_at = now() of the surrounding transaction; `expires_at = now()`
    // there would violate the CHECK and abort the whole suspension.
    await asSystem(async () => {
      await db.execute(sql`
        INSERT INTO installer_bootstrap_tokens
          (token_hash, org_id, parent_enrollment_key_id, max_usage, consumed_count, expires_at)
        VALUES (${`fresh-${target.orgId}`}, ${target.orgId}::uuid, ${target.keyId}::uuid, 1, 0, now() + interval '5 days')`);
      const { severAgentCredentialsForOrgIds } = await import('../../services/tenantLifecycle');
      await severAgentCredentialsForOrgIds([target.orgId]);
    });

    const state = await tokenState(`fresh-${target.orgId}`);
    expect(state?.valid_window).toBe(true);
    expect(state?.expired).toBe(true);
  });
});
