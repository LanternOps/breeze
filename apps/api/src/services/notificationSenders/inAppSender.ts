/**
 * In-App Notification Sender
 *
 * Creates in-app notifications for users in the organization.
 * These appear in the user's notification center within the application.
 */

import { PERMISSION_GRANTS, type AlertOwnerKind } from '@breeze/shared';
import { captureException } from '../sentry';
import { safeErrorMessage } from '../aiModels/safeDbError';

import { db, withDbTransactionIfHeld } from '../../db';
import { userNotifications, organizationUsers, users, partnerUsers, organizations } from '../../db/schema';
import { eq, and, or, sql } from 'drizzle-orm';
import { toSafeRelativePath } from '@breeze/shared';
import { permissionGrantMatches } from '../permissionMatching';
import { getRolesPermissionGrants } from '../roleInheritance';
import { siteAccessCheck } from '../siteAllowlist';

export type AlertSeverity = 'critical' | 'high' | 'medium' | 'low' | 'info';

export interface InAppNotificationPayload {
  alertId: string;
  alertName: string;
  severity: AlertSeverity;
  message: string;
  orgId: string;
  deviceId?: string | null;
  deviceName?: string;
  subjectName?: string;
  ownerKind?: AlertOwnerKind;
  link?: string;
  /**
   * The site that owns the alert (`alertOwningSiteId`). Without one, members
   * with a site limit get no notice, as they cannot open the alert either.
   */
  siteId?: string | null;
  /** The notice is not about an alert, so the site limit and the role of a member do not apply. */
  notAboutAlert?: true;
}

export interface SendResult {
  success: boolean;
  notificationCount: number;
  error?: string;
}

/**
 * Map alert severity to notification priority
 */
function severityToPriority(severity: AlertSeverity): 'low' | 'normal' | 'high' | 'urgent' {
  switch (severity) {
    case 'critical':
      return 'urgent';
    case 'high':
      return 'high';
    case 'medium':
      return 'normal';
    case 'low':
    case 'info':
    default:
      return 'low';
  }
}

interface OrgMembership {
  userId: string;
  roleId: string | null;
  siteIds: string[] | null;
}

/**
 * The memberships of the members for whom the alert page shows an alert of
 * `siteId`: the role grants `alerts:read` (inherited grants included) and the
 * site limit admits the site. A user can have more than one membership row in an
 * organization, and a session uses one of them, so every row has to allow it.
 *
 * Reads the roles in the DB context of the caller. A role that is not visible
 * there grants nothing.
 */
async function membersWhoCanOpenAlert(
  memberships: OrgMembership[],
  siteId: string | null | undefined,
): Promise<OrgMembership[]> {
  const { resource, action } = PERMISSION_GRANTS.ALERTS_READ;
  const grants = await getRolesPermissionGrants(memberships.flatMap(({ roleId }) => roleId ?? []));
  const refused = new Set(memberships.filter(({ roleId, siteIds }) => {
    const mayRead = roleId !== null
      && (grants.get(roleId) ?? []).some((grant) => permissionGrantMatches(grant, resource, action));
    // `null` in the column is no limit, as in getUserPermissions.
    return !mayRead || !siteAccessCheck(siteIds ?? undefined)(siteId);
  }).map(({ userId }) => userId));
  return memberships.filter(({ userId }) => !refused.has(userId));
}

/**
 * Send in-app notifications to all active users who can access this organization
 * This includes:
 * - Organization users directly assigned to this org, when the alert page
 *   (GET /alerts/:id) would show them the alert: see `membersWhoCanOpenAlert`
 * - Partner users with access to orgs under this partner
 */
export async function sendInAppNotification(payload: InAppNotificationPayload): Promise<SendResult> {
  try {
    // Savepoint: the dispatcher reads success: false and carries on in this same
    // transaction (#11225).
    return await withDbTransactionIfHeld(async (): Promise<SendResult> => {
      // Get org's partner ID to find partner users
      const [org] = await db
        .select({ partnerId: organizations.partnerId })
        .from(organizations)
        .where(eq(organizations.id, payload.orgId))
        .limit(1);

      // Get all active users in the organization
      const orgMembers = await db
        .select({ userId: organizationUsers.userId, roleId: organizationUsers.roleId, siteIds: organizationUsers.siteIds })
        .from(organizationUsers)
        .innerJoin(users, eq(organizationUsers.userId, users.id))
        .where(
          and(
            eq(organizationUsers.orgId, payload.orgId),
            eq(users.status, 'active')
          )
        );

      const orgUserResults = payload.notAboutAlert ? orgMembers
        : await membersWhoCanOpenAlert(orgMembers, payload.siteId);

      // Get partner users with access to this org's partner
      let partnerUserResults: { userId: string }[] = [];
      if (org?.partnerId) {
        partnerUserResults = await db
          .select({ userId: partnerUsers.userId })
          .from(partnerUsers)
          .innerJoin(users, eq(partnerUsers.userId, users.id))
          .where(
            and(
              eq(partnerUsers.partnerId, org.partnerId),
              eq(users.status, 'active'),
              // Include users with full access or selected access that explicitly includes this org.
              or(
                eq(partnerUsers.orgAccess, 'all'),
                and(
                  eq(partnerUsers.orgAccess, 'selected'),
                  sql`${payload.orgId} = ANY(${partnerUsers.orgIds})`
                )
              )
            )
          );
      }

      // Combine and deduplicate user IDs
      const userIdSet = new Set<string>();
      for (const { userId } of orgUserResults) {
        userIdSet.add(userId);
      }
      for (const { userId } of partnerUserResults) {
        userIdSet.add(userId);
      }

      if (userIdSet.size === 0) {
        return {
          success: true,
          notificationCount: 0
        };
      }

      // Build notification link
      // Defense-in-depth: a caller-supplied link must be a safe same-origin
      // relative path, else it collapses to the alert URL (mirrors getSafeNext).
      const link = toSafeRelativePath(payload.link, `/alerts/${payload.alertId}`);

      // Build metadata
      const metadata = {
        alertId: payload.alertId,
        severity: payload.severity,
        deviceId: payload.deviceId,
        deviceName: payload.deviceName,
        subjectName: payload.subjectName,
        ownerKind: payload.ownerKind
      };

      // Create notifications for all users
      const notifications = Array.from(userIdSet).map(userId => ({
        userId,
        orgId: payload.orgId,
        type: 'alert' as const,
        priority: severityToPriority(payload.severity),
        title: payload.alertName,
        message: payload.ownerKind && payload.ownerKind !== 'device' && payload.subjectName
          ? `${payload.subjectName}: ${payload.message}` : payload.message,
        link,
        metadata,
        // Durable backstop for a redelivered alert.triggered. The stable job id
        // on `process-alert` only holds while BullMQ retains the completed job;
        // this is enforced by the partial unique index
        // user_notifications_user_dedupe_key_uq (user_id, dedupe_key), added in
        // 2026-09-04-ai-agent-notifications.sql.
        //
        // PER-USER, not per-alert: the index is keyed on (user_id, dedupe_key),
        // but a key of `alert:<id>` alone would still be wrong the moment this
        // table is read or exported by key — and more importantly it reads as if
        // one alert may notify only one person. Keep the user in the key so the
        // intent is legible at the call site.
        dedupeKey: `alert:${payload.alertId}:${userId}`,
        read: false
      }));

      // Redelivery is expected, not exceptional: collide-and-continue.
      await db.insert(userNotifications).values(notifications).onConflictDoNothing();

      console.log(`[InAppSender] Created ${notifications.length} in-app notifications for alert ${payload.alertId} (${orgUserResults.length} org users, ${partnerUserResults.length} partner users)`);

      return {
        success: true,
        notificationCount: notifications.length
      };
    });
  } catch (error) {
    // Returned to callers and logged: never the failed query's values.
    const errorMessage = error instanceof Error ? safeErrorMessage(error) : 'Unknown error';
    console.error('[InAppSender] Failed to send in-app notification:', errorMessage);
    captureException(error, undefined, { alertId: payload.alertId, orgId: payload.orgId });

    return {
      success: false,
      notificationCount: 0,
      error: errorMessage
    };
  }
}

/**
 * Send in-app notification to specific users
 */
export async function sendInAppNotificationToUsers(
  userIds: string[],
  payload: Omit<InAppNotificationPayload, 'orgId'> & { orgId?: string }
): Promise<SendResult> {
  if (userIds.length === 0) {
    return { success: true, notificationCount: 0 };
  }

  try {
    // Defense-in-depth: a caller-supplied link must be a safe same-origin
    // relative path, else it collapses to the alert URL (mirrors getSafeNext).
    const link = toSafeRelativePath(payload.link, `/alerts/${payload.alertId}`);

    const metadata = {
      alertId: payload.alertId,
      severity: payload.severity,
      deviceId: payload.deviceId,
      deviceName: payload.deviceName,
      subjectName: payload.subjectName,
      ownerKind: payload.ownerKind
    };

    const notifications = userIds.map(userId => ({
      userId,
      orgId: payload.orgId || null,
      type: 'alert' as const,
      priority: severityToPriority(payload.severity),
      title: payload.alertName,
      message: payload.ownerKind && payload.ownerKind !== 'device' && payload.subjectName
        ? `${payload.subjectName}: ${payload.message}` : payload.message,
      link,
      metadata,
      read: false
    }));

    await db.insert(userNotifications).values(notifications);

    return {
      success: true,
      notificationCount: notifications.length
    };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : 'Unknown error';
    console.error('[InAppSender] Failed to send in-app notification:', errorMessage);

    return {
      success: false,
      notificationCount: 0,
      error: errorMessage
    };
  }
}

/**
 * Validate in-app channel configuration
 * In-app channels don't need special config, but may have options
 */
export function validateInAppConfig(config: unknown): { valid: boolean; errors: string[] } {
  // In-app notifications don't require config - they go to all org users by default
  // But we can optionally filter by role or user IDs

  if (config && typeof config === 'object') {
    const c = config as Record<string, unknown>;

    // Optional: specific user IDs
    if (c.userIds && !Array.isArray(c.userIds)) {
      return { valid: false, errors: ['userIds must be an array'] };
    }

    // Optional: role filter
    if (c.roles && !Array.isArray(c.roles)) {
      return { valid: false, errors: ['roles must be an array'] };
    }
  }

  return { valid: true, errors: [] };
}
