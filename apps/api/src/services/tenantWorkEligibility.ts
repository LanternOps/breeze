import type { Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { DRAIN_CLAIM_TYPE_ALLOWLIST } from './drainClaimAllowlist';
import {
  isTenantStateActive,
  readAgentTenantStateForDevice,
  readAgentTenantStatesForDevices,
  readAgentTenantStatesForOrgs,
  readPartnersAcceptingWork,
  type AgentTenantState,
} from './tenantStatus';

/**
 * New commands for devices of a tenant that is not active.
 *
 * A device receives new commands only while its tenant is active: the
 * organization is active or on trial AND its partner is active — the rule the
 * agent socket upgrade applies (`agentTenantStateFromStatuses` in
 * `tenantStatus.ts`; there is no second status list here). A tenant that is
 * suspended, churned, pending, offboarding or otherwise not active gets
 * removal and the stopping of something already running, nothing else.
 *
 * Every `device_commands` insert site checks this BEFORE it persists the row
 * (and before sealing any secret into the payload), after its own
 * device-visibility or expected-organization check so a device the caller
 * cannot act on still answers not-found. Commands already queued before the
 * tenant stopped being active are not touched here.
 *
 * This module sits in the import closure of the command-insert chokepoint
 * (`commandQueueInsert.ts`): it must not reach anything under `routes/`.
 */

export const TENANT_INACTIVE_COMMAND_REFUSAL_CODE = 'TENANT_INACTIVE';
export const TENANT_INACTIVE_COMMAND_REFUSAL_MESSAGE =
  'This device belongs to an organization or partner that is not active; it can only receive removal and stop commands';

/**
 * Cancel-only command types that are not lifecycle types (they are not
 * exempt from partner trust) but only stop something already running, so a
 * tenant that is not active may still be sent them.
 */
export const CANCEL_ONLY_NON_LIFECYCLE_COMMAND_TYPES: readonly string[] = [
  'network_diagnostic_cancel',
];

/**
 * Removal and teardown: the only command types a device of a tenant that is
 * not active may still be sent. Removal is the drain allowlist (the uninstall
 * offboarding needs); every other member only stops or cancels something that
 * is already running on the device. Each member's reason is pinned in
 * `tenantWorkEligibility.test.ts`.
 */
export const REMOVAL_AND_TEARDOWN_COMMAND_TYPES: readonly string[] = [
  ...DRAIN_CLAIM_TYPE_ALLOWLIST,
  ...CANCEL_ONLY_NON_LIFECYCLE_COMMAND_TYPES,
  'backup_stop',
  'cancel_reboot',
  'chat_close',
  'desktop_stream_stop',
  'pam_cleanup_v2',
  'retract_message',
  'script_cancel',
  'stop_desktop',
  'support_end',
  'terminal_stop',
  'tunnel_close',
];

const REMOVAL_AND_TEARDOWN = new Set<string>(REMOVAL_AND_TEARDOWN_COMMAND_TYPES);

export function isRemovalOrTeardownCommandType(type: string): boolean {
  return REMOVAL_AND_TEARDOWN.has(type);
}

/**
 * Thrown by the enqueue chokepoints. An `HTTPException` so a route that lets
 * it propagate answers 409 with the code through the app's `onError`; workers
 * catch it and record a skipped or failed outcome rather than retrying.
 */
export class TenantInactiveCommandRefusedError extends HTTPException {
  readonly code = TENANT_INACTIVE_COMMAND_REFUSAL_CODE;

  constructor(
    readonly deviceId: string,
    readonly commandType: string,
  ) {
    super(409, { message: TENANT_INACTIVE_COMMAND_REFUSAL_MESSAGE });
    this.name = 'TenantInactiveCommandRefusedError';
  }

  // A fresh Response every call: a Response body may only be read once.
  override getResponse(): Response {
    return Response.json(tenantInactiveRefusalBody(), { status: 409 });
  }
}

/** The refusal code the result-returning seams carry for this refusal. */
export const TENANT_INACTIVE_SEAM_REFUSAL = 'tenant_inactive';

/** The body every route answers for this refusal, thrown or mapped. */
export function tenantInactiveRefusalBody(): { error: string; message: string; code: typeof TENANT_INACTIVE_COMMAND_REFUSAL_CODE } {
  return {
    error: TENANT_INACTIVE_COMMAND_REFUSAL_MESSAGE,
    message: TENANT_INACTIVE_COMMAND_REFUSAL_MESSAGE,
    code: TENANT_INACTIVE_COMMAND_REFUSAL_CODE,
  };
}

/**
 * Whether a seam's result is this refusal: `refusal` on an `executeCommand*`
 * or `queueCommandForExecution*` result, `code` on a `dispatchDeviceCommand*`
 * or `dispatchScriptToDevice` result. Never matched on the message text.
 */
export function isTenantInactiveRefusal(
  result: { refusal?: unknown; code?: unknown } | null | undefined,
): boolean {
  if (!result) return false;
  return result.refusal === TENANT_INACTIVE_SEAM_REFUSAL || result.code === TENANT_INACTIVE_SEAM_REFUSAL;
}

/**
 * The one answer a single-device route gives this refusal: 409 with the body
 * above. Call it only after the route has shown the caller may act on the
 * device, so the answer never describes a tenant the caller cannot see.
 */
export function tenantInactiveRefusalResponse(c: Context): Response {
  return c.json(tenantInactiveRefusalBody(), 409);
}

/**
 * Whether a new command of this type may be created for this device. Removal
 * and teardown types answer true without a read. A device id with no row
 * answers true: the caller owns the not-found answer. A read error propagates.
 */
export async function deviceTenantAcceptsCommand(input: {
  deviceId: string;
  commandType: string;
}): Promise<boolean> {
  if (isRemovalOrTeardownCommandType(input.commandType)) return true;
  const read = await readAgentTenantStateForDevice(input.deviceId);
  if (!read.found) return true;
  return isTenantStateActive(read.state);
}

/** The devices among these for which {@link deviceTenantAcceptsCommand} is false, in one read. */
export async function devicesOfTenantsRefusingCommand(input: {
  deviceIds: readonly string[];
  commandType: string;
}): Promise<Set<string>> {
  if (isRemovalOrTeardownCommandType(input.commandType)) return new Set();
  const states = await readAgentTenantStatesForDevices(input.deviceIds);
  return new Set([...states].filter(([, state]) => !isTenantStateActive(state)).map(([deviceId]) => deviceId));
}

/** Throws `TenantInactiveCommandRefusedError` when `deviceTenantAcceptsCommand` is false. */
export async function assertDeviceTenantAcceptsCommand(input: {
  deviceId: string;
  commandType: string;
}): Promise<void> {
  if (!(await deviceTenantAcceptsCommand(input))) {
    throw new TenantInactiveCommandRefusedError(input.deviceId, input.commandType);
  }
}

/*
 * Automations of a tenant that is not active.
 *
 * Same rule as above: an automation runs only for a tenant that is active.
 * An organization-owned automation runs while its organization is active (and
 * so its partner). A partner-wide automation runs while its partner is active,
 * and only for the target devices whose organization is active; when none is
 * left it does not run. A scheduled or event-triggered occurrence for a tenant
 * that is not active is skipped (no run record) and is not run later.
 */

export type AutomationTenantRefusalReason = 'owner_inactive' | 'no_active_target_organization';

const AUTOMATION_TENANT_REFUSAL_MESSAGES: Record<AutomationTenantRefusalReason, string> = {
  owner_inactive: 'This automation belongs to an organization or partner that is not active, so it does not run',
  no_active_target_organization: 'None of the organizations this automation targets is active, so it does not run',
};

/**
 * Thrown before an automation run record is created for a tenant that is not
 * active. An `HTTPException` (409, code `TENANT_INACTIVE`) so a route that lets
 * it propagate answers with the code; schedule and event admissions catch it
 * and skip the occurrence.
 */
export class AutomationTenantInactiveError extends HTTPException {
  readonly code = TENANT_INACTIVE_COMMAND_REFUSAL_CODE;

  constructor(readonly reason: AutomationTenantRefusalReason) {
    super(409, { message: AUTOMATION_TENANT_REFUSAL_MESSAGES[reason] });
    this.name = 'AutomationTenantInactiveError';
  }

  // A fresh Response every call: a Response body may only be read once.
  override getResponse(): Response {
    return Response.json(
      { error: this.message, message: this.message, code: this.code },
      { status: 409 },
    );
  }
}

export interface AutomationOwner {
  orgId: string | null;
  partnerId: string | null;
}

/** The tenant reads the automation checks make; each is one query. */
export interface AutomationTenantReads {
  orgStates(orgIds: readonly string[]): Promise<Map<string, AgentTenantState | null>>;
  partnersAcceptingWork(partnerIds: readonly string[]): Promise<Map<string, boolean>>;
  /** A device with no row is left out of the map. */
  deviceStates(deviceIds: readonly string[]): Promise<Map<string, AgentTenantState | null>>;
}

/**
 * The automation checks over a set of reads. The module exports them over the
 * real readers in `tenantStatus.ts`; the unit-test setup builds the same checks
 * over its fixture. A read error propagates from every check.
 */
export function automationTenantChecks(reads: AutomationTenantReads) {
  async function orgAcceptsAutomationWork(orgId: string): Promise<boolean> {
    return isTenantStateActive((await reads.orgStates([orgId])).get(orgId) ?? null);
  }

  async function automationOwnerAcceptsWork(owner: AutomationOwner): Promise<boolean> {
    if (owner.orgId) return orgAcceptsAutomationWork(owner.orgId);
    if (!owner.partnerId) return false;
    return (await reads.partnersAcceptingWork([owner.partnerId])).get(owner.partnerId) === true;
  }

  async function assertAutomationOwnerAcceptsWork(owner: AutomationOwner): Promise<void> {
    if (!(await automationOwnerAcceptsWork(owner))) {
      throw new AutomationTenantInactiveError('owner_inactive');
    }
  }

  /**
   * The target devices a run of this automation may act on. An
   * organization-owned automation's targets are in its own organization, which
   * the owner check already answered: returned unchanged, no read. A
   * partner-wide automation keeps the devices whose organization is active, in
   * one read; a device with no row is kept (the runner reports a deleted
   * target). An empty set stays empty. A non-empty set that leaves nothing
   * throws `AutomationTenantInactiveError`.
   */
  async function automationTargetsOfActiveTenants(
    owner: AutomationOwner,
    deviceIds: readonly string[],
  ): Promise<string[]> {
    if (owner.orgId || deviceIds.length === 0) return [...deviceIds];
    const states = await reads.deviceStates(deviceIds);
    const kept = deviceIds.filter((id) => !states.has(id) || isTenantStateActive(states.get(id) ?? null));
    if (kept.length === 0) throw new AutomationTenantInactiveError('no_active_target_organization');
    return kept;
  }

  /**
   * The devices among these whose organization or partner is not active, in
   * one read. A device with no row is not included (the runner reports a
   * deleted target on its own).
   */
  async function automationDevicesOfInactiveTenants(deviceIds: readonly string[]): Promise<Set<string>> {
    if (deviceIds.length === 0) return new Set();
    const states = await reads.deviceStates(deviceIds);
    return new Set(deviceIds.filter((id) => states.has(id) && !isTenantStateActive(states.get(id) ?? null)));
  }

  /** Whether this device's organization is active. A device with no row answers true. */
  async function deviceTenantAcceptsAutomationWork(deviceId: string): Promise<boolean> {
    const states = await reads.deviceStates([deviceId]);
    return !states.has(deviceId) || isTenantStateActive(states.get(deviceId) ?? null);
  }

  return {
    orgAcceptsAutomationWork,
    automationOwnerAcceptsWork,
    assertAutomationOwnerAcceptsWork,
    automationTargetsOfActiveTenants,
    automationDevicesOfInactiveTenants,
    deviceTenantAcceptsAutomationWork,
  };
}

const liveAutomationTenantChecks = automationTenantChecks({
  orgStates: (orgIds) => readAgentTenantStatesForOrgs(orgIds),
  partnersAcceptingWork: (partnerIds) => readPartnersAcceptingWork(partnerIds),
  deviceStates: (deviceIds) => readAgentTenantStatesForDevices(deviceIds),
});

export const orgAcceptsAutomationWork = liveAutomationTenantChecks.orgAcceptsAutomationWork;
export const automationOwnerAcceptsWork = liveAutomationTenantChecks.automationOwnerAcceptsWork;
export const assertAutomationOwnerAcceptsWork = liveAutomationTenantChecks.assertAutomationOwnerAcceptsWork;
export const automationTargetsOfActiveTenants = liveAutomationTenantChecks.automationTargetsOfActiveTenants;
export const automationDevicesOfInactiveTenants = liveAutomationTenantChecks.automationDevicesOfInactiveTenants;
export const deviceTenantAcceptsAutomationWork = liveAutomationTenantChecks.deviceTenantAcceptsAutomationWork;
