/**
 * Integration test: a correcting entry is readable by exactly the callers who
 * can read the entry it corrects, in every reader (#14783). Real Postgres, real
 * tokens for the audit list route, the unprivileged `breeze_app` role for all.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { and, eq, inArray } from 'drizzle-orm';
import { db, withDbAccessContext, withSystemDbAccessContext } from '../../db';
import { auditLogs, partnerUsers } from '../../db/schema';
import { buildOrgAccessClosures, dbAccessContextFromAuth, type AuthContext } from '../../middleware/auth';
import { auditLogRoutes } from '../../routes/auditLogs';
import { registerAuditTools } from '../../services/aiToolsAudit';
import type { AiTool } from '../../services/aiTools';
import { AUDIT_CORRECTION_ACTION, correctionIdFor } from '../../services/auditCorrections';
import { auditLogReadCondition } from '../../services/auditReadScope';
import { createAccessToken } from '../../services/jwt';
import { assignUserToPartner, createOrganization, createPartner, createRole, createUser, grantRolePermissions } from './db-utils';
import { getTestDb } from './setup';

const app = new Hono().route('/audit-logs', auditLogRoutes);
const auditTool = (() => {
  const tools = new Map<string, AiTool>();
  registerAuditTools(tools);
  return tools.get('query_audit_log')!;
})();

async function staff(partnerId: string, orgId: string, access: 'all' | 'selected') {
  const user = await createUser({ partnerId, orgId: null, email: `corr-${randomUUID()}@example.com` });
  const role = await createRole({ scope: 'partner', partnerId });
  await grantRolePermissions(role.id, [{ resource: '*', action: '*' }]);
  await assignUserToPartner(user.id, partnerId, role.id, access);
  if (access === 'selected') await getTestDb().update(partnerUsers).set({ orgIds: [orgId] }).where(eq(partnerUsers.userId, user.id));
  const token = await createAccessToken({
    sub: user.id, email: user.email, roleId: role.id, orgId: null, partnerId, scope: 'partner', mfa: true, aep: 1, mep: 1, sid: randomUUID(),
  });
  const auth = {
    principal: { kind: 'user_session' }, user: { id: user.id, email: user.email, name: 'Fixture', isPlatformAdmin: false }, token: {},
    partnerId, orgId: null, scope: 'partner', accessibleOrgIds: [orgId], partnerOrgAccess: access,
    ...buildOrgAccessClosures([orgId]), canAccessSite: () => true,
  } as unknown as AuthContext;
  return { user, token, auth };
}
type Staff = Awaited<ReturnType<typeof staff>>;

async function fixture() {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const limited = await staff(partner.id, org.id, 'selected');
  const full = await staff(partner.id, org.id, 'all');
  const ids: Record<string, string> = {};
  const base = { orgId: null, partnerId: partner.id, actorType: 'user' as const, resourceType: 'partner' };
  /** An entry and its correction, under `name` and `name'`. */
  const pair = async (name: string, action: string, actorId: string, details: Record<string, unknown> = { correctsAction: action }) => {
    const id = randomUUID();
    const correction = correctionIdFor(id)!;
    await getTestDb().insert(auditLogs).values({ ...base, id, actorId, action, result: 'success' });
    await getTestDb().insert(auditLogs).values({
      ...base, id: correction, actorId, action: AUDIT_CORRECTION_ACTION, result: 'failure',
      details: { correctsEntryId: id, outcome: 'not_saved', part: 'request', ...details },
    });
    ids[name] = id;
    ids[`${name}'`] = correction;
  };
  await pair('ownCall', 'ai.tool.get_quote', limited.user.id);
  await pair('otherCall', 'ai.tool.get_quote', randomUUID());
  await pair('ordinary', 'partner.settings.update', randomUUID());
  await pair('unnamed', 'partner.settings.update', limited.user.id, {}); // its correction names no action
  const names = (found: Iterable<string>) => {
    const set = new Set(found);
    return Object.keys(ids).filter((name) => set.has(ids[name]!));
  };
  return { limited, full, ids, names };
}

const ALL = ['ownCall', "ownCall'", 'otherCall', "otherCall'", 'ordinary', "ordinary'", 'unnamed', "unnamed'"];
const LIMITED = ['ownCall', "ownCall'", 'ordinary', "ordinary'", 'unnamed'];

describe('who can read a correcting entry of a partner entry', () => {
  it('the audit list, its fast path, the single entry and the audit query tool give one caller one set', async () => {
    const f = await fixture();
    const list = async ({ token }: Staff, path: string, key: string) => {
      const res = await app.request(path, { headers: { Authorization: `Bearer ${token}` } });
      expect(res.status, path).toBe(200);
      return f.names(((await res.json()) as Record<string, Array<{ id: string }>>)[key]!.map((entry) => entry.id));
    };
    const tool = async ({ auth }: Staff) => {
      const answer = JSON.parse(await withDbAccessContext(
        dbAccessContextFromAuth(auth), () => auditTool.handler({ limit: 100, hoursBack: 1 }, auth) as Promise<string>,
      )) as { entries: Array<{ id: string }> };
      return f.names(answer.entries.map((entry) => entry.id));
    };
    for (const [caller, expected] of [[f.limited, LIMITED], [f.full, ALL]] as const) {
      expect(await list(caller, '/audit-logs?limit=100', 'entries')).toEqual(expected);
      expect(await list(caller, '/audit-logs/logs?limit=100&skipCount=true', 'data')).toEqual(expected);
      expect(await tool(caller)).toEqual(expected);
      const single: string[] = [];
      for (const id of Object.values(f.ids)) {
        const res = await app.request(`/audit-logs/logs/${id}`, { headers: { Authorization: `Bearer ${caller.token}` } });
        if (res.status === 200) single.push(id);
      }
      expect(f.names(single)).toEqual(expected);
    }
  });

  it('the shared condition gives each kind of partner caller an entry and its correction together', async () => {
    const f = await fixture();
    const matching = async (over: Partial<AuthContext>, of: Staff = f.limited) => f.names((await withSystemDbAccessContext(() => db
      .select({ id: auditLogs.id }).from(auditLogs)
      .where(and(inArray(auditLogs.id, Object.values(f.ids)), auditLogReadCondition({ ...of.auth, ...over } as AuthContext)))))
      .map((row) => row.id));
    expect(await matching({}, f.full)).toEqual(ALL);
    expect(await matching({})).toEqual(LIMITED);
    const ordinaryOnly = ['ordinary', "ordinary'", 'unnamed'];
    expect(await matching({ principal: { kind: 'api_key', apiKeyId: 'k' } } as never)).toEqual(ordinaryOnly);
    expect(await matching({ principal: { kind: 'oauth_grant', grantId: 'g' } } as never)).toEqual(ordinaryOnly);
    expect(await matching({ wispGrant: { grantId: 'g', grantRevisionId: 'r' } } as never)).toEqual(ordinaryOnly);
  });
});
