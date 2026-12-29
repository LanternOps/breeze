/**
 * Where an incident action ran: the device and its site, stored in the
 * action's `result` when the action is written, so who may see the action
 * does not depend on the command row still existing (it is removed by
 * retention, or with its device).
 *
 * A LEAF module (drizzle and the schema only): the containment-result
 * finaliser is itself a leaf and imports it.
 */
import { sql, type SQL } from 'drizzle-orm';
import { incidentActions } from '../db/schema';

/**
 * Keys of `incident_actions.result` only the server writes: outcome writers
 * match rows by `commandId` (and isolation episodes), visibility follows
 * `deviceId`/`siteId`, and `timedOutBy` lets a late agent answer reopen a row.
 */
const SERVER_RESULT_KEYS = new Set(['commandId', 'deviceId', 'siteId', 'isolationId', 'timedOutBy']);

/** A caller-supplied `result` with the server-written keys removed. */
export function withoutServerResultKeys(result: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!result) return result;
  return Object.fromEntries(Object.entries(result).filter(([key]) => !SERVER_RESULT_KEYS.has(key)));
}

/** The placement keys stored in `incident_actions.result`. */
export function actionPlacement(device: { id: string; siteId: string | null }): { deviceId: string; siteId: string | null } {
  return { deviceId: device.id, siteId: device.siteId };
}

/**
 * The new `result` for an outcome write: `next` in full, plus the placement
 * keys already stored on the row. Every other earlier key is dropped, as a
 * whole-value write did before.
 */
export function resultKeepingPlacement(next: Record<string, unknown>): SQL {
  return sql`jsonb_strip_nulls(jsonb_build_object(
    'deviceId', ${incidentActions.result}->'deviceId',
    'siteId', ${incidentActions.result}->'siteId'
  )) || ${JSON.stringify(next)}::jsonb`;
}
