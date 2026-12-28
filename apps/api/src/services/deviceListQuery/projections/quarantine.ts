/**
 * The `quarantine` projection of `POST /devices/query` (feature #13852 W5,
 * #13866): when and why each listed device was quarantined, for the
 * Quarantined Devices page.
 *
 * - `projections.quarantine = { at, reason, agentId }`, read from the listed
 *   device's own row. `at` and `reason` are null unless the device's status is
 *   `quarantined`, so the values match `GET /agents/quarantined`, which lists
 *   only devices in that status (approving a device clears both columns).
 *   `agentId` is the device's agent id whatever its status, so the page's CSV
 *   can write its Agent ID column (#14388).
 * - Sort key `quarantine.at`: devices without a quarantine time sort last in
 *   both directions.
 * - No args, no filter fields (the catalog's `quarantinedAt` field already
 *   filters on the time), no extra read.
 *
 * It reads no table: the lateral only names columns of the `devices` row the
 * list statement already chose, under the list's scope (organizations, the
 * site allowlist, the list's exclusions). It cannot add a device or show
 * another device's values.
 */
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { devices } from '../../../db/schema';
import type { DeviceListProjection } from './index';

/** The alias of the projection's lateral join in the page statement. */
export const QUARANTINE_PROJECTION_ALIAS = 'list_proj_quarantine';

const alias = sql.raw(QUARANTINE_PROJECTION_ALIAS);

const whileQuarantined = (column: typeof devices.quarantinedAt | typeof devices.quarantinedReason) =>
  sql`CASE WHEN ${devices.status} = 'quarantined' THEN ${column} END`;

export const quarantineProjection: DeviceListProjection = {
  name: 'quarantine',
  argsSchema: z.object({}).strict().default({}),
  lateral: () => sql`LEFT JOIN LATERAL (
    SELECT ${whileQuarantined(devices.quarantinedAt)} AS quarantined_at,
           ${whileQuarantined(devices.quarantinedReason)} AS reason
  ) ${alias} ON true`,
  select: {
    // `quarantined_at` is a timestamp without time zone written in UTC, as the
    // other list times (`rows.ts`, `patch.ts`).
    at: sql`to_char(${alias}.quarantined_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`,
    reason: sql`${alias}.reason`,
    agentId: sql`${devices.agentId}`,
  },
  empty: Object.freeze({ at: null, reason: null, agentId: null }),
  sortKeys: {
    'quarantine.at': sql`${alias}.quarantined_at`,
  },
  sortKeyTypes: {
    'quarantine.at': 'timestamp',
  },
};
