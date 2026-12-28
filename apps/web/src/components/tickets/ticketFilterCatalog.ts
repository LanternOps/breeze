// The fields and one-click filters the ticket queue's filter bar offers.
import type { TFunction } from 'i18next';
import type { FilterFieldDefinition } from '@breeze/shared';
import type { QuickFilter } from '../shared/filter/types';
import { PRIORITY_ORDER, STATUS_ORDER } from './ticketFilterQuery';
import { TICKET_TYPE_ORDER, ticketTypeLabelKey } from './ticketType';
import { FLAG_FIELDS, flagCondition, type FlagField } from './ticketsPageHash';

type T = TFunction<'tickets'>;

const flagLabel = (t: T, field: FlagField): string =>
  ({
    unreadReplies: t('tickets:ticketsPage.unreadReplies'),
    waitingForTechnician: t('tickets:ticketsPage.waitingForTechnician'),
    wantsPerson: t('tickets:ticketQueueList.wantsPerson'),
    imported: t('tickets:ticketsPage.importedOnly'),
  })[field];

const labelled = (values: readonly string[], label: (value: string) => string) => ({
  enumValues: [...values],
  enumLabels: Object.fromEntries(values.map((v) => [v, label(v)])),
});

/** A well-formed id, so that the bar can ask whether a name may be chosen before one is. */
const SOME_ID = '00000000-0000-4000-8000-000000000000';

/** What a ticket can be filtered by. The page gives category, assignee and device their names (`TicketFilterBar`). */
export function ticketFilterFields(t: T): FilterFieldDefinition[] {
  const own = { category: 'ticket', categoryLabel: t('tickets:ticketsPage.title') };
  const category = t('tickets:createTicketPage.category');
  const assignee = t('tickets:ticketFilters.assignee');
  const device = t('tickets:ticketFilters.device');
  return [
    {
      ...own, key: 'status', label: t('tickets:ticketFilters.status'), type: 'enum', operators: ['equals'],
      ...labelled(STATUS_ORDER, (v) => t(/* i18n-dynamic */ `tickets:ticketsPage.status.${v}`)),
    },
    {
      ...own, key: 'priority', label: t('tickets:createTicketPage.priority'), type: 'enum', operators: ['equals'],
      ...labelled(PRIORITY_ORDER, (v) => t(/* i18n-dynamic */ `tickets:ticketsPage.priority.${v}`)),
    },
    {
      ...own, key: 'type', label: t('tickets:createTicketPage.type'), type: 'enum', operators: ['equals', 'in'],
      ...labelled(TICKET_TYPE_ORDER, (v) => t(/* i18n-dynamic */ `tickets:${ticketTypeLabelKey(v as (typeof TICKET_TYPE_ORDER)[number])}`)),
    },
    // Text fields, so that adding one waits for a choice instead of taking the first name.
    { ...own, key: 'category', label: category, type: 'string', operators: ['equals'], ...labelled([SOME_ID], () => category) },
    { ...own, key: 'assignee', label: assignee, type: 'string', operators: ['equals'], ...labelled([SOME_ID], () => assignee) },
    { ...own, key: 'device', label: device, type: 'string', operators: ['equals'], ...labelled([SOME_ID], () => device) },
    // Yes is the only choice the list has, so these are no yes/no fields.
    ...FLAG_FIELDS.map((field): FilterFieldDefinition => ({
      ...own, key: field, label: flagLabel(t, field), type: 'enum', operators: ['equals'], ...labelled(['true'], () => t('common:labels.yes')),
    })),
  ];
}

/** What a technician must not miss comes first. */
const QUICK: readonly FlagField[] = ['unreadReplies', 'waitingForTechnician', 'wantsPerson', 'imported'];

export const ticketQuickFilters = (t: T): QuickFilter[] =>
  QUICK.map((field) => ({ id: field, label: flagLabel(t, field), activeLabel: flagLabel(t, field), condition: flagCondition(field) }));
