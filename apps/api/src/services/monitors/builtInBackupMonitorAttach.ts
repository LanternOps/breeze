/**
 * Built-in backup continuity monitors ride along with backup (#13261).
 *
 * Owner decision 2026-12-04: when a configuration policy gains a `backup`
 * feature link, the partner's built-in backup continuity monitors are attached
 * to that policy's `monitors` link in the same transaction. This is a
 * deliberate exception to the rule that built-in monitors start unattached
 * (2026-09-13), and it applies to backup only. The attachments are ordinary
 * rows: the partner can retune, disable or detach them afterwards.
 *
 * Two callers:
 *  - `addFeatureLink` (configurationPolicy.ts) when a backup link is created,
 *    unless the caller opts out (`skipBuiltInBackupMonitors`, used by policy
 *    copy so a copy reproduces its source);
 *  - `ensureBuiltInMonitorsForPartner` when it provisions the backup defaults
 *    for an existing partner, so every policy that already backs up gets them
 *    once (the version marker keeps this one-time).
 *
 * A partner that deleted the built-ins gets nothing attached: the monitors are
 * looked up by `builtin_key`, never re-created here.
 */
import { and, eq, inArray, isNull, or } from 'drizzle-orm';
import { monitorsInlineSettingsSchema } from '@breeze/shared';
import { db } from '../../db';
import {
  configPolicyFeatureLinks,
  configurationPolicies,
  monitorDefinitions,
  organizations,
} from '../../db/schema';
import { addFeatureLink, listFeatureLinks, updateFeatureLink } from '../configurationPolicy';

type DbTx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Executor = DbTx | typeof db;

/** Keys of the built-in backup continuity defaults, in attach order. */
export const BACKUP_CONTINUITY_BUILTIN_KEYS = ['backup_missed', 'backup_failing'] as const;

/** The partner a policy belongs to: its own partner, or its org's partner. */
async function policyPartnerId(exec: Executor, configPolicyId: string): Promise<string | null> {
  const [row] = await exec
    .select({ partnerId: configurationPolicies.partnerId, orgPartnerId: organizations.partnerId })
    .from(configurationPolicies)
    .leftJoin(organizations, eq(organizations.id, configurationPolicies.orgId))
    .where(eq(configurationPolicies.id, configPolicyId))
    .limit(1);
  return row?.partnerId ?? row?.orgPartnerId ?? null;
}

/** The partner's surviving built-in backup monitors, in `BACKUP_CONTINUITY_BUILTIN_KEYS` order. */
async function builtInBackupMonitorIds(exec: Executor, partnerId: string): Promise<string[]> {
  const rows = await exec
    .select({ id: monitorDefinitions.id, key: monitorDefinitions.builtinKey })
    .from(monitorDefinitions)
    .where(and(
      eq(monitorDefinitions.partnerId, partnerId),
      isNull(monitorDefinitions.orgId),
      inArray(monitorDefinitions.builtinKey, [...BACKUP_CONTINUITY_BUILTIN_KEYS]),
    ));
  return BACKUP_CONTINUITY_BUILTIN_KEYS
    .map((key) => rows.find((r) => r.key === key)?.id)
    .filter((id): id is string => !!id);
}

/**
 * Attach the partner's built-in backup monitors to one policy, appending only
 * the ones not already attached. An existing monitors link keeps its items,
 * their enabled flags and overrides, and its inheritance mode. Returns the
 * monitor ids newly attached (empty when there was nothing to do).
 *
 * `monitorIds` limits the attach to those built-ins (the upgrade path passes
 * the ones it just created); by default every surviving built-in is used.
 */
export async function attachBuiltInBackupMonitorsToPolicy(
  tx: DbTx,
  configPolicyId: string,
  monitorIds?: readonly string[],
): Promise<string[]> {
  const partnerId = await policyPartnerId(tx, configPolicyId);
  if (!partnerId) return [];
  const ids = monitorIds ?? await builtInBackupMonitorIds(tx, partnerId);
  if (ids.length === 0) return [];

  const links = await listFeatureLinks(configPolicyId, tx);
  const link = links.find((l) => l.featureType === 'monitors');
  const settings = monitorsInlineSettingsSchema.parse(link?.inlineSettings ?? { items: [] });
  const existing = new Set(settings.items.map((item) => item.monitorId));
  const missing = ids.filter((id) => !existing.has(id));
  if (missing.length === 0) return [];

  const nextOrder = settings.items.reduce((max, item) => Math.max(max, item.sortOrder ?? 0), -1) + 1;
  const next = monitorsInlineSettingsSchema.parse({
    ...settings,
    items: [
      ...settings.items,
      ...missing.map((monitorId, i) => ({ monitorId, enabled: true, overrides: null, sortOrder: nextOrder + i })),
    ],
  });

  if (link) {
    await updateFeatureLink(link.id, { inlineSettings: next }, configPolicyId, undefined, tx);
  } else {
    const added = await addFeatureLink(configPolicyId, 'monitors', null, next, undefined, tx);
    if (!added) throw new Error(`monitors link for policy ${configPolicyId} changed concurrently`);
  }
  return missing;
}

/**
 * Upgrade path: attach newly provisioned built-in backup monitors to every
 * policy under the partner (partner-wide, or owned by one of its orgs) that
 * already has a backup link. Runs inside the provisioning transaction.
 */
export async function attachBuiltInBackupMonitorsToExistingBackupPolicies(
  tx: DbTx,
  partnerId: string,
  monitorIds: readonly string[],
): Promise<number> {
  if (monitorIds.length === 0) return 0;
  const policies = await tx
    .selectDistinct({ id: configPolicyFeatureLinks.configPolicyId })
    .from(configPolicyFeatureLinks)
    .innerJoin(configurationPolicies, eq(configurationPolicies.id, configPolicyFeatureLinks.configPolicyId))
    .leftJoin(organizations, eq(organizations.id, configurationPolicies.orgId))
    .where(and(
      eq(configPolicyFeatureLinks.featureType, 'backup'),
      or(eq(configurationPolicies.partnerId, partnerId), eq(organizations.partnerId, partnerId)),
    ));
  let attached = 0;
  for (const policy of policies) {
    const added = await attachBuiltInBackupMonitorsToPolicy(tx, policy.id, monitorIds);
    if (added.length > 0) attached += 1;
  }
  return attached;
}
