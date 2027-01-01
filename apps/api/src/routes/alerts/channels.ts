import { Hono } from 'hono';
import { zValidator } from '../../lib/validation';
import { and, eq, sql, desc, inArray, isNull, or, type SQL } from 'drizzle-orm';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import { extractRowCount } from '../../db/rowCount';
import { notificationChannelConfigs, notificationChannels, organizations, partners } from '../../db/schema';
import {
  notificationChannelWithConfigColumns,
  writeNotificationChannelConfig,
  type NotificationChannelWithConfig,
} from '../../services/notificationChannelConfig';
import { captureException } from '../../services/sentry';
import { requireMfa, requirePermission, requireScope, withAuthDbAccessContext, type AuthContext } from '../../middleware/auth';
import { writeRouteAudit } from '../../services/auditEvents';
import {
  canManagePartnerWidePolicies,
  PARTNER_WIDE_WRITE_DENIED_MESSAGE,
} from '../../services/partnerWideAccess';
import { canMutateOrgWideGovernance, SITE_CEILING_WRITE_DENIED_MESSAGE } from '../../services/siteCeilingAccess';
import { deleteNotificationChannel, escalationPoliciesUsingChannel, previewChannelRemovalFromRoutingRules } from '../../services/delivery/routingRuleWrites';
import {
  decryptNotificationChannelConfig,
  encryptNotificationChannelConfig,
  isMaskedIntegrationSecret,
  redactNotificationChannelConfig,
  scrubChannelTestError,
} from '../../services/notificationChannelSecrets';
import {
  getEmailRecipients,
  sendEmailNotification,
  sendPagerDutyNotification,
  sendPushoverNotification,
  sendSmsNotification,
  sendWebhookNotification,
  testWebhook,
  type AlertSeverity,
  type PagerDutyConfig,
  type PushoverConfig,
  type SmsChannelConfig,
  type WebhookConfig
} from '../../services/notificationSenders';
import { applyPartnerPushoverDefaults, readPartnerPushoverDefaults } from '../../services/partnerPushoverDefaults';
import { listChannelsSchema, createChannelSchema, updateChannelSchema } from './schemas';
import {
  getPagination,
  ensureOrgAccess,
  getNotificationChannelWithOrgCheck,
  validateNotificationChannelConfig,
  validatePushoverChannelInheritance,
} from './helpers';
import { hasPermission, PERMISSIONS } from '../../services/permissions';
import { PG_UUID_REGEX } from '../../utils/uuid';
import { webhookOriginChangeWouldRetainAuthorization } from '../../services/credentialOriginBinding';

import { managedOrgRefusal } from '../../services/unassignedPool/protectedOrg';
export const channelsRoutes = new Hono();
const requireAlertRead = requirePermission(PERMISSIONS.ALERTS_READ.resource, PERMISSIONS.ALERTS_READ.action);
const requireAlertWrite = requirePermission(PERMISSIONS.ALERTS_WRITE.resource, PERMISSIONS.ALERTS_WRITE.action);

/**
 * POST /channels/:id/test is registered in SELF_MANAGED_DB_CONTEXT_ROUTES
 * (#1105 / BREEZE-A) — it fires a real outbound notification send that can
 * take up to ~10s, so the auth middleware does NOT wrap this route in the
 * usual request transaction. Reads/writes instead run in short, explicit
 * contexts built from the same fields the middleware would have used
 * (`dbAccessContextFromAuth` mirrors the `buildDbAccessContext` call in
 * auth.ts's dispatch), so RLS visibility is identical to the auto-wrapped
 * path. The wrapper is `withAuthDbAccessContext` (middleware/auth.ts).
 */

function toChannelResponse(channel: NotificationChannelWithConfig) {
  // lastTestedAt, lastTestStatus and lastTestError are carried through via the ...channel spread;
  // updatedAt is intentionally NOT bumped when persisting a test result — running
  // a test is not a user content change, only lastTestedAt is the relevant timestamp.
  // `config` comes from notification_channel_configs (#6379); null only when
  // the DB context does not own the channel, rendered as an empty object so
  // the response shape is stable.
  return {
    ...channel,
    config: redactNotificationChannelConfig(channel.type, channel.config ?? {}),
  };
}

function getRedactedConfigValue(config: unknown, key: string): unknown {
  if (!config || typeof config !== 'object' || Array.isArray(config)) return undefined;
  return (config as Record<string, unknown>)[key];
}

/**
 * Which channels a caller may read: the one rule of the list and of the read by
 * id. No `condition` means that every channel is visible (system scope), `none`
 * that no channel is.
 */
function channelVisibility(
  auth: AuthContext,
  orgId?: string,
): { error: string } | { none: true } | { none: false; condition?: SQL } {
  if (auth.scope === 'organization') {
    if (!auth.orgId) return { error: 'Organization context required' };
    return { none: false, condition: eq(notificationChannels.orgId, auth.orgId) };
  }
  if (auth.scope === 'partner') {
    // This partner's own partner-wide channels (org_id NULL, #2130) apply to
    // every org under the partner, so the per-org view surfaces them as the
    // "All orgs" view does (sweep 2026-09-08 G6-4). Org-scoped callers never
    // take this branch: an org token carries a partnerId too, but must not see
    // partner-wide rows at the app layer (RLS is stricter than the app layer
    // here; never claim parity).
    const partnerWide = auth.partnerId
      ? and(isNull(notificationChannels.orgId), eq(notificationChannels.partnerId, auth.partnerId))
      : undefined;
    let orgOwned: SQL | undefined;
    if (orgId) {
      if (!ensureOrgAccess(orgId, auth)) return { error: 'Access to this organization denied' };
      orgOwned = eq(notificationChannels.orgId, orgId);
    } else if (auth.accessibleOrgIds?.length) {
      orgOwned = inArray(notificationChannels.orgId, auth.accessibleOrgIds);
    }
    const condition = orgOwned && partnerWide ? or(orgOwned, partnerWide) : (orgOwned ?? partnerWide);
    return condition ? { none: false, condition } : { none: true };
  }
  return { none: false, condition: orgId ? eq(notificationChannels.orgId, orgId) : undefined };
}

// GET /alerts/channels - List notification channels
channelsRoutes.get(
  '/channels',
  requireScope('organization', 'partner', 'system'),
  requireAlertRead,
  zValidator('query', listChannelsSchema),
  async (c) => {
    const auth = c.get('auth');
    const query = c.req.valid('query');
    const { page, limit, offset } = getPagination(query);

    const visible = channelVisibility(auth, query.orgId);
    if ('error' in visible) return c.json({ error: visible.error }, 403);
    if (visible.none) {
      return c.json({
        data: [],
        pagination: { page, limit, total: 0 }
      });
    }

    const conditions: SQL[] = visible.condition ? [visible.condition] : [];

    // Additional filters
    if (query.type) {
      conditions.push(eq(notificationChannels.type, query.type));
    }

    if (query.enabled !== undefined) {
      conditions.push(eq(notificationChannels.enabled, query.enabled === 'true'));
    }

    const whereCondition = conditions.length > 0 ? and(...conditions) : undefined;

    // Get total count
    const countResult = await db
      .select({ count: sql<number>`count(*)` })
      .from(notificationChannels)
      .where(whereCondition);
    const total = Number(countResult[0]?.count ?? 0);

    // Get channels
    const channelsList = await db
      .select(notificationChannelWithConfigColumns())
      .from(notificationChannels)
      .leftJoin(notificationChannelConfigs, eq(notificationChannelConfigs.channelId, notificationChannels.id))
      .where(whereCondition)
      .orderBy(desc(notificationChannels.updatedAt), desc(notificationChannels.id))
      .limit(limit)
      .offset(offset);

    return c.json({
      data: channelsList.map(toChannelResponse),
      pagination: { page, limit, total }
    });
  }
);

// GET /alerts/channels/:id - One notification channel, as the list shows it
channelsRoutes.get(
  '/channels/:id',
  requireScope('organization', 'partner', 'system'),
  requireAlertRead,
  async (c) => {
    const visible = channelVisibility(c.get('auth'));
    if ('error' in visible) return c.json({ error: visible.error }, 403);

    const channelId = c.req.param('id') ?? '';
    // A text that is no id names no channel, and Postgres would refuse it.
    const [channel] = visible.none || !PG_UUID_REGEX.test(channelId)
      ? []
      : await db
        .select(notificationChannelWithConfigColumns())
        .from(notificationChannels)
        .leftJoin(notificationChannelConfigs, eq(notificationChannelConfigs.channelId, notificationChannels.id))
        .where(and(eq(notificationChannels.id, channelId), visible.condition))
        .limit(1);
    // One outside the caller's reach answers like one that does not exist.
    if (!channel) return c.json({ error: 'Notification channel not found' }, 404);
    return c.json(toChannelResponse(channel));
  }
);

// POST /alerts/channels - Create notification channel
channelsRoutes.post(
  '/channels',
  requireScope('organization', 'partner', 'system'),
  requireAlertWrite,
  requireMfa(),
  zValidator('json', createChannelSchema),
  async (c) => {
    const auth = c.get('auth');
    if (!canMutateOrgWideGovernance(auth)) {
      return c.json({ error: SITE_CEILING_WRITE_DENIED_MESSAGE }, 403);
    }
    const data = c.req.valid('json');

    // Resolve the ownership axis (#2130): partner-wide creation requires the
    // partner-wide capability; the default path stays org-owned.
    let owner: { orgId: string | null; partnerId: string | null };
    if (data.ownerScope === 'partner') {
      if (!canManagePartnerWidePolicies(auth) || !auth.partnerId) {
        return c.json({ error: PARTNER_WIDE_WRITE_DENIED_MESSAGE }, 403);
      }
      owner = { orgId: null, partnerId: auth.partnerId };
    } else {
      const orgId = data.orgId ?? auth.orgId;
      if (!orgId) {
        return c.json({ error: 'Organization context required' }, 403);
      }
      if (!auth.canAccessOrg(orgId)) {
        return c.json({ error: 'Access to this organization denied' }, 403);
      }
      // Neither Breeze-managed org is a target: canAccessOrg is true for the
      // holding org under system scope, and the Quick Support org is in every
      // partner member's accessible set.
      const managedOrg = await managedOrgRefusal(orgId);
      if (managedOrg) return c.json(managedOrg, 409);
      owner = { orgId, partnerId: null };
    }

    const configErrors = validateNotificationChannelConfig(data.type, data.config);
    if (configErrors.length > 0) {
      return c.json({
        error: `Invalid ${data.type} channel configuration`,
        details: configErrors
      }, 400);
    }

    if (data.type === 'pushover') {
      const inheritanceError = await validatePushoverChannelInheritance(owner, data.config);
      if (inheritanceError) {
        return c.json({
          error: `Invalid ${data.type} channel configuration`,
          details: [inheritanceError]
        }, 400);
      }
    }

    const encryptedConfig = encryptNotificationChannelConfig(data.type, data.config);
    // Channel row and its config row (#6379) commit together.
    const channel = await db.transaction(async (tx) => {
      const [row] = await tx
        .insert(notificationChannels)
        .values({
          orgId: owner.orgId,
          partnerId: owner.partnerId,
          name: data.name,
          type: data.type,
          templates: data.templates ?? {},
          enabled: data.enabled,
          throttleMaxPerWindow: data.throttleMaxPerWindow ?? null,
          throttleWindowSeconds: data.throttleWindowSeconds ?? 3600
        })
        .returning();
      if (!row) return null;
      await writeNotificationChannelConfig(row.id, encryptedConfig, tx);
      return { ...row, config: encryptedConfig as unknown };
    });
    if (!channel) {
      return c.json({ error: 'Failed to create notification channel' }, 500);
    }

    writeRouteAudit(c, {
      orgId: owner.orgId,
      action: 'notification_channel.create',
      resourceType: 'notification_channel',
      resourceId: channel.id,
      resourceName: channel.name,
      details: {
        type: channel.type,
        enabled: channel.enabled,
      },
    });

    return c.json(toChannelResponse(channel), 201);
  }
);

// PUT /alerts/channels/:id - Update notification channel
channelsRoutes.put(
  '/channels/:id',
  requireScope('organization', 'partner', 'system'),
  requireAlertWrite,
  requireMfa(),
  zValidator('json', updateChannelSchema),
  async (c) => {
    const auth = c.get('auth');
    if (!canMutateOrgWideGovernance(auth)) {
      return c.json({ error: SITE_CEILING_WRITE_DENIED_MESSAGE }, 403);
    }
    const channelId = c.req.param('id')!;
    const data = c.req.valid('json');

    if (Object.keys(data).length === 0) {
      return c.json({ error: 'No updates provided' }, 400);
    }

    const channel = await getNotificationChannelWithOrgCheck(channelId, auth);
    if (!channel) {
      return c.json({ error: 'Notification channel not found' }, 404);
    }
    if (channel.orgId) {
      const managedOrg = await managedOrgRefusal(channel.orgId);
      if (managedOrg) return c.json(managedOrg, 409);
    }

    // Partner-wide channels are administrable only with the partner-wide
    // capability (#2130).
    if (channel.orgId === null && !canManagePartnerWidePolicies(auth)) {
      return c.json({ error: PARTNER_WIDE_WRITE_DENIED_MESSAGE }, 403);
    }

    if (data.config !== undefined) {
      // Merging needs the stored config: masked secrets resolve against it. A
      // null here means the notification_channel_configs row is missing
      // (#6379) — refuse rather than silently drop the stored secrets.
      if (channel.config === null || channel.config === undefined) {
        console.error(`[AlertChannels] Channel ${channel.id} has no config row (notification_channel_configs) — config update refused`);
        return c.json({ error: 'Notification channel has no stored configuration' }, 409);
      }
      if (channel.type === 'webhook') {
        const existingConfig = decryptNotificationChannelConfig(channel.type, channel.config);
        if (webhookOriginChangeWouldRetainAuthorization(
          existingConfig,
          data.config,
          isMaskedIntegrationSecret,
        )) {
          return c.json({
            error: 'Webhook authorization and custom headers must be re-entered or explicitly cleared when changing the endpoint origin',
          }, 400);
        }
      }
      const configForValidation = decryptNotificationChannelConfig(
        channel.type,
        encryptNotificationChannelConfig(channel.type, data.config, channel.config)
      );
      const configErrors = validateNotificationChannelConfig(channel.type, configForValidation);
      if (configErrors.length > 0) {
        return c.json({
          error: `Invalid ${channel.type} channel configuration`,
          details: configErrors
        }, 400);
      }

      if (channel.type === 'pushover') {
        const inheritanceError = await validatePushoverChannelInheritance(channel, configForValidation);
        if (inheritanceError) {
          return c.json({
            error: `Invalid ${channel.type} channel configuration`,
            details: [inheritanceError]
          }, 400);
        }
      }
    }

    // Build updates object
    const updates: Record<string, unknown> = { updatedAt: new Date() };

    if (data.name !== undefined) updates.name = data.name;
    const nextConfig = data.config !== undefined
      ? encryptNotificationChannelConfig(channel.type, data.config, channel.config)
      : channel.config;
    if (data.templates !== undefined) updates.templates = data.templates;
    if (data.enabled !== undefined) updates.enabled = data.enabled;
    if (data.throttleMaxPerWindow !== undefined) {
      updates.throttleMaxPerWindow = data.throttleMaxPerWindow;
    }
    if (data.throttleWindowSeconds !== undefined) {
      updates.throttleWindowSeconds = data.throttleWindowSeconds;
    }

    // Channel row and its config row (#6379) commit together.
    const updated = await db.transaction(async (tx) => {
      const [row] = await tx
        .update(notificationChannels)
        .set(updates)
        .where(eq(notificationChannels.id, channelId))
        .returning();
      if (!row) return null;
      if (data.config !== undefined) {
        await writeNotificationChannelConfig(channelId, nextConfig, tx);
      }
      return { ...row, config: nextConfig };
    });
    if (!updated) {
      return c.json({ error: 'Failed to update notification channel' }, 500);
    }

    writeRouteAudit(c, {
      orgId: channel.orgId,
      action: 'notification_channel.update',
      resourceType: 'notification_channel',
      resourceId: updated.id,
      resourceName: updated.name,
      details: {
        updatedFields: Object.keys(data),
      },
    });

    return c.json(toChannelResponse(updated));
  }
);

// GET /alerts/channels/:id/routing-impact - Routing rules a DELETE by this caller would change, and the escalation policies with a step that uses the channel
channelsRoutes.get(
  '/channels/:id/routing-impact',
  requireScope('organization', 'partner', 'system'),
  requireAlertWrite,
  requireMfa(),
  async (c) => {
    const auth = c.get('auth');
    // Same gates as the DELETE it describes: a caller refused the delete
    // (e.g. a site-restricted user) must not read the rule inventory through it.
    if (!canMutateOrgWideGovernance(auth)) {
      return c.json({ error: SITE_CEILING_WRITE_DENIED_MESSAGE }, 403);
    }
    const channelId = c.req.param('id')!;
    const channel = await getNotificationChannelWithOrgCheck(channelId, auth);
    if (!channel) {
      return c.json({ error: 'Notification channel not found' }, 404);
    }
    if (channel.orgId === null && !canManagePartnerWidePolicies(auth)) {
      return c.json({ error: PARTNER_WIDE_WRITE_DENIED_MESSAGE }, 403);
    }
    return c.json({ data: {
      ...await previewChannelRemovalFromRoutingRules(db, channelId, auth),
      // Named only to a person who may read the list of policies, as GET /alerts/policies asks for it.
      escalation: await escalationPoliciesUsingChannel(channel, auth, {
        mayReadPolicies: hasPermission(c.get('permissions'), PERMISSIONS.ALERTS_READ.resource, PERMISSIONS.ALERTS_READ.action),
      }),
    } });
  }
);

// DELETE /alerts/channels/:id - Delete notification channel
channelsRoutes.delete(
  '/channels/:id',
  requireScope('organization', 'partner', 'system'),
  requireAlertWrite,
  requireMfa(),
  async (c) => {
    const auth = c.get('auth');
    if (!canMutateOrgWideGovernance(auth)) {
      return c.json({ error: SITE_CEILING_WRITE_DENIED_MESSAGE }, 403);
    }
    const channelId = c.req.param('id')!;

    const channel = await getNotificationChannelWithOrgCheck(channelId, auth);
    if (!channel) {
      return c.json({ error: 'Notification channel not found' }, 404);
    }

    // Partner-wide channels are administrable only with the partner-wide
    // capability (#2130).
    if (channel.orgId === null && !canManagePartnerWidePolicies(auth)) {
      return c.json({ error: PARTNER_WIDE_WRITE_DENIED_MESSAGE }, 403);
    }

    const routingRuleIds = await deleteNotificationChannel(channel, auth);

    writeRouteAudit(c, {
      orgId: channel.orgId,
      action: 'notification_channel.delete',
      resourceType: 'notification_channel',
      resourceId: channel.id,
      resourceName: channel.name,
      details: { routingRuleIds },
    });

    return c.json({ success: true });
  }
);

// POST /alerts/channels/:id/test - Test notification channel
channelsRoutes.post(
  '/channels/:id/test',
  requireScope('organization', 'partner', 'system'),
  requireAlertWrite,
  requireMfa(),
  async (c) => {
    const auth = c.get('auth');
    if (!canMutateOrgWideGovernance(auth)) {
      return c.json({ error: SITE_CEILING_WRITE_DENIED_MESSAGE }, 403);
    }
    const channelId = c.req.param('id')!;

    // Short, explicit DB context — this route is in SELF_MANAGED_DB_CONTEXT_ROUTES
    // (the outbound send below is not tenant-bounded and can take ~10s), so
    // there is no ambient request transaction to read under (#1105).
    const channel = await withAuthDbAccessContext(auth, () => getNotificationChannelWithOrgCheck(channelId, auth));
    if (!channel) {
      return c.json({ error: 'Notification channel not found' }, 404);
    }

    // Test-send is a mutator in effect: it fires a REAL external notification
    // (Slack/PagerDuty/SMS/...) on the shared destination and overwrites the
    // channel's lastTestedAt/lastTestStatus for every org under the partner —
    // gate partner-wide channels like the sibling PUT/DELETE (#2130 review).
    if (channel.orgId === null && !canManagePartnerWidePolicies(auth)) {
      return c.json({ error: PARTNER_WIDE_WRITE_DENIED_MESSAGE }, 403);
    }

    if (channel.config === null || channel.config === undefined) {
      // Missing notification_channel_configs row (#6379): a data bug, not a
      // misconfigured destination — say so instead of test-sending to nothing.
      console.error(`[AlertChannels] Channel ${channel.id} has no config row (notification_channel_configs) — test send refused`);
      return c.json({ error: 'Notification channel has no stored configuration' }, 409);
    }
    const storedConfig = channel.config;
    const channelConfig = decryptNotificationChannelConfig(channel.type, storedConfig);
    const redactedChannelConfig = redactNotificationChannelConfig(channel.type, storedConfig);

    // Send a real test notification through the selected channel type.
    const testMessage = {
      title: 'Test Alert from Breeze RMM',
      message: `This is a test notification sent to channel "${channel.name}" at ${new Date().toISOString()}`,
      severity: 'info',
      source: 'manual_test'
    };

    const dashboardUrl = process.env.DASHBOARD_URL
      ? `${process.env.DASHBOARD_URL}/alerts/channels`
      : undefined;

    let testResult: { success: boolean; message: string; details?: unknown };

    try {
      switch (channel.type) {
        case 'email': {
          const recipients = getEmailRecipients(storedConfig as Record<string, unknown>);
          if (recipients.length === 0) {
            testResult = {
              success: false,
              message: 'No email recipients configured for this channel'
            };
            break;
          }

          const emailResult = await sendEmailNotification({
            to: recipients,
            alertName: testMessage.title,
            severity: testMessage.severity as AlertSeverity,
            summary: testMessage.message,
            dashboardUrl,
            orgName: 'Breeze'
          });

          testResult = {
            success: emailResult.success,
            message: emailResult.success ? 'Test email sent successfully' : (emailResult.error || 'Failed to send test email'),
            details: { recipients }
          };
          break;
        }

        case 'webhook': {
          const webhookResult = await testWebhook(channelConfig as WebhookConfig);
          testResult = {
            success: webhookResult.success,
            message: webhookResult.success
              ? 'Test webhook sent successfully'
              : (webhookResult.error || 'Failed to send test webhook'),
            details: {
              url: getRedactedConfigValue(redactedChannelConfig, 'url'),
              statusCode: webhookResult.statusCode
            }
          };
          break;
        }

        case 'slack':
        case 'teams': {
          const config = channelConfig as Record<string, unknown>;
          const webhookUrl = typeof config.webhookUrl === 'string' ? config.webhookUrl.trim() : '';
          if (!webhookUrl) {
            testResult = {
              success: false,
              message: `${channel.type} webhookUrl is not configured`
            };
            break;
          }

          const chatResult = await sendWebhookNotification(
            {
              url: webhookUrl,
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              payloadTemplate: '{"text":"[{{severity}}] {{alertName}}: {{summary}}{{dashboardUrl}}"}'
            },
            {
              alertId: `test-${channel.id}`,
              alertName: testMessage.title,
              severity: testMessage.severity,
              summary: testMessage.message,
              // Partner-wide channels (#2130) have no owning org; the test
              // payload's orgId is informational only.
              orgId: channel.orgId ?? channel.partnerId ?? 'partner-wide',
              orgName: 'Breeze',
              triggeredAt: new Date().toISOString(),
              context: { dashboardUrl: dashboardUrl ? ` ${dashboardUrl}` : '' }
            }
          );

          testResult = {
            success: chatResult.success,
            message: chatResult.success
              ? `Test ${channel.type} message sent successfully`
              : (chatResult.error || `Failed to send test ${channel.type} message`),
            details: {
              webhookUrl: getRedactedConfigValue(redactedChannelConfig, 'webhookUrl'),
              statusCode: chatResult.statusCode
            }
          };
          break;
        }

        case 'pagerduty': {
          const pagerDutyResult = await sendPagerDutyNotification(
            channelConfig as PagerDutyConfig,
            {
              alertId: `test-${channel.id}`,
              alertName: testMessage.title,
              severity: testMessage.severity as AlertSeverity,
              summary: testMessage.message,
              // Partner-wide channels (#2130) have no owning org; the test
              // payload's orgId is informational only.
              orgId: channel.orgId ?? channel.partnerId ?? 'partner-wide',
              orgName: 'Breeze',
              triggeredAt: new Date().toISOString(),
              dashboardUrl
            }
          );

          testResult = {
            success: pagerDutyResult.success,
            message: pagerDutyResult.success
              ? 'Test PagerDuty event sent successfully'
              : (pagerDutyResult.error || 'Failed to send test PagerDuty event'),
            details: {
              statusCode: pagerDutyResult.statusCode,
              dedupKey: pagerDutyResult.dedupKey
            }
          };
          break;
        }

        case 'pushover': {
          let cfg = { ...(channelConfig as PushoverConfig) };
          const tokenBlank = !cfg.token || cfg.token.trim().length === 0;
          const userBlank = !cfg.user || cfg.user.trim().length === 0;

          if (tokenBlank || userBlank) {
            // Mirror dispatcher inheritance: pull defaults from the channel's
            // partner.settings.notifications when blank. Org-tier callers do
            // not have partner-read RLS, so we must escape the request DB
            // context and run the lookup under system scope. Otherwise the
            // partner row is silently filtered and inheritance fails open
            // with a misleading "token required" error.
            const inherited = await runOutsideDbContext(() => withSystemDbAccessContext(async () => {
              // Partner-wide channels (#2130) carry the partner directly;
              // org-owned channels derive it from their org.
              let partnerId = channel.partnerId ?? null;
              if (!partnerId && channel.orgId) {
                const [orgRow] = await db
                  .select({ partnerId: organizations.partnerId })
                  .from(organizations)
                  .where(eq(organizations.id, channel.orgId))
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

            // Same inheritance as the dispatcher; opens the sealed partner
            // token and user key (partnerPushoverDefaults.ts).
            cfg = applyPartnerPushoverDefaults(cfg, readPartnerPushoverDefaults(inherited));
          }

          const pushoverResult = await sendPushoverNotification(cfg, {
            alertId: `test-${channel.id}`,
            alertName: testMessage.title,
            severity: testMessage.severity as AlertSeverity,
            summary: testMessage.message,
            // Partner-wide channels (#2130) have no owning org; informational.
            orgId: channel.orgId ?? channel.partnerId ?? 'partner-wide',
            orgName: 'Breeze',
            triggeredAt: new Date().toISOString(),
            dashboardUrl
          });

          testResult = {
            success: pushoverResult.success,
            message: pushoverResult.success
              ? 'Test Pushover notification sent successfully'
              : (pushoverResult.error || 'Failed to send test Pushover notification'),
            details: {
              statusCode: pushoverResult.statusCode,
              request: pushoverResult.request,
              receipt: pushoverResult.receipt
            }
          };
          break;
        }

        case 'sms':
          {
            const smsResult = await sendSmsNotification(
              channelConfig as SmsChannelConfig,
              {
                alertName: testMessage.title,
                severity: 'info',
                summary: testMessage.message,
                dashboardUrl
              }
            );

            testResult = {
              success: smsResult.success,
              message: smsResult.success ? 'Test SMS sent successfully' : (smsResult.error || 'Failed to send test SMS'),
              details: {
                phoneNumbers: (channelConfig as { phoneNumbers?: string[] })?.phoneNumbers,
                sentCount: smsResult.sentCount,
                failedCount: smsResult.failedCount
              }
            };
          }
          break;

        default: {
          // Compile-time exhaustiveness: if a new enum value is added without
          // a case above, TS errors here. Runtime 501 covers the deploy-drift
          // case where the DB enum has a value the code does not handle yet.
          const _exhaustiveCheck: never = channel.type;
          void _exhaustiveCheck;
          const unsupportedType = (channel as { type: string }).type;
          console.error(
            '[Channels] Test endpoint missing handler for channel type',
            { channelId: channel.id, type: unsupportedType }
          );
          writeRouteAudit(c, {
            orgId: channel.orgId,
            action: 'notification_channel.test',
            resourceType: 'notification_channel',
            resourceId: channel.id,
            resourceName: channel.name,
            details: {
              success: false,
              reason: 'unsupported_channel_type',
              type: unsupportedType,
            },
            result: 'failure',
          });
          // NOTE: unsupported channel type returns early; last_test_status is intentionally not persisted here (deploy-drift path, already covered by the audit log).
          return c.json(
            {
              success: false,
              error: `Test endpoint does not support channel type: ${unsupportedType}`
            },
            501
          );
        }
      }
    } catch (error) {
      testResult = {
        success: false,
        message: `Failed to test channel: ${error instanceof Error ? error.message : 'Unknown error'}`
      };
    }

    // Best-effort audit field — a DB hiccup here must not mask a successful
    // (or completed) test send. The HTTP response reflects testResult, not this write.
    // updatedAt is intentionally NOT bumped here; running a test is not a user content change.
    // Own short context (#1105) — the outbound send above ran with no ambient
    // request transaction; this write reopens one just for the persist.
    // Why it failed, not just that it did (#3697). The provider message is
    // already operator-ready ("use our testing email address instead of domains
    // like example.com") but until now it only ever existed in a five-second
    // toast; a reload left the card saying "Failed" with no way to learn what
    // to fix. Scrubbed first: for slack/teams/webhook the destination URL IS
    // the credential, and a provider that quotes it back would otherwise leak
    // it to everyone with alerts:read. Explicitly NULLed on success so a green
    // verdict can never sit next to a stale reason from an earlier run.
    const lastTestError = testResult.success
      ? null
      : scrubChannelTestError(channel.type, channelConfig, testResult.message);

    // The reason reaches the operator TWICE: the persisted card, and the toast
    // fired at test time — and the toast renders `testResult.message`, which
    // until now was the raw provider text. So the card was scrubbed while the
    // toast still showed the destination URL that, for slack/teams/webhook, IS
    // the credential (#3992). Both surfaces render the same scrubbed string
    // from here on. `scrubChannelTestError` returns null only for a non-string
    // or an empty/whitespace-only message — never as a RESULT of scrubbing,
    // since every redaction pass substitutes a non-empty placeholder — but the
    // fallback keeps the toast from going blank when a sender hands us one.
    if (!testResult.success) {
      testResult = {
        ...testResult,
        message: lastTestError ?? 'Test failed — check the channel configuration.',
      };
    }

    try {
      const persistResult = await withAuthDbAccessContext(auth, () =>
        db.update(notificationChannels)
          .set({
            lastTestedAt: new Date(),
            lastTestStatus: testResult.success ? 'success' : 'failed',
            lastTestError,
          })
          .where(eq(notificationChannels.id, channel.id))
      );

      // A zero-row UPDATE does not throw. `channel` was fetched moments ago
      // under this same auth, so matching nothing means the row moved out from
      // under us (a concurrent org move) or a policy divergence. Either way the
      // card silently keeps whatever it showed before — which, now that a
      // verdict is rendered, can be a stale green "Success" sitting under a
      // toast that just said the test failed. That is #3697 one layer down, so
      // it does not get to be silent.
      if (extractRowCount(persistResult) === 0) {
        captureException(
          new Error('Notification channel test outcome matched 0 rows'),
          c,
          { channelId: channel.id, channelType: channel.type }
        );
      }
    } catch (persistError) {
      // Still best-effort: a DB hiccup must not turn a completed outbound send
      // into an error response, and the HTTP body already carries the verdict.
      // But console.error alone made this invisible off-box, and this write now
      // carries the operator-facing REASON rather than just a timestamp — the
      // whole point of the fix is lost without a signal that it did not land.
      console.error('[Channels] Failed to persist test outcome', { channelId: channel.id, persistError });
      captureException(persistError, c, { channelId: channel.id, channelType: channel.type });
    }

    const response = {
      channelId: channel.id,
      channelName: channel.name,
      channelType: channel.type,
      testMessage,
      testResult,
      testedAt: new Date().toISOString(),
      testedBy: auth.user.id
    };

    writeRouteAudit(c, {
      orgId: channel.orgId,
      action: 'notification_channel.test',
      resourceType: 'notification_channel',
      resourceId: channel.id,
      resourceName: channel.name,
      details: {
        success: testResult.success,
      },
      result: testResult.success ? 'success' : 'failure',
    });

    return c.json(response);
  }
);
