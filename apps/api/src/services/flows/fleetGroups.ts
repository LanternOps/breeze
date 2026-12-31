/**
 * Tool Catalog W06 (#5221, Decision 5) — the definition digest of every
 * DYNAMIC device group a fleet selector names. A fleet pre-approval binds
 * these: whoever edits a dynamic group's filter retargets the step, so a
 * change is `binding_drift`. Static groups are omitted — membership is live by
 * design (disclosed on the approval card). System context with explicit owner
 * predicates.
 *
 * #14682: the groups read are the owner organization's (`scope.orgId`) and the
 * partner's own groups with no organization (`scope.partnerId`). The material
 * is the group's rules only, never its members or admissions, so a device
 * joining or leaving under the same rule needs no new approval. A partner
 * group's digest is the same whichever organization reads it, so the grant
 * (owner `{ null, P }`) and every run (`{ runOrg, P }`) agree.
 */
import { createHash } from 'node:crypto';
import { and, eq, inArray, isNull, or } from 'drizzle-orm';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import { deviceGroups } from '../../db/schema';
import { canonicalizeArguments } from '../actionIntents/canonicalize';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface FleetGroupDefinitionScope {
  orgId: string | null;
  partnerId: string | null;
}

export async function loadDynamicGroupDefinitions(scope: FleetGroupDefinitionScope, groupIds: readonly string[]): Promise<Record<string, string>> {
  const wanted = [...new Set(groupIds.filter((g) => UUID_RE.test(g)))];
  const { orgId, partnerId } = scope;
  if ((!orgId && !partnerId) || wanted.length === 0) return {};
  const owners = [
    orgId ? eq(deviceGroups.orgId, orgId) : undefined,
    partnerId ? and(isNull(deviceGroups.orgId), eq(deviceGroups.partnerId, partnerId)) : undefined,
  ];
  const rows = await runOutsideDbContext(() => withSystemDbAccessContext(
    () => db
      .select({
        id: deviceGroups.id,
        orgId: deviceGroups.orgId,
        partnerId: deviceGroups.partnerId,
        type: deviceGroups.type,
        filterConditions: deviceGroups.filterConditions,
        rules: deviceGroups.rules,
      })
      .from(deviceGroups)
      .where(and(or(...owners), inArray(deviceGroups.id, wanted))),
    'flows.fleetGroups.definitions',
  ));
  const out: Record<string, string> = {};
  for (const r of rows) {
    // The owner again on each row, as the predicate reads it.
    const owned = (orgId && r.orgId === orgId) || (partnerId && r.orgId === null && r.partnerId === partnerId);
    if (!owned || r.type !== 'dynamic') continue;
    const material = canonicalizeArguments({ filterConditions: r.filterConditions ?? null, rules: r.rules ?? null } as Record<string, unknown>);
    out[r.id] = createHash('sha256').update(material).digest('hex');
  }
  return out;
}
