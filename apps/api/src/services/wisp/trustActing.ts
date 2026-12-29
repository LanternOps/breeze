/**
 * Wisp autonomy ladder W03b (#12956; plan D11, "What the canary measures";
 * wave map C10 "Trust report (W03b)") — the two reads the trust report and
 * the canary report share:
 *
 *  - {@link readWispReportGrant}: the grant a report names, only when it is a
 *    grant of the org's own partner that reaches the org (an org-scoped grant
 *    of that org, or a partner-wide grant one of whose revisions lists it).
 *    Anything else reads as absent, and the report throws
 *    {@link WispReportGrantNotFoundError} (the routes answer 404) without
 *    saying whether such a grant exists elsewhere. This is HISTORICAL reach:
 *    a report over a past window still names a grant whose reach later
 *    changed.
 *  - {@link readWispActingLine}: the pilot operation's acting line (one line
 *    of why acting is or is not on): availability for the org, the org's
 *    policy opt-in, the promotion's validity, whether unattended work is
 *    blocked, and the selected grant's level with the term that limits it.
 *    The grant is described there only while it is CURRENT authority in the
 *    org: its current revision's org list intersected with the grantor's
 *    live reach ({@link readWispGrantCurrentReach}).
 *
 * Reads only. Each runs only inside a SYSTEM context: a report's raised read
 * on its own repeatable-read snapshot (`withSystemReadInReadOnlyTransaction`),
 * since grants are partner-axis rows an organization reader cannot see.
 * Anywhere else each throws instead of opening a transaction of its own (a
 * second pooled connection and a second snapshot beside the report's). Every
 * statement is pinned to the org (and the org's partner). Nothing here decides
 * an action: the eligibility function re-reads every term at the decision and
 * the claim.
 */
import { sql } from 'drizzle-orm';
import {
  toAssessmentAutonomyLevel,
  WISP_PILOT_OP_KEY,
  type AssessmentAutonomyLevel,
  type WispActingLineDto,
} from '@breeze/shared';
import { db, getCurrentDbAccessContext } from '../../db';
import type { WispCeilingSnapshot } from '../../db/schema/wisp';
import { resolveEffectiveAgentSystem } from '../aiAgents/effectivePolicy';
import { resolveAssessmentAutonomy } from './assessmentAutonomy';
import { computeLiveHumanTerm, intersectSnapshotWithLive, wispCeilingSnapshotSchema } from './grantAuthority';
import { WISP_BASELINE_AGENT_KIND } from './promotions';

/** The selected grant as the reports read it. */
export interface WispReportGrant {
  id: string;
  status: string;
  /** `expires_at` is later than the database clock. */
  unexpired: boolean;
  /** `wisp_grants.assessment_autonomy`, as stored. */
  live: string;
  /** The current revision's pinned `assessmentAutonomy`; null when absent (= `ask`) or no current revision. */
  revisionMax: string | null;
}

/** The grant a report names is not a grant of the org's partner that reaches the org (the routes answer 404). */
export class WispReportGrantNotFoundError extends Error {
  constructor() {
    super('The selected grant is not one of this organization\'s');
    this.name = 'WispReportGrantNotFoundError';
  }
}

async function rowsOf<T>(statement: ReturnType<typeof sql>): Promise<T[]> {
  return Array.from((await db.execute(statement)) as unknown as Iterable<T>);
}

/** Join the ambient system context; refuse anywhere else (see this file's header). */
function inSystem<T>(fn: () => Promise<T>): Promise<T> {
  if (getCurrentDbAccessContext()?.scope !== 'system') {
    return Promise.reject(new Error('Wisp report grant reads run inside a raised system read on the report snapshot'));
  }
  return fn();
}

/**
 * `grantId` when it is a grant of `orgId`'s partner that reaches `orgId`,
 * else null. "Reaches": an org-scoped grant of this org, or a partner-wide
 * grant any of whose revisions lists the org (so a report over a past window
 * still finds a grant whose reach later changed). Its status is returned, not
 * judged: a paused, revoked or expired grant is still the grant a report
 * describes.
 */
export async function readWispReportGrant(orgId: string, grantId: string): Promise<WispReportGrant | null> {
  return inSystem(async () => {
    const [row] = await rowsOf<{
      id: string;
      status: string;
      unexpired: boolean;
      live: string;
      revision_max: string | null;
    }>(sql`
      SELECT g.id, g.status, (g.expires_at > now()) AS unexpired, g.assessment_autonomy AS live,
             cr.ceiling_snapshot->>'assessmentAutonomy' AS revision_max
        FROM wisp_grants g
        JOIN organizations o ON o.id = ${orgId} AND o.partner_id = g.partner_id
        LEFT JOIN wisp_grant_revisions cr ON cr.id = g.current_revision_id AND cr.grant_id = g.id
       WHERE g.id = ${grantId}
         AND (g.org_id IS NULL OR g.org_id = ${orgId})
         AND EXISTS (
           SELECT 1 FROM wisp_grant_revisions r
            WHERE r.grant_id = g.id
              AND (r.ceiling_snapshot->'orgIds') @> to_jsonb(${orgId}::text)
         )`);
    if (!row) return null;
    return { id: row.id, status: row.status, unexpired: row.unexpired === true, live: row.live, revisionMax: row.revision_max };
  });
}

/**
 * The selected grant when it is CURRENT authority in `orgId`, else null: a
 * grant of the org's partner (an org-scoped grant only for its own org) whose
 * CURRENT revision lists the org AND whose grantor still reaches it now
 * (`computeLiveHumanTerm` ∩ the revision, `intersectSnapshotWithLive`, the
 * live intersection `resolveGrantCeiling` applies). A grant that listed the
 * org only in an older revision, a grantor who lost the org (or was
 * suspended), or a malformed current revision all read as null. The grant's
 * status is returned, not judged (a paused grant still reads, and resolves to
 * `record_only` below).
 */
export async function readWispGrantCurrentReach(orgId: string, grantId: string): Promise<WispReportGrant | null> {
  return inSystem(async () => {
    const [row] = await rowsOf<{
      id: string;
      status: string;
      unexpired: boolean;
      live: string;
      partner_id: string;
      scope_org_id: string | null;
      grantor_user_id: string;
      snapshot: unknown;
    }>(sql`
      SELECT g.id, g.status, (g.expires_at > now()) AS unexpired, g.assessment_autonomy AS live,
             g.partner_id, g.org_id AS scope_org_id, g.grantor_user_id,
             cr.ceiling_snapshot AS snapshot
        FROM wisp_grants g
        JOIN organizations o ON o.id = ${orgId} AND o.partner_id = g.partner_id
        JOIN wisp_grant_revisions cr ON cr.id = g.current_revision_id AND cr.grant_id = g.id
       WHERE g.id = ${grantId}
         AND (g.org_id IS NULL OR g.org_id = ${orgId})`);
    if (!row) return null;
    const parsed = wispCeilingSnapshotSchema.safeParse(row.snapshot);
    if (!parsed.success) return null;
    const snapshot = parsed.data as WispCeilingSnapshot;
    if (!snapshot.orgIds.includes(orgId)) return null;
    const live = await computeLiveHumanTerm(row.grantor_user_id, row.partner_id);
    if (!live.ok) return null;
    const reach = intersectSnapshotWithLive(snapshot, live);
    if (!reach.orgIds.has(orgId)) return null;
    if (row.scope_org_id !== null && row.scope_org_id !== orgId) return null;
    return {
      id: row.id,
      status: row.status,
      unexpired: row.unexpired === true,
      live: row.live,
      revisionMax: snapshot.assessmentAutonomy ?? null,
    };
  });
}

export interface WispActingLineInput {
  /** `wispActingAvailable(orgId)`, read once by the caller (the same value it reports as `actingAvailable`). */
  available: boolean;
  /** The promotion's validity, read in the caller's snapshot. */
  promotionValid: boolean;
  /** Whether unattended work is blocked (`readWispOperationBlocked`), read in the caller's snapshot. */
  blocked: boolean;
  /** The grant the reader selected, already checked to be one of the org's; null for none. */
  grantId: string | null;
}

/**
 * The pilot operation's acting line for `orgId`.
 *
 *  - `policyOptIn`: `wispActAllowed` in the EFFECTIVE policy of the org's
 *    partner baseline triage agent (the agent a promotion is bound to),
 *    merged with the org's own row by `resolveEffectiveAgentSystem` (partner
 *    AND org must opt in). No baseline agent → false.
 *  - `grantLevel` / `limitedBy`: `resolveAssessmentAutonomy` over the
 *    selected grant's live level (a grant that is not active, or has expired
 *    by the database clock, reads as `record_only`, as the live-level reader
 *    does), its current revision's pinned level and the availability term.
 *    `grantLevel` is the resolved level; `limitedBy` the term that holds it
 *    below the grant's live level, or null. `grantId`, `grantLevel` and
 *    `limitedBy` are all null with no grant selected, or when the selected
 *    grant is not current authority in the org
 *    ({@link readWispGrantCurrentReach}): a grant that reached the org only
 *    in an older revision, or whose grantor no longer reaches it, is history,
 *    not the line's grant.
 */
export async function readWispActingLine(orgId: string, input: WispActingLineInput): Promise<WispActingLineDto> {
  return inSystem(async () => {
    const agent = await resolveEffectiveAgentSystem(orgId, WISP_BASELINE_AGENT_KIND);
    const policyOptIn = agent?.effective.actAssets.wispActAllowed === true;

    let grantId: string | null = null;
    let grantLevel: AssessmentAutonomyLevel | null = null;
    let limitedBy: WispActingLineDto['limitedBy'] = null;
    if (input.grantId !== null) {
      const grant = await readWispGrantCurrentReach(orgId, input.grantId);
      if (grant) {
        const live: AssessmentAutonomyLevel = grant.status === 'active' && grant.unexpired
          ? toAssessmentAutonomyLevel(grant.live)
          : 'record_only';
        const resolution = resolveAssessmentAutonomy({
          revisionMax: grant.revisionMax === null ? null : toAssessmentAutonomyLevel(grant.revisionMax),
          live,
          admitted: null,
          opKey: WISP_PILOT_OP_KEY,
          actingAvailable: input.available,
        });
        grantId = grant.id;
        grantLevel = resolution.level;
        limitedBy = resolution.limitedBy;
      }
    }

    return {
      available: input.available,
      policyOptIn,
      promotionValid: input.promotionValid,
      blocked: input.blocked,
      grantId,
      grantLevel,
      limitedBy,
    };
  });
}
