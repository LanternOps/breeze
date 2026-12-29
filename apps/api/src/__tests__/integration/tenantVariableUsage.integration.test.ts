/**
 * The scripts named before a variable is deleted, against a real Postgres as
 * breeze_app: the token pattern, the bound parameter, and the scope.
 */
import './setup';
import { describe, expect, it } from 'vitest';
import { inArray } from 'drizzle-orm';
import { db, withDbAccessContext, withSystemDbAccessContext, type DbAccessContext } from '../../db';
import { scripts, tenantVariables } from '../../db/schema';
import type { AuthContext } from '../../middleware/auth';
import { listTenantVariableUsage } from '../../services/tenantVariables';
import { createOrganization, createPartner } from './db-utils';

const runDb = it.runIf(!!process.env.DATABASE_URL);

describe('listTenantVariableUsage', () => {
  runDb('finds scripts by token and by a plain or secret parameter, in reach of the variable only', async () => {
    const seeded = await withSystemDbAccessContext(async () => {
      const partner = await createPartner();
      const org = await createOrganization({ partnerId: partner.id });
      const sibling = await createOrganization({ partnerId: partner.id });
      const outsider = await createOrganization({ partnerId: (await createPartner()).id });
      const [orgVariable, partnerVariable, siblingVariable] = await db.insert(tenantVariables).values([
        { orgId: org.id, key: 'site_token', value: 'placeholder', isSecret: true },
        { partnerId: partner.id, key: 'site_token', value: 'placeholder', isSecret: true },
        { orgId: sibling.id, key: 'site_token', value: 'placeholder', isSecret: true },
      ]).returning();
      const script = (name: string, over: Record<string, unknown>) => ({
        name, orgId: org.id, osTypes: ['linux'], language: 'bash' as const, content: 'echo ok', ...over,
      });
      const bound = (source: string, variableKey = 'site_token') =>
        [{ name: 'token', type: 'string', source, variableKey }] as never;
      await db.insert(scripts).values([
        script('a token', { content: 'curl {{var.site_token}}' }),
        script('b plain', { parameters: bound('tenantVariable') }),
        script('c secret', { parameters: bound('tenantSecret') }),
        script('d partner-wide', { orgId: null, partnerId: partner.id, parameters: bound('tenantSecret') }),
        script('x escaped', { content: 'echo ${{var.site_token}}' }),
        script('x longer key', { content: '{{var.site_token_2}}', parameters: bound('tenantSecret', 'site_token_2') }),
        script('x deleted', { content: '{{var.site_token}}', deletedAt: new Date() }),
        script('y sibling', { orgId: sibling.id, content: '{{var.site_token}}' }),
        script('z other partner', { orgId: outsider.id, content: '{{var.site_token}}' }),
      ]);
      return { partner, org, sibling, orgVariable: orgVariable!, partnerVariable: partnerVariable!, siblingVariable: siblingVariable! };
    });
    const orgIds = [seeded.org.id, seeded.sibling.id];
    const context: DbAccessContext = {
      scope: 'partner', orgId: null, accessibleOrgIds: orgIds, accessiblePartnerIds: [seeded.partner.id],
      userId: null, currentPartnerId: seeded.partner.id,
    };
    const auth = {
      scope: 'partner', partnerId: seeded.partner.id, orgId: null, partnerOrgAccess: 'all', accessibleOrgIds: orgIds,
      orgCondition: (column: Parameters<typeof inArray>[0]) => inArray(column, orgIds),
    } as unknown as AuthContext;
    const usage = (id: string) => withDbAccessContext(context, () => listTenantVariableUsage(auth, id));

    const own = await usage(seeded.orgVariable.id);
    expect(own.scripts.map((script) => script.name)).toEqual(['a token', 'b plain', 'c secret', 'd partner-wide']);
    expect(own.totalScripts).toBe(4);
    // A partner-wide variable reaches the scripts of every organization.
    const wide = await usage(seeded.partnerVariable.id);
    expect(wide.scripts.map((script) => script.name))
      .toEqual(['a token', 'b plain', 'c secret', 'd partner-wide', 'y sibling']);

    // A caller without an organization limit sees the same, and nothing of another partner.
    const system = { scope: 'system', partnerId: null, orgId: null, accessibleOrgIds: null, orgCondition: () => undefined } as unknown as AuthContext;
    const all = await withSystemDbAccessContext(() => listTenantVariableUsage(system, seeded.partnerVariable.id));
    expect(all.scripts.map((script) => script.name))
      .toEqual(['a token', 'b plain', 'c secret', 'd partner-wide', 'y sibling']);

    // A partner user with selected organizations: names of the selected ones and the shared ones.
    const selected = [seeded.org.id];
    const selectedAuth = {
      scope: 'partner', partnerId: seeded.partner.id, orgId: null, partnerOrgAccess: 'selected', accessibleOrgIds: selected,
      orgCondition: (column: Parameters<typeof inArray>[0]) => inArray(column, selected),
    } as unknown as AuthContext;
    const asSelected = (id: string) => withDbAccessContext({ ...context, accessibleOrgIds: selected },
      () => listTenantVariableUsage(selectedAuth, id));
    for (const id of [seeded.orgVariable.id, seeded.partnerVariable.id]) {
      const seen = await asSelected(id);
      expect(seen.scripts.map((script) => script.name)).toEqual(['a token', 'b plain', 'c secret', 'd partner-wide']);
      expect(seen.totalScripts).toBe(4);
    }
    await expect(asSelected(seeded.siblingVariable.id)).rejects.toMatchObject({ status: 404 });
  });
});
