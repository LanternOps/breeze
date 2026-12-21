/**
 * The device groups a user shows on their dashboard, stored at
 * `users.preferences.dashboardGroups`. Written only by
 * `PUT|DELETE /users/me/preferences/dashboard-groups/:groupId`;
 * `PATCH /users/me` drops the key.
 */
import { z } from 'zod';
import { MAX_LIST_COUNTS } from './deviceList';

export const DASHBOARD_GROUPS_PREFERENCE_KEY = 'dashboardGroups' as const;

/**
 * The cap equals the counts request's cap, so one `POST /devices/query/counts`
 * reads every group.
 */
export const MAX_DASHBOARD_GROUPS = MAX_LIST_COUNTS;

export const dashboardGroupsPreferenceSchema = z
  .strictObject({
    v: z.literal(1),
    // `guid`, as the group routes take ids: any 8-4-4-4-12 hex id, which is
    // also the shape `services/userPreferencesSql.ts` keeps on a write.
    groupIds: z.array(z.string().guid()).max(MAX_DASHBOARD_GROUPS),
  })
  .refine(
    (value) => new Set(value.groupIds.map((id) => id.toLowerCase())).size === value.groupIds.length,
    { message: 'Duplicate group id', path: ['groupIds'] },
  );

export type DashboardGroupsPreference = z.infer<typeof dashboardGroupsPreferenceSchema>;
