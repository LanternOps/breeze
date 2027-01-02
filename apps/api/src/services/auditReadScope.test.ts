import { describe, it, expect, vi, beforeEach } from 'vitest';

const { ambientContext } = vi.hoisted(() => ({ ambientContext: vi.fn() }));
vi.mock('../db', () => ({
  db: {},
  runOutsideDbContext: (fn: () => unknown) => fn(),
  withSystemDbAccessContext: (fn: () => unknown) => fn(),
  getCurrentDbAccessContext: ambientContext,
}));
import { inArray, sql, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { PgColumn } from 'drizzle-orm/pg-core';
import { auditLogReadCondition, auditPartnerScopeId, type AuditReadAuth } from './auditReadScope';
import { derivePartnerAttribution, type RequestLike } from './auditEvents';

const dialect = new PgDialect();
const PARTNER = '11111111-1111-4111-8111-111111111111';
const ORG = '22222222-2222-4222-8222-222222222222';

function auth(scope: AuditReadAuth['scope'], partnerId: string | null, orgIds: string[] | null): AuditReadAuth {
  return {
    scope,
    partnerId,
    partnerOrgAccess: 'all',
    principal: { kind: 'user_session' } as AuditReadAuth['principal'],
    user: { id: 'user-1' } as AuditReadAuth['user'],
    orgCondition: (col: PgColumn) => (orgIds === null ? undefined : orgIds.length === 0 ? sql`false` : inArray(col, orgIds)),
  };
}

function render(cond: SQL | undefined) {
  return cond ? dialect.sqlToQuery(cond) : undefined;
}

describe('auditLogReadCondition (#7696)', () => {
  it('partner scope: accessible orgs OR the caller partner-scoped rows', () => {
    const q = render(auditLogReadCondition(auth('partner', PARTNER, [ORG])))!;
    expect(q.sql).toContain('"audit_logs"."org_id" is null');
    expect(q.sql).toContain('"audit_logs"."partner_id" = $');
    expect(q.sql).toMatch(/ or /);
    expect(q.params).toEqual([ORG, PARTNER]);
  });

  it('partner scope without access to every org: records of AI calls only when they are its own', () => {
    for (const partnerOrgAccess of ['selected', 'none', null, undefined] as const) {
      const q = render(auditLogReadCondition({ ...auth('partner', PARTNER, [ORG]), partnerOrgAccess }))!;
      expect(q.sql).toMatch(/"audit_logs"\."action" END !~ \$\d+ OR "audit_logs"\."actor_id"::text = \$\d+/);
      expect(q.params).toContain('user-1');
      const pattern = new RegExp(q.params.find((p) => String(p).startsWith('^')) as string);
      for (const action of ['ai.tool.get_quote', 'ai.security.tool_authority_changed', 'ai.external_tool.call', 'mcp.tool.get_quote', 'mcp.tools.call', 'wisp.ceiling_refused']) {
        expect(pattern.test(action), action).toBe(true);
      }
      for (const action of ['partner.settings.update', 'role.create', 'ai.budget.update', 'mcp.transport.http_sse.open']) {
        expect(pattern.test(action), action).toBe(false);
      }
    }
  });

  it('a key, a client and a Wisp grant are not the person behind them: no record of an AI call at all', () => {
    const limited = { ...auth('partner', PARTNER, [ORG]), partnerOrgAccess: null };
    for (const over of [
      { principal: { kind: 'oauth_grant', grantId: 'g' } }, { principal: { kind: 'api_key', apiKeyId: 'k' } }, { principal: undefined },
      { wispGrant: { grantId: 'g', grantRevisionId: 'r' } },
    ]) {
      const q = render(auditLogReadCondition({ ...limited, ...over } as AuditReadAuth))!;
      expect(q.sql).toMatch(/"audit_logs"\."action" END !~ \$\d+/);
      expect(q.sql).not.toContain('actor_id');
      expect(q.params).not.toContain('user-1');
    }
  });

  // A correcting entry is readable by exactly the callers who can read the entry it corrects (#14783).
  describe('a correcting entry on a partner-level row is judged by the action it corrects', () => {
    const JUDGED = `CASE WHEN "audit_logs"."action" = $ THEN "audit_logs"."details"->>'correctsAction' ELSE "audit_logs"."action" END`;
    const NAMED = `("audit_logs"."action" <> $ OR "audit_logs"."details"->>'correctsAction' IS NOT NULL)`;
    const limited = { ...auth('partner', PARTNER, [ORG]), partnerOrgAccess: 'selected' } as AuditReadAuth;
    const rendered = (caller: AuditReadAuth) => {
      const q = render(auditLogReadCondition(caller))!;
      return { sql: q.sql.replace(/\$\d+/g, '$'), params: q.params };
    };
    /** The pattern an action is judged with: AI calls match it, ordinary actions do not. */
    const pattern = (params: unknown[]) => new RegExp(params.find((p) => String(p).startsWith('^')) as string);

    it('a caller who reads every organization: no limit on either', () => {
      const q = rendered(auth('partner', PARTNER, [ORG]));
      expect(q.sql).not.toContain('correctsAction');
      expect(q.params).toEqual([ORG, PARTNER]);
    });

    it('a limited signed-in person: of an AI call only their own, of an ordinary entry any', () => {
      const q = rendered(limited);
      expect(q.sql).toContain(`(${JUDGED} !~ $ OR "audit_logs"."actor_id"::text = $)`);
      // Also for their own row: a correction that does not name an action is not readable.
      expect(q.sql).toContain(` and ${NAMED}`);
      expect(q.params.filter((p) => p === 'audit.entry.corrected')).toHaveLength(2);
      expect(q.params).toContain('user-1');
      expect(pattern(q.params).test('ai.tool.get_quote')).toBe(true);
      expect(pattern(q.params).test('partner.settings.update')).toBe(false);
    });

    it.each([
      ['a key', { principal: { kind: 'api_key', apiKeyId: 'k' } }],
      ['a client grant', { principal: { kind: 'oauth_grant', grantId: 'g' } }],
      ['a Wisp grant', { wispGrant: { grantId: 'g', grantRevisionId: 'r' } }],
    ])('%s: of an ordinary entry only', (_name, over) => {
      const q = rendered({ ...limited, ...over } as AuditReadAuth);
      expect(q.sql).toContain(`${JUDGED} !~ $ and ${NAMED}`);
      expect(q.sql).not.toContain('actor_id');
    });
  });

  it('partner scope with zero accessible orgs still reaches its partner-scoped rows', () => {
    const q = render(auditLogReadCondition(auth('partner', PARTNER, [])))!;
    expect(q.sql).toContain('"audit_logs"."partner_id" = $');
    expect(q.params).toEqual([PARTNER]);
  });

  it('organization scope never gets the partner branch, even though the token carries a partnerId', () => {
    const q = render(auditLogReadCondition(auth('organization', PARTNER, [ORG])))!;
    expect(q.sql).not.toContain('partner_id');
    expect(q.params).toEqual([ORG]);
  });

  it('system scope stays unfiltered', () => {
    expect(auditLogReadCondition(auth('system', null, null))).toBeUndefined();
  });

  it('auditPartnerScopeId is gated on partner scope', () => {
    expect(auditPartnerScopeId({ scope: 'partner', partnerId: PARTNER })).toBe(PARTNER);
    expect(auditPartnerScopeId({ scope: 'organization', partnerId: PARTNER })).toBeNull();
    expect(auditPartnerScopeId({ scope: 'system', partnerId: null })).toBeNull();
    expect(auditPartnerScopeId({ scope: 'partner', partnerId: null })).toBeNull();
  });
});

describe('derivePartnerAttribution (#7696)', () => {
  beforeEach(() => {
    ambientContext.mockReset();
    ambientContext.mockReturnValue(undefined);
  });

  const ctx = (a: unknown): RequestLike =>
    ({ req: { header: () => undefined }, get: (k: string) => (k === 'auth' ? a : undefined) }) as unknown as RequestLike;
  const shim: RequestLike = { req: { header: () => undefined } };

  it('derives the partner for a NULL-org event from a partner-scope request', () => {
    expect(derivePartnerAttribution(ctx({ scope: 'partner', partnerId: PARTNER }), { orgId: null })).toBe(PARTNER);
    expect(derivePartnerAttribution(ctx({ scope: 'partner', partnerId: PARTNER }), { orgId: undefined })).toBe(PARTNER);
  });

  it('never attributes an org row', () => {
    expect(derivePartnerAttribution(ctx({ scope: 'partner', partnerId: PARTNER }), { orgId: ORG })).toBeNull();
    expect(derivePartnerAttribution(shim, { orgId: ORG, partnerId: PARTNER })).toBeNull();
  });

  it('never derives from an organization- or system-scope request', () => {
    expect(derivePartnerAttribution(ctx({ scope: 'organization', partnerId: PARTNER }), { orgId: null })).toBeNull();
    expect(derivePartnerAttribution(ctx({ scope: 'system', partnerId: null }), { orgId: null })).toBeNull();
  });

  it('honours an explicit partnerId, including an explicit null opt-out', () => {
    expect(derivePartnerAttribution(shim, { orgId: null, partnerId: PARTNER })).toBe(PARTNER);
    expect(derivePartnerAttribution(ctx({ scope: 'partner', partnerId: PARTNER }), { orgId: null, partnerId: null })).toBeNull();
  });

  it('tolerates a RequestLike shim without auth and rejects a non-uuid', () => {
    expect(derivePartnerAttribution(shim, { orgId: null })).toBeNull();
    expect(derivePartnerAttribution(ctx({ scope: 'partner', partnerId: 'not-a-uuid' }), { orgId: null })).toBeNull();
    expect(derivePartnerAttribution(shim, { orgId: null, partnerId: 'not-a-uuid' })).toBeNull();
  });

  // AI tools and services audit through requestLikeFromSnapshot (no auth), but
  // run inside withDbAccessContext(dbAccessContextFromAuth(auth)). The RLS
  // context is the fallback attribution source.
  it('falls back to the ambient partner-scope DB context for an auth-less shim', () => {
    ambientContext.mockReturnValue({ scope: 'partner', orgId: null, accessibleOrgIds: [ORG], accessiblePartnerIds: [PARTNER], currentPartnerId: PARTNER });
    expect(derivePartnerAttribution(shim, { orgId: null })).toBe(PARTNER);
    expect(derivePartnerAttribution(shim, { orgId: ORG })).toBeNull();
    expect(derivePartnerAttribution(shim, { orgId: null, partnerId: null })).toBeNull();
  });

  it('never falls back to an organization- or system-scope DB context', () => {
    ambientContext.mockReturnValue({ scope: 'organization', orgId: ORG, accessibleOrgIds: [ORG], accessiblePartnerIds: [], currentPartnerId: PARTNER });
    expect(derivePartnerAttribution(shim, { orgId: null })).toBeNull();
    ambientContext.mockReturnValue({ scope: 'system', orgId: null, accessibleOrgIds: null, accessiblePartnerIds: null });
    expect(derivePartnerAttribution(shim, { orgId: null })).toBeNull();
  });

  it('request auth wins over the ambient context', () => {
    ambientContext.mockReturnValue({ scope: 'partner', orgId: null, accessibleOrgIds: [], accessiblePartnerIds: [PARTNER] });
    expect(derivePartnerAttribution(ctx({ scope: 'organization', partnerId: PARTNER }), { orgId: null })).toBeNull();
  });
});
