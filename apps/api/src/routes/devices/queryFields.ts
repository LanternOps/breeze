/**
 * `GET /devices/query/fields` (feature #15690): which families of device facts
 * the caller may use in device lists and in device groups on this server, and
 * the limits a list request keeps to (`DeviceFactsAnswer`). No parameters.
 *
 * A family is in the answer when this server can filter by it
 * (`services/deviceFacts/ready`) and the caller holds the family's own
 * permission. Group use and the wide limits open one release later
 * (`services/deviceFacts/open.ts`), when every server of an updating
 * installation knows the facts.
 *
 * | Case | Status |
 * |---|---|
 * | ok | 200 |
 * | not signed in | 401 |
 * | without `devices:read` | 403 |
 *
 * The same scope and permission as `POST /devices/query`. Mounted in
 * `routes/devices/index.ts` before core routes, like `query.ts`.
 */
import { Hono } from 'hono';
import {
  DEVICE_FACT_FAMILIES,
  DEVICE_FACTS,
  DEVICE_LIST_EXPORT_MAX_PROJECTION_COLUMNS,
  DEVICE_LIST_NARROW_EXPORT_MAX_PROJECTION_COLUMNS,
  DEVICE_LIST_NARROW_MAX_PROJECTIONS,
  DEVICE_LIST_PROJECTION_SORT_KEYS,
  MAX_PROJECTIONS,
  type DeviceFactFamily,
  type DeviceFactsAnswer,
} from '@breeze/shared';
import { authMiddleware, requirePermission, requireScope } from '../../middleware/auth';
import { DEVICE_FACTS_GROUP_USE, DEVICE_FACTS_WIDE_LIMITS } from '../../services/deviceFacts/open';
import { DEVICE_FACTS_READY } from '../../services/deviceFacts/ready';
import { mayUseFactFamily } from '../../services/deviceListQuery/factPermissions';
import { DEVICE_LIST_PROJECTIONS } from '../../services/deviceListQuery/projections';
import { PERMISSIONS, type UserPermissions } from '../../services/permissions';

/**
 * Whether class `all` takes every sort key of the family's projection, those of
 * its page fields too: the web allows them all once `classAllSort` is true.
 * Class `all` needs a key's type (`buildClassUnionOrder`).
 */
function classAllTakesSortKeysOf(family: DeviceFactFamily): boolean {
  const { projection: name } = DEVICE_FACTS[family];
  const projection = DEVICE_LIST_PROJECTIONS[name];
  return DEVICE_LIST_PROJECTION_SORT_KEYS
    .filter((key) => key.startsWith(`${name}.`))
    .every((key) => projection?.sortKeyTypes?.[key] !== undefined
      && (projection.sortKeys?.[key] ?? projection.candidateSortKeys?.[key]) !== undefined);
}

function deviceFactsAnswer(permissions: UserPermissions | undefined): DeviceFactsAnswer {
  const offered = DEVICE_FACT_FAMILIES.filter((family) => DEVICE_FACTS_READY[family] && mayUseFactFamily(DEVICE_FACTS[family], permissions));
  return {
    families: Object.fromEntries(offered.map((family) => [family, { list: true, group: DEVICE_FACTS_GROUP_USE && DEVICE_FACTS[family].groupUse }])),
    searchAlso: [],
    limits: DEVICE_FACTS_WIDE_LIMITS
      ? {
        projections: MAX_PROJECTIONS,
        exportProjectionColumns: DEVICE_LIST_EXPORT_MAX_PROJECTION_COLUMNS,
        classAllSort: offered.every(classAllTakesSortKeysOf),
      }
      : {
        projections: DEVICE_LIST_NARROW_MAX_PROJECTIONS,
        exportProjectionColumns: DEVICE_LIST_NARROW_EXPORT_MAX_PROJECTION_COLUMNS,
        classAllSort: false,
      },
  };
}

export const deviceQueryFieldsRoutes = new Hono();

deviceQueryFieldsRoutes.use('*', authMiddleware);

deviceQueryFieldsRoutes.get(
  '/query/fields',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.DEVICES_READ.resource, PERMISSIONS.DEVICES_READ.action),
  (c) => c.json(deviceFactsAnswer(c.get('permissions') as UserPermissions | undefined)),
);
