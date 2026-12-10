/**
 * Real-Redis coverage for spending a second-factor step-up grant
 * (`provenSecondFactor.ts`): many requests carrying one valid grant all pass
 * the check, then race to spend it at the terminal step, and exactly one wins.
 *
 * The unit suite (`provenSecondFactor.test.ts`) mocks the grant store. Here
 * the grant is minted, validated and spent against the real test Redis
 * (`__tests__/integration/setup` points `getRedis()` at it and flushes it
 * before each test). Only the user's auth/MFA epochs and whether the account
 * holds a factor are stubbed, so no Postgres fixture is needed.
 *
 * Run:
 *   pnpm test-stack up
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts \
 *     src/middleware/provenSecondFactor.integration.test.ts
 */
import '../__tests__/integration/setup';

import { randomUUID } from 'crypto';
import { Hono, type Context } from 'hono';
import { afterAll, describe, expect, it, vi } from 'vitest';

vi.mock('../services/authEpochs', () => ({
  getUserEpochs: vi.fn(async () => ({ authEpoch: 1, mfaEpoch: 2 })),
}));
// A refused grant falls through to "does this account hold a factor?", which
// reads the users row; the account holds one.
vi.mock('../routes/auth/helpers', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../routes/auth/helpers')>()),
  userIsMfaProtected: vi.fn(async () => true),
}));

import { closeRedis } from '../services/redis';
import {
  mintStepUpGrant,
  recoveryKeyRevealResourceDigest,
  validateStepUpGrant,
} from '../services/mfaStepUpGrant';
import {
  checkProvenSecondFactor,
  spendProvenSecondFactor,
  MFA_STEP_UP_REQUIRED_CODE,
  type ProvenFactorTarget,
} from './provenSecondFactor';

const SHOULD_RUN = Boolean(process.env.REDIS_URL || process.env.DATABASE_URL);
const PARALLEL = 16;

function revealApp(userId: string, sid: string, arrivedAtSpend: (n: number) => Promise<void>) {
  const app = new Hono();
  let arrived = 0;
  app.post('/devices/:deviceId/keys/:keyId/reveal', async (c: Context) => {
    // A session without a sign-in factor proof: only the grant can pass it.
    c.set('auth' as never, {
      user: { id: userId, email: 'tech@example.test' },
      principal: { kind: 'user_session' },
      token: { mfa: false, sid },
    } as never);
    const target: ProvenFactorTarget = {
      operation: 'recovery_key_reveal',
      resource: { deviceId: c.req.param('deviceId') ?? '', keyId: c.req.param('keyId') ?? '' },
    };
    const refused = await checkProvenSecondFactor(c, target);
    if (refused) return refused;
    arrived += 1;
    // Hold every request that passed the check until all have, so they all
    // spend the same validated grant at once.
    await arrivedAtSpend(arrived);
    const notSpent = await spendProvenSecondFactor(c);
    if (notSpent) return notSpent;
    return c.json({ revealed: true });
  });
  return app;
}

function barrier(total: number) {
  let release!: () => void;
  const allArrived = new Promise<void>((resolve) => { release = resolve; });
  return (n: number) => {
    if (n === total) release();
    return allArrived;
  };
}

describe.skipIf(!SHOULD_RUN)('second-factor grant spend against the real store', () => {
  afterAll(async () => {
    await closeRedis();
  });

  it('many requests that all passed the check with one grant: exactly one is spent and reveals', async () => {
    const userId = randomUUID();
    const sid = randomUUID();
    const deviceId = randomUUID();
    const keyId = randomUUID();
    const binding = {
      userId,
      operation: 'recovery_key_reveal' as const,
      authEpoch: 1,
      mfaEpoch: 2,
      sid,
      resourceDigest: recoveryKeyRevealResourceDigest({ deviceId, keyId }),
    };
    const grant = await mintStepUpGrant(binding);
    expect(grant).toBeTruthy();

    const app = revealApp(userId, sid, barrier(PARALLEL));
    const responses = await Promise.all(Array.from({ length: PARALLEL }, () => app.request(
      `/devices/${deviceId}/keys/${keyId}/reveal`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ secondFactorGrant: grant }) },
    )));

    const statuses = responses.map((res) => res.status);
    expect(statuses.filter((s) => s === 200)).toHaveLength(1);
    expect(statuses.filter((s) => s === 403)).toHaveLength(PARALLEL - 1);
    const refusals = await Promise.all(responses.filter((res) => res.status === 403).map((res) => res.json()));
    for (const body of refusals) expect(body.code).toBe(MFA_STEP_UP_REQUIRED_CODE);
    await expect(validateStepUpGrant(grant!, binding)).resolves.toBe(false);
  });

  it('a grant for another key is refused at the check and stays unspent for its own key', async () => {
    const userId = randomUUID();
    const sid = randomUUID();
    const deviceId = randomUUID();
    const keyId = randomUUID();
    const binding = {
      userId,
      operation: 'recovery_key_reveal' as const,
      authEpoch: 1,
      mfaEpoch: 2,
      sid,
      resourceDigest: recoveryKeyRevealResourceDigest({ deviceId, keyId }),
    };
    const grant = await mintStepUpGrant(binding);
    expect(grant).toBeTruthy();

    const app = revealApp(userId, sid, async () => undefined);
    const other = await app.request(
      `/devices/${deviceId}/keys/${randomUUID()}/reveal`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ secondFactorGrant: grant }) },
    );
    expect(other.status).toBe(403);
    await expect(validateStepUpGrant(grant!, binding)).resolves.toBe(true);

    const own = await app.request(
      `/devices/${deviceId}/keys/${keyId}/reveal`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ secondFactorGrant: grant }) },
    );
    expect(own.status).toBe(200);
  });
});
