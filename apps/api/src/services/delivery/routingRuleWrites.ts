/**
 * Write rules for notification_routing_rules that the route AND the
 * manage_delivery AI tool must agree on (spec §End state "Delivery": the
 * partner's "Everything else" row cannot be deleted; an org's override can be
 * removed to inherit. Default rows cannot be reordered; their channels may be
 * emptied to mean inbox only). One body, two callers.
 */
import { and, eq, inArray, isNotNull, isNull, or, sql, type SQL } from 'drizzle-orm';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import { escalationPolicies, notificationChannels, notificationRoutingRules, organizations } from '../../db/schema';
import type { AuthContext } from '../../middleware/auth';
import { canMutateOrgWideGovernance, SITE_CEILING_WRITE_DENIED_MESSAGE } from '../siteCeilingAccess';
import { canManagePartnerWidePolicies, canReadPartnerWideRows, PARTNER_WIDE_WRITE_DENIED_MESSAGE } from '../partnerWideAccess';
import { partnerIdForOrg, type DbExecutor } from './railOwnership';

export const DEFAULT_ROW_NAME = 'Everything else';
/** Cosmetic: resolveDelivery orders is_default rows last regardless of priority. */
export const DEFAULT_ROW_PRIORITY = 1000000;

export type RoutingOwner = { orgId: string | null; partnerId: string | null };

export class DeliveryWriteError extends Error {
  constructor(public readonly status: 400 | 403 | 404 | 409, message: string) {
    super(message);
    this.name = 'DeliveryWriteError';
  }
}

const DEFAULT_ROW_PATCHABLE = new Set(['channelIds', 'escalationPolicyId']);

export function assertDefaultRowPatch(updates: Record<string, unknown>): void {
  const offending = Object.keys(updates).filter((k) => updates[k] !== undefined && !DEFAULT_ROW_PATCHABLE.has(k));
  if (offending.length > 0) {
    throw new DeliveryWriteError(400, `Only channelIds and escalationPolicyId can change on the Everything else row (got ${offending.join(', ')})`);
  }
}

/**
 * An org-owned row may name the org's own policy or its partner's partner-wide
 * policy; a partner-wide row may name only a partner-wide policy of the same
 * partner (mirrors monitorAttachability for monitors).
 */
export async function escalationPolicyCompatible(
  policyId: string,
  owner: RoutingOwner,
  executor: DbExecutor = db
): Promise<boolean> {
  const [policy] = await executor
    .select({ id: escalationPolicies.id, orgId: escalationPolicies.orgId, partnerId: escalationPolicies.partnerId })
    .from(escalationPolicies)
    .where(eq(escalationPolicies.id, policyId))
    .limit(1);
  if (!policy) return false;
  if (owner.orgId !== null) {
    if (policy.orgId === owner.orgId) return true;
    if (policy.orgId !== null) return false;
    const orgPartnerId = await partnerIdForOrg(owner.orgId, executor);
    return orgPartnerId !== null && policy.partnerId === orgPartnerId;
  }
  return policy.orgId === null && policy.partnerId === owner.partnerId;
}

export const CHANNELS_NOT_AVAILABLE_MESSAGE = 'Notification channels are not available to this rule owner';

export type ChannelWriteAuth = Pick<AuthContext, 'scope' | 'canAccessOrg'> & { partnerId?: string | null };

/**
 * Which notification channels a routing rule or escalation step may name
 * (#2130 dual ownership). Delivery only ever sends to a channel of the alert's
 * org or a partner-wide channel of that org's partner, so a stored foreign id
 * never sends; this refuses it at write, as escalationPolicyCompatible does
 * for the policy id.
 *
 * A channel is writable when it exists and:
 *  - the writer can see it the way the channel list shows it: an org channel
 *    of an org the writer can access, or a partner-wide channel only for the
 *    owning partner's own scope (or system) — an org-scope writer does not
 *    see its partner's partner-wide channels; and
 *  - the rule owner can use it: an org-owned rule takes its org's channels or
 *    its partner's partner-wide ones; a partner-wide rule takes that partner's
 *    partner-wide channels or a channel of one of that partner's orgs.
 *
 * `keep` lists ids the row already holds: they stay valid on an edit, so an
 * org writer can save a rule that carries a channel an MSP technician set.
 */
export async function assertChannelsWritable(
  channelIds: readonly string[],
  owner: RoutingOwner,
  auth: ChannelWriteAuth,
  options: { keep?: readonly string[] } = {},
  executor: DbExecutor = db,
): Promise<void> {
  const keep = new Set(options.keep ?? []);
  const ids = [...new Set(channelIds)].filter((id) => !keep.has(id));
  if (ids.length === 0) return;

  const rows = await executor
    .select({ id: notificationChannels.id, orgId: notificationChannels.orgId, partnerId: notificationChannels.partnerId })
    .from(notificationChannels)
    .where(inArray(notificationChannels.id, ids));
  const byId = new Map(rows.map((row) => [row.id, row]));
  if (ids.some((id) => !byId.has(id))) throw new DeliveryWriteError(400, CHANNELS_NOT_AVAILABLE_MESSAGE);

  const orgIds = [...new Set([
    ...(owner.orgId ? [owner.orgId] : []),
    ...rows.flatMap((row) => (row.orgId ? [row.orgId] : [])),
  ])];
  const orgRows = orgIds.length > 0
    ? await executor.select({ id: organizations.id, partnerId: organizations.partnerId })
      .from(organizations)
      .where(inArray(organizations.id, orgIds))
    : [];
  const partnerOf = new Map(orgRows.map((row) => [row.id, row.partnerId ?? null]));
  const ownerPartnerId = owner.orgId !== null ? partnerOf.get(owner.orgId) ?? null : owner.partnerId;

  for (const id of ids) {
    const channel = byId.get(id)!;
    const visible = channel.orgId !== null
      ? auth.canAccessOrg(channel.orgId)
      : canReadPartnerWideRows({ scope: auth.scope, partnerId: auth.partnerId ?? null }, channel.partnerId);
    const usable = owner.orgId !== null
      ? channel.orgId === owner.orgId
        || (channel.orgId === null && ownerPartnerId !== null && channel.partnerId === ownerPartnerId)
      : channel.orgId === null
        ? channel.partnerId === owner.partnerId
        : partnerOf.get(channel.orgId) === owner.partnerId;
    if (!visible || !usable) throw new DeliveryWriteError(400, CHANNELS_NOT_AVAILABLE_MESSAGE);
  }
}

/** Channel ids an escalation policy's stored steps already hold. */
export function storedStepChannelIds(storedSteps: unknown): string[] {
  if (!Array.isArray(storedSteps)) return [];
  return storedSteps.flatMap((step) => (Array.isArray(step?.channelIds)
    ? step.channelIds.filter((id: unknown): id is string => typeof id === 'string')
    : []));
}

export async function upsertDefaultRow(
  owner: RoutingOwner,
  data: { channelIds: string[]; escalationPolicyId: string | null },
  auth: Pick<AuthContext, 'scope' | 'allowedSiteIds' | 'allowedDeviceIds' | 'canAccessOrg'> & Partial<Pick<AuthContext, 'partnerId' | 'partnerOrgAccess'>>,
  executor: DbExecutor = db
) {
  if (!canMutateOrgWideGovernance(auth)) {
    throw new DeliveryWriteError(403, SITE_CEILING_WRITE_DENIED_MESSAGE);
  }
  if (owner.orgId === null && !canManagePartnerWidePolicies(auth as Parameters<typeof canManagePartnerWidePolicies>[0])) {
    throw new DeliveryWriteError(403, PARTNER_WIDE_WRITE_DENIED_MESSAGE);
  }
  const axis = owner.orgId !== null
    ? and(eq(notificationRoutingRules.orgId, owner.orgId), eq(notificationRoutingRules.isDefault, true))
    : and(isNull(notificationRoutingRules.orgId), eq(notificationRoutingRules.partnerId, owner.partnerId!), eq(notificationRoutingRules.isDefault, true));
  const [existing] = await executor.select().from(notificationRoutingRules).where(axis).limit(1);
  const channelIds = [...new Set(data.channelIds)];
  // Both doors (the route and the manage_delivery tool) write through here.
  await assertChannelsWritable(channelIds, owner, auth, { keep: existing?.channelIds ?? [] }, executor);
  if (existing) {
    const [row] = await executor
      .update(notificationRoutingRules)
      .set({ channelIds, escalationPolicyId: data.escalationPolicyId, updatedAt: new Date() })
      .where(eq(notificationRoutingRules.id, existing.id))
      .returning();
    return row!;
  }
  const [row] = await executor
    .insert(notificationRoutingRules)
    .values({
      orgId: owner.orgId,
      partnerId: owner.partnerId,
      name: DEFAULT_ROW_NAME,
      priority: DEFAULT_ROW_PRIORITY,
      conditions: {},
      channelIds,
      enabled: true,
      escalationPolicyId: data.escalationPolicyId,
      isDefault: true,
    })
    .returning();
  return row!;
}

type ChannelRemovalAuth = Pick<AuthContext, 'scope' | 'partnerId' | 'partnerOrgAccess' | 'orgCondition'>;

/**
 * The routing rules the delete of an org-owned channel by this caller rewrites: the same set
 * the routing routes would let it edit (#12002). Row-level security alone is not
 * that boundary: a partner-wide rule can name an org-owned channel, and a
 * caller without the partner-wide capability must not rewrite it.
 */
function writableRulesUsingChannel(channelId: string, auth: ChannelRemovalAuth) {
  const orgOwned = and(isNotNull(notificationRoutingRules.orgId), auth.orgCondition(notificationRoutingRules.orgId));
  const partnerWide = !canManagePartnerWidePolicies(auth) ? undefined
    // System scope edits any partner's rules through the routing routes and usually has no partnerId.
    : auth.scope === 'system' ? isNull(notificationRoutingRules.orgId)
    : auth.partnerId ? and(isNull(notificationRoutingRules.orgId), eq(notificationRoutingRules.partnerId, auth.partnerId))
    : undefined;
  return and(sql`jsonb_exists(${notificationRoutingRules.channelIds}, ${channelId}::text)`, or(orgOwned, partnerWide));
}

/** Every routing rule of one partner that uses the channel: its own, and those of all its organizations whatever their status. */
function partnerRulesUsingChannel(channelId: string, partnerId: string) {
  return and(
    sql`jsonb_exists(${notificationRoutingRules.channelIds}, ${channelId}::text)`,
    or(
      and(isNull(notificationRoutingRules.orgId), eq(notificationRoutingRules.partnerId, partnerId)),
      sql`${notificationRoutingRules.orgId} in (select ${organizations.id} from ${organizations} where ${organizations.partnerId} = ${partnerId})`,
    ),
  );
}

/**
 * Deletes a channel the caller has loaded and may delete, and takes its id out of the routing
 * rules that use it, in one transaction. A rule left pointing at a deleted channel still matches
 * and then delivers nowhere; with the id gone, an emptied rule is skipped by resolveDelivery (#12002).
 * Returns the ids of the rules it changed.
 */
export async function deleteNotificationChannel(
  channel: RoutingOwner & { id: string },
  auth: ChannelRemovalAuth,
): Promise<string[]> {
  const remove = (rules: SQL | undefined) => db.transaction(async (tx) => {
    const changed = await tx
      .update(notificationRoutingRules)
      .set({ channelIds: sql`${notificationRoutingRules.channelIds} - ${channel.id}::text`, updatedAt: new Date() })
      .where(rules)
      .returning({ id: notificationRoutingRules.id });
    await tx.delete(notificationChannels).where(eq(notificationChannels.id, channel.id));
    return changed.map((rule) => rule.id);
  });
  if (channel.orgId !== null) return remove(writableRulesUsingChannel(channel.id, auth));

  const { partnerId } = channel;
  if (!partnerId || !canManagePartnerWidePolicies(auth) || !canReadPartnerWideRows({ scope: auth.scope, partnerId: auth.partnerId ?? null }, partnerId)) {
    throw new DeliveryWriteError(403, PARTNER_WIDE_WRITE_DENIED_MESSAGE);
  }
  // System scope: rules of any of the partner's organizations may use the channel, also of those the
  // caller's context does not cover (an approval released in one organization, a suspended organization).
  return runOutsideDbContext(() => withSystemDbAccessContext(() => remove(partnerRulesUsingChannel(channel.id, partnerId))));
}

type Owned = { orgId: string | null };
type AffectedRule = { id: string; name: string; isDefault: boolean; orgId: string | null; orgName: string | null };

/** The names of the organizations that own these rows, for a question that is asked across several of them. */
async function withOrgNames<T extends Owned>(executor: DbExecutor, rows: T[]): Promise<Array<T & { orgName: string | null }>> {
  const ids = [...new Set(rows.flatMap((row) => (row.orgId ? [row.orgId] : [])))];
  const named = ids.length > 0
    ? await executor.select({ id: organizations.id, name: organizations.name }).from(organizations).where(inArray(organizations.id, ids))
    : [];
  const nameOf = new Map(named.map((org) => [org.id, org.name]));
  return rows.map((row) => ({ ...row, orgName: row.orgId ? nameOf.get(row.orgId) ?? null : null }));
}

/**
 * How many rules deleteNotificationChannel would change beside the `seen` ones: their number only. The delete
 * of a partner's channel takes it out of the rules of all its organizations, also of those out of the
 * caller's reach. The delete of an organization's channel changes no rule but those the caller may edit.
 */
async function hiddenRulesUsingChannel(executor: DbExecutor, channelId: string, seen: ReadonlySet<string>): Promise<number> {
  const [channel] = await executor.select({ orgId: notificationChannels.orgId, partnerId: notificationChannels.partnerId })
    .from(notificationChannels).where(eq(notificationChannels.id, channelId)).limit(1);
  if (!channel || channel.orgId !== null || !channel.partnerId) return 0;
  const { partnerId } = channel;
  const changed = await runOutsideDbContext(() => withSystemDbAccessContext(() => db
    .select({ id: notificationRoutingRules.id }).from(notificationRoutingRules).where(partnerRulesUsingChannel(channelId, partnerId))));
  return changed.filter((rule) => !seen.has(rule.id)).length;
}

/**
 * The rules that deleteNotificationChannel would change, for the delete dialog: those within the caller's
 * reach by name, and the number of the others.
 */
export async function previewChannelRemovalFromRoutingRules(
  executor: DbExecutor,
  channelId: string,
  auth: ChannelRemovalAuth,
): Promise<{ emptied: AffectedRule[]; reduced: AffectedRule[]; hiddenRules: number }> {
  const rules = await withOrgNames(executor, await executor
    .select({
      id: notificationRoutingRules.id, name: notificationRoutingRules.name, isDefault: notificationRoutingRules.isDefault,
      orgId: notificationRoutingRules.orgId, channelIds: notificationRoutingRules.channelIds,
    })
    .from(notificationRoutingRules)
    .where(writableRulesUsingChannel(channelId, auth)));
  const emptied: AffectedRule[] = [];
  const reduced: AffectedRule[] = [];
  for (const { channelIds, ...rule } of rules) {
    (channelIds.every((id) => id === channelId) ? emptied : reduced).push(rule);
  }
  return { emptied, reduced, hiddenRules: await hiddenRulesUsingChannel(executor, channelId, new Set(rules.map((rule) => rule.id))) };
}

export type EscalationUse = {
  policies: Array<{ id: string; name: string; orgId: string | null; orgName: string | null }>;
  /** Policies that use the channel and that this caller may not see: their number only. */
  hidden: number;
};

/**
 * The escalation policies with a step that sends through the channel, for the delete dialog. The delete
 * leaves those steps as they are, and they then no longer send through it. An organization's channel is
 * used by its own policies and those of its partner; a partner's channel by the policies of the partner
 * and of all its organizations. Read in system scope, so that a policy out of the caller's reach is
 * counted; only one the caller may read is named, and none without `mayReadPolicies`.
 */
export async function escalationPoliciesUsingChannel(
  channel: RoutingOwner & { id: string },
  auth: Pick<AuthContext, 'scope' | 'canAccessOrg'> & { partnerId?: string | null },
  { mayReadPolicies }: { mayReadPolicies: boolean },
): Promise<EscalationUse> {
  const { orgId } = channel;
  const rows = await runOutsideDbContext(() => withSystemDbAccessContext(async () => {
    const partnerId = orgId !== null ? await partnerIdForOrg(orgId) : channel.partnerId;
    if (!partnerId) return [];
    const ofPartner = and(isNull(escalationPolicies.orgId), eq(escalationPolicies.partnerId, partnerId));
    const ofOrganizations = orgId !== null
      ? eq(escalationPolicies.orgId, orgId)
      : sql`${escalationPolicies.orgId} in (select ${organizations.id} from ${organizations} where ${organizations.partnerId} = ${partnerId})`;
    const found = await db
      .select({ id: escalationPolicies.id, name: escalationPolicies.name, orgId: escalationPolicies.orgId, partnerId: escalationPolicies.partnerId })
      .from(escalationPolicies)
      .where(and(
        sql`jsonb_path_exists(${escalationPolicies.steps}, '$[*].channelIds[*] ? (@ == $id)', jsonb_build_object('id', ${channel.id}::text))`,
        or(ofPartner, ofOrganizations),
      ))
      .orderBy(escalationPolicies.name, escalationPolicies.id);
    return withOrgNames(db, found);
  }));
  const policies = rows
    .filter((row) => mayReadPolicies && (row.orgId !== null
      ? auth.canAccessOrg(row.orgId)
      : canReadPartnerWideRows({ scope: auth.scope, partnerId: auth.partnerId ?? null }, row.partnerId)))
    .map(({ partnerId: _partnerId, ...policy }) => policy);
  return { policies, hidden: rows.length - policies.length };
}
