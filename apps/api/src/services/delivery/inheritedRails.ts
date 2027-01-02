// services/delivery/inheritedRails.ts
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import { notificationChannels, notificationRoutingRules, escalationPolicies, sites } from '../../db/schema';
import { PG_UUID_REGEX } from '../../utils/uuid';
type DbExecutor = typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0];
type Context = { orgId: string; partnerId: string; allowedSiteIds?: string[] };
type Conditions = { severities?: string[]; monitorKinds?: string[]; siteIds?: string[] };
const strings = (value: unknown): string[] => Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
export async function readInheritedRails(rail: 'channels' | 'routing' | 'escalation', context: Context, executor: DbExecutor = db) {
  const { orgId, partnerId, allowedSiteIds } = context;
  if (rail === 'channels') {
    const c = notificationChannels;
    const rows = await executor.select({ id: c.id, name: c.name, type: c.type, enabled: c.enabled })
      .from(c).where(and(isNull(c.orgId), eq(c.partnerId, partnerId))).orderBy(asc(c.name));
    return rows.map(({ id, name, type, enabled }) => ({ id, name, type, enabled, inherited: true as const }));
  }
  if (rail === 'escalation') {
    const p = escalationPolicies;
    const rows = await executor.select({ id: p.id, name: p.name,
      stepCount: sql<number>`CASE WHEN jsonb_typeof(${p.steps}) = 'array' THEN jsonb_array_length(${p.steps}) ELSE 0 END`.mapWith(Number) })
      .from(p).where(and(isNull(p.orgId), eq(p.partnerId, partnerId))).orderBy(asc(p.name));
    return rows.map(({ id, name, stepCount }) => ({ id, name, stepCount, inherited: true as const }));
  }
  const r = notificationRoutingRules;
  const rows = await executor.select({ id: r.id, name: r.name, priority: r.priority, enabled: r.enabled,
    isDefault: r.isDefault, channelIds: r.channelIds, escalationPolicyId: r.escalationPolicyId,
    conditions: sql<Conditions>`jsonb_build_object('severities', ${r.conditions}->'severities',
      'monitorKinds', ${r.conditions}->'monitorKinds', 'siteIds', ${r.conditions}->'siteIds')` })
    .from(r).where(and(isNull(r.orgId), eq(r.partnerId, partnerId))).orderBy(asc(r.isDefault), asc(r.priority));
  const orgSites = await executor.select({ id: sites.id }).from(sites).where(eq(sites.orgId, orgId));
  const visibleSites = new Set(orgSites.filter(site => allowedSiteIds === undefined || allowedSiteIds.includes(site.id)).map(site => site.id));
  return rows.flatMap(({ id, name, priority, enabled, isDefault, conditions, channelIds, escalationPolicyId }) => {
    const targetedSites = strings(conditions.siteIds);
    const siteIds = targetedSites.filter(siteId => visibleSites.has(siteId));
    if ((targetedSites.length > 0 && siteIds.length === 0) || (targetedSites.length === 0 && allowedSiteIds !== undefined)) return [];
    return [{ id, name, priority, enabled, isDefault,
      conditions: { severities: strings(conditions.severities), monitorKinds: strings(conditions.monitorKinds), siteIds },
      channelIds, escalationPolicyId, inherited: true as const }];
  });
}

/**
 * Which channels of these routing rules do not exist, as each rule names them. The caller must have read
 * the rules already. Asked in system scope, as `missingPolicyChannels` is, so that a channel out of the
 * caller's reach is not taken for a deleted one; nothing about such a channel is answered.
 */
export async function missingRuleChannels(rules: ReadonlyArray<{ id: string; channelIds?: unknown }>): Promise<(rule: { id: string; channelIds?: unknown }) => string[]> {
  const ids = [...new Set(rules.flatMap(rule => strings(rule.channelIds)).filter(id => PG_UUID_REGEX.test(id)).map(id => id.toLowerCase()))];
  const rows = ids.length === 0 ? [] : await runOutsideDbContext(() => withSystemDbAccessContext(() =>
    db.select({ id: notificationChannels.id }).from(notificationChannels).where(inArray(notificationChannels.id, ids))));
  const existing = new Set(rows.map(row => row.id));
  return rule => [...new Set(strings(rule.channelIds))].filter(id => !existing.has(id.toLowerCase()));
}
