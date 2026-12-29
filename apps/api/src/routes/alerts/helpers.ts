import { DEFAULT_ALERT_COOLDOWN_MINUTES } from '@breeze/shared';
import { ensureOrgAccess } from '../../services/delivery/railContracts';
export { ensureOrgAccess, resolveWriteOrgId, getEscalationPolicyWithOrgCheck } from '../../services/delivery/railContracts';
import { and, eq, inArray, isNotNull, isNull, or, sql, type SQL } from 'drizzle-orm';
import type { NotificationChannelType } from '@breeze/shared';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import { legacyLifecycleValues } from '../../services/alertLifecycle/resolve';
import {
  alertRules,
  alertTemplates,
  alerts,
  devices,
  notificationChannels,
  escalationPolicies,
  organizations,
  partners,
} from '../../db/schema';
import { siteAccessCheck } from '../../middleware/auth';
import { retiredConditionTypeError } from '../../services/alertConditions';
import {
  validateEmailConfig,
  validateWebhookConfig,
  validateSmsConfig,
  validatePagerDutyConfig,
  validatePushoverConfig,
} from '../../services/notificationSenders';
import { canReadPartnerWideRows } from '../../services/partnerWideAccess';
import { getNotificationChannelWithConfig } from '../../services/notificationChannelConfig';
import { readPartnerPushoverDefaults, type PartnerPushoverDefaults } from '../../services/partnerPushoverDefaults';

export type AlertRuleRow = typeof alertRules.$inferSelect;
export type AlertTemplateRow = typeof alertTemplates.$inferSelect;

export type AlertRuleOverrides = {
  description?: string;
  severity?: string;
  conditions?: unknown;
  cooldownMinutes?: number;
  autoResolve?: boolean;
  notificationChannelIds?: string[];
  notificationChannels?: string[];
  escalationPolicyId?: string;
  targets?: {
    type?: string;
    ids?: string[];
  };
  targetIds?: string[];
  templateOwned?: boolean;
  updatedAt?: string;
  // #5289 — set by ruleConversionService when this rule is converted to a
  // monitor (the rule itself stays, deactivated, as a historical record).
  convertedToMonitorId?: string;
  // #7626 — stamped by the built-in rule producers (patchAlerts,
  // policyAlertBridge, configComplianceAlertBridge); read as `unknown`.
  source?: unknown;
  policyName?: unknown;
  configPolicyComplianceRuleName?: unknown;
};

export { getPagination } from '../../utils/pagination';

/** Restricted callers see device alerts at the current device site and topology
 * alerts at their owning site. Org-level alerts require unrestricted access.
 * Callers applying this predicate must left-join devices. */
export function alertSiteScopeCondition(allowedSiteIds: string[] | undefined) {
  if (allowedSiteIds === undefined) return undefined;
  if (allowedSiteIds.length === 0) return sql`false`;
  return or(
    and(isNotNull(alerts.topologySiteId), inArray(alerts.topologySiteId, allowedSiteIds)),
    and(isNull(alerts.topologySiteId), isNotNull(alerts.deviceId), inArray(devices.siteId, allowedSiteIds)),
  );
}

export { alertOwningSiteId } from '../../services/alertOwnership';

/**
 * SQL form of {@link alertOwningSiteId}. The query MUST left-join devices on
 * alerts.device_id (never inner-join: a site-owned alert's origin device may
 * have moved to another org and be RLS-invisible, yet the alert stays here).
 */
export function alertOwningSiteIdSql(): SQL<string | null> {
  return sql<string | null>`coalesce(${alerts.topologySiteId}, ${devices.siteId})`;
}

/**
 * ON clause for left-joining devices to alerts within the alert's own
 * organization. A device id alone could match a device that has since moved to
 * another organization; with the organization in the join, such a device
 * supplies no site and the alert keeps only its topology site.
 */
export function alertDevicesJoinOn(): SQL {
  return and(eq(alerts.deviceId, devices.id), eq(alerts.orgId, devices.orgId))!;
}

/**
 * Alerts owned by one site (#14520): the alert's owning site, from
 * {@link alertOwningSiteIdSql}, is the site, and the alert is in the site's
 * organization. The query MUST left-join devices ON {@link alertDevicesJoinOn}.
 * `site` must already be resolved and access-checked by the caller (read under
 * the request's DB context, `allowedSiteIds` honoured).
 */
export function alertOwnedBySiteCondition(site: { id: string; orgId: string }): SQL {
  return and(eq(alerts.orgId, site.orgId), eq(alertOwningSiteIdSql(), site.id))!;
}

/**
 * Join-free site predicate for paths that pre-resolve the caller's in-scope
 * device ids (mobile, AI tools, report generation). `allowedDeviceIds` null =
 * resolve device sites in SQL when site-restricted; `allowedSiteIds` undefined = no site narrowing; both
 * unrestricted returns undefined.
 *
 *  - device-bound alerts (topology_site_id NULL): device_id IN allowedDeviceIds;
 *  - site-owned topology alerts: topology_site_id IN allowedSiteIds, and — only
 *    for an exact-device caller (`deviceAxis`, #6096) — also bound to a device
 *    in its allowlist. The origin device's site is NEVER the site gate.
 */
export function alertSiteScopeByDeviceIds(input: {
  allowedSiteIds: readonly string[] | undefined;
  allowedDeviceIds: readonly string[] | null;
  deviceAxis?: boolean;
}): SQL | undefined {
  const { allowedSiteIds, allowedDeviceIds, deviceAxis = false } = input;
  if (allowedSiteIds === undefined && allowedDeviceIds === null) return undefined;
  // When sites are restricted but device IDs were not pre-resolved, resolve
  // the site ceiling in SQL rather than admitting every non-topology alert.
  const deviceIds = allowedDeviceIds === null
    ? db.select({ id: devices.id }).from(devices).where(inArray(devices.siteId, [...(allowedSiteIds ?? [])]))
    : [...allowedDeviceIds];
  const deviceBound = and(isNull(alerts.topologySiteId), inArray(alerts.deviceId, deviceIds));
  const siteOwned = and(
    isNotNull(alerts.topologySiteId),
    allowedSiteIds === undefined ? undefined : inArray(alerts.topologySiteId, [...allowedSiteIds]),
    deviceAxis && allowedDeviceIds !== null ? inArray(alerts.deviceId, [...allowedDeviceIds]) : undefined,
  );
  return or(deviceBound, siteOwned);
}

/**
 * Site gate for alerts already narrowed to ONE accessible device (device
 * alerts tab, tab counts, device diagnose): a site-owned topology alert whose
 * origin is this device is shown only when its OWNING topology site is
 * allowed. Undefined for unrestricted callers.
 */
export function alertTopologySiteGate(allowedSiteIds: readonly string[] | undefined): SQL | undefined {
  if (allowedSiteIds === undefined) return undefined;
  return allowedSiteIds.length === 0
    ? isNull(alerts.topologySiteId)
    : or(isNull(alerts.topologySiteId), inArray(alerts.topologySiteId, [...allowedSiteIds]))!;
}

export async function getAlertRuleWithOrgCheck(
  ruleId: string,
  auth: { canAccessOrg: (orgId: string) => boolean; scope?: string; partnerId?: string | null }
) {
  const [rule] = await db
    .select()
    .from(alertRules)
    .where(eq(alertRules.id, ruleId))
    .limit(1);

  if (!rule) {
    return null;
  }

  // Dual-axis access (#2128): org-owned rules via org access; partner-wide
  // rules (orgId NULL) only for system scope or the owning partner's own
  // PARTNER-scoped token.
  //
  // Org tokens carry a partnerId too (`middleware/auth.ts` feeds it into
  // DbAccessContext.currentPartnerId), so matching on partnerId alone handed
  // every partner-wide rule to every org user under that partner. RLS is not a
  // backstop here: alert_rules' partner-wide SELECT branch deliberately makes
  // those rows readable from an org context, so this gate is the whole control
  // (#4952). It also makes the by-id paths agree with the list route, which
  // already restricts the partner-wide arm to `auth.scope === 'partner'`
  // (`rules.ts` GET /alerts/rules). Writes are additionally gated on
  // canManagePartnerWidePolicies at the routes.
  const hasAccess = rule.orgId !== null
    ? ensureOrgAccess(rule.orgId, auth)
    : canReadPartnerWideRows({ scope: auth.scope ?? '', partnerId: auth.partnerId ?? null }, rule.partnerId);
  if (!hasAccess) {
    return null;
  }

  return rule;
}

/**
 * Resolve an alert and enforce BOTH tenancy axes:
 *  - org axis (RLS-backed): the caller must be able to access the alert's org.
 *  - site axis (app-layer ONLY — RLS does NOT enforce it): a site-restricted
 *    org user (`auth.allowedSiteIds` set) must not read/act on an alert whose
 *    device lives in a site outside their allowlist.
 *
 * The site axis mirrors the alert-list narrowing (`alerts.ts` GET /) and the
 * create-ticket gate (`alertInSiteScope`): org-level and out-of-site alerts
 * return null so the caller surfaces a 404 (no
 * oracle distinguishing "absent" from "forbidden"). Unrestricted callers
 * (partner/system scope, or org users with no site restriction — i.e.
 * `allowedSiteIds` undefined) are unaffected. Centralizing the site check here
 * covers every by-id path uniformly (GET /:id, acknowledge, resolve, suppress,
 * create-ticket, tickets) rather than per-handler.
 */
export async function getAlertWithOrgCheck(
  alertId: string,
  auth: { canAccessOrg: (orgId: string) => boolean; allowedSiteIds?: string[] }
) {
  const [alert] = await db
    .select()
    .from(alerts)
    .where(eq(alerts.id, alertId))
    .limit(1);

  if (!alert) {
    return null;
  }

  const hasAccess = ensureOrgAccess(alert.orgId, auth);
  if (!hasAccess) {
    return null;
  }

  // Site-axis gate. Only restricted callers (allowedSiteIds set) are narrowed.
  // A topology policy alert follows its owning topology site (M3-D6), never
  // its origin device's current site.
  if (auth.allowedSiteIds && alert.topologySiteId) {
    return siteAccessCheck(auth.allowedSiteIds)(alert.topologySiteId) ? alert : null;
  }
  if (auth.allowedSiteIds !== undefined) {
    if (!alert.deviceId) return null;
    const [device] = await db
      .select({ siteId: devices.siteId })
      .from(devices)
      .where(eq(devices.id, alert.deviceId))
      .limit(1);
    if (!siteAccessCheck(auth.allowedSiteIds)(device?.siteId ?? null)) {
      return null;
    }
  }

  return alert;
}

export async function getNotificationChannelWithOrgCheck(
  channelId: string,
  auth: { canAccessOrg: (orgId: string) => boolean; scope?: string; partnerId?: string | null }
) {
  // Joined with its config row (#6379). `config` is null when the DB context
  // does not OWN the channel (RLS on notification_channel_configs); the access
  // check below also refuses those callers, so routes never see a null here in
  // practice.
  const channel = await getNotificationChannelWithConfig(channelId);

  if (!channel) {
    return null;
  }

  // Dual-axis access (#2130, same shape as getAlertRuleWithOrgCheck): org-owned
  // channels via org access; partner-wide channels (orgId NULL) via
  // canReadPartnerWideRows (system scope, or the owning partner's own
  // PARTNER-scoped token). Org tokens carry a partnerId too
  // (middleware/auth.ts feeds it into DbAccessContext.currentPartnerId), so
  // matching on partnerId alone (sweep 2026-09-08 G6-4) handed every
  // partner-wide channel's existence to every org user under that partner —
  // canReadPartnerWideRows is the scope-gated version, matching the by-id
  // read branch used by GET /alerts/channels. Writes are additionally gated
  // on canManagePartnerWidePolicies at the routes.
  const hasAccess = channel.orgId !== null
    ? ensureOrgAccess(channel.orgId, auth)
    : canReadPartnerWideRows({ scope: auth.scope ?? '', partnerId: auth.partnerId ?? null }, channel.partnerId);
  if (!hasAccess) {
    return null;
  }

  return channel;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function getOverrides(value: unknown): AlertRuleOverrides {
  return isRecord(value) ? value as AlertRuleOverrides : {};
}

export function normalizeTargetsForRule(
  data: {
    targets?: { type?: string; ids?: string[] };
    targetType?: string;
    targetId?: string;
  },
  orgId: string
) {
  const inputTargets = data.targets ?? (data.targetType ? { type: data.targetType, ids: data.targetId ? [data.targetId] : [] } : { type: 'all', ids: [] });
  const targetType = inputTargets.type ?? 'all';
  const targetIds = Array.isArray(inputTargets.ids) ? inputTargets.ids.filter(Boolean) : [];
  let targetId: string | undefined;

  if (targetType === 'all' || targetType === 'org') {
    targetId = orgId;
  } else {
    targetId = targetIds[0] ?? data.targetId;
  }

  return {
    targetType,
    targetId,
    targetIds,
    targets: {
      type: targetType,
      ids: targetIds.length > 0 ? targetIds : (targetType === 'all' || targetType === 'org') ? [] : targetIds
    }
  };
}

export function getNotificationChannelIds(overrides: AlertRuleOverrides) {
  if (Array.isArray(overrides.notificationChannelIds)) return overrides.notificationChannelIds;
  if (Array.isArray(overrides.notificationChannels)) return overrides.notificationChannels;
  return [];
}

export function containsNotificationBindingOverride(value: unknown) {
  return isRecord(value)
    && ('notificationChannelIds' in value
      || 'notificationChannels' in value
      || 'escalationPolicyId' in value);
}

export function validateNotificationChannelConfig(
  type: NotificationChannelType,
  config: unknown
): string[] {
  if (!isRecord(config)) {
    return ['Config must be an object'];
  }

  if (type === 'email') {
    return validateEmailConfig(config).errors;
  }

  if (type === 'webhook') {
    return validateWebhookConfig(config).errors;
  }

  if (type === 'sms') {
    return validateSmsConfig(config).errors;
  }

  if (type === 'slack' || type === 'teams') {
    const webhookUrl = (config as { webhookUrl?: unknown }).webhookUrl;
    if (typeof webhookUrl !== 'string' || webhookUrl.length === 0) {
      return [`${type} webhookUrl must be a non-empty string`];
    }

    return validateWebhookConfig({ url: webhookUrl, method: 'POST' }).errors;
  }

  if (type === 'pagerduty') {
    return validatePagerDutyConfig(config).errors;
  }

  if (type === 'pushover') {
    // Per-org channel may leave token AND/OR user blank to inherit from
    // partner.settings.notifications.{pushoverAppToken,pushoverDefaultUser}.
    // Substitute placeholders so the rest of the shape (priority, device,
    // etc.) still gets checked. Partner inheritance is verified separately
    // by validatePushoverChannelInheritance at write time.
    const cfg = config as { token?: unknown; user?: unknown };
    const tokenForCheck = typeof cfg.token === 'string' && cfg.token.trim().length > 0
      ? cfg.token
      : 'x'.repeat(30);
    const userForCheck = typeof cfg.user === 'string' && cfg.user.trim().length > 0
      ? cfg.user
      : 'x'.repeat(30);
    return validatePushoverConfig({ ...config, token: tokenForCheck, user: userForCheck }).errors;
  }

  return [];
}

/**
 * Returns null when the pushover channel config is satisfiable (either the
 * channel itself supplies token + user, or the org's partner supplies the
 * missing fields via partner.settings.notifications). Returns an error
 * message describing the missing inheritance when the channel would be
 * structurally guaranteed to fail at first-alert time.
 *
 * The partner lookup runs under system DB scope because org-tier callers
 * lack partner-read RLS. Without it the partner row would silently filter
 * out, the channel would save with no token, and alerts would drop silently.
 */
export async function validatePushoverChannelInheritance(
  owner: { orgId: string | null; partnerId?: string | null },
  config: unknown
): Promise<string | null> {
  if (!isRecord(config)) {
    return null;
  }
  const cfg = config as { token?: unknown; user?: unknown };
  const tokenBlank = typeof cfg.token !== 'string' || cfg.token.trim().length === 0;
  const userBlank = typeof cfg.user !== 'string' || cfg.user.trim().length === 0;
  if (!tokenBlank && !userBlank) {
    return null;
  }

  const inherited = await runOutsideDbContext(() => withSystemDbAccessContext(async () => {
    // Partner-wide channels (#2130) carry the partner directly; org-owned
    // channels derive it from their org.
    let partnerId = owner.partnerId ?? null;
    if (!partnerId && owner.orgId) {
      const [orgRow] = await db
        .select({ partnerId: organizations.partnerId })
        .from(organizations)
        .where(eq(organizations.id, owner.orgId))
        .limit(1);
      partnerId = orgRow?.partnerId ?? null;
    }
    if (!partnerId) {
      return null;
    }
    const [partner] = await db
      .select({ settings: partners.settings })
      .from(partners)
      .where(eq(partners.id, partnerId))
      .limit(1);
    return partner?.settings ?? null;
  }));

  // Opened here too, so a stored default that can no longer be read is
  // reported at save time rather than as a failed send.
  let defaults: PartnerPushoverDefaults;
  try {
    defaults = readPartnerPushoverDefaults(inherited);
  } catch (err) {
    console.warn('[alerts] partner Pushover defaults could not be opened:', err instanceof Error ? err.message : String(err));
    return 'The partner Pushover defaults could not be read; re-enter them in the partner notification settings';
  }
  const partnerToken = Boolean(defaults.appToken);
  const partnerUser = Boolean(defaults.defaultUser);

  if (tokenBlank && !partnerToken) {
    return 'Pushover channel has no token and the partner has no pushoverAppToken configured for inheritance';
  }
  if (userBlank && !partnerUser) {
    return 'Pushover channel has no user key and the partner has no pushoverDefaultUser configured for inheritance';
  }
  return null;
}

export async function validateAlertRuleNotificationBindings(
  orgId: string,
  overrides: AlertRuleOverrides,
  callerScope: 'organization' | 'partner' | 'system'
): Promise<string | null> {
  const requestedChannelIds = [...new Set(getNotificationChannelIds(overrides).filter(Boolean))];
  const needsPartnerAxis = requestedChannelIds.length > 0
    || (typeof overrides.escalationPolicyId === 'string' && overrides.escalationPolicyId.length > 0);

  // Dual-axis (#2130): a rule may bind the org's own rails OR partner-wide
  // rails (org_id NULL) owned by the org's partner. The partner arm is gated on
  // the CALLER's scope, not the org's partner (CLAUDE.md "Partner-Wide First"
  // step 3): since #4956 the partner-wide SELECT branch makes those rows
  // visible to org tokens too, so RLS no longer keeps an org admin from binding
  // their MSP's shared Slack/PagerDuty rail to a rule they control. For org
  // callers this resolves to "same organization" — which is what their UI offers.
  let orgPartnerId: string | null = null;
  if (needsPartnerAxis && callerScope !== 'organization') {
    const [orgRow] = await db
      .select({ partnerId: organizations.partnerId })
      .from(organizations)
      .where(eq(organizations.id, orgId))
      .limit(1);
    orgPartnerId = orgRow?.partnerId ?? null;
  }

  const channelOwnership = orgPartnerId
    ? or(
        eq(notificationChannels.orgId, orgId),
        and(isNull(notificationChannels.orgId), eq(notificationChannels.partnerId, orgPartnerId))
      )
    : eq(notificationChannels.orgId, orgId);

  if (requestedChannelIds.length > 0) {
    const channels = await db
      .select({ id: notificationChannels.id })
      .from(notificationChannels)
      .where(
        and(
          channelOwnership,
          inArray(notificationChannels.id, requestedChannelIds)
        )
      );

    if (channels.length !== requestedChannelIds.length) {
      return 'Notification channels must belong to the same organization as the alert rule or its partner';
    }
  }

  if (typeof overrides.escalationPolicyId === 'string' && overrides.escalationPolicyId.length > 0) {
    const policyOwnership = orgPartnerId
      ? or(
          eq(escalationPolicies.orgId, orgId),
          and(isNull(escalationPolicies.orgId), eq(escalationPolicies.partnerId, orgPartnerId))
        )
      : eq(escalationPolicies.orgId, orgId);

    const [policy] = await db
      .select({ id: escalationPolicies.id })
      .from(escalationPolicies)
      .where(
        and(
          eq(escalationPolicies.id, overrides.escalationPolicyId),
          policyOwnership
        )
      )
      .limit(1);

    if (!policy) {
      return 'Escalation policy must belong to the same organization as the alert rule or its partner';
    }
  }

  return null;
}

export function formatAlertRuleResponse(rule: AlertRuleRow, template?: AlertTemplateRow | null) {
  const overrides = getOverrides(rule.overrideSettings);
  const overrideTargets = overrides.targets;
  const targetType = overrideTargets?.type ?? rule.targetType ?? 'all';
  const targetIds = Array.isArray(overrideTargets?.ids)
    ? overrideTargets?.ids
    : Array.isArray(overrides.targetIds)
      ? overrides.targetIds
      : (targetType === 'all' || targetType === 'org') ? [] : [rule.targetId];

  const notificationChannelIds = getNotificationChannelIds(overrides);
  const severity = overrides.severity ?? template?.severity ?? 'medium';
  // The rule/template values the engine uses for a legacy rule (one reader:
  // services/alertLifecycle/resolve.ts). A monitor-managed rule's effective
  // values resolve per device org at evaluation and are shown on the monitor.
  const { cooldownMinutes, autoResolve } = legacyLifecycleValues(rule, template);

  return {
    id: rule.id,
    orgId: rule.orgId,
    name: rule.name,
    description: overrides.description ?? template?.description ?? null,
    enabled: rule.isActive,
    isActive: rule.isActive,
    severity,
    targets: {
      type: targetType,
      ids: targetIds
    },
    targetType: rule.targetType,
    targetId: rule.targetId,
    conditions: overrides.conditions ?? template?.conditions ?? [],
    cooldownMinutes,
    autoResolve,
    escalationPolicyId: overrides.escalationPolicyId ?? null,
    notificationChannelIds,
    notificationChannels: notificationChannelIds,
    templateId: rule.templateId,
    templateName: template?.name,
    // #5289 — lets the web render a compiled rule read-only.
    managedByMonitorId: rule.managedByMonitorId ?? null,
    // #7206 — built-in system anchor rule (services/monitors/systemManagedRules.ts):
    // never offered for conversion.
    systemManaged: template?.isBuiltIn === true,
    // #7626 — what a built-in rule is about, so the Built-in alerts list can
    // label `policy-violation:<uuid>` / `config-compliance:<id>:<hash>` rows
    // by policy / compliance rule instead of their machine names.
    systemSource: template?.isBuiltIn === true && typeof overrides.source === 'string' ? overrides.source : null,
    systemSubject: template?.isBuiltIn === true
      ? (typeof overrides.policyName === 'string' ? overrides.policyName
        : typeof overrides.configPolicyComplianceRuleName === 'string' ? overrides.configPolicyComplianceRuleName
          : null)
      : null,
    // #5289 — lets the Legacy rules list show a "Converted" badge instead of
    // the Convert action for a rule that already went through conversion.
    convertedToMonitorId: overrides.convertedToMonitorId ?? null,
    createdAt: rule.createdAt,
    updatedAt: overrides.updatedAt ?? rule.createdAt
  };
}

export async function resolveAlertTemplate(params: {
  templateId?: string;
  // Owner of any template CREATED here: org-owned for org rules, partner-owned
  // for partner-wide rules (#2128; alert_templates are already dual-ownership).
  orgId: string | null;
  partnerId?: string | null;
  name?: string;
  description?: string;
  severity?: string;
  conditions?: unknown;
  cooldownMinutes?: number;
  autoResolve?: boolean;
}) {
  const templateName = params.name?.trim() || 'Custom Alert Template';
  const templateSeverity = (params.severity ?? 'medium') as AlertTemplateRow['severity'];
  const templateConditions = params.conditions ?? {};
  const templateCooldownMinutes = params.cooldownMinutes ?? DEFAULT_ALERT_COOLDOWN_MINUTES;
  const templateAutoResolve = params.autoResolve ?? false;

  if (params.templateId) {
    const [existing] = await db
      .select()
      .from(alertTemplates)
      .where(eq(alertTemplates.id, params.templateId))
      .limit(1);

    if (existing) {
      return { template: existing, created: false };
    }

    const [createdTemplate] = await db
      .insert(alertTemplates)
      .values({
        id: params.templateId,
        orgId: params.orgId,
        partnerId: params.partnerId ?? null,
        name: templateName,
        description: params.description,
        conditions: templateConditions,
        severity: templateSeverity,
        titleTemplate: `${templateName} alert`,
        messageTemplate: `Alert triggered for ${templateName}.`,
        autoResolve: templateAutoResolve,
        cooldownMinutes: templateCooldownMinutes,
        isBuiltIn: false
      })
      .returning();

    return { template: createdTemplate, created: true };
  }

  const [createdTemplate] = await db
    .insert(alertTemplates)
    .values({
      orgId: params.orgId,
      partnerId: params.partnerId ?? null,
      name: templateName,
      description: params.description,
      conditions: templateConditions,
      severity: templateSeverity,
      titleTemplate: `${templateName} alert`,
      messageTemplate: `Alert triggered for ${templateName}.`,
      autoResolve: templateAutoResolve,
      cooldownMinutes: templateCooldownMinutes,
      isBuiltIn: false
    })
    .returning();

  return { template: createdTemplate, created: true };
}

/**
 * Guard for the re-activation paths (#2948).
 *
 * `2026-08-08-drop-custom-alert-conditions.sql` deactivates standalone alert
 * rules whose every effective condition is the retired `custom` type — it
 * cannot delete them, because `alerts.rule_id` is a real FK with no
 * `ON DELETE`. Without this check the obvious reaction to a rule that "turned
 * itself off after an upgrade" — flipping it back on via the toggle or a
 * PUT — silently restores the exact pre-fix state: enabled, healthy-looking,
 * permanently unfirable. Neither of those paths sends `conditions`, so the
 * write-boundary check on the payload never sees them.
 *
 * Resolves the rule's EFFECTIVE conditions with the same precedence
 * formatAlertRuleResponse and alertService.getApplicableRules use
 * (`overrides.conditions ?? template.conditions`) and returns an error message
 * when they are retired, or null when re-activation is safe.
 */
export async function retiredConditionReactivationError(rule: {
  templateId: string;
  overrideSettings?: unknown;
}): Promise<string | null> {
  const overrides = getOverrides(rule.overrideSettings);
  let conditions = overrides.conditions;

  if (conditions === undefined || conditions === null) {
    // Read in a SYSTEM context, not the caller's. alert_templates SELECT is
    // `breeze_has_org_access(org_id) OR breeze_has_partner_access(partner_id)
    // OR is_built_in`, and an org token never passes the partner branch — yet
    // an org-owned rule is explicitly allowed to point at a partner-owned
    // template (see the templateDenied check in rules.ts). Reading as the
    // caller would return zero rows for exactly that combination, and a
    // "no conditions found" answer reads as "nothing retired" — the gate would
    // wave through the rule it exists to stop.
    const [template] = await runOutsideDbContext(() =>
      withSystemDbAccessContext(() =>
        db
          .select({ conditions: alertTemplates.conditions })
          .from(alertTemplates)
          .where(eq(alertTemplates.id, rule.templateId))
          .limit(1)
      )
    );

    if (!template) {
      // Fail CLOSED. "I could not determine this rule's conditions" is not
      // evidence that they are safe, and the cost of being wrong is asymmetric:
      // a spurious error on an already-broken rule, versus silently restoring
      // permanent alerting loss.
      return 'This alert rule\'s template could not be read, so its conditions cannot be verified. '
        + 'It cannot be re-enabled until the template is accessible.';
    }

    conditions = template.conditions;
  }

  const error = retiredConditionTypeError(conditions);
  if (!error) return null;

  return `${error} This rule cannot be re-enabled until it is replaced.`;
}
