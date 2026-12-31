import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

const { state, userIsMfaProtectedMock, requireFreshMfaStepUpMock, validateStepUpGrantMock, consumeStepUpGrantMock, getUserEpochsMock } = vi.hoisted(() => ({
  state: { enable2fa: true },
  userIsMfaProtectedMock: vi.fn(),
  requireFreshMfaStepUpMock: vi.fn(),
  validateStepUpGrantMock: vi.fn(),
  consumeStepUpGrantMock: vi.fn(),
  getUserEpochsMock: vi.fn(),
}));

vi.mock('../routes/auth/helpers', () => ({
  userIsMfaProtected: userIsMfaProtectedMock,
  requireFreshMfaStepUp: requireFreshMfaStepUpMock,
}));
vi.mock('../routes/auth/schemas', () => ({
  get ENABLE_2FA() { return state.enable2fa; },
}));
vi.mock('../services/authEpochs', () => ({ getUserEpochs: getUserEpochsMock }));
vi.mock('../services/mfaStepUpGrant', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/mfaStepUpGrant')>()),
  validateStepUpGrant: validateStepUpGrantMock,
  consumeStepUpGrant: consumeStepUpGrantMock,
}));

import {
  checkProvenSecondFactor,
  spendProvenSecondFactor,
  sessionProofSatisfiesGate,
  PROVEN_FACTOR_FRESHNESS,
  PROVEN_FACTOR_CODE_RATE_LIMIT_PREFIX,
  PROVEN_FACTOR_ENROLLMENT_MESSAGE,
  PROVEN_FACTOR_STEP_UP_MESSAGE,
  PROVEN_FACTOR_TWO_FACTOR_DISABLED_MESSAGE,
  type ProvenFactorTarget,
} from './provenSecondFactor';
import { recoveryCredentialMintResourceDigest, recoveryKeyRevealResourceDigest } from '../services/mfaStepUpGrant';

const DEVICE_ID = '22222222-2222-4222-8222-222222222222';
const KEY_ID = '33333333-3333-4333-8333-333333333333';
const GRANT_ID = '44444444-4444-4444-8444-444444444444';
const REVEAL: ProvenFactorTarget = { operation: 'recovery_key_reveal', resource: { deviceId: DEVICE_ID, keyId: KEY_ID } };

type AuthOverride = {
  token?: Record<string, unknown> | null;
  principal?: { kind: string };
  noAuth?: boolean;
};

let handlerRuns = 0;

function buildApp(auth: AuthOverride = {}, target: ProvenFactorTarget = REVEAL, opts: { spend?: boolean } = {}) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    if (!auth.noAuth) {
      c.set('auth', {
        user: { id: 'user-1', email: 'tech@example.com' },
        token: auth.token === undefined ? { mfa: true, mfa_src: 'factor', sid: 'sid-1', aep: 3, mep: 5 } : auth.token,
        principal: auth.principal ?? { kind: 'user_session' },
      } as any);
    }
    await next();
  });
  app.post('/act', async (c) => {
    const refused = await checkProvenSecondFactor(c, target);
    if (refused) return refused;
    if (opts.spend !== false) {
      const notSpent = await spendProvenSecondFactor(c);
      if (notSpent) return notSpent;
    }
    handlerRuns += 1;
    return c.json({ ok: true });
  });
  return app;
}

function post(app: Hono, body?: Record<string, unknown>) {
  return app.request('/act', {
    method: 'POST',
    ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
  });
}

const POLICY = { mfa: true, mfa_src: 'policy', sid: 'sid-1', aep: 3, mep: 5 };
const IDP = { mfa: true, mfa_src: 'idp', sid: 'sid-1', aep: 3, mep: 5 };

describe('sessionProofSatisfiesGate', () => {
  it('the default setting accepts a factor Breeze verified at sign-in', () => {
    expect(PROVEN_FACTOR_FRESHNESS).toBe('sign_in');
    expect(sessionProofSatisfiesGate({ mfa: true, mfa_src: 'factor' })).toBe(true);
  });

  it("'sign_in': only a Breeze-verified factor counts", () => {
    expect(sessionProofSatisfiesGate({ mfa: true, mfa_src: 'factor' }, 'sign_in')).toBe(true);
    expect(sessionProofSatisfiesGate({ mfa: true, mfa_src: 'idp' }, 'sign_in')).toBe(false);
    expect(sessionProofSatisfiesGate({ mfa: true, mfa_src: 'policy' }, 'sign_in')).toBe(false);
    expect(sessionProofSatisfiesGate({ mfa: true }, 'sign_in')).toBe(false);
  });

  it("'per_action': no sign-in proof counts, every action needs a fresh one", () => {
    expect(sessionProofSatisfiesGate({ mfa: true, mfa_src: 'factor' }, 'per_action')).toBe(false);
    expect(sessionProofSatisfiesGate({ mfa: true, mfa_src: 'idp' }, 'per_action')).toBe(false);
  });
});

describe('checkProvenSecondFactor', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.enable2fa = true;
    handlerRuns = 0;
    userIsMfaProtectedMock.mockResolvedValue(true);
    requireFreshMfaStepUpMock.mockResolvedValue(null);
    validateStepUpGrantMock.mockResolvedValue(true);
    consumeStepUpGrantMock.mockResolvedValue(true);
    getUserEpochsMock.mockReset();
    getUserEpochsMock.mockResolvedValue({ authEpoch: 3, mfaEpoch: 5 });
  });

  it('passes a session whose factor Breeze verified at sign-in, without reading a proof', async () => {
    const res = await post(buildApp());
    expect(res.status).toBe(200);
    expect(userIsMfaProtectedMock).not.toHaveBeenCalled();
    expect(validateStepUpGrantMock).not.toHaveBeenCalled();
  });

  it.each([
    ['a factor reset', { authEpoch: 3, mfaEpoch: 6 }],
    ['a sign-out everywhere', { authEpoch: 4, mfaEpoch: 5 }],
    ['an unreadable user', null],
  ])('refuses at the terminal step a sign-in factor session after %s lands between the check and the spend', async (_label, live) => {
    getUserEpochsMock.mockResolvedValue(live);
    const res = await post(buildApp());
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe('MFA_STEP_UP_REQUIRED');
    expect(handlerRuns).toBe(0);
  });

  it.each([
    ['a factor reset', { authEpoch: 3, mfaEpoch: 6 }],
    ['a sign-out everywhere', { authEpoch: 4, mfaEpoch: 5 }],
    ['an unreadable user', null],
  ])('refuses at the terminal step a fresh code after %s lands between the check and the spend', async (_label, live) => {
    getUserEpochsMock.mockResolvedValue(live);
    const res = await post(buildApp({ token: POLICY }), { reauthMfaCode: '123456' });
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe('MFA_STEP_UP_REQUIRED');
    expect(handlerRuns).toBe(0);
  });

  it('answers 401 with no auth context', async () => {
    expect((await post(buildApp({ noAuth: true }))).status).toBe(401);
  });

  it('refuses any principal that is not an interactive user session', async () => {
    const res = await post(buildApp({ principal: { kind: 'api_key' } }));
    expect(res.status).toBe(403);
    expect(handlerRuns).toBe(0);
  });

  describe('refusal messages', () => {
    it('asks a single-sign-on session to confirm a Breeze factor, naming the action and resource, and never to sign in again', async () => {
      const res = await post(buildApp({ token: IDP }));
      expect(res.status).toBe(403);
      const body = await res.json();
      expect(body.code).toBe('MFA_STEP_UP_REQUIRED');
      expect(body.error).toBe(PROVEN_FACTOR_STEP_UP_MESSAGE);
      expect(body.error).not.toMatch(/sign in again/i);
      expect(body.error).toMatch(/single sign-on/i);
      expect(body.stepUp).toEqual({ operation: 'recovery_key_reveal', resource: { deviceId: DEVICE_ID, keyId: KEY_ID } });
    });

    it('tells a user with no factor to set one up, with the action named', async () => {
      userIsMfaProtectedMock.mockResolvedValue(false);
      const res = await post(buildApp({ token: IDP }));
      expect(res.status).toBe(403);
      const body = await res.json();
      expect(body.code).toBe('MFA_FACTOR_ENROLLMENT_REQUIRED');
      expect(body.error).toBe(PROVEN_FACTOR_ENROLLMENT_MESSAGE);
      expect(body.stepUp).toEqual({ operation: 'recovery_key_reveal', resource: { deviceId: DEVICE_ID, keyId: KEY_ID } });
    });

    it('with two-factor authentication turned off, says the action needs it and does not ask the user to set up a factor', async () => {
      state.enable2fa = false;
      userIsMfaProtectedMock.mockResolvedValue(false);
      const res = await post(buildApp({ token: POLICY }));
      expect(res.status).toBe(403);
      const body = await res.json();
      expect(body.code).toBe('TWO_FACTOR_DISABLED');
      expect(body.error).toBe(PROVEN_FACTOR_TWO_FACTOR_DISABLED_MESSAGE);
      expect(body.error).not.toMatch(/set up|profile/i);
      expect(body.stepUp).toBeUndefined();
    });

    it('with two-factor authentication turned off, a user who holds a factor gets the same answer when no code is sent', async () => {
      state.enable2fa = false;
      const res = await post(buildApp({ token: POLICY }));
      expect((await res.json()).code).toBe('TWO_FACTOR_DISABLED');
    });
  });

  describe('fresh authenticator code', () => {
    it('verifies the code for the signed-in user on the shared budget, with a 400 on a wrong code', async () => {
      const res = await post(buildApp({ token: POLICY }), { reauthMfaCode: ' 123456 ' });
      expect(res.status).toBe(200);
      expect(requireFreshMfaStepUpMock).toHaveBeenCalledWith(expect.anything(), 'user-1', '123456', PROVEN_FACTOR_CODE_RATE_LIMIT_PREFIX, { rejectionStatus: 400 });
    });

    it('still accepts a code with two-factor authentication turned off (who passes is unchanged)', async () => {
      state.enable2fa = false;
      const res = await post(buildApp({ token: POLICY }), { reauthMfaCode: '123456' });
      expect(res.status).toBe(200);
    });

    it.each([
      ['throttled', 429, { code: 'MFA_CHECK_THROTTLED' }],
      ['unavailable', 503, { code: 'MFA_CHECK_UNAVAILABLE' }],
      ['method not permitted', 403, { code: 'mfa_method_not_permitted' }],
      ['wrong code', 400, { code: 'invalid_credentials' }],
    ])('passes the code check refusal through unchanged (%s)', async (_label, status, body) => {
      requireFreshMfaStepUpMock.mockImplementation(async (c: any) => c.json(body, status));
      const res = await post(buildApp({ token: POLICY }), { reauthMfaCode: '123456' });
      expect(res.status).toBe(status);
      expect(await res.json()).toEqual(body);
      expect(handlerRuns).toBe(0);
    });

    it('ignores an over-long or non-string code and asks for a step-up', async () => {
      const long = await post(buildApp({ token: POLICY }), { reauthMfaCode: 'x'.repeat(65) });
      expect((await long.json()).code).toBe('MFA_STEP_UP_REQUIRED');
      const numeric = await post(buildApp({ token: POLICY }), { reauthMfaCode: 123456 });
      expect((await numeric.json()).code).toBe('MFA_STEP_UP_REQUIRED');
      expect(requireFreshMfaStepUpMock).not.toHaveBeenCalled();
    });

    it('never checks a code for a user with no factor', async () => {
      userIsMfaProtectedMock.mockResolvedValue(false);
      const res = await post(buildApp({ token: POLICY }), { reauthMfaCode: '123456' });
      expect((await res.json()).code).toBe('MFA_FACTOR_ENROLLMENT_REQUIRED');
      expect(requireFreshMfaStepUpMock).not.toHaveBeenCalled();
    });
  });

  describe('operation-bound step-up grant', () => {
    const revealBinding = {
      userId: 'user-1',
      operation: 'recovery_key_reveal',
      authEpoch: 3,
      mfaEpoch: 5,
      sid: 'sid-1',
      resourceDigest: recoveryKeyRevealResourceDigest({ deviceId: DEVICE_ID, keyId: KEY_ID }),
    };

    it('validates the grant against the action, the target, this session and the live epochs, then spends it once', async () => {
      const res = await post(buildApp({ token: IDP }), { secondFactorGrant: GRANT_ID });
      expect(res.status).toBe(200);
      expect(validateStepUpGrantMock).toHaveBeenCalledWith(GRANT_ID, revealBinding);
      expect(consumeStepUpGrantMock).toHaveBeenCalledWith(GRANT_ID, revealBinding);
      expect(validateStepUpGrantMock.mock.invocationCallOrder[0]!).toBeLessThan(consumeStepUpGrantMock.mock.invocationCallOrder[0]!);
      expect(requireFreshMfaStepUpMock).not.toHaveBeenCalled();
    });

    it('binds a credential mint to its kind and target', async () => {
      const target: ProvenFactorTarget = { operation: 'recovery_credential_mint', resource: { kind: 'bmr_token', snapshotId: DEVICE_ID } };
      await post(buildApp({ token: POLICY }, target), { secondFactorGrant: GRANT_ID });
      expect(validateStepUpGrantMock).toHaveBeenCalledWith(GRANT_ID, expect.objectContaining({
        operation: 'recovery_credential_mint',
        resourceDigest: recoveryCredentialMintResourceDigest({ kind: 'bmr_token', snapshotId: DEVICE_ID }),
      }));
    });

    it('does not spend the grant when the route refuses before its terminal step', async () => {
      const res = await post(buildApp({ token: IDP }, REVEAL, { spend: false }), { secondFactorGrant: GRANT_ID });
      expect(res.status).toBe(200);
      expect(consumeStepUpGrantMock).not.toHaveBeenCalled();
    });

    it('answers a stale, replayed or mismatched grant with the step-up request', async () => {
      validateStepUpGrantMock.mockResolvedValue(false);
      const res = await post(buildApp({ token: IDP }), { secondFactorGrant: GRANT_ID });
      expect(res.status).toBe(403);
      expect((await res.json()).code).toBe('MFA_STEP_UP_REQUIRED');
      expect(consumeStepUpGrantMock).not.toHaveBeenCalled();
      expect(handlerRuns).toBe(0);
    });

    it('refuses when the grant was spent between the check and the terminal step', async () => {
      consumeStepUpGrantMock.mockResolvedValue(false);
      const res = await post(buildApp({ token: IDP }), { secondFactorGrant: GRANT_ID });
      expect(res.status).toBe(403);
      const body = await res.json();
      expect(body.code).toBe('MFA_STEP_UP_REQUIRED');
      expect(body.stepUp.operation).toBe('recovery_key_reveal');
      expect(handlerRuns).toBe(0);
    });

    it('spends the grant against the epochs read at the terminal step, not those read at the check', async () => {
      getUserEpochsMock
        .mockResolvedValueOnce({ authEpoch: 3, mfaEpoch: 5 })
        .mockResolvedValueOnce({ authEpoch: 4, mfaEpoch: 5 });
      await post(buildApp({ token: IDP }), { secondFactorGrant: GRANT_ID });
      expect(validateStepUpGrantMock).toHaveBeenCalledWith(GRANT_ID, revealBinding);
      expect(consumeStepUpGrantMock).toHaveBeenCalledWith(GRANT_ID, { ...revealBinding, authEpoch: 4 });
    });

    it('spends the grant against the epochs as they are at the terminal step, so a factor reset after the check refuses it', async () => {
      getUserEpochsMock
        .mockResolvedValueOnce({ authEpoch: 3, mfaEpoch: 5 })
        .mockResolvedValueOnce({ authEpoch: 3, mfaEpoch: 6 });
      await post(buildApp({ token: IDP }), { secondFactorGrant: GRANT_ID });
      expect(validateStepUpGrantMock).toHaveBeenCalledWith(GRANT_ID, revealBinding);
      expect(consumeStepUpGrantMock).toHaveBeenCalledWith(GRANT_ID, { ...revealBinding, mfaEpoch: 6 });
    });

    it('does not spend the grant and refuses when the epochs cannot be read at the terminal step', async () => {
      getUserEpochsMock
        .mockResolvedValueOnce({ authEpoch: 3, mfaEpoch: 5 })
        .mockResolvedValueOnce(null);
      const res = await post(buildApp({ token: IDP }), { secondFactorGrant: GRANT_ID });
      expect(res.status).toBe(403);
      expect((await res.json()).code).toBe('MFA_STEP_UP_REQUIRED');
      expect(consumeStepUpGrantMock).not.toHaveBeenCalled();
      expect(handlerRuns).toBe(0);
    });

    it('answers 503 when the epochs cannot be read', async () => {
      getUserEpochsMock.mockResolvedValue(null);
      const res = await post(buildApp({ token: IDP }), { secondFactorGrant: GRANT_ID });
      expect(res.status).toBe(503);
      expect(handlerRuns).toBe(0);
    });

    it('ignores a value that is not a uuid', async () => {
      const res = await post(buildApp({ token: IDP }), { secondFactorGrant: 'not-a-grant' });
      expect((await res.json()).code).toBe('MFA_STEP_UP_REQUIRED');
      expect(validateStepUpGrantMock).not.toHaveBeenCalled();
    });
  });

  it('refuses to spend when no check ran for this request', async () => {
    const app = new Hono();
    app.post('/act', async (c) => (await spendProvenSecondFactor(c)) ?? c.json({ ok: true }));
    const res = await app.request('/act', { method: 'POST' });
    expect(res.status).toBe(403);
  });
});
