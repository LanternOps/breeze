import { REATTACH_TARGET_VERSION_PATTERN } from '../../services/deviceReattach/protocol';
import { TPM_BASELINE_VERSION_PATTERN } from '../../services/tpmBaseline/version';
import { z } from 'zod';
import { canonicalizeTimezone, isMfaRecoveryCode, orgPaymentSettingsPatchSchema, partnerPaymentSettingsPatchSchema, launchPurchaseSelectionSchema, signupIntentSchema, migrationWindowOpenStepUpResourceSchema, MCP_UNATTENDED_PROPOSAL_CEILINGS, WISP_ACKNOWLEDGE_MAX_ATTEMPTS, WISP_ACKNOWLEDGE_KINDS } from '@breeze/shared';
import { envFlag } from '../../utils/envFlag';
import type { StepUpOperation } from '../../services/mfaStepUpGrant';
import { MAINTENANCE_MAX_BULK_DEVICES, MAINTENANCE_MAX_DURATION_HOURS } from '../../services/maintenanceStepUpLimits';
import { PARKED_ASSIGN_MAX_BULK_ITEMS } from '../../services/unassignedPool/limits';
import { deployKeyImageLabelSchema, deployKeyMintGrantTermsShape, deployKeyRotateGrantTermsShape } from '../../services/deployKeys/schemas';

// ============================================
// Feature flags
// ============================================

export const ENABLE_REGISTRATION = envFlag('ENABLE_REGISTRATION', false);
export const ENABLE_2FA = envFlag('ENABLE_2FA', true);

if (!ENABLE_2FA && process.env.NODE_ENV !== 'test') {
  console.warn(
    '[auth] WARNING: ENABLE_2FA=false. This disables ALL requireMfa() step-up ' +
    'gates across the API (admin/abuse, tenant export/erasure, remote device ' +
    'control, sensitive-data, API keys, SSO, backups/DR) — not just the ' +
    '/auth/mfa endpoints. Do not use this configuration in production.',
  );
}

// ============================================
// Schemas
// ============================================

export const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1)
});

export const registerSchema = z.object({
  email: z.string().email(),
  password: z.string().min(8),
  name: z.string().min(1).max(255)
});

/** What `users.email` holds. A longer address has no account, and requests for it are not stored. */
const MAX_ADDRESS_LENGTH = 255;
const ADDRESS_TOO_LONG = `Use an email address of at most ${MAX_ADDRESS_LENGTH} characters.`;

/**
 * The zone of the browser at sign-up, or undefined when it says nothing. Never a
 * reason to refuse: an unknown value is ignored. `UTC` is ignored too. It is what
 * a browser without a zone reports, and the default the records have anyway.
 *
 * `Intl` takes more than places: offsets (`+05:30`), short names (`PST`, `ECT`),
 * `Etc/GMT+5`, `SystemV/AST4ADT`. PostgreSQL does not know all of them or reads
 * them differently, and the company's zone is given to SQL. So only a name of the
 * form `Area/Place` is taken.
 */
function signupTimezone(value: unknown): string | undefined {
  const zone = canonicalizeTimezone(value);
  return zone?.includes('/') && !/^(etc|systemv)\//i.test(zone) ? zone : undefined;
}

export const registerPartnerSchema = z.object({
  companyName: z.string().min(2).max(255),
  // What the signup is for. `purchaseSelection` is the legacy launch tuple, accepted
  // only so an old cached client does not break; it normalizes to the default intent.
  signupIntent: signupIntentSchema.optional(),
  purchaseSelection: launchPurchaseSelectionSchema.optional(),
  email: z.string().email().max(MAX_ADDRESS_LENGTH, ADDRESS_TOO_LONG),
  password: z.string().min(8),
  name: z.string().min(1).max(255),
  timezone: z.unknown().optional().transform(signupTimezone),
  acceptTerms: z.boolean().refine(val => val === true, {
    message: 'You must accept the terms of service'
  })
});

// TOTP/SMS codes are 6 digits; recovery codes are `XXXX-XXXX` (8 [A-Z0-9]
// with a hyphen). Accept either shape here; the handler routes on `method`.
const totpOrSmsCode = /^\d{6}$/;
export const mfaVerifySchema = z.object({
  code: z.string().refine(
    (v) => totpOrSmsCode.test(v.trim()) || isMfaRecoveryCode(v),
    { message: 'Invalid code format' },
  ),
  tempToken: z.string().optional(),
  method: z.enum(['totp', 'sms', 'recovery']).optional(),
  // SR2-20: presented on setup-confirm (Case 2 — no tempToken) so an
  // already-protected account's TOTP-add can satisfy the existing-factor
  // step-up gate. Ignored on Case 1 (login completion).
  stepUpGrantId: z.string().optional(),
  // #4018: presented on setup-confirm (Case 2) by a PASSWORDLESS SSO account,
  // which has no password to satisfy the enrollment step-up. Consumed there as
  // the terminal write of the /mfa/setup flow. Ignored on Case 1 (login
  // completion — that path is pre-auth and mints no factor).
  ssoReauthGrantId: z.string().uuid().optional(),
});

export const phoneVerifySchema = z.object({
  phoneNumber: z.string().regex(/^\+[1-9]\d{6,14}$/, 'Invalid phone number. Use E.164 format (e.g. +14155551234)'),
  currentPassword: z.string().min(1).max(256)
});

export const phoneConfirmSchema = z.object({
  phoneNumber: z.string().regex(/^\+[1-9]\d{6,14}$/),
  code: z.string().length(6),
  currentPassword: z.string().min(1).max(256),
  // SR2-20/C1: an ALREADY-PROTECTED account cannot verify/replace its phone
  // with a password alone — that would let a stolen-token + phished-password
  // attacker swap in their own number and then pass the SMS step-up. Required
  // (via enforceExistingFactorStepUp) only when a factor already exists; initial
  // enrollment (no factor yet) still passes password-only.
  stepUpGrantId: z.string().optional()
});

export const smsMfaEnableSchema = z.object({
  currentPassword: z.string().min(1).max(256),
  // SR2-20: existing-factor step-up grant required when the account is
  // already MFA-protected (see enforceExistingFactorStepUp in ./helpers).
  stepUpGrantId: z.string().optional()
});

export const smsSendSchema = z.object({
  tempToken: z.string()
});

export const forgotPasswordSchema = z.object({
  // SR2-22: trim before validating so a paste-padded address ("  a@b.com ")
  // reaches the handler and is normalized identically to every other address —
  // rather than 400ing pre-handler, which would itself be an input-shape oracle
  // distinct from the uniform accepted response.
  email: z.string().trim().email().max(MAX_ADDRESS_LENGTH, ADDRESS_TOO_LONG)
});

export const resetPasswordSchema = z.object({
  token: z.string(),
  password: z.string().min(8)
});

export const changePasswordSchema = z.object({
  currentPassword: z.string().min(1),
  newPassword: z.string().min(8)
});

export const mfaEnableSchema = z.object({
  code: z.string().length(6)
});

// SR2-20: `POST /auth/mfa/step-up` proof-of-existing-factor request. Accepts
// ALL factor types (not just the account's primary method) so a passkey-only
// user is never locked out of adding a second factor. The passkey assertion
// is shape-checked here only (`.passthrough()`) and cryptographically
// verified downstream by verifyPasskeyAuthentication (passkeys.ts) — this
// file deliberately does NOT import passkeys.ts's webAuthnCredentialSchema to
// avoid a schemas.ts <-> passkeys.ts import cycle.
const stepUpSixDigit = z.string().refine((v) => /^\d{6}$/.test(v.trim()), { message: 'Invalid code' });
const stepUpAssertion = z.object({ id: z.string().min(1) }).passthrough();
// Which grant the proven factor mints. Defaults to the original add_factor so
// existing clients are untouched; register_approver_device gates the
// /authenticator register routes (#2707).
//
// This is the CLIENT-REQUESTABLE allowlist; the service's StepUpOperation union
// is legitimately wider, so this array is deliberately NOT exhaustive. The
// `satisfies` target links it to that union so a value here can never be one
// that matches no grant type.
//
// #5601: `approval_decide` is excluded for the same structural reason. It is
// the credential that clears the four_eyes sole-operator L3 passkey gate; it
// may be minted ONLY by `decideApprovalRequest`, after a real approver-device
// ceremony it verified itself. Letting a client request one here would turn an
// ordinary TOTP/SMS step-up into a bypass of that gate — i.e. the L3 passkey
// requirement could be satisfied without a passkey.
//
// #4018: `enroll_first_factor` is excluded BY THE COMPILER, not by convention.
// That grant is the sole output of the SSO re-auth callback, which mints it
// only after a forced IdP round-trip proves identity for a PASSWORDLESS
// account; letting a client request one here would turn a re-authentication
// proof into a checkbox for anyone who can already satisfy step-up.
// #4045: `sso_reauth_manage_factor`, the callback's other output, is excluded
// for the same reason — it stands in for the PASSWORD leg of factor
// management, so minting it from a factor proof would collapse two proofs
// into one.
//
// A plain `satisfies readonly StepUpOperation[]` would NOT have stopped that —
// it only constrains membership, so appending 'enroll_first_factor' still
// typechecks and the exclusion would rest entirely on schemas.test.ts catching
// it. Narrowing the target with `Exclude<>` makes appending it a compile error.
// The test stays as the readable statement of intent.
const STEP_UP_OPERATIONS = [
  'add_factor',
  'rotate_recovery_codes',
  'delete_passkey',
  // #10650: POST /auth/mfa/totp/remove. Provable by passkey or TOTP only —
  // /mfa/step-up refuses SMS for it, and the recovery variant below stays
  // limited to delete_passkey.
  'remove_totp',
  'register_approver_device',
  'agent_rollback',
  'device_maintenance',
  'device_move_org',
  'device_force_reboot',
  'parked_device_assign',
  'parked_device_assign_bulk',
  'pre_assignment_enable',
  'holding_area_technician_access_enable',
  'deploy_key_mint',
  'deploy_key_rotate',
  'ai_script_lane_grant',
  'ai_partner_script_ceiling_grant',
  'ai_partner_mcp_proposal_ceiling',
  'topology_arm',
  'backup_unattested_restore',
  'autopay_charge_now',
  'partner_payment_settings_update',
  'autopay_request_recipient',
  'org_payment_settings_update',
  'migration_window_open',
  'caller_verification_administrative_disable',
  'wisp_grant',
  'device_reattach',
  'device_tpm_baseline_accept',
  'wisp_acknowledge_failures',
  'recovery_key_reveal',
  'recovery_credential_mint',
  'user_move_org',
] as const satisfies readonly Exclude<
  StepUpOperation,
  'enroll_first_factor' | 'sso_reauth_manage_factor' | 'approval_decide'
>[];
const stepUpOperation = z
  .enum(STEP_UP_OPERATIONS)
  .default('add_factor');
export const rollbackStepUpResource = z.object({
  deviceId: z.string().uuid(),
  currentVersion: z.string().min(1).max(100),
  targetVersion: z.string().min(1).max(100),
  reason: z.string().trim().min(1).max(1000),
});
// RMM-QA-176 D11: the maintenance binding. Mirrors maintenanceModeSchema /
// bulkMaintenanceSchema (routes/devices/schemas.ts) exactly — a value the
// device route would accept but this schema would not (or vice versa) is a
// grant a technician can mint and never spend, or spend for more than they
// proved. Both sides import the maxima from services/maintenanceStepUpLimits.ts.
export const maintenanceStepUpResource = z.object({
  deviceIds: z.array(z.string().uuid()).min(1).max(MAINTENANCE_MAX_BULK_DEVICES),
  reason: z.string().trim().min(3).max(500),
  durationHours: z.number().int().min(1).max(MAINTENANCE_MAX_DURATION_HOURS),
});
// Device move-org step-up (spec 2026-09-18 D2): the move binding. Mirrors
// moveOrgSchema (routes/devices/schemas.ts) plus the path param. A value the
// device route would accept but this schema would not (or vice versa) is a
// grant a technician can mint and never spend, or spend for more than they
// proved. acceptCurrencyMismatch stays optional on both sides; the digest
// normalises its absence to false.
export const moveOrgStepUpResource = z.object({
  deviceId: z.string().uuid(),
  targetOrgId: z.string().uuid(),
  targetSiteId: z.string().uuid(),
  acceptCurrencyMismatch: z.boolean().optional(),
});
// #8729 force reboot: one device. `.strict()` AND last in `stepUpResource`
// below: the union parses the body before the per-operation schema does, and a
// loose `{ deviceId }` member placed earlier would match (and strip) the
// richer device bindings such as move-org's.
export const forceRebootStepUpResource = z.object({
  deviceId: z.string().uuid(),
}).strict();
// Parked-device assignment bindings. Mirror the pre-assignment route bodies
// (routes/preAssignment.ts): one device + destination, or a batch of them.
export const parkedAssignStepUpResource = z.object({
  deviceId: z.string().uuid(),
  targetOrgId: z.string().uuid(),
  targetSiteId: z.string().uuid(),
});
export const parkedBulkAssignStepUpResource = z.object({
  items: z.array(parkedAssignStepUpResource).min(1).max(PARKED_ASSIGN_MAX_BULK_ITEMS),
});
// Reinstall reattach (#8318 spec §8): mirrors what POST /devices/:id/reattach
// binds — the pair, the target's install (its opaque `targetVersion`, as the
// candidates read showed it), the evidence level and the restore choice.
// Strict, and FIRST in the coarse union below, so no other binding can swallow
// it and no extra key is silently dropped.
export const deviceReattachStepUpResource = z.object({
  sourceDeviceId: z.string().uuid(),
  targetDeviceId: z.string().uuid(),
  targetVersion: z.string().regex(REATTACH_TARGET_VERSION_PATTERN),
  evidenceLevel: z.enum(['hint', 'tpm_continuity']),
  restoreDecommissioned: z.boolean(),
}).strict();
// Accepting a held TPM key change (#8318 wave T2): mirrors what
// POST /devices/:id/tpm-baseline/mismatch binds. Strict, and first in the
// coarse union, so no looser `deviceId` binding swallows it.
export const deviceTpmBaselineAcceptStepUpResource = z.object({
  deviceId: z.string().uuid(),
  baselineVersion: z.string().regex(TPM_BASELINE_VERSION_PATTERN),
}).strict();
// Turning ON deploy-key enrollment for a partner: bound to the partner, and
// only ever to enabled=true (turning it off needs no step-up).
export const preAssignmentEnableStepUpResource = z.object({
  partnerId: z.string().uuid(),
  enabled: z.literal(true),
});
// Turning ON holding-area triage by technicians (#8318 §9, wave H): bound to
// the partner, and only ever to enabled=true (turning it off needs no step-up).
export const holdingAreaTechnicianAccessEnableStepUpResource = z.object({
  partnerId: z.string().uuid(),
  enabled: z.literal(true),
});
// Minting a holding-area deploy key (#8318 wave D-1): bound to the partner,
// the image label and the key's limits (lifetime, uses, parked cap, source
// networks), under the same rules the route applies. Rotating one: bound to
// the partner, the key being rotated and the successor's limits (an omitted
// limit is inherited, a null sourceCidrs clears the list). Both strict, and
// FIRST in the coarse union below, so the non-strict { partnerId, ... }
// members cannot match first and strip the bound fields.
export const deployKeyMintStepUpResource = z.object({
  partnerId: z.string().uuid(),
  imageLabel: deployKeyImageLabelSchema,
  ...deployKeyMintGrantTermsShape,
}).strict();
export const deployKeyRotateStepUpResource = z.object({
  partnerId: z.string().uuid(),
  deployKeyId: z.string().uuid(),
  ...deployKeyRotateGrantTermsShape,
}).strict();
// Coarse pre-filter only. The AUTHORITY on "does this resource match this
// operation" is RESOURCE_BOUND_OPERATIONS in routes/auth/mfa.ts, which
// re-parses under the operation's own schema — a union member alone would
// happily accept a rollback-shaped body under operation:'device_maintenance'.
// AI script authoring W04 (#5612): the unattended-lane grant / reset binding.
// One org, one value — mirrors scriptLanePolicyResourceDigest exactly.
// `widening` is present only for a WIDENING save (tier/classes/rate/emptied
// protectedResources/proposingEnabled) on an already-enabled
// lane, so the grant is bound to the exact wider values shown to the
// operator, not just the boolean flip.
const scriptLaneWideningResource = z.object({
  maxUnattendedRiskTier: z.enum(['low', 'medium']),
  unattendedAllowedClasses: z.array(z.string()),
  maxUnattendedPerHour: z.number().int().min(0).max(100),
  protectedResourcesEmptied: z.boolean(),
  // The protected resources the save leaves in force, bounded like the policy
  // routes' own protectedResources input. Required: a resource without it
  // cannot name what the grant approves.
  protectedResources: z.object({
    services: z.array(z.string().trim().max(200)).max(200),
    paths: z.array(z.string().trim().max(500)).max(200),
    registryKeys: z.array(z.string().trim().max(500)).max(200),
    deviceTags: z.array(z.string().trim().max(100)).max(200),
  }),
  // reviewerModel retired (W08, #7606). Non-strict object: a cached client that
  // still sends it has the key stripped, and the digest is computed server-side
  // from explicitly picked fields on both the mint and the redeem side.
  proposingEnabled: z.boolean(),
});
export const scriptLaneStepUpResource = z.object({
  orgId: z.string().uuid(),
  unattendedEnabled: z.boolean(),
  reset: z.boolean().optional(),
  widening: scriptLaneWideningResource.optional(),
});
// Partner-wide sibling: raising the PARTNER ceiling (`unattendedAllowed`) is
// the same class of action, fanned out to every opted-in org under it.
export const partnerScriptCeilingStepUpResource = z.object({
  partnerId: z.string().uuid(),
  unattendedAllowed: z.boolean(),
  widening: scriptLaneWideningResource.optional(),
});
// Partner MCP unattended proposal ceiling — mirrors partnerMcpProposalCeilingResourceDigest.
export const partnerMcpProposalCeilingStepUpResource = z.object({
  partnerId: z.string().uuid(),
  mcpUnattendedProposalMaxRisk: z.enum(MCP_UNATTENDED_PROPOSAL_CEILINGS),
}).strict();
// Topology M3 arm binding — mirrors topologyArmResourceDigest exactly.
export const topologyArmStepUpResource = z.object({
  siteId: z.string().uuid(),
  action: z.enum(['arm_policy', 'arm_telemetry']),
  subjectId: z.string().uuid(),
});
// Unattested restore binding — mirrors unattestedRestoreResourceDigest
// (services/mfaStepUpGrant.ts). commandType is limited to the privileged
// restore types (services/backupRestoreGate.ts): read-only validation never
// needs a step-up, so a grant for it could never be spent.
export const unattestedRestoreStepUpResource = z.object({
  snapshotId: z.string().uuid(),
  targetDeviceId: z.string().uuid(),
  commandType: z.enum([
    'backup_restore', 'mssql_restore', 'hyperv_restore', 'vm_restore_from_backup', 'vm_instant_boot',
    'bmr_recover', 'bare_metal_rebuild',
  ]),
});
// Autopay charge now: one invoice (routes/invoices/autopay.ts).
export const autopayChargeNowStepUpResource = z.object({ invoiceId: z.string().uuid() });
// Partner payment settings: the partner and the exact patch, parsed by the
// same shared schema the PUT route uses, so a grant can be minted only for a
// patch the route would accept (routes/billingPaymentSettings.ts).
export const partnerPaymentSettingsStepUpResource = z.object({
  partnerId: z.string().uuid(),
  settings: partnerPaymentSettingsPatchSchema,
});
// Organization payment settings: the organization and the exact patch, parsed
// by the same shared schema the org PUT route uses. `guid`, as on that route's
// path parameter (routes/billingPaymentSettings.ts).
export const orgPaymentSettingsStepUpResource = z.object({
  orgId: z.string().guid(),
  settings: orgPaymentSettingsPatchSchema,
});
// Opening a ticket migration window (#8313): mirrors the POST
// /migration-windows body the grant is consumed by (routes/migrationWindows.ts).
// The shape lives in @breeze/shared so the import wizard builds exactly what the grant binds.
export const migrationWindowOpenStepUpResource = migrationWindowOpenStepUpResourceSchema;
// Redirected authorization request: mirrors the request body of
// POST /billing/autopay/requests when recipientOverride is set.
export const autopayRequestRecipientStepUpResource = z.object({
  orgIds: z.array(z.string().uuid()).min(1).max(500),
  recipientOverride: z.string().email().max(255),
  mode: z.enum(['request', 'reauthorize']).optional(),
});
// Caller verification administrative disable (#6354 W05): mirrors
// administrativeCallerVerificationSchema's reason bounds; the digest binds the
// exact Entra subject so a grant cannot be spent against another contact.
export const callerVerificationAdministrativeStepUpResource = z.object({
  orgId: z.string().uuid(),
  entraTenantId: z.string().min(1).max(64),
  entraOid: z.string().min(1).max(64),
  reason: z.string().trim().min(20).max(2000),
}).strict();
// Wisp W02 (Wisp design §4.2): grant create/refresh. `requestedCeilingHash` is
// the server-computed hash from GET /wisp/grants/preview. `.strict()` and FIRST
// in `stepUpResource`: the non-strict { partnerId } members below would
// otherwise match first and strip orgId/requestedCeilingHash. No grantor
// field — the digest always uses the authenticated caller.
export const wispGrantStepUpResource = z.object({
  partnerId: z.string().uuid(),
  orgId: z.string().uuid().nullable(),
  requestedCeilingHash: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();
// Wisp autonomy ladder W02 (#12956, R9): acknowledging the adverse attempts
// that suspend a Wisp operation. Mirrors wispAcknowledgeResourceDigest and the
// service's bounds (services/wisp/operationSuspension.ts, restated here so this
// module does not import the database graph):
//  - at most WISP_ACKNOWLEDGE_MAX_ATTEMPTS attempts, no id twice;
//  - `adverseAt` is the wire text the page was given — UTC with microseconds
//    (WISP_ADVERSE_AT_PATTERN), never re-rendered through a JS Date;
//  - `reason` trimmed, 1..500 (the DB CHECK on wisp_ack_reason);
//  - `opKey` 1..200 (the DB CHECK on wisp_op_key).
// `.strict()` and FIRST in `stepUpResource`, like wispGrantStepUpResource.
const wispAcknowledgeAttemptResource = z.object({
  intentId: z.string().uuid(),
  // W03b: `unconfirmed` is a policy-authorised attempt that could not be confirmed.
  kind: z.enum(WISP_ACKNOWLEDGE_KINDS),
  adverseAt: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/),
}).strict();
export const wispAcknowledgeFailuresStepUpResource = z.object({
  orgId: z.string().uuid(),
  opKey: z.string().min(1).max(200),
  attempts: z.array(wispAcknowledgeAttemptResource)
    .min(1)
    .max(WISP_ACKNOWLEDGE_MAX_ATTEMPTS)
    .refine(
      (attempts) => new Set(attempts.map((attempt) => attempt.intentId.toLowerCase())).size === attempts.length,
      { message: 'An attempt is listed twice' },
    ),
  reason: z.string().trim().min(1).max(500),
}).strict();
// Recovery secrets (middleware/provenSecondFactor.ts). Strict and first in the
// union below, so no looser member swallows or trims them.
export const recoveryKeyRevealStepUpResource = z.object({
  deviceId: z.string().uuid(),
  keyId: z.string().uuid(),
}).strict();
export const recoveryCredentialMintStepUpResource = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('bmr_token'), snapshotId: z.string().uuid() }).strict(),
  z.object({ kind: z.literal('bmr_recovery'), snapshotId: z.string().uuid() }).strict(),
  z.object({ kind: z.literal('bmr_recovery_code'), recoveryId: z.string().uuid() }).strict(),
]);
// #12683 member move into an organization (spec D2). `.strict()` and FIRST in
// `stepUpResource`, like the Wisp resources: a looser member must not match
// first and strip `roleId` or `siteIds` before the digest. Mirrors the move
// route's body: `siteIds` omitted or null is every site, `[]` is refused.
export const userMoveOrgStepUpResource = z.object({
  userId: z.string().uuid(),
  orgId: z.string().uuid(),
  roleId: z.string().uuid(),
  siteIds: z.array(z.string().uuid()).min(1).nullable().optional(),
}).strict();
const stepUpResource = z.union([userMoveOrgStepUpResource, recoveryKeyRevealStepUpResource, recoveryCredentialMintStepUpResource, wispAcknowledgeFailuresStepUpResource, deployKeyMintStepUpResource, deployKeyRotateStepUpResource, deviceTpmBaselineAcceptStepUpResource, deviceReattachStepUpResource, wispGrantStepUpResource, callerVerificationAdministrativeStepUpResource, rollbackStepUpResource, maintenanceStepUpResource, moveOrgStepUpResource, parkedAssignStepUpResource, parkedBulkAssignStepUpResource, scriptLaneStepUpResource, partnerScriptCeilingStepUpResource, partnerMcpProposalCeilingStepUpResource, topologyArmStepUpResource, preAssignmentEnableStepUpResource, holdingAreaTechnicianAccessEnableStepUpResource, unattestedRestoreStepUpResource, autopayChargeNowStepUpResource, partnerPaymentSettingsStepUpResource, autopayRequestRecipientStepUpResource, orgPaymentSettingsStepUpResource, forceRebootStepUpResource]);
export const mfaStepUpSchema = z.discriminatedUnion('method', [
  z.object({
    method: z.literal('totp'),
    code: stepUpSixDigit,
    operation: stepUpOperation,
    resource: stepUpResource.optional(),
    passkeyId: z.string().uuid().optional(),
  }),
  z.object({
    method: z.literal('sms'),
    code: stepUpSixDigit,
    operation: stepUpOperation,
    resource: stepUpResource.optional(),
    passkeyId: z.string().uuid().optional(),
  }),
  z.object({
    method: z.literal('passkey'),
    credential: stepUpAssertion,
    operation: stepUpOperation,
    resource: stepUpResource.optional(),
    passkeyId: z.string().uuid().optional(),
  }),
  z.object({
    method: z.literal('recovery'),
    code: z.string().refine(isMfaRecoveryCode, { message: 'Invalid code' }),
    operation: z.literal('delete_passkey'),
    passkeyId: z.string().uuid(),
    resource: z.never().optional(),
  }),
]);

export const acceptInviteSchema = z.object({
  token: z.string().min(1),
  password: z.string().min(8),
});

export const invitePreviewSchema = z.object({
  token: z.string().min(1),
});

// ============================================
// Types
// ============================================

export type PublicTokenPayload = {
  accessToken: string;
  expiresInSeconds: number;
};

export type UserTokenContext = {
  roleId: string | null;
  partnerId: string | null;
  orgId: string | null;
  scope: 'system' | 'partner' | 'organization';
};

// ============================================
// Constants
// ============================================

// SR2-21: the terms-of-service version recorded on a pending registration (and
// carried through to account creation at verification time). Bump when the ToS
// text materially changes so the accepted version is auditable per signup.
export const TERMS_VERSION = 'v1';

export const REFRESH_COOKIE_NAME = 'breeze_refresh_token';
export const REFRESH_COOKIE_PATH = '/api/v1/auth';
export const REFRESH_COOKIE_MAX_AGE_SECONDS = 7 * 24 * 60 * 60;
export const INVITE_TOKEN_TTL_SECONDS = 7 * 24 * 60 * 60; // 7 days; the stored invite's lifetime is STAFF_INVITE_GRANT_TTL_SECONDS (services/staffInviteGrant.ts)
export const CSRF_HEADER_NAME = 'x-breeze-csrf';
export const CSRF_COOKIE_NAME = 'breeze_csrf_token';
export const CSRF_COOKIE_PATH = '/';
export const ANONYMOUS_ACTOR_ID = '00000000-0000-0000-0000-000000000000';
