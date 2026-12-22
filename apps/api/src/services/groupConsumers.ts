/**
 * What runs on a device group (#13824, contract C7): the configuration-policy
 * assignments that target it, the standalone automations whose stored target
 * names it, and the flows whose live publication names it. A save that moves
 * a group into or out of review lists them, so the person confirming the
 * change sees what it affects.
 *
 * Reads run in the caller's DB access context (the tenant boundary). On top
 * of it, a consumer is named only when the caller could read it through that
 * consumer's own API (`consumerReadable`); every other consumer is counted by
 * kind and never named. A stored document names a group by its id; the id is
 * a uuid, so a text match on it finds exactly the documents that name it.
 */
import { sql } from 'drizzle-orm';
import type { GroupConsumer } from '@breeze/shared';
import { flowsEnabled } from '../config/env';
import { db } from '../db';
import type { AuthContext } from '../middleware/auth';
import { canAccessAutomation } from './automationAccess';
import { readablePolicyIds } from './configPolicyReadable';
import { PERMISSIONS, hasPermission, type UserPermissions } from './permissions';

export type GroupConsumerKind = GroupConsumer['kind'];

/** Who asks for the list, to decide which consumers it may read. */
export interface ConsumerReader {
  auth: AuthContext;
  /** The caller's permissions as the routes resolve them; none: no consumer is named. */
  permissions: () => Promise<UserPermissions | null | undefined>;
}

export interface GroupConsumerList {
  /** The first `limit` consumers the caller may read, by kind, then name. */
  consumers: GroupConsumer[];
  /** Every consumer, read or not. */
  total: number;
  /** Consumers the caller may not read, by kind; kinds with none are absent. */
  hidden: Partial<Record<GroupConsumerKind, number>>;
}

type ConsumerRow = {
  kind: GroupConsumerKind;
  id: string;
  name: string;
  org_id: string | null;
  partner_id: string | null;
};

/**
 * Whether the caller could read each consumer through its own API:
 * - a configuration policy (`/configuration-policies`): `devices:read`, and the
 *   policy read rule (`policyReadCondition`, through `readablePolicyIds`);
 * - an automation (`/automations`): `automations:read` and the automation's
 *   owner (`canAccessAutomation`). For a site-restricted caller the
 *   automations API also resolves the automation's targets against its sites;
 *   the save does not run that resolution, so it names none to such a caller;
 * - a flow (`/flows`): `automations:read` with flows switched on; its reach is
 *   the caller's RLS context, as `getFlow`'s, plus the org check on an
 *   org-owned flow.
 */
async function consumerReadable(rows: readonly ConsumerRow[], reader: ConsumerReader | undefined): Promise<(row: ConsumerRow) => boolean> {
  const permissions = reader ? await reader.permissions() : null;
  if (!reader || !permissions) return () => false;
  const { auth } = reader;
  const readsPolicies = hasPermission(permissions, PERMISSIONS.DEVICES_READ.resource, PERMISSIONS.DEVICES_READ.action);
  const readsAutomations = hasPermission(permissions, PERMISSIONS.AUTOMATIONS_READ.resource, PERMISSIONS.AUTOMATIONS_READ.action);
  const policyIds = readsPolicies ? rows.filter((row) => row.kind === 'policy_assignment').map((row) => row.id) : [];
  const readablePolicies = new Set(policyIds.length > 0 ? await readablePolicyIds(auth, policyIds) : []);
  const siteRestricted = permissions.allowedSiteIds !== undefined;
  const flowsOn = flowsEnabled();
  return (row) => {
    switch (row.kind) {
      case 'policy_assignment':
        return readablePolicies.has(row.id);
      case 'automation':
        return readsAutomations && !siteRestricted && canAccessAutomation(auth, { orgId: row.org_id, partnerId: row.partner_id });
      case 'flow':
        return readsAutomations && flowsOn && (row.org_id === null || auth.canAccessOrg(row.org_id));
      default:
        return false;
    }
  };
}

/** The group's consumers the caller may read (the first `limit`), how many there are, and how many of each kind it may not read. */
export async function listGroupExecutionConsumers(
  groupId: string,
  reader: ConsumerReader | undefined,
  limit = 50,
): Promise<GroupConsumerList> {
  const needle = `%${groupId.toLowerCase()}%`;
  const rows = Array.from(await db.execute<ConsumerRow>(sql`
    WITH consumers AS (
      SELECT DISTINCT 'policy_assignment'::text AS kind, cp.id, cp.name, cp.org_id, cp.partner_id
        FROM config_policy_assignments a
        JOIN configuration_policies cp ON cp.id = a.config_policy_id
       WHERE a.level = 'device_group' AND a.target_id = ${groupId}::uuid
      UNION ALL
      SELECT 'automation', au.id, au.name, au.org_id, au.partner_id
        FROM automations au
       WHERE au.retired_at IS NULL
         AND (lower(au.conditions::text) LIKE ${needle} OR lower(au.actions::text) LIKE ${needle} OR lower(au.trigger::text) LIKE ${needle})
      UNION ALL
      SELECT 'flow', f.id, f.name, f.org_id, f.partner_id
        FROM flows f
        JOIN flow_versions v ON v.flow_id = f.id AND v.publication_seq = f.enabled_publication_seq
       WHERE lower(v.definition::text) LIKE ${needle}
    )
    SELECT kind, id, name, org_id, partner_id FROM consumers ORDER BY kind, name, id
  `));
  const readable = await consumerReadable(rows, reader);
  const consumers: GroupConsumer[] = [];
  const hidden: Partial<Record<GroupConsumerKind, number>> = {};
  for (const row of rows) {
    if (!readable(row)) {
      hidden[row.kind] = (hidden[row.kind] ?? 0) + 1;
      continue;
    }
    if (consumers.length < limit) consumers.push({ kind: row.kind, id: row.id, name: row.name, orgId: row.org_id });
  }
  return { consumers, total: rows.length, hidden };
}
