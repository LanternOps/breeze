/**
 * #13138 ruling R1: which device groups a series config may name. A
 * partner-wide group (`org_id IS NULL`) of the series' own partner is resolved
 * inside each child's organization at generation, so it does not name one
 * tenant's object; an organization's group does, and stays refused
 * (`assertSeriesConfigOrgAgnostic`).
 */
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { deviceGroups } from '../../db/schema';
import { PG_UUID_REGEX } from '../../utils/uuid';
import type { SeriesTx } from './types';

/**
 * The ids among `ids` that name a partner-wide group of `partnerId`,
 * lower-cased. An unknown id, an organization's group, another partner's group
 * and a malformed id (`legacyFilters` is not schema-checked) are all simply
 * absent from the set. One read; none when `ids` is empty.
 */
export async function readSeriesPartnerGroupIds(
  ids: readonly string[],
  partnerId: string,
  tx: Pick<SeriesTx, 'select'>,
): Promise<Set<string>> {
  const candidates = [...new Set(ids.map((id) => id.toLowerCase()))].filter((id) => PG_UUID_REGEX.test(id));
  if (candidates.length === 0) return new Set();
  const rows = await tx
    .select({ id: deviceGroups.id })
    .from(deviceGroups)
    .where(and(
      inArray(deviceGroups.id, candidates),
      isNull(deviceGroups.orgId),
      eq(deviceGroups.partnerId, partnerId),
    ));
  return new Set(rows.map((row) => row.id.toLowerCase()));
}
