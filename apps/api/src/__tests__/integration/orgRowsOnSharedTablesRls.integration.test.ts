/**
 * Rows that name an organization need access to that organization, on the
 * tables whose rows can carry both a partner and an organization.
 *
 * These tables (and the child and link tables that inherit from them) let a
 * row name BOTH `partner_id` and `org_id`. A partner member whose org access is
 * limited to selected organizations, or a partner-scope OAuth client that an
 * organization has blocked, still holds the partner axis. The policy shape
 * proven here is the one the wisp / flow tables already use:
 *
 *   system
 *   OR (org_id IS NOT NULL AND breeze_has_org_access(org_id))
 *   OR (org_id IS NULL     AND breeze_has_partner_access(partner_id))
 *
 * and a link or delivery row additionally needs access to the organization it
 * names.
 *
 * Tables whose policy grants the partner axis alone (no org branch) and whose
 * rows can name an organization get the narrower form of the same rule, so
 * that no caller gains a row it could not reach before:
 *
 *   breeze_has_partner_access(partner_id)
 *   AND (org_id IS NULL OR breeze_has_org_access(org_id))
 *
 * Each principal's DB access context is derived through the real
 * resolvers (computeAccessibleOrgIds, filterBlockedOAuthClientOrgIds), and
 * every command (SELECT / UPDATE / DELETE / INSERT) is probed per fixture row
 * through the production `db` (breeze_app role) inside a rolled-back
 * transaction.
 *
 * Expected reach is computed from the policy rule above, limited to the write
 * commands each table declares (a table with no policy for a command expects
 * no reach for anyone). The system context is checked first: it must reach
 * every fixture row for SELECT and for each declared write, and no row for a
 * write the table does not declare, so a policy that refuses everyone fails
 * here rather than matching an expectation of no reach. `users`,
 * `ticket_form_org_links`, `customer_email_domains`, `huntress_org_mappings` and `ticket_mailbox_connections` are probed as
 * controls that keep their policy: `users` because partner staff of the
 * partner's internal org carry that org_id, form links because a form with no
 * links is visible to every org (ticketFormService applies the org rule to
 * them), the two mapping tables because partner-wide administrators must see
 * and re-point mappings to every organization of the partner, inactive ones
 * included, and mailbox connections because mailbox administration runs in the
 * caller's context and must reach the mailbox of an inactive organization.
 *
 * Set ORG_ROWS_RLS_MATRIX_OUT=<path> to dump the observed outcome of every
 * probe as JSON (used to diff the matrix before and after a policy change).
 */
import './setup';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { db, withDbAccessContext, SYSTEM_DB_ACCESS_CONTEXT, type DbAccessContext } from '../../db';
import { partnerUsers } from '../../db/schema';
import { computeAccessibleOrgIds } from '../../middleware/auth';
import { filterBlockedOAuthClientOrgIds, resolvePartnerAccessibleOrgIds } from '../../middleware/bearerTokenAuth';
import {
  assignUserToOrganization,
  assignUserToPartner,
  createDevice,
  createOrganization,
  createPartner,
  createRole,
  createSite,
  createUser,
} from './db-utils';
import { getTestDb } from './setup';

type Cmd = 'select' | 'update' | 'delete' | 'insert';
type WriteCmd = Exclude<Cmd, 'select'>;
const CMDS: Cmd[] = ['select', 'update', 'delete', 'insert'];
const WRITE_CMDS: WriteCmd[] = ['update', 'delete', 'insert'];
const ALL_WRITES: WriteCmd[] = WRITE_CMDS;

/** Who a fixture row names. `org` is the org label, `partner` the partner label. */
interface Owner {
  org: string | null;
  partner: 'P' | 'Q' | null;
  isSystem?: boolean;
}

interface Principal {
  name: string;
  ctx: DbAccessContext;
}

interface Fixture {
  label: string;
  owner: Owner;
  /** SQL predicate selecting exactly this row (table-qualified columns not needed). */
  key: string;
  /** For link/child rows: the owner of the parent the policy keys on. */
  parent?: Owner;
  /** script_to_tags: the tag's owner (both parents must be reachable). */
  parent2?: Owner;
}

interface TableProbe {
  table: string;
  /** Column set to itself by the UPDATE probe. */
  updateCol: string;
  /** Expression returned by SELECT to identify a row (maps back to a label). */
  keyExpr: string;
  fixtures: Fixture[];
  /** INSERT probes: label → SQL that inserts a fresh row naming that label. */
  inserts: Record<string, string>;
  /**
   * Write commands the table's policies grant at all (read from the
   * migrations): the system context must reach every fixture row for each of
   * these, and none for a write command not listed. `script_versions` has
   * SELECT and INSERT policies only.
   */
  writes: WriteCmd[];
  /** Extra SELECT-only branches the table's SELECT policy carries. */
  selectBranches?: Array<'ownPartnerWide' | 'systemRow' | 'ownOrgLinkOfVisibleParent'>;
  /**
   * How reach is decided:
   *  - direct / link / child: the org-or-partner rule (see the header);
   *  - partnerAndOrg: the partner axis AND, for an org-named row, that org;
   *  - partnerOnly: the partner axis alone (kept as is);
   *  - partnerOrOrg: partner axis OR the named org (`users`, kept as is);
   *  - parentOnly: the parent's owner alone (`ticket_form_org_links`, kept as is).
   */
  rule: 'direct' | 'link' | 'child' | 'partnerAndOrg' | 'partnerOnly' | 'partnerOrOrg' | 'parentOnly';
}

const RLS_VIOLATION = /row-level security/i;
const PRIVILEGE = /permission denied/i;
const ROLLBACK = Symbol('rollback');

function errorText(err: unknown): { code: string; message: string } {
  const e = err as { code?: string; message?: string; cause?: { code?: string; message?: string } };
  const inner = e?.cause ?? e;
  return { code: String(inner?.code ?? e?.code ?? 'unknown'), message: String(inner?.message ?? e?.message ?? '') };
}

/** Run `fn` in a principal's context and roll the transaction back. */
async function probe(ctx: DbAccessContext, fn: () => Promise<number>): Promise<string> {
  let outcome = '';
  try {
    await withDbAccessContext(ctx, async () => {
      const n = await fn();
      outcome = n > 0 ? 'ok' : 'none';
      throw ROLLBACK;
    });
  } catch (err) {
    if (err === ROLLBACK) return outcome;
    const { code, message } = errorText(err);
    if (RLS_VIOLATION.test(message)) return `err:${code}:rls`;
    if (PRIVILEGE.test(message)) return `err:${code}:priv`;
    return `err:${code}:other`;
  }
  return outcome;
}

/** A probe outcome that means the row (or proposed row) passed RLS. */
function reached(cmd: Cmd, outcome: string): boolean {
  if (outcome === 'ok') return true;
  if (outcome === 'none') return false;
  if (outcome.endsWith(':rls') || outcome.endsWith(':priv')) return false;
  // Any other error came after RLS let the statement target the row (an FK or
  // unique violation, a trigger). Only meaningful for writes.
  return cmd !== 'select';
}

async function rowsOf(query: string): Promise<Array<Record<string, unknown>>> {
  const result = await db.execute(sql.raw(query));
  return (result as unknown as { rows?: Array<Record<string, unknown>> }).rows
    ?? (result as unknown as Array<Record<string, unknown>>);
}

async function seedSql(query: string): Promise<void> {
  await getTestDb().execute(sql.raw(query));
}

const q = (v: string) => `'${v.replace(/'/g, "''")}'`;

/** A fixture map lookup that must hit (fails the test loudly otherwise). */
function need<V>(rec: Record<string, V>, key: string): V {
  const v = rec[key];
  if (v === undefined) throw new Error(`fixture lookup missed: ${key}`);
  return v;
}

describe('org-named rows on partner+org tables need org access', () => {
  it('each principal reaches exactly the rows its org and partner access allow', async () => {
    // ------------------------------------------------------------------
    // Tenants
    // ------------------------------------------------------------------
    const P = await createPartner();
    const Q = await createPartner();
    const orgA = await createOrganization({ partnerId: P.id, name: 'Org A' });
    const orgB = await createOrganization({ partnerId: P.id, name: 'Org B' });
    const orgC = await createOrganization({ partnerId: P.id, name: 'Org C' });
    const orgS = await createOrganization({ partnerId: P.id, name: 'Org S', status: 'suspended' });
    const orgT = await createOrganization({ partnerId: P.id, name: 'Org T', status: 'trial' });
    const orgR = await createOrganization({ partnerId: P.id, name: 'Org R', status: 'churned' });
    const orgQA = await createOrganization({ partnerId: Q.id, name: 'Org QA' });
    const orgId: Record<string, string> = { A: orgA.id, B: orgB.id, C: orgC.id, S: orgS.id, T: orgT.id, R: orgR.id, QA: orgQA.id };
    const partnerOf: Record<string, 'P' | 'Q'> = { A: 'P', B: 'P', C: 'P', S: 'P', T: 'P', R: 'P', QA: 'Q' };
    const partnerId: Record<'P' | 'Q', string> = { P: P.id, Q: Q.id };
    const ORGS = ['A', 'B', 'C', 'S', 'T', 'R', 'QA'] as const;

    // ------------------------------------------------------------------
    // Principals (DB contexts built from the real resolvers)
    // ------------------------------------------------------------------
    const partnerRole = await createRole({ scope: 'partner', partnerId: P.id, name: 'Partner staff' });
    const uAll = await createUser({ partnerId: P.id, email: `all-${randomUUID()}@example.test` });
    await assignUserToPartner(uAll.id, P.id, partnerRole.id, 'all');
    const uSel = await createUser({ partnerId: P.id, email: `sel-${randomUUID()}@example.test` });
    await assignUserToPartner(uSel.id, P.id, partnerRole.id, 'selected');
    await getTestDb().update(partnerUsers).set({ orgIds: [orgA.id] }).where(eq(partnerUsers.userId, uSel.id));
    const orgRole = await createRole({ scope: 'organization', orgId: orgA.id, name: 'Org staff' });
    const uOrg = await createUser({ partnerId: P.id, orgId: orgA.id, email: `org-${randomUUID()}@example.test` });
    await assignUserToOrganization(uOrg.id, orgA.id, orgRole.id);
    const partnerRoleQ = await createRole({ scope: 'partner', partnerId: Q.id, name: 'Partner staff Q' });
    const uQ = await createUser({ partnerId: Q.id, email: `q-${randomUUID()}@example.test` });
    await assignUserToPartner(uQ.id, Q.id, partnerRoleQ.id, 'all');
    const clientId = `client-${randomUUID()}`;
    await seedSql(`INSERT INTO oauth_clients (id, metadata) VALUES (${q(clientId)}, '{"client_name":"Org rows client"}'::jsonb)`);
    await seedSql(`INSERT INTO oauth_client_blocks (org_id, client_id) VALUES (${q(orgC.id)}, ${q(clientId)})`);

    const allReach = await computeAccessibleOrgIds('partner', P.id, null, uAll.id);
    const selReach = await computeAccessibleOrgIds('partner', P.id, null, uSel.id);
    const orgReach = await computeAccessibleOrgIds('organization', P.id, orgA.id, uOrg.id);
    const qReach = await computeAccessibleOrgIds('partner', Q.id, null, uQ.id);
    const blockedReach = await filterBlockedOAuthClientOrgIds(
      await resolvePartnerAccessibleOrgIds(P.id, uAll.id),
      clientId,
    );
    // Guard the fixture: the resolvers produced the shapes this test is about.
    expect(new Set(allReach.orgIds)).toEqual(new Set([orgA.id, orgB.id, orgC.id, orgT.id]));
    expect(selReach.orgIds).toEqual([orgA.id]);
    expect(orgReach.orgIds).toEqual([orgA.id]);
    expect(qReach.orgIds).toEqual([orgQA.id]);
    expect(new Set(blockedReach)).toEqual(new Set([orgA.id, orgB.id, orgT.id]));

    const partnerCtx = (orgs: string[], userId: string | null, partner: string = P.id): DbAccessContext => ({
      scope: 'partner', orgId: null, accessibleOrgIds: orgs, accessiblePartnerIds: [partner], userId, currentPartnerId: partner,
    });
    const principals: Principal[] = [
      { name: 'system', ctx: SYSTEM_DB_ACCESS_CONTEXT },
      { name: 'partnerAllOrgs', ctx: partnerCtx(allReach.orgIds!, uAll.id) },
      { name: 'partnerSelectedOrg', ctx: partnerCtx(selReach.orgIds!, uSel.id) },
      {
        name: 'orgUser',
        ctx: { scope: 'organization', orgId: orgA.id, accessibleOrgIds: orgReach.orgIds!, accessiblePartnerIds: [], userId: uOrg.id, currentPartnerId: P.id },
      },
      // Partner service principal / partner API key: every org, no user id.
      { name: 'partnerApiKey', ctx: partnerCtx(allReach.orgIds!, null) },
      { name: 'oauthClientBlockedByOrgC', ctx: partnerCtx(blockedReach, uAll.id) },
      // Ordinary org API key: its one org, no partner axis (apiKeyAuth).
      {
        name: 'orgApiKey',
        ctx: { scope: 'organization', orgId: orgA.id, accessibleOrgIds: [orgA.id], accessiblePartnerIds: [], userId: null, currentPartnerId: P.id },
      },
      // MCP-provisioning org key: its one org plus the owner's partner
      // (apiKeyAuth gives the partner axis to keys of that source only).
      {
        name: 'mcpProvisioningOrgKey',
        ctx: { scope: 'organization', orgId: orgA.id, accessibleOrgIds: [orgA.id], accessiblePartnerIds: [P.id], userId: null, currentPartnerId: P.id },
      },
      // A member of another partner, with all of that partner's orgs.
      { name: 'otherPartnerMember', ctx: partnerCtx(qReach.orgIds!, uQ.id, Q.id) },
      // Background job context of the partner with no org list (the shape the
      // ticket import run ledger and the Pax8 order services open).
      { name: 'partnerJobNoOrgs', ctx: partnerCtx([], null) },
    ];

    // ------------------------------------------------------------------
    // Shared parents
    // ------------------------------------------------------------------
    const deviceOf: Record<string, string> = {};
    const keyOf: Record<string, string> = {};
    for (const o of ORGS) {
      const site = await createSite({ orgId: need(orgId, o) });
      deviceOf[o] = (await createDevice({ orgId: need(orgId, o), siteId: site.id })).id;
      keyOf[o] = randomUUID();
      await seedSql(`INSERT INTO enrollment_keys (id, org_id, name, key) VALUES (${q(need(keyOf, o))}, ${q(need(orgId, o))}, 'k', ${q(`key-${randomUUID()}`)})`);
    }
    const permId = randomUUID();
    const permId2 = randomUUID();
    await seedSql(`INSERT INTO permissions (id, resource, action, description) VALUES
      (${q(permId)}, ${q(`orgrows-${permId}`)}, 'read', 't'), (${q(permId2)}, ${q(`orgrows-${permId2}`)}, 'read', 't')`);

    const policyOf: Record<'P' | 'Q', string> = { P: randomUUID(), Q: randomUUID() };
    for (const p of ['P', 'Q'] as const) {
      await seedSql(`INSERT INTO software_policies (id, partner_id, name, mode, rules) VALUES (${q(need(policyOf, p))}, ${q(need(partnerId, p))}, 'sp', 'allowlist', '{"software":[]}'::jsonb)`);
    }

    const tables: TableProbe[] = [];
    const ownerP: Owner = { org: null, partner: 'P' };
    const ownerQ: Owner = { org: null, partner: 'Q' };
    const ownerOrg = (o: string): Owner => ({ org: o, partner: need(partnerOf, o) });

    // deployment_invites: org_id and partner_id are both NOT NULL.
    {
      const fixtures: Fixture[] = [];
      for (const o of ORGS) {
        const id = randomUUID();
        await seedSql(`INSERT INTO deployment_invites (id, partner_id, org_id, enrollment_key_id, invited_email)
          VALUES (${q(id)}, ${q(need(partnerId, need(partnerOf, o)))}, ${q(need(orgId, o))}, ${q(need(keyOf, o))}, ${q(`${o}-${id}@example.test`)})`);
        fixtures.push({ label: o, owner: ownerOrg(o), key: `id = ${q(id)}` });
      }
      const inserts: Record<string, string> = {};
      for (const o of ORGS) {
        inserts[o] = `INSERT INTO deployment_invites (partner_id, org_id, enrollment_key_id, invited_email)
          VALUES (${q(need(partnerId, need(partnerOf, o)))}, ${q(need(orgId, o))}, ${q(need(keyOf, o))}, ${q(`new-${randomUUID()}@example.test`)})`;
      }
      tables.push({ table: 'deployment_invites', updateCol: 'invited_email', keyExpr: 'id::text', fixtures, inserts, writes: ALL_WRITES, rule: 'direct' });
    }

    // roles (+ role_permissions). Org roles carry the partner too (the shape the
    // policy must handle), plus one org-only role and the global system role.
    {
      const fixtures: Fixture[] = [];
      const children: Fixture[] = [];
      const roleIdOf: Record<string, string> = {};
      const add = async (label: string, owner: Owner, scope: 'partner' | 'organization', isSystem = false) => {
        const id = randomUUID();
        roleIdOf[label] = id;
        const pid = owner.partner ? q(need(partnerId, owner.partner)) : 'NULL';
        const oid = owner.org ? q(need(orgId, owner.org)) : 'NULL';
        await seedSql(`INSERT INTO roles (id, partner_id, org_id, scope, name, is_system)
          VALUES (${q(id)}, ${pid}, ${oid}, ${q(scope)}, ${q(`role-${label}-${id}`)}, ${isSystem})`);
        await seedSql(`INSERT INTO role_permissions (role_id, permission_id) VALUES (${q(id)}, ${q(permId)})`);
        fixtures.push({ label, owner, key: `id = ${q(id)}` });
        children.push({ label, owner: { org: null, partner: null }, parent: owner, key: `role_id = ${q(id)} AND permission_id = ${q(permId)}` });
      };
      await add('P', ownerP, 'partner');
      for (const o of ORGS) await add(o, ownerOrg(o), 'organization');
      await add('A-orgonly', { org: 'A', partner: null }, 'organization');
      await add('Q', ownerQ, 'partner');
      await add('sys', { org: null, partner: null, isSystem: true }, 'partner', true);

      const roleInserts: Record<string, string> = {};
      const rpInserts: Record<string, string> = {};
      for (const f of fixtures) {
        const pid = f.owner.partner ? q(need(partnerId, f.owner.partner)) : 'NULL';
        const oid = f.owner.org ? q(need(orgId, f.owner.org)) : 'NULL';
        roleInserts[f.label] = `INSERT INTO roles (partner_id, org_id, scope, name, is_system)
          VALUES (${pid}, ${oid}, ${f.owner.org ? "'organization'" : "'partner'"}, ${q(`new-${randomUUID()}`)}, ${f.owner.isSystem ? 'true' : 'false'})`;
        rpInserts[f.label] = `INSERT INTO role_permissions (role_id, permission_id) VALUES (${q(need(roleIdOf, f.label))}, ${q(permId2)})`;
      }
      tables.push({ table: 'roles', updateCol: 'name', keyExpr: 'id::text', fixtures, inserts: roleInserts, selectBranches: ['systemRow'], writes: ALL_WRITES, rule: 'direct' });
      tables.push({ table: 'role_permissions', updateCol: 'permission_id', keyExpr: "role_id::text || ':' || permission_id::text", fixtures: children, inserts: rpInserts, selectBranches: ['systemRow'], writes: ALL_WRITES, rule: 'child' });
    }

    // scripts, script_versions, script_categories, script_tags, script_to_tags.
    {
      const scriptFx: Fixture[] = [];
      const versionFx: Fixture[] = [];
      const catFx: Fixture[] = [];
      const tagFx: Fixture[] = [];
      const linkFx: Fixture[] = [];
      const scriptIdOf: Record<string, string> = {};
      const tagIdOf: Record<string, string> = {};
      const owners: Array<[string, Owner]> = [
        ['P', ownerP], ...ORGS.map((o) => [o, ownerOrg(o)] as [string, Owner]), ['Q', ownerQ],
      ];
      for (const [label, owner] of [...owners, ['sys', { org: null, partner: null, isSystem: true }] as [string, Owner]]) {
        const id = randomUUID();
        scriptIdOf[label] = id;
        const pid = owner.partner ? q(need(partnerId, owner.partner)) : 'NULL';
        const oid = owner.org ? q(need(orgId, owner.org)) : 'NULL';
        const content = `echo ${label}`;
        await seedSql(`INSERT INTO scripts (id, partner_id, org_id, name, os_types, language, content, is_system)
          VALUES (${q(id)}, ${pid}, ${oid}, ${q(`script-${label}-${id}`)}, ARRAY['windows'], 'powershell', ${q(content)}, ${owner.isSystem ? 'true' : 'false'})`);
        const digest = createHash('sha256').update(content).digest('hex');
        await seedSql(`INSERT INTO script_versions (script_id, version, content, language, timeout_seconds, run_as, content_digest)
          VALUES (${q(id)}, 1, ${q(content)}, 'powershell', 300, 'system', ${q(digest)})`);
        scriptFx.push({ label, owner, key: `id = ${q(id)}` });
        versionFx.push({ label, owner: { org: null, partner: null }, parent: owner, key: `script_id = ${q(id)} AND version = 1` });
      }
      for (const [label, owner] of owners) {
        const pid = owner.partner ? q(need(partnerId, owner.partner)) : 'NULL';
        const oid = owner.org ? q(need(orgId, owner.org)) : 'NULL';
        const catId = randomUUID();
        await seedSql(`INSERT INTO script_categories (id, partner_id, org_id, name) VALUES (${q(catId)}, ${pid}, ${oid}, ${q(`cat-${label}-${catId}`)})`);
        catFx.push({ label, owner, key: `id = ${q(catId)}` });
        const tagId = randomUUID();
        tagIdOf[label] = tagId;
        await seedSql(`INSERT INTO script_tags (id, partner_id, org_id, name) VALUES (${q(tagId)}, ${pid}, ${oid}, ${q(`tag-${label}-${tagId}`)})`);
        tagFx.push({ label, owner, key: `id = ${q(tagId)}` });
        await seedSql(`INSERT INTO script_to_tags (script_id, tag_id) VALUES (${q(need(scriptIdOf, label))}, ${q(tagId)})`);
        linkFx.push({ label, owner: { org: null, partner: null }, parent: owner, parent2: owner, key: `script_id = ${q(need(scriptIdOf, label))} AND tag_id = ${q(tagId)}` });
      }
      const ownerCols = (owner: Owner) => [owner.partner ? q(need(partnerId, owner.partner)) : 'NULL', owner.org ? q(need(orgId, owner.org)) : 'NULL'];
      const scriptInserts: Record<string, string> = {};
      const versionInserts: Record<string, string> = {};
      const catInserts: Record<string, string> = {};
      const tagInserts: Record<string, string> = {};
      const linkInserts: Record<string, string> = {};
      for (const f of scriptFx) {
        const [pid, oid] = ownerCols(f.owner);
        scriptInserts[f.label] = `INSERT INTO scripts (partner_id, org_id, name, os_types, language, content, is_system)
          VALUES (${pid}, ${oid}, ${q(`new-${randomUUID()}`)}, ARRAY['windows'], 'powershell', 'echo n', ${f.owner.isSystem ? 'true' : 'false'})`;
        const digest = createHash('sha256').update('echo v2').digest('hex');
        versionInserts[f.label] = `INSERT INTO script_versions (script_id, version, content, language, timeout_seconds, run_as, content_digest)
          VALUES (${q(need(scriptIdOf, f.label))}, 2, 'echo v2', 'powershell', 300, 'system', ${q(digest)})`;
      }
      for (const [label, owner] of owners) {
        const [pid, oid] = ownerCols(owner);
        catInserts[label] = `INSERT INTO script_categories (partner_id, org_id, name) VALUES (${pid}, ${oid}, ${q(`new-${randomUUID()}`)})`;
        tagInserts[label] = `INSERT INTO script_tags (partner_id, org_id, name) VALUES (${pid}, ${oid}, ${q(`new-${randomUUID()}`)})`;
        // Pair the label's script with the partner-wide tag P: the link needs
        // both the script and the tag, so this probes the script side.
        linkInserts[label] = `INSERT INTO script_to_tags (script_id, tag_id) VALUES (${q(need(scriptIdOf, label))}, ${q(need(tagIdOf, 'P'))})`;
      }
      const catalog: TableProbe['selectBranches'] = ['ownPartnerWide'];
      tables.push({ table: 'scripts', updateCol: 'name', keyExpr: 'id::text', fixtures: scriptFx, inserts: scriptInserts, selectBranches: ['ownPartnerWide', 'systemRow'], writes: ALL_WRITES, rule: 'direct' });
      tables.push({ table: 'script_versions', updateCol: 'content', keyExpr: "script_id::text || ':' || version::text", fixtures: versionFx, inserts: versionInserts, selectBranches: ['ownPartnerWide', 'systemRow'], writes: ['insert'], rule: 'child' });
      tables.push({ table: 'script_categories', updateCol: 'name', keyExpr: 'id::text', fixtures: catFx, inserts: catInserts, selectBranches: catalog, writes: ALL_WRITES, rule: 'direct' });
      tables.push({ table: 'script_tags', updateCol: 'name', keyExpr: 'id::text', fixtures: tagFx, inserts: tagInserts, selectBranches: catalog, writes: ALL_WRITES, rule: 'direct' });
      // Insert probes pair each script with tag P, so parent2 for inserts is P.
      tables.push({ table: 'script_to_tags', updateCol: 'tag_id', keyExpr: "script_id::text || ':' || tag_id::text", fixtures: linkFx, inserts: linkInserts, selectBranches: catalog, writes: ALL_WRITES, rule: 'child' });
    }

    // software_remediation_requests and software_policy_audit.
    {
      const srrFx: Fixture[] = [];
      const auditFx: Fixture[] = [];
      const srrInserts: Record<string, string> = {};
      const auditInserts: Record<string, string> = {};
      const srrRow = (owner: Owner, device: string, policy: string) =>
        `(${owner.partner ? q(need(partnerId, owner.partner)) : 'NULL'}, ${owner.org ? q(need(orgId, owner.org)) : 'NULL'}, ${q(policy)}, ${q(device)}, now() + interval '1 day')`;
      const owners: Array<[string, Owner, string, 'P' | 'Q']> = [
        ['P', ownerP, need(deviceOf, 'A'), 'P'],
        ...ORGS.map((o) => [o, ownerOrg(o), need(deviceOf, o), need(partnerOf, o)] as [string, Owner, string, 'P' | 'Q']),
        ['A-orgonly', { org: 'A', partner: null }, need(deviceOf, 'A'), 'P'],
      ];
      for (const [label, owner, device, pol] of owners) {
        const id = randomUUID();
        const pidLit = owner.partner ? `${q(need(partnerId, owner.partner))}::uuid` : 'NULL::uuid';
        const oidLit = owner.org ? `${q(need(orgId, owner.org))}::uuid` : 'NULL::uuid';
        await seedSql(`INSERT INTO software_remediation_requests (id, partner_id, org_id, policy_id, device_id, expires_at)
          VALUES (${q(id)}, ${pidLit}, ${oidLit}, ${q(need(policyOf, pol))}, ${q(device)}, now() + interval '1 day')`);
        srrFx.push({ label, owner, key: `id = ${q(id)}` });
        srrInserts[label] = `INSERT INTO software_remediation_requests (partner_id, org_id, policy_id, device_id, expires_at) VALUES ${srrRow(owner, device, need(policyOf, pol))}`;
        const auditId = randomUUID();
        const pid = owner.partner ? q(need(partnerId, owner.partner)) : 'NULL';
        const oid = owner.org ? q(need(orgId, owner.org)) : 'NULL';
        await seedSql(`INSERT INTO software_policy_audit (id, partner_id, org_id, policy_id, action, actor)
          VALUES (${q(auditId)}, ${pid}, ${oid}, ${q(need(policyOf, pol))}, 'probe', 'system')`);
        auditFx.push({ label, owner, key: `id = ${q(auditId)}` });
        auditInserts[label] = `INSERT INTO software_policy_audit (partner_id, org_id, policy_id, action, actor) VALUES (${pid}, ${oid}, ${q(need(policyOf, pol))}, 'probe', 'system')`;
      }
      tables.push({ table: 'software_remediation_requests', updateCol: 'expires_at', keyExpr: 'id::text', fixtures: srrFx, inserts: srrInserts, writes: ALL_WRITES, rule: 'direct' });
      tables.push({ table: 'software_policy_audit', updateCol: 'action', keyExpr: 'id::text', fixtures: auditFx, inserts: auditInserts, writes: ALL_WRITES, rule: 'direct' });
    }

    // ticket_routing_rule_org_links (and the ticket_form_org_links control):
    // links of a partner-wide parent name an organization each.
    for (const spec of [
      { table: 'ticket_form_org_links', parentTable: 'ticket_forms', fk: 'form_id', extraCols: '', extraVals: '' },
      { table: 'ticket_routing_rule_org_links', parentTable: 'ticket_routing_rules', fk: 'rule_id', extraCols: ', org_scoped', extraVals: ', true' },
    ]) {
      const parentOf: Record<'P' | 'Q', string> = { P: randomUUID(), Q: randomUUID() };
      const emptyParentOf: Record<'P' | 'Q', string> = { P: randomUUID(), Q: randomUUID() };
      for (const p of ['P', 'Q'] as const) {
        for (const id of [parentOf[p], emptyParentOf[p]]) {
          await seedSql(`INSERT INTO ${spec.parentTable} (id, partner_id, name${spec.extraCols}) VALUES (${q(id)}, ${q(need(partnerId, p))}, ${q(`parent-${id}`)}${spec.extraVals})`);
        }
      }
      const fixtures: Fixture[] = [];
      const inserts: Record<string, string> = {};
      for (const o of ORGS) {
        const p = need(partnerOf, o);
        const id = randomUUID();
        await seedSql(`INSERT INTO ${spec.table} (id, ${spec.fk}, org_id) VALUES (${q(id)}, ${q(parentOf[p])}, ${q(need(orgId, o))})`);
        fixtures.push({ label: o, owner: { org: o, partner: null }, parent: { org: null, partner: p }, key: `id = ${q(id)}` });
        inserts[o] = `INSERT INTO ${spec.table} (${spec.fk}, org_id) VALUES (${q(emptyParentOf[p])}, ${q(need(orgId, o))})`;
      }
      tables.push({
        table: spec.table, updateCol: 'org_id', keyExpr: 'id::text', fixtures, inserts, writes: ALL_WRITES,
        // Form links keep their policy (a form with no links is visible to every
        // org; the form service applies the org rule). Probed as a control.
        rule: spec.table === 'ticket_form_org_links' ? 'parentOnly' : 'link',
        // ticket_routing_rule_org_links also has a SELECT-only policy: the
        // caller's own org's link of a rule the caller can see.
        selectBranches: spec.table === 'ticket_routing_rule_org_links' ? ['ownOrgLinkOfVisibleParent'] : undefined,
      });
    }

    // webhook_deliveries: deliveries of a partner-wide webhook name the org of
    // the event; a test delivery names none.
    {
      const whP = randomUUID();
      const whA = randomUUID();
      const whQ = randomUUID();
      await seedSql(`INSERT INTO webhooks (id, partner_id, name, url) VALUES (${q(whP)}, ${q(P.id)}, 'wp', 'https://example.test/p'), (${q(whQ)}, ${q(Q.id)}, 'wq', 'https://example.test/q')`);
      await seedSql(`INSERT INTO webhooks (id, org_id, name, url) VALUES (${q(whA)}, ${q(orgA.id)}, 'wa', 'https://example.test/a')`);
      const fixtures: Fixture[] = [];
      const inserts: Record<string, string> = {};
      const delivery = (webhook: string, org: string | null, eventId: string) =>
        `INSERT INTO webhook_deliveries (webhook_id, org_id, event_type, event_id, payload) VALUES (${q(webhook)}, ${org ? q(need(orgId, org)) : 'NULL'}, 'device.online', ${q(eventId)}, '{}'::jsonb)`;
      const add = async (label: string, webhook: string, parent: Owner, org: string | null, eventId: string) => {
        await seedSql(delivery(webhook, org, eventId));
        fixtures.push({ label, owner: { org, partner: null }, parent, key: `event_id = ${q(eventId)}` });
        inserts[label] = delivery(webhook, org, `${eventId}-new`);
      };
      for (const o of ORGS) {
        await add(o, need(partnerOf, o) === 'P' ? whP : whQ, { org: null, partner: need(partnerOf, o) }, o, `evt-${o}-${randomUUID()}`);
      }
      await add('P-test', whP, ownerP, null, `test-${randomUUID()}`);
      await add('A-orgwebhook', whA, ownerOrg('A'), 'A', `evt-wa-${randomUUID()}`);
      tables.push({ table: 'webhook_deliveries', updateCol: 'event_type', keyExpr: 'event_id', fixtures, inserts, writes: ALL_WRITES, rule: 'link' });
    }

    // ------------------------------------------------------------------
    // Tables whose policy grants the partner axis alone
    // ------------------------------------------------------------------
    // ticket_mailbox_connections (kept on the partner axis alone): an M365
    // connection names no org; a Gmail connection names the org its mailbox
    // belongs to. Mailbox administration runs in the caller's context, and a
    // partner-wide administrator must still list and disable the mailbox of an
    // org that is no longer active, which is outside its org list.
    {
      const fixtures: Fixture[] = [];
      const inserts: Record<string, string> = {};
      const row = (owner: Owner, address: string) => owner.org
        ? `INSERT INTO ticket_mailbox_connections (partner_id, org_id, provider, mailbox_address) VALUES (${q(need(partnerId, owner.partner!))}, ${q(need(orgId, owner.org))}, 'gmail', ${q(address)})`
        : `INSERT INTO ticket_mailbox_connections (partner_id, provider, mailbox_address) VALUES (${q(need(partnerId, owner.partner!))}, 'm365', ${q(address)})`;
      const add = async (label: string, owner: Owner) => {
        const address = `mb-${label}-${randomUUID()}@example.test`;
        await seedSql(row(owner, address));
        fixtures.push({ label, owner, key: `mailbox_address = ${q(address)}` });
        inserts[label] = row(owner, `mb-new-${label}-${randomUUID()}@example.test`);
      };
      await add('P', ownerP);
      await add('Q', ownerQ);
      for (const o of ORGS) await add(o, ownerOrg(o));
      tables.push({ table: 'ticket_mailbox_connections', updateCol: 'mailbox_address', keyExpr: 'mailbox_address', fixtures, inserts, writes: ALL_WRITES, rule: 'partnerOnly' });
    }

    // wisp_thread_sessions: a partner-wide thread's link to an org's AI session.
    {
      const grantorOf: Record<'P' | 'Q', string> = { P: uAll.id, Q: uQ.id };
      const threadOf: Record<'P' | 'Q', string> = { P: randomUUID(), Q: randomUUID() };
      for (const p of ['P', 'Q'] as const) {
        const grant = randomUUID();
        await seedSql(`INSERT INTO wisp_grants (id, partner_id, grantor_user_id, status, expires_at)
          VALUES (${q(grant)}, ${q(need(partnerId, p))}, ${q(need(grantorOf, p))}, 'active', now() + interval '30 days')`);
        await seedSql(`INSERT INTO wisp_threads (id, grant_id, partner_id) VALUES (${q(need(threadOf, p))}, ${q(grant)}, ${q(need(partnerId, p))})`);
      }
      const session = async (o: string) => {
        const id = randomUUID();
        await seedSql(`INSERT INTO ai_sessions (id, org_id, user_id, model) VALUES (${q(id)}, ${q(need(orgId, o))}, ${q(need(grantorOf, need(partnerOf, o)))}, 'test-model')`);
        return id;
      };
      const fixtures: Fixture[] = [];
      const inserts: Record<string, string> = {};
      const link = (o: string, sessionId: string) => `INSERT INTO wisp_thread_sessions (thread_id, session_id, partner_id, org_id)
        VALUES (${q(need(threadOf, need(partnerOf, o)))}, ${q(sessionId)}, ${q(need(partnerId, need(partnerOf, o)))}, ${q(need(orgId, o))})`;
      for (const o of ORGS) {
        const s = await session(o);
        await seedSql(link(o, s));
        fixtures.push({ label: o, owner: ownerOrg(o), key: `session_id = ${q(s)}` });
        inserts[o] = link(o, await session(o));
      }
      tables.push({ table: 'wisp_thread_sessions', updateCol: 'attached_at', keyExpr: 'session_id::text', fixtures, inserts, writes: ALL_WRITES, rule: 'partnerAndOrg' });
    }

    // legacy_labour_pricing_archive: a category row names no org; an org
    // ticket-settings row names its org.
    {
      const fixtures: Fixture[] = [];
      const inserts: Record<string, string> = {};
      const row = (owner: Owner, sourceId: string) => owner.org
        ? `INSERT INTO legacy_labour_pricing_archive (partner_id, org_id, source_table, source_id, source_name) VALUES (${q(need(partnerId, owner.partner!))}, ${q(need(orgId, owner.org))}, 'org_ticket_settings', ${q(sourceId)}, 'n')`
        : `INSERT INTO legacy_labour_pricing_archive (partner_id, source_table, source_id, source_name) VALUES (${q(need(partnerId, owner.partner!))}, 'ticket_categories', ${q(sourceId)}, 'n')`;
      const add = async (label: string, owner: Owner) => {
        const sourceId = randomUUID();
        await seedSql(row(owner, sourceId));
        fixtures.push({ label, owner, key: `source_id = ${q(sourceId)}` });
        inserts[label] = row(owner, randomUUID());
      };
      await add('P', ownerP);
      await add('Q', ownerQ);
      for (const o of ORGS) await add(o, ownerOrg(o));
      tables.push({ table: 'legacy_labour_pricing_archive', updateCol: 'source_name', keyExpr: 'source_id::text', fixtures, inserts, writes: ALL_WRITES, rule: 'partnerAndOrg' });
    }

    // ai_model_registry_legacy_archive: partner-level and org-level source rows.
    {
      const fixtures: Fixture[] = [];
      const inserts: Record<string, string> = {};
      const row = (owner: Owner, sourceId: string) => `INSERT INTO ai_model_registry_legacy_archive (partner_id, org_id, source_table, source_id, source_column, value, had_cutover)
        VALUES (${q(need(partnerId, owner.partner!))}, ${owner.org ? q(need(orgId, owner.org)) : 'NULL'}, ${owner.org ? "'client_ai_org_policies'" : "'partner_llm_configs'"}, ${q(sourceId)}, 'model', '{}'::jsonb, false)`;
      const add = async (label: string, owner: Owner) => {
        const sourceId = randomUUID();
        await seedSql(row(owner, sourceId));
        fixtures.push({ label, owner, key: `source_id = ${q(sourceId)}` });
        inserts[label] = row(owner, randomUUID());
      };
      await add('P', ownerP);
      await add('Q', ownerQ);
      for (const o of ORGS) await add(o, ownerOrg(o));
      tables.push({ table: 'ai_model_registry_legacy_archive', updateCol: 'source_column', keyExpr: 'source_id::text', fixtures, inserts, writes: ALL_WRITES, rule: 'partnerAndOrg' });
    }

    // Controls kept on the partner axis alone: domain and vendor mappings,
    // which partner-wide administrators manage for every org of the partner.
    {
      const fixtures: Fixture[] = [];
      const inserts: Record<string, string> = {};
      const row = (o: string, domain: string) => `INSERT INTO customer_email_domains (partner_id, org_id, domain) VALUES (${q(need(partnerId, need(partnerOf, o)))}, ${q(need(orgId, o))}, ${q(domain)})`;
      for (const o of ORGS) {
        const domain = `d-${o.toLowerCase()}-${randomUUID()}.example.test`;
        await seedSql(row(o, domain));
        fixtures.push({ label: o, owner: ownerOrg(o), key: `domain = ${q(domain)}` });
        inserts[o] = row(o, `n-${o.toLowerCase()}-${randomUUID()}.example.test`);
      }
      tables.push({ table: 'customer_email_domains', updateCol: 'domain', keyExpr: 'domain', fixtures, inserts, writes: ALL_WRITES, rule: 'partnerOnly' });
    }
    {
      const integrationOf: Record<'P' | 'Q', string> = { P: randomUUID(), Q: randomUUID() };
      for (const p of ['P', 'Q'] as const) {
        await seedSql(`INSERT INTO huntress_integrations (id, partner_id, name) VALUES (${q(need(integrationOf, p))}, ${q(need(partnerId, p))}, 'h')`);
      }
      const fixtures: Fixture[] = [];
      const inserts: Record<string, string> = {};
      const row = (owner: Owner, vendorId: string) => `INSERT INTO huntress_org_mappings (integration_id, partner_id, huntress_org_id, org_id)
        VALUES (${q(need(integrationOf, owner.partner!))}, ${q(need(partnerId, owner.partner!))}, ${q(vendorId)}, ${owner.org ? q(need(orgId, owner.org)) : 'NULL'})`;
      const add = async (label: string, owner: Owner) => {
        const vendorId = `h-${label}-${randomUUID()}`;
        await seedSql(row(owner, vendorId));
        fixtures.push({ label, owner, key: `huntress_org_id = ${q(vendorId)}` });
        inserts[label] = row(owner, `h-new-${label}-${randomUUID()}`);
      };
      await add('P', ownerP);
      for (const o of ORGS) await add(o, ownerOrg(o));
      tables.push({ table: 'huntress_org_mappings', updateCol: 'huntress_org_name', keyExpr: 'huntress_org_id', fixtures, inserts, writes: ALL_WRITES, rule: 'partnerOnly' });
    }

    // users: unchanged control (org users carry the partner; partner staff have no org).
    {
      const fixtures: Fixture[] = [];
      const inserts: Record<string, string> = {};
      const add = async (label: string, owner: Owner) => {
        const u = await createUser({ partnerId: need(partnerId, owner.partner!), orgId: owner.org ? need(orgId, owner.org) : null, email: `u-${label}-${randomUUID()}@example.test` });
        fixtures.push({ label, owner, key: `id = ${q(u.id)}` });
        inserts[label] = `INSERT INTO users (partner_id, org_id, email, name) VALUES (${q(need(partnerId, owner.partner!))}, ${owner.org ? q(need(orgId, owner.org)) : 'NULL'}, ${q(`n-${randomUUID()}@example.test`)}, 'n')`;
      };
      await add('P', ownerP);
      for (const o of ORGS) await add(o, ownerOrg(o));
      tables.push({ table: 'users', updateCol: 'name', keyExpr: 'id::text', fixtures, inserts, writes: ALL_WRITES, rule: 'partnerOrOrg' });
    }

    // ------------------------------------------------------------------
    // Probe every table × principal × command × row
    // ------------------------------------------------------------------
    const observed: Record<string, string> = {};
    for (const t of tables) {
      for (const pr of principals) {
        // SELECT: one statement over every fixture row.
        let selected = new Set<string>();
        const selOutcome = await probe(pr.ctx, async () => {
          const rows = await rowsOf(`SELECT ${t.keyExpr} AS k FROM ${t.table} WHERE ${t.fixtures.map((f) => `(${f.key})`).join(' OR ')}`);
          selected = new Set(rows.map((r) => String(r.k)));
          return rows.length;
        });
        for (const f of t.fixtures) {
          let k = '';
          await probe(SYSTEM_DB_ACCESS_CONTEXT, async () => {
            const rows = await rowsOf(`SELECT ${t.keyExpr} AS k FROM ${t.table} WHERE ${f.key}`);
            k = String(rows[0]?.k ?? '');
            return rows.length;
          });
          observed[`${t.table}|${pr.name}|select|${f.label}`] = selOutcome.startsWith('err')
            ? selOutcome
            : (selected.has(k) ? 'ok' : 'none');
          observed[`${t.table}|${pr.name}|update|${f.label}`] = await probe(pr.ctx, async () =>
            (await rowsOf(`UPDATE ${t.table} SET ${t.updateCol} = ${t.updateCol} WHERE ${f.key} RETURNING 1 AS one`)).length);
          observed[`${t.table}|${pr.name}|delete|${f.label}`] = await probe(pr.ctx, async () =>
            (await rowsOf(`DELETE FROM ${t.table} WHERE ${f.key} RETURNING 1 AS one`)).length);
        }
        for (const [label, stmt] of Object.entries(t.inserts)) {
          observed[`${t.table}|${pr.name}|insert|${label}`] = await probe(pr.ctx, async () => {
            await rowsOf(stmt);
            return 1;
          });
        }
      }
    }

    if (process.env.ORG_ROWS_RLS_MATRIX_OUT) {
      writeFileSync(process.env.ORG_ROWS_RLS_MATRIX_OUT, JSON.stringify(observed, Object.keys(observed).sort(), 2));
      // Who each fixture row names and which orgs each principal holds, so a
      // before/after diff can classify every changed outcome.
      const labelOf = new Map(Object.entries(orgId).map(([label, id]) => [id, label]));
      writeFileSync(`${process.env.ORG_ROWS_RLS_MATRIX_OUT}.meta.json`, JSON.stringify({
        principals: Object.fromEntries(principals.map((pr) => [pr.name, {
          system: pr.ctx.scope === 'system',
          orgs: (pr.ctx.accessibleOrgIds ?? []).map((id) => labelOf.get(id)),
        }])),
        rows: Object.fromEntries(tables.flatMap((t) => [
          ...t.fixtures.map((f) => [`${t.table}|${f.label}`, { org: f.owner.org }]),
        ])),
      }, null, 2));
    }

    // ------------------------------------------------------------------
    // Expected reach
    // ------------------------------------------------------------------
    const orgIdToLabel = new Map(Object.entries(orgId).map(([label, id]) => [id, label]));
    const reachOf = (pr: Principal) => {
      const system = pr.ctx.scope === 'system';
      const orgs = new Set((pr.ctx.accessibleOrgIds ?? []).map((id) => orgIdToLabel.get(id)!));
      const partners = new Set((pr.ctx.accessiblePartnerIds ?? []).map((id) => (id === P.id ? 'P' : id === Q.id ? 'Q' : '?')));
      const currentPartner = pr.ctx.currentPartnerId === P.id ? 'P' : pr.ctx.currentPartnerId === Q.id ? 'Q' : null;
      return { system, orgs, partners, currentPartner };
    };
    const ownerWritable = (r: ReturnType<typeof reachOf>, o: Owner): boolean => {
      if (r.system) return true;
      if (o.org) return r.orgs.has(o.org);
      return o.partner !== null && r.partners.has(o.partner);
    };
    const ownerReadable = (r: ReturnType<typeof reachOf>, o: Owner, t: TableProbe): boolean => {
      if (ownerWritable(r, o)) return true;
      if (t.selectBranches?.includes('systemRow') && o.isSystem) return true;
      if (t.selectBranches?.includes('ownPartnerWide') && !o.org && o.partner !== null && o.partner === r.currentPartner) return true;
      return false;
    };

    // The system context reaches every fixture row on every table, and every
    // row for each write the table declares (and none for a write it does
    // not). Checked before the matrix: a policy that refuses everyone, system
    // included, would otherwise read as "no reach expected, none observed".
    const systemGaps: string[] = [];
    for (const t of tables) {
      for (const f of t.fixtures) {
        const outcome = observed[`${t.table}|system|select|${f.label}`] ?? 'missing';
        if (outcome !== 'ok') systemGaps.push(`${t.table} system select ${f.label}: expected ok, got ${outcome}`);
      }
      for (const cmd of WRITE_CMDS) {
        const declared = t.writes.includes(cmd);
        const labels = cmd === 'insert' ? Object.keys(t.inserts) : t.fixtures.map((f) => f.label);
        for (const label of labels) {
          const outcome = observed[`${t.table}|system|${cmd}|${label}`] ?? 'missing';
          if (reached(cmd, outcome) !== declared) {
            systemGaps.push(`${t.table} system ${cmd} ${label}: declared ${declared ? 'reach' : 'no reach'}, got ${outcome}`);
          }
        }
      }
    }
    expect(systemGaps).toEqual([]);

    const failures: string[] = [];
    for (const t of tables) {
      for (const pr of principals) {
        const r = reachOf(pr);
        for (const cmd of CMDS) {
          const labels = cmd === 'insert' ? Object.keys(t.inserts) : t.fixtures.map((f) => f.label);
          for (const label of labels) {
            const f = t.fixtures.find((x) => x.label === label)!;
            const read = cmd === 'select';
            let expected: boolean;
            const partnerHeld = (o: Owner) => o.partner !== null && r.partners.has(o.partner);
            if (t.rule === 'partnerAndOrg') {
              expected = r.system || (partnerHeld(f.owner) && (!f.owner.org || r.orgs.has(f.owner.org)));
            } else if (t.rule === 'partnerOnly') {
              expected = r.system || partnerHeld(f.owner);
            } else if (t.rule === 'partnerOrOrg') {
              expected = r.system || partnerHeld(f.owner) || (f.owner.org !== null && r.orgs.has(f.owner.org));
            } else if (t.rule === 'parentOnly') {
              expected = ownerWritable(r, f.parent!);
            } else if (t.rule === 'direct') {
              expected = read ? ownerReadable(r, f.owner, t) : ownerWritable(r, f.owner);
            } else if (t.rule === 'child') {
              // Children follow their parent; script_to_tags needs both parents
              // (the insert probe pairs each script with partner-wide tag P).
              // DELETE checks the script only.
              const parent2 = t.table === 'script_to_tags' && cmd !== 'delete'
                ? (cmd === 'insert' ? ownerP : f.parent2!)
                : null;
              const ok = (o: Owner) => (read ? ownerReadable(r, o, t) : ownerWritable(r, o));
              // script_to_tags' insert/update check reads the tag with its
              // read branch; the script side uses the write rule.
              const tagOk = (o: Owner) => (t.table === 'script_to_tags' && (cmd === 'insert' || cmd === 'update')
                ? ownerReadable(r, o, t) : ok(o));
              expected = ok(f.parent!) && (parent2 ? tagOk(parent2) : true);
            } else {
              // link: parent reachable AND the named org (when there is one).
              expected = ownerWritable(r, f.parent!) && (f.owner.org ? r.system || r.orgs.has(f.owner.org) : true);
              if (read && !expected && t.selectBranches?.includes('ownOrgLinkOfVisibleParent') && f.owner.org) {
                const parentVisible = ownerWritable(r, f.parent!)
                  || (!f.parent!.org && f.parent!.partner !== null && f.parent!.partner === r.currentPartner);
                expected = r.orgs.has(f.owner.org) && parentVisible;
              }
            }
            // A write the table's policies do not grant is reached by no one.
            if (cmd !== 'select' && !t.writes.includes(cmd)) expected = false;
            const outcome = observed[`${t.table}|${pr.name}|${cmd}|${label}`] ?? 'missing';
            if (reached(cmd, outcome) !== expected) {
              failures.push(`${t.table} ${pr.name} ${cmd} ${label}: expected ${expected ? 'reach' : 'no reach'}, got ${outcome}`);
            }
          }
        }
      }
    }
    expect(failures).toEqual([]);
  }, 300_000);
  // Each policy these migrations write keeps the role its predecessor named:
  // the change narrows which rows a policy grants, never which database roles
  // it applies to. TO breeze_app where the replaced policy said so, PUBLIC
  // (no TO clause) where it did not.
  it('every policy these migrations write keeps the role of the policy it replaced', async () => {
    const BREEZE_APP = ['breeze_app'];
    const PUBLIC = ['public'];
    const expectedRoles: Record<string, string[]> = {
      'deployment_invites.deployment_invites_dual_axis_access': PUBLIC,
      ...Object.fromEntries(['select', 'insert', 'update', 'delete'].flatMap((c) => [
        [`roles.breeze_role_isolation_${c}`, PUBLIC],
        [`role_permissions.breeze_org_isolation_${c}`, PUBLIC],
        [`script_to_tags.breeze_org_isolation_${c}`, PUBLIC],
        [`software_remediation_requests.breeze_srr_isolation_${c}`, PUBLIC],
        ...['scripts', 'script_categories', 'script_tags'].map((t) => [`${t}.breeze_dual_axis_${c}`, PUBLIC]),
      ])),
      'script_versions.breeze_org_isolation_select': PUBLIC,
      'script_versions.breeze_org_isolation_insert': PUBLIC,
      'software_policy_audit.software_policy_audit_isolation': PUBLIC,
      'ticket_routing_rule_org_links.ticket_routing_rule_org_links_isolation': PUBLIC,
      'webhook_deliveries.webhook_deliveries_isolation': PUBLIC,
      'wisp_thread_sessions.wisp_thread_sessions_partner_access': BREEZE_APP,
      'legacy_labour_pricing_archive.legacy_labour_pricing_archive_partner_access': BREEZE_APP,
      'ai_model_registry_legacy_archive.ai_model_registry_legacy_archive_partner_access': PUBLIC,
    };

    // Every policy name the migrations create has an expectation here, so a
    // policy added to them later cannot skip this check.
    const migrationDir = join(__dirname, '../../../migrations');
    const written = new Set<string>();
    for (const file of [
      '2027-02-15-100000-shared-table-org-rows-need-org-access.sql',
      '2027-02-15-100100-partner-axis-tables-org-rows-need-org-access.sql',
    ]) {
      for (const m of readFileSync(join(migrationDir, file), 'utf8').matchAll(/CREATE POLICY\s+(\w+)\s+ON/g)) {
        written.add(m[1]!);
      }
    }
    const expectedNames = new Set(Object.keys(expectedRoles).map((k) => k.split('.')[1]!));
    const unlisted = [...written].filter((n) => !expectedNames.has(n)).map((n) => `${n}: written but not listed here`);

    const rows = await getTestDb().execute(sql`
      SELECT tablename::text AS t, policyname::text AS p, roles::text[] AS roles
      FROM pg_policies WHERE schemaname = 'public'
    `) as unknown as Array<{ t: string; p: string; roles: string[] }>;
    const actual = new Map(rows.map((r) => [`${r.t}.${r.p}`, [...r.roles].sort()]));
    const mismatches = Object.entries(expectedRoles)
      .filter(([k, roles]) => JSON.stringify(actual.get(k) ?? null) !== JSON.stringify([...roles].sort()))
      .map(([k, roles]) => `${k}: expected ${roles.join(',')}, got ${actual.get(k)?.join(',') ?? 'missing'}`);
    expect([...unlisted, ...mismatches]).toEqual([]);
  });
});
