/**
 * The device role an agent reports, and when the server takes it.
 *
 * Every field an agent reports is self-reported. Dynamic groups and
 * automation/script targeting filter on `deviceRole`, and per-role contract
 * lines count the stored role, so an agent's own report must not move a
 * device into or out of a privileged role. Such a report is withheld: the
 * stored role stays, and the report is recorded for review (an admin confirms
 * it by setting the role by hand). Other changes, and the steady re-report of
 * the stored role, apply.
 *
 * One rule for every door an agent report comes through: the heartbeat
 * (routes/agents/heartbeat.ts) and the in-place re-enrollment of an existing
 * row (routes/agents/enrollmentDeviceWrite.ts, used by both enrollment paths).
 * A new device's row takes the role its agent reports first.
 */
import type { RequestLike } from './auditEvents';
import { recordAggregatedRefusal } from './refusalAuditAggregator';

// Roles that dynamic-group filters and attribute-targeted automations most
// often use to select higher-trust deployment targets (server/DC-style
// groups, secret-bearing scripts).
export const PRIVILEGED_AGENT_ROLE_TARGETS: ReadonlySet<string> = new Set(['server']);

/**
 * Whether an agent-reported `deviceRole` may be written straight to the
 * device row while `deviceRoleSource` is still 'auto' (no admin has pinned
 * the role by hand). A flip INTO or OUT OF a privileged role is not; flips
 * between non-privileged roles, and the re-report of the stored role, are.
 */
export function shouldAutoApplyAgentReportedDeviceRole(
  currentRole: string | null | undefined,
  reportedRole: string,
): boolean {
  if (currentRole === reportedRole) return true;
  const fromPrivileged = typeof currentRole === 'string' && PRIVILEGED_AGENT_ROLE_TARGETS.has(currentRole);
  return !fromPrivileged && !PRIVILEGED_AGENT_ROLE_TARGETS.has(reportedRole);
}

export interface StoredDeviceRole {
  deviceRole: string | null | undefined;
  deviceRoleSource: string | null | undefined;
}

export type AgentReportedRoleOutcome =
  /** Nothing to write: no report, the stored role is not the agent's to set, or it already matches. */
  | { kind: 'unchanged' }
  | { kind: 'apply'; deviceRole: string }
  /** The report would move the device into or out of a privileged role: keep the stored role, record the report. */
  | { kind: 'withheld'; from: string | null; reported: string };

/**
 * What to do with an agent's role report for a device whose role is
 * `stored`. Only a role the agent set itself (`deviceRoleSource = 'auto'`)
 * follows the agent's report; a role an operator, discovery or Fleet Design
 * set stays.
 */
export function resolveAgentReportedDeviceRole(
  stored: StoredDeviceRole,
  reported: string | null | undefined,
): AgentReportedRoleOutcome {
  if (!reported || stored.deviceRoleSource !== 'auto' || reported === stored.deviceRole) return { kind: 'unchanged' };
  if (shouldAutoApplyAgentReportedDeviceRole(stored.deviceRole, reported)) return { kind: 'apply', deviceRole: reported };
  return { kind: 'withheld', from: stored.deviceRole ?? null, reported };
}

/**
 * Records a withheld role report for review: one `device.role.
 * self_reported_privileged_flip_blocked` row per distinct report (stored role
 * and reported role) of the device, also when two arrive in one interval,
 * not one per heartbeat that repeats it. Counted
 * through the refusal aggregator (services/refusalAuditAggregator.ts), which
 * bounds what it remembers and writes the row within its flush interval. In
 * memory only; never throws into the request.
 */
export function recordWithheldAgentReportedRole(
  c: RequestLike,
  input: { orgId: string; deviceId: string; agentId: string; from: string | null; reported: string },
): void {
  recordAggregatedRefusal(c, {
    action: 'device.role.self_reported_privileged_flip_blocked',
    reason: 'agent_reported_role_withheld',
    resourceType: 'device',
    errorMessage: 'Agent-reported role change withheld for review',
    subject: { orgId: input.orgId, actorType: 'agent', actorId: input.agentId, resourceId: input.deviceId },
    value: `${input.from ?? ''}\u0000${input.reported}`,
    sample: { from: input.from, reported: input.reported },
  });
}
