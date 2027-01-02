import type { useTranslation } from 'react-i18next';
import type { TicketConfig } from '../../lib/ticketConfigApi';
import type { TicketPriority, TicketStatus, TicketSummary } from './ticketConfig';
import { ticketStatusName } from './ticketStatusName';
import { TICKET_TYPE_ORDER, ticketTypeLabelKey, type TicketType } from './ticketType';
import { PRIORITY_OPTIONS, assignableUsers, translatedPriorityLabel, type UserOption } from './ticketWorkbenchTypes';

type TFunction = ReturnType<typeof useTranslation>['t'];

/** The fields the bulk bar changes, one at a time, in the order it offers them. */
export const BULK_FIELDS = ['assignee', 'status', 'priority', 'category', 'type'] as const;
export type BulkField = (typeof BULK_FIELDS)[number];

/** What the bar has chosen: a field, and a value of it ('' while none is). */
export interface BulkChoice { field: BulkField | ''; value: string }
export const NO_BULK_CHOICE: BulkChoice = { field: '', value: '' };

/** The value that takes the assignee or the category away. */
const NOBODY = 'unassign';
const NO_CATEGORY = 'none';

// Bulk status options exclude 'resolved': resolving requires a per-ticket
// resolution note, so it stays a per-ticket action (focus view).
const BULK_STATUSES: TicketStatus[] = ['new', 'open', 'pending', 'on_hold', 'closed'];

/** What POST /tickets/bulk is asked to do, beside the tickets. */
export type BulkChange =
  | { action: 'assign'; assigneeId: string | null }
  | { action: 'status'; status: TicketStatus }
  | { action: 'priority'; priority: TicketPriority }
  | { action: 'category'; categoryId: string | null }
  | { action: 'type'; ticketType: TicketType };
export type BulkBody = { ticketIds: string[] } & (BulkChange | { action: 'delete' });

export interface BulkLists {
  assignees: UserOption[] | null;
  /** The signed-in person, when they may not read the list of users: the one they can name. */
  me?: { id: string; name?: string } | null;
  /** The categories a single ticket is offered, in the same order. */
  categories: ReadonlyArray<{ id: string; name: string }>;
  config: TicketConfig | null;
}

export function bulkFieldLabel(field: BulkField, t: TFunction): string {
  switch (field) {
    case 'assignee': return t('tickets:ticketFilters.assignee');
    case 'status': return t('tickets:ticketFilters.status');
    case 'priority': return t('tickets:ticketWorkbench.priorityLabel');
    case 'category': return t('tickets:ticketWorkbench.categoryLabel');
    case 'type': return t('tickets:createTicketPage.type');
  }
}

/** The fields to offer: like the single ticket, no category without categories. */
export const bulkFields = ({ categories }: BulkLists): BulkField[] =>
  BULK_FIELDS.filter((field) => field !== 'category' || categories.length > 0);

const systemStatusName = (config: TicketConfig | null, status: string): string | undefined =>
  config?.statuses.find((s) => s.coreStatus === status && s.isSystem)?.name;

/** The values of a field, as the bar lists them. The question names them so too, or by `name`. */
export function bulkValues(field: BulkField, { assignees, me, categories, config }: BulkLists, t: TFunction): Array<{ value: string; label: string; name?: string }> {
  switch (field) {
    case 'assignee': return [
      { value: NOBODY, label: t('tickets:ticketsPage.bulk.unassign') },
      ...(me ? [{ value: me.id, label: t('tickets:ticketQueueList.menu.assignToMe'), name: me.name }] : []),
      ...assignableUsers(assignees ?? []).map((u) => ({ value: u.id, label: u.name || u.email || '' })),
    ];
    case 'status': return BULK_STATUSES.map((value) => ({
      value, label: ticketStatusName(t, value, null, config),
    }));
    case 'priority': return PRIORITY_OPTIONS.map((value) => ({ value, label: translatedPriorityLabel(config, value, t) }));
    case 'category': return [
      { value: NO_CATEGORY, label: t('tickets:ticketWorkbench.noCategory') },
      ...categories.map((c) => ({ value: c.id, label: c.name })),
    ];
    case 'type': return TICKET_TYPE_ORDER.map((value) => ({ value, label: t(/* i18n-dynamic */ `tickets:${ticketTypeLabelKey(value)}`) }));
  }
}

/** The change chosen and the name of its value; null while nothing, or nothing the lists still hold, is chosen. */
export function chosenBulkChange({ field, value }: BulkChoice, lists: BulkLists, t: TFunction): { field: BulkField; change: BulkChange; label: string } | null {
  if (!field) return null;
  const option = bulkValues(field, lists, t).find((o) => o.value === value);
  if (!option) return null;
  const change: BulkChange = field === 'assignee' ? { action: 'assign', assigneeId: value === NOBODY ? null : value }
    : field === 'status' ? { action: 'status', status: value as TicketStatus }
    : field === 'priority' ? { action: 'priority', priority: value as TicketPriority }
    : field === 'category' ? { action: 'category', categoryId: value === NO_CATEGORY ? null : value }
    : { action: 'type', ticketType: value as TicketType };
  return { field, change, label: option.name ?? option.label };
}

/** Whether the ticket, as last seen, has the value already. */
export function hasBulkValue(change: BulkChange, ticket: TicketSummary, config: TicketConfig | null): boolean {
  switch (change.action) {
    case 'assign': return (ticket.assignedTo ?? null) === change.assigneeId;
    // The system status a bulk change sets, not one of the team's own under the same core status.
    case 'status': return ticket.status === change.status
      && (!ticket.statusName || ticket.statusName === systemStatusName(config, change.status));
    case 'priority': return ticket.priority === change.priority;
    case 'category': return (ticket.categoryId ?? null) === change.categoryId;
    case 'type': return (ticket.ticketType ?? 'incident') === change.ticketType;
  }
}

/** The question before the change: the field, the new value and the number of tickets. */
export function bulkQuestionTitle(change: BulkChange, label: string, count: number, t: TFunction): string {
  switch (change.action) {
    case 'assign': return change.assigneeId === null
      ? t('tickets:ticketsPage.bulkQuestion.unassign', { count })
      : t('tickets:ticketsPage.bulkQuestion.assign', { count, name: label });
    case 'status': return change.status === 'closed'
      ? t('tickets:ticketsPage.bulkQuestion.close', { count })
      : t('tickets:ticketsPage.bulkQuestion.status', { count, status: label });
    case 'priority': return t('tickets:ticketsPage.bulkQuestion.priority', { count, priority: label });
    case 'category': return change.categoryId === null
      ? t('tickets:ticketsPage.bulkQuestion.noCategory', { count })
      : t('tickets:ticketsPage.bulkQuestion.category', { count, category: label });
    case 'type': return t('tickets:ticketsPage.bulkQuestion.type', { count, type: label });
  }
}

/** What the change does to the response and resolution targets (updateTicketFields, services/ticketService.ts). */
export function bulkTargetsNote(change: BulkChange, t: TFunction): string {
  if (change.action === 'type') return t('tickets:ticketsPage.bulkQuestion.targetsStay');
  if (change.action === 'priority' || change.action === 'category') return t('tickets:ticketsPage.bulkQuestion.targetsAgain');
  return '';
}
