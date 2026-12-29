/**
 * #12956 W03b Task 8 (plan D10, B9, B11, B27; wave map C3) — raising and
 * lowering a Wisp grant's assessment autonomy level, on a live database and
 * real Redis, through the REAL routes.
 *
 * Every request goes through `wispRoutes` with the real auth middleware and a
 * real partner-scope access token for the grantor; every raise uses a real
 * `wisp_grant` step-up minted in Redis for the hash the preview returned.
 * Lowering is the real settings PATCH. The decision and the last check are
 * session A's real `decideWispUnattended` and `deliverWispUnattended`.
 *
 * Races are forced with the refresh's test hook
 * (`__setWispGrantRefreshTestHooks`), which holds a refresh between its read
 * of the grant and its compare-and-set while the test lowers the level
 * through the real PATCH route. No sleeps stand in for order.
 *
 * Run (per-worktree test stack up):
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts \
 *     src/__tests__/integration/wispGrantRaise.integration.test.ts
 */
import './setup';
import { getTestDb } from './setup';

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { Hono } from 'hono';

const h = vi.hoisted(() => ({ enable2fa: { value: true }, failResponseRead: { value: false } }));

// ENABLE_2FA is a module constant; the established pattern reads it through a getter.
vi.mock('../../routes/auth/schemas', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../routes/auth/schemas')>();
  return {
    ...actual,
    get ENABLE_2FA() {
      return h.enable2fa.value;
    },
  };
});
vi.mock('../../jobs/workerObservability', () => ({ attachWorkerObservability: vi.fn() }));
// The routes build their response after the change with `assessmentAutonomySelectable`.
// `failResponseRead` makes that read fail with a database error on the request's
// own transaction, which then cannot commit: the shape of a response that fails
// after the change was made.
vi.mock('../../services/wisp/grants', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/wisp/grants')>();
  return {
    ...actual,
    assessmentAutonomySelectable: async (...args: Parameters<typeof actual.assessmentAutonomySelectable>) => {
      if (h.failResponseRead.value) {
        const { db } = await import('../../db');
        const { sql: rawSql } = await import('drizzle-orm');
        await db.execute(rawSql`SELECT 1 / 0`);
      }
      return actual.assessmentAutonomySelectable(...args);
    },
  };
});

import { eq } from 'drizzle-orm';
import { generate, generateSecret } from 'otplib';
import { db } from '../../db';
import { users, wispGrantRevisions, wispGrants } from '../../db/schema';
import type { WispCeilingSnapshot } from '../../db/schema/wisp';
import { authRoutes } from '../../routes/auth';
import { wispRoutes } from '../../routes/wisp';
import { createAccessToken, type TokenPayload } from '../../services/jwt';
import { encryptMfaTotpSecret } from '../../services/mfaSecretCrypto';
import { mintStepUpGrant, wispGrantResourceDigest } from '../../services/mfaStepUpGrant';
import { upsertEntitlementRow } from '../../services/entitlements';
import { __setWispGrantRefreshTestHooks } from '../../services/wisp/grants';
import { decideWispUnattended } from '../../services/wisp/unattendedDecision';
import { deliverWispUnattended } from '../../services/wisp/unattendedDelivery';
import { createOrganization, userEpochs } from './db-utils';
import {
  armActing,
  asSystem,
  GRANTOR_PERMISSIONS,
  installFakeAgent,
  proposeAndDecide,
  seedApprover,
  seedBaseWorld,
  setKill,
  type UnattendedBaseWorld,
} from './wispUnattendedFixtures';

type Level = 'record_only' | 'ask' | 'act_within_policy';
const ACT: Level[] = ['record_only', 'ask', 'act_within_policy'];
const NO_ACT: Level[] = ['record_only', 'ask'];

interface Session { sid: string; token: string }
type World = UnattendedBaseWorld & { session: Session };
interface Reply { status: number; body: Record<string, unknown> }

beforeEach(async () => {
  h.enable2fa.value = true;
  await setKill(false);
});

afterEach(() => {
  vi.unstubAllEnvs();
  __setWispGrantRefreshTestHooks({});
  h.enable2fa.value = true;
  h.failResponseRead.value = false;
});

afterAll(async () => {
  const relay = await import('../../services/agentCommandRelay');
  await relay.shutdownAgentCommandRelayQueue();
});

async function q<T>(statement: ReturnType<typeof sql>): Promise<T[]> {
  return (await getTestDb().execute(statement)) as unknown as T[];
}

const app = new Hono();
app.route('/wisp', wispRoutes);
// The real step-up mint (POST /auth/mfa/step-up), for the tests that prove a factor.
app.route('/auth', authRoutes);
// Hono's default 500, with the error kept so a test can tell which statement failed.
let lastServerError: unknown;
app.onError((err, c) => {
  lastServerError = err;
  return c.text('Internal Server Error', 500);
});

/** The grantor's interactive partner-scope session (mfa: true), with its sid for the step-up binding. */
async function grantorSession(w: UnattendedBaseWorld): Promise<Session> {
  const [u] = await q<{ email: string; role_id: string }>(sql`
    SELECT u.email, pu.role_id FROM users u JOIN partner_users pu ON pu.user_id = u.id
     WHERE u.id = ${w.grantorId} AND pu.partner_id = ${w.partnerId}`);
  const epochs = await userEpochs(w.grantorId);
  const sid = randomUUID();
  const payload: Omit<TokenPayload, 'type'> = {
    sub: w.grantorId, email: u!.email, roleId: u!.role_id, orgId: null, partnerId: w.partnerId,
    scope: 'partner', mfa: true, aep: epochs.authEpoch, mep: epochs.mfaEpoch, sid,
  };
  return { sid, token: await createAccessToken(payload) };
}

/**
 * The world of `seedBaseWorld` (a partner-wide grant whose revision 1 pins Act
 * within policy, live at Act within policy), acting available for its org, Wisp
 * entitled for the partner, and the grantor's session.
 */
async function world(): Promise<World> {
  const w = await seedBaseWorld();
  armActing(w.orgId);
  await upsertEntitlementRow({
    partnerId: w.partnerId, featureKey: 'wisp', source: 'manual', state: 'enabled', limits: null, expiresAt: null,
    reason: 'wisp grant raise integration', updatedBy: null,
  });
  return { ...w, session: await grantorSession(w) };
}

async function call(w: World, method: 'GET' | 'POST' | 'PATCH', path: string, body?: unknown): Promise<Reply> {
  const res = await app.request(`/wisp${path}`, {
    method,
    headers: { Authorization: `Bearer ${w.session.token}`, 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, unknown> };
}

const lower = (w: World, level: Level) => call(w, 'PATCH', `/grants/${w.grantId}/settings`, { assessmentAutonomy: level });

function preview(w: World, level?: Level): Promise<Reply> {
  return call(w, 'GET', `/grants/preview?grantId=${w.grantId}${level ? `&assessmentAutonomy=${level}` : ''}`);
}

/** A `wisp_grant` step-up for this session, bound to the scope (partner-wide unless `orgId`) and `ceilingHash`. */
async function mint(w: World, ceilingHash: string, orgId: string | null = null): Promise<string> {
  const epochs = await userEpochs(w.grantorId);
  const id = await mintStepUpGrant({
    userId: w.grantorId, operation: 'wisp_grant', authEpoch: epochs.authEpoch, mfaEpoch: epochs.mfaEpoch, sid: w.session.sid,
    resourceDigest: wispGrantResourceDigest({ grantorUserId: w.grantorId, partnerId: w.partnerId, orgId, requestedCeilingHash: ceilingHash }),
  });
  if (!id) throw new Error('mintStepUpGrant returned null (is the test Redis up?)');
  return id;
}

/**
 * Gives the grantor an authenticator-app factor and a fresh session (the
 * factor change can move the MFA epoch the token carries). Returns the secret.
 */
async function enrolAuthenticator(w: World): Promise<string> {
  const secret = generateSecret({ length: 20 });
  await getTestDb().update(users).set({ mfaEnabled: true, mfaMethod: 'totp', mfaSecret: encryptMfaTotpSecret(secret) })
    .where(eq(users.id, w.grantorId));
  w.session = await grantorSession(w);
  return secret;
}

/**
 * The REAL step-up mint: POST /auth/mfa/step-up with a code from the grantor's
 * authenticator (`epoch` in seconds: each code must be a newer time step than
 * the last one used), bound to the partner-wide scope and `ceilingHash`.
 */
async function stepUpThroughRoute(w: World, secret: string, ceilingHash: string, epoch: number): Promise<Reply> {
  const res = await app.request('/auth/mfa/step-up', {
    method: 'POST',
    headers: { Authorization: `Bearer ${w.session.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      method: 'totp',
      code: await generate({ secret, epoch }),
      operation: 'wisp_grant',
      resource: { partnerId: w.partnerId, orgId: null, requestedCeilingHash: ceilingHash },
    }),
  });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, unknown> };
}

/** A second organization of the world's partner (the grantor's partner role reaches every org). */
async function secondOrg(w: World): Promise<string> {
  const org = await createOrganization({ partnerId: w.partnerId });
  return org.id;
}

function pinnedSnapshot(orgIds: string[], opts: { partnerWide: boolean; act: boolean }): WispCeilingSnapshot {
  return {
    version: 1,
    permissionKeys: GRANTOR_PERMISSIONS.map((p) => `${p.resource}:${p.action}`).sort(),
    orgIds: [...orgIds].sort(),
    siteIds: null,
    toolAllowlist: null,
    deniedTools: [],
    partnerWide: opts.partnerWide,
    ...(opts.act ? { assessmentAutonomy: 'act_within_policy' as const } : {}),
  };
}

/** An org-scoped grant of the same grantor for `orgId`, at Ask (revision 1 pins nothing above Ask). */
async function orgScopedGrant(w: World, orgId: string): Promise<string> {
  return asSystem(async () => {
    const [g] = await db.insert(wispGrants).values({
      partnerId: w.partnerId, orgId, grantorUserId: w.grantorId, status: 'active',
      expiresAt: new Date(Date.now() + 30 * 86_400_000),
    }).returning({ id: wispGrants.id });
    const [r] = await db.insert(wispGrantRevisions).values({
      grantId: g!.id, partnerId: w.partnerId, revision: 1, ceilingSnapshot: pinnedSnapshot([orgId], { partnerWide: false, act: false }),
      factorProof: { method: 'step_up', verifiedAt: new Date().toISOString() },
    }).returning({ id: wispGrantRevisions.id });
    await db.update(wispGrants).set({ currentRevisionId: r!.id }).where(eq(wispGrants.id, g!.id));
    return g!.id;
  });
}

/** Moves the world's partner-wide grant to a revision 2 that pins Act within policy over `orgIds`. */
async function repinPartnerWide(w: World, orgIds: string[]): Promise<void> {
  await asSystem(async () => {
    const [r] = await db.insert(wispGrantRevisions).values({
      grantId: w.grantId, partnerId: w.partnerId, revision: 2, ceilingSnapshot: pinnedSnapshot(orgIds, { partnerWide: true, act: true }),
      factorProof: { method: 'step_up', verifiedAt: new Date().toISOString() },
    }).returning({ id: wispGrantRevisions.id });
    await db.update(wispGrants).set({ currentRevisionId: r!.id }).where(eq(wispGrants.id, w.grantId));
  });
}

/** Preview (with `level` named, or none) and mint the proof for exactly that hash. */
async function proofFor(w: World, level?: Level): Promise<string> {
  const p = await preview(w, level);
  expect(p.status, 'the preview answered').toBe(200);
  return mint(w, p.body.ceilingHash as string);
}

const refresh = (w: World, body: { stepUpGrantId: string; assessmentAutonomy?: Level }) =>
  call(w, 'POST', `/grants/${w.grantId}/refresh`, body);

async function grantState(w: World, grantId = w.grantId): Promise<{ level: string; revision: number; pin: string | null; revisions: number; proof: string }> {
  const [row] = await q<{ level: string; revision: number; pin: string | null; revisions: number; proof: string }>(sql`
    SELECT g.assessment_autonomy AS level, r.revision, r.ceiling_snapshot->>'assessmentAutonomy' AS pin,
           r.factor_proof->>'method' AS proof,
           (SELECT count(*)::int FROM wisp_grant_revisions WHERE grant_id = g.id) AS revisions
      FROM wisp_grants g JOIN wisp_grant_revisions r ON r.id = g.current_revision_id
     WHERE g.id = ${grantId}`);
  return row!;
}

async function auditsOf(w: World, action: string): Promise<Array<{ details: Record<string, unknown> }>> {
  return q<{ details: Record<string, unknown> }>(sql`
    SELECT details FROM audit_logs WHERE resource_id = ${w.grantId} AND action = ${action}`);
}

async function selectableOnBothSerialisers(w: World): Promise<{ grants: unknown; thread: unknown }> {
  const list = await call(w, 'GET', '/grants');
  expect(list.status).toBe(200);
  const mine = (list.body.grants as Array<Record<string, unknown>>).find((g) => g.id === w.grantId);
  const thread = await call(w, 'GET', '/thread');
  expect(thread.status).toBe(200);
  const threadGrant = (thread.body.data as { grant: Record<string, unknown> }).grant;
  expect(threadGrant.id).toBe(w.grantId);
  return { grants: mine?.assessmentAutonomySelectable, thread: threadGrant.assessmentAutonomySelectable };
}

/** Holds the refresh between its read and its compare-and-set until released. */
function gate(): { reached: Promise<void>; release: () => void; hook: () => Promise<void> } {
  let reached!: () => void;
  let release!: () => void;
  const reachedP = new Promise<void>((r) => { reached = r; });
  const released = new Promise<void>((r) => { release = r; });
  return { reached: reachedP, release, hook: async () => { reached(); await released; } };
}

// ---------------------------------------------------------------------------

describe('B11: one availability rule on both serialisers, the preview and the refresh', () => {
  it('org removed from the setting: both serialisers drop Act, the preview and refresh refuse, and the refused refresh does not burn the proof', async () => {
    const w = await world();
    expect(await selectableOnBothSerialisers(w)).toEqual({ grants: ACT, thread: ACT });
    const proof = await proofFor(w, 'act_within_policy');

    vi.stubEnv('BREEZE_WISP_ACT_ORG_IDS', randomUUID());
    expect(await selectableOnBothSerialisers(w)).toEqual({ grants: NO_ACT, thread: NO_ACT });
    const p = await preview(w, 'act_within_policy');
    expect(p.status).toBe(400);
    expect(p.body).toMatchObject({ code: 'level_not_available' });
    const refused = await refresh(w, { stepUpGrantId: proof, assessmentAutonomy: 'act_within_policy' });
    expect(refused.status).toBe(400);
    expect(refused.body).toMatchObject({ code: 'level_not_available' });
    expect((await grantState(w)).revisions).toBe(1);

    // The same proof still works once acting is available again: the refusal came before it was consumed.
    vi.stubEnv('BREEZE_WISP_ACT_ORG_IDS', w.orgId);
    const ok = await refresh(w, { stepUpGrantId: proof, assessmentAutonomy: 'act_within_policy' });
    expect(ok.status).toBe(200);
    expect(await grantState(w)).toMatchObject({ level: 'act_within_policy', revision: 2, pin: 'act_within_policy' });
  });

  it('acting switched off as a whole: both serialisers offer Record only and Ask', async () => {
    const w = await world();
    vi.stubEnv('BREEZE_WISP_ASSESSMENT_ACT_ENABLED', 'false');
    expect(await selectableOnBothSerialisers(w)).toEqual({ grants: NO_ACT, thread: NO_ACT });
  });
});

describe('B27: raising through preview, step-up and refresh', () => {
  it('Ask → Act within policy: pinned on a new revision, set live, audited, and the thread reload shows it', async () => {
    const w = await world();
    expect((await lower(w, 'ask')).status).toBe(200);
    expect(await grantState(w)).toMatchObject({ level: 'ask', revision: 1 });

    const p = await preview(w, 'act_within_policy');
    expect(p.status).toBe(200);
    expect((p.body.ceilingSnapshot as Record<string, unknown>).assessmentAutonomy).toBe('act_within_policy');
    const plain = await preview(w, 'ask');
    expect(plain.body.ceilingHash, 'the level is in the hash').not.toBe(p.body.ceilingHash);

    const proof = await mint(w, p.body.ceilingHash as string);
    const res = await refresh(w, { stepUpGrantId: proof, assessmentAutonomy: 'act_within_policy' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ assessmentAutonomy: 'act_within_policy', assessmentAutonomySelectable: ACT });
    expect(await grantState(w)).toMatchObject({ level: 'act_within_policy', revision: 2, pin: 'act_within_policy', proof: 'step_up' });

    const thread = await call(w, 'GET', '/thread');
    expect((thread.body.data as { grant: Record<string, unknown> }).grant)
      .toMatchObject({ assessmentAutonomy: 'act_within_policy', assessmentAutonomySelectable: ACT });

    const audits = await q<{ details: Record<string, unknown> }>(sql`
      SELECT details FROM audit_logs WHERE resource_id = ${w.grantId} AND action = 'wisp.grant.refreshed'`);
    expect(audits).toHaveLength(1);
    expect(audits[0]!.details).toMatchObject({ revision: 2, assessmentAutonomy: { from: 'ask', to: 'act_within_policy' } });
  });

  it('a replayed proof is refused and changes nothing', async () => {
    const w = await world();
    await lower(w, 'ask');
    const proof = await proofFor(w, 'act_within_policy');
    expect((await refresh(w, { stepUpGrantId: proof, assessmentAutonomy: 'act_within_policy' })).status).toBe(200);
    await lower(w, 'ask');
    const replay = await refresh(w, { stepUpGrantId: proof, assessmentAutonomy: 'act_within_policy' });
    expect(replay.status).toBe(403);
    expect(replay.body).toMatchObject({ code: 'STEP_UP_REQUIRED' });
    expect(await grantState(w)).toMatchObject({ level: 'ask', revision: 2, revisions: 2 });
  });

  it('a proof minted for the plain ceiling cannot raise', async () => {
    const w = await world();
    await lower(w, 'ask');
    const plainProof = await proofFor(w, 'ask');
    const res = await refresh(w, { stepUpGrantId: plainProof, assessmentAutonomy: 'act_within_policy' });
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ code: 'STEP_UP_REQUIRED' });
    expect(await grantState(w)).toMatchObject({ level: 'ask', revisions: 1 });
  });

  it('a lowering during the refresh: the refresh is refused grant_changed and the level stays lowered', async () => {
    const w = await world();
    const proof = await proofFor(w, 'act_within_policy');
    const g = gate();
    __setWispGrantRefreshTestHooks({ beforeUpdate: g.hook });
    const refreshing = refresh(w, { stepUpGrantId: proof, assessmentAutonomy: 'act_within_policy' });
    await g.reached;
    const lowered = await lower(w, 'ask');
    expect(lowered.status).toBe(200);
    g.release();
    const res = await refreshing;
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: 'grant_changed' });
    expect(await grantState(w)).toMatchObject({ level: 'ask', revision: 1, revisions: 1 });
  });

  it('KNOWN LIMIT (plan D15): Ask → Record only → Ask during a refresh is not detected; the refresh succeeds', async () => {
    const w = await world();
    await lower(w, 'ask');
    const proof = await proofFor(w, 'act_within_policy');
    const g = gate();
    __setWispGrantRefreshTestHooks({ beforeUpdate: g.hook });
    const refreshing = refresh(w, { stepUpGrantId: proof, assessmentAutonomy: 'act_within_policy' });
    await g.reached;
    expect((await lower(w, 'record_only')).status).toBe(200);
    expect((await lower(w, 'ask')).status).toBe(200);
    g.release();
    // Current-value equality is the rule: all four values match again, so the raise goes through.
    const res = await refreshing;
    expect(res.status).toBe(200);
    expect(await grantState(w)).toMatchObject({ level: 'act_within_policy', revision: 2 });
  });

  it('2FA off: a refresh that pins Act is 409 step_up_unavailable (raise and unrelated alike); one pinning nothing above Ask passes', async () => {
    const w = await world();
    const proof = await proofFor(w, 'act_within_policy');
    h.enable2fa.value = false;
    const raise = await refresh(w, { stepUpGrantId: proof, assessmentAutonomy: 'act_within_policy' });
    expect(raise.status).toBe(409);
    expect(raise.body).toMatchObject({ code: 'step_up_unavailable' });
    const unrelated = await refresh(w, { stepUpGrantId: proof });
    expect(unrelated.status).toBe(409);
    expect(unrelated.body).toMatchObject({ code: 'step_up_unavailable' });
    expect(await grantState(w)).toMatchObject({ level: 'act_within_policy', revisions: 1 });

    // Control: the same deployment still refreshes a ceiling that pins nothing above Ask.
    const toAsk = await refresh(w, { stepUpGrantId: proof, assessmentAutonomy: 'ask' });
    expect(toAsk.status).toBe(200);
    expect(await grantState(w)).toMatchObject({ level: 'ask', revision: 2, pin: null, proof: 'mfa_disabled' });
  });

  it('an unrelated refresh of an Act grant keeps it at Act and pins Act on the new revision', async () => {
    const w = await world();
    const p = await preview(w);
    expect((p.body.ceilingSnapshot as Record<string, unknown>).assessmentAutonomy, 'the refresh preview copies the pin').toBe('act_within_policy');
    const res = await refresh(w, { stepUpGrantId: await mint(w, p.body.ceilingHash as string) });
    expect(res.status).toBe(200);
    expect(await grantState(w)).toMatchObject({ level: 'act_within_policy', revision: 2, pin: 'act_within_policy' });
    const audits = await q<{ details: Record<string, unknown> }>(sql`
      SELECT details FROM audit_logs WHERE resource_id = ${w.grantId} AND action = 'wisp.grant.refreshed'`);
    expect(audits[0]!.details).not.toHaveProperty('assessmentAutonomy');
  });
});

describe('Lowering is the settings PATCH and takes effect at the next decision and the next last check', () => {
  it('lowered before the decision: the card stays with a person, person:grant:level', async () => {
    const w = await world();
    await seedApprover(w);
    const intentId = await proposeAndDecide(w, { decide: false });
    expect((await lower(w, 'ask')).status).toBe(200);
    expect(await decideWispUnattended(intentId)).toBe('refused');
    const [row] = await q<{ status: string; reason: string | null }>(sql`
      SELECT status, wisp_unattended_reason AS reason FROM action_intents WHERE id = ${intentId}`);
    expect(row).toEqual({ status: 'pending_approval', reason: 'person:grant:level' });
  });

  it('control: not lowered, the same proposal is authorised', async () => {
    const w = await world();
    await seedApprover(w);
    const intentId = await proposeAndDecide(w, { decide: false });
    expect(await decideWispUnattended(intentId)).toBe('authorized');
  });

  it('lowered after the decision: the last check withdraws it, grant:level', async () => {
    const w = await world();
    await seedApprover(w);
    await installFakeAgent(w);
    const intentId = await proposeAndDecide(w);
    const [before] = await q<{ status: string }>(sql`SELECT status FROM action_intents WHERE id = ${intentId}`);
    expect(before!.status, 'the decision authorised it').toBe('approved');
    expect((await lower(w, 'ask')).status).toBe(200);
    expect(await deliverWispUnattended(intentId)).toEqual({ outcome: 'withdrawn', reason: 'grant:level' });
  });
});

describe('B9: a real re-raise makes a new revision, so a waiting authorisation is withdrawn', () => {
  it('Act → Ask (PATCH) → Act (step-up refresh) while an authorisation waits: grant:revision_changed', async () => {
    const w = await world();
    await seedApprover(w);
    await installFakeAgent(w);
    const intentId = await proposeAndDecide(w);
    const [before] = await q<{ status: string }>(sql`SELECT status FROM action_intents WHERE id = ${intentId}`);
    expect(before!.status).toBe('approved');

    expect((await lower(w, 'ask')).status).toBe(200);
    const res = await refresh(w, { stepUpGrantId: await proofFor(w, 'act_within_policy'), assessmentAutonomy: 'act_within_policy' });
    expect(res.status).toBe(200);
    expect(await grantState(w)).toMatchObject({ level: 'act_within_policy', revision: 2 });

    expect(await deliverWispUnattended(intentId)).toEqual({ outcome: 'withdrawn', reason: 'grant:revision_changed' });
  });
});

describe('B11/B27: a preview by grant id evaluates that grant’s own scope', () => {
  it('an org-scoped grant previewed by its id alone is refused Act while only another org is enabled', async () => {
    const w = await world();
    const orgB = await secondOrg(w);
    const scopedId = await orgScopedGrant(w, w.orgId);
    vi.stubEnv('BREEZE_WISP_ACT_ORG_IDS', orgB);
    const p = await call(w, 'GET', `/grants/preview?grantId=${scopedId}&assessmentAutonomy=act_within_policy`);
    expect(p.status, 'acting is not available for the grant’s own org').toBe(400);
    expect(p.body).toMatchObject({ code: 'level_not_available' });
  });

  it('an org-scoped grant previewed by its id alone: the proof for that preview raises it through the refresh', async () => {
    const w = await world();
    await secondOrg(w);
    const scopedId = await orgScopedGrant(w, w.orgId);
    const p = await call(w, 'GET', `/grants/preview?grantId=${scopedId}&assessmentAutonomy=act_within_policy`);
    expect(p.status).toBe(200);
    expect(p.body.scope).toEqual({ partnerId: w.partnerId, orgId: w.orgId });
    expect((p.body.ceilingSnapshot as Record<string, unknown>).orgIds).toEqual([w.orgId]);
    const proof = await mint(w, p.body.ceilingHash as string, w.orgId);
    const res = await call(w, 'POST', `/grants/${scopedId}/refresh`, { stepUpGrantId: proof, assessmentAutonomy: 'act_within_policy' });
    expect(res.status, 'the refresh hashes the same scope the preview did').toBe(200);
    expect(await grantState(w, scopedId)).toMatchObject({ level: 'act_within_policy', revision: 2, pin: 'act_within_policy' });
  });

  it('a preview naming an org other than the grant’s own is refused; naming its own org is the same preview', async () => {
    const w = await world();
    const orgB = await secondOrg(w);
    const scopedId = await orgScopedGrant(w, w.orgId);
    const other = await call(w, 'GET', `/grants/preview?grantId=${scopedId}&orgId=${orgB}`);
    expect(other.status).toBe(400);
    expect(other.body).toMatchObject({ code: 'scope_mismatch' });
    const wideWithOrg = await call(w, 'GET', `/grants/preview?grantId=${w.grantId}&orgId=${w.orgId}`);
    expect(wideWithOrg.status, 'a partner-wide grant is not previewed as one org').toBe(400);
    expect(wideWithOrg.body).toMatchObject({ code: 'scope_mismatch' });

    const own = await call(w, 'GET', `/grants/preview?grantId=${scopedId}&orgId=${w.orgId}`);
    const alone = await call(w, 'GET', `/grants/preview?grantId=${scopedId}`);
    expect(own.status).toBe(200);
    expect(own.body.ceilingHash).toBe(alone.body.ceilingHash);
  });
});

describe('B11/B30: the levels offered follow the grant’s CURRENT reach', () => {
  it('the grantor loses access to the only enabled org but keeps another: both serialisers stop offering Act', async () => {
    const w = await world();
    const orgB = await secondOrg(w);
    await repinPartnerWide(w, [w.orgId, orgB]);
    // armActing listed only the world's org.
    expect(await selectableOnBothSerialisers(w), 'control: the enabled org is still reached').toEqual({ grants: ACT, thread: ACT });

    await getTestDb().execute(sql`
      UPDATE partner_users SET org_access = 'selected', org_ids = ${`{${orgB}}`}::uuid[]
       WHERE user_id = ${w.grantorId} AND partner_id = ${w.partnerId}`);
    expect(await selectableOnBothSerialisers(w)).toEqual({ grants: NO_ACT, thread: NO_ACT });
  });
});

describe('B26/B27: a level change and its audit commit or roll back together', () => {
  it('raise: a response that fails after the change leaves no audit of a change that did not happen', async () => {
    const w = await world();
    await lower(w, 'ask');
    const proof = await proofFor(w, 'act_within_policy');
    h.failResponseRead.value = true;
    const res = await refresh(w, { stepUpGrantId: proof, assessmentAutonomy: 'act_within_policy' });
    h.failResponseRead.value = false;
    expect(res.status).toBe(500);
    const raised = (await grantState(w)).level === 'act_within_policy';
    const audits = await auditsOf(w, 'wisp.grant.refreshed');
    expect({ raised, audits: audits.length }, 'the audit exists exactly when the level changed').toEqual({ raised, audits: raised ? 1 : 0 });
  });

  it('lowering: a response that fails after the change leaves no audit of a change that did not happen', async () => {
    const w = await world();
    h.failResponseRead.value = true;
    const res = await lower(w, 'ask');
    h.failResponseRead.value = false;
    expect(res.status).toBe(500);
    const lowered = (await grantState(w)).level === 'ask';
    const audits = (await auditsOf(w, 'wisp.grant.settings_changed'))
      .filter((a) => (a.details.to as Record<string, unknown> | undefined)?.assessmentAutonomy === 'ask');
    expect({ lowered, audits: audits.length }, 'the audit exists exactly when the level changed').toEqual({ lowered, audits: lowered ? 1 : 0 });
  });

  it('raise: a failure after the audit row, inside the change’s transaction, rolls back the change and the audit', async () => {
    const w = await world();
    await lower(w, 'ask');
    const proof = await proofFor(w, 'act_within_policy');
    __setWispGrantRefreshTestHooks({ failAfterAudit: true });
    const res = await refresh(w, { stepUpGrantId: proof, assessmentAutonomy: 'act_within_policy' });
    expect(res.status).toBe(500);
    expect(await grantState(w)).toMatchObject({ level: 'ask', revision: 1, revisions: 1 });
    expect(await auditsOf(w, 'wisp.grant.refreshed')).toHaveLength(0);
  });

  it('lowering: a failure after the audit row, inside the change’s transaction, rolls back the change and the audit', async () => {
    const w = await world();
    __setWispGrantRefreshTestHooks({ failAfterAudit: true });
    const res = await lower(w, 'ask');
    expect(res.status).toBe(500);
    expect((await grantState(w)).level).toBe('act_within_policy');
    expect(await auditsOf(w, 'wisp.grant.settings_changed')).toHaveLength(0);
  });
});

describe('a grant change runs nothing but its audit row in system scope', () => {
  const TRIGGER = 'zz_test_wrong_revision_pair';

  afterEach(async () => {
    await getTestDb().execute(sql.raw(`DROP TRIGGER IF EXISTS ${TRIGGER} ON wisp_grants`));
    await getTestDb().execute(sql.raw(`DROP FUNCTION IF EXISTS ${TRIGGER}()`));
  });

  it('a refresh whose new revision belongs to another grant fails on the revision foreign key before the switch to system scope', async () => {
    const w = await world();
    await lower(w, 'ask');
    const otherGrant = await orgScopedGrant(w, await secondOrg(w));
    const [other] = await q<{ id: string }>(sql`SELECT current_revision_id AS id FROM wisp_grants WHERE id = ${otherGrant}`);
    const proof = await proofFor(w, 'act_within_policy');

    // A test-only trigger points the refresh's compare-and-set at the other
    // grant's revision: a (revision, grant) pair wisp_grants_current_revision_fk
    // rejects. That constraint is deferred by default, so without an explicit
    // check it would only be judged at COMMIT, after the system-scope switch.
    const uuid = /^[0-9a-f-]{36}$/;
    expect(w.grantId).toMatch(uuid);
    expect(other!.id).toMatch(uuid);
    await getTestDb().execute(sql.raw(`
      CREATE FUNCTION ${TRIGGER}() RETURNS trigger LANGUAGE plpgsql AS $fn$
      BEGIN
        IF NEW.id = '${w.grantId}' AND NEW.current_revision_id IS DISTINCT FROM OLD.current_revision_id THEN
          NEW.current_revision_id := '${other!.id}';
        END IF;
        RETURN NEW;
      END $fn$`));
    await getTestDb().execute(sql.raw(`
      CREATE TRIGGER ${TRIGGER} BEFORE UPDATE ON wisp_grants FOR EACH ROW EXECUTE FUNCTION ${TRIGGER}()`));

    // The flag throws right after the audit row, in system scope. Reaching it
    // means the pair was not yet checked there.
    __setWispGrantRefreshTestHooks({ failAfterAudit: true });
    lastServerError = undefined;
    const res = await refresh(w, { stepUpGrantId: proof, assessmentAutonomy: 'act_within_policy' });
    expect(res.status).toBe(500);

    const err = lastServerError as { message?: string; query?: string; cause?: { code?: string; constraint_name?: string } };
    expect(err?.message, 'the failure came before the post-audit point').not.toContain('injected failure after the grant audit row');
    expect({ query: err?.query, code: err?.cause?.code, constraint: err?.cause?.constraint_name }).toEqual({
      query: 'SET CONSTRAINTS wisp_grants_current_revision_fk IMMEDIATE',
      code: '23503',
      constraint: 'wisp_grants_current_revision_fk',
    });
    expect(await grantState(w)).toMatchObject({ level: 'ask', revision: 1, revisions: 1 });
    expect(await auditsOf(w, 'wisp.grant.refreshed')).toHaveLength(0);
  });
});

describe('B27: a raise proven with a real second factor through the step-up route', () => {
  it('Ask → Act within policy with a proof from POST /auth/mfa/step-up; a proof for another ceiling is refused', async () => {
    const w = await world();
    await lower(w, 'ask');
    const secret = await enrolAuthenticator(w);
    const now = Math.floor(Date.now() / 1000);

    // Control: a real proof for the plain (Ask) ceiling cannot raise.
    const plain = await preview(w, 'ask');
    const wrong = await stepUpThroughRoute(w, secret, plain.body.ceilingHash as string, now);
    expect(wrong.status, 'the factor was accepted').toBe(200);
    const refused = await refresh(w, { stepUpGrantId: wrong.body.stepUpGrantId as string, assessmentAutonomy: 'act_within_policy' });
    expect(refused.status).toBe(403);
    expect(refused.body).toMatchObject({ code: 'STEP_UP_REQUIRED' });
    expect(await grantState(w)).toMatchObject({ level: 'ask', revisions: 1 });

    const p = await preview(w, 'act_within_policy');
    const proof = await stepUpThroughRoute(w, secret, p.body.ceilingHash as string, now + 30);
    expect(proof.status).toBe(200);
    const res = await refresh(w, { stepUpGrantId: proof.body.stepUpGrantId as string, assessmentAutonomy: 'act_within_policy' });
    expect(res.status).toBe(200);
    expect(await grantState(w)).toMatchObject({ level: 'act_within_policy', revision: 2, pin: 'act_within_policy', proof: 'step_up' });
  });
});
