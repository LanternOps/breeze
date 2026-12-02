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

const h = vi.hoisted(() => ({ enable2fa: { value: true } }));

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

import { wispRoutes } from '../../routes/wisp';
import { createAccessToken, type TokenPayload } from '../../services/jwt';
import { mintStepUpGrant, wispGrantResourceDigest } from '../../services/mfaStepUpGrant';
import { upsertEntitlementRow } from '../../services/entitlements';
import { __setWispGrantRefreshTestHooks } from '../../services/wisp/grants';
import { decideWispUnattended } from '../../services/wisp/unattendedDecision';
import { deliverWispUnattended } from '../../services/wisp/unattendedDelivery';
import { userEpochs } from './db-utils';
import {
  armActing,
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

/** A real `wisp_grant` step-up for this session, bound to the partner-wide scope and `ceilingHash`. */
async function mint(w: World, ceilingHash: string): Promise<string> {
  const epochs = await userEpochs(w.grantorId);
  const id = await mintStepUpGrant({
    userId: w.grantorId, operation: 'wisp_grant', authEpoch: epochs.authEpoch, mfaEpoch: epochs.mfaEpoch, sid: w.session.sid,
    resourceDigest: wispGrantResourceDigest({ grantorUserId: w.grantorId, partnerId: w.partnerId, orgId: null, requestedCeilingHash: ceilingHash }),
  });
  if (!id) throw new Error('mintStepUpGrant returned null (is the test Redis up?)');
  return id;
}

/** Preview (with `level` named, or none) and mint the proof for exactly that hash. */
async function proofFor(w: World, level?: Level): Promise<string> {
  const p = await preview(w, level);
  expect(p.status, 'the preview answered').toBe(200);
  return mint(w, p.body.ceilingHash as string);
}

const refresh = (w: World, body: { stepUpGrantId: string; assessmentAutonomy?: Level }) =>
  call(w, 'POST', `/grants/${w.grantId}/refresh`, body);

async function grantState(w: World): Promise<{ level: string; revision: number; pin: string | null; revisions: number; proof: string }> {
  const [row] = await q<{ level: string; revision: number; pin: string | null; revisions: number; proof: string }>(sql`
    SELECT g.assessment_autonomy AS level, r.revision, r.ceiling_snapshot->>'assessmentAutonomy' AS pin,
           r.factor_proof->>'method' AS proof,
           (SELECT count(*)::int FROM wisp_grant_revisions WHERE grant_id = g.id) AS revisions
      FROM wisp_grants g JOIN wisp_grant_revisions r ON r.id = g.current_revision_id
     WHERE g.id = ${w.grantId}`);
  return row!;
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
    expect(p.body).toMatchObject({ code: 'LEVEL_NOT_AVAILABLE' });
    const refused = await refresh(w, { stepUpGrantId: proof, assessmentAutonomy: 'act_within_policy' });
    expect(refused.status).toBe(400);
    expect(refused.body).toMatchObject({ code: 'LEVEL_NOT_AVAILABLE' });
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
    expect(res.body).toMatchObject({ code: 'GRANT_CHANGED' });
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
    expect(raise.body).toMatchObject({ code: 'STEP_UP_UNAVAILABLE' });
    const unrelated = await refresh(w, { stepUpGrantId: proof });
    expect(unrelated.status).toBe(409);
    expect(unrelated.body).toMatchObject({ code: 'STEP_UP_UNAVAILABLE' });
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
