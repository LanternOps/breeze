import Constants from 'expo-constants';
import * as Notifications from 'expo-notifications';
import * as Device from 'expo-device';
import { Platform } from 'react-native';
import type { EventSubscription } from 'expo-notifications';

import { registerPushToken as apiRegisterPushToken } from './api';

// Configure how notifications are handled when the app is in the foreground.
// SDK 55: shouldShowAlert is deprecated; use shouldShowBanner + shouldShowList.
Notifications.setNotificationHandler({
  handleNotification: async (notification) => ({
    shouldShowBanner: true,
    shouldShowList: true,
    shouldPlaySound: true,
    shouldSetBadge: shouldSetBadgeFor(
      notification.request.content.data as Record<string, unknown> | undefined
    ),
  }),
});

export type PushRegistrationOutcome =
  | { status: 'ok'; token: string }
  | { status: 'unsupported'; reason: string }
  | { status: 'failed'; reason: string };

export async function registerForPushNotifications(): Promise<PushRegistrationOutcome> {
  if (!Device.isDevice) {
    console.log('Push notifications require a physical device');
    return { status: 'unsupported', reason: 'not_physical_device' };
  }

  // Everything from here on is inside one try/catch so the outcome contract is
  // TOTAL: this function resolves to ok/unsupported/failed, never rejects.
  // The permission calls used to run before the try — a throw there became an
  // unhandled rejection in PushRegistrationGate and left the store stuck at
  // 'idle' ("Checking push registration…" forever in Settings). #3143
  let token: string | null = null;
  try {
    const { status: existingStatus } = await Notifications.getPermissionsAsync();
    let finalStatus = existingStatus;

    if (existingStatus !== 'granted') {
      const { status } = await Notifications.requestPermissionsAsync();
      finalStatus = status;
    }

    if (finalStatus !== 'granted') {
      console.log('Push notification permission not granted');
      return { status: 'failed', reason: 'permission_denied' };
    }

    // Native device push token for both platforms: raw APNs token on iOS,
    // raw FCM registration token on Android. Needs NO Expo projectId/account
    // on either platform — Android instead requires google-services.json
    // bundled into the native build (see STORE_SUBMISSION.md). The server
    // routes both natively via services/apns.ts and services/fcm.ts (#3639);
    // the Expo push relay is no longer used by this app on either platform.
    const tokenData = await Notifications.getDevicePushTokenAsync();
    token = String(tokenData.data);

    const platform = Platform.OS as 'ios' | 'android';
    const version = Constants.expoConfig?.version;
    if (typeof version === 'string' && version.length > 0 && version.length <= 50) {
      await apiRegisterPushToken(token, platform, version);
    } else {
      console.warn('Push registered without an app version');
      await apiRegisterPushToken(token, platform);
    }

    console.log('Push token registered');
  } catch (error) {
    console.error('Error getting push token:', error);
    const reason = error instanceof Error ? error.message : 'unknown';
    return { status: 'failed', reason };
  }

  if (Platform.OS === 'android') {
    // Best-effort: the token is already registered with the API at this point,
    // so a channel-setup failure must not reject the promise (pre-#3143 it ran
    // after the catch and did exactly that) nor flip the outcome to 'failed' —
    // pushes still arrive, at worst with default channel presentation.
    try {
      await Notifications.setNotificationChannelAsync('alerts', {
        name: 'Alerts',
        importance: Notifications.AndroidImportance.MAX,
        vibrationPattern: [0, 250, 250, 250],
        lightColor: '#FF231F7C',
        sound: 'default',
      });

      await Notifications.setNotificationChannelAsync('approvals', {
        name: 'Approvals',
        importance: Notifications.AndroidImportance.MAX,
        vibrationPattern: [0, 200, 100, 200],
        lightColor: '#1c8a9e',
        sound: 'default',
      });

      // W10 (#4336).
      await Notifications.setNotificationChannelAsync('tickets', {
        name: 'Tickets',
        importance: Notifications.AndroidImportance.HIGH,
        vibrationPattern: [0, 200],
        lightColor: '#1c8a9e',
        sound: 'default',
      });

      // Wisp W06. DEFAULT, not HIGH: a nudge is a suggestion, never an
      // interruption — the server already applied quiet hours and backoff.
      await Notifications.setNotificationChannelAsync('wisp', {
        name: 'Wisp',
        importance: Notifications.AndroidImportance.DEFAULT,
        vibrationPattern: [0, 150],
        lightColor: '#1c8a9e',
        sound: 'default',
      });

      await Notifications.setNotificationChannelAsync('default', {
        name: 'Default',
        importance: Notifications.AndroidImportance.DEFAULT,
        vibrationPattern: [0, 250],
        lightColor: '#2563eb',
      });
    } catch (err) {
      console.warn('[notifications] Android channel setup failed', err);
    }
  }

  return { status: 'ok', token };
}

/**
 * Re-evaluate push registration when the app returns to the foreground (#3143).
 *
 * iOS does not restart the app when the user flips the notification permission
 * in Settings, and registration otherwise runs once per login — so without
 * this, a user could tap the Settings sheet's Notifications row ("Tap to
 * manage them in Settings"), revoke the permission, come back, and the row
 * (and ApprovalGate's banner logic) would keep claiming pushes are delivered
 * for the rest of the session.
 *
 * Returns the corrected outcome to dispatch, or null when the stored status is
 * still accurate. Only the two permission-driven transitions are handled:
 *   ok --permission revoked--> failed/permission_denied
 *   failed/permission_denied --permission granted--> full re-registration
 * `unsupported` and non-permission failures are resting states a foreground
 * hop cannot change.
 */
export async function reconcilePushRegistration(
  status: 'idle' | 'ok' | 'failed' | 'unsupported',
  reason: string | null
): Promise<PushRegistrationOutcome | null> {
  if (status === 'ok') {
    const { status: perm } = await Notifications.getPermissionsAsync();
    if (perm === 'granted') return null;
    return { status: 'failed', reason: 'permission_denied' };
  }
  if (status === 'failed' && reason === 'permission_denied') {
    const { status: perm } = await Notifications.getPermissionsAsync();
    if (perm !== 'granted') return null;
    return registerForPushNotifications();
  }
  return null;
}

/**
 * Add a listener for incoming notifications while the app is foregrounded
 */
export function addNotificationReceivedListener(
  listener: (notification: Notifications.Notification) => void
): EventSubscription {
  return Notifications.addNotificationReceivedListener(listener);
}

/**
 * Add a listener for when a user taps on a notification
 */
export function addNotificationResponseReceivedListener(
  listener: (response: Notifications.NotificationResponse) => void
): EventSubscription {
  return Notifications.addNotificationResponseReceivedListener(listener);
}

/**
 * Remove a notification subscription
 */
export function removeNotificationSubscription(subscription: EventSubscription): void {
  if (subscription) {
    subscription.remove();
  }
}

/**
 * Schedule a local notification.
 * SDK 55: trigger now requires an explicit `type` field using SchedulableTriggerInputTypes.
 */
export async function scheduleLocalNotification(
  title: string,
  body: string,
  data?: Record<string, unknown>,
  seconds: number = 1
): Promise<string> {
  return await Notifications.scheduleNotificationAsync({
    content: {
      title,
      body,
      data,
      sound: 'default',
    },
    trigger: {
      type: Notifications.SchedulableTriggerInputTypes.TIME_INTERVAL,
      seconds,
    },
  });
}

/**
 * Cancel a scheduled notification
 */
export async function cancelScheduledNotification(notificationId: string): Promise<void> {
  await Notifications.cancelScheduledNotificationAsync(notificationId);
}

/**
 * Cancel all scheduled notifications
 */
export async function cancelAllScheduledNotifications(): Promise<void> {
  await Notifications.cancelAllScheduledNotificationsAsync();
}

/**
 * Get the current badge count
 */
export async function getBadgeCount(): Promise<number> {
  return await Notifications.getBadgeCountAsync();
}

/**
 * Set the badge count
 */
export async function setBadgeCount(count: number): Promise<void> {
  await Notifications.setBadgeCountAsync(count);
}

/**
 * Dismiss all notifications
 */
export async function dismissAllNotifications(): Promise<void> {
  await Notifications.dismissAllNotificationsAsync();
}

/**
 * Get the last notification response (when app was opened from notification)
 */
export async function getLastNotificationResponse(): Promise<Notifications.NotificationResponse | null> {
  return await Notifications.getLastNotificationResponseAsync();
}

/**
 * Parse notification data for alert navigation.
 *
 * Server side (apps/api/src/services/notifications.ts) emits FCM data
 * payloads for `alert.*` events with `alertId`, `severity`, and
 * `eventType` (e.g. `alert.triggered`). It does *not* set a `type` field
 * today, so we recognize alert pushes by `eventType` prefix or the
 * presence of `alertId` alongside any explicit `type: 'alert'` marker
 * (kept for forward compatibility).
 */
export function parseAlertNotification(
  notification: Notifications.Notification | Notifications.NotificationResponse['notification']
): { alertId: string; severity: string } | null {
  const data = notification.request.content.data;
  if (!data) return null;

  const alertId = typeof data.alertId === 'string' ? data.alertId : null;
  if (!alertId) return null;

  const eventType = typeof data.eventType === 'string' ? data.eventType : '';
  const explicitType = data.type === 'alert';
  const isAlertEvent = eventType.startsWith('alert.') || explicitType;
  if (!isAlertEvent) return null;

  return {
    alertId,
    severity: typeof data.severity === 'string' ? data.severity : 'low',
  };
}

export function parseApprovalNotification(
  notification: Notifications.Notification | Notifications.NotificationResponse['notification']
): { approvalId: string } | null {
  const data = notification.request.content.data;
  if (data && data.type === 'approval' && typeof data.approvalId === 'string') {
    return { approvalId: data.approvalId };
  }
  return null;
}

/**
 * W10 (#4336). What a ticket push carries once it has been validated.
 *
 * Deliberately narrower than the wire payload: the server also sends
 * `internalNumber` for the lock-screen body, which nothing on this side routes
 * on. Keeping the parsed shape to the routing-relevant fields means a change to
 * the presentation extras cannot break tap handling.
 */
export interface TicketPushData {
  ticketId: string;
  reason: 'assigned' | 'sla_breached' | 'requester_reply';
  commentId?: string;
  target?: 'response' | 'resolution';
}

/**
 * Pure parser over the notification `data` map.
 *
 * Wire contract: `buildTicketPush` in `apps/api/src/services/expoPush.ts`
 * (shipped in the API half of W07, PR #4281) emits
 * `{ type: 'ticket', ticketId, reason, commentId?, target?, internalNumber? }`.
 *
 * An unrecognised `target` is dropped rather than rejecting the push: the
 * target is a label, and refusing the whole notification would strand the
 * technician on a breach the server already decided to tell them about. A bad
 * `ticketId` or `reason` IS fatal — both feed navigation.
 */
export function parseTicketData(
  data: Record<string, unknown> | null | undefined
): TicketPushData | null {
  if (!data || data.type !== 'ticket') return null;
  if (typeof data.ticketId !== 'string' || data.ticketId.length === 0) return null;
  if (data.reason === 'requester_reply') {
    const reply: TicketPushData = { ticketId: data.ticketId, reason: data.reason };
    if (typeof data.commentId === 'string' && data.commentId.length > 0) reply.commentId = data.commentId;
    return reply;
  }
  if (data.reason !== 'assigned' && data.reason !== 'sla_breached') return null;
  const parsed: TicketPushData = { ticketId: data.ticketId, reason: data.reason };
  if (data.target === 'response' || data.target === 'resolution') parsed.target = data.target;
  return parsed;
}

export function parseTicketNotification(
  notification: Notifications.Notification | Notifications.NotificationResponse['notification']
): TicketPushData | null {
  return parseTicketData(notification.request.content.data as Record<string, unknown> | undefined);
}

/**
 * Wisp W06. What a `wisp_nudge` push carries once validated.
 *
 * `grantId` is required: the thread screen creates its reply session with
 * `wispGrantId`, and the concern routes name the caller's recipient row by
 * grant. `concernId` is null for a digest or brief; `approvalIntentId` is set
 * when the nudge points at an approval card.
 */
export interface WispNudgePushData {
  threadId: string;
  grantId: string;
  concernId: string | null;
  approvalIntentId: string | null;
}

/** `breeze://wisp/thread/:threadId[?concern=:concernId]` (w00 "Nudges (W06)"). */
const WISP_DEEP_LINK = /^breeze:\/\/wisp\/thread\/([^/?#]+)(?:\?(.*))?$/;

function parseWispDeepLink(link: unknown): { threadId: string; concernId: string | null } | null {
  if (typeof link !== 'string') return null;
  const m = WISP_DEEP_LINK.exec(link);
  if (!m) return null;
  try {
    let concernId: string | null = null;
    for (const pair of (m[2] ?? '').split('&')) {
      const [k, v] = pair.split('=');
      if (k === 'concern' && v) concernId = decodeURIComponent(v);
    }
    return { threadId: decodeURIComponent(m[1]), concernId };
  } catch {
    // Malformed percent-encoding: a link we cannot read routes nowhere.
    return null;
  }
}

const nonEmpty = (v: unknown): v is string => typeof v === 'string' && v.length > 0;

/**
 * Pure parser over the notification `data` map.
 *
 * Wire contract: `buildWispNudgePush` in `apps/api/src/services/expoPush.ts`
 * emits `{ type: 'wisp_nudge', threadId, concernId, grantId, deepLink,
 * approvalIntentId? }`. The explicit keys win; `deepLink` is only a fallback
 * for `threadId`/`concernId` and is accepted only in the `breeze://` form.
 * `grantId` never comes from the link — without it the screen cannot load
 * concerns or reply, so the push is refused rather than half-routed.
 */
export function parseWispNudgeData(
  data: Record<string, unknown> | null | undefined
): WispNudgePushData | null {
  if (!data || data.type !== 'wisp_nudge') return null;
  if (!nonEmpty(data.grantId)) return null;
  const fromLink = parseWispDeepLink(data.deepLink);
  let threadId: string | null = null;
  if (nonEmpty(data.threadId)) threadId = data.threadId;
  else if (data.threadId === undefined && fromLink) threadId = fromLink.threadId;
  if (!threadId) return null;
  const concernId = nonEmpty(data.concernId)
    ? data.concernId
    : data.concernId === undefined
      ? (fromLink?.concernId ?? null)
      : null;
  return {
    threadId,
    grantId: data.grantId,
    concernId,
    approvalIntentId: nonEmpty(data.approvalIntentId) ? data.approvalIntentId : null,
  };
}

export function parseWispNudgeNotification(
  notification: Notifications.Notification | Notifications.NotificationResponse['notification']
): WispNudgePushData | null {
  return parseWispNudgeData(notification.request.content.data as Record<string, unknown> | undefined);
}

/**
 * Ticket and Wisp pushes never touch the app badge.
 *
 * `reconcileApprovalNotifications` SETS the badge to the pending-approval
 * count, so the badge means "approvals waiting on you" and nothing else. A
 * ticket or nudge push that bumped it would read as a phantom approval until
 * the next reconcile silently corrected it.
 */
export function shouldSetBadgeFor(data: Record<string, unknown> | null | undefined): boolean {
  return !(data && (data.type === 'ticket' || data.type === 'wisp_nudge'));
}

/** The server sends a date-only `YYYY-MM-DD`; the screen puts it straight into `?date=`. */
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * W06 (#3900). The daily "N unlogged sessions" push.
 *
 * W06 ships only this parser: the listener wiring, quiet hours and the
 * notification category belong to W07.
 *
 * A payload with no usable date returns null rather than defaulting to today —
 * routing to a screen for the wrong day silently shows the technician the wrong
 * sessions to bill, which is worse than a tap that does nothing.
 */
export function parseTimeSuggestionsNotification(
  notification: Notifications.Notification | Notifications.NotificationResponse['notification']
): { date: string } | null {
  const data = notification.request.content.data;
  if (!data || data.type !== 'time_suggestions') return null;
  const date = data.date;
  if (typeof date !== 'string' || !ISO_DATE.test(date)) return null;
  return { date };
}

/**
 * Minimal shape of a delivered notification needed to decide whether to
 * dismiss it. Structural so the pure selector below can be tested without an
 * expo-notifications runtime.
 */
export interface PresentedApprovalNotification {
  request: {
    identifier: string;
    content: { data?: Record<string, unknown> | null };
  };
}

/**
 * Pick the delivered notifications that should be cleared from Notification
 * Center: every approval push whose request is no longer pending.
 *
 * Non-approval notifications (alerts) are never touched — dismissing the whole
 * tray would eat alert banners the technician has not read.
 */
export function staleApprovalNotificationIds(
  presented: readonly PresentedApprovalNotification[],
  pendingApprovalIds: readonly string[]
): string[] {
  const stillPending = new Set(pendingApprovalIds);
  const stale: string[] = [];
  for (const n of presented) {
    const data = n.request.content.data;
    if (!data || data.type !== 'approval' || typeof data.approvalId !== 'string') continue;
    if (stillPending.has(data.approvalId)) continue;
    stale.push(n.request.identifier);
  }
  return stale;
}

/**
 * Clear delivered approval banners for requests that are no longer pending —
 * e.g. approved in the web UI, or denied from another device.
 *
 * Best-effort: a failure here is cosmetic (a stale banner), never a decision
 * correctness problem, so it degrades to a warning rather than surfacing.
 */
export async function reconcileApprovalNotifications(
  pendingApprovalIds: readonly string[]
): Promise<void> {
  try {
    const presented = await Notifications.getPresentedNotificationsAsync();
    const stale = staleApprovalNotificationIds(
      presented as unknown as PresentedApprovalNotification[],
      pendingApprovalIds
    );
    await Promise.all(stale.map((id) => Notifications.dismissNotificationAsync(id)));
    await Notifications.setBadgeCountAsync(pendingApprovalIds.length);
  } catch (err) {
    console.warn('[notifications] approval reconcile failed', err);
  }
}
