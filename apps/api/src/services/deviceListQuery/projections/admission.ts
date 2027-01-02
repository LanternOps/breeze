/**
 * The `admission` projection of `POST /devices/query` (feature #13852 W3a5,
 * #14079): each device's place in the review list of one reviewed device group
 * (#13824), for the Devices list's Admission column and admission filter.
 *
 * Args `{ groupId }`. `projections.admission = { state, decidedBy, decidedAt,
 * ruleMatches, groupRevision }`, the values `GET /groups/:id/admissions` gives
 * the device (`services/groupAdmissions.ts`, `admissionStateOf`); a device not
 * in the list has `state: null` and nothing else. Filter field
 * `admission.state` (equals, in). No sort key.
 *
 * **Who reads it.** The caller who may read that review list, by the same
 * check (`resolveAdmissionGroup`, then `isReviewableGroup`), made in the
 * request's reference read (`resolveArgs`). For anyone else, and for an id that
 * names no group, every device has no state, the filter matches nothing and the
 * answer is the same whatever the reason. Until the args are resolved the
 * projection compiles to that same "no state".
 *
 * **The rule.** A member the rule added matches it by construction. Only a
 * pinned or hand-added member is compared with the stored rule, compiled into
 * the statement with the scope the group's evaluation uses (its owner's
 * organizations, its site, managed devices).
 *
 * The state follows from fields the device reports (they are what makes a group
 * reviewed), so the targets endpoint names the rule's fields in place of
 * `admission.state` (`review`, `../targets.ts`).
 */
import { sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import { GROUP_ADMISSION_STATES, type DeviceListAdmissionProjection, type DeviceListAdmissionProjectionArgs } from '@breeze/shared';
import { deviceGroupAdmissions, deviceGroupMemberships, devices, organizations, users } from '../../../db/schema';
import { parseGroupFilterShape } from '../../deviceGroupFilterShape';
import { buildGroupSQL, FilterValueError } from '../../filterEngine';
import { resolveAdmissionGroup } from '../../groupAdmissionAccess';
import { isReviewableGroup, type AdmissionGroup } from '../../groupAdmissions';
import type { DeviceListProjection, DeviceListReview } from './index';

/** The alias of the projection's lateral join in the page statement. */
export const ADMISSION_PROJECTION_ALIAS = 'list_proj_admission';
export const ADMISSION_STATE_FIELD = 'admission.state';

const argsSchema = z.object({ groupId: z.string().guid() }).strict();

/** The args once resolved: the group the caller reviews, or null when it has no review list here. */
interface AdmissionArgs extends DeviceListAdmissionProjectionArgs {
  review?: { group: AdmissionGroup; revision: number } | null;
}
const parsed = (args: unknown): AdmissionArgs => args as AdmissionArgs;

/**
 * The stored rule as one condition on `devices`, as the group's evaluation
 * matches a device of its owner. FALSE when the rule cannot be read: pinned and
 * hand-added members then show as not matching it, as in the review list.
 */
function ruleCondition(group: AdmissionGroup): SQL {
  if (group.type !== 'dynamic' || !group.filterConditions) return sql`FALSE`;
  const shape = parseGroupFilterShape(group.filterConditions);
  let rule: SQL | null = null;
  if (shape.ok) {
    try {
      rule = buildGroupSQL(shape.filter, { machineSoftwareOnly: true }) as SQL;
    } catch (error) {
      if (!(error instanceof FilterValueError)) throw error;
    }
  }
  if (!rule) {
    console.warn('[devices] a reviewed group\'s stored rule could not be read for the admission projection', { groupId: group.id });
    return sql`FALSE`;
  }
  const owner = group.orgId !== null
    ? sql`${devices.orgId} = ${group.orgId}::uuid`
    : sql`EXISTS (SELECT 1 FROM ${organizations} o WHERE o.id = ${devices.orgId} AND o.partner_id = ${group.partnerId}::uuid)`;
  const site = group.siteId !== null ? sql` AND ${devices.siteId} = ${group.siteId}::uuid` : sql``;
  return sql`coalesce(${owner}${site} AND ${devices.isEphemeral} = false AND (${rule}), false)`;
}

/**
 * One row for the outer device: its membership and decision in the group and
 * the state they give (the truth table of `admissionStateOf`). A removed device
 * has neither here, as the review list leaves it out.
 */
function admissionRow(group: AdmissionGroup): SQL {
  const groupId = sql`${group.id}::uuid`;
  return sql`SELECT
      CASE
        WHEN r.decision = 'dismissed' THEN 'dismissed'
        WHEN r.decision = 'admitted' THEN CASE WHEN NOT r.kept AND NOT r.rule_matches THEN 'removal_proposed' ELSE 'admitted' END
        WHEN NOT r.is_member THEN NULL
        WHEN r.rule_matches THEN 'proposed'
        ELSE 'pinned_unmatched'
      END AS state,
      r.rule_matches, r.decided_by, r.decided_at
    FROM (
      SELECT m.device_id IS NOT NULL AS is_member,
             CASE
               WHEN m.device_id IS NULL THEN false
               WHEN m.added_by::text = 'dynamic_rule' AND NOT m.is_pinned THEN true
               ELSE ${ruleCondition(group)}
             END AS rule_matches,
             a.state::text AS decision, a.kept_at IS NOT NULL AS kept, a.decided_by, a.decided_at
        FROM (SELECT 1) AS one
        LEFT JOIN ${deviceGroupMemberships} m
          ON m.group_id = ${groupId} AND m.device_id = ${devices.id} AND ${devices.status} <> 'decommissioned'
        LEFT JOIN ${deviceGroupAdmissions} a
          ON a.group_id = ${groupId} AND a.device_id = ${devices.id} AND ${devices.status} <> 'decommissioned'
    ) r`;
}

/** The device's state as one text value, NULL when it has none. */
function stateValue({ review }: AdmissionArgs): SQL {
  return review ? sql`(SELECT s.state FROM (${admissionRow(review.group)}) s)` : sql`NULL::text`;
}

const STATES: ReadonlySet<string> = new Set(GROUP_ADMISSION_STATES);

function stateText(value: unknown): string {
  if (typeof value !== 'string' || !STATES.has(value)) {
    throw new FilterValueError(`${ADMISSION_STATE_FIELD} takes ${GROUP_ADMISSION_STATES.join(', ')}`);
  }
  return value;
}

function compileState(operator: string, value: unknown, args: AdmissionArgs): SQL {
  let states: string[];
  if (operator === 'equals') {
    states = [stateText(value)];
  } else if (operator === 'in') {
    if (!Array.isArray(value) || value.length === 0) throw new FilterValueError(`${ADMISSION_STATE_FIELD} in takes a list of states`);
    states = [...new Set(value.map(stateText))];
  } else {
    throw new FilterValueError(`${ADMISSION_STATE_FIELD} does not take the ${operator} operator`);
  }
  // Two index lookups per device, whatever the group's size. The group's rows
  // are not collected first (`id IN (SELECT …)`): on tables with no statistics
  // yet the planner estimates them at one and joins them in a nested loop.
  return args.review
    ? sql`coalesce(${stateValue(args)} IN (${sql.join(states.map((state) => sql`${state}`), sql`, `)}), false)`
    : sql`FALSE`;
}

const alias = sql.raw(ADMISSION_PROJECTION_ALIAS);

function lateral(args: AdmissionArgs): SQL {
  const { review } = args;
  if (!review) {
    return sql`LEFT JOIN LATERAL (
      SELECT NULL::text AS state, false AS rule_matches, NULL::jsonb AS decided_by, NULL::text AS decided_at, NULL::int AS group_revision
    ) ${alias} ON true`;
  }
  // Who decided is shown for a decision, never for a device still waiting for one.
  return sql`LEFT JOIN LATERAL (
    SELECT s.state,
           s.rule_matches,
           CASE WHEN s.decided_by IS NOT NULL
             THEN jsonb_build_object('id', s.decided_by, 'name', coalesce((SELECT u.name FROM ${users} u WHERE u.id = s.decided_by), ''))
           END AS decided_by,
           to_char(s.decided_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS decided_at,
           CASE WHEN s.state IS NOT NULL THEN ${review.revision}::int END AS group_revision
      FROM (${admissionRow(review.group)}) s
  ) ${alias} ON true`;
}

const EMPTY: DeviceListAdmissionProjection = { state: null, decidedBy: null, decidedAt: null, ruleMatches: false, groupRevision: null };

export const admissionProjection: DeviceListProjection = {
  name: 'admission',
  argsSchema,
  lateral: (args) => lateral(parsed(args)),
  select: {
    state: sql`${alias}.state`,
    decidedBy: sql`${alias}.decided_by`,
    decidedAt: sql`${alias}.decided_at`,
    ruleMatches: sql`${alias}.rule_matches`,
    groupRevision: sql`${alias}.group_revision`,
  },
  empty: Object.freeze({ ...EMPTY }),
  filterFields: {
    [ADMISSION_STATE_FIELD]: {
      // The fields that decide the state are the group rule's: `review` names the group.
      deviceReported: false,
      compile: (operator, value, args) => compileState(operator, value, parsed(args)),
    },
  },
  async resolveArgs(args, auth, permissions): Promise<AdmissionArgs> {
    const { groupId } = parsed(args);
    // The group row, with its revision, before anything that depends on its
    // rule: a decision sent with that revision is refused when the rule has
    // changed since, whatever the later reads saw.
    const resolved = await resolveAdmissionGroup(auth, permissions, groupId, 'read');
    if (!resolved.ok || !(await isReviewableGroup(resolved.group.id))) return { groupId, review: null };
    return { groupId, review: { group: resolved.group, revision: resolved.revision } };
  },
  review(args): DeviceListReview {
    const { review } = parsed(args);
    return { state: stateValue(parsed(args)), field: ADMISSION_STATE_FIELD, groupId: review?.group.id ?? null, revision: review?.revision ?? null };
  },
};
