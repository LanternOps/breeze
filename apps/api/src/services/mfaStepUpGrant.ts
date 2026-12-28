import { createHash, randomUUID } from 'crypto';
import type { WispAcknowledgeKind } from '@breeze/shared';
import { getRedis } from './redis';

/**
 * Existing-factor step-up grants for sensitive MFA mutations on an
 * ALREADY-PROTECTED account, registering an authenticator device as an
 * approver, and the other purpose-bound operations listed below.
 *
 * Minted by FOUR sources: (1) `POST /auth/mfa/step-up`, after the caller
 * proves an existing factor (TOTP/SMS/passkey); (2)
 * `POST /authenticator/register-grant`, the fallback for accounts with no
 * stronger factor, on a password proof or (#9007) on a single-use exchange of
 * an SSO re-auth grant from (4); (3) `mintLoginRegisterGrant`
 * (`routes/auth/helpers.ts`), a best-effort login-time mint for mobile
 * clients only; (4) the SSO re-auth callback (`GET /sso/callback`, reauth
 * mode), the passwordless equivalent of the password proof — see #4018. Its
 * `enroll_first_factor` / `sso_reauth_manage_factor` grant is spent either on
 * factor enrollment/management or on that one exchange at (2), never both.
 *
 * Grants from (1) are presented back to a factor-addition endpoint
 * (`/mfa/enable`, setup-confirm, `/mfa/sms/enable`, `/passkeys/register/*`) or
 * recovery-code rotation as `stepUpGrantId`. Grants for approver-device
 * registration are presented as `registerGrantId` to
 * `POST /authenticator/devices/webauthn/options`,
 * `POST /authenticator/devices/webauthn/verify`, or the mobile
 * `POST /authenticator/devices`.
 *
 * Bound to the live `authEpoch`/`mfaEpoch` + the initiating session's `sid` so
 * a factor change (which bumps `mfa_epoch` + revokes refresh families) or a
 * session switch invalidates any outstanding grant. Single-use via Redis
 * `getdel` at the terminal write; non-consuming `validateStepUpGrant` exists
 * for the intermediate `webauthn/options` step (the SAME grant is consumed
 * later at `webauthn/verify`).
 */
/** Operations a step-up grant can authorize. A grant minted for one operation
 * can never validate/consume for another (bindsMatch checks equality). */
export type StepUpOperation =
  | 'add_factor'
  | 'rotate_recovery_codes'
  | 'delete_passkey'
  // #10650: removing the authenticator app on its own (POST
  // /auth/mfa/totp/remove) without switching MFA off. Proven by a passkey or
  // the authenticator itself; /mfa/step-up refuses SMS for it.
  | 'remove_totp'
  | 'register_approver_device'
  | 'agent_rollback'
  | 'enroll_first_factor'
  // #4045: the SSO re-auth callback's OTHER output. A passwordless account
  // that already holds a factor proves "user at the keyboard" through a fresh,
  // forced IdP round-trip instead of the password it does not have. It
  // replaces ONLY the password leg of recovery-code rotation, passkey deletion
  // and MFA disable — each of which still demands its own existing-factor
  // proof (an operation-bound step-up grant, or a live MFA code). Minted only
  // by GET /sso/callback (reauth mode) for an MFA-protected account, and
  // compiler-excluded from the client-requestable STEP_UP_OPERATIONS in
  // routes/auth/schemas.ts exactly like `enroll_first_factor`.
  | 'sso_reauth_manage_factor'
  // RMM-QA-176: entering or EXTENDING device maintenance mode. Bound by
  // resourceDigest to the exact { deviceIds, reason, durationHours } the
  // technician was shown, so a grant can never be replayed against a
  // different device set or a longer window.
  | 'device_maintenance'
  // Device move-org step-up (spec 2026-09-18): relocating a device to another
  // organization rewrites org_id on 64 device-scoped tables in one transaction
  // and is cross-tenant by definition. Bound by resourceDigest to the exact
  // { deviceId, targetOrgId, targetSiteId, acceptCurrencyMismatch } the
  // operator was shown, so a grant can never be replayed against a different
  // device, destination, or billing acknowledgement.
  | 'device_move_org'
  // #8729 "Force reboot now": an immediate reboot that force-closes running
  // apps and discards unsaved work. Bound by resourceDigest to { deviceId }, so
  // a grant minted for one device can never force-reboot another. Single-use.
  | 'device_force_reboot'
  // Parked-device assignment: moving a device out of the partner's holding
  // area into a customer org. Single: bound to { deviceId, targetOrgId,
  // targetSiteId }. Bulk: ONE grant bound to the whole sorted batch — a
  // single-device grant never covers a batch, and a batch grant never covers
  // a different batch.
  | 'parked_device_assign'
  | 'parked_device_assign_bulk'
  // Turning ON deploy-key enrollment for a partner (a new way for devices to
  // enroll into its holding area). Bound to the partner; the resource schema
  // only accepts enabled=true. Turning it OFF is a kill switch and needs no
  // step-up.
  | 'pre_assignment_enable'
  // Turning ON holding-area triage by technicians limited to selected orgs
  // (#8318 §9, wave H): it widens who sees and assigns the partner's parked
  // devices. Bound to the partner; the resource schema only accepts
  // enabled=true. Turning it OFF only narrows, so it needs no step-up.
  | 'holding_area_technician_access_enable'
  // Minting or rotating a holding-area deploy key (#8318 wave D-1): each opens
  // a new way for devices to enroll into the partner's holding area. Mint is
  // bound to { partnerId, imageLabel }; rotate to { partnerId, deployKeyId }
  // (the key being rotated). Revoking only closes, so it needs no step-up.
  | 'deploy_key_mint'
  | 'deploy_key_rotate'
  // AI script authoring W04 (#5612): enabling the unattended lane on an org
  // is the same class of action as enabling agent act mode — a fresh MFA
  // proof, bound to the org AND to the value being set, so a grant minted to
  // turn the lane ON cannot be replayed to widen something else.
  | 'ai_script_lane_grant'
  // Partner-wide sibling of `ai_script_lane_grant`: raising the PARTNER
  // ceiling (`unattended_allowed` and, while it is already true, any
  // widening of tier/classes/rate/protected-resources/proposing) fans
  // out to every org under the partner that has opted in, so it gets the
  // same fresh-MFA-plus-resource-binding treatment as the org-scope grant.
  | 'ai_partner_script_ceiling_grant'
  // Raising the partner's MCP unattended proposal ceiling lets designated MCP
  // principals run reviewed AI scripts up to that risk with no human approval.
  | 'ai_partner_mcp_proposal_ceiling'
  // #5601: a "recent ceremony" credential for consecutive approval decides.
  // THE ONLY MULTI-USE OPERATION IN THIS MODULE — redeemed with the
  // non-consuming `readStepUpGrant`/`validateStepUpGrant` (GET), never
  // `consumeStepUpGrant` (GETDEL), so one passkey ceremony can cover the
  // several Tier-3 rows one AI conversation raises inside the TTL.
  //
  // That deviation is safe only because the other bounds are tighter than any
  // other operation's: it is minted and redeemed for SUPERVISED rows only
  // (four_eyes keeps its per-approval passkey, Todd's call 2026-09-11), the
  // digest pins one conversation + one org + one risk tier
  // (services/approvals/approvalDecideGrant.ts), critical/L4 is excluded
  // outright, the minting approver device must still be live at redeem,
  // redeeming mints nothing so the window cannot ratchet forward, and the
  // TTL is 120 s (OPERATION_TTL_SECONDS below), not the 300 s default.
  //
  // MUST NOT be client-requestable: it is deliberately excluded from
  // STEP_UP_OPERATIONS in routes/auth/schemas.ts, by the compiler. Letting a
  // client mint one would turn an ordinary TOTP step-up into a bypass of the
  // enforcing-partner L3 passkey floor on supervised rows.
  | 'approval_decide'
  // Topology M3 (#5999, amendments M3-D2/D3): arming a recurring monitoring
  // policy or a standing interface-telemetry poll hands unattended, repeating
  // execution on customer machines to a stored frozen actor. Bound by
  // resourceDigest to the exact { siteId, action, subjectId } the operator saw,
  // so a grant for one policy/target can never arm another.
  | 'topology_arm'
  // Restoring a backup that has no usable integrity attestation (written
  // before attestations existed, or a device-local backup restored onto
  // another device). Bound by resourceDigest to exactly one { snapshotDbId,
  // targetDeviceId, commandType }; consumed when the restore is requested,
  // and recorded as a durable authorization with its audit event
  // (services/backupRestoreAuthorization.ts).
  | 'backup_unattested_restore'
  // Charging a client now (autopay): an off-session payment the MSP starts by
  // hand. Bound by resourceDigest to exactly one invoice; consumed right
  // before the charge is reserved, so it can never pay a different invoice.
  | 'autopay_charge_now'
  // Saving the partner's payment settings (automatic-payment cap, schedule,
  // fees, reminders). Bound to the partner AND to the exact values saved, so
  // a grant minted for one change cannot save a different, wider one.
  | 'partner_payment_settings_update'
  // Sending a client's automatic-payment authorization request to an address
  // other than its billing contact. Bound to the exact org set, recipient and
  // request mode.
  | 'autopay_request_recipient'
  // Saving an organization's own payment settings, which override the
  // partner's (cap, schedule, fees, payment methods, reminders). Asked for only
  // when a saved value differs from the stored one; bound to the organization
  // AND to the exact values saved, like partner_payment_settings_update.
  | 'org_payment_settings_update'
  // Ticket migration windows (#8313): opening a window widens a keyless
  // partner service principal into import mode across the chosen orgs. Bound
  // to the exact { partnerId, principalId, sorted orgIds, endsAt,
  // writesPerHour } the admin confirmed, so a grant can never open a wider,
  // longer or faster window than the one shown.
  | 'migration_window_open'
  // Caller verification (#6354 W05): an administrative disable authorised by
  // an interactive step-up instead of a caller challenge. Bound to the exact
  // { orgId, Entra tenant, Entra OID, reason } the technician confirmed.
  | 'caller_verification_administrative_disable'
  // Wisp W02 (Wisp design §4.2): creating or refreshing (widening) a
  // delegation grant. Bound by resourceDigest to the grantor (always the
  // caller), the anchor partner, the scope org ('*' = partner-wide) and the
  // server-computed ceiling hash the user was shown (GET /wisp/grants/preview),
  // so a grant can never be spent on a different scope or a wider ceiling.
  // TTL 600 s (OPERATION_TTL_SECONDS below).
  | 'wisp_grant'
  // Reinstall reattach (#8318 spec §8): reattaching a reinstalled machine to
  // an existing device record retires the source row and hands the target's
  // identity, history and configuration to the new install. Bound by
  // resourceDigest to { sourceDeviceId, targetDeviceId, targetVersion,
  // evidenceLevel, restoreDecommissioned }: the exact pair and, through the
  // opaque targetVersion (an HMAC over the target's agent_id and install
  // incarnation, services/deviceReattach/targetVersion.ts), the exact install
  // of the target the technician was shown, so a grant
  // can never be spent on another pair, on a target that re-enrolled since, or
  // to restore a removed record nobody agreed to restore. Consumed inside the
  // intent's creating transaction, after every refusal
  // (services/deviceReattach/requestIntent.ts), so a refusal never burns it.
  | 'device_reattach'
  // Accepting a held TPM key change as a device's new baseline (#8318 wave
  // T2): the key a reattach compares against. Bound by resourceDigest to
  // { deviceId, baselineVersion }, the opaque version of the exact baseline
  // and held key the operator reviewed (services/tpmBaseline), so a grant can
  // never accept a different key. Consumed after every refusal.
  | 'device_tpm_baseline_accept'
  // Wisp autonomy ladder W02 (#12956, R9): acknowledging the adverse attempts
  // that suspend a Wisp operation for the whole org. `requireMfa()` alone
  // follows the tenant's MFA setting, so this proven-factor grant is what
  // makes the acknowledgement a second-factor action. Bound by resourceDigest
  // to the exact { orgId, opKey, attempts (id, kind, adverse time), reason }
  // the person was shown (wispAcknowledgeResourceDigest), so a grant can never
  // acknowledge an attempt the page did not show. Single-use, default TTL.
  | 'wisp_acknowledge_failures'
  // Revealing a device's disk-encryption recovery key
  // (middleware/provenSecondFactor.ts). Bound by resourceDigest to
  // { deviceId, keyId }: one grant reveals one key, once. Validated before
  // the route's limits and spent immediately before the key is decrypted.
  | 'recovery_key_reveal'
  // Minting a bare-metal recovery credential that is shown to the person: a
  // recovery token or a recovery (with its one-time code) for one snapshot,
  // or a fresh code for one existing recovery. Bound by resourceDigest to the
  // kind of credential AND its target (recoveryCredentialMintResourceDigest),
  // so a grant for one never mints another. Spent immediately before the
  // credential is created.
  | 'recovery_credential_mint'
  // Moving a partner team member into one of the partner's organizations
  // (#12683, spec 2026-11-28 D2/D6): it ends a partner identity, signs the
  // person out everywhere and revokes their human API keys, and no single call
  // undoes it. Bound by resourceDigest to the exact { userId, orgId, roleId,
  // siteIds } the operator confirmed (userMoveOrgResourceDigest), so a grant
  // can never move another person, or into another org, role or site set.
  | 'user_move_org';

export interface StepUpGrant {
  id: string;
  userId: string;
  operation: StepUpOperation;
  authEpoch: number;
  mfaEpoch: number;
  sid: string;
  resourceDigest: string;
}

export type StepUpGrantBinding = Omit<StepUpGrant, 'id'>;
type GrantBind = Omit<StepUpGrantBinding, 'resourceDigest'> & { resourceDigest?: string };

/**
 * Server-written payload stored ALONGSIDE a grant's binding (#5601).
 *
 * Deliberately NOT part of `bindsMatch`: `bindsMatch` is a statement about
 * facts the CALLER must present correctly, and this is data the server wrote
 * to itself. Including it would make the binding depend on values no caller
 * ever supplies, turning a legitimate redeem into a confusing mismatch.
 *
 * Only `approval_decide` uses it today, to carry the achieved assurance level,
 * the factor, the device that signed, and the moment the ceremony actually
 * happened across the reuse window. Typed as `unknown` here on purpose — this
 * module must not learn the approvals domain's shapes; the redeeming service
 * validates it (services/approvals/approvalDecideGrant.ts).
 */
type StoredGrant = StepUpGrantBinding & { context?: unknown };

const TTL_SECONDS = 300;

/**
 * Per-operation TTL overrides. Every single-use operation keeps the 300 s
 * default above; `approval_decide` (#5601) is the one MULTI-USE grant in the
 * codebase, so its window is deliberately shorter — 120 s, Todd's call on
 * 2026-09-11 — because inside it a live stolen access token plus a leaked
 * grant id can repeat a decide the session is already authorised to make.
 * Kept here, next to the default, so a reader comparing the two numbers sees
 * both in one place; the approvals module derives its own age bound from
 * `stepUpGrantTtlSeconds` rather than re-declaring the number.
 */
const OPERATION_TTL_SECONDS: Partial<Record<StepUpOperation, number>> = {
  approval_decide: 120,
  // Wisp W02: the grant-creation modal shows the ceiling preview, then the
  // factor prompt, then the confirm — a longer single-use window (spec §4.2).
  wisp_grant: 600,
};

/** Redis TTL a grant of this operation is written with. */
export function stepUpGrantTtlSeconds(operation: StepUpOperation): number {
  return OPERATION_TTL_SECONDS[operation] ?? TTL_SECONDS;
}

const key = (id: string) => `mfa:stepup:${id}`;

function bindsMatch(record: GrantBind, bind: GrantBind): boolean {
  return record.userId === bind.userId
    && record.operation === bind.operation
    && record.authEpoch === bind.authEpoch
    && record.mfaEpoch === bind.mfaEpoch
    && record.sid === bind.sid
    && (record.resourceDigest ?? '') === (bind.resourceDigest ?? '');
}

/**
 * Canonical form of a uuid id inside a resource digest (#10119). Postgres
 * renders a `uuid` column lowercase, but a client may send any case in a path
 * segment or a request body, so the mint and the redeeming route would
 * otherwise hash two different strings for the same device and the grant could
 * never be spent: an unrecoverable 403 `STEP_UP_REQUIRED`.
 *
 * Only ever apply this to a field that is uuid-typed AT ITS SOURCE — a Zod
 * `.uuid()` on the binding schema, or a uuid column. Case is not significant
 * in a uuid, so folding it loses nothing. It IS significant in free text: a
 * maintenance `reason`, a rollback version string, an Entra tenant or object id
 * (`z.string().min(1).max(64)`, never uuid-validated) must be hashed as given,
 * or two genuinely different bindings could collapse onto one digest.
 */
export function canonicalId(id: string): string {
  return id.trim().toLowerCase();
}

/**
 * The same, for an array of uuid ids. Folds BEFORE dedup and sort, which is the
 * order that matters: `[...new Set(ids)].sort()` on raw input keeps two
 * spellings of one device as two entries, and sorts uppercase ahead of
 * lowercase, so the digest depends on how the caller typed the ids.
 */
export function canonicalIds(ids: readonly string[]): string[] {
  return [...new Set(ids.map(canonicalId))].sort();
}

export function rollbackResourceDigest(input: {
  deviceId: string;
  currentVersion: string;
  targetVersion: string;
  reason: string;
}): `sha256:${string}` {
  const canonical = JSON.stringify({
    currentVersion: input.currentVersion,
    deviceId: canonicalId(input.deviceId),
    reason: input.reason,
    targetVersion: input.targetVersion,
  });
  return `sha256:${createHash('sha256').update(canonical).digest('hex')}`;
}

// The device-maintenance maxima moved to services/maintenanceStepUpLimits.ts —
// see that file's header for why a constant must not live in a module this
// many suites mock wholesale.

/**
 * Canonical digest for a device-maintenance grant.
 *
 * Canonicalization is part of the security contract, not a convenience: the
 * mint route and the maintenance routes must produce byte-identical input for
 * the same operator intent, so `deviceIds` is deduplicated and sorted and
 * `reason` is trimmed here — in ONE function both callers use — rather than at
 * each call site. Keys are emitted in a fixed alphabetical order because
 * JSON.stringify preserves insertion order, which would otherwise let two
 * equivalent objects hash differently.
 */
export function maintenanceResourceDigest(input: {
  deviceIds: string[];
  reason: string;
  durationHours: number;
}): `sha256:${string}` {
  const canonical = JSON.stringify({
    deviceIds: canonicalIds(input.deviceIds),
    durationHours: input.durationHours,
    reason: input.reason.trim(),
  });
  return `sha256:${createHash('sha256').update(canonical).digest('hex')}`;
}

/**
 * Canonical digest for a `device_force_reboot` grant (#8729): the device id
 * alone, so a grant minted for one device can never force-reboot another.
 * Lowercased so the mint and the route agree whatever case each was given
 * the uuid in (#9380 review).
 */
export function forceRebootResourceDigest(input: { deviceId: string }): `sha256:${string}` {
  const canonical = JSON.stringify({ deviceId: canonicalId(input.deviceId) });
  return `sha256:${createHash('sha256').update(canonical).digest('hex')}`;
}

export interface DeviceReattachResource {
  sourceDeviceId: string;
  targetDeviceId: string;
  /** The opaque version of the target's install (services/deviceReattach/targetVersion.ts); hashed as given. */
  targetVersion: string;
  evidenceLevel: 'hint' | 'tpm_continuity';
  restoreDecommissioned: boolean;
}

export interface DeviceTpmBaselineAcceptResource {
  deviceId: string;
  /** The opaque version of the baseline and the held key (services/tpmBaseline); hashed as given. */
  baselineVersion: string;
}

/** Canonical digest for a `device_tpm_baseline_accept` grant (#8318 wave T2). */
export function deviceTpmBaselineAcceptResourceDigest(input: DeviceTpmBaselineAcceptResource): `sha256:${string}` {
  const canonical = JSON.stringify({
    kind: 'device_tpm_baseline_accept',
    deviceId: canonicalId(input.deviceId),
    baselineVersion: input.baselineVersion,
  });
  return `sha256:${createHash('sha256').update(canonical).digest('hex')}`;
}

/**
 * Canonical digest for a `device_reattach` grant (#8318 spec §8). The two
 * device ids are uuid-typed at their source and folded (#10119); the target
 * version is an opaque MAC and hashed exactly as given. Keys in fixed order,
 * the boolean normalised, so the mint and the route
 * hash byte-identical input for the same intent.
 */
export function deviceReattachResourceDigest(input: DeviceReattachResource): `sha256:${string}` {
  const canonical = JSON.stringify({
    kind: 'device_reattach',
    sourceDeviceId: canonicalId(input.sourceDeviceId),
    targetDeviceId: canonicalId(input.targetDeviceId),
    targetVersion: input.targetVersion,
    evidenceLevel: input.evidenceLevel,
    restoreDecommissioned: input.restoreDecommissioned === true,
  });
  return `sha256:${createHash('sha256').update(canonical).digest('hex')}`;
}

/**
 * Canonical digest for a device move-org grant (spec 2026-09-18 D2).
 *
 * Same contract as maintenanceResourceDigest: the mint route and the move
 * route must produce byte-identical input for the same operator intent, so
 * `acceptCurrencyMismatch` is normalised to a boolean HERE (`undefined` and
 * `false` are the same intent) and keys are emitted in fixed alphabetical
 * order. Accepting a currency mismatch is a billing acknowledgement and part
 * of the intent, so it is bound: a grant minted without it cannot authorise a
 * move that sets it.
 */
export function moveOrgResourceDigest(input: {
  deviceId: string;
  targetOrgId: string;
  targetSiteId: string;
  acceptCurrencyMismatch?: boolean;
}): `sha256:${string}` {
  const canonical = JSON.stringify({
    acceptCurrencyMismatch: input.acceptCurrencyMismatch === true,
    deviceId: canonicalId(input.deviceId),
    targetOrgId: canonicalId(input.targetOrgId),
    targetSiteId: canonicalId(input.targetSiteId),
  });
  return `sha256:${createHash('sha256').update(canonical).digest('hex')}`;
}

/**
 * Canonical digest for a member move into an organization (#12683 spec D2).
 * Ids are canonicalized; `siteIds` is de-duplicated and sorted, and `null`
 * (or absent) means every site of the org, so the mint route and the move
 * route hash the same bytes for the same intent in any order or case.
 */
export function userMoveOrgResourceDigest(input: {
  userId: string;
  orgId: string;
  roleId: string;
  siteIds?: readonly string[] | null;
}): `sha256:${string}` {
  const siteIds = input.siteIds == null
    ? null
    : [...new Set(canonicalIds(input.siteIds))].sort();
  const canonical = JSON.stringify({
    kind: 'user_move_org',
    orgId: canonicalId(input.orgId),
    roleId: canonicalId(input.roleId),
    siteIds,
    userId: canonicalId(input.userId),
  });
  return `sha256:${createHash('sha256').update(canonical).digest('hex')}`;
}

export interface ParkedAssignResource {
  deviceId: string;
  targetOrgId: string;
  targetSiteId: string;
}

/** Binding for a single parked-device assignment. */
export function parkedAssignResourceDigest(input: ParkedAssignResource): `sha256:${string}` {
  const canonical = JSON.stringify({
    kind: 'parked_device_assign',
    deviceId: canonicalId(input.deviceId),
    targetOrgId: canonicalId(input.targetOrgId),
    targetSiteId: canonicalId(input.targetSiteId),
  });
  return `sha256:${createHash('sha256').update(canonical).digest('hex')}`;
}

/**
 * Binding for a bulk parked-device assignment: the whole batch, sorted by
 * deviceId so item order does not matter, while adding, removing or changing
 * any item changes the digest.
 */
export function parkedBulkAssignResourceDigest(items: readonly ParkedAssignResource[]): `sha256:${string}` {
  const sorted = [...items]
    .map((item) => ({ deviceId: canonicalId(item.deviceId), targetOrgId: canonicalId(item.targetOrgId), targetSiteId: canonicalId(item.targetSiteId) }))
    .sort((a, b) => (a.deviceId < b.deviceId ? -1 : a.deviceId > b.deviceId ? 1 : 0));
  const canonical = JSON.stringify({ kind: 'parked_device_assign_bulk', items: sorted });
  return `sha256:${createHash('sha256').update(canonical).digest('hex')}`;
}

/** Binding for turning ON holding-area triage by technicians for one partner (#8318 §9). */
export function holdingAreaTechnicianAccessEnableResourceDigest(input: { partnerId: string }): `sha256:${string}` {
  const canonical = JSON.stringify({ kind: 'holding_area_technician_access_enable', partnerId: canonicalId(input.partnerId), enabled: true });
  return `sha256:${createHash('sha256').update(canonical).digest('hex')}`;
}

/** Binding for turning ON deploy-key enrollment for one partner. */
export function preAssignmentEnableResourceDigest(input: { partnerId: string }): `sha256:${string}` {
  const canonical = JSON.stringify({ kind: 'pre_assignment_enable', partnerId: canonicalId(input.partnerId), enabled: true });
  return `sha256:${createHash('sha256').update(canonical).digest('hex')}`;
}

/**
 * Source networks as bound into a deploy-key digest: trimmed, deduplicated
 * and sorted, so the order an admin typed them in never changes the digest.
 * Null means "any source" (mint) or "clear the list" (rotate); undefined (rotate
 * only) means "inherit", kept distinct as the string 'inherit'.
 */
function canonicalSourceCidrs(cidrs: readonly string[] | null | undefined): string[] | null | 'inherit' {
  if (cidrs === undefined) return 'inherit';
  if (cidrs === null) return null;
  return [...new Set(cidrs.map((c) => c.trim()))].sort();
}

/**
 * Binding for minting a deploy key: the partner, the image label and every
 * limit the key will carry, so a grant shown for one set of limits cannot
 * save a wider one. The label is hashed exactly as the route accepts it
 * (trimmed, case kept); an omitted allow-list is the same as null (any source).
 */
export function deployKeyMintResourceDigest(input: {
  partnerId: string;
  imageLabel: string;
  expiresInDays: number;
  maxUsage: number;
  maxParked: number;
  sourceCidrs?: readonly string[] | null;
}): `sha256:${string}` {
  const canonical = JSON.stringify({
    kind: 'deploy_key_mint',
    partnerId: canonicalId(input.partnerId),
    imageLabel: input.imageLabel,
    expiresInDays: input.expiresInDays,
    maxUsage: input.maxUsage,
    maxParked: input.maxParked,
    sourceCidrs: canonicalSourceCidrs(input.sourceCidrs ?? null),
  });
  return `sha256:${createHash('sha256').update(canonical).digest('hex')}`;
}

/**
 * Binding for rotating one deploy key of one partner, with the successor's
 * limits. An omitted maxUsage / maxParked / sourceCidrs is inherited from the
 * old key and bound as such ('inherit'); a null sourceCidrs clears the list.
 */
export function deployKeyRotateResourceDigest(input: {
  partnerId: string;
  deployKeyId: string;
  expiresInDays: number;
  maxUsage?: number;
  maxParked?: number;
  sourceCidrs?: readonly string[] | null;
}): `sha256:${string}` {
  const canonical = JSON.stringify({
    kind: 'deploy_key_rotate',
    partnerId: canonicalId(input.partnerId),
    deployKeyId: canonicalId(input.deployKeyId),
    expiresInDays: input.expiresInDays,
    maxUsage: input.maxUsage ?? 'inherit',
    maxParked: input.maxParked ?? 'inherit',
    sourceCidrs: canonicalSourceCidrs(input.sourceCidrs),
  });
  return `sha256:${createHash('sha256').update(canonical).digest('hex')}`;
}

/**
 * The exact set of values a WIDENING transition on an already-enabled/-opted
 * -in unattended lane touches. Bound into the resource digest so a grant
 * minted to widen one set of fields cannot be replayed to save a DIFFERENT,
 * wider set the operator never saw. `unattendedAllowedClasses` is sorted by
 * the caller before hashing so member order never changes the digest.
 */
export interface ScriptLaneWideningDelta {
  maxUnattendedRiskTier: string;
  unattendedAllowedClasses: string[];
  maxUnattendedPerHour: number;
  protectedResourcesEmptied: boolean;
  /**
   * The protected resources the save leaves in force. Hashed trimmed, de-
   * duplicated and sorted per list, so a grant minted for one resulting set
   * never redeems for a save that keeps a different one.
   */
  protectedResources: {
    services: string[];
    paths: string[];
    registryKeys: string[];
    deviceTags: string[];
  };
  proposingEnabled: boolean;
}

/** The four protected-resource lists for a widening delta, from a stored or submitted value that may be null or partial. */
export function wideningProtectedResources(
  pr: Partial<ScriptLaneWideningDelta['protectedResources']> | null | undefined,
): ScriptLaneWideningDelta['protectedResources'] {
  return {
    services: [...(pr?.services ?? [])],
    paths: [...(pr?.paths ?? [])],
    registryKeys: [...(pr?.registryKeys ?? [])],
    deviceTags: [...(pr?.deviceTags ?? [])],
  };
}

function canonicalEntries(entries: readonly string[] | undefined): string[] {
  return [...new Set((entries ?? []).map((entry) => entry.trim()).filter((entry) => entry.length > 0))].sort();
}

/**
 * The canonical, explicitly-picked form of a widening delta that both digests
 * hash. Picking (rather than spreading the input) means the mint side (a
 * client resource parsed by `routes/auth/schemas.ts`) and the redeem side (the
 * delta the policy routes build server-side) hash the same keys in the same
 * order, and a stray key — e.g. the retired `reviewerModel` from a cached
 * pre-W08 client (#7606) — can never change the digest.
 */
function canonicalWidening(widening: ScriptLaneWideningDelta | undefined) {
  if (!widening) return null;
  return {
    maxUnattendedRiskTier: widening.maxUnattendedRiskTier,
    unattendedAllowedClasses: [...widening.unattendedAllowedClasses].sort(),
    maxUnattendedPerHour: widening.maxUnattendedPerHour,
    protectedResourcesEmptied: widening.protectedResourcesEmptied,
    protectedResources: {
      services: canonicalEntries(widening.protectedResources?.services),
      paths: canonicalEntries(widening.protectedResources?.paths),
      registryKeys: canonicalEntries(widening.protectedResources?.registryKeys),
      deviceTags: canonicalEntries(widening.protectedResources?.deviceTags),
    },
    proposingEnabled: widening.proposingEnabled,
  };
}

/** Bind a factor-removal grant to one exact server-side passkey row. */
/**
 * W04 (#5612): binds an `ai_script_lane_grant` to the org and the requested
 * value (`unattendedEnabled`), and to the lane-reset action when `reset` is
 * set. Same one-org-one-value shape as the maintenance digest. `widening`
 * additionally binds a grant minted for a WIDENING save (tier/classes/rate/
 * emptied protectedResources/proposingEnabled changed while the
 * lane is already enabled) to the exact wider values being persisted.
 */
export function scriptLanePolicyResourceDigest(input: {
  orgId: string;
  unattendedEnabled: boolean;
  reset?: boolean;
  widening?: ScriptLaneWideningDelta;
}): `sha256:${string}` {
  const canonical = JSON.stringify({
    orgId: canonicalId(input.orgId),
    unattendedEnabled: input.unattendedEnabled,
    reset: input.reset === true,
    widening: canonicalWidening(input.widening),
  });
  return `sha256:${createHash('sha256').update(canonical).digest('hex')}`;
}

/**
 * Partner-wide sibling of {@link scriptLanePolicyResourceDigest}: binds an
 * `ai_partner_script_ceiling_grant` to the partner and the requested
 * `unattendedAllowed` value, plus the same widening-delta shape when the
 * ceiling is already allowed and the save raises it further.
 */
export function partnerScriptCeilingResourceDigest(input: {
  partnerId: string;
  unattendedAllowed: boolean;
  widening?: ScriptLaneWideningDelta;
}): `sha256:${string}` {
  const canonical = JSON.stringify({
    partnerId: canonicalId(input.partnerId),
    unattendedAllowed: input.unattendedAllowed,
    widening: canonicalWidening(input.widening),
  });
  return `sha256:${createHash('sha256').update(canonical).digest('hex')}`;
}

/**
 * Binds an `ai_partner_mcp_proposal_ceiling` grant to one partner and the exact
 * ceiling being saved.
 */
export function partnerMcpProposalCeilingResourceDigest(input: {
  partnerId: string;
  mcpUnattendedProposalMaxRisk: string;
}): `sha256:${string}` {
  const canonical = JSON.stringify({
    partnerId: canonicalId(input.partnerId),
    mcpUnattendedProposalMaxRisk: input.mcpUnattendedProposalMaxRisk,
  });
  return `sha256:${createHash('sha256').update(canonical).digest('hex')}`;
}

/** Topology arm step-up binding (M3-D2/D3): one site, one action, one subject. */
export function topologyArmResourceDigest(input: {
  siteId: string;
  action: 'arm_policy' | 'arm_telemetry';
  subjectId: string;
}): `sha256:${string}` {
  const canonical = JSON.stringify({
    action: input.action,
    siteId: canonicalId(input.siteId),
    subjectId: canonicalId(input.subjectId),
  });
  return `sha256:${createHash('sha256').update(canonical).digest('hex')}`;
}

/**
 * Unattested-restore step-up binding: one snapshot, one target device, one
 * restore command type. Keys in fixed order, ids lower-cased, so the mint
 * route and every restore route produce byte-identical input.
 */
export function unattestedRestoreResourceDigest(input: {
  snapshotDbId: string;
  targetDeviceId: string;
  commandType: string;
}): `sha256:${string}` {
  const canonical = JSON.stringify({
    commandType: input.commandType,
    snapshotDbId: canonicalId(input.snapshotDbId),
    targetDeviceId: canonicalId(input.targetDeviceId),
  });
  return `sha256:${createHash('sha256').update(canonical).digest('hex')}`;
}

/**
 * Canonical JSON for an open settings object: keys sorted at every depth and
 * `undefined` dropped, so two equivalent patches always hash the same.
 */
function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value as Record<string, unknown>).sort()
      .filter(key => (value as Record<string, unknown>)[key] !== undefined)
      .map(key => [key, canonicalValue((value as Record<string, unknown>)[key])]));
  }
  return value;
}

/** Charge-now step-up binding: one invoice. */
export function autopayChargeNowResourceDigest(input: { invoiceId: string }): `sha256:${string}` {
  const canonical = JSON.stringify({ kind: 'autopay_charge_now', invoiceId: canonicalId(input.invoiceId) });
  return `sha256:${createHash('sha256').update(canonical).digest('hex')}`;
}

/**
 * Partner payment-settings binding: the partner and every value in the saved
 * patch (as parsed by the shared patch schema on both the mint and the write
 * side), independent of key order.
 */
export function partnerPaymentSettingsResourceDigest(input: {
  partnerId: string;
  settings: Record<string, unknown>;
}): `sha256:${string}` {
  const canonical = JSON.stringify({
    kind: 'partner_payment_settings_update',
    partnerId: canonicalId(input.partnerId),
    settings: canonicalValue(input.settings),
  });
  return `sha256:${createHash('sha256').update(canonical).digest('hex')}`;
}

/**
 * Organization payment-settings binding: the organization and every value in
 * the saved patch (as parsed by the shared org patch schema on both the mint
 * and the write side), independent of key order. Its own `kind`, so a partner
 * grant never fits an organization save.
 */
export function orgPaymentSettingsResourceDigest(input: {
  orgId: string;
  settings: Record<string, unknown>;
}): `sha256:${string}` {
  const canonical = JSON.stringify({
    kind: 'org_payment_settings_update',
    orgId: canonicalId(input.orgId),
    settings: canonicalValue(input.settings),
  });
  return `sha256:${createHash('sha256').update(canonical).digest('hex')}`;
}

/**
 * Migration window open binding (#8313): the partner, the principal, the
 * deduplicated sorted org set, the end (normalised to ISO) and the throughput
 * as requested (null when the admin left the default), independent of order.
 */
export function migrationWindowOpenResourceDigest(input: {
  partnerId: string;
  principalId: string;
  orgIds: readonly string[];
  endsAt: string;
  writesPerHour?: number | null;
}): `sha256:${string}` {
  const canonical = JSON.stringify({
    kind: 'migration_window_open',
    partnerId: canonicalId(input.partnerId),
    principalId: canonicalId(input.principalId),
    orgIds: canonicalIds(input.orgIds),
    endsAt: new Date(input.endsAt).toISOString(),
    writesPerHour: input.writesPerHour ?? null,
  });
  return `sha256:${createHash('sha256').update(canonical).digest('hex')}`;
}

/**
 * Redirected authorization-request binding: the deduplicated, sorted org set,
 * the exact recipient, and the mode (absent means 'request', as on the route).
 */
export function autopayRequestRecipientResourceDigest(input: {
  orgIds: readonly string[];
  recipientOverride: string;
  mode?: 'request' | 'reauthorize';
}): `sha256:${string}` {
  const canonical = JSON.stringify({
    kind: 'autopay_request_recipient',
    mode: input.mode ?? 'request',
    orgIds: canonicalIds(input.orgIds),
    recipientOverride: input.recipientOverride,
  });
  return `sha256:${createHash('sha256').update(canonical).digest('hex')}`;
}

export function callerVerificationAdministrativeDigest(input: {
  orgId: string; entraTenantId: string; entraOid: string; reason: string;
}): `sha256:${string}` {
  const reasonHash = createHash('sha256').update(input.reason.trim()).digest('hex');
  // Only `orgId` is folded: it is `z.string().uuid()`. `entraTenantId` and
  // `entraOid` are `z.string().min(1).max(64)` and never uuid-validated, so they
  // are hashed exactly as given (#10119).
  const canonical = [canonicalId(input.orgId), input.entraTenantId, input.entraOid, reasonHash].join('|');
  return `sha256:${createHash('sha256').update(canonical).digest('hex')}`;
}

/**
 * Wisp W02 grant binding (w00 "Flags, env, permissions"): canonical
 * `${grantorUserId}:${partnerId}:${orgId ?? '*'}:${requestedCeilingHash}`.
 * The grantor is always the authenticated caller, never a body field.
 */
export function wispGrantResourceDigest(input: {
  grantorUserId: string;
  partnerId: string;
  orgId: string | null;
  requestedCeilingHash: string;
}): `sha256:${string}` {
  // `requestedCeilingHash` is a server-computed `^[a-f0-9]{64}$` digest, not an
  // id, so it is left exactly as given (#10119).
  const canonical = `${canonicalId(input.grantorUserId)}:${canonicalId(input.partnerId)}:${input.orgId === null ? '*' : canonicalId(input.orgId)}:${input.requestedCeilingHash}`;
  return `sha256:${createHash('sha256').update(canonical).digest('hex')}`;
}

/**
 * One Wisp attempt exactly as the acknowledgement page showed it: adverse
 * (`failed`, `did_not_hold`) or, from W03b, `unconfirmed` (a policy-authorised
 * attempt that could not be confirmed).
 */
export interface WispAcknowledgeResourceAttempt {
  intentId: string;
  kind: WispAcknowledgeKind;
  /** The wire text of the adverse time (UTC, microseconds), hashed as given. */
  adverseAt: string;
}

/**
 * `wisp_acknowledge_failures` binding (#12956 W02, R9): the org, the
 * operation, every attempt shown (id, kind, adverse time) and the reason.
 *
 *  - Attempts are put in canonical order (by lower-cased intent id, then kind,
 *    then adverse time), so the digest does not depend on the order the page
 *    listed them in. They are not deduplicated: the resource schema refuses a
 *    repeated id, and a list with one is a different list.
 *  - `orgId` and each `intentId` are uuid-typed at the source and folded with
 *    `canonicalId`. `opKey`, `kind` and `adverseAt` are hashed exactly as
 *    given: an op key is case-significant, and an adverse time a microsecond
 *    apart is a different attempt.
 *  - `reason` is trimmed, as it is stored.
 */
export function wispAcknowledgeResourceDigest(input: {
  orgId: string;
  opKey: string;
  attempts: readonly WispAcknowledgeResourceAttempt[];
  reason: string;
}): `sha256:${string}` {
  const attempts = input.attempts
    .map((attempt) => ({ adverseAt: attempt.adverseAt, intentId: canonicalId(attempt.intentId), kind: attempt.kind }))
    .sort((x, y) => compareText(x.intentId, y.intentId) || compareText(x.kind, y.kind) || compareText(x.adverseAt, y.adverseAt));
  const canonical = JSON.stringify({
    kind: 'wisp_acknowledge_failures',
    orgId: canonicalId(input.orgId),
    opKey: input.opKey,
    attempts,
    reason: input.reason.trim(),
  });
  return `sha256:${createHash('sha256').update(canonical).digest('hex')}`;
}

/** Code-unit order, independent of locale. */
function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** `recovery_key_reveal` binding: one device and one of its escrowed keys. */
export interface RecoveryKeyRevealResource {
  deviceId: string;
  keyId: string;
}

/** `recovery_credential_mint` binding: the kind of credential and its target. */
export type RecoveryCredentialMintResource =
  | { kind: 'bmr_token'; snapshotId: string }
  | { kind: 'bmr_recovery'; snapshotId: string }
  | { kind: 'bmr_recovery_code'; recoveryId: string };

/** Canonical digest for a `recovery_key_reveal` grant. Both ids are uuid-typed at the source. */
export function recoveryKeyRevealResourceDigest(input: RecoveryKeyRevealResource): `sha256:${string}` {
  const canonical = JSON.stringify({
    kind: 'recovery_key_reveal',
    deviceId: canonicalId(input.deviceId),
    keyId: canonicalId(input.keyId),
  });
  return `sha256:${createHash('sha256').update(canonical).digest('hex')}`;
}

/**
 * Canonical digest for a `recovery_credential_mint` grant. The credential kind
 * is part of the digest, so a grant minted for a recovery token on a snapshot
 * cannot create a recovery on the same snapshot, and the reverse.
 */
export function recoveryCredentialMintResourceDigest(input: RecoveryCredentialMintResource): `sha256:${string}` {
  const canonical = input.kind === 'bmr_recovery_code'
    ? JSON.stringify({ kind: input.kind, recoveryId: canonicalId(input.recoveryId) })
    : JSON.stringify({ kind: input.kind, snapshotId: canonicalId(input.snapshotId) });
  return `sha256:${createHash('sha256').update(canonical).digest('hex')}`;
}

export function passkeyRemovalResourceDigest(passkeyId: string): `sha256:${string}` {
  const canonical = JSON.stringify({ passkeyId: canonicalId(passkeyId) });
  return `sha256:${createHash('sha256').update(canonical).digest('hex')}`;
}

/**
 * Mint a short-lived single-use step-up grant. Returns null if Redis is down
 * OR the write itself rejects (fails closed) — mirrors the try/catch already
 * present on validate/consume below, so a transient Redis error here can
 * never propagate as an uncaught rejection into a caller like
 * `mintLoginRegisterGrant` that must never throw.
 */
export async function mintStepUpGrant(bind: GrantBind, context?: unknown): Promise<string | null> {
  const redis = getRedis();
  if (!redis) {
    console.error(`[mfaStepUpGrant] mint declined for user ${bind.userId} (${bind.operation}): Redis unavailable`);
    return null;
  }
  try {
    const id = randomUUID();
    const normalized: StoredGrant = { ...bind, resourceDigest: bind.resourceDigest ?? '' };
    // Omitted entirely when absent so every existing operation's stored bytes
    // are unchanged — a grant minted by an older API instance stays readable.
    if (context !== undefined) normalized.context = context;
    await redis.setex(key(id), stepUpGrantTtlSeconds(bind.operation), JSON.stringify(normalized));
    return id;
  } catch (err) {
    // Still fails closed (null), but no longer silently: a bare `catch {}` here
    // made a Redis outage indistinguishable from a user abandoning the flow —
    // the caller redirects with an opaque code and the cause never reaches a
    // log. Callers add their own audit row; this is the technical cause.
    console.error(`[mfaStepUpGrant] mint failed for user ${bind.userId} (${bind.operation}):`, err);
    return null;
  }
}

/** Non-consuming check (register/options). Fails closed on Redis down/error/miss/mismatch. */
export async function validateStepUpGrant(id: string, bind: GrantBind): Promise<boolean> {
  const redis = getRedis();
  if (!redis) return false;
  try {
    const raw = await redis.get(key(id));
    if (!raw) return false;
    return bindsMatch(JSON.parse(raw) as GrantBind, bind);
  } catch {
    return false;
  }
}

/**
 * Non-consuming read that returns the grant's server-written `context` when —
 * and only when — the binding matches (#5601).
 *
 * `validateStepUpGrant` answers a boolean, which is all a single-use factor
 * write needs. A multi-use `approval_decide` grant must additionally recover
 * WHAT the original ceremony achieved (level, factor, device, when), and that
 * payload must come from the SAME record whose binding was just checked —
 * reading it separately would open a window where the two disagree.
 *
 * Returns `{ context }` on a match (context `undefined` when none was stored)
 * and `null` on every failure: Redis down, miss, malformed JSON, or a binding
 * mismatch. Callers cannot distinguish those, by design — all of them mean
 * "no usable grant", and fail closed identically.
 */
export async function readStepUpGrant(
  id: string,
  bind: GrantBind,
): Promise<{ context: unknown } | null> {
  const redis = getRedis();
  if (!redis) return null;
  try {
    const raw = await redis.get(key(id));
    if (!raw) return null;
    const record = JSON.parse(raw) as StoredGrant;
    if (!bindsMatch(record, bind)) return null;
    return { context: record.context };
  } catch {
    return null;
  }
}

/** Single-use consume via getdel (every terminal factor write). Fails closed. */
export async function consumeStepUpGrant(id: string, bind: GrantBind): Promise<boolean> {
  const redis = getRedis();
  if (!redis) return false;
  try {
    const raw = await redis.getdel(key(id));
    if (!raw) return false;
    return bindsMatch(JSON.parse(raw) as GrantBind, bind);
  } catch {
    return false;
  }
}
