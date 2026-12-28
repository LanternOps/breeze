import type { MiddlewareHandler } from 'hono';
import { eq, sql } from 'drizzle-orm';
import { partnerTrustMode, type PartnerTrustMode } from '../config/partnerTrustMode';
import { partners, type PartnerTrustState } from '../db/schema/orgs';
import { runAfterDbContextExit, type db as Db } from '../db';
import { ANONYMOUS_ACTOR_ID } from './auditEvents';
import { createAuditLog, createAuditLogAsync } from './auditService';
import { partnerForDevice, partnerForOrg, readTrust, writeTrust, type WriteTrustExtra } from './partnerTrust.repo';
import { getRedis } from './redis';
import { sendTrustApprovedEmail } from './partnerTrustPartnerMail';
import { tryAutoPromote } from './partnerTrustPromotion';

export type GatedCapability = 'remote_control' | 'device_execute' | 'installer_distribute' | 'agent_enroll' | 'custom_sending_domain' | 'trust_page_publish';
export type TrustDenyCode = 'TRUST_PROBATION' | 'TRUST_RESTRICTED';
export type GateDecision =
  | { allow: true; shadowDenied?: { code: TrustDenyCode; reason: string } }
  | { allow: false; code: TrustDenyCode; capability: GatedCapability; reason: string };
export interface GateContext {
  partnerId: string;
  deviceId?: string;
  orgId?: string;
  userId?: string;
  commandType?: string;
  detail?: Record<string, unknown>;
}

export const PROBATION_ENROLLMENT_CAP = 5;

/** Lifecycle commands are platform-driven and carry no operator-chosen content,
 * target, credential, or binary. Anything else is gated; unknown types fail closed. */
export const LIFECYCLE_COMMAND_TYPES = [
  'agent_rollback_v1',
  // Read-only / cancel-only: no operator-chosen content, target, credential or binary.
  'backup_list',
  'backup_stop',
  'cancel_reboot',
  // Endpoint live chat W03 (#8743): carries only a conversation id and a reason.
  'chat_close',
  'collect_software',
  'desktop_stream_stop',
  'get_reboot_status',
  'list_sessions',
  'pam_cleanup_v2',
  'patch_scan',
  'refresh_inventory',
  'restart_agent',
  // Endpoint messaging W02 (#8742): carries only a message id, no content.
  'retract_message',
  // Reduces only Breeze-owned capability; reason is audit text.
  'release_containment',
  'script_cancel',
  'script_list_running',
  'security_collect_status',
  'self_uninstall',
  'stop_desktop',
  'support_end',
  'terminal_stop',
  'tunnel_close',
  'update_agent',
  'update_watchdog',
  'wake_on_lan',
] as const;

/** Complete inventory of known non-lifecycle command types. Membership is
 * documented and checked by the allowlist test; runtime fails closed. */
export const GATED_COMMAND_TYPES = [
  'actuate_elevation',
  // Endpoint live chat W03 (#8743): operator-authored chat text.
  'chat_message',
  'chat_open',
  'apply_browser_policy',
  'apply_audit_policy_baseline',
  'apply_cis_remediation',
  'backup_cleanup',
  'backup_restore',
  'backup_run',
  'backup_test_restore',
  'backup_verify',
  'bare_metal_rebuild',
  'bmr_recover',
  // Caller verification (#6354 W02): renders a confirmation card in the
  // console user's Assist helper. Operator-initiated, so trust-gated.
  'caller_verify',
  'capture_pprof',
  'cis_benchmark',
  'collect_audit_policy',
  'collect_boot_performance',
  'collect_evidence',
  'collect_reliability_metrics',
  'computer_action',
  'desktop_config',
  'desktop_input',
  'desktop_stream_start',
  'dev_update',
  'diag_file_list',
  'diag_file_read',
  'download_patches',
  'encrypt_file',
  'encryption_collect_keys',
  'encryption_rotate_key',
  'event_log_get',
  'event_logs_list',
  'event_logs_query',
  'execute_containment',
  'file_copy',
  'file_delete',
  'file_list',
  'file_list_drives',
  'file_mkdir',
  'file_read',
  'file_rename',
  'file_trash_list',
  'file_trash_purge',
  'file_trash_restore',
  'file_write',
  'filesystem_analysis',
  // #8729: operator-directed, disruptive (force-closes apps).
  'force_reboot',
  'get_process',
  'get_service',
  'hardware_profile',
  'homebrew_bootstrap',
  'hyperv_backup',
  'hyperv_checkpoint',
  'hyperv_discover',
  'hyperv_restore',
  'hyperv_vm_state',
  'http_request',
  'install_patches',
  'kill_process',
  'list_processes',
  'list_services',
  'lock',
  'manage_startup_item',
  'mssql_backup',
  'mssql_discover',
  'mssql_restore',
  'mssql_verify',
  'network_diagnostic',
  'network_diagnostic_cancel',
  'network_discovery',
  'network_discovery_guarded',
  'network_dns_check',
  'network_dns_check_guarded',
  'network_http_check',
  'network_http_check_guarded',
  'network_ping',
  'network_ping_guarded',
  'network_tcp_check',
  'network_tcp_check_guarded',
  'notify_user',
  // Vendor updates (#11065): operator-directed, can flash firmware and require a reboot.
  'oem_update_run',
  // Vendor updates (#11065): operator-directed; runs the vendor binary as SYSTEM to hand its schedule back.
  'oem_update_release',
  // Read-only vendor observation (canary only): runs vendor reads as SYSTEM.
  'oem_observe',
  'pam_apply_v2',
  'pam_reconcile_v2',
  // #8928: carries the technician's deny reason to the end user's screen.
  'pam_request_notify',
  'peripheral_policy_sync',
  'peripheral_policy_sync_v2',
  'quarantine_file',
  'reboot',
  'reboot_safe_mode',
  'registry_delete',
  'registry_get',
  'registry_key_create',
  'registry_key_delete',
  'registry_keys',
  'registry_set',
  'registry_values',
  // #14130: installs a named or the latest version as SYSTEM.
  'repair_package',
  'restart_service',
  'rollback_patches',
  'run_script',
  'schedule_reboot',
  'script',
  'secure_delete_file',
  'security_scan',
  'security_threat_quarantine',
  'security_threat_remove',
  'security_threat_restore',
  'sensitive_data_scan',
  'set_auto_update',
  'set_log_level',
  'shutdown',
  'snmp_poll',
  'snmp_poll_guarded',
  'software_install',
  'software_uninstall',
  'software_update',
  'start_desktop',
  'start_service',
  'stop_service',
  'system_cleanup_list',
  'system_cleanup_run',
  'system_state_collect',
  'take_screenshot',
  'task_disable',
  'task_enable',
  'task_get',
  'task_history',
  'task_run',
  'tasks_list',
  'terminal_data',
  'terminal_resize',
  'terminal_start',
  'time_apply_policy',
  'time_resync',
  'time_set_timezone',
  'tunnel_data',
  'tunnel_open',
  'topology_interface_poll',
  'tray_update',
  'update',
  'vault_configure',
  'vault_status',
  'vault_sync',
  // #14130: settling a saved snapshot can run a restore install as SYSTEM,
  // so this is not a read-only lifecycle command.
  'verify_packages',
  'vm_instant_boot',
  'vm_restore_estimate',
  'vm_restore_from_backup',
  'vss_status',
  'vss_writer_list',
] as const;

const lifecycle = new Set<string>(LIFECYCLE_COMMAND_TYPES);
export function isLifecycleCommand(type: string): boolean {
  return lifecycle.has(type);
}

export async function partnerIdForDevice(deviceId: string): Promise<string | null> {
  return partnerForDevice(deviceId);
}

/**
 * The partner every device in one organization belongs to. Lets a caller that
 * is about to gate a whole org's devices on the same capability resolve the
 * partner once instead of per device.
 */
export async function partnerIdForOrg(orgId: string): Promise<string | null> {
  return partnerForOrg(orgId);
}

export async function loadTrustState(partnerId: string): Promise<{
  trustState: PartnerTrustState;
  probationEnrollments: number;
} | null> {
  return readTrust(partnerId);
}

function decide(
  cap: GatedCapability,
  row: { trustState: PartnerTrustState; probationEnrollments: number },
  ctx: GateContext,
): { code: TrustDenyCode; reason: string } | null {
  if (row.trustState === 'trusted') return null;
  const code: TrustDenyCode = row.trustState === 'restricted' ? 'TRUST_RESTRICTED' : 'TRUST_PROBATION';
  switch (cap) {
    case 'agent_enroll': {
      if (row.trustState === 'restricted') return { code, reason: 'restricted' };
      const enrollmentCount = typeof ctx.detail?.probationEnrollments === 'number'
        ? ctx.detail.probationEnrollments
        : row.probationEnrollments;
      return enrollmentCount >= PROBATION_ENROLLMENT_CAP
        ? { code, reason: 'probation_enrollment_cap' }
        : null;
    }
    case 'device_execute':
      if (ctx.commandType && isLifecycleCommand(ctx.commandType)) return null;
      return { code, reason: row.trustState === 'restricted' ? 'restricted' : 'probation_default_deny' };
    default:
      return { code, reason: row.trustState === 'restricted' ? 'restricted' : 'probation_default_deny' };
  }
}

/**
 * The side effects of a capability denial: the denial audit row and, for
 * probation, the auto-promotion check. Split out of `evaluateCapability` so a
 * caller that evaluates trust inside a held transaction (the command claim)
 * can defer them until that transaction has settled instead of writing them on
 * a second pooled connection while it still holds the first.
 */
export async function recordCapabilityDenial(
  cap: GatedCapability,
  ctx: GateContext,
  denial: { code: TrustDenyCode; reason: string },
  mode: PartnerTrustMode,
  write: (params: Parameters<typeof createAuditLog>[0]) => Promise<void> = createAuditLog,
): Promise<void> {
  await write({
    orgId: ctx.orgId ?? null,
    actorType: ctx.userId ? 'user' : 'system',
    actorId: ctx.userId ?? ANONYMOUS_ACTOR_ID,
    action: 'partner.trust.capability_denied',
    resourceType: 'partner',
    resourceId: ctx.partnerId,
    result: mode === 'enforce' ? 'denied' : 'success',
    details: {
      mode,
      capability: cap,
      code: denial.code,
      reason: denial.reason,
      deviceId: ctx.deviceId ?? null,
      commandType: ctx.commandType ?? null,
      probationEnrollments: typeof ctx.detail?.probationEnrollments === 'number'
        ? ctx.detail.probationEnrollments
        : null,
      stage: typeof ctx.detail?.stage === 'string' ? ctx.detail.stage : null,
      via: typeof ctx.detail?.via === 'string' ? ctx.detail.via : null,
      route: typeof ctx.detail?.route === 'string' ? ctx.detail.route : null,
    },
  });
  if (denial.code === 'TRUST_PROBATION') {
    void tryAutoPromote(ctx.partnerId).catch(() => undefined);
  }
}

export async function evaluateCapability(cap: GatedCapability, ctx: GateContext): Promise<GateDecision> {
  const mode = partnerTrustMode();
  if (mode === 'off') return { allow: true };
  const row = await readTrust(ctx.partnerId);
  const denial = row
    ? decide(cap, row, ctx)
    : { code: 'TRUST_RESTRICTED' as const, reason: 'partner_unresolved' };
  if (!denial) return { allow: true };
  await recordCapabilityDenial(cap, ctx, denial, mode);
  if (mode === 'shadow') return { allow: true, shadowDenied: denial };
  return { allow: false, code: denial.code, capability: cap, reason: denial.reason };
}

/**
 * Re-evaluate an already-admitted live session without replaying admission
 * side effects. Continuation ticks must not create a denial audit or trigger
 * probation auto-promotion every time the timer fires; admission owns those
 * effects, while the socket lifecycle owns its single close transition.
 */
export async function evaluateCapabilityContinuation(
  cap: GatedCapability,
  ctx: GateContext,
): Promise<GateDecision> {
  const row = await readTrust(ctx.partnerId);
  return evaluateCapabilityContinuationForState(cap, ctx, row);
}

/** Pure continuation decision for callers that already hold a bounded DB snapshot. */
export function evaluateCapabilityContinuationForState(
  cap: GatedCapability,
  ctx: GateContext,
  row: { trustState: PartnerTrustState; probationEnrollments: number } | null,
): GateDecision {
  const mode = partnerTrustMode();
  if (mode === 'off') return { allow: true };
  const denial = row
    ? decide(cap, row, ctx)
    : { code: 'TRUST_RESTRICTED' as const, reason: 'partner_unresolved' };
  if (!denial) return { allow: true };
  if (mode === 'shadow') return { allow: true, shadowDenied: denial };
  return { allow: false, code: denial.code, capability: cap, reason: denial.reason };
}

/** A transaction handle, as `db.transaction` passes it to its callback. */
export type TrustAdmissionTx = Parameters<Parameters<typeof Db.transaction>[0]>[0];

export interface AgentEnrollAdmission {
  partnerId: string;
  orgId: string;
  userId?: string;
  /** Which lane is adding the device, recorded on a denial audit. */
  via?: string;
}

/**
 * The partner trust rule for adding a credentialed device to a partner's
 * fleet, run inside the caller's device transaction: lock the partner row,
 * decide `agent_enroll` from that locked row, and count a probation
 * enrollment in the same transaction, so concurrent admissions cannot pass
 * the probation cap and a refused or rolled-back device spends nothing.
 * Console provisioning (routes/devices/provision.ts) admits through this;
 * agent enrollment (routes/agents/enrollment.ts) runs the same sequence
 * inline. Mode semantics follow `evaluateCapability`: off reads nothing,
 * shadow admits (and counts) while recording what enforce would refuse.
 */
export async function admitAgentEnrollTrust(tx: TrustAdmissionTx, ctx: AgentEnrollAdmission): Promise<GateDecision> {
  const mode = partnerTrustMode();
  if (mode === 'off') return { allow: true };
  const [row] = await tx
    .select({ trustState: partners.trustState, probationEnrollments: partners.probationEnrollments })
    .from(partners)
    .where(eq(partners.id, ctx.partnerId))
    .for('update');
  if (!row) return unresolvedPartnerDecision('agent_enroll');
  if (row.trustState === 'trusted') return { allow: true };

  const gateCtx: GateContext = {
    partnerId: ctx.partnerId,
    orgId: ctx.orgId,
    userId: ctx.userId,
    // The locked count, as enrollment records it on its denial audit.
    detail: { probationEnrollments: row.probationEnrollments, ...(ctx.via ? { via: ctx.via } : {}) },
  };
  const denial = decide('agent_enroll', row, gateCtx);
  if (denial) {
    // The audit write uses its own pooled connection: start it once the
    // device transaction (which holds the partner row lock) has settled, so
    // the lock is never held across it and a failed write cannot turn the
    // decision into a 500. The retrying writer, since the deferred hook only
    // logs a failure.
    runAfterDbContextExit('partnerTrust.capabilityDenial', () =>
      recordCapabilityDenial('agent_enroll', gateCtx, denial, mode, createAuditLogAsync),
    );
    if (mode !== 'shadow') {
      return { allow: false, code: denial.code, capability: 'agent_enroll', reason: denial.reason };
    }
  }
  await tx
    .update(partners)
    .set({ probationEnrollments: sql`${partners.probationEnrollments} + 1` })
    .where(eq(partners.id, ctx.partnerId));
  return denial ? { allow: true, shadowDenied: denial } : { allow: true };
}

export const UNRESOLVED_PARTNER_DENIAL = Object.freeze({ code: 'TRUST_RESTRICTED' as const, reason: 'partner_unresolved' });

/**
 * Decision for chokepoints that cannot even resolve a partnerId to gate on
 * (e.g. `partnerIdForDevice` returns null for an orphaned/unresolvable
 * device). There is no partner row to read a trust state from, so this
 * cannot go through `evaluateCapability` — but silently allowing an
 * unresolvable partner through in enforce mode would be a bypass, not a
 * gate. Mirrors `evaluateCapability`'s shape: off never denies or audits,
 * shadow always allows but records what enforce would have done, enforce
 * denies. The audit row uses the same action/shape as
 * `evaluateCapability`'s denial write, with `resourceId` omitted since no
 * partner id exists to scope it to.
 */
export async function unresolvedPartnerDecision(cap: GatedCapability): Promise<GateDecision> {
  const mode = partnerTrustMode();
  if (mode === 'off') return { allow: true };
  const denial = UNRESOLVED_PARTNER_DENIAL;
  await recordUnresolvedPartnerDenial(cap, mode);
  if (mode === 'shadow') return { allow: true, shadowDenied: denial };
  return { allow: false, code: denial.code, capability: cap, reason: denial.reason };
}

/**
 * The audit side effect of `unresolvedPartnerDecision`, split out for the same
 * reason as `recordCapabilityDenial`. Never throws: a failed audit write is
 * logged and does not change the decision.
 */
export async function recordUnresolvedPartnerDenial(cap: GatedCapability, mode: PartnerTrustMode): Promise<void> {
  const denial = UNRESOLVED_PARTNER_DENIAL;
  try {
    await createAuditLog({
      orgId: null,
      actorType: 'system',
      actorId: ANONYMOUS_ACTOR_ID,
      action: 'partner.trust.capability_denied',
      resourceType: 'partner',
      result: mode === 'enforce' ? 'denied' : 'success',
      details: {
        mode,
        capability: cap,
        code: denial.code,
        reason: denial.reason,
        deviceId: null,
        commandType: null,
      },
    });
  } catch (error) {
    console.warn('[partnerTrust] Failed to write audit log for unresolved-partner decision:', error);
  }
}

export function trustDenyBody(d: Extract<GateDecision, { allow: false }>, reviewRequested: boolean) {
  return {
    error: d.code,
    capability: d.capability,
    reason: d.reason,
    reviewRequested,
    meetingUrl: process.env.PARTNER_MEETING_URL ?? null,
  };
}

/**
 * Route-level convenience: friendly early 403. The chokepoints remain the control.
 *
 * The partner gated is the session's partner, or for a session that carries
 * none, the partner owning its organization. A system session has no partner
 * by design and is not gated. Any other session whose partner cannot be
 * resolved is refused the way an unresolvable partner is everywhere else
 * (`unresolvedPartnerDecision`), never waved through.
 */
export function requireCapability(cap: GatedCapability): MiddlewareHandler {
  return async (c, next) => {
    if (partnerTrustMode() === 'off') return next();
    const auth = c.get('auth');
    if (!auth?.partnerId && auth?.scope === 'system') return next();
    const partnerId = auth?.partnerId ?? (auth?.orgId ? await partnerIdForOrg(auth.orgId) : null);
    if (!partnerId) {
      const d = await unresolvedPartnerDecision(cap);
      if (!d.allow) return c.json(trustDenyBody(d, false), 403);
      return next();
    }
    const d = await evaluateCapability(cap, {
      partnerId,
      userId: auth?.user?.id,
      orgId: auth?.orgId ?? undefined,
    });
    if (!d.allow) {
      const row = await readTrust(partnerId);
      return c.json(trustDenyBody(d, !!row?.trustReviewRequestedAt), 403);
    }
    return next();
  };
}

export interface SetTrustStateOptions {
  /**
   * When set, the write only lands if the partner's current trust_state is
   * still this value (an atomic compare-and-swap in writeTrust). Used by
   * tryAutoPromote so a race against a concurrent admin restriction (or a
   * second auto-promote) is detected instead of silently overwritten.
   */
  expectedFrom?: PartnerTrustState;
  /** See WriteTrustExtra.expectedTrustChangedAt (partnerTrust.repo.ts). */
  expectedTrustChangedAt?: Date;
  /** See WriteTrustExtra.withinWrite (partnerTrust.repo.ts). */
  withinWrite?: WriteTrustExtra['withinWrite'];
}

/**
 * Returns true when the write actually landed. When `options.expectedFrom`
 * is set and the row's trust_state no longer matches it, the underlying
 * UPDATE affects zero rows: no audit log is written and no Redis message is
 * published, and this returns false.
 */
export async function setTrustState(
  partnerId: string,
  next: PartnerTrustState,
  reason: string,
  actorUserId: string | null,
  evidence: Record<string, unknown> = {},
  options: SetTrustStateOptions = {},
): Promise<boolean> {
  const before = await readTrust(partnerId);
  const extra: WriteTrustExtra | undefined = options.expectedTrustChangedAt || options.withinWrite
    ? { expectedTrustChangedAt: options.expectedTrustChangedAt, withinWrite: options.withinWrite }
    : undefined;
  const affected = extra
    ? await writeTrust(partnerId, next, reason, actorUserId, options.expectedFrom, extra)
    : options.expectedFrom
      ? await writeTrust(partnerId, next, reason, actorUserId, options.expectedFrom)
      : await writeTrust(partnerId, next, reason, actorUserId);
  if (affected === 0) return false;
  try {
    await getRedis()?.publish(
      'partner-trust:changed',
      JSON.stringify({ partnerId, trustState: next }),
    );
  } catch (error) {
    console.warn('[partnerTrust] Failed to publish trust-state change:', error);
  }
  // Trust Center (spec §9 "Trust and entitlement"): restricting a partner hides every page it
  // publishes within the second via the live predicate; the serving-set is an admission filter
  // and is refreshed here so misses stay DB-free.
  try {
    const { scheduleServingRefreshForPartner } = await import('./trustPage/servingSet');
    scheduleServingRefreshForPartner(partnerId, 'partner.trust');
  } catch (error) {
    console.warn('[partnerTrust] trust page serving-set refresh failed:', error);
  }
  await createAuditLog({
    orgId: null,
    actorType: actorUserId ? 'user' : 'system',
    actorId: actorUserId ?? ANONYMOUS_ACTOR_ID,
    action: next === 'trusted'
      ? 'partner.trust.promoted'
      : next === 'restricted'
        ? 'partner.trust.restricted'
        : 'partner.trust.probation',
    resourceType: 'partner',
    resourceId: partnerId,
    result: 'success',
    details: { from: before?.trustState ?? null, to: next, reason, ...evidence },
  });
  // Partner-facing approval notice (#8713): only the probation → trusted
  // transition, keyed off the same `before` the audit row used so the two
  // never disagree. Every promotion path (auto CAS, admin route, evidence-card
  // link) lands here. Deferred to context EXIT, not commit: `writeTrust`
  // already committed on its own connection, so there is nothing left to
  // roll back — the send just must not run on a request's open connection.
  // The sender is inert outside `enforce` mode and never throws; the catch
  // keeps the trust write's contract independent of that.
  if (before?.trustState === 'probation' && next === 'trusted') {
    runAfterDbContextExit('partnerTrust.approvedEmail', async () => {
      try {
        await sendTrustApprovedEmail({ partnerId });
      } catch (error) {
        console.warn('[partnerTrust] Failed to send approval email:', error);
      }
    });
  }
  return true;
}
