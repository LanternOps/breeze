/**
 * The assistant's `manage_groups` and reviewed device groups (#13824 A5).
 *
 * A reviewed group's rule proposes members and a person admits them; jobs on
 * the group run on the admitted devices. The assistant reads that review list
 * (`review_state`) through the reader `GET /groups/:id/admissions` uses, and
 * makes no decision in it (spec §8 ruling 5): admitting, dismissing, removing,
 * undismissing and keeping stay a person's, in the Devices list.
 *
 * An assistant update may confirm that a save moves groups into review: the
 * approval text names each one (`deviceGroupRuleText.ts`). It never confirms
 * leaving review, which ends every admission: a person does that (ruling Q3).
 */
import { ERROR_CODES, type GroupAdmissionState, type GroupReviewChangeConfirmation } from '@breeze/shared';
import type { AuthContext } from '../middleware/auth';
import { groupNotReviewedRefusal, isReviewableGroup, listGroupAdmissions, type AdmissionGroup } from './groupAdmissions';
import { REVIEW_EXIT_REQUIRES_PERSON_BODY } from './deviceGroupReviewChange';

/** Rows per review_state page unless the call names a limit. */
export const REVIEW_STATE_DEFAULT_LIMIT = 25;

const REVIEW_STATE_NOTE = 'Jobs on this group run only on the admitted devices. '
  + 'A person admits, dismisses and removes devices in the Devices list (an interactive session with MFA); no assistant tool does.';

/**
 * One page of an org group's review list and the counts of every state, as
 * the review route answers it, limited to the caller's sites. The caller has
 * already resolved the group under its organization and site access.
 */
export async function readGroupReviewState(
  group: AdmissionGroup & { filterRevision: number },
  input: { admissionState?: GroupAdmissionState; cursor?: string; limit?: number },
  auth: Pick<AuthContext, 'allowedSiteIds'>,
): Promise<Record<string, unknown>> {
  if (!(await isReviewableGroup(group.id))) return groupNotReviewedRefusal().body;
  const limit = Math.min(Math.max(1, Number(input.limit) || REVIEW_STATE_DEFAULT_LIMIT), 200);
  const page = await listGroupAdmissions(
    { id: group.id, orgId: group.orgId, siteId: group.siteId, name: group.name, type: group.type, filterConditions: group.filterConditions },
    { state: input.admissionState, cursor: input.cursor, limit },
    { allowedSiteIds: auth.allowedSiteIds ?? null },
  );
  return {
    groupId: group.id,
    groupRevision: group.filterRevision,
    admissionState: input.admissionState ?? 'all',
    counts: page.counts,
    devices: page.data,
    showing: page.data.length,
    nextCursor: page.nextCursor,
    note: REVIEW_STATE_NOTE,
  };
}

/**
 * The confirmations an assistant update hands the save: entering review only.
 * The input schema already refuses leaving; this holds if a call reaches the
 * handler some other way.
 */
export function assistantReviewConfirmations(value: unknown): GroupReviewChangeConfirmation[] {
  if (!Array.isArray(value)) return [];
  return value.filter((change): change is GroupReviewChangeConfirmation =>
    !!change && typeof change === 'object'
    && (change as GroupReviewChangeConfirmation).direction === 'enter'
    && typeof (change as GroupReviewChangeConfirmation).groupId === 'string'
    && typeof (change as GroupReviewChangeConfirmation).revision === 'number');
}

type ListedChange = { groupId: string; direction: 'enter' | 'exit'; revision: number };

/**
 * The assistant's answer to a save the review gate refused. A save that would
 * move any group out of review answers REVIEW_EXIT_REQUIRES_PERSON with the
 * groups it would move out and every listed change (what runs before and
 * after, and what uses each group), so the assistant can tell the user what
 * the person's save will do; the assistant cannot confirm it, so it should
 * not ask its approver to. A save that only moves groups into review answers
 * the changes and the confirmation to send. Any other refusal is unchanged.
 */
export function assistantReviewRefusal(body: Record<string, unknown>): Record<string, unknown> {
  if (body.code !== ERROR_CODES.GROUP_REVIEW_CHANGE_CONFIRMATION_REQUIRED || !Array.isArray(body.changes)) return body;
  const changes = body.changes as ListedChange[];
  const leaving = changes.filter((change) => change.direction === 'exit');
  if (leaving.length > 0) {
    return {
      ...REVIEW_EXIT_REQUIRES_PERSON_BODY,
      error: `${REVIEW_EXIT_REQUIRES_PERSON_BODY.error} This change would take ${leaving.length === 1 ? 'a group' : `${leaving.length} groups`} out of review `
        + 'and end every admission in it, so nothing was saved. Ask the user to save it in Device Groups.',
      groupIds: leaving.map((change) => change.groupId),
      changes,
    };
  }
  return {
    ...body,
    confirmReviewChange: changes.map(({ groupId, direction, revision }) => ({ groupId, direction, revision })),
    next: 'Nothing was saved. To save, tell the user which groups move into review, then call update again with the same fields '
      + 'and confirmReviewChange set to the list above. The approver is told that jobs on each group will run on 0 devices until a person admits members.',
  };
}
