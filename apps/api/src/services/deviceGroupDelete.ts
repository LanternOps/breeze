/**
 * The shared device-group deletion path (#3205 W02), used by both REST APIs,
 * the AI manage_groups tool, and Fleet Design rollback.
 * Callers keep their own auth/site checks, audit write and peripheral-policy
 * scheduling; this module owns the transactional part.
 * Partner deletion runs outside the request context in a partner-pinned system
 * transaction, so suspended/holding orgs participate in the complete export
 * lock set and no invisible memberships survive. Callers MUST first establish
 * readability and enforce canManagePartnerWidePolicies in routes/groups.ts.
 *
 * The policy assignments on the group go with it, so its devices follow the
 * next policy in line. That needs what removing each assignment needs
 * (configurationPolicy.ts `unassignPolicy`), judged here with the caller's
 * authority; a refusal is a ConfigPolicyCodeAuthoringError or a
 * PamLinkWriteError and rolls the delete back. An assignment that row security
 * keeps from the caller, such as one of a partner-wide policy, stops the delete
 * with HAS_OTHER_ASSIGNMENTS.
 *
 * Refuses while a draft/active/paused contract or draft/sent/viewed quote has
 * a per_device_group line on the group. Terminal documents do not block: the
 * FK nulls their device_group_id and the stamped device_group_name keeps the
 * history.
 *
 * FOR UPDATE on the group row makes the check race-safe: a concurrent line
 * insert takes FOR KEY SHARE on the same row (its composite FK), so one side
 * waits for the other and the loser fails cleanly.
 */
import { and, eq, inArray, isNull, sql, type SQL } from 'drizzle-orm';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../db';
import { pgErrorCode } from '../utils/pgErrors';
import { assertCodeHandoffAllowed, ConfigPolicyCodeAuthoringError, type ConfigPolicyCodeAuthority } from './configPolicyCodeAuthoring';
import { assertPamInEffectChangeAuthorized, PamLinkWriteError } from './configPolicyPamLink';
import { lockConfigPolicies } from './configPolicyRowLock';
import { schedulePatchComplianceMarks } from './patchCompliance/marks';
import { configPolicyAssignments, configurationPolicies, contracts, contractLines, deviceGroups, deviceGroupMemberships, groupMembershipLog, organizations, quotes, quoteLines } from '../db/schema';

export type DeviceGroupDeleteCode = 'NOT_FOUND' | 'HAS_CHILDREN' | 'BILLED_BY_CONTRACTS' | 'QUOTED_BY_QUOTES' | 'HAS_OTHER_ASSIGNMENTS';

export class DeviceGroupDeleteError extends Error {
  constructor(
    public readonly code: DeviceGroupDeleteCode,
    message: string,
    public readonly contracts?: Array<{ id: string; name: string; status: string }>,
    public readonly quotes?: Array<{ id: string; quoteNumber: string | null; status: string }>,
  ) {
    super(message);
    this.name = 'DeviceGroupDeleteError';
  }
  get contractCount(): number | undefined { return this.contracts?.length; }
  get quoteCount(): number | undefined { return this.quotes?.length; }
}

type Executor = Pick<typeof db, 'select'>;
type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
const BLOCKING_STATUSES = ['draft', 'active', 'paused'] as const;
/** Quotes that still PRICE the group. Accepted, declined, expired, converted
 *  and superseded quotes do NOT block: their lines are historical, the stamp
 *  survives the FK's SET NULL, and a converted quote's contract line is already
 *  guarded by BILLED_BY_CONTRACTS. */
const QUOTE_BLOCKING_STATUSES = ['draft', 'sent', 'viewed'] as const;

/** Contracts that still bill the group. Terminated contracts are not listed. */
export async function listContractsBillingGroup(executor: Executor, groupId: string) {
  return executor
    .select({ id: contracts.id, name: contracts.name, status: contracts.status })
    .from(contractLines)
    .innerJoin(contracts, eq(contracts.id, contractLines.contractId))
    .where(and(eq(contractLines.deviceGroupId, groupId), inArray(contracts.status, [...BLOCKING_STATUSES] as never)))
    .groupBy(contracts.id, contracts.name, contracts.status)
    .orderBy(contracts.name);
}

export async function listQuotesPricingGroup(executor: Executor, groupId: string) {
  return executor
    .select({ id: quotes.id, quoteNumber: quotes.quoteNumber, status: quotes.status })
    .from(quoteLines)
    .innerJoin(quotes, eq(quotes.id, quoteLines.quoteId))
    .where(and(eq(quoteLines.deviceGroupId, groupId), inArray(quotes.status, [...QUOTE_BLOCKING_STATUSES] as never)))
    .groupBy(quotes.id, quotes.quoteNumber, quotes.status)
    .orderBy(quotes.quoteNumber);
}

export interface DeleteDeviceGroupResult {
  group: { id: string; name: string; orgId: string | null; partnerId: string | null };
  affectedDeviceIds: string[];
}

export interface DeleteDeviceGroupOptions {
  /** The caller's authority, for the policies that the group's devices follow without it. */
  codeAuthority: ConfigPolicyCodeAuthority;
  /**
   * Delete the group only if every policy assignment on it is of one of these
   * policies. The assignment delete itself is the check (its RETURNING), so an
   * assignment committed after the caller's own read is still seen; any other
   * policy's assignment throws HAS_OTHER_ASSIGNMENTS and the delete rolls back.
   */
  allowAssignmentsOf?: ReadonlySet<string>;
}

export async function deleteDeviceGroup(
  groupId: string,
  owner: { orgId: string } | { partnerId: string },
  options: DeleteDeviceGroupOptions,
): Promise<DeleteDeviceGroupResult> {
  const remove = () => db.transaction(async (tx) => {
    const [group] = await tx
      .select({ id: deviceGroups.id, name: deviceGroups.name, orgId: deviceGroups.orgId, partnerId: deviceGroups.partnerId })
      .from(deviceGroups)
      .where(and(eq(deviceGroups.id, groupId), 'partnerId' in owner
        ? and(isNull(deviceGroups.orgId), eq(deviceGroups.partnerId, owner.partnerId))
        : eq(deviceGroups.orgId, owner.orgId)))
      .for('update');
    if (!group) throw new DeviceGroupDeleteError('NOT_FOUND', 'Group not found');

    const assignmentsOnGroup = and(
      eq(configPolicyAssignments.level, 'device_group'),
      eq(configPolicyAssignments.targetId, groupId),
    );
    if ('partnerId' in owner) {
      // Written below, so taken before the export lock, as an edit of a policy does.
      const assigned = await tx.select({ id: configPolicyAssignments.configPolicyId }).from(configPolicyAssignments).where(assignmentsOnGroup);
      await lockConfigPolicies(tx, assigned.map((a) => a.id));
      // The assignment export trigger touches ALL partner orgs, including
      // suspended, Quick Support and holding orgs. UNION deduplicates; ordering
      // is shared with every other export-lock caller. Do not use the restricted
      // partner-exclusive helpers, which are revoked from breeze_app.
      await tx.execute(sql`SELECT public.breeze_partner_export_lock_orgs_exclusive(ARRAY(
        SELECT org_id FROM (
          SELECT ${organizations.id} AS org_id FROM ${organizations}
            WHERE ${organizations.partnerId} = ${owner.partnerId}
          UNION
          SELECT ${deviceGroupMemberships.orgId} AS org_id FROM ${deviceGroupMemberships}
            WHERE ${deviceGroupMemberships.groupId} = ${groupId}
        ) AS affected_orgs ORDER BY org_id
      )::uuid[])`);
    } else {
      const [child] = await tx.select({ id: deviceGroups.id }).from(deviceGroups).where(eq(deviceGroups.parentId, groupId)).limit(1);
      if (child) throw new DeviceGroupDeleteError('HAS_CHILDREN', 'Cannot delete group with child groups');

      const billing = await listContractsBillingGroup(tx, groupId);
      const quoted = await listQuotesPricingGroup(tx, groupId);
      // Report contracts FIRST, then quotes, and never collapse them: the two
      // lists send the operator to two different places.
      if (billing.length > 0 || quoted.length > 0) {
        throw new DeviceGroupDeleteError(
          billing.length > 0 ? 'BILLED_BY_CONTRACTS' : 'QUOTED_BY_QUOTES',
          [
            billing.length > 0 ? `Group is billed by ${billing.length} contract(s); remove those contract lines first` : null,
            quoted.length > 0 ? `Group is priced by ${quoted.length} open quote(s); remove those quote lines first` : null,
          ].filter(Boolean).join('. '),
          billing.length > 0 ? billing.map((b) => ({ id: b.id, name: b.name, status: String(b.status) })) : undefined,
          quoted.length > 0 ? quoted.map((q) => ({ id: q.id, quoteNumber: q.quoteNumber, status: String(q.status) })) : undefined,
        );
      }
    }

    const affected = await tx.select({ deviceId: deviceGroupMemberships.deviceId })
      .from(deviceGroupMemberships).where(eq(deviceGroupMemberships.groupId, groupId));
    // Clear polymorphic assignments before group deletion; log rows have a
    // non-cascading group FK. All deletes follow the complete export pre-lock.
    // The assignments go first and the members last, so what the members follow
    // from now on is judged without any assignment on this group.
    const removed = await tx.delete(configPolicyAssignments).where(assignmentsOnGroup).returning({
      configPolicyId: configPolicyAssignments.configPolicyId,
      level: configPolicyAssignments.level,
      targetId: configPolicyAssignments.targetId,
      priority: configPolicyAssignments.priority,
      roleFilter: configPolicyAssignments.roleFilter,
      osFilter: configPolicyAssignments.osFilter,
    });
    const allowed = options.allowAssignmentsOf;
    if (allowed && removed.some((a) => !allowed.has(a.configPolicyId))) {
      throw new DeviceGroupDeleteError('HAS_OTHER_ASSIGNMENTS', 'Group carries assignments of other policies');
    }
    // A partner-owned group is deleted in the system scope, which sees them all.
    if ('orgId' in owner && await anyLeftForSystem(tx, assignmentsOnGroup)) {
      throw new DeviceGroupDeleteError(
        'HAS_OTHER_ASSIGNMENTS',
        'The group is not deleted: a configuration policy that this account cannot change is assigned to it. '
        + 'A person who manages policies for all organizations must remove the assignment first.',
      );
    }
    for (const { configPolicyId, ...scope } of removed) {
      await assertPamInEffectChangeAuthorized(tx, configPolicyId, options.codeAuthority);
      await assertCodeHandoffAllowed(tx, configPolicyId, { scopes: [scope] }, options.codeAuthority);
      schedulePatchComplianceMarks({ kind: 'policy', configPolicyId, onlyIfPatchLinked: true });
    }
    if ('partnerId' in owner && removed.length > 0) {
      // The clock that the schedule look-backs read (services/scheduleLookback.ts)
      // does not see an assignment on a group of the whole partner.
      await tx.update(configurationPolicies).set({ updatedAt: new Date() })
        .where(inArray(configurationPolicies.id, [...new Set(removed.map((a) => a.configPolicyId))]));
    }
    await tx.delete(groupMembershipLog).where(eq(groupMembershipLog.groupId, groupId));
    await tx.delete(deviceGroupMemberships).where(eq(deviceGroupMemberships.groupId, groupId));
    await tx.delete(deviceGroups).where(eq(deviceGroups.id, groupId));

    return { group, affectedDeviceIds: affected.map((a) => a.deviceId) };
  });
  if ('partnerId' in owner) return runOutsideDbContext(() => withSystemDbAccessContext(remove));
  // An org-owned group's delete locks the group row before the membership
  // rows, the reverse of the membership writers' order (export lock first),
  // so it can be chosen as a deadlock victim. It runs in its own savepoint:
  // rolling that back releases its locks. After a short pause, which lets the
  // writer that won finish and commit, it retries once.
  try {
    return await remove();
  } catch (err) {
    if (pgErrorCode(err) !== '40P01') throw err;
    await new Promise((resolve) => setTimeout(resolve, DELETE_RETRY_PAUSE_MS + Math.floor(Math.random() * DELETE_RETRY_PAUSE_MS)));
    return remove();
  }
}

/**
 * Whether a policy assignment matches, whoever may see it: this one read runs
 * in the system scope, on the caller's transaction, which holds the lock on the
 * group. The scope is set back after it; an error rolls the transaction back,
 * and the scope with it.
 */
async function anyLeftForSystem(tx: Transaction, where: SQL | undefined): Promise<boolean> {
  const [before] = await tx.execute<{ scope: string | null }>(sql`SELECT current_setting('breeze.scope', true) AS scope`);
  await tx.execute(sql`SELECT set_config('breeze.scope', 'system', true)`);
  const [left] = await tx.select({ id: configPolicyAssignments.id }).from(configPolicyAssignments).where(where).limit(1);
  await tx.execute(sql`SELECT set_config('breeze.scope', ${before?.scope ?? ''}, true)`);
  return left !== undefined;
}

/** The refusal of the caller's authority in a thrown delete, as the policy routes answer it; null for any other error. */
export function groupDeleteAuthorityRefusal(err: unknown): { status: 400 | 403; body: { error: string; code: string } } | null {
  return err instanceof ConfigPolicyCodeAuthoringError || err instanceof PamLinkWriteError ? { status: err.status, body: err.body } : null;
}

/** Base pause before the one retry of an org-owned group delete (jittered up to 2x). */
const DELETE_RETRY_PAUSE_MS = 100;
