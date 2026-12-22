/**
 * #12956 W03a (plan D7; review findings B-1, B-3) — who can file a Wisp
 * promotion, and what the second person is shown, on a live database.
 *
 * A Wisp promotion is requested ONLY by a person through
 * `POST /ai/agents/graduation/promote` (the Impact page's action). Every
 * carrier that turns a tool call into an action intent — a personal MCP
 * credential, a delegated OAuth grant, the chat assistant, an AI agent run —
 * is refused at creation when its `manage_ai_agents` arguments carry
 * `lane: 'wisp'`: no intent, no approval row, and a sentence that says where
 * the request is made. The route's own intent is marked by the server
 * (`wispPromotionRoute`), never by anything in the arguments.
 *
 * The approval the route files describes the promotion in words: what is
 * approved, that nothing changes today, and what it will mean once unattended
 * action is switched on. No operation key, tool name or id. The pending row the
 * approver's inbox reads is captured as the web fixture
 * `approval-wisp-promotion.json` (`captureWispTrustFixture`), which
 * `ApprovalsInbox.wispPromotion.test.tsx` renders.
 *
 * A request with no `lane` through each carrier is unchanged; the suites that
 * prove it are named in the PR (mcpIntentRoundTrip, aiAgentGraduation,
 * wispPromotion's "a request without lane is the ordinary lane").
 *
 * Per-test fixtures (`./setup` truncates the tenant tables before each test).
 */
import './setup';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { Hono } from 'hono';

import { db, withSystemDbAccessContext } from '../../db';
import { actionIntents, aiAgentRuns, aiAgents, approvalRequests } from '../../db/schema';
import { buildOrgAccessClosures, type AuthContext } from '../../middleware/auth';
import { aiAgentsRoutes } from '../../routes/aiAgents';
import { approvalRoutes } from '../../routes/approvals';
import { ActionIntentError, createActionIntent } from '../../services/actionIntents/intentService';
import { createMcpActionIntent } from '../../services/mcpIntentCreation';
import { createAccessToken, type TokenPayload } from '../../services/jwt';
import { PERMISSIONS } from '../../services/permissions';
import { captureWispTrustFixture } from '../helpers/wispTrustFixtures';
import {
  assignUserToOrganization,
  createOrganization,
  createPartner,
  createRole,
  createSite,
  createUser,
  grantRolePermissions,
} from './db-utils';

const OP_KEY = 'manage_services:restart';
const KIND = 'triage' as const;
/** Words no approver should ever have to read on this card. */
const INTERNAL_TERMS = ['manage_services', 'manage_ai_agents', 'authorize_supervised_key', ':restart', 'opKey', 'lane'];
const UUID_IN_TEXT = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

interface Person {
  id: string;
  email: string;
  roleId: string;
}

interface World {
  partnerId: string;
  orgId: string;
  agentId: string;
  requester: Person;
  approver: Person;
}

async function person(partnerId: string, orgId: string, perms: Array<{ resource: string; action: string }>, label: string): Promise<Person> {
  const role = await createRole({ scope: 'organization', orgId });
  await grantRolePermissions(role.id, perms);
  const user = await createUser({ partnerId, orgId, email: `${label}-${randomUUID()}@wisp-carriers.test` });
  await assignUserToOrganization(user.id, orgId, role.id);
  return { id: user.id, email: user.email, roleId: role.id };
}

async function seedWorld(): Promise<World> {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  await createSite({ orgId: org.id });
  const requester = await person(partner.id, org.id, [
    { resource: PERMISSIONS.AI_AGENTS_READ.resource, action: PERMISSIONS.AI_AGENTS_READ.action },
    { resource: PERMISSIONS.AI_AGENTS_WRITE.resource, action: PERMISSIONS.AI_AGENTS_WRITE.action },
    { resource: PERMISSIONS.APPROVALS_DECIDE.resource, action: PERMISSIONS.APPROVALS_DECIDE.action },
  ], 'requester');
  const approver = await person(partner.id, org.id, [
    { resource: PERMISSIONS.APPROVALS_DECIDE.resource, action: PERMISSIONS.APPROVALS_DECIDE.action },
  ], 'approver');
  const [agent] = await withSystemDbAccessContext(() =>
    db
      .insert(aiAgents)
      .values({
        partnerId: partner.id,
        orgId: null,
        kind: KIND,
        name: 'Wisp carriers',
        enabled: true,
        mode: 'shadow',
        limits: { promoteThreshold: 5, sweepPromoteThreshold: 6 },
        createdBy: requester.id,
      })
      .returning({ id: aiAgents.id }),
  );
  return { partnerId: partner.id, orgId: org.id, agentId: agent!.id, requester, approver };
}

/** The requester's own context, as each carrier builds it: only the principal differs. */
function authAs(w: World, principal: AuthContext['principal']): AuthContext {
  const { orgCondition, canAccessOrg } = buildOrgAccessClosures([w.orgId]);
  return {
    principal,
    user: { id: w.requester.id, email: w.requester.email, name: 'Requester', isPlatformAdmin: false },
    token: {
      sub: w.requester.id, email: w.requester.email, roleId: w.requester.roleId, orgId: w.orgId,
      partnerId: w.partnerId, scope: 'organization', type: 'access', mfa: true,
    },
    partnerId: w.partnerId,
    orgId: w.orgId,
    scope: 'organization',
    accessibleOrgIds: [w.orgId],
    orgCondition,
    canAccessOrg,
  } as AuthContext;
}

function wispArgs(w: World): Record<string, unknown> {
  return { action: 'authorize_supervised_key', kind: KIND, opKey: OP_KEY, orgId: w.orgId, lane: 'wisp' };
}

async function promotionIntents(w: World) {
  return withSystemDbAccessContext(() =>
    db.select().from(actionIntents)
      .where(and(eq(actionIntents.orgId, w.orgId), eq(actionIntents.actionName, 'manage_ai_agents'))),
  );
}

async function approvalRowsIn(w: World) {
  return withSystemDbAccessContext(() =>
    db.select().from(approvalRequests).where(eq(approvalRequests.actionToolName, 'manage_ai_agents')),
  ).then((rows) => rows.filter((row) => row.userId === w.requester.id || row.userId === w.approver.id));
}

async function expectNothingFiled(w: World): Promise<void> {
  expect(await promotionIntents(w)).toEqual([]);
  expect(await approvalRowsIn(w)).toEqual([]);
}

function mcpInput(w: World, auth: AuthContext, apiKey: Record<string, unknown>) {
  return {
    auth,
    apiKey: { orgId: w.orgId, name: 'personal key', mcpDomains: null, createdBy: w.requester.id, ...apiKey } as never,
    toolName: 'manage_ai_agents',
    toolInput: wispArgs(w),
    executionOrgId: w.orgId,
    correlationRequestId: randomUUID(),
    clientLabel: 'MCP · personal key',
    appBaseUrl: 'https://app.example.test',
  };
}

async function tokenFor(w: World, who: Person): Promise<string> {
  const payload: Omit<TokenPayload, 'type'> = {
    sub: who.id,
    email: who.email,
    roleId: who.roleId,
    orgId: w.orgId,
    partnerId: w.partnerId,
    scope: 'organization',
    mfa: true,
    aep: 1,
    mep: 1,
    sid: randomUUID(),
  };
  return createAccessToken(payload);
}

function app(): Hono {
  const root = new Hono();
  root.route('/ai/agents', aiAgentsRoutes);
  root.route('/approvals', approvalRoutes);
  return root;
}

async function requestThroughRoute(w: World): Promise<Response> {
  return app().request('/ai/agents/graduation/promote', {
    method: 'POST',
    headers: { Authorization: `Bearer ${await tokenFor(w, w.requester)}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ orgId: w.orgId, kind: KIND, opKey: OP_KEY, lane: 'wisp' }),
  });
}

/** Every text the inbox row shows a person for this request. */
function shownText(row: { actionLabel: string; riskSummary: string }): string {
  return `${row.actionLabel}\n${row.riskSummary}`;
}

beforeEach(() => {
  vi.stubEnv('IS_HOSTED', 'true');
  vi.stubEnv('BREEZE_AI_AGENTS_ENABLED', 'true');
  vi.stubEnv('BREEZE_WISP_ENABLED', 'true');
  vi.stubEnv('BREEZE_WISP_EVIDENCE_ENABLED', 'true');
  vi.stubEnv('BREEZE_AI_AGENTS_POLICY_DECIDE_ENABLED', 'false');
});

afterEach(() => {
  vi.unstubAllEnvs();
});

// ===========================================================================
// B-1 — only the promote route files a Wisp promotion
// ===========================================================================

describe('a Wisp promotion is requested only through the promote route (B-1)', () => {
  it('a personal MCP credential filing lane wisp is refused with where to ask, and nothing is filed', async () => {
    const w = await seedWorld();
    const apiKeyId = randomUUID();
    const out = await createMcpActionIntent(mcpInput(w, authAs(w, { kind: 'api_key', apiKeyId }), { id: apiKeyId }));

    expect(out).toMatchObject({ kind: 'refused', code: 'wisp_promotion_route_only' });
    expect((out as { message: string }).message).toMatch(/Impact page/);
    await expectNothingFiled(w);
  });

  it('a delegated OAuth grant filing lane wisp is refused with where to ask, and nothing is filed', async () => {
    const w = await seedWorld();
    const grantId = randomUUID();
    const out = await createMcpActionIntent(mcpInput(
      w,
      authAs(w, { kind: 'oauth_grant', grantId }),
      { id: `oauth:${grantId}`, oauthGrantId: grantId, oauthClientId: 'client-1', oauthAuthEpoch: 1, name: 'OAuth bearer' },
    ));

    expect(out).toMatchObject({ kind: 'refused', code: 'wisp_promotion_route_only' });
    await expectNothingFiled(w);
  });

  it('the chat assistant filing lane wisp is refused at creation, and nothing is filed', async () => {
    const w = await seedWorld();
    const filing = createActionIntent(authAs(w, { kind: 'user_session' }), {
      toolName: 'manage_ai_agents',
      input: wispArgs(w),
      source: 'chat',
      orgId: w.orgId,
    });

    await expect(filing).rejects.toBeInstanceOf(ActionIntentError);
    await expect(filing).rejects.toMatchObject({ code: 'wisp_promotion_route_only' });
    await expect(filing).rejects.toThrow(/Impact page/);
    await expectNothingFiled(w);
  });

  it('an AI agent run filing lane wisp is refused at creation, and nothing is filed', async () => {
    const w = await seedWorld();
    const [run] = await withSystemDbAccessContext(() =>
      db.insert(aiAgentRuns).values({
        agentId: w.agentId,
        orgId: w.orgId,
        triggerKind: 'alert',
        dedupeKey: `wisp-carriers-${randomUUID()}`,
        modeAtStart: 'shadow',
        policySnapshot: { schemaVersion: 1 } as never,
      }).returning({ id: aiAgentRuns.id }),
    );
    const filing = createActionIntent(
      authAs(w, { kind: 'ai_agent', agentId: w.agentId, runId: run!.id }),
      { toolName: 'manage_ai_agents', input: wispArgs(w), source: 'ai_agent', orgId: w.orgId },
    );

    await expect(filing).rejects.toBeInstanceOf(ActionIntentError);
    await expectNothingFiled(w);
  });

  it('the route marker is refused on anything but a Wisp-lane manage_ai_agents request', async () => {
    const w = await seedWorld();
    const filing = createActionIntent(authAs(w, { kind: 'user_session' }), {
      toolName: 'manage_ai_agents',
      input: { action: 'authorize_supervised_key', kind: KIND, opKey: OP_KEY, orgId: w.orgId },
      source: 'mcp_api',
      orgId: w.orgId,
      wispPromotionRoute: true,
    });

    await expect(filing).rejects.toMatchObject({ code: 'wisp_promotion_route_only' });
    await expectNothingFiled(w);
  });

  it('the promote route, from a signed-in person, files the request for a second person', async () => {
    const w = await seedWorld();
    const res = await requestThroughRoute(w);
    expect(res.status, JSON.stringify(await res.clone().json())).toBe(201);
    const { intentId } = (await res.json()) as { intentId: string };

    const [intent] = await promotionIntents(w);
    expect(intent!.id).toBe(intentId);
    expect(intent!.status).toBe('pending_approval');
    expect(intent!.requestedByUserId).toBe(w.requester.id);
    const rows = await approvalRowsIn(w);
    expect(rows.map((row) => row.userId)).toEqual([w.approver.id]);
  });
});

// ===========================================================================
// B-3 — the approver reads what this approval does, in words
// ===========================================================================

describe('the second person is told what a Wisp promotion approves (B-3)', () => {
  it('the stored approval says what is approved, that nothing changes today, and what it means later, with no internal key', async () => {
    const w = await seedWorld();
    const res = await requestThroughRoute(w);
    expect(res.status, JSON.stringify(await res.clone().json())).toBe(201);

    const [row] = await approvalRowsIn(w);
    expect(row, 'the approver was fanned out to').toBeDefined();
    // What is being approved.
    expect(row!.actionLabel).toMatch(/Wisp/);
    expect(row!.actionLabel).toMatch(/earned the right to restart services without asking in this organization/);
    // What it changes today: nothing; every action still needs a person.
    expect(row!.riskSummary).toMatch(/Nothing changes today/);
    expect(row!.riskSummary).toMatch(/unattended action is off/);
    expect(row!.riskSummary).toMatch(/still needs a person to approve it/);
    // What it will mean once unattended action is switched on.
    expect(row!.riskSummary).toMatch(/Once unattended action is switched on, Wisp may restart services in this organization without asking/);
    // Not the ordinary lane's text.
    expect(shownText(row!)).not.toMatch(/without an approval/);
    expect(shownText(row!)).not.toMatch(/policy override/);
    for (const term of INTERNAL_TERMS) expect(shownText(row!)).not.toContain(term);
    expect(shownText(row!)).not.toMatch(UUID_IN_TEXT);
  });

  it('the inbox serves that row to the approver as the web renders it (fixture)', async () => {
    const w = await seedWorld();
    expect((await requestThroughRoute(w)).status).toBe(201);

    const res = await app().request('/approvals/pending', {
      headers: { Authorization: `Bearer ${await tokenFor(w, w.approver)}` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { approvals: Array<{ actionLabel: string; riskSummary: string; actionToolName: string }> };
    expect(body.approvals).toHaveLength(1);
    expect(body.approvals[0]!.actionToolName).toBe('manage_ai_agents');
    for (const term of INTERNAL_TERMS) expect(shownText(body.approvals[0]!)).not.toContain(term);
    captureWispTrustFixture(
      'approval-wisp-promotion',
      { status: res.status, body },
      'src/__tests__/integration/wispPromotionCarriers.integration.test.ts',
    );
  });
});
