import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n, loadLocale } from '@/lib/i18n';

const { webauthnMocks } = vi.hoisted(() => ({
  webauthnMocks: {
    startAuthentication: vi.fn(),
    startRegistration: vi.fn(),
  },
}));

vi.mock('@simplewebauthn/browser', () => ({
  startAuthentication: webauthnMocks.startAuthentication,
  startRegistration: webauthnMocks.startRegistration,
}));

import {
  AssertionChallengeError,
  getApprovalAssertion,
  getBatchApprovalAssertion,
  listApproverDevices,
  registerApproverDevice,
  revokeApproverDevice,
} from './authenticator';

const makeResponse = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({
    ok,
    status,
    json: vi.fn().mockResolvedValue(payload),
  }) as unknown as Response;

describe('authenticator store approver helpers', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.removeItem('breeze-auth');
  });

  it('registerApproverDevice (password path) mints a grant, fetches options, runs startRegistration, and posts the attestation', async () => {
    const options = {
      challenge: 'reg-challenge-b64url',
      rp: { id: 'breeze.example', name: 'Breeze' },
      user: { id: 'user-1', name: 'tech', displayName: 'Tech' },
      authenticatorSelection: { authenticatorAttachment: 'platform' },
    };
    const attResp = {
      id: 'cred-1',
      rawId: 'cred-1',
      type: 'public-key',
      response: { attestationObject: 'att', clientDataJSON: 'cdj' },
      clientExtensionResults: {},
    };
    webauthnMocks.startRegistration.mockResolvedValueOnce(attResp);
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(makeResponse({ registerGrantId: 'g-1' }))
      .mockResolvedValueOnce(makeResponse(options))
      .mockResolvedValueOnce(makeResponse({ success: true }));
    vi.stubGlobal('fetch', fetchMock);

    await registerApproverDevice('My laptop', { method: 'password', password: 'hunter2!' });

    // Step 1: mint the register grant via the password re-auth path
    expect(fetchMock.mock.calls[0][0]).toContain('/authenticator/register-grant');
    expect(JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string)).toEqual({
      currentPassword: 'hunter2!',
    });

    // Step 2: options request, threading the minted grant
    expect(fetchMock.mock.calls[1][0]).toContain('/authenticator/devices/webauthn/options');
    expect(fetchMock.mock.calls[1][1]).toMatchObject({ method: 'POST' });
    expect(JSON.parse((fetchMock.mock.calls[1][1] as RequestInit).body as string)).toEqual({
      registerGrantId: 'g-1',
    });

    // Step 3: startRegistration called with { optionsJSON }
    expect(webauthnMocks.startRegistration).toHaveBeenCalledWith({ optionsJSON: options });

    // Step 4: verify request carries the grant, label, and the attestation response
    expect(fetchMock.mock.calls[2][0]).toContain('/authenticator/devices/webauthn/verify');
    expect(fetchMock.mock.calls[2][1]).toMatchObject({ method: 'POST' });
    expect(JSON.parse((fetchMock.mock.calls[2][1] as RequestInit).body as string)).toEqual({
      registerGrantId: 'g-1',
      label: 'My laptop',
      response: attResp,
    });
  });

  it('listApproverDevices GETs the collection and unwraps the { devices } envelope', async () => {
    // The real route returns `{ devices: [...] }` — the store must unwrap it.
    const devices = [{ id: 'd1', label: 'Laptop' }];
    const fetchMock = vi.fn().mockResolvedValueOnce(makeResponse({ devices }));
    vi.stubGlobal('fetch', fetchMock);

    const result = await listApproverDevices();

    expect(fetchMock.mock.calls[0][0]).toContain('/me/approver-devices');
    expect(result).toEqual(devices);
  });

  it('registerApproverDevice REJECTS on a non-2xx verify (no false success)', async () => {
    webauthnMocks.startRegistration.mockResolvedValueOnce({ id: 'cred-1', response: {} });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(makeResponse({ registerGrantId: 'g-2' })) // mint ok
      .mockResolvedValueOnce(makeResponse({ challenge: 'c' })) // options ok
      .mockResolvedValueOnce(makeResponse({ error: 'challenge expired' }, false, 400)); // verify fails
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      registerApproverDevice('My laptop', { method: 'password', password: 'hunter2!' })
    ).rejects.toThrow(/challenge expired|registration failed/i);
  });

  it('registerApproverDevice REJECTS on a non-2xx options response', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(makeResponse({ registerGrantId: 'g-3' })) // mint ok
      .mockResolvedValueOnce(makeResponse({ error: 'nope' }, false, 401)); // options fails
    vi.stubGlobal('fetch', fetchMock);
    await expect(
      registerApproverDevice('x', { method: 'password', password: 'hunter2!' })
    ).rejects.toThrow();
    expect(webauthnMocks.startRegistration).not.toHaveBeenCalled();
  });

  it('listApproverDevices throws on a server error (no empty-list masking)', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(makeResponse({ error: 'boom' }, false, 500));
    vi.stubGlobal('fetch', fetchMock);
    await expect(listApproverDevices()).rejects.toThrow(/load approver devices/i);
  });

  it('getApprovalAssertion throws a NON-NoApproverDeviceError on a server failure (no silent L1)', async () => {
    // A 500 on the challenge must NOT be misread as the device-less case.
    const fetchMock = vi.fn().mockResolvedValueOnce(makeResponse({ error: 'redis down' }, false, 500));
    vi.stubGlobal('fetch', fetchMock);
    await expect(getApprovalAssertion('/pam/elevation-requests', 'req-z')).rejects.toMatchObject({
      name: expect.not.stringMatching(/NoApproverDeviceError/),
    });
    expect(webauthnMocks.startAuthentication).not.toHaveBeenCalled();
  });

  it('issue #4459 — getBatchApprovalAssertion carries the 422 batch_not_homogeneous response\'s offending ids onto AssertionChallengeError', async () => {
    // Previously only `token`/`status` survived onto AssertionChallengeError;
    // `offending` was read off the body but discarded, so the batch challenge
    // path (the common APPROVE case — it re-validates before minting) could
    // never tell the inbox which cards drifted.
    const fetchMock = vi.fn().mockResolvedValueOnce(
      makeResponse({ error: 'batch_not_homogeneous', offending: ['ap-2', 'ap-3'] }, false, 422),
    );
    vi.stubGlobal('fetch', fetchMock);

    const rejection = await getBatchApprovalAssertion('/mobile/approvals', ['ap-1', 'ap-2', 'ap-3'], 'approved')
      .catch((e: unknown) => e);

    expect(rejection).toBeInstanceOf(AssertionChallengeError);
    expect((rejection as AssertionChallengeError).token).toBe('batch_not_homogeneous');
    expect((rejection as AssertionChallengeError).offending).toEqual(['ap-2', 'ap-3']);
    expect(webauthnMocks.startAuthentication).not.toHaveBeenCalled();
  });

  // #13572: a challenge refused because the request's target was removed
  // keeps the server's body, so the caller can say why rather than report a
  // failed verification.
  it('getApprovalAssertion carries a refused challenge\'s body onto AssertionChallengeError', async () => {
    const refusal = { error: 'Expired', finalStatus: 'expired', reason: 'target_removed' };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(makeResponse(refusal, false, 410)));

    const rejection = await getApprovalAssertion('/mobile/approvals', 'ap-1').catch((e: unknown) => e);

    expect(rejection).toBeInstanceOf(AssertionChallengeError);
    expect((rejection as AssertionChallengeError).status).toBe(410);
    expect((rejection as AssertionChallengeError).body).toEqual(refusal);
    expect(webauthnMocks.startAuthentication).not.toHaveBeenCalled();
  });

  describe('getBatchApprovalAssertion scope', () => {
    const challengeBody = () =>
      JSON.parse(String((vi.mocked(fetch).mock.calls[0]?.[1] as RequestInit | undefined)?.body));

    beforeEach(() => {
      // A server refusal ends the call right after the POST — the body is all
      // these cases assert, and no ceremony is needed to see it.
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(makeResponse({ error: 'batch_not_homogeneous' }, false, 422)),
      );
    });

    it('sends scope: cross_org in the challenge body when asked (it is folded into the challenge key)', async () => {
      await getBatchApprovalAssertion('/mobile/approvals', ['ap-1', 'ap-2'], 'approved', 'cross_org')
        .catch(() => undefined);

      expect(challengeBody()).toEqual({
        approvalRequestIds: ['ap-1', 'ap-2'],
        decision: 'approved',
        scope: 'cross_org',
      });
    });

    it.each([
      ['omitted', undefined],
      ['same_org', 'same_org' as const],
    ])('keeps the same-org body byte-identical when scope is %s', async (_label, scope) => {
      await getBatchApprovalAssertion('/mobile/approvals', ['ap-1'], 'denied', scope)
        .catch(() => undefined);

      const raw = String((vi.mocked(fetch).mock.calls[0]?.[1] as RequestInit | undefined)?.body);
      expect(raw).toBe(JSON.stringify({ approvalRequestIds: ['ap-1'], decision: 'denied' }));
    });

    it('surfaces a 403 batch_scope_not_permitted as an AssertionChallengeError carrying the token', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(makeResponse({ error: 'batch_scope_not_permitted' }, false, 403)),
      );

      const rejection = await getBatchApprovalAssertion('/mobile/approvals', ['ap-1'], 'approved', 'cross_org')
        .catch((e: unknown) => e);

      expect(rejection).toBeInstanceOf(AssertionChallengeError);
      expect((rejection as AssertionChallengeError).token).toBe('batch_scope_not_permitted');
      expect(webauthnMocks.startAuthentication).not.toHaveBeenCalled();
    });
  });

  it.each([
    ['an empty 2xx body', null],
    ['an empty object', {}],
    ['a challenge-less options object', { options: { allowCredentials: [] } }],
  ])('getApprovalAssertion rejects on a malformed 2xx challenge (%s)', async (_label, payload) => {
    // A malformed 200 must NOT fall through to the device-less branch: that
    // tells a user who HAS a registered authenticator to go register one, and
    // in PamRespondModal it silently downgrades the approve to a proofless L1.
    const fetchMock = vi.fn().mockResolvedValueOnce(makeResponse(payload));
    vi.stubGlobal('fetch', fetchMock);
    await expect(getApprovalAssertion('/pam/elevation-requests', 'req-m')).rejects.toMatchObject({
      name: expect.not.stringMatching(/NoApproverDeviceError/),
    });
    expect(webauthnMocks.startAuthentication).not.toHaveBeenCalled();
  });

  it('getApprovalAssertion still reports NoApproverDeviceError for a WELL-FORMED device-less challenge', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(makeResponse({ challenge: 'c-b64url', allowCredentials: [] }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(getApprovalAssertion('/pam/elevation-requests', 'req-n')).rejects.toMatchObject({
      name: 'NoApproverDeviceError',
    });
    expect(webauthnMocks.startAuthentication).not.toHaveBeenCalled();
  });

  it('revokeApproverDevice POSTs to the revoke endpoint', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(makeResponse({ success: true }));
    vi.stubGlobal('fetch', fetchMock);

    await revokeApproverDevice('d1');

    expect(fetchMock.mock.calls[0][0]).toContain('/me/approver-devices/d1/revoke');
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ method: 'POST' });
  });

  it('getApprovalAssertion requests a challenge, runs startAuthentication, and returns the proof body', async () => {
    const options = {
      challenge: 'assertion-challenge-b64url',
      allowCredentials: [{ id: 'cred-1', type: 'public-key' }],
    };
    const asseResp = {
      id: 'cred-1',
      rawId: 'cred-1',
      type: 'public-key',
      response: {
        authenticatorData: 'auth-data',
        clientDataJSON: 'client-data',
        signature: 'signature',
        userHandle: 'handle-1',
      },
      clientExtensionResults: {},
    };
    webauthnMocks.startAuthentication.mockResolvedValueOnce(asseResp);
    const fetchMock = vi.fn().mockResolvedValueOnce(makeResponse(options));
    vi.stubGlobal('fetch', fetchMock);

    const proof = await getApprovalAssertion('/pam/elevation-requests', 'req-9');

    // Step 1: challenge request on the resource path
    expect(fetchMock.mock.calls[0][0]).toContain('/pam/elevation-requests/req-9/assertion-challenge');
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ method: 'POST' });

    // Step 2: startAuthentication called with { optionsJSON }
    expect(webauthnMocks.startAuthentication).toHaveBeenCalledWith({ optionsJSON: options });

    // Step 3: proof body shape (base64url strings from the assertion) — carries
    // the webauthn_platform discriminant for the server's approvalProofSchema.
    expect(proof).toEqual({
      type: 'webauthn_platform',
      credentialId: 'cred-1',
      authenticatorData: 'auth-data',
      clientDataJSON: 'client-data',
      signature: 'signature',
      userHandle: 'handle-1',
    });
  });

  it('getApprovalAssertion normalizes a missing userHandle to null', async () => {
    const options = { challenge: 'c', allowCredentials: [{ id: 'cred-2', type: 'public-key' }] };
    const asseResp = {
      id: 'cred-2',
      rawId: 'cred-2',
      type: 'public-key',
      response: {
        authenticatorData: 'auth-data',
        clientDataJSON: 'client-data',
        signature: 'signature',
      },
      clientExtensionResults: {},
    };
    webauthnMocks.startAuthentication.mockResolvedValueOnce(asseResp);
    const fetchMock = vi.fn().mockResolvedValueOnce(makeResponse(options));
    vi.stubGlobal('fetch', fetchMock);

    const proof = await getApprovalAssertion('/approvals', 'ap-1');

    expect(proof.userHandle).toBeNull();
  });

  it('getApprovalAssertion throws NoApproverDeviceError (no Hello prompt) when the challenge has no allowCredentials', async () => {
    // A technician with no registered approver device → empty allowCredentials.
    // The store must signal this BEFORE the ceremony so callers fall back to L1,
    // never firing a Windows Hello prompt the tech can't satisfy.
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(makeResponse({ challenge: 'c', allowCredentials: [] }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      getApprovalAssertion('/pam/elevation-requests', 'req-x'),
    ).rejects.toMatchObject({ name: 'NoApproverDeviceError' });
    expect(webauthnMocks.startAuthentication).not.toHaveBeenCalled();
  });
});

describe('registerApproverDevice re-auth mint paths (#2707)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.removeItem('breeze-auth');
  });

  const optionsPayload = { options: { challenge: 'reg-challenge', rp: { id: 'x', name: 'x' } } };

  it('password path: mints via /authenticator/register-grant then threads registerGrantId to options+verify', async () => {
    webauthnMocks.startRegistration.mockResolvedValueOnce({ id: 'cred-1', response: {} });
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(makeResponse({ registerGrantId: 'g-pass' }))   // mint
      .mockResolvedValueOnce(makeResponse(optionsPayload))                  // options
      .mockResolvedValueOnce(makeResponse({ success: true }));              // verify
    vi.stubGlobal('fetch', fetchMock);

    await registerApproverDevice('Front desk', { method: 'password', password: 'hunter2!' });

    expect(fetchMock.mock.calls[0][0]).toContain('/authenticator/register-grant');
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ currentPassword: 'hunter2!' });
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({ registerGrantId: 'g-pass' });
    expect(JSON.parse(fetchMock.mock.calls[2][1].body)).toMatchObject({
      registerGrantId: 'g-pass', label: 'Front desk',
    });
  });

  it('totp path: mints via /auth/mfa/step-up with operation register_approver_device', async () => {
    webauthnMocks.startRegistration.mockResolvedValueOnce({ id: 'cred-1', response: {} });
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(makeResponse({ stepUpGrantId: 'g-totp' }))
      .mockResolvedValueOnce(makeResponse(optionsPayload))
      .mockResolvedValueOnce(makeResponse({ success: true }));
    vi.stubGlobal('fetch', fetchMock);

    await registerApproverDevice('Laptop', { method: 'totp', code: '123456' });

    expect(fetchMock.mock.calls[0][0]).toContain('/auth/mfa/step-up');
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
      method: 'totp', code: '123456', operation: 'register_approver_device',
    });
    // Register-options POST carries the minted grant.
    expect(fetchMock.mock.calls[1][0]).toContain('/authenticator/devices/webauthn/options');
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({ registerGrantId: 'g-totp' });
    // Verify POST carries the grant, label, and attestation response.
    expect(fetchMock.mock.calls[2][0]).toContain('/authenticator/devices/webauthn/verify');
    expect(JSON.parse(fetchMock.mock.calls[2][1].body)).toEqual({
      registerGrantId: 'g-totp',
      label: 'Laptop',
      response: { id: 'cred-1', response: {} },
    });
  });

  it('passkey path: step-up options → startAuthentication → step-up mint → register', async () => {
    const assertion = { id: 'pk-cred', response: { signature: 's' } };
    webauthnMocks.startAuthentication.mockResolvedValueOnce(assertion);
    webauthnMocks.startRegistration.mockResolvedValueOnce({ id: 'cred-1', response: {} });
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(makeResponse({ options: { challenge: 'auth-challenge' } })) // step-up options
      .mockResolvedValueOnce(makeResponse({ stepUpGrantId: 'g-pk' }))                    // step-up mint
      .mockResolvedValueOnce(makeResponse(optionsPayload))                               // register options
      .mockResolvedValueOnce(makeResponse({ success: true }));                           // verify
    vi.stubGlobal('fetch', fetchMock);

    await registerApproverDevice('Laptop', { method: 'passkey' });

    expect(fetchMock.mock.calls[0][0]).toContain('/auth/mfa/step-up/options');
    expect(webauthnMocks.startAuthentication).toHaveBeenCalledWith({
      optionsJSON: { challenge: 'auth-challenge' },
    });
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({
      method: 'passkey', credential: assertion, operation: 'register_approver_device',
    });
    // Register-options POST carries the minted grant.
    expect(fetchMock.mock.calls[2][0]).toContain('/authenticator/devices/webauthn/options');
    expect(JSON.parse(fetchMock.mock.calls[2][1].body)).toEqual({ registerGrantId: 'g-pk' });
    // Verify POST carries the grant, label, and attestation response.
    expect(fetchMock.mock.calls[3][0]).toContain('/authenticator/devices/webauthn/verify');
    expect(JSON.parse(fetchMock.mock.calls[3][1].body)).toEqual({
      registerGrantId: 'g-pk',
      label: 'Laptop',
      response: { id: 'cred-1', response: {} },
    });
  });

  // #9007: register-grant answers a rejected proof with 400 + a stable `code`
  // (401 is reserved for the bearer, #4470).
  it('mint failure rejects with the status and code attached (so the UI can map 400/403/429)', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(makeResponse(
      { error: 'Invalid credentials', message: 'Invalid credentials', code: 'invalid_credentials' },
      false,
      400,
    ));
    vi.stubGlobal('fetch', fetchMock);
    await expect(
      registerApproverDevice('x', { method: 'password', password: 'nope' })
    ).rejects.toMatchObject({ status: 400, code: 'invalid_credentials' });
    expect(webauthnMocks.startRegistration).not.toHaveBeenCalled();
  });

  it('sso path: posts only { ssoReauthGrantId } to /authenticator/register-grant, then threads registerGrantId to options+verify', async () => {
    webauthnMocks.startRegistration.mockResolvedValueOnce({ id: 'cred-1', response: {} });
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(makeResponse({ registerGrantId: 'g-sso' }))    // exchange
      .mockResolvedValueOnce(makeResponse(optionsPayload))                  // options
      .mockResolvedValueOnce(makeResponse({ success: true }));              // verify
    vi.stubGlobal('fetch', fetchMock);

    await registerApproverDevice('Front desk', { method: 'sso', ssoReauthGrantId: 'sso-g' });

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock.mock.calls[0][0]).toContain('/authenticator/register-grant');
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ method: 'POST' });
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ ssoReauthGrantId: 'sso-g' });
    expect(fetchMock.mock.calls[1][0]).toContain('/authenticator/devices/webauthn/options');
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({ registerGrantId: 'g-sso' });
    expect(fetchMock.mock.calls[2][0]).toContain('/authenticator/devices/webauthn/verify');
    expect(JSON.parse(fetchMock.mock.calls[2][1].body)).toMatchObject({
      registerGrantId: 'g-sso', label: 'Front desk',
    });
  });

  it('sso path: a 400 enrollment_grant_expired rejects with status 400 and that code, before any ceremony', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(makeResponse(
      {
        error: 'Your identity verification has expired. Please verify with your identity provider again.',
        message: 'Your identity verification has expired. Please verify with your identity provider again.',
        code: 'enrollment_grant_expired',
        reauthUrl: '/sso/reauth/start',
      },
      false,
      400,
    ));
    vi.stubGlobal('fetch', fetchMock);
    await expect(
      registerApproverDevice('x', { method: 'sso', ssoReauthGrantId: 'dead-grant' })
    ).rejects.toMatchObject({ status: 400, code: 'enrollment_grant_expired' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(webauthnMocks.startRegistration).not.toHaveBeenCalled();
  });

  // `enrollment_proof_required` carries no `code`; the literal `error` token is
  // the discriminator, so it must survive as the message.
  it('sso path: a 400 enrollment_proof_required keeps the literal token as the message', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(makeResponse(
      { error: 'enrollment_proof_required', reauthUrl: '/sso/reauth/start' },
      false,
      400,
    ));
    vi.stubGlobal('fetch', fetchMock);
    await expect(
      registerApproverDevice('x', { method: 'sso', ssoReauthGrantId: 'g' })
    ).rejects.toMatchObject({ status: 400, message: 'enrollment_proof_required' });
  });

  it('a 2xx with an unparseable body throws a clean RegisterStepError instead of returning null (no downstream null-deref)', async () => {
    // e.g. an empty body or a truncated proxy response — response.ok is true
    // but response.json() rejects. Must not resolve to `null`: every caller
    // immediately reads a field off the result (data.registerGrantId), which
    // would otherwise throw a raw TypeError deep in the ceremony.
    const unparseableOkResponse = {
      ok: true,
      status: 200,
      json: vi.fn().mockRejectedValue(new SyntaxError('Unexpected end of JSON input')),
    } as unknown as Response;
    const fetchMock = vi.fn().mockResolvedValueOnce(unparseableOkResponse);
    vi.stubGlobal('fetch', fetchMock);
    await expect(
      registerApproverDevice('x', { method: 'password', password: 'hunter2!' })
    ).rejects.toMatchObject({ message: 'Unexpected server response.' });
    expect(webauthnMocks.startRegistration).not.toHaveBeenCalled();
  });
});

describe('an approver device, in another language', () => {
  // The language changes after the module was loaded, as on a page that is already drawn.
  beforeEach(async () => {
    await loadLocale('de-DE');
    await i18n.changeLanguage('de-DE');
  });
  afterEach(async () => { await i18n.changeLanguage('en'); });

  beforeEach(() => { vi.clearAllMocks(); localStorage.removeItem('breeze-auth'); });
  const answers = (...list: Response[]) => {
    const fetchMock = vi.fn();
    for (const response of list) fetchMock.mockResolvedValueOnce(response);
    vi.stubGlobal('fetch', fetchMock);
  };
  const register = () => registerApproverDevice('My laptop', { method: 'password', password: 'x' });
  const failed = () => makeResponse({}, false, 500);
  const granted = () => makeResponse({ registerGrantId: 'g-1' });

  it('a registration says where it failed', async () => {
    answers(failed());
    await expect(register()).rejects.toThrow('Die Prüfung ist fehlgeschlagen.');
    answers(makeResponse({}));
    await expect(register()).rejects.toThrow('Die Prüfung ist fehlgeschlagen.');
    answers({ ok: true, status: 200, json: async () => { throw new SyntaxError('x'); } } as unknown as Response);
    await expect(register()).rejects.toThrow('Unerwartete Antwort des Servers.');
    answers(granted(), failed());
    await expect(register()).rejects.toThrow('Die Registrierung des Geräts konnte nicht gestartet werden.');
    webauthnMocks.startRegistration.mockResolvedValueOnce({ id: 'c' });
    answers(granted(), makeResponse({ challenge: 'c' }), failed());
    await expect(register()).rejects.toThrow('Die Registrierung des Geräts ist fehlgeschlagen.');
    answers(makeResponse({ error: 'Sentence of the server' }, false, 400));
    await expect(register()).rejects.toThrow('Sentence of the server');
  });

  it('a passkey proof that is broken off without a reason', async () => {
    webauthnMocks.startAuthentication.mockRejectedValueOnce('no error object');
    answers(makeResponse({ options: { challenge: 'c' } }));
    await expect(registerApproverDevice('My laptop', { method: 'passkey' })).rejects.toThrow('Die Prüfung ist fehlgeschlagen.');
  });

  it('the list and the check of an approval', async () => {
    answers(failed());
    await expect(listApproverDevices()).rejects.toThrow('Die Genehmigergeräte konnten nicht geladen werden.');
    answers(failed());
    await expect(getApprovalAssertion('/approvals', 'a1')).rejects.toThrow('Die Prüfung konnte nicht gestartet werden (500).');
    answers(makeResponse({}));
    await expect(getApprovalAssertion('/approvals', 'a1')).rejects.toThrow('Der Server hat eine unbrauchbare Anfrage zurückgegeben.');
    answers(makeResponse({ challenge: 'c', allowCredentials: [] }));
    await expect(getApprovalAssertion('/approvals', 'a1')).rejects.toMatchObject({
      // Callers go by the name; only the text follows the language.
      name: 'NoApproverDeviceError', message: 'Kein registriertes Genehmigergerät',
    });
  });
});
