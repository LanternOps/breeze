import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import type { Organization } from '@/components/settings/organizationTypes';
import { navigateTo } from '@/lib/navigation';
import type { BoardRow } from '@/lib/orgReadiness';
import type { ObjectAction } from '../../shared/list/types';

export interface BoardActionsInput {
  rows: BoardRow[];
  /** Service management runs in Breeze and this person may write tickets. */
  mayCreateTickets: boolean;
  /** Archive and restore ask for organizations:write. */
  mayWrite: boolean;
  mayMerge: boolean;
  restoringOrgId: string | null;
  onWorkHere(org: Organization): void;
  /** Opens the change-status dialog for an organization whose status may change. */
  onChangeStatus(org: Organization): void;
  onArchive(org: Organization): void;
  onMerge(org: Organization): void;
  onRestore(org: Organization): Promise<void>;
}

/**
 * The statuses the Change status action offers, and the targets each may move
 * to. Sources mirror what the board can list (active/trial by default,
 * suspended when the filter asks); targets for a suspended org are exactly the
 * API's lifecycle exits (#2879) — churned is reached by the drain reaper
 * flipping offboarding, never directly from suspended. `churned` is terminal
 * for staff, so a churned row gets no item.
 */
export const CHANGE_STATUS_TARGETS: Record<string, readonly string[]> = {
  active: ['trial', 'suspended', 'churned', 'offboarding'],
  trial: ['active', 'suspended', 'churned', 'offboarding'],
  suspended: ['active', 'trial', 'offboarding'],
};

/** How the primary contact is reached: its email, else its number. */
function contactOf(row: BoardRow) {
  const contact = row.readiness?.account.primaryContact;
  const phone = contact?.phone ?? contact?.mobile ?? null;
  if (!contact || !(contact.email || phone)) return null;
  // Name, or the email when the contact has no name, or the number when it has neither.
  const name = contact.name || contact.email || phone!;
  return {
    name,
    details: [contact.email, phone].filter((text) => text && text !== name).join(' · '),
    href: contact.email ? `mailto:${contact.email}` : `tel:${phone}`,
  };
}

/** Hands an address to the mail or phone program; the page stays. */
function openExternal(href: string): void {
  const link = document.createElement('a');
  link.href = href;
  link.click();
}

/** The row menu of the organizations list. */
export function useBoardActions(input: BoardActionsInput): ObjectAction<BoardRow, never>[] {
  const { rows, mayCreateTickets, mayWrite, mayMerge, restoringOrgId, onWorkHere, onChangeStatus, onArchive, onMerge, onRestore } = input;
  const { t } = useTranslation('organizations');

  return useMemo(() => {
    const byId = new Map(rows.map((row) => [row.org.id, row]));
    const live = (row: BoardRow) => row.org.archived !== true;
    const action = (
      id: string,
      visibleFor: (row: BoardRow) => boolean,
      run: (row: BoardRow) => unknown,
      more: Partial<ObjectAction<BoardRow, never>> = {},
    ): ObjectAction<BoardRow, never> => ({
      id,
      label: t(/* i18n-dynamic */ `orgBoard.actions.${id}`),
      surfaces: ['row'],
      visibleFor,
      appliesTo: () => true,
      run: async (targets) => {
        const row = targets.mode === 'ids' ? byId.get(targets.ids[0]!) : undefined;
        if (row) await run(row);
      },
      ...more,
    });

    return [
      action('openRecord', () => true, ({ org }) => navigateTo(`/organizations/${org.id}`)),
      action('contact', (row) => contactOf(row) !== null, (row) => openExternal(contactOf(row)!.href), {
        rowLabel: (row) => {
          const contact = contactOf(row)!;
          return [t('orgBoard.actions.contact', { name: contact.name }), contact.details].filter(Boolean).join(' · ');
        },
      }),
      action('newTicket', (row) => live(row) && mayCreateTickets, ({ org }) => navigateTo(`/tickets/new#orgId=${org.id}`)),
      action('workHere', live, ({ org }) => onWorkHere(org)),
      action('settings', live, ({ org }) => navigateTo(`/settings/organizations/${org.id}`)),
      action('changeStatus', (row) => live(row) && mayWrite && CHANGE_STATUS_TARGETS[row.org.status] !== undefined, ({ org }) => onChangeStatus(org)),
      action('archive', (row) => live(row) && mayWrite, ({ org }) => onArchive(org)),
      action('merge', (row) => live(row) && mayMerge, ({ org }) => onMerge(org), { confirm: 'destructive' }),
      action('restore', (row) => !live(row) && mayWrite, ({ org }) => onRestore(org), {
        // One at a time, and never the same one twice.
        ...(restoringOrgId === null ? {} : { blockedReason: t('orgBoard.actions.restoring') }),
      }),
    ];
  }, [t, rows, mayCreateTickets, mayWrite, mayMerge, restoringOrgId, onWorkHere, onChangeStatus, onArchive, onMerge, onRestore]);
}
