import { Hono } from 'hono';
import { db } from '../../db';
import { authMiddleware, requirePermission, requireScope } from '../../middleware/auth';
import { readDeviceAttentionCounts, type DeviceAttentionCounts } from '../../services/deviceAttentionCounts';
import { PERMISSIONS, type UserPermissions } from '../../services/permissions';
import { PG_UUID_REGEX } from '../../utils/uuid';

/**
 * GET /devices/attention-counts?ids=<uuid>,<uuid>,… — the devices list's
 * "Attention" column (#9038), for one page of rows at a time. The counts, their
 * semantics and the tenant narrowing are `readDeviceAttentionCounts`
 * (`services/deviceAttentionCounts.ts`), which the list's CSV export reads too:
 * an id the caller cannot see in the list yields no entry, never an error that
 * would confirm the id exists.
 */
export const attentionCountsRoutes = new Hono();

attentionCountsRoutes.use('*', authMiddleware);

export const MAX_ATTENTION_IDS = 100;

export type { DeviceAttentionCounts };

/** Parse `ids`: comma-separated, trimmed, empties dropped, deduped (first-seen order). */
function parseIds(raw: string | undefined): { ids: string[] } | { error: string } {
  if (raw === undefined) return { error: 'ids query parameter is required' };
  const entries = raw.split(',').map((s) => s.trim()).filter((s) => s.length > 0);
  if (entries.length > MAX_ATTENTION_IDS) {
    return { error: `At most ${MAX_ATTENTION_IDS} ids per request` };
  }
  if (entries.some((id) => !PG_UUID_REGEX.test(id))) {
    return { error: 'ids must be UUIDs' };
  }
  return { ids: [...new Set(entries.map((id) => id.toLowerCase()))] };
}

attentionCountsRoutes.get(
  '/attention-counts',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.DEVICES_READ.resource, PERMISSIONS.DEVICES_READ.action),
  async (c) => {
    const parsed = parseIds(c.req.query('ids'));
    if ('error' in parsed) {
      return c.json({ error: parsed.error }, 400);
    }
    const { ids } = parsed;
    if (ids.length === 0) {
      return c.json({ counts: {} });
    }

    const auth = c.get('auth');
    const permissions = c.get('permissions') as UserPermissions | undefined;
    const counts = await readDeviceAttentionCounts(db, auth, permissions, ids);

    return c.json({ counts });
  },
);
