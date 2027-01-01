import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import type { Organization } from '@/components/settings/organizationTypes';
import type { BoardRow } from '@/lib/orgReadiness';
import { opensPage } from '../../shared/list/opensPage';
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
  onArchive(org: Organization): void;
  onMerge(org: Organization): void;
  onRestore(org: Organization): Promise<void>;
}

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

/** The row menu of the organizations list. */
export function useBoardActions(input: BoardActionsInput): ObjectAction<BoardRow, never>[] {
  const { rows, mayCreateTickets, mayWrite, mayMerge, restoringOrgId, onWorkHere, onArchive, onMerge, onRestore } = input;
  const { t } = useTranslation('organizations');

  return useMemo(() => {
    const byId = new Map(rows.map((row) => [row.org.id, row]));
    const live = (row: BoardRow) => row.org.archived !== true;
    const base = (id: string, visibleFor: (row: BoardRow) => boolean) => ({
      id,
      label: t(/* i18n-dynamic */ `orgBoard.actions.${id}`),
      surfaces: ['row' as const],
      visibleFor,
      appliesTo: () => true as const,
    });
    const page = (id: string, visibleFor: (row: BoardRow) => boolean, href: (row: BoardRow) => string): ObjectAction<BoardRow, never> => ({
      ...base(id, visibleFor),
      ...opensPage(href),
    });
    const action = (
      id: string,
      visibleFor: (row: BoardRow) => boolean,
      run: (row: BoardRow) => unknown,
      more: Partial<ObjectAction<BoardRow, never>> = {},
    ): ObjectAction<BoardRow, never> => ({
      ...base(id, visibleFor),
      run: async (targets) => {
        const row = targets.mode === 'ids' ? byId.get(targets.ids[0]!) : undefined;
        if (row) await run(row);
      },
      ...more,
    });

    return [
      page('openRecord', () => true, ({ org }) => `/organizations/${org.id}`),
      {
        ...page('contact', (row) => contactOf(row) !== null, (row) => contactOf(row)!.href),
        rowLabel: (row) => {
          const contact = contactOf(row)!;
          return [t('orgBoard.actions.contact', { name: contact.name }), contact.details].filter(Boolean).join(' · ');
        },
      },
      page('newTicket', (row) => live(row) && mayCreateTickets, ({ org }) => `/tickets/new#orgId=${org.id}`),
      action('workHere', live, ({ org }) => onWorkHere(org)),
      page('settings', live, ({ org }) => `/settings/organizations/${org.id}`),
      action('archive', (row) => live(row) && mayWrite, ({ org }) => onArchive(org)),
      action('merge', (row) => live(row) && mayMerge, ({ org }) => onMerge(org), { confirm: 'destructive' }),
      action('restore', (row) => !live(row) && mayWrite, ({ org }) => onRestore(org), {
        // One at a time, and never the same one twice.
        ...(restoringOrgId === null ? {} : { blockedReason: t('orgBoard.actions.restoring') }),
      }),
    ];
  }, [t, rows, mayCreateTickets, mayWrite, mayMerge, restoringOrgId, onWorkHere, onArchive, onMerge, onRestore]);
}
