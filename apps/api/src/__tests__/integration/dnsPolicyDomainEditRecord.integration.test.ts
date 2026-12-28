/**
 * Real-Postgres coverage for the DNS policy edit route writing the removal
 * record (`dns_policies.pending_removals`): a domain removed through
 * PATCH /dns-security/policies/:id/domains is listed in the record, and a
 * domain added back leaves it. Drives the real router (authMiddleware ->
 * requireScope -> requirePermission -> handler) with a minted token, so the
 * UPDATE runs as `breeze_app` under forced RLS.
 *
 * Run (needs `pnpm test-stack up`):
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts \
 *     src/__tests__/integration/dnsPolicyDomainEditRecord.integration.test.ts
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';

// Sync scheduling enqueues on BullMQ; only the record written by the edit is under test.
vi.mock('../../jobs/dnsSyncJob', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../jobs/dnsSyncJob')>()),
  schedulePolicySync: vi.fn(async () => undefined),
}));

import { dnsFilterIntegrations, dnsPolicies } from '../../db/schema';
import { dnsSecurityRoutes } from '../../routes/dnsSecurity';
import { createAccessToken } from '../../services/jwt';
import {
  assignUserToOrganization,
  createOrganization,
  createPartner,
  createRole,
  createUser,
  grantRolePermissions,
} from './db-utils';
import { getTestDb } from './setup';

const app = new Hono();
app.route('/dns-security', dnsSecurityRoutes);

async function fixture() {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const role = await createRole({ scope: 'organization', orgId: org.id, partnerId: partner.id });
  await grantRolePermissions(role.id, [{ resource: 'organizations', action: 'write' }]);
  const user = await createUser({ partnerId: partner.id, orgId: org.id });
  await assignUserToOrganization(user.id, org.id, role.id);
  const token = await createAccessToken({
    sub: user.id, email: user.email, roleId: role.id, orgId: org.id, partnerId: partner.id,
    scope: 'organization', mfa: true, aep: 1, mep: 1, sid: randomUUID(),
  });

  const database = getTestDb() as any;
  const [integration] = await database.insert(dnsFilterIntegrations).values({
    orgId: org.id, provider: 'pihole', name: 'pihole', config: {},
  }).returning();
  const [policy] = await database.insert(dnsPolicies).values({
    orgId: org.id, integrationId: integration.id, name: 'Block list', type: 'blocklist',
    domains: [
      { domain: 'a.example', addedAt: '2027-01-01T00:00:00.000Z' },
      { domain: 'b.example', addedAt: '2027-01-01T00:00:00.000Z' },
    ],
  }).returning();
  return { token, policyId: policy.id as string };
}

function patchDomains(token: string, policyId: string, body: unknown) {
  return app.request(`/dns-security/policies/${policyId}/domains`, {
    method: 'PATCH',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function readPolicy(policyId: string) {
  const [row] = await getTestDb()
    .select({ domains: dnsPolicies.domains, pendingRemovals: dnsPolicies.pendingRemovals })
    .from(dnsPolicies)
    .where(eq(dnsPolicies.id, policyId));
  return row!;
}

describe('PATCH /dns-security/policies/:id/domains writes the removal record', () => {
  it('records a removed domain, and an added-back domain leaves the record', async () => {
    const { token, policyId } = await fixture();

    const removed = await patchDomains(token, policyId, { remove: ['a.example'] });
    expect(removed.status).toBe(200);
    const afterRemove = await readPolicy(policyId);
    expect(afterRemove.domains.map((d) => d.domain)).toEqual(['b.example']);
    expect(afterRemove.pendingRemovals).toEqual([{ domain: 'a.example', removedAt: expect.any(String) }]);

    const readded = await patchDomains(token, policyId, { add: [{ domain: 'a.example' }] });
    expect(readded.status).toBe(200);
    const afterAdd = await readPolicy(policyId);
    expect(afterAdd.domains.map((d) => d.domain).sort()).toEqual(['a.example', 'b.example']);
    expect(afterAdd.pendingRemovals).toEqual([]);
  });
});
