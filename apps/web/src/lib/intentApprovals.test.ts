import { describe, it, expect, vi, beforeEach } from 'vitest';

const getApprovalAssertion = vi.fn();
const getBatchApprovalAssertion = vi.fn();
const runAction = vi.fn();
const fetchWithAuth = vi.fn();
const showToast = vi.fn();
// Spreads the ACTUAL module so `AssertionChallengeError` is the real class:
// `decideIntentApprovalBatch` narrows a refused challenge with `instanceof`,
// and a bare object mock leaves that export undefined, so the branch could
// never be reached and its tests would pass for the wrong reason.
vi.mock('../stores/authenticator', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../stores/authenticator')>()),
  getApprovalAssertion: (...args: unknown[]) => getApprovalAssertion(...args),
  getBatchApprovalAssertion: (...args: unknown[]) => getBatchApprovalAssertion(...args),
}));
vi.mock('./runAction', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./runAction')>();
  return { ...actual, runAction: (...args: unknown[]) => runAction(...args) };
});
vi.mock('../stores/auth', () => ({
  fetchWithAuth: (...args: unknown[]) => fetchWithAuth(...args),
}));
vi.mock('../components/shared/Toast', () => ({
  showToast: (...args: unknown[]) => showToast(...args),
}));

import {
  __resetStepUpGrantCacheForTests,
  CeremonyError,
  closedRequestKind,
  decideIntentApproval,
  decideIntentApprovalBatch,
  decisionCodeErrorKind,
  isSessionMfaRequired,
  authenticatorCodeUsable,
} from './intentApprovals';
import { AssertionChallengeError } from '../stores/authenticator';
import { ActionError } from './runAction';

// The un-mocked implementation, used by the server-rejection tests below so the
// 401/403 handling is exercised for real rather than asserted against a stub.
const actualRunAction = (await vi.importActual<typeof import('./runAction')>('./runAction')).runAction;

const PROOF = { type: 'webauthn_platform', credentialId: 'c1' };

/** The shape @simplewebauthn/browser@13 actually throws for a dismissed Touch ID
 *  sheet: `WebAuthnError extends Error` with name 'NotAllowedError' — NOT a
 *  DOMException. Tests that reject with a DOMException pass for the wrong
 *  reason (the library never delivers one). */
function makeWebAuthnError(): Error {
  return Object.assign(new Error('cancelled'), { name: 'NotAllowedError' });
}

/** Invoke the `request` thunk runAction was handed, so the actual HTTP call is
 *  asserted rather than merely "runAction was called". */
async function invokeCapturedRequest(): Promise<void> {
  const opts = runAction.mock.calls[0][0] as { request: () => Promise<unknown> };
  await opts.request();
}

beforeEach(() => {
  vi.clearAllMocks();
  runAction.mockResolvedValue(undefined);
  getBatchApprovalAssertion.mockResolvedValue(PROOF);
  fetchWithAuth.mockResolvedValue(new Response('{}', { status: 200 }));
});

describe('decideIntentApproval', () => {
  it('approve: POSTs the proof to /mobile/approvals/:id/approve', async () => {
    getApprovalAssertion.mockResolvedValue(PROOF);
    const outcome = await decideIntentApproval('ap-1', 'approve');
    expect(outcome).toBe('decided');
    expect(getApprovalAssertion).toHaveBeenCalledWith('/mobile/approvals', 'ap-1');

    await invokeCapturedRequest();
    expect(fetchWithAuth).toHaveBeenCalledTimes(1);
    const [url, init] = fetchWithAuth.mock.calls[0] as [string, RequestInit & { skipUnauthorizedRetry?: boolean }];
    expect(url).toBe('/mobile/approvals/ap-1/approve');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body as string)).toEqual({ proof: PROOF });
    // The assertion is single-use: fetchWithAuth must not refresh-and-replay it.
    expect(init.skipUnauthorizedRetry).toBe(true);
  });

  it('approve: opts the 401 out of runAction’s silent session-expiry branch', async () => {
    getApprovalAssertion.mockResolvedValue(PROOF);
    await decideIntentApproval('ap-1', 'approve');
    const opts = runAction.mock.calls[0][0] as { treatUnauthorizedAsError?: boolean };
    expect(opts.treatUnauthorizedAsError).toBe(true);
  });

  it('approve: returns needs_device (no POST) when no approver device is registered', async () => {
    const err = new Error('No registered approver device');
    err.name = 'NoApproverDeviceError';
    getApprovalAssertion.mockRejectedValue(err);
    const outcome = await decideIntentApproval('ap-1', 'approve');
    expect(outcome).toBe('needs_device');
    expect(runAction).not.toHaveBeenCalled();
  });

  it('approve: a cancelled ceremony throws CeremonyError without POSTing', async () => {
    getApprovalAssertion.mockRejectedValue(makeWebAuthnError());
    const rejection = await decideIntentApproval('ap-1', 'approve').catch((e: unknown) => e);
    expect(rejection).toBeInstanceOf(CeremonyError);
    expect((rejection as CeremonyError).cause).toMatchObject({ name: 'NotAllowedError' });
    expect(runAction).not.toHaveBeenCalled();
  });

  it('deny: POSTs to /deny with no proof and no ceremony', async () => {
    const outcome = await decideIntentApproval('ap-1', 'deny');
    expect(outcome).toBe('decided');
    expect(getApprovalAssertion).not.toHaveBeenCalled();

    await invokeCapturedRequest();
    const [url, init] = fetchWithAuth.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/mobile/approvals/ap-1/deny');
    const body = JSON.parse(init.body as string);
    expect(body).toEqual({});
    expect(body).not.toHaveProperty('proof');
  });

  it('deny: includes the optional trimmed reason', async () => {
    await decideIntentApproval('ap-1', 'deny', '  Unexpected customer impact  ');

    await invokeCapturedRequest();
    const [, init] = fetchWithAuth.mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(init.body as string)).toEqual({
      reason: 'Unexpected customer impact',
    });
  });
});

describe('decideIntentApproval — supervised scope skips the ceremony (#5600)', () => {
  it('supervised approve: no WebAuthn ceremony, no proof in the body', async () => {
    getApprovalAssertion.mockResolvedValue(PROOF);
    const outcome = await decideIntentApproval('ap-1', 'approve', undefined, 'supervised');
    expect(outcome).toBe('decided');
    expect(getApprovalAssertion).not.toHaveBeenCalled();

    expect(fetchWithAuth).toHaveBeenCalledTimes(1);
    const [url, init] = fetchWithAuth.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/mobile/approvals/ap-1/approve');
    expect(JSON.parse(init.body as string)).toEqual({});
  });

  it('four_eyes approve: still runs the ceremony and POSTs the proof', async () => {
    getApprovalAssertion.mockResolvedValue(PROOF);
    await decideIntentApproval('ap-1', 'approve', undefined, 'four_eyes');
    expect(getApprovalAssertion).toHaveBeenCalledWith('/mobile/approvals', 'ap-1');

    await invokeCapturedRequest();
    const [, init] = fetchWithAuth.mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(init.body as string)).toEqual({ proof: PROOF });
  });

  it('an unknown/absent scope keeps the always-ceremony behaviour', async () => {
    getApprovalAssertion.mockResolvedValue(PROOF);
    await decideIntentApproval('ap-1', 'approve');
    expect(getApprovalAssertion).toHaveBeenCalledTimes(1);
  });

  it('supervised + 403 step_up_required: retries EXACTLY once with the ceremony', async () => {
    // An enforcing partner authenticator policy still demands the step-up.
    // The proofless attempt is the optimistic path, not a decision to bypass.
    runAction.mockImplementation((opts: Parameters<typeof actualRunAction>[0]) => actualRunAction(opts));
    getApprovalAssertion.mockResolvedValue(PROOF);
    fetchWithAuth
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: 'step_up_required', requiredLevel: 3 }), { status: 403 }),
      )
      .mockResolvedValueOnce(new Response('{}', { status: 200 }));

    const outcome = await decideIntentApproval('ap-1', 'approve', undefined, 'supervised');
    expect(outcome).toBe('decided');
    expect(getApprovalAssertion).toHaveBeenCalledTimes(1);
    expect(fetchWithAuth).toHaveBeenCalledTimes(2);
    const [, retryInit] = fetchWithAuth.mock.calls[1] as [string, RequestInit];
    expect(JSON.parse(retryInit.body as string)).toEqual({ proof: PROOF });
    // The first, proofless attempt is an internal retry step — the user must
    // not be told their approval failed when it is about to succeed.
    expect(showToast).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
  });

  it('supervised + 403 step_up_required + no approver device: needs_device, no second POST', async () => {
    runAction.mockImplementation((opts: Parameters<typeof actualRunAction>[0]) => actualRunAction(opts));
    const err = new Error('No registered approver device');
    err.name = 'NoApproverDeviceError';
    getApprovalAssertion.mockRejectedValue(err);
    fetchWithAuth.mockResolvedValue(
      new Response(JSON.stringify({ error: 'step_up_required', requiredLevel: 3 }), { status: 403 }),
    );

    const outcome = await decideIntentApproval('ap-1', 'approve', undefined, 'supervised');
    expect(outcome).toBe('needs_device');
    expect(fetchWithAuth).toHaveBeenCalledTimes(1);
  });

  it('supervised + a non-step-up rejection is surfaced, not retried', async () => {
    runAction.mockImplementation((opts: Parameters<typeof actualRunAction>[0]) => actualRunAction(opts));
    getApprovalAssertion.mockResolvedValue(PROOF);
    fetchWithAuth.mockResolvedValue(
      new Response(JSON.stringify({ error: 'not_sole_approver' }), { status: 403 }),
    );

    const outcome = await decideIntentApproval('ap-1', 'approve', undefined, 'supervised');
    expect(outcome).toBe('not_sole_approver');
    expect(getApprovalAssertion).not.toHaveBeenCalled();
    expect(fetchWithAuth).toHaveBeenCalledTimes(1);
  });

  it('supervised: a transport failure on the optimistic POST is toasted, not silent', async () => {
    // The optimistic attempt runs outside runAction, which is what guarantees
    // a toast on a thrown request everywhere else in this helper. Without its
    // own catch the user would get inline card text only — and the POST must
    // never be retried, since the server may well have received it.
    fetchWithAuth.mockRejectedValue(new TypeError('Failed to fetch'));
    const rejection = await decideIntentApproval('ap-1', 'approve', undefined, 'supervised').catch(
      (e: unknown) => e,
    );
    expect(rejection).toBeInstanceOf(ActionError);
    expect((rejection as ActionError).status).toBe(0);
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
    expect(fetchWithAuth).toHaveBeenCalledTimes(1);
    expect(runAction).not.toHaveBeenCalled();
  });

  it('supervised deny: unchanged — no ceremony, reason carried', async () => {
    await decideIntentApproval('ap-1', 'deny', ' too risky ', 'supervised');
    await invokeCapturedRequest();
    const [url, init] = fetchWithAuth.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/mobile/approvals/ap-1/deny');
    expect(JSON.parse(init.body as string)).toEqual({ reason: 'too risky' });
    expect(getApprovalAssertion).not.toHaveBeenCalled();
  });
});

describe('decideIntentApproval — fresh approver factor (topology M4-D3)', () => {
  beforeEach(() => __resetStepUpGrantCacheForTests());

  /** Seed the module grant cache through the real path: an enforced supervised approve that minted one. */
  async function seedGrant() {
    runAction.mockImplementation((opts: Parameters<typeof actualRunAction>[0]) => actualRunAction(opts));
    getApprovalAssertion.mockResolvedValue(PROOF);
    fetchWithAuth
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: 'step_up_required', requiredLevel: 3 }), { status: 403 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ stepUpGrantId: 'grant-1' }), { status: 200 }));
    await decideIntentApproval('ap-0', 'approve', undefined, 'supervised');
    vi.clearAllMocks();
  }

  it('supervised approve with freshFactor runs the ceremony FIRST and never spends a cached grant', async () => {
    await seedGrant();
    runAction.mockImplementation((opts: Parameters<typeof actualRunAction>[0]) => actualRunAction(opts));
    getApprovalAssertion.mockResolvedValue(PROOF);
    fetchWithAuth.mockResolvedValueOnce(new Response(JSON.stringify({ stepUpGrantId: 'grant-2' }), { status: 200 }));

    const outcome = await decideIntentApproval('ap-1', 'approve', undefined, 'supervised', { freshFactor: true });
    expect(outcome).toBe('decided');
    expect(getApprovalAssertion).toHaveBeenCalledWith('/mobile/approvals', 'ap-1');
    expect(fetchWithAuth).toHaveBeenCalledTimes(1);
    const [url, init] = fetchWithAuth.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/mobile/approvals/ap-1/approve');
    expect(JSON.parse(init.body as string)).toEqual({ proof: PROOF });
  });

  it('a fresh-factor decide never caches a grant for the next card', async () => {
    runAction.mockImplementation((opts: Parameters<typeof actualRunAction>[0]) => actualRunAction(opts));
    getApprovalAssertion.mockResolvedValue(PROOF);
    fetchWithAuth.mockResolvedValueOnce(new Response(JSON.stringify({ stepUpGrantId: 'grant-9' }), { status: 200 }));
    await decideIntentApproval('ap-1', 'approve', undefined, 'supervised', { freshFactor: true });

    vi.clearAllMocks();
    runAction.mockImplementation((opts: Parameters<typeof actualRunAction>[0]) => actualRunAction(opts));
    fetchWithAuth.mockResolvedValueOnce(new Response('{}', { status: 200 }));
    await decideIntentApproval('ap-2', 'approve', undefined, 'supervised');
    const [, init] = fetchWithAuth.mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(init.body as string)).not.toHaveProperty('stepUpGrantId');
  });

  it("maps 403 step_up_required reason 'fresh_mfa_required' to fresh_factor_required, not the register-a-device CTA", async () => {
    runAction.mockImplementation((opts: Parameters<typeof actualRunAction>[0]) => actualRunAction(opts));
    getApprovalAssertion.mockResolvedValue(PROOF);
    fetchWithAuth.mockResolvedValue(new Response(JSON.stringify({ error: 'step_up_required', requiredLevel: 3, reason: 'fresh_mfa_required' }), { status: 403 }));
    const outcome = await decideIntentApproval('ap-1', 'approve', undefined, 'supervised', { freshFactor: true });
    expect(outcome).toBe('fresh_factor_required');
    expect(fetchWithAuth).toHaveBeenCalledTimes(1);
  });

  it("a supervised approve WITHOUT the flag still recovers from 'fresh_mfa_required' with exactly one ceremony", async () => {
    runAction.mockImplementation((opts: Parameters<typeof actualRunAction>[0]) => actualRunAction(opts));
    getApprovalAssertion.mockResolvedValue(PROOF);
    fetchWithAuth
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: 'step_up_required', requiredLevel: 3, reason: 'fresh_mfa_required' }), { status: 403 }))
      .mockResolvedValueOnce(new Response('{}', { status: 200 }));
    expect(await decideIntentApproval('ap-1', 'approve', undefined, 'supervised')).toBe('decided');
    expect(getApprovalAssertion).toHaveBeenCalledTimes(1);
    expect(JSON.parse((fetchWithAuth.mock.calls[1] as [string, RequestInit])[1].body as string)).toEqual({ proof: PROOF });
  });

  it("without the flag, a refusal still maps to needs_device (callers such as the approvals inbox never see the new outcome)", async () => {
    runAction.mockImplementation((opts: Parameters<typeof actualRunAction>[0]) => actualRunAction(opts));
    getApprovalAssertion.mockResolvedValue(PROOF);
    fetchWithAuth.mockResolvedValue(new Response(JSON.stringify({ error: 'step_up_required', requiredLevel: 3, reason: 'fresh_mfa_required' }), { status: 403 }));
    expect(await decideIntentApproval('ap-1', 'approve', undefined, 'four_eyes')).toBe('needs_device');
  });

  it('deny with freshFactor needs no ceremony', async () => {
    await decideIntentApproval('ap-1', 'deny', undefined, 'supervised', { freshFactor: true });
    expect(getApprovalAssertion).not.toHaveBeenCalled();
  });
});

describe('decideIntentApproval server rejections', () => {
  beforeEach(() => {
    runAction.mockImplementation((opts: Parameters<typeof actualRunAction>[0]) => actualRunAction(opts));
    getApprovalAssertion.mockResolvedValue(PROOF);
  });

  it('surfaces a 401 assertion_failed to the user instead of swallowing it', async () => {
    fetchWithAuth.mockResolvedValue(
      new Response(JSON.stringify({ error: 'assertion_failed' }), { status: 401 }),
    );
    const rejection = await decideIntentApproval('ap-1', 'approve').catch((e: unknown) => e);
    expect(rejection).toBeInstanceOf(ActionError);
    expect((rejection as ActionError).status).toBe(401);
    expect((rejection as ActionError).message).toBe('assertion_failed');
    expect(showToast).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'error', message: 'assertion_failed' }),
    );
  });

  it('maps a 403 step_up_required to needs_device with translated copy, not the raw token', async () => {
    fetchWithAuth.mockResolvedValue(
      new Response(JSON.stringify({ error: 'step_up_required', requiredLevel: 3 }), { status: 403 }),
    );
    const outcome = await decideIntentApproval('ap-1', 'approve');
    expect(outcome).toBe('needs_device');
    const toasted = showToast.mock.calls[0][0] as { message: string };
    expect(toasted.message).not.toBe('step_up_required');
    expect(toasted.message).toMatch(/Touch ID/i);
  });

  it('maps a 403 not_sole_approver to its own outcome and copy, not decideFailed', async () => {
    // #2685: the decide handler re-derives sole-operator status at decide time.
    // The POST succeeded — the answer was "somebody else has to approve now" —
    // so the generic "Failed to submit the decision" fallback would be a lie.
    fetchWithAuth.mockResolvedValue(
      new Response(JSON.stringify({ error: 'not_sole_approver' }), { status: 403 }),
    );
    const outcome = await decideIntentApproval('ap-1', 'approve');
    expect(outcome).toBe('not_sole_approver');
    const toasted = showToast.mock.calls[0][0] as { message: string };
    expect(toasted.message).not.toBe('not_sole_approver');
    expect(toasted.message).not.toMatch(/failed to submit the decision/i);
    expect(toasted.message).toMatch(/another approver is now required/i);
  });

  // Review finding #2: a 403 `site_ceiling` used to toast the generic
  // "Failed to submit the decision" fallback (no mapping existed), which is
  // wrong for a refusal that tells the caller exactly why and that retrying
  // will never help.
  it('maps a 403 site_ceiling to translated copy, not the raw token or decideFailed', async () => {
    fetchWithAuth.mockResolvedValue(
      new Response(JSON.stringify({ error: 'site_ceiling' }), { status: 403 }),
    );
    const rejection = await decideIntentApproval('ap-1', 'approve').catch((e: unknown) => e);
    expect(rejection).toBeInstanceOf(ActionError);
    expect((rejection as ActionError).status).toBe(403);
    const toasted = showToast.mock.calls[0][0] as { message: string };
    expect(toasted.message).not.toBe('site_ceiling');
    expect(toasted.message).not.toMatch(/failed to submit the decision/i);
    expect(toasted.message).toMatch(/organization-wide/i);
  });

  it('maps a 403 approver_scope_required to translated copy, not the raw token or decideFailed', async () => {
    fetchWithAuth.mockResolvedValue(
      new Response(JSON.stringify({ error: 'approver_scope_required' }), { status: 403 }),
    );
    const rejection = await decideIntentApproval('ap-1', 'approve').catch((e: unknown) => e);
    expect(rejection).toBeInstanceOf(ActionError);
    const toasted = showToast.mock.calls[0][0] as { message: string };
    expect(toasted.message).not.toMatch(/failed to submit the decision/i);
    expect(toasted.message).toMatch(/partner-level approver/i);
  });

  it('maps a 403 partner_approver_required to translated copy', async () => {
    fetchWithAuth.mockResolvedValue(new Response(JSON.stringify({ error: 'partner_approver_required' }), { status: 403 }));
    await decideIntentApproval('ap-1', 'approve').catch(() => undefined);
    expect((showToast.mock.calls[0][0] as { message: string }).message).toMatch(/someone at the partner needs to approve it/i);
  });

  // #12894: after the expiry reaper closes the row the same decide answers
  // 409 Already expired, still naming the reason.
  it.each([
    [410, 'Expired'],
    [409, 'Already expired'],
  ] as const)('toasts the removed-target sentence once for a %i naming target_removed', async (status, error) => {
    fetchWithAuth.mockResolvedValue(
      new Response(
        JSON.stringify({ error, finalStatus: 'expired', reason: 'target_removed' }),
        { status },
      ),
    );
    const rejection = await decideIntentApproval('ap-1', 'approve').catch((e: unknown) => e);
    expect(rejection).toBeInstanceOf(ActionError);
    expect((rejection as ActionError).status).toBe(status);
    expect(showToast).toHaveBeenCalledTimes(1);
    const toasted = showToast.mock.calls[0][0] as { message: string };
    expect(toasted.message).toBe('The device, session or request this approval was for has been removed.');
  });

  // #13572: approve runs the verification ceremony first, and the challenge
  // for a request whose target was removed answers the decide route's 410.
  // That is the removed-target answer, not a failed verification.
  it('approve: a challenge refused with target_removed toasts the removed-target sentence once and throws the decide ActionError, never a CeremonyError', async () => {
    const refusal = { error: 'Expired', finalStatus: 'expired', reason: 'target_removed' };
    getApprovalAssertion.mockRejectedValue(new AssertionChallengeError('Expired', 410, 'Expired', undefined, undefined, refusal));
    const rejection = await decideIntentApproval('ap-1', 'approve').catch((e: unknown) => e);
    expect(rejection).not.toBeInstanceOf(CeremonyError);
    expect(rejection).toBeInstanceOf(ActionError);
    expect((rejection as ActionError).status).toBe(410);
    expect((rejection as ActionError).body).toEqual(refusal);
    expect(showToast).toHaveBeenCalledTimes(1);
    const toasted = showToast.mock.calls[0][0] as { message: string; type: string };
    expect(toasted.type).toBe('error');
    expect(toasted.message).toBe('The device, session or request this approval was for has been removed.');
    // Nothing was POSTed: the approve cannot succeed.
    expect(runAction).not.toHaveBeenCalled();
    expect(fetchWithAuth).not.toHaveBeenCalled();
  });

  it.each([
    [409, { error: 'Already expired', finalStatus: 'expired' }, 'This request was already decided, or it has expired.'],
    [404, { error: 'Not found' }, 'This request is no longer waiting for your decision.'],
  ])('approve: a challenge answered %i for a closed request says so and never reports a failed verification', async (status, refusal, message) => {
    getApprovalAssertion.mockRejectedValue(
      new AssertionChallengeError(refusal.error, status, refusal.error, undefined, undefined, refusal),
    );
    const rejection = await decideIntentApproval('ap-1', 'approve').catch((e: unknown) => e);
    expect(rejection).toBeInstanceOf(ActionError);
    expect((rejection as ActionError).status).toBe(status);
    expect((rejection as ActionError).body).toEqual(refusal);
    expect(showToast).toHaveBeenCalledTimes(1);
    expect(showToast.mock.calls[0][0]).toEqual({ type: 'error', message });
    expect(fetchWithAuth).not.toHaveBeenCalled();
  });

  it('a decision answered 409 for a request someone else decided is toasted as already decided, not as the raw token', async () => {
    fetchWithAuth.mockResolvedValue(
      new Response(JSON.stringify({ error: 'Already expired', finalStatus: 'expired' }), { status: 409 }),
    );
    await decideIntentApproval('ap-1', 'deny').catch(() => undefined);
    expect(showToast).toHaveBeenCalledTimes(1);
    expect(showToast.mock.calls[0][0]).toMatchObject({ message: 'This request was already decided, or it has expired.' });
  });

  it('a digest_mismatch 409 is not reported as already decided', () => {
    expect(closedRequestKind({ error: 'digest_mismatch' })).toBeNull();
    expect(closedRequestKind({ error: 'diagnostic_access_device_moved', finalStatus: 'expired' })).toBeNull();
  });

  it('approve: any other refused challenge is still a CeremonyError', async () => {
    getApprovalAssertion.mockRejectedValue(
      new AssertionChallengeError('boom', 500, 'boom', undefined, undefined, { error: 'boom' }),
    );
    const rejection = await decideIntentApproval('ap-1', 'approve').catch((e: unknown) => e);
    expect(rejection).toBeInstanceOf(CeremonyError);
    expect(showToast).not.toHaveBeenCalled();
  });

  it('does not show the removed-target sentence for an ordinary 410 expiry', async () => {
    fetchWithAuth.mockResolvedValue(
      new Response(JSON.stringify({ error: 'Expired', finalStatus: 'expired' }), { status: 410 }),
    );
    const rejection = await decideIntentApproval('ap-1', 'deny').catch((e: unknown) => e);
    expect(rejection).toBeInstanceOf(ActionError);
    expect(showToast).toHaveBeenCalledTimes(1);
    const toasted = showToast.mock.calls[0][0] as { message: string };
    expect(toasted.message).not.toMatch(/removed/i);
  });
});

/**
 * An approve can come back HTTP 200 and still not have taken effect: the
 * server refused the linked elevation (its target could not be verified) and
 * denied it. The response says so with `enforcementStatus: 'refused'`.
 */
describe('decideIntentApproval — an approve the server refused', () => {
  const REFUSAL = 'Target identity could not be verified on the device; re-request elevation.';

  beforeEach(() => {
    runAction.mockImplementation((opts: Parameters<typeof actualRunAction>[0]) => actualRunAction(opts));
    getApprovalAssertion.mockResolvedValue(PROOF);
  });

  it('returns refused and shows the reason as an error, never an "approved" toast', async () => {
    fetchWithAuth.mockResolvedValue(
      new Response(
        JSON.stringify({
          approval: { id: 'ap-1', status: 'approved' },
          enforcementStatus: 'refused',
          reason: REFUSAL,
        }),
        { status: 200 },
      ),
    );

    const outcome = await decideIntentApproval('ap-1', 'approve');

    expect(outcome).toBe('refused');
    expect(showToast).toHaveBeenCalledTimes(1);
    const toasted = showToast.mock.calls[0][0] as { type: string; message: string; detail?: string };
    expect(toasted.type).toBe('error');
    expect(toasted.message).toMatch(/your approval was blocked/i);
    expect(toasted.message).not.toMatch(/^action approved$/i);
    expect(toasted.detail).toBe(REFUSAL);
  });

  it('still reports the refusal as an error when the server gave no reason', async () => {
    fetchWithAuth.mockResolvedValue(
      new Response(
        JSON.stringify({ approval: { id: 'ap-1', status: 'approved' }, enforcementStatus: 'refused' }),
        { status: 200 },
      ),
    );

    const outcome = await decideIntentApproval('ap-1', 'approve');

    expect(outcome).toBe('refused');
    expect(showToast).toHaveBeenCalledTimes(1);
    const toasted = showToast.mock.calls[0][0] as { type: string; message: string; detail?: string };
    expect(toasted.type).toBe('error');
    expect(toasted.message).toMatch(/your approval was blocked/i);
    expect(toasted.detail).toBeUndefined();
  });

  it('an approve that took effect is still reported as approved', async () => {
    fetchWithAuth.mockResolvedValue(
      new Response(
        JSON.stringify({ approval: { id: 'ap-1', status: 'approved' }, enforcementStatus: 'pending_dispatch' }),
        { status: 200 },
      ),
    );

    const outcome = await decideIntentApproval('ap-1', 'approve');

    expect(outcome).toBe('decided');
    expect(showToast).toHaveBeenCalledTimes(1);
    expect(showToast).toHaveBeenCalledWith({ type: 'success', message: 'Action approved' });
  });

  it('silentSuccess: an approve that took effect shows no success toast (caller owns the message, #9658)', async () => {
    fetchWithAuth.mockResolvedValue(
      new Response(
        JSON.stringify({ approval: { id: 'ap-1', status: 'approved' }, enforcementStatus: 'pending_dispatch' }),
        { status: 200 },
      ),
    );

    const outcome = await decideIntentApproval('ap-1', 'approve', undefined, 'four_eyes', { silentSuccess: true });

    expect(outcome).toBe('decided');
    expect(showToast).not.toHaveBeenCalled();
  });

  it('silentSuccess does not silence a refused approve', async () => {
    fetchWithAuth.mockResolvedValue(
      new Response(
        JSON.stringify({ approval: { id: 'ap-1', status: 'approved' }, enforcementStatus: 'refused', reason: 'nope' }),
        { status: 200 },
      ),
    );

    const outcome = await decideIntentApproval('ap-1', 'approve', undefined, 'four_eyes', { silentSuccess: true });

    expect(outcome).toBe('refused');
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
  });
});

/**
 * The batch client runs the REAL runAction throughout: every case here turns on
 * how a specific status/token is classified, and a stubbed runAction would
 * assert the stub rather than the classification.
 */
describe('decideIntentApprovalBatch', () => {
  const IDS = ['ap-1', 'ap-2'];

  beforeEach(() => {
    runAction.mockImplementation((opts: Parameters<typeof actualRunAction>[0]) =>
      actualRunAction(opts),
    );
  });

  const batchPosts = () =>
    fetchWithAuth.mock.calls.filter(([url]) => String(url).includes('/batch/decide'));

  const respond = (payload: unknown, status = 200) =>
    fetchWithAuth.mockResolvedValue(new Response(JSON.stringify(payload), { status }));

  const toastMessages = () =>
    showToast.mock.calls.map(([toast]) => toast as { type: string; message: string });

  it('approve: one ceremony, one POST to /batch/decide, per-row outcomes back', async () => {
    const results = [
      { id: 'ap-1', httpStatus: 200, body: { status: 'approved' } },
      { id: 'ap-2', httpStatus: 409, body: { error: 'already_decided' } },
    ];
    respond({ results });

    const outcome = await decideIntentApprovalBatch(IDS, 'approve');

    expect(outcome).toEqual({ outcome: 'decided', results });
    // ONE ceremony for the whole set — the entire point of batching.
    expect(getBatchApprovalAssertion).toHaveBeenCalledTimes(1);
    expect(getBatchApprovalAssertion).toHaveBeenCalledWith('/mobile/approvals', IDS, 'approved');
    expect(getApprovalAssertion).not.toHaveBeenCalled();

    expect(batchPosts()).toHaveLength(1);
    const [url, init] = batchPosts()[0] as [string, RequestInit & { skipUnauthorizedRetry?: boolean }];
    expect(url).toBe('/mobile/approvals/batch/decide');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body as string)).toEqual({
      approvalRequestIds: IDS,
      decision: 'approved',
      proof: PROOF,
    });
    // The batch assertion is single-use, exactly like the single-card one.
    expect(init.skipUnauthorizedRetry).toBe(true);
  });

  it('approve: a PARTIAL result never toasts success', async () => {
    respond({
      results: [
        { id: 'ap-1', httpStatus: 200, body: {} },
        { id: 'ap-2', httpStatus: 410, body: { error: 'expired' } },
      ],
    });

    await decideIntentApprovalBatch(IDS, 'approve');

    expect(toastMessages().filter((toast) => toast.type === 'success')).toEqual([]);
  });

  it('approve: a FULLY successful batch does toast', async () => {
    respond({
      results: [
        { id: 'ap-1', httpStatus: 200, body: {} },
        { id: 'ap-2', httpStatus: 200, body: {} },
      ],
    });

    await decideIntentApprovalBatch(IDS, 'approve');

    expect(toastMessages().filter((toast) => toast.type === 'success')).toHaveLength(1);
  });

  // Paper cut from the pre-release sweep: this toast used to read the
  // singular "Action denied"/"Action approved" no matter how many cards the
  // batch decided.
  it('deny: a fully successful batch of 3 toasts a message naming the count', async () => {
    respond({
      results: [
        { id: 'ap-1', httpStatus: 200, body: {} },
        { id: 'ap-2', httpStatus: 200, body: {} },
        { id: 'ap-3', httpStatus: 200, body: {} },
      ],
    });

    await decideIntentApprovalBatch(['ap-1', 'ap-2', 'ap-3'], 'deny', 'Wrong window');

    const toasts = toastMessages().filter((toast) => toast.type === 'success');
    expect(toasts).toHaveLength(1);
    expect(toasts[0].message).toContain('3');
  });

  it('deny: no ceremony, and the group’s single trimmed reason rides along', async () => {
    respond({ results: [{ id: 'ap-1', httpStatus: 200, body: {} }] });

    await decideIntentApprovalBatch(IDS, 'deny', '  Wrong maintenance window  ');

    expect(getBatchApprovalAssertion).not.toHaveBeenCalled();
    expect(JSON.parse(batchPosts()[0][1].body as string)).toEqual({
      approvalRequestIds: IDS,
      decision: 'denied',
      reason: 'Wrong maintenance window',
    });
  });

  describe('cross_org scope', () => {
    it('approve: sends scope to BOTH the challenge and the decide body', async () => {
      respond({ results: [{ id: 'ap-1', httpStatus: 200, body: {} }] });

      await decideIntentApprovalBatch(IDS, 'approve', undefined, 'cross_org');

      expect(getBatchApprovalAssertion).toHaveBeenCalledWith(
        '/mobile/approvals',
        IDS,
        'approved',
        'cross_org',
      );
      expect(JSON.parse(batchPosts()[0][1].body as string)).toEqual({
        approvalRequestIds: IDS,
        decision: 'approved',
        scope: 'cross_org',
        proof: PROOF,
      });
    });

    it('deny: no challenge, but the scope still reaches the decide body with the reason', async () => {
      respond({ results: [{ id: 'ap-1', httpStatus: 200, body: {} }] });

      await decideIntentApprovalBatch(IDS, 'deny', 'Not this week', 'cross_org');

      expect(getBatchApprovalAssertion).not.toHaveBeenCalled();
      expect(JSON.parse(batchPosts()[0][1].body as string)).toEqual({
        approvalRequestIds: IDS,
        decision: 'denied',
        scope: 'cross_org',
        reason: 'Not this week',
      });
    });

    it('same_org: the challenge call and decide body are exactly what they were before scopes', async () => {
      respond({ results: [{ id: 'ap-1', httpStatus: 200, body: {} }] });

      await decideIntentApprovalBatch(IDS, 'approve', undefined, 'same_org');

      expect(getBatchApprovalAssertion.mock.calls[0]).toEqual(['/mobile/approvals', IDS, 'approved']);
      expect(batchPosts()[0][1].body).toBe(
        JSON.stringify({ approvalRequestIds: IDS, decision: 'approved', proof: PROOF }),
      );
    });
  });

  it('returns needs_device with NO POST when no approver device is registered', async () => {
    const err = new Error('No registered approver device');
    err.name = 'NoApproverDeviceError';
    getBatchApprovalAssertion.mockRejectedValue(err);

    const outcome = await decideIntentApprovalBatch(IDS, 'approve');

    expect(outcome).toEqual({ outcome: 'needs_device' });
    expect(fetchWithAuth).not.toHaveBeenCalled();
  });

  describe('refused at the CHALLENGE, before anything is minted', () => {
    it('maps a 422 batch_not_homogeneous to its own outcome, not a ceremony failure', async () => {
      // The batch challenge route re-validates the set before minting, so a
      // set that drifted is refused HERE. Reporting it as CeremonyError would
      // tell the approver their fingerprint scan failed when the cards moved.
      getBatchApprovalAssertion.mockRejectedValue(
        new AssertionChallengeError('batch_not_homogeneous', 422, 'batch_not_homogeneous'),
      );

      const outcome = await decideIntentApprovalBatch(IDS, 'approve');

      // No `offending` on the error itself (defensive fallback) -> empty.
      expect(outcome).toEqual({ outcome: 'batch_not_homogeneous', offending: [] });
      expect(fetchWithAuth).not.toHaveBeenCalled();
    });

    it('issue #4459 — carries the challenge route\'s offending ids through, not just the token', async () => {
      // The challenge route is where an APPROVE's drift is usually caught
      // (before proof, before the decide POST), so this is the common path
      // for the inbox to learn which cards to deselect — not the decide-time
      // 422 tested below.
      getBatchApprovalAssertion.mockRejectedValue(
        new AssertionChallengeError('batch_not_homogeneous', 422, 'batch_not_homogeneous', ['ap-2']),
      );

      const outcome = await decideIntentApprovalBatch(IDS, 'approve');

      expect(outcome).toEqual({ outcome: 'batch_not_homogeneous', offending: ['ap-2'] });
      expect(fetchWithAuth).not.toHaveBeenCalled();
    });

    it('maps a 403 step_up_required to batch_step_up', async () => {
      getBatchApprovalAssertion.mockRejectedValue(
        new AssertionChallengeError('step_up_required', 403, 'step_up_required'),
      );

      const outcome = await decideIntentApprovalBatch(IDS, 'approve');

      expect(outcome).toEqual({ outcome: 'batch_step_up' });
      expect(fetchWithAuth).not.toHaveBeenCalled();
    });

    it('maps a 400 batch_too_large to its own outcome, not a ceremony failure', async () => {
      // #4460: ApprovalsInbox's client-side APPROVAL_BATCH_MAX guard refuses
      // an oversized group before this ever runs, so this only fires on a
      // stale bundle or a group that grew between render and submit — but it
      // must still be reported honestly rather than as a fingerprint failure.
      getBatchApprovalAssertion.mockRejectedValue(
        new AssertionChallengeError('batch_too_large', 400, 'batch_too_large'),
      );

      const outcome = await decideIntentApprovalBatch(IDS, 'approve');

      expect(outcome).toEqual({ outcome: 'batch_too_large' });
      expect(fetchWithAuth).not.toHaveBeenCalled();
    });

    it('maps a 403 batch_scope_not_permitted to its own outcome — not a ceremony failure, not needs_device', async () => {
      getBatchApprovalAssertion.mockRejectedValue(
        new AssertionChallengeError('batch_scope_not_permitted', 403, 'batch_scope_not_permitted'),
      );

      const outcome = await decideIntentApprovalBatch(IDS, 'approve', undefined, 'cross_org');

      expect(outcome).toEqual({ outcome: 'batch_scope_not_permitted' });
      expect(fetchWithAuth).not.toHaveBeenCalled();
    });

    it('still throws CeremonyError for any OTHER challenge failure', async () => {
      // The two branches above must be narrow: a 500 is a real outage and has
      // to stay a ceremony failure, not be laundered into a tidy outcome.
      getBatchApprovalAssertion.mockRejectedValue(
        new AssertionChallengeError('Could not start verification (500).', 500),
      );

      const rejection = await decideIntentApprovalBatch(IDS, 'approve').catch((e: unknown) => e);

      expect(rejection).toBeInstanceOf(CeremonyError);
      expect(fetchWithAuth).not.toHaveBeenCalled();
    });
  });

  describe('refused at the DECIDE', () => {
    it('maps a 401 reauth_required to batch_step_up with "one at a time" copy', async () => {
      // decideApprovalBatch deliberately does not plumb reauthVerified, so a
      // set demanding re-auth can NEVER clear the ladder in a batch. Treating
      // it as a proof rejection ("Verification was canceled or failed. Try
      // again.") blamed the user for a permanent dead end.
      respond({ error: 'reauth_required' }, 401);

      const outcome = await decideIntentApprovalBatch(IDS, 'approve');

      expect(outcome).toEqual({ outcome: 'batch_step_up' });
      const toasted = toastMessages()[0];
      expect(toasted.message).not.toBe('reauth_required');
      expect(toasted.message).toMatch(/one at a time/i);
    });

    it('maps a 403 step_up_required to batch_step_up, not the single-card copy', async () => {
      respond({ error: 'step_up_required', requiredLevel: 4 }, 403);

      const outcome = await decideIntentApprovalBatch(IDS, 'approve');

      expect(outcome).toEqual({ outcome: 'batch_step_up' });
      const toasted = toastMessages()[0];
      // The single-card remedy ("register a device") is the WRONG advice here.
      expect(toasted.message).toMatch(/one at a time/i);
      expect(toasted.message).not.toMatch(/Touch ID/i);
    });

    it('maps a 422 batch_not_homogeneous and reports the offending ids', async () => {
      respond({ error: 'batch_not_homogeneous', offending: ['ap-2'] }, 422);

      const outcome = await decideIntentApprovalBatch(IDS, 'approve');

      expect(outcome).toEqual({ outcome: 'batch_not_homogeneous', offending: ['ap-2'] });
      expect(toastMessages()[0].message).toMatch(/no longer be decided together/i);
    });

    it('maps a 400 batch_too_large to its own outcome with actionable copy', async () => {
      respond({ error: 'batch_too_large', max: 50 }, 400);

      const outcome = await decideIntentApprovalBatch(IDS, 'approve');

      expect(outcome).toEqual({ outcome: 'batch_too_large' });
      expect(toastMessages()[0].message).toMatch(/too many/i);
    });

    it('maps a 403 batch_scope_not_permitted to its own outcome', async () => {
      respond({ error: 'batch_scope_not_permitted' }, 403);

      const outcome = await decideIntentApprovalBatch(IDS, 'deny', undefined, 'cross_org');

      expect(outcome).toEqual({ outcome: 'batch_scope_not_permitted' });
      // Translated copy, never the bare machine token.
      expect(toastMessages()[0].message).not.toBe('batch_scope_not_permitted');
    });

    it('rethrows a 401 assertion_failed — a real proof rejection is not a step-up', async () => {
      respond({ error: 'assertion_failed' }, 401);

      const rejection = await decideIntentApprovalBatch(IDS, 'approve').catch((e: unknown) => e);

      expect(rejection).toBeInstanceOf(ActionError);
      expect((rejection as ActionError).status).toBe(401);
    });
  });
});

describe('isSessionMfaRequired', () => {
  const body = { error: 'MFA required', code: 'MFA_REQUIRED' };
  it('is true for a 403 ActionError carrying body code MFA_REQUIRED', () => {
    expect(isSessionMfaRequired(new ActionError('x', 403, undefined, body))).toBe(true);
  });
  it('is true when only err.code is MFA_REQUIRED', () => {
    expect(isSessionMfaRequired(new ActionError('x', 403, 'MFA_REQUIRED'))).toBe(true);
  });
  it('is false for other statuses, codes, tokens and non-ActionErrors', () => {
    expect(isSessionMfaRequired(new ActionError('x', 401, undefined, body))).toBe(false);
    expect(isSessionMfaRequired(new ActionError('x', 403, undefined, { error: 'site_ceiling' }))).toBe(false);
    expect(isSessionMfaRequired(new ActionError('x', 403))).toBe(false);
    expect(isSessionMfaRequired(new Error('MFA_REQUIRED'))).toBe(false);
    expect(isSessionMfaRequired(null)).toBe(false);
  });
});

describe('decideIntentApproval — MFA_REQUIRED refusal copy', () => {
  beforeEach(() => {
    runAction.mockImplementation((opts: Parameters<typeof actualRunAction>[0]) => actualRunAction(opts));
    getApprovalAssertion.mockResolvedValue(PROOF);
  });

  it('toasts the sign-in-again copy, not the generic transient MFA message', async () => {
    fetchWithAuth.mockResolvedValue(
      new Response(JSON.stringify({ error: 'MFA required', code: 'MFA_REQUIRED' }), { status: 403 }),
    );
    const rejection = await decideIntentApproval('ap-1', 'approve').catch((e: unknown) => e);
    expect(isSessionMfaRequired(rejection)).toBe(true);
    const toasted = showToast.mock.calls[0][0] as { message: string };
    expect(toasted.message).toMatch(/sign in again/i);
  });
});

/**
 * An approve may carry a code from the approver's authenticator app. The
 * server verifies it (single use) and counts it as the decision's second
 * factor; the client only forwards it, once per approve, and never on a deny.
 */
describe('decideIntentApproval — authenticator code', () => {
  const CODE = '123456';
  const posts = () => fetchWithAuth.mock.calls.filter(([url]) => String(url).includes('/mobile/approvals/ap-1/'));
  const postedBody = (i = 0) => JSON.parse((posts()[i][1] as RequestInit).body as string);

  beforeEach(() => {
    runAction.mockImplementation((opts: Parameters<typeof actualRunAction>[0]) => actualRunAction(opts));
    getApprovalAssertion.mockResolvedValue(PROOF);
  });

  it('four_eyes approve: one ceremony, one POST carrying the proof and the code', async () => {
    const outcome = await decideIntentApproval('ap-1', 'approve', undefined, 'four_eyes', { mfaCode: CODE });
    expect(outcome).toBe('decided');
    expect(getApprovalAssertion).toHaveBeenCalledTimes(1);
    expect(posts()).toHaveLength(1);
    expect(postedBody()).toEqual({ proof: PROOF, reauthMfaCode: CODE });
  });

  it('supervised approve: the code is sent in exactly one POST, with a proof when a device is registered', async () => {
    fetchWithAuth.mockResolvedValue(
      new Response(JSON.stringify({ error: 'step_up_required', requiredLevel: 3 }), { status: 403 }),
    );
    const outcome = await decideIntentApproval('ap-1', 'approve', undefined, 'supervised', { mfaCode: CODE });
    // A code is spent when the server checks it, so it is never resent.
    expect(posts()).toHaveLength(1);
    expect(postedBody()).toEqual({ proof: PROOF, reauthMfaCode: CODE });
    expect(outcome).toBe('needs_device');
  });

  it('supervised approve without an approver device: one proofless POST carrying the code', async () => {
    const err = new Error('No registered approver device');
    err.name = 'NoApproverDeviceError';
    getApprovalAssertion.mockRejectedValue(err);
    const outcome = await decideIntentApproval('ap-1', 'approve', undefined, 'supervised', { mfaCode: CODE });
    expect(outcome).toBe('decided');
    expect(posts()).toHaveLength(1);
    expect(postedBody()).toEqual({ reauthMfaCode: CODE });
  });

  it('a blank code is not sent', async () => {
    await decideIntentApproval('ap-1', 'approve', undefined, 'four_eyes', { mfaCode: '   ' });
    expect(postedBody()).toEqual({ proof: PROOF });
  });

  it('deny never carries a code', async () => {
    await decideIntentApproval('ap-1', 'deny', 'not now', 'four_eyes', { mfaCode: CODE });
    expect(getApprovalAssertion).not.toHaveBeenCalled();
    expect(postedBody()).toEqual({ reason: 'not now' });
  });

  it('a refused code is an inline-classifiable error with copy that says each code works once', async () => {
    fetchWithAuth.mockResolvedValue(
      new Response(
        JSON.stringify({ error: 'Invalid credentials', message: 'Invalid credentials', code: 'invalid_credentials' }),
        { status: 401 },
      ),
    );
    const rejection = await decideIntentApproval('ap-1', 'approve', undefined, 'four_eyes', { mfaCode: CODE })
      .catch((e: unknown) => e);
    expect(decisionCodeErrorKind(rejection)).toBe('codeRejected');
    const toasted = showToast.mock.calls[0][0] as { message: string };
    expect(toasted.message).toMatch(/each code works once/i);
    expect(toasted.message).not.toMatch(/password/i);
  });
});

describe('decisionCodeErrorKind', () => {
  it('maps the code-check refusals of the approve route by their machine code', () => {
    expect(decisionCodeErrorKind(new ActionError('x', 401, 'invalid_credentials', { code: 'invalid_credentials' })))
      .toBe('codeRejected');
    expect(decisionCodeErrorKind(new ActionError('x', 429, 'mfa_check_throttled', {
      error: 'Too many attempts.', message: 'Too many attempts.', code: 'mfa_check_throttled', retryAfter: 60,
    }))).toBe('codeThrottled');
    expect(decisionCodeErrorKind(new ActionError('x', 503, 'mfa_check_unavailable', {
      error: 'down', message: 'down', code: 'mfa_check_unavailable',
    }))).toBe('codeUnavailable');
    expect(decisionCodeErrorKind(new ActionError('x', 403, 'mfa_method_not_permitted', {
      error: 'This MFA method is not permitted', message: 'This MFA method is not permitted', code: 'mfa_method_not_permitted',
    }))).toBe('codeNotPermitted');
  });

  it('leaves every other refusal to the ordinary mapping, whatever its status', () => {
    expect(decisionCodeErrorKind(new ActionError('x', 401, undefined, { error: 'assertion_failed' }))).toBeNull();
    expect(decisionCodeErrorKind(new ActionError('x', 403, 'MFA_REQUIRED', { error: 'MFA required', code: 'MFA_REQUIRED' })))
      .toBeNull();
    // Decide refusals that carry a message beside their token.
    expect(decisionCodeErrorKind(new ActionError('x', 403, undefined, { error: 'site_ceiling', message: 'Org-wide.' })))
      .toBeNull();
    expect(decisionCodeErrorKind(new ActionError('x', 403, undefined, {
      error: 'approver_scope_required', message: 'Partner-level approver needed.',
    }))).toBeNull();
    // A rate limit or an outage that is not the code check.
    expect(decisionCodeErrorKind(new ActionError('x', 429, undefined, { error: 'Too many requests' }))).toBeNull();
    expect(decisionCodeErrorKind(new ActionError('x', 503, undefined, { error: 'audit_unavailable' }))).toBeNull();
    expect(decisionCodeErrorKind(new CeremonyError(new Error('cancelled')))).toBeNull();
    expect(decisionCodeErrorKind(null)).toBeNull();
  });
});

describe('decideIntentApproval — code sent callback and caller copy', () => {
  beforeEach(() => {
    runAction.mockImplementation((opts: Parameters<typeof actualRunAction>[0]) => actualRunAction(opts));
    getApprovalAssertion.mockResolvedValue(PROOF);
  });

  it('reports the code as sent only when the POST carrying it goes out', async () => {
    const onCodeSent = vi.fn();
    getApprovalAssertion.mockRejectedValueOnce(makeWebAuthnError());
    await decideIntentApproval('ap-1', 'approve', undefined, 'four_eyes', { mfaCode: '123456', onCodeSent })
      .catch(() => undefined);
    expect(onCodeSent).not.toHaveBeenCalled();
    expect(fetchWithAuth).not.toHaveBeenCalled();

    await decideIntentApproval('ap-1', 'approve', undefined, 'four_eyes', { mfaCode: '123456', onCodeSent });
    expect(onCodeSent).toHaveBeenCalledTimes(1);
    expect(fetchWithAuth).toHaveBeenCalledTimes(1);
  });

  it('toasts the caller’s own copy for a second-factor refusal', async () => {
    fetchWithAuth.mockResolvedValue(
      new Response(JSON.stringify({ error: 'MFA required', code: 'MFA_REQUIRED' }), { status: 403 }),
    );
    await decideIntentApproval('ap-1', 'approve', undefined, 'four_eyes', { mfaRequiredMessage: 'Enter a code below.' })
      .catch(() => undefined);
    expect((showToast.mock.calls[0][0] as { message: string }).message).toBe('Enter a code below.');
  });
});

describe('decideIntentApprovalBatch — second factor', () => {
  beforeEach(() => {
    runAction.mockImplementation((opts: Parameters<typeof actualRunAction>[0]) => actualRunAction(opts));
  });

  it('a batch challenge refused with MFA_REQUIRED is its own outcome, not a ceremony failure', async () => {
    getBatchApprovalAssertion.mockRejectedValue(
      new AssertionChallengeError('MFA required', 403, 'MFA required', undefined, 'MFA_REQUIRED'),
    );
    const outcome = await decideIntentApprovalBatch(['ap-1', 'ap-2'], 'approve');
    expect(outcome).toEqual({ outcome: 'batch_mfa_required' });
    expect(fetchWithAuth).not.toHaveBeenCalled();
  });

  it('a batch decide refused with MFA_REQUIRED is its own outcome', async () => {
    getBatchApprovalAssertion.mockResolvedValue(PROOF);
    fetchWithAuth.mockResolvedValue(
      new Response(JSON.stringify({ error: 'MFA required', code: 'MFA_REQUIRED' }), { status: 403 }),
    );
    const outcome = await decideIntentApprovalBatch(['ap-1', 'ap-2'], 'approve');
    expect(outcome).toEqual({ outcome: 'batch_mfa_required' });
  });

  it('the batch body never carries a code', async () => {
    getBatchApprovalAssertion.mockResolvedValue(PROOF);
    fetchWithAuth.mockResolvedValue(new Response(JSON.stringify({ results: [] }), { status: 200 }));
    await decideIntentApprovalBatch(['ap-1', 'ap-2'], 'approve');
    const [, init] = fetchWithAuth.mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(init.body as string)).not.toHaveProperty('reauthMfaCode');
  });
});

describe('authenticatorCodeUsable — whether the server takes an authenticator code from this account', () => {
  const cases: Array<[string, Parameters<typeof authenticatorCodeUsable>[0], boolean | undefined]> = [
    ['no signed-in user: unknown', null, undefined],
    ['the server says an authenticator app is enrolled', { mfaEnabled: true, mfaMethod: 'passkey', totpEnrolled: true }, true],
    ['the server says none is enrolled (passkey primary, no backup)', { mfaEnabled: true, mfaMethod: 'passkey', totpEnrolled: false }, false],
    ['the server says none, even for a TOTP primary', { mfaEnabled: true, mfaMethod: 'totp', totpEnrolled: false }, false],
    ['a TOTP primary before the server answered', { mfaEnabled: true, mfaMethod: 'totp' }, true],
    ['an SMS primary', { mfaEnabled: true, mfaMethod: 'sms' }, false],
    ['no MFA at all', { mfaEnabled: false, mfaMethod: null }, false],
    ['a passkey primary before the server answered: unknown', { mfaEnabled: true, mfaMethod: 'passkey' }, undefined],
    ['an enrolled account with no recorded primary: unknown', { mfaEnabled: true, mfaMethod: null }, undefined],
  ];
  for (const [name, user, expected] of cases) {
    it(name, () => {
      expect(authenticatorCodeUsable(user)).toBe(expected);
    });
  }
});

/**
 * #13133: a critical (L4) approve needs a fresh account re-authentication on
 * top of the approver-device proof. The server takes it as `reauthPassword`
 * (or `reauthMfaCode`, which `mfaCode` already sends). The client only
 * forwards the password with one approve; it never retries with it, never
 * sends it on a deny, and never runs the proofless optimistic attempt with it.
 */
describe('decideIntentApproval — critical re-auth password (#13133)', () => {
  const PASSWORD = 'correct horse battery staple';
  const posts = () => fetchWithAuth.mock.calls.filter(([url]) => String(url).includes('/mobile/approvals/ap-1/'));
  const postedBody = (i = 0) => JSON.parse((posts()[i][1] as RequestInit).body as string);

  beforeEach(() => {
    runAction.mockImplementation((opts: Parameters<typeof actualRunAction>[0]) => actualRunAction(opts));
    getApprovalAssertion.mockResolvedValue(PROOF);
  });

  it('four_eyes approve: one ceremony, one POST carrying the proof and the password', async () => {
    const outcome = await decideIntentApproval('ap-1', 'approve', undefined, 'four_eyes', { reauthPassword: PASSWORD });
    expect(outcome).toBe('decided');
    expect(getApprovalAssertion).toHaveBeenCalledTimes(1);
    expect(posts()).toHaveLength(1);
    expect(postedBody()).toEqual({ proof: PROOF, reauthPassword: PASSWORD });
  });

  it('supervised approve: no proofless optimistic attempt; the password goes out in exactly one POST', async () => {
    fetchWithAuth.mockResolvedValue(
      new Response(JSON.stringify({ error: 'step_up_required', requiredLevel: 4 }), { status: 403 }),
    );
    const outcome = await decideIntentApproval('ap-1', 'approve', undefined, 'supervised', { reauthPassword: PASSWORD });
    expect(posts()).toHaveLength(1);
    expect(postedBody()).toEqual({ proof: PROOF, reauthPassword: PASSWORD });
    expect(outcome).toBe('needs_device');
  });

  it('a blank password is not sent', async () => {
    await decideIntentApproval('ap-1', 'approve', undefined, 'four_eyes', { reauthPassword: '   ' });
    expect(postedBody()).toEqual({ proof: PROOF });
  });

  it('a password is sent as typed, surrounding spaces included', async () => {
    await decideIntentApproval('ap-1', 'approve', undefined, 'four_eyes', { reauthPassword: ' pw ' });
    expect(postedBody()).toEqual({ proof: PROOF, reauthPassword: ' pw ' });
  });

  it('deny never carries a password', async () => {
    await decideIntentApproval('ap-1', 'deny', 'not now', 'four_eyes', { reauthPassword: PASSWORD });
    expect(postedBody()).toEqual({ reason: 'not now' });
  });

  it('reports the password as sent only when the POST carrying it goes out', async () => {
    const onCodeSent = vi.fn();
    getApprovalAssertion.mockRejectedValueOnce(makeWebAuthnError());
    await decideIntentApproval('ap-1', 'approve', undefined, 'four_eyes', { reauthPassword: PASSWORD, onCodeSent })
      .catch(() => undefined);
    expect(onCodeSent).not.toHaveBeenCalled();
    await decideIntentApproval('ap-1', 'approve', undefined, 'four_eyes', { reauthPassword: PASSWORD, onCodeSent });
    expect(onCodeSent).toHaveBeenCalledTimes(1);
  });

  it('a refused password is toasted as a password refusal, not as a spent code', async () => {
    fetchWithAuth.mockResolvedValue(
      new Response(
        JSON.stringify({ error: 'Invalid credentials', message: 'Invalid credentials', code: 'invalid_credentials' }),
        { status: 401 },
      ),
    );
    await decideIntentApproval('ap-1', 'approve', undefined, 'four_eyes', { reauthPassword: PASSWORD })
      .catch(() => undefined);
    const toasted = showToast.mock.calls[0][0] as { message: string };
    expect(toasted.message).toMatch(/password/i);
    expect(toasted.message).not.toMatch(/each code works once/i);
  });

  it('a reauth_required refusal is not toasted over the field of a surface that asks for it in place', async () => {
    fetchWithAuth.mockResolvedValue(new Response(JSON.stringify({ error: 'reauth_required' }), { status: 401 }));
    const rejection = await decideIntentApproval('ap-1', 'approve', undefined, 'four_eyes', { reauthRequiredMessage: 'Type it here' })
      .catch((e: unknown) => e);
    expect(rejection).toMatchObject({ status: 401, message: 'Type it here', body: { error: 'reauth_required' } });
    expect(showToast).not.toHaveBeenCalled();
  });

  it('any other refusal is still toasted on a surface with the field', async () => {
    fetchWithAuth.mockResolvedValue(new Response(JSON.stringify({ error: 'assertion_failed' }), { status: 401 }));
    await decideIntentApproval('ap-1', 'approve', undefined, 'four_eyes', { reauthRequiredMessage: 'Type it here' }).catch(() => undefined);
    expect(showToast).toHaveBeenCalledTimes(1);
  });

  it('a reauth_required refusal on a surface that collects nothing says where to approve, not "try again"', async () => {
    fetchWithAuth.mockResolvedValue(new Response(JSON.stringify({ error: 'reauth_required' }), { status: 401 }));
    const rejection = await decideIntentApproval('ap-1', 'approve', undefined, 'four_eyes').catch((e: unknown) => e);
    expect(rejection).toBeInstanceOf(ActionError);
    const toasted = showToast.mock.calls[0][0] as { message: string };
    expect(toasted.message).not.toBe('reauth_required');
    expect(toasted.message).toMatch(/Action approvals/);
  });
});
