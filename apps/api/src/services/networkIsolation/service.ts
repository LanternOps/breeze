import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import QRCode from 'qrcode';
import {
  NETWORK_ISOLATION_RELEASE_TOKEN, NETWORK_ISOLATION_TTL, agentAcceptsDeadMan, agentAcceptsReleaseToken, isResolvedTerminalIsolationState, isUnresolvedTerminalIsolationState, startNetworkIsolationSchema,
  releaseNetworkIsolationSchema, extendNetworkIsolationSchema,
  type IsolationReleaseKind, type StartNetworkIsolationInput, type ReleaseNetworkIsolationInput,
} from '@breeze/shared';
import { db, withDbAccessContext, withDbTransaction, runAfterDbContextCommit } from '../../db';
import { devices, organizations, incidents, incidentActions, deviceNetworkIsolations, type DeviceNetworkIsolation } from '../../db/schema';
import { dbAccessContextFromAuth, type AuthContext } from '../../middleware/auth';
import { assertDeviceExecuteAllowed, deviceExecuteAllowedForOrg, TrustDeniedError } from '../partnerTrust.commands';
import { dispatchDeviceCommand } from '../dispatchDeviceCommand';
import { deliveryTtlMs } from '../commandOfflinePolicy';
import { encryptSensitivePayloadFields } from '../sensitiveCommandPayload';
import { encryptSecret, decryptSecret } from '../secretCrypto';
import { columnAad } from '../encryptedColumnTransform';
import { writeRouteAudit, requestLikeFromSnapshot, type AuthContext as AuditContext } from '../auditEvents';
import { buildIsolationAllowlist, IsolationAllowlistError } from './allowlist';
import { generateEpisodeSecret, currentBreakGlassCodes } from './breakGlass';
import { mintReleaseToken, releaseTokenSigner, type ReleaseTokenSigner } from './releaseToken';
import { createEpisode, findUnresolvedEpisode, findUnconfirmedTombstone, withEpisodeLock, writeEpisodeSnapshot, toEpisodeSnapshot, listEpisodes, type EpisodeTx } from './episodeStore';
import { applyEpisodeEvent, type EpisodeEvent } from './stateMachine';
import { actionPlacement } from '../incidentActionPlacement';
import { ISOLATION_SECRET_COLUMN } from './reconcile';
import { NO_ISOLATION_POLICY, auditRefusedPolicyGroups, isolationPolicyPending, readIsolationPolicy } from './policy';
import { captureException } from '../sentry';
import { isolationStartGate, type IsolationStartRefusal } from './gates';
export type { IsolationStartRefusal } from './gates';
export interface ApprovalBinding { orgId: string; deviceId: string; isolationId: string; generation: number }
export type IsolationRefusalCode = IsolationStartRefusal
  | 'device_not_found' | 'isolation_not_found' | 'relay_unavailable' | 'invalid_allowlist'
  | 'isolation_conflict' | 'isolation_secret_unavailable' | 'approval_mismatch'
  | 'device_offline' | 'device_decommissioned' | 'device_pending_assignment' | 'backup_helper_update_required'
  /** The device's organization or partner is not active (answered on the wire as TENANT_INACTIVE). */
  | 'tenant_inactive'
  | 'release_token_unavailable' | 'break_glass_code_disabled'
  /** #12321: a containment payload never carries the BitLocker-suspend key; listed so the refusal maps. */
  | 'bitlocker_suspend_not_allowed';
/** Why the management-plane allowlist could not be built. Fixed vocabulary: never echoes a configured value. */
export type AllowlistReason = 'server_url_missing' | 'server_url_invalid' | 'backup_url_invalid' | 'relay_config_invalid' | 'policy_invalid' | 'allowlist_invalid';
export function allowlistReasonOf(error: IsolationAllowlistError, serverUrl: string): AllowlistReason {
  if (!serverUrl.trim()) return 'server_url_missing';
  // A merged-destination failure joins its sources ("serverUrl, TURN_HOST"); the first one an admin can fix wins.
  const sources = error.source.split(', ');
  if (sources.includes('serverUrl')) return 'server_url_invalid';
  if (sources.includes('AGENT_BACKUP_SERVER_URL')) return 'backup_url_invalid';
  if (sources.some(s => s.startsWith('TURN_'))) return 'relay_config_invalid';
  if (sources.some(s => s.startsWith('policyExtras'))) return 'policy_invalid';
  return 'allowlist_invalid';
}
class IsolationRefusal extends Error { constructor(readonly code: IsolationRefusalCode, readonly networkIsolationUnsupportedReason?: string, readonly allowlistReason?: AllowlistReason) { super(code); } }
function refuse(code: IsolationRefusalCode, reason?: string, allowlistReason?: AllowlistReason): never { throw new IsolationRefusal(code, reason, allowlistReason); }
function secretUnavailable(error: unknown, deviceId: string, isolationId?: string): never {
  const fault = error instanceof Error ? error : new Error('Isolation secret unavailable');
  console.error('[isolation] secret unavailable', { deviceId, isolationId });
  captureException(fault, undefined, { phase: 'isolation_secret_unavailable', deviceId, ...(isolationId ? { isolationId } : {}) });
  return refuse('isolation_secret_unavailable');
}

/** A refusal rolls back the whole savepoint, including incident/action/command inserts. */
async function inScope<T>(auth: AuthContext, deviceId: string, work: (tx: EpisodeTx) => Promise<T>): Promise<T | { error: IsolationRefusalCode; networkIsolationUnsupportedReason?: string; allowlistReason?: AllowlistReason }> {
  try {
    return await withDbAccessContext(dbAccessContextFromAuth(auth), () => withDbTransaction(() => work(db as unknown as EpisodeTx)));
  } catch (error) {
    if (error instanceof IsolationRefusal) {
      // Run after the failed savepoint has rolled back: a refusal audit must survive it.
      console.info('[isolation] refused', { deviceId, code: error.code });
      writeRouteAudit({ ...requestLikeFromSnapshot({}), get: () => auth }, { orgId: auth.orgId ?? undefined, action: 'device.isolation.refused', resourceType: 'device', resourceId: deviceId, details: { code: error.code } });
      return { error: error.code, ...(error.networkIsolationUnsupportedReason ? { networkIsolationUnsupportedReason: error.networkIsolationUnsupportedReason } : {}), ...(error.allowlistReason ? { allowlistReason: error.allowlistReason } : {}) };
    }
    throw error;
  }
}
/**
 * The configured release-token signer, or null: none configured, or a malformed key (config validation
 * refuses one at boot, so this is a key changed underneath a running API). Never throws and never logs
 * the value: a start must not wait on it, and a mint just refuses.
 */
type SignerLookup = { signer: ReleaseTokenSigner } | { signer: null; reason: 'agent_unsupported' | 'key_not_configured' | 'key_unusable' };
function configuredReleaseTokenSigner(phase: string, ids: Record<string, string>): SignerLookup {
  try {
    const signer = releaseTokenSigner();
    return signer ? { signer } : { signer: null, reason: 'key_not_configured' };
  } catch (error) {
    console.error('[isolation] release token key unusable', ids);
    captureException(error, undefined, { phase, ...ids });
    return { signer: null, reason: 'key_unusable' };
  }
}
async function loadDevice(tx: EpisodeTx, auth: AuthContext, deviceId: string) {
  // Same lock order as heartbeat and org moves: device, then episode.
  const [device] = await tx.select().from(devices).where(eq(devices.id, deviceId)).limit(1).for('no key update');
  if (!device || !auth.canAccessOrg(device.orgId)) return refuse('device_not_found');
  if (auth.canAccessSite ? !auth.canAccessSite(device.siteId) : auth.allowedSiteIds !== undefined && (!device.siteId || !auth.allowedSiteIds.includes(device.siteId))) return refuse('site_forbidden');
  return device;
}
async function partnerFor(tx: EpisodeTx, orgId: string) {
  const [org] = await tx.select({ partnerId: organizations.partnerId }).from(organizations).where(eq(organizations.id, orgId)).limit(1);
  return org?.partnerId ?? null;
}
function safeEpisode(row: DeviceNetworkIsolation) {
  const { breakGlassSecretEnc: _secret, ...episode } = row;
  return { ...episode, policyPending: isolationPolicyPending(row), lastReportedGeneration: row.lastAgentReport && 'generation' in row.lastAgentReport ? row.lastAgentReport.generation : null };
}
async function queue(device: { id: string; orgId: string }, type: 'execute_containment' | 'release_containment', commandId: string, payload: Record<string, unknown>, auth: AuthContext, expiresAt?: Date) {
  const result = await dispatchDeviceCommand({ deviceId: device.id, expectedOrgId: device.orgId, type, commandId,
    userId: auth.user.id, deferDelivery: true,
    payload: encryptSensitivePayloadFields(type, payload),
    ...(expiresAt ? { offlinePolicy: { kind: 'queue' as const, deliverWithinMs: Math.max(0, Math.min(expiresAt.getTime() - Date.now(), deliveryTtlMs('standard'))) } } : {}),
  });
  if (!result.ok) {
    // #13624: the requester-authority refusal applies to `script` commands only.
    if (result.code === 'requester_no_authority') throw new Error(`unexpected requester refusal for ${type}`);
    // #13202: the BitLocker restart refusals apply to restart commands only.
    if (result.code === 'bitlocker_agent_too_old' || result.code === 'bitlocker_suspend_delay'
      || result.code === 'bitlocker_choice_not_applicable') {
      throw new Error(`unexpected restart refusal for ${type}`);
    }
    return refuse(result.code === 'trust_denied' ? 'trust_restricted' : result.code);
  }
  if (result.deliver) {
    const deliver = result.deliver;
    runAfterDbContextCommit('networkIsolation.deliver', async () => { await deliver(); });
  }
  return commandId;
}
export async function startNetworkIsolation(auth: AuthContext, deviceId: string, raw: StartNetworkIsolationInput, opts: { requestedByKind: 'user' | 'brain' | 'system'; approvalRef?: string }) {
  const input = startNetworkIsolationSchema.parse(raw);
  return inScope(auth, deviceId, async (tx) => {
    const device = await loadDevice(tx, auth, deviceId);
    const gate = isolationStartGate(device, await partnerFor(tx, device.orgId));
    if (gate) return refuse(gate, gate === 'agent_not_ready' ? device.networkIsolationUnsupportedReason ?? undefined : undefined);
    try { await assertDeviceExecuteAllowed(device.id, 'execute_containment', auth.user.id); }
    catch (error) { if (error instanceof TrustDeniedError) return refuse('trust_restricted'); throw error; }
    const unresolved = await findUnresolvedEpisode(tx, device.id);
    if (unresolved) return refuse(isUnresolvedTerminalIsolationState(unresolved.state) ? 'isolation_unacknowledged' : 'isolation_already_active');
    if (await findUnconfirmedTombstone(tx, device.id)) return refuse('isolation_already_active');
    const remoteRelay = input.remoteRelay ?? false;
    if (remoteRelay && !process.env.TURN_HOST?.trim() && !process.env.TURN_TLS_HOST?.trim()) return refuse('relay_unavailable');
    // Containment must not wait on policy: without one the device isolates on the fixed permits, and
    // the next heartbeat that can read the policy adds its permits under a new generation.
    let policy = NO_ISOLATION_POLICY;
    try { policy = await readIsolationPolicy(device, { releaseOptionsBelowPolicyAllow: true }); auditRefusedPolicyGroups(device.orgId, policy); }
    catch (error) {
      console.error('[isolation] policy unavailable', { deviceId: device.id });
      captureException(error, undefined, { phase: 'isolation_policy_unavailable', deviceId: device.id });
    }
    let allow;
    const serverUrl = device.agentServerUrl ?? process.env.AGENT_SERVER_URL ?? '';
    try { allow = buildIsolationAllowlist({ serverUrl, remoteRelay, policyExtras: policy.extras }); }
    catch (error) {
      if (error instanceof IsolationAllowlistError) {
        // Sources are config names, never values.
        console.warn('[isolation] allowlist invalid', { deviceId: device.id, source: error.source });
        return refuse('invalid_allowlist', undefined, allowlistReasonOf(error, serverUrl));
      }
      throw error;
    }
    const now = new Date();
    let incidentId = input.incidentId;
    if (input.createIncident) {
      incidentId = randomUUID();
      await tx.insert(incidents).values({ id: incidentId, orgId: device.orgId, classification: 'manual_containment', title: input.createIncident.title,
        severity: input.createIncident.severity, affectedDevices: [device.id], detectedAt: now });
    } else {
      const [incident] = await tx.select().from(incidents).where(and(eq(incidents.id, incidentId!), eq(incidents.orgId, device.orgId))).limit(1).for('update');
      if (!incident || incident.orgId !== device.orgId || incident.status === 'closed' || !incident.affectedDevices.includes(device.id)) return refuse('incident_mismatch');
    }
    const id = randomUUID(); const actionId = randomUUID(); const commandId = randomUUID();
    const expiresAt = new Date(now.getTime() + (input.ttlHours ?? NETWORK_ISOLATION_TTL.defaultHours) * 3_600_000);
    const secret = generateEpisodeSecret().toString('base64');
    // Signed offline release (#10102): only to an agent that takes the fields (an older one decodes the
    // spec strictly and would refuse the isolation) and only with a key configured. Pinned for the
    // episode here and on the device; the requirement never stands without the key.
    const lookup: SignerLookup = agentAcceptsReleaseToken(device.networkIsolationVersion, device.agentVersion)
      ? configuredReleaseTokenSigner('isolation_release_token_key', { deviceId: device.id, isolationId: id }) : { signer: null, reason: 'agent_unsupported' };
    const releaseToken = lookup.signer ? { releaseTokenPublicKey: lookup.signer.publicKey, releaseTokenDeviceId: device.id, requireSignedReleaseToken: policy.requireSignedReleaseToken } : null;
    // The policy asked for token-only release but this episode cannot carry a key, so codes stay usable.
    // Isolation still starts (containment never waits on release options); the downgrade is on record.
    const tokenRequirementNotEnforced = policy.requireSignedReleaseToken && lookup.signer === null ? lookup.reason : null;
    // Dead-man (#10103): only to an agent that runs it. Any other agent isolates with it off, on record.
    const deadManSeconds = policy.deadManSeconds > 0 && agentAcceptsDeadMan(device) ? policy.deadManSeconds : 0;
    const deadManNotEnforced = policy.deadManSeconds > 0 && deadManSeconds === 0;
    let sealedSecret: string | null;
    try { sealedSecret = encryptSecret(secret, { aad: columnAad(ISOLATION_SECRET_COLUMN, id) }); }
    catch (error) { return secretUnavailable(error, device.id, id); }
    if (!sealedSecret) return secretUnavailable(new Error('Isolation secret encryption returned no value'), device.id, id);
    await tx.insert(incidentActions).values({ id: actionId, orgId: device.orgId, incidentId: incidentId!, actionType: 'network_isolation',
      description: 'Network isolation', executedBy: opts.requestedByKind, status: 'in_progress', reversible: true,
      result: { commandId, ...actionPlacement(device) }, approvalRef: opts.approvalRef ?? null, executedAt: now });
    const created = await createEpisode(tx, { id, orgId: device.orgId, deviceId: device.id, incidentId, incidentActionId: actionId, commandId,
      requestedByKind: opts.requestedByKind, requestedByUserId: opts.requestedByKind === 'system' ? null : auth.user.id,
      reason: input.reason, expiresAt, deadManSeconds, remoteRelay, allowSnapshot: allow, allowSnapshotRevision: policy.revision,
      breakGlassSecretEnc: sealedSecret,
      releaseTokenPublicKey: releaseToken?.releaseTokenPublicKey ?? null, releaseTokenRequired: releaseToken?.requireSignedReleaseToken ?? false,
    });
    if (!created.ok) return refuse(created.error);
    await queue(device, 'execute_containment', commandId, { incidentId, actionId, actionType: 'network_isolation', breakGlassSecret: secret,
      parameters: { isolationId: id, generation: 1, expiresAt: expiresAt.toISOString(), deadManSeconds, remoteRelay, allow, ...(policy.revision ? { policyRevision: policy.revision } : {}), ...(releaseToken ?? {}) } }, auth, expiresAt);
    const prev = toEpisodeSnapshot(created.episode);
    const transition = applyEpisodeEvent(prev, { type: 'dispatched', generation: 1, at: now });
    if (!('next' in transition) || !await writeEpisodeSnapshot(tx, id, prev, transition.next, now)) return refuse('isolation_conflict');
    if (tokenRequirementNotEnforced) {
      console.warn('[isolation] signed-token requirement not enforced', { deviceId: device.id, isolationId: id, reason: tokenRequirementNotEnforced });
      writeRouteAudit({ ...requestLikeFromSnapshot({}), get: () => auth }, { orgId: device.orgId, action: 'device.isolation.release_token_requirement_not_enforced', resourceType: 'device', resourceId: device.id, details: { isolationId: id, reason: tokenRequirementNotEnforced } });
    }
    if (deadManNotEnforced) {
      console.warn('[isolation] dead-man not enforced', { deviceId: device.id, isolationId: id, reason: 'agent_unsupported' });
      writeRouteAudit({ ...requestLikeFromSnapshot({}), get: () => auth }, { orgId: device.orgId, action: 'device.isolation.dead_man_not_enforced', resourceType: 'device', resourceId: device.id, details: { isolationId: id, reason: 'agent_unsupported' } });
    }
    return { episode: safeEpisode({ ...created.episode, ...transition.next }), commandId };
  });
}
async function locked<T>(auth: AuthContext, deviceId: string, isolationId: string, work: (tx: EpisodeTx, row: DeviceNetworkIsolation) => Promise<T>) {
  return inScope(auth, deviceId, async tx => {
    const device = await loadDevice(tx, auth, deviceId);
    const result = await withEpisodeLock(tx, isolationId, async row => {
      if (row.deviceId !== device.id || row.orgId !== device.orgId) return refuse('isolation_not_found');
      return work(tx, row);
    });
    if (!result.found) return refuse('isolation_not_found');
    return result.value;
  });
}
async function transition(tx: EpisodeTx, row: DeviceNetworkIsolation, event: EpisodeEvent) {
  const prev = toEpisodeSnapshot(row); const result = applyEpisodeEvent(prev, event);
  if (!('next' in result)) return refuse('isolation_conflict');
  if (!await writeEpisodeSnapshot(tx, row.id, prev, result.next, event.at)) return refuse('isolation_conflict');
  return { ...row, ...result.next };
}
export async function releaseNetworkIsolation(auth: AuthContext, deviceId: string, isolationId: string, raw: ReleaseNetworkIsolationInput, opts: { kind: IsolationReleaseKind; approvalBinding?: ApprovalBinding }) {
  const input = releaseNetworkIsolationSchema.parse(raw);
  return locked(auth, deviceId, isolationId, async (tx, row) => {
    const binding = opts.approvalBinding;
    if (binding && (binding.orgId !== row.orgId || binding.deviceId !== row.deviceId || binding.isolationId !== row.id || binding.generation !== row.generation)) return refuse('approval_mismatch');
    // A resolved but unconfirmed tombstone still deserves another delivery. No start checks here.
    if (isResolvedTerminalIsolationState(row.state) && row.releaseConfirmedAt) return { episode: safeEpisode(row), commandId: row.releaseCommandId };
    const updated = row.desiredState === 'released' ? row : await transition(tx, row, { type: 'release_requested', generation: row.generation, kind: opts.kind, at: new Date() });
    const commandId = randomUUID();
    await queue({ id: row.deviceId, orgId: row.orgId }, 'release_containment', commandId, { isolationId: row.id, generation: updated.generation, reason: input.reason }, auth);
    await tx.update(deviceNetworkIsolations).set({ releaseCommandId: commandId }).where(eq(deviceNetworkIsolations.id, row.id));
    return { episode: safeEpisode({ ...updated, releaseCommandId: commandId }), commandId };
  });
}
export async function extendNetworkIsolation(auth: AuthContext, deviceId: string, isolationId: string, ttlHours: number) {
  extendNetworkIsolationSchema.parse({ ttlHours });
  return locked(auth, deviceId, isolationId, async (tx, row) => {
    // Renewal starts now, so repeated extensions cannot exceed the maximum remaining TTL.
    const expiresAt = new Date(Date.now() + ttlHours * 3_600_000);
    const updated = await transition(tx, row, { type: 'extend', generation: row.generation, expiresAt, at: new Date() });
    return { episode: safeEpisode(updated) };
  });
}
export async function acknowledgeNetworkIsolation(auth: AuthContext, deviceId: string, isolationId: string) {
  return locked(auth, deviceId, isolationId, async (tx, row) => {
    const updated = await transition(tx, row, { type: 'acknowledge', generation: row.generation, userId: auth.user.id, at: new Date() });
    return { episode: safeEpisode(updated) };
  });
}
export async function getBreakGlassCodes(auth: AuthContext, deviceId: string, isolationId: string, auditContext?: AuditContext) {
  return locked(auth, deviceId, isolationId, async (_tx, row) => {
    if (isResolvedTerminalIsolationState(row.state)) return refuse('isolation_conflict');
    // The device refuses codes for this episode (requireSignedReleaseToken); showing them would mislead.
    if (row.releaseTokenRequired) return refuse('break_glass_code_disabled');
    if (!row.breakGlassSecretEnc) return secretUnavailable(new Error('Isolation secret is missing'), row.deviceId, row.id);
    let secret: string | null;
    try { secret = decryptSecret(row.breakGlassSecretEnc, { aad: columnAad(ISOLATION_SECRET_COLUMN, row.id), strict: true }); }
    catch (error) { return secretUnavailable(error, row.deviceId, row.id); }
    if (!secret) return secretUnavailable(new Error('Isolation secret decryption returned no value'), row.deviceId, row.id);
    const generation = row.lastAgentReport && 'generation' in row.lastAgentReport ? row.lastAgentReport.generation : row.generation;
    writeRouteAudit(auditContext ?? { ...requestLikeFromSnapshot({}), get: () => auth }, { orgId: row.orgId, action: 'device.isolation.break_glass_code_view', resourceType: 'device', resourceId: row.deviceId, details: { isolationId: row.id, generation } });
    return { generation, ...currentBreakGlassCodes(Buffer.from(secret, 'base64'), row.id, generation, new Date()) };
  });
}
/**
 * A signed offline release token for the episode (#10102): for the generation the agent last reported,
 * valid for NETWORK_ISOLATION_RELEASE_TOKEN.validitySeconds from now. Only when the episode pinned a key
 * at start and the configured key is still that key (a rotated key cannot sign for older episodes; their
 * break-glass codes still work unless the policy required tokens). The token is never logged or audited.
 */
export async function getReleaseToken(auth: AuthContext, deviceId: string, isolationId: string, auditContext?: AuditContext) {
  return locked(auth, deviceId, isolationId, async (_tx, row) => {
    if (isResolvedTerminalIsolationState(row.state)) return refuse('isolation_conflict');
    if (!row.releaseTokenPublicKey) return refuse('release_token_unavailable');
    const { signer } = configuredReleaseTokenSigner('isolation_release_token_mint', { deviceId: row.deviceId, isolationId: row.id });
    if (!signer || signer.publicKey !== row.releaseTokenPublicKey) {
      // Not a fault of the request: say which, by fixed reason, so a rotation is visible to operators.
      console.warn('[isolation] release token unavailable', { deviceId: row.deviceId, isolationId: row.id, reason: signer ? 'key_rotated' : 'key_not_configured' });
      return refuse('release_token_unavailable');
    }
    const generation = row.lastAgentReport && 'generation' in row.lastAgentReport ? row.lastAgentReport.generation : row.generation;
    const minted = mintReleaseToken(signer, { isolationId: row.id, generation, deviceId: row.deviceId, now: new Date(), validitySeconds: NETWORK_ISOLATION_RELEASE_TOKEN.validitySeconds });
    const qrCodeDataUrl = await QRCode.toDataURL(minted.token, { errorCorrectionLevel: 'M', margin: 2, width: 320 });
    writeRouteAudit(auditContext ?? { ...requestLikeFromSnapshot({}), get: () => auth }, { orgId: row.orgId, action: 'device.isolation.release_token_issued', resourceType: 'device', resourceId: row.deviceId, details: { isolationId: row.id, generation, expiresAt: minted.expiresAt.toISOString() } });
    return { generation, token: minted.token, notBefore: minted.notBefore, expiresAt: minted.expiresAt, qrCodeDataUrl };
  });
}
export async function listDeviceIsolations(auth: AuthContext, deviceId: string) {
  return inScope(auth, deviceId, async tx => {
    const device = await loadDevice(tx, auth, deviceId);
    const episodes = await listEpisodes(tx, device.id);
    let reason: IsolationStartRefusal | null = isolationStartGate(device, await partnerFor(tx, device.orgId));
    if (!reason && !await deviceExecuteAllowedForOrg(device.orgId, 'execute_containment', auth.user.id)) reason = 'trust_restricted';
    const unresolved = await findUnresolvedEpisode(tx, device.id);
    if (!reason && unresolved) reason = isUnresolvedTerminalIsolationState(unresolved.state) ? 'isolation_unacknowledged' : 'isolation_already_active';
    if (!reason && await findUnconfirmedTombstone(tx, device.id)) reason = 'isolation_already_active';
    const deadManUnsupported = reason === null && !agentAcceptsDeadMan(device) && await policyAsksForDeadMan(device);
    return { episodes: episodes.map(({ breakGlassSecretEnc: _secret, ...episode }: typeof episodes[number] & { breakGlassSecretEnc?: string }) => ({ ...episode, policyPending: isolationPolicyPending(episode), lastReportedGeneration: episode.lastAgentReport && 'generation' in episode.lastAgentReport ? episode.lastAgentReport.generation : null })), startEligibility: { allowed: reason === null, reason, networkIsolationUnsupportedReason: device.networkIsolationUnsupportedReason ?? null, deadManUnsupported } };
  });
}

/** Whether the device's containment policy sets a dead-man window. A failed read answers no: this only words the dialog. */
async function policyAsksForDeadMan(device: { id: string; networkIsolationVersion?: number | null }): Promise<boolean> {
  try { return (await readIsolationPolicy(device, { releaseOptionsBelowPolicyAllow: true })).deadManSeconds > 0; }
  catch (error) {
    console.warn('[isolation] policy unavailable for the start dialog', { deviceId: device.id });
    captureException(error, undefined, { phase: 'isolation_policy_unavailable', deviceId: device.id });
    return false;
  }
}
