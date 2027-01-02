/**
 * Integration test: whose record an AI call leaves, against real Postgres as the unprivileged `breeze_app` role.
 *
 * One partner, organization A (the one a partner-wide session falls back to) and organization B (the one worked on).
 * Every row is written by the real writer, then read as A's own administrator and as the partner.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { and, eq, sql } from 'drizzle-orm';
import { db, withDbAccessContext, withSystemDbAccessContext } from '../../db';
import { aiRunArtifacts, aiSessions, auditLogs } from '../../db/schema';
import { aiToolSearchEvents } from '../../db/schema/ai';
import { buildOrgAccessClosures, dbAccessContextFromAuth, type AuthContext } from '../../middleware/auth';
import { getSessionHistory } from '../../services/aiCostTracker';
import { aiSessionContentVisible } from '../../services/aiSessionContentAccess';
import { readDiscoveryRows } from '../../services/aiToolDiscoveryInputs';
import { findArtifactForAuth } from '../../services/artifacts/artifactService';
import { auditLogReadCondition } from '../../services/auditReadScope';
import { runMcpTier3Lifecycle, systemAuditSink } from '../../services/mcpTier3Lifecycle';
import { createScriptBuilderSession, updateEditorContext } from '../../services/scriptBuilderService';
import { createDevice, createOrganization, createPartner, createSite, createUser } from './db-utils';

const runDb = it.runIf(!!process.env.DATABASE_URL);

function authFor(user: { id: string; email: string }, partnerId: string, orgIds: string[], scope: 'partner' | 'organization'): AuthContext {
  const { orgCondition, canAccessOrg } = buildOrgAccessClosures(orgIds);
  return {
    principal: { kind: 'user_session' }, user: { id: user.id, email: user.email, name: 'Fixture', isPlatformAdmin: false }, token: {},
    partnerId, orgId: scope === 'organization' ? orgIds[0]! : null, scope, accessibleOrgIds: orgIds, partnerOrgAccess: 'all',
    orgCondition, canAccessOrg, canAccessSite: () => true,
  } as unknown as AuthContext;
}

async function seed() {
  const partner = await createPartner();
  const orgA = await createOrganization({ partnerId: partner.id });
  const orgB = await createOrganization({ partnerId: partner.id });
  const site = await createSite({ orgId: orgB.id });
  const deviceB = await createDevice({ orgId: orgB.id, siteId: site.id });
  const person = async (orgId: string | null) => createUser({ partnerId: partner.id, orgId, email: `rec-${randomUUID()}@example.com` });
  const [staff, colleague, adminA] = [await person(null), await person(null), await person(orgA.id)];
  const both = [orgA.id, orgB.id];
  return {
    partner, orgA, orgB, deviceB,
    staff: authFor(staff, partner.id, both, 'partner'), colleague: authFor(colleague, partner.id, both, 'partner'),
    adminA: authFor(adminA, partner.id, [orgA.id], 'organization'),
  };
}
type Seed = Awaited<ReturnType<typeof seed>>;

const as = <T>(auth: AuthContext, fn: () => Promise<T>) => withDbAccessContext(dbAccessContextFromAuth(auth), fn);
const trail = (auth: AuthContext, action: string) => as(auth, () => db.select({ orgId: auditLogs.orgId, details: auditLogs.details })
  .from(auditLogs).where(and(eq(auditLogs.action, action), auditLogReadCondition(auth))));

/** One MCP call through the real lifecycle, from a connection that spans the partner. */
async function mcpCall(s: Seed, toolName: string, toolInput: Record<string, unknown>) {
  await runMcpTier3Lifecycle(
    {
      audit: systemAuditSink, auth: s.staff, principal: { id: 'oauth:x', orgId: null, partnerId: s.partner.id, oauthGrantId: null, partnerServicePrincipalId: null },
      correlation: { requestId: randomUUID(), era: 'modern', sessionId: null, principalKey: 'oauth:x', tokenJti: null, clientInfo: null } as never,
      orgId: s.orgA.id, toolName, tier: 1, toolInput,
    },
    async () => ({ status: 'success', ledgerResult: '{}', response: null }),
    { ledgerUnavailable: () => null, unexpectedThrow: () => null },
  );
}
const eventually = async <T>(read: () => Promise<T[]>): Promise<T[]> => {
  for (let i = 0; i < 40; i += 1) {
    const rows = await read();
    if (rows.length > 0) return rows;
    await new Promise((r) => setTimeout(r, 50));
  }
  return [];
};

async function session(orgId: string, userId: string | null, over: Record<string, unknown> = {}) {
  const [row] = await withSystemDbAccessContext(() => db.insert(aiSessions).values({ orgId, userId, model: 'm', title: 'marker title', ...over } as never).returning());
  return row!;
}

describe('the audit row of an AI call', () => {
  runDb('that names no organization is the partner\'s, not the first organization\'s', async () => {
    const s = await seed();
    await mcpCall(s, 'get_quote', { quoteId: randomUUID(), note: 'marker' });
    const seen = await eventually(() => trail(s.staff, 'mcp.tool.get_quote'));
    expect(seen).toHaveLength(1);
    expect(seen[0]!.orgId).toBeNull();
    expect(JSON.stringify(seen[0]!.details)).toContain('marker');
    expect(await trail(s.adminA, 'mcp.tool.get_quote')).toEqual([]);

    // Someone the partner gave one of its organizations reads it only when it is their own.
    const limited = { ...s.colleague, accessibleOrgIds: [s.orgA.id], partnerOrgAccess: 'selected' } as AuthContext;
    expect(await trail(limited, 'mcp.tool.get_quote')).toEqual([]);
    expect(await trail(s.colleague, 'mcp.tool.get_quote')).toHaveLength(1);
  });

  runDb('that names a device is the device\'s organization\'s', async () => {
    const s = await seed();
    await mcpCall(s, 'get_device_details', { deviceId: s.deviceB.id });
    const seen = await eventually(() => trail(s.staff, 'mcp.tool.get_device_details'));
    expect(seen.map((row) => row.orgId)).toEqual([s.orgB.id]);
    expect(await trail(s.adminA, 'mcp.tool.get_device_details')).toEqual([]);
  });
});

describe('a call that names a ticket\'s organization and a device of another', () => {
  runDb('is the partner\'s record, and the device\'s organization does not see it', async () => {
    const s = await seed();
    const adminB = authFor(await createUser({ partnerId: s.partner.id, orgId: s.orgB.id, email: `rec-${randomUUID()}@example.com` }), s.partner.id, [s.orgB.id], 'organization');
    await mcpCall(s, 'manage_tickets', { action: 'create', orgId: s.orgA.id, deviceId: s.deviceB.id, subject: 'marker' });
    const seen = await eventually(() => trail(s.staff, 'mcp.tool.manage_tickets'));
    expect(seen.map((row) => row.orgId)).toEqual([null]);
    expect(await trail(adminB, 'mcp.tool.manage_tickets')).toEqual([]);
  });
});

describe('a result captured in a chat', () => {
  runDb('opens for the person whose chat it is and nobody else', async () => {
    const s = await seed();
    const chat = await session(s.orgA.id, s.staff.user.id);
    const [artifact] = await withSystemDbAccessContext(() => db.insert(aiRunArtifacts).values({
      orgId: s.orgA.id, sessionId: chat.id, kind: 'input_capture', name: 'r.json', contentType: 'application/json', bytes: 1,
      sha256: 'a'.repeat(64), blobKey: `us/2026/12/${randomUUID()}`, createdByTool: 'query_devices',
    }).returning());
    const open = (auth: AuthContext) => as(auth, () => findArtifactForAuth(artifact!.id, auth));
    expect((await open(s.staff))?.id).toBe(artifact!.id);
    expect(await open(s.adminA)).toBeNull();
    expect(await open(s.colleague)).toBeNull();
    await withSystemDbAccessContext(() => db.update(aiRunArtifacts).set({ sessionId: null }).where(eq(aiRunArtifacts.id, artifact!.id)));
    expect(await open(s.staff)).toBeNull();
  });
});

describe('the search words of AI sessions', () => {
  runDb('reach an organization\'s administrator only from sessions that stay in the organization; the counts stay', async () => {
    const s = await seed();
    const [staffChat, own] = [await session(s.orgA.id, s.staff.user.id), await session(s.orgA.id, s.adminA.user.id)];
    await withSystemDbAccessContext(() => db.insert(aiToolSearchEvents).values(
      [staffChat, own].map((chat) => ({ sessionId: chat.id, kind: 'search' as const, surface: 'chat', surfaceFingerprint: 'fp', query: `words of ${chat.id}`, empty: true }))));
    const words = async (auth: AuthContext) => (await as(auth, () => readDiscoveryRows({
      sessions: { orgId: s.orgA.id, contentVisible: aiSessionContentVisible(auth) }, since: new Date(Date.now() - 60_000), until: new Date(Date.now() + 60_000),
    }))).searchEvents.map((event) => event.query).sort((a, b) => String(a).localeCompare(String(b)));
    expect(await words(s.adminA)).toEqual([null, `words of ${own.id}`].sort((a, b) => String(a).localeCompare(String(b))));
    expect((await words(s.staff)).every((query) => query?.startsWith('words of'))).toBe(true);
  });
});

describe('the AI admin session list', () => {
  runDb('shows an organization\'s administrator the text of sessions that stay in the organization only', async () => {
    const s = await seed();
    const [staffChat, own, bound] = [
      await session(s.orgA.id, s.staff.user.id, { flaggedAt: new Date(), flagReason: 'Tool failed: marker' }), await session(s.orgA.id, s.adminA.user.id),
      await session(s.orgB.id, s.staff.user.id, { deviceId: s.deviceB.id }),
    ];
    const list = (auth: AuthContext, orgId: string) => as(auth, () => getSessionHistory(orgId, {}, { kind: 'all' }, aiSessionContentVisible(auth), auth.user.id));
    const flagged = await session(s.orgA.id, s.staff.user.id, { flaggedAt: new Date(), flaggedBy: s.adminA.user.id, flagReason: 'my reason' });
    const forAdmin = new Map((await list(s.adminA, s.orgA.id)).map((row) => [row.id, row]));
    expect(forAdmin.get(staffChat.id)).toMatchObject({ title: null, flagReason: null, contentWithheld: true });
    // Someone who flagged a session keeps the reason they wrote.
    expect(forAdmin.get(flagged.id)).toMatchObject({ title: null, flagReason: 'my reason', contentWithheld: true });
    expect(forAdmin.get(own.id)).toMatchObject({ title: 'marker title', contentWithheld: false });
    const forStaff = await list(s.staff, s.orgA.id);
    expect(forStaff.every((row) => row.title === 'marker title' && row.contentWithheld === false)).toBe(true);

    expect(forStaff.find((row) => row.id === staffChat.id)?.flagReason).toBe('Tool failed: marker');

    const adminB = authFor({ id: randomUUID(), email: 'b@example.com' }, s.partner.id, [s.orgB.id], 'organization');
    expect((await list(adminB, s.orgB.id)).find((row) => row.id === bound.id)).toMatchObject({ title: 'marker title', contentWithheld: false });
  });
});

describe('a script builder session of someone who reaches several organizations', () => {
  runDb('remembers that nobody chose its organization, also after the editor changes', async () => {
    const s = await seed();
    const anchorOf = async (id: string) => (await withSystemDbAccessContext(() => db
      .select({ anchor: sql<string | null>`${aiSessions.contextSnapshot}->>'orgAnchor'`, name: sql<string | null>`${aiSessions.contextSnapshot}->>'scriptName'` })
      .from(aiSessions).where(eq(aiSessions.id, id))))[0];
    const choice = { offeringId: null, offeringPartnerId: null, options: null, model: 'm', billingSource: 'platform' } as never;
    const created = await as(s.staff, () => createScriptBuilderSession(s.staff, {}, choice));
    expect(await anchorOf(created.id)).toEqual({ anchor: 'fallback', name: null });
    await as(s.staff, () => updateEditorContext(created.id, { scriptName: 'Cleanup' } as never, s.staff));
    expect(await anchorOf(created.id)).toEqual({ anchor: 'fallback', name: 'Cleanup' });

    const mine = await as(s.adminA, () => createScriptBuilderSession(s.adminA, {}, choice));
    await as(s.adminA, () => updateEditorContext(mine.id, { scriptName: 'Mine' } as never, s.adminA));
    expect(await anchorOf(mine.id)).toEqual({ anchor: null, name: 'Mine' });
  });
});
