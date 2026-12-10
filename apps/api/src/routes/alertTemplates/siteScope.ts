import { and, eq, inArray } from 'drizzle-orm';
import { db } from '../../db';
import { alertRules, deviceGroups, devices, sites } from '../../db/schema';
import { siteAccessCheck, type AuthContext } from '../../middleware/auth';
import { canReadPartnerWideRows } from '../../services/partnerWideAccess';

type TargetType = 'all' | 'org' | 'site' | 'device' | 'group';

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

export function legacyRuleTarget(targets: unknown, orgId: string): {
  targetType: TargetType;
  targetId: string;
} {
  const value = record(targets);
  const deviceIds = Array.isArray(value.deviceIds) ? value.deviceIds : [];
  const siteIds = Array.isArray(value.siteIds) ? value.siteIds : [];
  if (typeof deviceIds[0] === 'string' && deviceIds[0]) {
    return { targetType: 'device', targetId: deviceIds[0] };
  }
  if (typeof siteIds[0] === 'string' && siteIds[0]) {
    return { targetType: 'site', targetId: siteIds[0] };
  }
  if (value.scope === 'organization') return { targetType: 'org', targetId: orgId };
  return { targetType: 'all', targetId: orgId };
}

export function persistedRuleTargets(rule: {
  targetType: string;
  targetId: string;
  overrideSettings?: unknown;
}): { targetType: string; targetIds: string[] } {
  const overrides = record(rule.overrideSettings);
  const storedTargets = record(overrides.targets);
  const targetType = typeof storedTargets.type === 'string' ? storedTargets.type : rule.targetType;
  const ids = new Set<string>();
  if (targetType !== 'all' && targetType !== 'org' && rule.targetId) ids.add(rule.targetId);
  if (Array.isArray(storedTargets.ids)) {
    for (const id of storedTargets.ids) if (typeof id === 'string' && id) ids.add(id);
  }
  if (Array.isArray(overrides.targetIds)) {
    for (const id of overrides.targetIds) if (typeof id === 'string' && id) ids.add(id);
  }
  return { targetType, targetIds: [...ids] };
}

export async function canAccessAlertRuleTargets(
  auth: Pick<AuthContext, 'allowedSiteIds'>,
  orgId: string,
  targetType: string,
  targetIds: string[],
  validateOwnership = true,
): Promise<boolean> {
  const restricted = auth.allowedSiteIds !== undefined;
  if (!restricted && !validateOwnership) return true;
  if (targetType === 'all' || targetType === 'org') return !restricted;

  const ids = [...new Set(targetIds.filter(Boolean))];
  if (ids.length === 0) return false;
  let rows: Array<{ id: string; orgId: string | null; siteId?: string | null }>;
  if (targetType === 'site') {
    rows = await db.select({ id: sites.id, orgId: sites.orgId })
      .from(sites).where(and(inArray(sites.id, ids), eq(sites.orgId, orgId)));
  } else if (targetType === 'device') {
    rows = await db.select({ id: devices.id, orgId: devices.orgId, siteId: devices.siteId })
      .from(devices).where(and(inArray(devices.id, ids), eq(devices.orgId, orgId)));
  } else if (targetType === 'group') {
    rows = await db.select({ id: deviceGroups.id, orgId: deviceGroups.orgId, siteId: deviceGroups.siteId })
      .from(deviceGroups).where(and(inArray(deviceGroups.id, ids), eq(deviceGroups.orgId, orgId)));
  } else {
    return false;
  }
  if (rows.length !== ids.length || rows.some((row) => row.orgId !== orgId)) return false;
  if (!restricted) return true;
  const canAccessSite = siteAccessCheck(auth.allowedSiteIds);
  return rows.every((row) => canAccessSite(targetType === 'site' ? row.id : row.siteId));
}

const TARGET_LOOKUP_BATCH_SIZE = 5000;
type LookupTargetType = 'site' | 'device' | 'group';
const LOOKUP_TARGET_TYPES: readonly LookupTargetType[] = ['site', 'device', 'group'];

function isLookupTargetType(value: string): value is LookupTargetType {
  return (LOOKUP_TARGET_TYPES as readonly string[]).includes(value);
}

async function loadTargetRows(
  targetType: LookupTargetType,
  orgId: string,
  ids: string[],
): Promise<Array<{ id: string; orgId: string | null; siteId?: string | null }>> {
  if (targetType === 'site') {
    return db.select({ id: sites.id, orgId: sites.orgId })
      .from(sites).where(and(inArray(sites.id, ids), eq(sites.orgId, orgId)));
  }
  if (targetType === 'device') {
    return db.select({ id: devices.id, orgId: devices.orgId, siteId: devices.siteId })
      .from(devices).where(and(inArray(devices.id, ids), eq(devices.orgId, orgId)));
  }
  return db.select({ id: deviceGroups.id, orgId: deviceGroups.orgId, siteId: deviceGroups.siteId })
    .from(deviceGroups).where(and(inArray(deviceGroups.id, ids), eq(deviceGroups.orgId, orgId)));
}

/**
 * The read check of canAccessAlertRuleTargets (validateOwnership false) for
 * many rules at once. A site-restricted reader sees a rule only when every
 * persisted target exists in the org and sits in one of the reader's sites;
 * org-wide and unknown target types are hidden from it. Targets are resolved
 * with one query per target type, not one per rule. Returns one flag per rule,
 * in order; all true when the reader is not site-restricted.
 */
export async function readableAlertRulesBySiteScope(
  auth: Pick<AuthContext, 'allowedSiteIds'>,
  orgId: string,
  rules: Array<{ targetType: string; targetId: string; overrideSettings?: unknown }>,
): Promise<boolean[]> {
  if (auth.allowedSiteIds === undefined) return rules.map(() => true);

  const targets = rules.map((rule) => {
    const target = persistedRuleTargets(rule);
    // Postgres matches a uuid in any case and returns it lowercase, so compare
    // the stored spelling in that form.
    return {
      targetType: target.targetType,
      ids: [...new Set(target.targetIds.filter(Boolean).map((id) => id.toLowerCase()))],
    };
  });
  const wanted = new Map<LookupTargetType, Set<string>>(LOOKUP_TARGET_TYPES.map((type) => [type, new Set()]));
  for (const target of targets) {
    if (!isLookupTargetType(target.targetType)) continue;
    for (const id of target.ids) wanted.get(target.targetType)!.add(id);
  }

  // id -> the site that decides access (a site target is its own site).
  const found = new Map<LookupTargetType, Map<string, string | null>>();
  for (const type of LOOKUP_TARGET_TYPES) {
    const resolved = new Map<string, string | null>();
    found.set(type, resolved);
    const ids = [...wanted.get(type)!];
    for (let start = 0; start < ids.length; start += TARGET_LOOKUP_BATCH_SIZE) {
      const rows = await loadTargetRows(type, orgId, ids.slice(start, start + TARGET_LOOKUP_BATCH_SIZE));
      for (const row of rows) {
        if (row.orgId !== orgId) continue;
        resolved.set(row.id.toLowerCase(), type === 'site' ? row.id : row.siteId ?? null);
      }
    }
  }

  const canAccessSite = siteAccessCheck(auth.allowedSiteIds);
  return targets.map((target) => {
    if (!isLookupTargetType(target.targetType) || target.ids.length === 0) return false;
    const resolved = found.get(target.targetType)!;
    return target.ids.every((id) => resolved.has(id) && canAccessSite(resolved.get(id)));
  });
}

/**
 * Display-safe projection of a partner-wide rule (org_id NULL) for a caller
 * outside the owning partner's own scope. The org-pinned legacy reads list
 * those rules because they govern the org's devices, but the delivery and
 * escalation wiring stays with the partner: the same fields the monitor read
 * projection withholds (services/monitors/monitorService.ts). The key set is
 * the one containsNotificationBindingOverride (routes/alerts/helpers.ts)
 * treats as a binding, including the older `notificationChannels` alias.
 */
const PARTNER_WIDE_RULE_WITHHELD_OVERRIDES = ['notificationChannelIds', 'notificationChannels', 'escalationPolicyId'] as const;

export function projectAlertRuleForCaller<T extends { orgId: string | null; partnerId: string | null; overrideSettings?: unknown }>(
  rule: T,
  auth: Pick<AuthContext, 'scope' | 'partnerId'>,
): T {
  if (rule.orgId !== null) return rule;
  if (canReadPartnerWideRows({ scope: auth.scope, partnerId: auth.partnerId ?? null }, rule.partnerId)) return rule;
  const overrides = { ...record(rule.overrideSettings) };
  for (const key of PARTNER_WIDE_RULE_WITHHELD_OVERRIDES) delete overrides[key];
  return { ...rule, overrideSettings: overrides };
}

/** Every rule consuming a mutable template must remain inside the editor's grant. */
export async function canAccessTemplateDependents(
  auth: Pick<AuthContext, 'allowedSiteIds'>,
  templateId: string,
  orgId: string,
): Promise<boolean> {
  if (auth.allowedSiteIds === undefined) return true;
  const rules = await db.select({
    targetType: alertRules.targetType,
    targetId: alertRules.targetId,
    overrideSettings: alertRules.overrideSettings,
  }).from(alertRules).where(and(eq(alertRules.templateId, templateId), eq(alertRules.orgId, orgId)));
  for (const rule of rules) {
    const target = persistedRuleTargets(rule);
    if (!await canAccessAlertRuleTargets(auth, orgId, target.targetType, target.targetIds, true)) return false;
  }
  return true;
}
