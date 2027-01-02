import { afterEach, describe, expect, it, vi } from 'vitest';
import { forgotPasswordSchema, registerPartnerSchema, mfaVerifySchema, mfaStepUpSchema, unattestedRestoreStepUpResource, callerVerificationAdministrativeStepUpResource, forceRebootStepUpResource, deviceReattachStepUpResource, recoveryKeyRevealStepUpResource, recoveryCredentialMintStepUpResource, userMoveOrgStepUpResource } from './schemas';
import type { StepUpOperation } from '../../services/mfaStepUpGrant';

// SR2-09: mfaVerifySchema must accept a 6-digit TOTP/SMS code OR the
// `XXXX-XXXX` recovery-code form, and the `method` enum must include
// 'recovery'. The handler (mfa.ts) routes on `method`, not on shape alone.
describe('mfaVerifySchema (SR2-09 recovery-code login)', () => {
  it('accepts a 6-digit code with method: totp', () => {
    const result = mfaVerifySchema.safeParse({ code: '123456', method: 'totp' });
    expect(result.success).toBe(true);
  });

  it('accepts an XXXX-XXXX recovery code with method: recovery', () => {
    const result = mfaVerifySchema.safeParse({ code: 'ABCD-2345', method: 'recovery' });
    expect(result.success).toBe(true);
  });

  it('accepts a lowercase recovery code (normalization happens in the handler)', () => {
    const result = mfaVerifySchema.safeParse({ code: 'abcd-2345', method: 'recovery' });
    expect(result.success).toBe(true);
  });

  it('rejects a code that is neither 6 digits nor XXXX-XXXX', () => {
    const result = mfaVerifySchema.safeParse({ code: 'not-a-code' });
    expect(result.success).toBe(false);
  });

  it('rejects a method outside totp/sms/recovery', () => {
    const result = mfaVerifySchema.safeParse({ code: '123456', method: 'push' });
    expect(result.success).toBe(false);
  });
});

describe('auth feature flag defaults', () => {
  const originalEnableRegistration = process.env.ENABLE_REGISTRATION;

  afterEach(() => {
    if (originalEnableRegistration === undefined) delete process.env.ENABLE_REGISTRATION;
    else process.env.ENABLE_REGISTRATION = originalEnableRegistration;
    vi.resetModules();
  });

  it('defaults public registration off unless explicitly enabled', async () => {
    delete process.env.ENABLE_REGISTRATION;
    vi.resetModules();

    const { ENABLE_REGISTRATION } = await import('./schemas');

    expect(ENABLE_REGISTRATION).toBe(false);
  });

  it('allows explicit public registration opt-in', async () => {
    process.env.ENABLE_REGISTRATION = 'true';
    vi.resetModules();

    const { ENABLE_REGISTRATION } = await import('./schemas');

    expect(ENABLE_REGISTRATION).toBe(true);
  });
});

describe('mfaStepUpSchema operation field', () => {
  it('defaults operation to add_factor on every branch', () => {
    const totp = mfaStepUpSchema.parse({ method: 'totp', code: '123456' });
    expect(totp.operation).toBe('add_factor');
    const passkey = mfaStepUpSchema.parse({ method: 'passkey', credential: { id: 'cred-1' } });
    expect(passkey.operation).toBe('add_factor');
  });

  it('accepts register_approver_device', () => {
    const parsed = mfaStepUpSchema.parse({
      method: 'totp',
      code: '123456',
      operation: 'register_approver_device',
    });
    expect(parsed.operation).toBe('register_approver_device');
  });

  it('accepts rotate_recovery_codes as a distinct purpose', () => {
    const parsed = mfaStepUpSchema.parse({
      method: 'totp',
      code: '123456',
      operation: 'rotate_recovery_codes',
    });
    expect(parsed.operation).toBe('rotate_recovery_codes');
  });

  it('accepts delete_passkey only with a UUID resource identifier', () => {
    const parsed = mfaStepUpSchema.parse({
      method: 'totp',
      code: '123456',
      operation: 'delete_passkey',
      passkeyId: '10000000-0000-4000-8000-000000000009',
    });
    expect(parsed).toMatchObject({
      operation: 'delete_passkey',
      passkeyId: '10000000-0000-4000-8000-000000000009',
    });
    expect(() => mfaStepUpSchema.parse({
      method: 'totp',
      code: '123456',
      operation: 'delete_passkey',
      passkeyId: 'not-a-uuid',
    })).toThrow();
  });

  // #12956 W02 (R9): acknowledging Wisp failures needs a proven second factor
  // bound to the exact attempts shown, so it is client-requestable with a
  // resource binding (the strict schema is tested in mfaStepUpGrant.test.ts).
  it('accepts wisp_acknowledge_failures with its attempts resource', () => {
    const resource = {
      orgId: '00000000-0000-4000-8000-000000000041',
      opKey: 'manage_services:restart',
      attempts: [{ intentId: '00000000-0000-4000-8000-000000000042', kind: 'failed', adverseAt: '2026-12-01T10:00:00.123456Z' }],
      reason: 'Restarted it by hand',
    };
    const parsed = mfaStepUpSchema.parse({ method: 'passkey', credential: { id: 'cred-1' }, operation: 'wisp_acknowledge_failures', resource });
    expect(parsed.operation).toBe('wisp_acknowledge_failures');
    expect(parsed.resource).toEqual(resource);
    const operation: StepUpOperation = 'wisp_acknowledge_failures';
    expect(operation).toBe('wisp_acknowledge_failures');
  });

  // #12956 W03b (B22): a policy-authorised attempt that could not be
  // confirmed is acknowledged through the same step-up with kind `unconfirmed`.
  it('accepts an unconfirmed attempt in the wisp_acknowledge_failures resource, and no other kind', () => {
    const resource = {
      orgId: '00000000-0000-4000-8000-000000000041',
      opKey: 'manage_services:restart',
      attempts: [{ intentId: '00000000-0000-4000-8000-000000000043', kind: 'unconfirmed', adverseAt: '2026-12-01T10:00:00.123456Z' }],
      reason: 'Checked the device by hand',
    };
    const parsed = mfaStepUpSchema.parse({ method: 'passkey', credential: { id: 'cred-1' }, operation: 'wisp_acknowledge_failures', resource });
    expect(parsed.resource).toEqual(resource);
    expect(() => mfaStepUpSchema.parse({
      method: 'passkey', credential: { id: 'cred-1' }, operation: 'wisp_acknowledge_failures',
      resource: { ...resource, attempts: [{ ...resource.attempts[0], kind: 'withdrawn' }] },
    })).toThrow();
  });

  it('rejects unknown operations', () => {
    expect(() =>
      mfaStepUpSchema.parse({ method: 'totp', code: '123456', operation: 'admin_takeover' })
    ).toThrow();
  });

  // #10650: removing the authenticator app is provable by a passkey or the
  // authenticator itself. A recovery code can only ever mint delete_passkey;
  // SMS is refused by the /mfa/step-up handler (it is a valid schema shape).
  it('accepts remove_totp for totp and passkey, never for a recovery code', () => {
    expect(mfaStepUpSchema.parse({ method: 'totp', code: '123456', operation: 'remove_totp' }).operation).toBe('remove_totp');
    expect(mfaStepUpSchema.parse({ method: 'passkey', credential: { id: 'cred-1' }, operation: 'remove_totp' }).operation).toBe('remove_totp');
    expect(() =>
      mfaStepUpSchema.parse({ method: 'recovery', code: 'ABCD-1234', operation: 'remove_totp', passkeyId: '10000000-0000-4000-8000-000000000009' })
    ).toThrow();
  });

  // #4018: enroll_first_factor is a REAL StepUpOperation, so the `satisfies`
  // constraint on STEP_UP_OPERATIONS would happily accept it being added to
  // the client-requestable list — nothing in the type system stops that. But
  // it is minted ONLY by the SSO re-auth callback, after a forced IdP
  // round-trip proves identity for a passwordless account. If a client could
  // request it here, anyone who can already satisfy step-up could mint one
  // without ever re-authenticating. This test is the guard the type system
  // does not provide.
  it('rejects enroll_first_factor — SSO-reauth-mint only, never client-requestable', () => {
    expect(() =>
      mfaStepUpSchema.parse({ method: 'totp', code: '123456', operation: 'enroll_first_factor' })
    ).toThrow();
  });

  // #4045: the other SSO-reauth-minted purpose. It stands in for the PASSWORD
  // leg of factor management; letting a client mint it from a TOTP code would
  // turn one factor proof into both legs of a two-proof step-up.
  it('rejects sso_reauth_manage_factor — SSO-reauth-mint only, never client-requestable', () => {
    expect(() =>
      mfaStepUpSchema.parse({ method: 'totp', code: '123456', operation: 'sso_reauth_manage_factor' })
    ).toThrow();
  });

  // An unattested restore is confirmed only with a proven second factor
  // (operation backup_unattested_restore); there is no other grant for it.
  it('rejects backup_unattested_restore_typed — not a step-up operation', () => {
    expect(() =>
      mfaStepUpSchema.parse({ method: 'totp', code: '123456', operation: 'backup_unattested_restore_typed' })
    ).toThrow();
    // @ts-expect-error -- not a grant operation, so no grant for it can be minted or consumed
    const removed: StepUpOperation = 'backup_unattested_restore_typed';
    expect(removed).toBe('backup_unattested_restore_typed');
  });

  // RMM-QA-176 D11 (T12): entering/extending device maintenance mode is a
  // client-requestable step-up operation, and its resource binding must be
  // accepted by this schema. The duration cap is imported from the grant
  // service, so a value the device route would refuse can never mint a grant.
  it('accepts device_maintenance with a maintenance resource binding', () => {
    const parsed = mfaStepUpSchema.parse({
      method: 'totp',
      code: '123456',
      operation: 'device_maintenance',
      resource: { deviceIds: ['00000000-0000-4000-8000-000000000010'], reason: 'scheduled patching', durationHours: 4 },
    });
    expect(parsed.operation).toBe('device_maintenance');
    expect(parsed.resource).toMatchObject({ durationHours: 4, reason: 'scheduled patching' });
  });

  it('rejects a maintenance resource with a duration above the shared cap', () => {
    expect(() =>
      mfaStepUpSchema.parse({
        method: 'totp',
        code: '123456',
        operation: 'device_maintenance',
        resource: { deviceIds: ['00000000-0000-4000-8000-000000000010'], reason: 'scheduled patching', durationHours: 169 },
      })
    ).toThrow();
  });

  // Device move-org step-up (spec 2026-09-18 D2): client-requestable, and its
  // resource binding must be accepted by this schema. acceptCurrencyMismatch
  // is optional here because the device route's body schema makes it optional
  // — the digest normalises the omission to false.
  // Restoring a backup without an integrity attestation: client-requestable,
  // bound to exactly one snapshot, target device and privileged restore type.
  it('accepts backup_unattested_restore with a restore resource binding', () => {
    const resource = {
      snapshotId: '00000000-0000-4000-8000-000000000010',
      targetDeviceId: '00000000-0000-4000-8000-000000000020',
      commandType: 'backup_restore',
    };
    const parsed = mfaStepUpSchema.parse({ method: 'totp', code: '123456', operation: 'backup_unattested_restore', resource });
    expect(parsed.operation).toBe('backup_unattested_restore');
    expect(parsed.resource).toEqual(resource);
  });

  it('rejects a backup_unattested_restore resource for a command that is not a privileged restore', () => {
    expect(unattestedRestoreStepUpResource.safeParse({
      snapshotId: '00000000-0000-4000-8000-000000000010',
      targetDeviceId: '00000000-0000-4000-8000-000000000020',
      commandType: 'backup_verify',
    }).success).toBe(false);
  });

  it.each([
    ['autopay_charge_now', { invoiceId: '00000000-0000-4000-8000-000000000010' }],
    ['partner_payment_settings_update', { partnerId: '00000000-0000-4000-8000-000000000020',
      settings: { remindersEnabled: true, feeAttestation: { acquirerAndNetworksNotified30DaysAgo: true, doesNotExceedAcceptanceCost: true } } }],
    ['autopay_request_recipient', { orgIds: ['00000000-0000-4000-8000-000000000030'], recipientOverride: 'accounts@example.test', mode: 'reauthorize' }],
    ['org_payment_settings_update', { orgId: '00000000-0000-4000-8000-000000000040',
      settings: { autopayCapEnabled: true, autopayCapAmount: '500.00', autopayCapCurrency: 'USD', reminderRepeatDays: null } }],
    ['device_force_reboot', { deviceId: '00000000-0000-4000-8000-000000000050' }],
  ] as const)('accepts %s with its resource binding, unchanged', (operation, resource) => {
    const parsed = mfaStepUpSchema.parse({ method: 'totp', code: '123456', operation, resource });
    expect(parsed.operation).toBe(operation);
    expect(parsed.resource).toEqual(resource);
  });

  // #8318 §8: the reattach binding parses whole through the coarse union (it
  // is first and strict, so no other member swallows or trims it).
  const reattachResource = {
    sourceDeviceId: '00000000-0000-4000-8000-000000000060',
    targetDeviceId: '00000000-0000-4000-8000-000000000061',
    targetVersion: 'a'.repeat(43),
    evidenceLevel: 'hint',
    restoreDecommissioned: true,
  } as const;

  it('accepts device_reattach with its resource binding, unchanged', () => {
    const parsed = mfaStepUpSchema.parse({ method: 'totp', code: '123456', operation: 'device_reattach', resource: reattachResource });
    expect(parsed.operation).toBe('device_reattach');
    expect(parsed.resource).toEqual(reattachResource);
  });

  it.each([
    ['an extra key', { ...reattachResource, targetOrgId: '00000000-0000-4000-8000-000000000062' }],
    ['a non-uuid source', { ...reattachResource, sourceDeviceId: 'nope' }],
    ['a raw agent id instead of the opaque version', { ...reattachResource, targetVersion: undefined, targetAgentId: 'a'.repeat(64) }],
    ['a version that is not a MAC', { ...reattachResource, targetVersion: 'short' }],
    ['an unknown evidence level', { ...reattachResource, evidenceLevel: 'tpm' }],
    ['no restore choice', { ...reattachResource, restoreDecommissioned: undefined }],
  ])('rejects a device_reattach binding with %s', (_label, resource) => {
    expect(deviceReattachStepUpResource.safeParse(resource).success).toBe(false);
  });

  // #9380 review: pin `.strict()` on the force-reboot binding directly. The
  // union-order test below cannot do it: that one passes if EITHER the member
  // order or the strictness protects the richer bindings, so it stays green
  // when only `.strict()` is removed. Both tests are load-bearing — this one
  // for strictness, the one below for position — so neither is redundant.
  it('rejects a force-reboot binding that carries any key besides deviceId', () => {
    expect(forceRebootStepUpResource.safeParse({ deviceId: '00000000-0000-4000-8000-000000000010' }).success).toBe(true);
    expect(forceRebootStepUpResource.safeParse({
      deviceId: '00000000-0000-4000-8000-000000000010',
      targetOrgId: '00000000-0000-4000-8000-000000000020',
    }).success).toBe(false);
  });

  // #8729: the force-reboot binding is a bare { deviceId }. It is strict and
  // last in the union, so a richer device binding never collapses onto it.
  it('keeps a move-org resource whole now that a { deviceId }-only binding exists', () => {
    const resource = {
      deviceId: '00000000-0000-4000-8000-000000000010',
      targetOrgId: '00000000-0000-4000-8000-000000000020',
      targetSiteId: '00000000-0000-4000-8000-000000000030',
    };
    const parsed = mfaStepUpSchema.parse({ method: 'totp', code: '123456', operation: 'device_move_org', resource });
    expect(parsed.resource).toEqual(resource);
  });

  // #12683 D2: the member-move binding is strict and first in the union, so
  // no looser member can match it and strip roleId or siteIds.
  it('keeps a user_move_org resource whole, siteIds included', () => {
    const resource = {
      userId: '00000000-0000-4000-8000-000000000010',
      orgId: '00000000-0000-4000-8000-000000000020',
      roleId: '00000000-0000-4000-8000-000000000030',
      siteIds: ['00000000-0000-4000-8000-000000000040'],
    };
    const parsed = mfaStepUpSchema.parse({ method: 'totp', code: '123456', operation: 'user_move_org', resource });
    expect(parsed.operation).toBe('user_move_org');
    expect(parsed.resource).toEqual(resource);
  });

  it('refuses a user_move_org resource with an empty site list or an extra field', () => {
    const base = {
      userId: '00000000-0000-4000-8000-000000000010',
      orgId: '00000000-0000-4000-8000-000000000020',
      roleId: '00000000-0000-4000-8000-000000000030',
    };
    expect(userMoveOrgStepUpResource.safeParse({ ...base, siteIds: [] }).success).toBe(false);
    expect(userMoveOrgStepUpResource.safeParse({ ...base, orgAccess: 'all' }).success).toBe(false);
    expect(userMoveOrgStepUpResource.safeParse(base).success).toBe(true);
  });

  it('accepts device_move_org with a move-org resource binding', () => {
    const parsed = mfaStepUpSchema.parse({
      method: 'totp',
      code: '123456',
      operation: 'device_move_org',
      resource: {
        deviceId: '00000000-0000-4000-8000-000000000010',
        targetOrgId: '00000000-0000-4000-8000-000000000020',
        targetSiteId: '00000000-0000-4000-8000-000000000030',
      },
    });
    expect(parsed.operation).toBe('device_move_org');
    expect(parsed.resource).toMatchObject({ targetOrgId: '00000000-0000-4000-8000-000000000020' });
  });

  it('accepts device_move_org with acceptCurrencyMismatch: true', () => {
    const parsed = mfaStepUpSchema.parse({
      method: 'passkey',
      credential: { id: 'cred-1' },
      operation: 'device_move_org',
      resource: {
        deviceId: '00000000-0000-4000-8000-000000000010',
        targetOrgId: '00000000-0000-4000-8000-000000000020',
        targetSiteId: '00000000-0000-4000-8000-000000000030',
        acceptCurrencyMismatch: true,
      },
    });
    expect(parsed.resource).toMatchObject({ acceptCurrencyMismatch: true });
  });

  it('rejects a move-org resource with a non-uuid target site', () => {
    expect(() =>
      mfaStepUpSchema.parse({
        method: 'totp',
        code: '123456',
        operation: 'device_move_org',
        resource: {
          deviceId: '00000000-0000-4000-8000-000000000010',
          targetOrgId: '00000000-0000-4000-8000-000000000020',
          targetSiteId: 'site-1',
        },
      })
    ).toThrow();
  });
});

describe('caller verification administrative step-up', () => {
  const resource = {
    orgId: '11111111-1111-4111-8111-111111111111',
    entraTenantId: 'tenant',
    entraOid: 'oid',
    reason: 'Confirmed offboarding request',
  };
  it('accepts the operation and rejects a short, long or extra-field resource', () => {
    const body = { method: 'totp', code: '123456', operation: 'caller_verification_administrative_disable', resource };
    expect(mfaStepUpSchema.safeParse(body).success).toBe(true);
    expect(callerVerificationAdministrativeStepUpResource.safeParse(resource).success).toBe(true);
    expect(callerVerificationAdministrativeStepUpResource.safeParse({ ...resource, reason: 'short' }).success).toBe(false);
    expect(callerVerificationAdministrativeStepUpResource.safeParse({ ...resource, reason: 'x'.repeat(2001) }).success).toBe(false);
    expect(callerVerificationAdministrativeStepUpResource.safeParse({ ...resource, extra: 1 }).success).toBe(false);
  });
  it('trims the reason before measuring it', () => {
    expect(callerVerificationAdministrativeStepUpResource.safeParse({ ...resource, reason: `   ${'a'.repeat(10)}   ` }).success).toBe(false);
  });
});

describe('recovery secret step-ups', () => {
  const reveal = { deviceId: '00000000-0000-4000-8000-000000000070', keyId: '00000000-0000-4000-8000-000000000071' };
  const mints = [
    { kind: 'bmr_token', snapshotId: '00000000-0000-4000-8000-000000000072' },
    { kind: 'bmr_recovery', snapshotId: '00000000-0000-4000-8000-000000000072' },
    { kind: 'bmr_recovery_code', recoveryId: '00000000-0000-4000-8000-000000000073' },
  ] as const;

  it('accepts recovery_key_reveal with its { deviceId, keyId } binding, unchanged', () => {
    const parsed = mfaStepUpSchema.parse({ method: 'totp', code: '123456', operation: 'recovery_key_reveal', resource: reveal });
    expect(parsed.operation).toBe('recovery_key_reveal');
    expect(parsed.resource).toEqual(reveal);
  });

  it.each(mints)('accepts recovery_credential_mint with a %o binding, unchanged', (resource) => {
    const parsed = mfaStepUpSchema.parse({ method: 'sms', code: '123456', operation: 'recovery_credential_mint', resource });
    expect(parsed.operation).toBe('recovery_credential_mint');
    expect(parsed.resource).toEqual(resource);
  });

  it('rejects a reveal binding with an extra key or a non-uuid id', () => {
    expect(recoveryKeyRevealStepUpResource.safeParse(reveal).success).toBe(true);
    expect(recoveryKeyRevealStepUpResource.safeParse({ ...reveal, extra: 1 }).success).toBe(false);
    expect(recoveryKeyRevealStepUpResource.safeParse({ ...reveal, keyId: 'nope' }).success).toBe(false);
  });

  it('rejects a mint binding with an unknown kind, a mismatched target or an extra key', () => {
    expect(recoveryCredentialMintStepUpResource.safeParse({ kind: 'bmr_media', snapshotId: mints[0].snapshotId }).success).toBe(false);
    expect(recoveryCredentialMintStepUpResource.safeParse({ kind: 'bmr_token', recoveryId: mints[2].recoveryId }).success).toBe(false);
    expect(recoveryCredentialMintStepUpResource.safeParse({ ...mints[0], extra: 1 }).success).toBe(false);
  });
});

describe('address length', () => {
  const long = `${'a'.repeat(250)}@example.test`;

  it.each([
    ['forgotPasswordSchema', forgotPasswordSchema, { email: long }],
    ['registerPartnerSchema', registerPartnerSchema, { companyName: 'Acme', email: long, password: 'long-enough-1', name: 'Dana', acceptTerms: true }],
  ])('%s refuses a longer address in plain words', (_name, schema, input) => {
    const result = schema.safeParse(input);
    expect(result.error?.issues.map((issue) => issue.message)).toEqual(['Use an email address of at most 255 characters.']);
  });
});

// The zone of the browser at sign-up. It only saves a later setting, so nothing
// about it may refuse a registration.
describe('registerPartnerSchema: the time zone of the browser', () => {
  const body = { companyName: 'Example MSP', email: 'owner@example.com', password: 'long-enough', name: 'Owner', acceptTerms: true };

  // Asia/Kolkata, Europe/Kyiv: names that some browsers report and that
  // Intl.supportedValuesOf() does not list.
  it.each(['America/Denver', 'Asia/Kolkata', 'Europe/Kyiv'])('keeps %s', (timezone) => {
    expect(registerPartnerSchema.parse({ ...body, timezone }).timezone).toBe(timezone);
  });

  it('takes a former name under the name of today', () => {
    expect(registerPartnerSchema.parse({ ...body, timezone: 'Asia/Calcutta' }).timezone).toBe('Asia/Kolkata');
  });

  it.each([
    ['an unknown zone', 'Mars/Olympus'],
    ['an offset, which is no zone', '+05:30'],
    ['an offset without minutes', '-08'],
    ['an empty text', ''],
    ['UTC, which is what a browser without a zone says', 'UTC'],
    ['utc in small letters', 'utc'],
    // Intl takes all of these. PostgreSQL does not know some of them, and the
    // company's zone is given to SQL.
    ['an abbreviation', 'PST'],
    ['GMT', 'GMT'],
    ['an old short name', 'ECT'],
    ['a name without a place', 'PST8PDT'],
    ['a SystemV zone', 'SystemV/AST4ADT'],
    ['a SystemV zone in small letters', 'systemv/ast4adt'],
    ['a fixed Etc zone', 'Etc/GMT+5'],
    ['a fixed Etc zone in small letters', 'etc/gmt+5'],
    ['null', null],
    ['a number', 7],
    ['an object', { zone: 'America/Denver' }],
  ])('ignores %s and still registers', (_name, timezone) => {
    const result = registerPartnerSchema.safeParse({ ...body, timezone });
    expect(result.success).toBe(true);
    expect(result.data?.timezone).toBeUndefined();
  });

  it('needs none', () => {
    const result = registerPartnerSchema.safeParse(body);
    expect(result.success).toBe(true);
    expect(result.data?.timezone).toBeUndefined();
  });
});
