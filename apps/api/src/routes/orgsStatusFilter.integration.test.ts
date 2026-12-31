/**
 * Real-Postgres proof that the `status` filter of GET /orgs/organizations
 * (#16016) returns rows outside the caller's accessible set — the case the
 * unit suite cannot show.
 *
 * Why this suite has to exist at all: `computeAccessibleOrgIds` allowlists
 * `active|trial`, so a suspended org is invisible to the request's own RLS
 * context. The handler therefore serves the filter from a dedicated
 * system-context read (`services/statusFilteredOrgReads.ts`), bounded by
 * `resolvePartnerOrgReach`. A unit test with a mocked db can pin the CALL but
 * not the row security: only "partner-scoped caller + real RLS + a suspended
 * row" reproduces the empty-filter bug the first cut shipped with.
 *
 * Each case pins one arm of the boundary:
 *   1. `all` access        → the partner's suspended org comes back, the
 *                            active one does not, and another partner's
 *                            suspended org never leaks
 *   2. no filter           → the suspended org stays out (default visible set)
 *   3. `selected` in       → the selected suspended org comes back
 *   4. `selected` out      → an unselected suspended org does not
 *   5. `none` access       → fails closed to an empty list
 *
 * Co-located with the route it exercises (per the repo's test-placement
 * convention) rather than under `src/__tests__/integration/`, so it must be
 * named explicitly in BOTH `vitest.integration.config.ts` (`include`) and
 * `vitest.config.ts` (`exclude`) — the same dual hand-list the sibling
 * `approvalsDecide*.integration.test.ts` suites use.
 */
import '../__tests__/integration/setup';
import { beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'crypto';
import { Hono } from 'hono';
import { createAccessToken, type TokenPayload } from '../services/jwt';
import { PERMISSIONS } from '../services/permissions';
import {
  assignUserToPartner,
  createOrganization,
  createPartner,
  createRole,
  createUser,
  grantRolePermissions,
} from '../__tests__/integration/db-utils';
import { db, withSystemDbAccessContext } from '../db';
import { partnerUsers } from '../db/schema';
import { eq } from 'drizzle-orm';
import { orgRoutes } from './orgs';

const runDb = it.runIf(!!process.env.DATABASE_URL);

interface Scenario {
  partnerId: string;
  otherPartnerId: string;
  activeOrgId: string;
  suspendedOrgId: string;
  otherSuspendedOrgId: string;
  user: { id: string; email: string };
  partnerRoleId: string;
}

async function seed(): Promise<Scenario> {
  const partner = await createPartner();
  const other = await createPartner();
  const activeOrg = await createOrganization({ partnerId: partner.id });
  const suspendedOrg = await createOrganization({ partnerId: partner.id, status: 'suspended' });
  const otherSuspendedOrg = await createOrganization({ partnerId: other.id, status: 'suspended' });

  const partnerRole = await createRole({ scope: 'partner', partnerId: partner.id });
  await grantRolePermissions(partnerRole.id, [PERMISSIONS.ORGS_READ]);

  const user = await createUser({
    partnerId: partner.id,
    email: `status-filter-${randomUUID()}@orgs-status.test`,
  });
  await assignUserToPartner(user.id, partner.id, partnerRole.id, 'all');

  return {
    partnerId: partner.id,
    otherPartnerId: other.id,
    activeOrgId: activeOrg.id,
    suspendedOrgId: suspendedOrg.id,
    otherSuspendedOrgId: otherSuspendedOrg.id,
    user: { id: user.id, email: user.email },
    partnerRoleId: partnerRole.id,
  };
}

async function tokenFor(s: Scenario, orgAccess: 'all' | 'selected' | 'none'): Promise<string> {
  if (orgAccess !== 'all') {
    // The selection list lives on the membership row; 'selected' with the
    // suspended org in it is case 3, without it is case 4.
    await withSystemDbAccessContext(() =>
      db
        .update(partnerUsers)
        .set({ orgIds: orgAccess === 'selected' ? [s.suspendedOrgId] : [] })
        .where(eq(partnerUsers.userId, s.user.id)),
    );
  }
  const payload: Omit<TokenPayload, 'type'> = {
    sub: s.user.id,
    email: s.user.email,
    roleId: s.partnerRoleId,
    orgId: null,
    partnerId: s.partnerId,
    scope: 'partner',
    mfa: false,
    aep: 1,
    mep: 1,
    sid: randomUUID(),
  };
  return createAccessToken(payload);
}

async function listAs(token: string, query = ''): Promise<Response> {
  const app = new Hono();
  app.route('/orgs', orgRoutes);
  return app.request(`/orgs/organizations${query}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
}

describe('GET /orgs/organizations?status= (real RLS)', () => {
  let s: Scenario;

  beforeEach(async () => {
    s = await seed();
  });

  runDb('all access reaches the partner suspended org, and only it', async () => {
    const token = await tokenFor(s, 'all');

    const filtered = await listAs(token, '?status=suspended');
    expect(filtered.status).toBe(200);
    const body = await filtered.json() as { data: Array<{ id: string; status: string }>; pagination: { total: number } };
    expect(body.data.map((row) => row.id)).toEqual([s.suspendedOrgId]);
    expect(body.data[0]!.status).toBe('suspended');
    expect(body.pagination.total).toBe(1);

    // The default visible set still hides it — the filter is what makes it
    // reachable, not a widened accessibleOrgIds.
    const unfiltered = await listAs(token);
    const unfilteredBody = await unfiltered.json() as { data: Array<{ id: string }> };
    expect(unfilteredBody.data.map((row) => row.id)).not.toContain(s.suspendedOrgId);
  });

  runDb("selected access reaches only the selected suspended org", async () => {
    const inToken = await tokenFor(s, 'selected');
    const inBody = await (await listAs(inToken, '?status=suspended')).json() as { data: Array<{ id: string }> };
    expect(inBody.data.map((row) => row.id)).toEqual([s.suspendedOrgId]);

    // Same member, selection moved off the suspended org: nothing comes back.
    await withSystemDbAccessContext(() =>
      db.update(partnerUsers).set({ orgIds: [s.activeOrgId] }).where(eq(partnerUsers.userId, s.user.id)),
    );
    const outToken = await createAccessToken({
      sub: s.user.id,
      email: s.user.email,
      roleId: s.partnerRoleId,
      orgId: null,
      partnerId: s.partnerId,
      scope: 'partner',
      mfa: false,
      aep: 1,
      mep: 1,
      sid: randomUUID(),
    } as Omit<TokenPayload, 'type'>);
    const outBody = await (await listAs(outToken, '?status=suspended')).json() as { data: Array<{ id: string }> };
    expect(outBody.data).toEqual([]);
  });

  runDb("none access fails closed to an empty list", async () => {
    const token = await tokenFor(s, 'none');
    const body = await (await listAs(token, '?status=suspended')).json() as { data: Array<{ id: string }>; pagination: { total: number } };
    expect(body.data).toEqual([]);
    expect(body.pagination.total).toBe(0);
  });

  runDb("another partner's suspended org never leaks", async () => {
    const token = await tokenFor(s, 'all');
    const body = await (await listAs(token, '?status=suspended,churned,offboarding')).json() as { data: Array<{ id: string }> };
    expect(body.data.map((row) => row.id)).not.toContain(s.otherSuspendedOrgId);
  });
});