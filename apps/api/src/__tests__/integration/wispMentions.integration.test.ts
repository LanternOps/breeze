/**
 * Wisp live names against real Postgres (services/wisp/mentions.ts): a name in
 * a reply becomes a link only for an object inside the grant's partner and its
 * ceiling orgs. The lookup runs in system scope, where RLS cuts nothing, so
 * the explicit org list and the entity resolver are the isolation: this proves
 * both, with namesakes on the other side of each boundary.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { db, withDbAccessContext, type DbAccessContext } from '../../db';
import { devices, organizations, tickets, wispGrantRevisions, wispGrants } from '../../db/schema';
import type { WispCeilingSnapshot } from '../../db/schema/wisp';
import { buildOrgAccessClosures, type AuthContext } from '../../middleware/auth';
import { resolveGrantCeiling } from '../../services/wisp/grantAuthority';
import { resolveMentions } from '../../services/wisp/mentions';
import {
  assignUserToPartner, createDevice, createOrganization, createPartner, createRole, createSite, createUser, grantRolePermissions,
} from './db-utils';

const SYSTEM_CTX: DbAccessContext = { scope: 'system', orgId: null, accessibleOrgIds: null, accessiblePartnerIds: null, userId: null };
const asSystem = <T>(fn: () => Promise<T>) => withDbAccessContext(SYSTEM_CTX, fn);
const KEYS = ['ai_sessions:use', 'devices:read', 'tickets:read', 'organizations:read'];

beforeEach(() => {
  vi.stubEnv('IS_HOSTED', 'true');
  vi.stubEnv('BREEZE_AI_AGENTS_ENABLED', 'true');
  vi.stubEnv('BREEZE_WISP_ENABLED', 'true');
});
afterEach(() => vi.unstubAllEnvs());

async function org(partnerId: string, name: string) {
  const row = await createOrganization({ partnerId });
  await asSystem(() => db.update(organizations).set({ name }).where(eq(organizations.id, row.id)));
  const site = await createSite({ orgId: row.id });
  const device = (hostname: string) => createDevice({ orgId: row.id, siteId: site!.id, hostname });
  const ticket = async (internalNumber: string) => asSystem(async () => {
    const [t] = await db.insert(tickets).values({
      orgId: row.id, partnerId, ticketNumber: `MN-${randomUUID().slice(0, 12)}`, internalNumber, subject: 's', source: 'manual',
    }).returning({ id: tickets.id });
    return t!;
  });
  return { id: row.id, device, ticket };
}

/** A partner with one org inside the grant and one outside it; the person can reach both. */
async function world() {
  const sfx = randomUUID().slice(0, 6);
  const partner = await createPartner();
  const user = await createUser({ partnerId: partner.id, email: `wisp-mn-${randomUUID()}@wisp.test` });
  const inside = await org(partner.id, `100% Dental_Co ${sfx}`);
  const outside = await org(partner.id, `Outside Legal ${sfx}`);

  const role = await createRole({ scope: 'partner', partnerId: partner.id });
  await grantRolePermissions(role.id, KEYS.map((k) => {
    const [resource, action] = k.split(':') as [string, string];
    return { resource, action };
  }));
  await assignUserToPartner(user.id, partner.id, role.id, 'all');

  const snapshot: WispCeilingSnapshot = {
    version: 1, permissionKeys: KEYS, orgIds: [inside.id], siteIds: null, toolAllowlist: null, deniedTools: [], partnerWide: true,
  };
  const pin = await asSystem(async () => {
    const [g] = await db.insert(wispGrants).values({
      partnerId: partner.id, orgId: null, grantorUserId: user.id, expiresAt: new Date(Date.now() + 30 * 86_400_000),
    }).returning({ id: wispGrants.id });
    const [r] = await db.insert(wispGrantRevisions).values({
      grantId: g!.id, partnerId: partner.id, revision: 1, ceilingSnapshot: snapshot,
      factorProof: { method: 'step_up', verifiedAt: new Date().toISOString() },
    }).returning({ id: wispGrantRevisions.id });
    await db.update(wispGrants).set({ currentRevisionId: r!.id }).where(eq(wispGrants.id, g!.id));
    return { grantId: g!.id, revisionId: r!.id };
  });
  const ceiling = await resolveGrantCeiling(pin.grantId, pin.revisionId);
  const reach = [inside.id, outside.id];
  const auth = {
    principal: { kind: 'user' }, user: { id: user.id, email: user.email, name: 'Grantor', isPlatformAdmin: false },
    token: null, partnerId: partner.id, orgId: null, scope: 'partner', partnerOrgAccess: 'all',
    accessibleOrgIds: reach, ...buildOrgAccessClosures(reach),
  } as unknown as AuthContext;
  const ctx: DbAccessContext = {
    scope: 'partner', orgId: null, accessibleOrgIds: reach, accessiblePartnerIds: [partner.id], userId: user.id, currentPartnerId: partner.id,
  };
  const find = async (text: string) =>
    (await withDbAccessContext(ctx, () => resolveMentions({ auth, ceiling }, text))).map((m) => ({ name: m.name, kind: m.kind, id: m.id }));
  return { sfx, partner, inside, outside, find };
}

describe('resolveMentions', () => {
  it('links the device, the ticket and the customer a reply names', async () => {
    const w = await world();
    const device = await w.inside.device(`nw-fs-${w.sfx}`);
    const ticket = await w.inside.ticket(`T-2026-${w.sfx}`);
    // The customer's name holds LIKE wildcards: it must match as written, and only so.
    const found = await w.find(`NW-FS-${w.sfx} at 100% Dental_Co ${w.sfx} is behind T-2026-${w.sfx}.`);
    expect(found).toEqual(expect.arrayContaining([
      { name: `NW-FS-${w.sfx}`, kind: 'device', id: device.id },
      { name: `T-2026-${w.sfx}`, kind: 'ticket', id: ticket.id },
      { name: `100% Dental_Co ${w.sfx}`, kind: 'organization', id: w.inside.id },
    ]));
    expect(found).toHaveLength(3);
    expect(await w.find(`1000 Dental-Co ${w.sfx}`)).toEqual([]);
  });

  it('finds nothing in an org the person reaches but the grant does not cover', async () => {
    const w = await world();
    await w.outside.device(`hl-dc-${w.sfx}`);
    await w.outside.ticket(`T-2027-${w.sfx}`);
    expect(await w.find(`hl-dc-${w.sfx}, T-2027-${w.sfx} and Outside Legal ${w.sfx}`)).toEqual([]);
  });

  it("finds nothing of another partner's, and a namesake there does not make the name ambiguous", async () => {
    const a = await world();
    const b = await world();
    const name = `shared-${a.sfx}`;
    await b.inside.device(name);
    await b.inside.ticket(`T-2028-${a.sfx}`);
    expect(await a.find(`${name} T-2028-${a.sfx} 100% Dental_Co ${b.sfx}`)).toEqual([]);
    const own = await a.inside.device(name);
    expect(await a.find(name)).toEqual([{ name, kind: 'device', id: own.id }]);
  });

  it('links the live device when a replaced one keeps its name, and neither when two are live', async () => {
    const w = await world();
    const name = `desk-${w.sfx}`;
    const old = await w.inside.device(name);
    const current = await w.inside.device(name);
    expect(await w.find(name)).toEqual([]);
    await asSystem(() => db.update(devices).set({ status: 'decommissioned' }).where(eq(devices.id, old.id)));
    expect(await w.find(name)).toEqual([{ name, kind: 'device', id: current.id }]);
  });
});
