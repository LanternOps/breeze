import { and, eq, gt, isNull, ne, notExists, or, sql, type SQL } from 'drizzle-orm';
import { db } from '../db';
import { mobileDevices, refreshTokenFamilies, users } from '../db/schema';
import type { Tx } from './authLifecycle';

/**
 * Which `mobile_devices.device_id` a push registration should land on.
 *
 * Historically `/mobile/notifications/register` keyed every row on
 * `push-<platform>-<sha256(userId:platform:token)[0:48]>` — an id derived
 * entirely server-side from the push token. The phone, meanwhile, sends a
 * per-install UUID on EVERY request as `X-Breeze-Mobile-Device-Id`, and that
 * value (via the signed `mdid` claim) is what `mobileDeviceBlockedMiddleware`
 * looks up. The two id spaces never intersected, so "block this phone" matched
 * nothing and the lockout was inert in production (#2913).
 *
 * The installation id is now the device identity. The push-derived id survives
 * only as the fallback for callers that send no header, and as the key we
 * ADOPT from so already-registered phones are not orphaned into a second row.
 */
export type MobileDeviceIdPlan = {
  /** The `device_id` this caller's row should end up keyed on. */
  deviceId: string;
  /**
   * Existing row (uuid PK) whose `device_id` should be rewritten to
   * {@link deviceId} instead of inserting a fresh row. This is the anti-orphan
   * adoption path: rewriting in place keeps the uuid PK, so notification
   * preferences and every FK that points at it (`push_notifications`,
   * `mobile_sessions`, `authenticator_devices.mobile_device_id`) survive.
   */
  adoptRowId: string | null;
  /**
   * Existing ACTIVE row belonging to a DIFFERENT user that currently occupies
   * {@link deviceId} and must be salted aside before we can key on it. Only
   * possible now that the id is per-install rather than per-(user, token):
   * a second account signing in on the same phone presents the same
   * installation id.
   */
  displaceRowId: string | null;
  /**
   * Set when we declined to key on the installation id and fell back to the
   * legacy push-derived id. The caller's block control stays inert until the
   * conflict clears, so the reason is reported rather than swallowed.
   */
  fallbackReason: 'foreign-blocked-row' | 'unverified-installation-claim' | null;
};

type IncumbentRow = {
  id: string;
  userId: string;
  status: 'active' | 'blocked';
  fcmToken: string | null;
  apnsToken: string | null;
};

/** `device_id` is `varchar(255)`; salting must not overflow it. */
const MAX_DEVICE_ID_LEN = 255;

/**
 * Append a uniquifying suffix, truncating the base so the result still fits
 * `varchar(255)`. Used both to park a blocked row's replacement and to move an
 * incumbent row aside.
 */
export function saltDeviceId(base: string, at: number = Date.now()): string {
  const suffix = `-${at}`;
  const room = MAX_DEVICE_ID_LEN - suffix.length;
  return `${base.slice(0, Math.max(0, room))}${suffix}`;
}

async function loadIncumbent(deviceId: string): Promise<IncumbentRow | null> {
  const [row] = await db
    .select({
      id: mobileDevices.id,
      userId: mobileDevices.userId,
      status: mobileDevices.status,
      fcmToken: mobileDevices.fcmToken,
      apnsToken: mobileDevices.apnsToken
    })
    .from(mobileDevices)
    .where(eq(mobileDevices.deviceId, deviceId))
    .limit(1);
  return (row as IncumbentRow | undefined) ?? null;
}

/**
 * Proof that the caller is physically on the install that owns `incumbent`.
 *
 * The installation id travels in a client-controlled header, so on its own it
 * is a claim, not evidence — anyone who learns another user's id could assert
 * it and push that user's row aside. The APNs/FCM token, by contrast, is
 * minted by the OS per app INSTALL (not per account): a colleague genuinely
 * signing in on the same handset submits the same token the incumbent row
 * already holds, while a forger elsewhere cannot.
 */
function tokenProvesSameInstall(
  incumbent: IncumbentRow,
  platform: 'ios' | 'android',
  token: string
): boolean {
  const held = platform === 'ios' ? incumbent.apnsToken : incumbent.fcmToken;
  return held !== null && held.length > 0 && held === token;
}

/**
 * A row we own that is already blocked must never be reactivated by a
 * re-registration, so the fresh row takes a salted id (pre-existing behaviour,
 * kept as defence-in-depth — `mobileDeviceBlockedMiddleware` is mounted in
 * front of `/mobile/*`, so a blocked phone cannot actually reach this route).
 */
function keyForOwnRow(incumbent: IncumbentRow | null, deviceId: string): string {
  return incumbent?.status === 'blocked' ? saltDeviceId(deviceId) : deviceId;
}

/**
 * Decide which `device_id` a push registration writes, and whether it should
 * adopt or displace an existing row. Pure reads — the caller performs the
 * writes so they stay in the route's audit/response flow.
 */
export async function planMobileDeviceId(params: {
  userId: string;
  /** Normalised `X-Breeze-Mobile-Device-Id`, or null when absent. */
  installationId: string | null;
  /** `push-<platform>-<hash>`, the pre-#2913 key. */
  legacyDeviceId: string;
  platform: 'ios' | 'android';
  /** The push token being registered — doubles as proof of install possession. */
  token: string;
}): Promise<MobileDeviceIdPlan> {
  const { userId, installationId, legacyDeviceId, platform, token } = params;

  const fallbackToLegacy = async (
    reason: MobileDeviceIdPlan['fallbackReason']
  ): Promise<MobileDeviceIdPlan> => {
    const legacyRow = await loadIncumbent(legacyDeviceId);
    return {
      deviceId: keyForOwnRow(legacyRow, legacyDeviceId),
      adoptRowId: null,
      displaceRowId: null,
      fallbackReason: reason
    };
  };

  // No header: a legacy client or a non-mobile caller. Keep the original
  // push-derived keying verbatim — the block check cannot see these rows
  // either way, and changing their key would strand them.
  if (!installationId) {
    return fallbackToLegacy(null);
  }

  const incumbent = await loadIncumbent(installationId);

  if (!incumbent) {
    // First registration under the installation id. If this phone already has
    // a push-derived row, move that row onto the new key rather than leaving
    // it behind as a duplicate entry in the user's device list.
    const legacyRow = await loadIncumbent(legacyDeviceId);
    if (legacyRow && legacyRow.userId === userId && legacyRow.status === 'active') {
      return {
        deviceId: installationId,
        adoptRowId: legacyRow.id,
        displaceRowId: null,
        fallbackReason: null
      };
    }
    return { deviceId: installationId, adoptRowId: null, displaceRowId: null, fallbackReason: null };
  }

  if (incumbent.userId === userId) {
    return {
      deviceId: keyForOwnRow(incumbent, installationId),
      adoptRowId: null,
      displaceRowId: null,
      fallbackReason: null
    };
  }

  // The installation id belongs to another account.
  if (incumbent.status === 'blocked') {
    // Never disturb someone else's revocation — moving it aside would let any
    // account holder clear another user's lost-phone block just by signing in
    // on the device. Fall back to push-derived keying so this caller still
    // receives notifications; their own block control stays inert until the
    // other user's row is gone, which is the safe direction to fail.
    return fallbackToLegacy('foreign-blocked-row');
  }

  if (!tokenProvesSameInstall(incumbent, platform, token)) {
    // Someone asserted another user's installation id without holding that
    // install's push token. Treat it as unproven and leave the foreign row
    // untouched rather than letting a forged header evict it.
    return fallbackToLegacy('unverified-installation-claim');
  }

  // Same handset, different account: the previous user signed out and a
  // colleague signed in. Park the incumbent under a salted id — never reuse its
  // row, which would hand the new user the previous user's quiet hours,
  // severity filters and notification history.
  return {
    deviceId: installationId,
    adoptRowId: null,
    displaceRowId: incumbent.id,
    fallbackReason: null
  };
}

/**
 * Whether the session behind this request is still signed in, held until the
 * request's transaction ends. For the requests that turn push notifications on:
 * after the sign-out of the session they change nothing.
 *
 * The sign-out locks the user's row first (terminalLogout.ts). Whoever comes second
 * therefore waits here: this request then finds the session ended, or the sign-out
 * finds what this request wrote.
 */
export async function holdLiveSession(userId: string, familyId: string | undefined): Promise<boolean> {
  if (!familyId) return false;
  await db.select({ id: users.id }).from(users).where(eq(users.id, userId)).for('key share');
  const [live] = await db
    .select({ familyId: refreshTokenFamilies.familyId })
    .from(refreshTokenFamilies)
    .where(and(
      eq(refreshTokenFamilies.familyId, familyId),
      eq(refreshTokenFamilies.userId, userId),
      isNull(refreshTokenFamilies.revokedAt),
    ))
    .limit(1);
  return live !== undefined;
}

/**
 * Stop push notifications to a phone its user has signed out of: to every row of
 * this user that the installation registered, also one that could not take the
 * installation id as its own (`planMobileDeviceId`).
 *
 * Turns the row's notifications off, which every sender checks, and keeps the
 * push token: it is the proof of a shared handset that lets a colleague who
 * signs in next take over the installation id (`tokenProvesSameInstall`). The
 * next registration on this phone turns notifications on again.
 *
 * Does nothing while another session of this user is live on the phone: a
 * sign-out can arrive late or twice, after the person has signed in again.
 */
export async function stopPushesToSignedOutPhone(
  tx: Pick<Tx, 'select' | 'update'>,
  { userId, installationId, endedFamilyId }: Readonly<{
    userId: string;
    installationId: string;
    endedFamilyId: string;
  }>,
): Promise<void> {
  const otherLiveSession = tx
    .select({ familyId: refreshTokenFamilies.familyId })
    .from(refreshTokenFamilies)
    .where(and(
      eq(refreshTokenFamilies.userId, userId),
      eq(refreshTokenFamilies.mobileDeviceId, installationId),
      ne(refreshTokenFamilies.familyId, endedFamilyId),
      isNull(refreshTokenFamilies.revokedAt),
      gt(refreshTokenFamilies.absoluteExpiresAt, sql`now()`),
    ));
  await tx
    .update(mobileDevices)
    .set({ notificationsEnabled: false, updatedAt: new Date() })
    .where(and(
      eq(mobileDevices.userId, userId),
      or(eq(mobileDevices.deviceId, installationId), eq(mobileDevices.installationId, installationId)),
      notExists(otherLiveSession),
    ));
}

export type UnregisteredMobileDevice = { id: string; deviceId: string };

/**
 * Unregister the caller's mobile-device rows matched by `match`.
 *
 * Active rows are deleted. A blocked row is kept as the block marker — the
 * blocked-device check looks the installation id up in this table, so
 * deleting the row would end the block — and only loses its push tokens, so
 * the phone stops receiving notifications as the user asked. Each statement
 * re-checks `status`, so a row blocked while this runs is kept, never deleted.
 *
 * `match` must already scope to the calling user.
 */
export async function unregisterMobileDevices(match: SQL): Promise<{
  removed: UnregisteredMobileDevice[];
  retainedBlocked: UnregisteredMobileDevice[];
}> {
  const returning = { id: mobileDevices.id, deviceId: mobileDevices.deviceId };

  const removed = await db
    .delete(mobileDevices)
    .where(and(match, eq(mobileDevices.status, 'active')))
    .returning(returning);

  const retainedBlocked = await db
    .update(mobileDevices)
    .set({ fcmToken: null, apnsToken: null, notificationsEnabled: false, updatedAt: new Date() })
    .where(and(match, eq(mobileDevices.status, 'blocked')))
    .returning(returning);

  return { removed, retainedBlocked };
}
