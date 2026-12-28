/**
 * Brain Device Context Service
 *
 * Provides read/write operations for AI memory about devices.
 * Enforces org-scoped data isolation.
 */

import { db, hasDbAccessContext } from '../db';
import { aiToolExecutions, brainDeviceContext, devices } from '../db/schema';
import { eq, and, or, gt, isNull, inArray, desc, count, sql, getTableColumns, type SQL } from 'drizzle-orm';
import type { AuthContext } from '../middleware/auth';
import { deviceIdSiteDenied } from './aiToolsSiteScope';
import {
  NOTE_WRITE_AUTO_MAX_ACTIVE_PER_DEVICE,
  NOTE_WRITE_AUTO_MAX_EXPIRY_DAYS,
  NOTE_WRITE_AUTO_MAX_PER_DEVICE_PER_DAY,
  NOTE_WRITE_AUTO_MAX_PER_SESSION_TOOL,
  NOTE_WRITE_NEEDS_APPROVAL_MESSAGE,
  NOTE_WRITE_UNAVAILABLE_MESSAGE,
} from './aiNoteWrites';
import {
  UNATTENDED_NOTE_ACTIVE_LIMIT_MESSAGE,
  UNATTENDED_NOTE_MAX_ACTIVE_PER_DEVICE,
  UNATTENDED_NOTE_UNAVAILABLE_MESSAGE,
} from './deviceNoteBounds';

export type ContextType = 'issue' | 'quirk' | 'followup' | 'preference';

export interface ContextEntry {
  id: string;
  deviceId: string;
  contextType: ContextType;
  summary: string;
  details: Record<string, unknown> | null;
  createdAt: Date;
  expiresAt: Date | null;
  resolvedAt: Date | null;
}

/** Most notes a device-note reader returns, newest first. */
export const DEVICE_CONTEXT_READ_LIMIT = 100;

/**
 * A device-note reader's result (#11986): the newest notes, and how many more
 * matched the same filters but were left out (all older than the last entry
 * returned). Consumers say so when `olderCount` is above zero, so a run of new
 * notes cannot push older ones out of view unnoticed.
 */
export interface DeviceContextPage {
  entries: ContextEntry[];
  olderCount: number;
}

/**
 * The newest notes matching `conditions` and the number left out. The count is
 * a window over the same WHERE in the same statement, so it can never count a
 * row the list's filters (device, org, active) would not return.
 */
async function readDeviceContextPage(conditions: SQL[]): Promise<DeviceContextPage> {
  const rows = await db
    .select({
      ...getTableColumns(brainDeviceContext),
      matching: sql<number>`count(*) over ()`.mapWith(Number),
    })
    .from(brainDeviceContext)
    .where(and(...conditions))
    .orderBy(desc(brainDeviceContext.createdAt))
    .limit(DEVICE_CONTEXT_READ_LIMIT);

  const entries = rows.map(({ matching: _matching, ...entry }) => entry) as ContextEntry[];
  const matching = rows[0]?.matching ?? 0;
  return { entries, olderCount: Math.max(0, matching - entries.length) };
}

/**
 * Get active context for a device (not resolved, not expired): the newest
 * notes and how many older active notes were left out.
 */
export async function getActiveDeviceContext(
  deviceId: string,
  auth: AuthContext
): Promise<DeviceContextPage> {
  const now = new Date();
  const conditions: SQL[] = [
    eq(brainDeviceContext.deviceId, deviceId),
    isNull(brainDeviceContext.resolvedAt),
    // or() returns undefined only when all args are undefined; isNull() always returns defined SQL
    or(isNull(brainDeviceContext.expiresAt), gt(brainDeviceContext.expiresAt, now))!,
  ];

  const orgCond = auth.orgCondition(brainDeviceContext.orgId);
  if (orgCond) conditions.push(orgCond);

  return readDeviceContextPage(conditions);
}

/**
 * Get all context for a device (including resolved/expired): the newest notes
 * and how many older notes of any status were left out.
 */
export async function getAllDeviceContext(
  deviceId: string,
  auth: AuthContext
): Promise<DeviceContextPage> {
  const conditions: SQL[] = [eq(brainDeviceContext.deviceId, deviceId)];
  const orgCond = auth.orgCondition(brainDeviceContext.orgId);
  if (orgCond) conditions.push(orgCond);

  return readDeviceContextPage(conditions);
}

/**
 * Create a new context entry
 */
export async function createDeviceContext(
  deviceId: string,
  contextType: ContextType,
  summary: string,
  details: Record<string, unknown> | null,
  auth: AuthContext,
  expiresAt?: Date,
  opts?: { cardFree?: boolean; unattended?: boolean }
): Promise<ContextEntry | { error: string }> {
  const conditions: SQL[] = [eq(devices.id, deviceId)];
  const orgCond = auth.orgCondition(devices.orgId);
  if (orgCond) conditions.push(orgCond);

  const [device] = await db.select().from(devices).where(and(...conditions)).limit(1);
  if (!device) return { error: 'Device not found or access denied' };

  if (opts?.cardFree || opts?.unattended) {
    // One locked path for both bounded writes. `cardFree` (chat gate, #11986):
    // past a bound the model is sent back to the card. `unattended` alone (MCP
    // dispatch #12140, flow steps #12161) has no card: past the bound the note is refused with a
    // message that says what to do. Either way the lock key is the id Postgres
    // returned, never the caller's spelling.
    const noCard = !opts.cardFree;
    const unavailable = noCard ? UNATTENDED_NOTE_UNAVAILABLE_MESSAGE : NOTE_WRITE_UNAVAILABLE_MESSAGE;
    // A note the chat gate let through without a card (aiNoteWrites.ts). The
    // gate's device counts ran before this call wrote, so calls running in
    // parallel could all have passed them. Count again here, under a
    // per-device lock held until this transaction commits: the next writer
    // for the device waits, then sees this row. Past a bound nothing is
    // written and the model is told to call again, which shows the card.
    // The lock needs the transaction a DB context opens; without one, refuse.
    // The two refusals below are wiring faults (the gate checked the expiry,
    // and the tool dispatch always holds a context), not a bound: say so,
    // and log them, rather than send the model round to a card that the gate
    // would not show.
    if (!hasDbAccessContext()) {
      console.error('[brainDeviceContext] card-free note reached the handler outside a DB context; not written');
      return { error: unavailable };
    }
    if (!expiresAt || expiresAt.getTime() > Date.now() + NOTE_WRITE_AUTO_MAX_EXPIRY_DAYS * 86_400_000 + 60_000) {
      console.error('[brainDeviceContext] card-free note reached the handler with an expiry past the cap; not written');
      return { error: unavailable };
    }
    // Key the lock on the id as Postgres returned it, not as the caller spelled
    // it: the column reads every case of a uuid as one device, so a raw-text
    // key would give each spelling its own lock and let parallel writes pass
    // the bound once per spelling.
    await db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`brain_device_context:${device.id}`}, 0))`);
    const counts = await countDeviceNotes(device.id);
    if (noCard) {
      // A count that is not a number fails closed, as a fault, not as a full device.
      if (!Number.isFinite(counts.active)) {
        console.error('[brainDeviceContext] unattended note: active-note count was not a number; not written');
        return { error: unavailable };
      }
      if (counts.active >= UNATTENDED_NOTE_MAX_ACTIVE_PER_DEVICE) return { error: UNATTENDED_NOTE_ACTIVE_LIMIT_MESSAGE };
    } else if (!cardFreeNoteFits(counts)) {
      return { error: NOTE_WRITE_NEEDS_APPROVAL_MESSAGE };
    }
  }

  const [entry] = await db
    .insert(brainDeviceContext)
    .values({
      orgId: device.orgId,
      deviceId: device.id,
      contextType,
      summary,
      details,
      expiresAt: expiresAt ?? null,
    })
    .returning();

  return entry as ContextEntry;
}

/**
 * Mark context entry as resolved.
 * Returns whether a row was actually updated.
 */
export async function resolveDeviceContext(
  contextId: string,
  auth: AuthContext
): Promise<{ updated: boolean }> {
  const conditions: SQL[] = [eq(brainDeviceContext.id, contextId)];
  const orgCond = auth.orgCondition(brainDeviceContext.orgId);
  if (orgCond) conditions.push(orgCond);

  // The entry is addressed by CONTEXT id, so org scoping alone lets a
  // device-bound or site-restricted run mutate a sibling device's entry.
  // Resolve the entry's device and check both axes first (#6086). Unrestricted
  // callers take no extra query.
  if (auth.allowedDeviceIds || auth.allowedSiteIds) {
    const [entry] = await db
      .select({ deviceId: brainDeviceContext.deviceId })
      .from(brainDeviceContext)
      .where(and(...conditions))
      .limit(1);
    // Unknown entry → fail closed, same answer as a denied one (no probing).
    if (!entry || await deviceIdSiteDenied(auth, entry.deviceId)) return { updated: false };
  }

  const result = await db
    .update(brainDeviceContext)
    .set({ resolvedAt: new Date() })
    .where(and(...conditions))
    .returning({ id: brainDeviceContext.id });

  return { updated: result.length > 0 };
}

/** A device's active (unresolved, unexpired) notes and notes written in the last 24 h. */
export interface DeviceNoteCounts {
  active: number;
  recent: number;
}

/**
 * Count a device's notes for the card-free bounds, under the ambient context
 * (the caller's RLS). One statement, two filtered counts.
 */
export async function countDeviceNotes(deviceId: string): Promise<DeviceNoteCounts> {
  const now = new Date().toISOString();
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const [row] = await db
    .select({
      active: sql<number>`count(*) filter (where ${brainDeviceContext.resolvedAt} is null and (${brainDeviceContext.expiresAt} is null or ${brainDeviceContext.expiresAt} > ${now}::timestamp))`,
      recent: sql<number>`count(*) filter (where ${brainDeviceContext.createdAt} >= ${since}::timestamp)`,
    })
    .from(brainDeviceContext)
    .where(eq(brainDeviceContext.deviceId, deviceId));
  return { active: Number(row?.active ?? Number.NaN), recent: Number(row?.recent ?? Number.NaN) };
}

/** Whether one more card-free note fits under both device bounds. A count that is not a number does not fit. */
export function cardFreeNoteFits(counts: DeviceNoteCounts): boolean {
  return counts.active < NOTE_WRITE_AUTO_MAX_ACTIVE_PER_DEVICE
    && counts.recent < NOTE_WRITE_AUTO_MAX_PER_DEVICE_PER_DAY;
}

/**
 * The chat gate's read for a card-free note: the org/site/device access check
 * FIRST (the same `verifyDeviceAccess` the tool dispatch runs), and the device
 * counts only for a device the caller can reach. `null` means unreachable: no
 * count ran, so whether a card appears says nothing about the device's notes.
 * Runs under the ambient context (the caller's RLS).
 */
export async function readCardFreeNoteBudget(deviceId: string, auth: AuthContext): Promise<DeviceNoteCounts | null> {
  // Imported at call time: aiTools reaches this module through aiToolsDevice.
  const { verifyDeviceAccess } = await import('./aiTools');
  const access = await verifyDeviceAccess(deviceId, auth);
  if ('error' in access) return null;
  return countDeviceNotes(deviceId);
}

/**
 * Card-free notes this chat session has already written, for the
 * per-conversation bound: its `set_device_context` ledger rows that ran with
 * no recorded approver. A row approved on a card carries `approved_by`
 * (the chat decision, services/approvals/chatToolApproval.ts); a pending or refused one never ran. Counted
 * conservatively: a row with no recorded approver that ran by another route
 * (a mobile approval, an approved plan step) counts too, which only reaches
 * the bound early. Runs under the ambient context; the table's RLS follows
 * the session's org.
 */
export async function countSessionCardFreeNotes(sessionId: string): Promise<number> {
  const [row] = await db
    .select({ n: count() })
    .from(aiToolExecutions)
    .where(and(
      eq(aiToolExecutions.sessionId, sessionId),
      eq(aiToolExecutions.toolName, NOTE_WRITE_AUTO_MAX_PER_SESSION_TOOL),
      isNull(aiToolExecutions.approvedBy),
      inArray(aiToolExecutions.status, ['executing', 'completed', 'failed']),
    ));
  return Number(row?.n ?? Number.NaN);
}
