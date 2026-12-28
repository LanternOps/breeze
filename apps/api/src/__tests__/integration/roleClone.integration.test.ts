/**
 * Real-DB proof that a clone and its parent agree: what POST /roles/:id/clone
 * links and reports is what a member with the new role gets at run time.
 */
import './setup';
import { beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { roles } from '../../db/schema';
import { clearPermissionCache, getUserPermissions } from '../../services/permissions';
import { roleRoutes } from '../../routes/roles';
import {
  assignUserToPartner,
  createIntegrationTestClient,
  createPartner,
  createRole,
  createUser,
  grantRolePermissions,
  type IntegrationTestClient,
} from './db-utils';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);

function app() {
  const a = new Hono();
  a.route('/roles', roleRoutes);
  a.onError((err, c) => (err instanceof HTTPException ? c.json({ error: err.message }, err.status) : c.json({ error: String(err) }, 500)));
  return a;
}

const READ_DEVICES = { resource: 'devices', action: 'read' };
const READ_ALERTS = { resource: 'alerts', action: 'read' };
const READ_SCRIPTS = { resource: 'scripts', action: 'read' };

let partnerId: string;

async function client(rolePermissions?: Array<{ resource: string; action: string }>): Promise<IntegrationTestClient> {
  const made = await createIntegrationTestClient(app(), { scope: 'partner', sessionWithSecondFactor: true, rolePermissions });
  partnerId = made.env.partner.id;
  return made;
}

async function role(name: string, grants: Array<{ resource: string; action: string }>, parentRoleId: string | null = null, owner = partnerId) {
  const made = await createRole({ scope: 'partner', partnerId: owner, name });
  await grantRolePermissions(made.id, grants);
  if (parentRoleId) await getTestDb().update(roles).set({ parentRoleId }).where(eq(roles.id, made.id));
  return made.id;
}

/** What somebody who holds the role is granted, by the resolver every request uses. */
async function heldBy(roleId: string): Promise<string[]> {
  const member = await createUser({ partnerId, orgId: null });
  await assignUserToPartner(member.id, partnerId, roleId, 'all');
  const perms = await getUserPermissions(member.id, { partnerId }, { bypassCache: true });
  expect(perms?.roleId).toBe(roleId);
  return perms!.permissions.map((p) => `${p.resource}:${p.action}`).sort();
}

describe('a cloned role and what its holder is granted', () => {
  beforeEach(async () => { await clearPermissionCache(); });

  runDb('keeps the parent: the holder of the copy has what the holder of the source has', async () => {
    const admin = await client();
    const parent = await role('Parent', [READ_ALERTS]);
    const source = await role('Source', [READ_DEVICES], parent);

    const res = await admin.post(`/roles/${source}/clone`, { name: 'Copy' });
    expect(res.status).toBe(201);
    const copy = await res.json() as any;
    expect(copy).toMatchObject({ parentRoleId: parent, parentRoleOmitted: false, missingPermissions: [] });
    expect(await heldBy(copy.id)).toEqual(['alerts:read', 'devices:read']);
    expect(await heldBy(copy.id)).toEqual(await heldBy(source));
  });

  runDb('takes the parent named in the request, and none for null', async () => {
    const admin = await client();
    const parent = await role('Parent', [READ_ALERTS]);
    const other = await role('Other parent', [READ_SCRIPTS]);
    const source = await role('Source', [READ_DEVICES], parent);

    const moved = await (await admin.post(`/roles/${source}/clone`, { name: 'Moved', parentRoleId: other })).json() as any;
    expect(await heldBy(moved.id)).toEqual(['devices:read', 'scripts:read']);
    const alone = await (await admin.post(`/roles/${source}/clone`, { name: 'Alone', parentRoleId: null })).json() as any;
    expect(alone).toMatchObject({ parentRoleId: null, parentRoleOmitted: false, missingPermissions: [] });
    expect(await heldBy(alone.id)).toEqual(['devices:read']);
  });

  runDb('names exactly what the holder of the copy lacks when the parent may not come along', async () => {
    const admin = await client([{ resource: 'users', action: 'write' }, READ_DEVICES]);
    const parent = await role('Parent', [READ_ALERTS, READ_DEVICES]);
    const source = await role('Source', [READ_DEVICES], parent);

    const copy = await (await admin.post(`/roles/${source}/clone`, { name: 'Copy' })).json() as any;
    expect(copy).toMatchObject({ parentRoleId: null, parentRoleOmitted: true, missingPermissions: [READ_ALERTS] });
    const lost = (await heldBy(source)).filter((key) => !['devices:read'].includes(key));
    expect(await heldBy(copy.id)).toEqual(['devices:read']);
    expect(lost).toEqual(['alerts:read']);
  });

  runDb('refuses a named parent of another partner and makes no role', async () => {
    const admin = await client();
    const source = await role('Source', [READ_DEVICES]);
    const elsewhere = await createPartner();
    const foreign = await role('Foreign', [READ_ALERTS], null, elsewhere.id);

    const res = await admin.post(`/roles/${source}/clone`, { name: 'Refused copy', parentRoleId: foreign });
    expect(res.status).toBe(400);
    expect(await getTestDb().select({ id: roles.id }).from(roles).where(eq(roles.name, 'Refused copy'))).toEqual([]);
  });
});
