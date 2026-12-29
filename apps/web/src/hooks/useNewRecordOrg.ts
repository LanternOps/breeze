import { useState } from 'react';
import { useOrgStore } from '../stores/orgStore';
import { useOrgScope } from './useOrgScope';

export interface NewRecordOrg {
  /** The organization the record belongs to; null while none is known or chosen. */
  orgId: string | null;
  /** Its name, for the page to say. */
  name: string;
  /** The form lets the person choose the organization. */
  asks: boolean;
  /** The page was opened with one organization in view, and the record belongs to that one unless the person chooses another. */
  openedForOrg: boolean;
  /** The person chose the organization in the form. */
  chosen: boolean;
  /** The header shows something else than the organization the record belongs to. */
  elsewhere: boolean;
  /** For `orgIdOverride` of what the form reads: null reads every organization, undefined is not known yet. */
  listOrg: string | null | undefined;
  choose: (orgId: string) => void;
}

/**
 * The organization of a record that is being made. It is the one in view when
 * the page opened, or the one the person chose in the form. A later switch in
 * the header does not move the record: with unsaved edits a person can stay on
 * the page, and it would then be saved to an organization it was not made for.
 *
 * In a fresh session the header can still be finding its organization when the
 * page opens; its first answer counts as the one in view.
 *
 * `initialOrgId` is the organization that the record was begun for elsewhere:
 * it takes the place of the one in view, whatever the header shows. Null: it
 * was begun without one, so the person is asked, and none is taken for them.
 */
export function useNewRecordOrg(ownOrgOnly: boolean, initialOrgId?: string | null): NewRecordOrg {
  const scope = useOrgScope();
  const organizations = useOrgStore((s) => s.organizations);
  const inView = scope.ready ? scope.orgId : undefined;
  const [opened, setOpened] = useState(initialOrgId === undefined ? inView : initialOrgId);
  if (opened === undefined && inView !== undefined) setOpened(inView);
  const [chosen, setChosen] = useState<string | null>(null);

  const only = initialOrgId === undefined && organizations.length === 1 ? organizations[0]!.id : null;
  // A person who belongs to one organization has no other to choose or to switch to.
  const orgId = ownOrgOnly ? scope.orgId ?? initialOrgId ?? null : chosen ?? opened ?? only;
  const elsewhere = !ownOrgOnly && orgId !== null && inView !== undefined && inView !== orgId
    && (inView !== null || typeof opened === 'string');
  return {
    orgId,
    name: organizations.find((org) => org.id === orgId)?.name ?? orgId ?? '',
    asks: !ownOrgOnly && (typeof opened !== 'string' || chosen !== null || elsewhere),
    openedForOrg: ownOrgOnly || typeof opened === 'string',
    chosen: chosen !== null,
    elsewhere,
    listOrg: orgId ?? (ownOrgOnly || opened === undefined ? undefined : null),
    choose: setChosen,
  };
}
