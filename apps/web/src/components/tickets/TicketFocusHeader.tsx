import { useEffect, useRef, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { Pencil } from 'lucide-react';
import { TICKET_STATUS_TRANSITIONS } from '@breeze/shared';
import { cn } from '@/lib/utils';
import ReadFailedLine from '../shared/ReadFailedLine';
import type { RecordAction, RecordHeaderSpec } from '../shared/record';
import { ticketStatusName } from './ticketStatusName';
import { activeStatusesByCore, type TicketConfig } from '../../lib/ticketConfigApi';
import SlaChip from './SlaChip';
import WantsPersonChip from './WantsPersonChip';
import { nameInitials, NEUTRAL_CHIP_TEXT, statusConfig, priorityConfig, ticketDisplayNumber, type TicketDetail, type TicketPriority, type TicketStatus } from './ticketConfig';
import { PRIORITY_OPTIONS, STATUS_OPTIONS, assignableUsers, translatedPriorityLabel, type TFunction, type UserOption } from './ticketWorkbenchTypes';

const SELECT = 'h-8 min-w-0 rounded-md border bg-background px-2 py-1 text-xs font-medium leading-tight';

/** The colours of a status and of Normal and Low have an edge of 1.2 to 1.9:1; a field needs 3:1, as the assignee select beside it has. */
const FIELD_EDGE = 'border-muted-foreground';

const VALUE = 'inline-flex h-8 items-center rounded-md border px-2 text-xs font-medium';

/** The subject heading's id: the queue host moves keyboard focus here when it
 *  opens a ticket or steps to another (the board row that had it is hidden). */
export const TICKET_FOCUS_SUBJECT_ID = 'ticket-focus-subject';
const SUBJECT_EDIT_ID = 'ticket-focus-subject-edit';

const assigneeName = (ticket: TicketDetail, assignees: UserOption[] | null, t: TFunction): string =>
  ticket.assignedTo
    ? (assignees?.find((u) => u.id === ticket.assignedTo)?.name || ticket.assigneeName || t('ticketWorkbench.mspStaff'))
    : t('ticketWorkbench.unassigned');

/** The subject while it is edited, in the heading's place. */
function TicketSubjectField({ subject, onDone }: { subject: string; onDone: (next?: string) => void }) {
  const { t } = useTranslation('tickets');
  // Enter commits and leaves edit mode, and the blur that follows must not
  // PATCH the same value twice.
  const doneRef = useRef(false);
  const finish = (next?: string) => {
    if (doneRef.current) return;
    doneRef.current = true;
    onDone(next);
  };
  const commit = (raw: string) => {
    const next = raw.trim();
    finish(next && next !== subject ? next : undefined);
  };
  // A key takes the field away with focus in it: focus goes back to the button
  // that opened it. After a blur it is where the person put it.
  const byKey = (done: () => void) => {
    flushSync(done);
    document.getElementById(SUBJECT_EDIT_ID)?.focus();
  };
  return (
    <input
      type="text"
      defaultValue={subject}
      autoFocus
      className="-my-0.5 w-full min-w-0 rounded-md border bg-background px-1.5 py-0.5 text-xl font-semibold outline-hidden focus:ring-1 focus:ring-ring md:w-auto md:flex-1"
      data-testid="ticket-workbench-subject-edit"
      aria-label={t('ticketWorkbench.ticketSubject')}
      onFocus={(e) => e.currentTarget.select()}
      onBlur={(e) => commit(e.currentTarget.value)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          const { value } = e.currentTarget;
          byKey(() => commit(value));
        } else if (e.key === 'Escape') {
          e.preventDefault();
          // The page's Esc means "back to the queue"; here it only cancels the edit.
          e.stopPropagation();
          byKey(() => finish());
        }
      }}
    />
  );
}

type PlainAction = Pick<RecordAction<TicketDetail>, 'id' | 'label' | 'testId' | 'surfaces' | 'appliesTo'> & { run: () => Promise<void> };

interface HeaderOptions {
  t: TFunction;
  /** null = picker hidden (no USERS_READ); the assignee is a label, "Assign to me" stands beside it, and More offers Unassign. */
  assignees: UserOption[] | null;
  merged: boolean;
  canEdit: boolean;
  canManage: boolean;
  /** Moving to another organization also takes organizations:write. */
  canMove: boolean;
  /** One organization is selected, and it is not the ticket's. */
  otherOrgSelected: boolean;
  editingSubject: boolean;
  setEditingSubject: (editing: boolean) => void;
  onSubjectSave: (subject: string) => void;
  onAssign: (assigneeId: string | null) => void;
  onOpenMove: () => void;
  onOpenMerge: () => void;
  onOpenDelete: () => void;
  /** What the ticket's state has to say: merged, waiting on, resolution. */
  banners: ReactNode[];
  /** `TicketTriageControls`. */
  aside: ReactNode;
}

/**
 * The ticket as the shared record header shows it: subject, number, requester
 * and organization, with the triage controls beside them. Everything rarer
 * lives in More.
 */
export function ticketHeader(ticket: TicketDetail, {
  t, assignees, merged, canEdit, canManage, canMove, otherOrgSelected, editingSubject, setEditingSubject,
  onSubjectSave, onAssign, onOpenMove, onOpenMerge, onOpenDelete, banners, aside,
}: HeaderOptions): RecordHeaderSpec<TicketDetail> {
  const closed = ticket.status === 'resolved' || ticket.status === 'closed';
  const requester = ticket.submitterName ?? ticket.submitterEmail;
  // Whether an action is offered is decided here; the header gets those that are.
  const action = (id: string, label: string, testId: string, run: () => void): PlainAction =>
    ({ id, label, testId, surfaces: ['record'], appliesTo: () => true as const, run: async () => run() });
  const actions: RecordAction<TicketDetail>[] = [
    // Without the picker (which has "Unassigned"), this is the way to unassign.
    ...(assignees === null && ticket.assignedTo && canEdit
      ? [action('unassign', t('ticketWorkbench.unassignPerson', { assignee: assigneeName(ticket, assignees, t) }), 'ticket-workbench-unassign', () => onAssign(null))]
      : []),
    ...(canMove ? [action('move', t('ticketWorkbench.move.open'), 'ticket-workbench-move-org', onOpenMove)] : []),
    ...(canEdit ? [action('merge', t('ticketWorkbench.merge.open'), 'ticket-merge-open', onOpenMerge)] : []),
    ...(canManage && !merged
      ? [{ ...action('delete', t('common:actions.delete'), 'ticket-delete-button', onOpenDelete), confirm: 'destructive' as const, confirmation: 'own' as const }]
      : []),
  ];

  return {
    title: ticket.subject,
    heading: {
      id: TICKET_FOCUS_SUBJECT_ID,
      muted: closed,
      clamp: true,
      compact: true,
      edit: canEdit && (
        <button
          id={SUBJECT_EDIT_ID}
          type="button"
          onClick={() => setEditingSubject(true)}
          className="shrink-0 rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring"
          aria-label={t('ticketWorkbench.subjectEditButton')}
          title={t('ticketWorkbench.subjectEditButton')}
          data-testid="ticket-workbench-subject-edit-btn"
        >
          <Pencil className="h-4 w-4" aria-hidden="true" />
        </button>
      ),
      field: editingSubject && (
        <TicketSubjectField
          subject={ticket.subject}
          onDone={(next) => {
            setEditingSubject(false);
            if (next) onSubjectSave(next);
          }}
        />
      ),
    },
    identity: [
      // The number the customer sees too (#12865), so no second "customer number" beside it.
      { label: t('ticketRecord.number'), value: ticketDisplayNumber(ticket), mono: true, testId: 'ticket-workbench-number' },
      ...(requester ? [{ label: t('ticketRecord.requester'), value: requester }] : []),
    ],
    scope: {
      orgId: ticket.orgId,
      orgName: ticket.orgName ?? undefined,
      // The queue of all organizations opens tickets of each: only another one chosen is worth a word.
      line: { show: otherOrgSelected },
    },
    facts: [
      // #13240 W07: the one place the focus view says it (the requester block does not repeat it).
      ...(ticket.assist?.wantsPerson ? [<WantsPersonChip testId="ticket-workbench-wants-person" className="max-w-full" />] : []),
      // #8313: imported through a migration window.
      ...(ticket.migrationWindowId
        ? [
          <span className="max-w-full shrink-0 whitespace-nowrap rounded-md border bg-muted px-1.5 py-0.5 text-xs font-medium" data-testid="ticket-workbench-imported">
            {t('ticketQueueList.imported')}
          </span>,
        ]
        : []),
    ],
    banners,
    actions,
    aside,
    testIds: { header: 'ticket-focus-header', title: 'ticket-workbench-subject', facts: 'ticket-workbench-meta', more: 'ticket-workbench-more' },
  };
}

interface ControlsProps {
  ticket: TicketDetail;
  config: TicketConfig | null;
  assignees: UserOption[] | null;
  /** Given when the people could not be read: a line then says why there is no menu, with a Retry. */
  onReadAssigneesAgain?: () => unknown;
  merged: boolean;
  /** Without tickets:write the values are text: no menu to pick from. */
  canWrite: boolean;
  /** Value the status select shows (the open resolve/pending form's target, else the ticket's). */
  statusValue: string;
  statusColor: string | null;
  onStatusChange: (status: TicketStatus) => void;
  onCustomStatusChange: (statusId: string) => void;
  onPriorityChange: (priority: TicketPriority) => void;
  onAssign: (assigneeId: string | null) => void;
  /** Given to a person who may not pick from the list of users and does not have the ticket. */
  onAssignToMe?: () => void;
}

/** Status, SLA, priority and assignee. Each select shows the ticket's own value: one the server refused never stands here. */
export function TicketTriageControls({ ticket, config, assignees, onReadAssigneesAgain, merged, canWrite, statusValue, statusColor, onStatusChange, onCustomStatusChange, onPriorityChange, onAssign, onAssignToMe }: ControlsProps) {
  const { t } = useTranslation('tickets');
  // Offer only moves the server accepts (TICKET_STATUS_TRANSITIONS, else 409):
  // the current core status (same-core custom statuses short-circuit the
  // check), the open form's target (statusValue) so the select never blanks,
  // and each allowed target.
  const reachable = (core: TicketStatus) => core === ticket.status || (TICKET_STATUS_TRANSITIONS[ticket.status]?.includes(core) ?? false);
  const assigneeLabel = assigneeName(ticket, assignees, t);
  // "Assign to me" goes away once it worked. Focus that went with it moves to who has the ticket now.
  const nameRef = useRef<HTMLSpanElement>(null);
  const pressedFor = useRef<string | null>(null);
  const offersMe = onAssignToMe !== undefined;
  useEffect(() => {
    if (offersMe || pressedFor.current === null) return;
    if (pressedFor.current === ticket.id && document.activeElement === document.body) nameRef.current?.focus();
    pressedFor.current = null;
  }, [offersMe, ticket.id]);
  return (
    <>
      {/* Status and its live SLA lead. On a phone the native selects size
          to the chosen value (field-sizing; a browser without it sizes them
          to their widest option, and the row wraps), never cutting a label
          mid-word (#14081), and the assignee is an avatar, so the row holds
          Status, SLA, Priority, assignee and More. */}
      <span className="inline-flex min-w-0 items-center gap-1.5">
        {statusColor && (
          <span aria-hidden="true" className="inline-block h-2.5 w-2.5 shrink-0 rounded-full" style={{ backgroundColor: statusColor }} />
        )}
        {!canWrite ? (
          <span className={cn(VALUE, statusConfig[ticket.status].color)} data-testid="ticket-workbench-status-value">
            <span className="sr-only">{t('common:labels.status')}: </span>
            {ticketStatusName(t, ticket.status, ticket.statusName, config)}
          </span>
        ) : config ? (
          // Config path: optgroup per core state with the active custom
          // statuses (option value = row id).
          <select
            value={statusValue}
            onChange={(e) => onCustomStatusChange(e.target.value)}
            disabled={merged}
            className={cn(SELECT, 'max-sm:[field-sizing:content]', statusConfig[ticket.status].color, FIELD_EDGE)}
            data-testid="ticket-workbench-status"
            aria-label={t('common:labels.status')}
          >
            {activeStatusesByCore(config).map(({ coreStatus, statuses: all }) => {
              const statuses = reachable(coreStatus) ? all : all.filter((s) => s.id === statusValue);
              return statuses.length > 0 ? (
                <optgroup key={coreStatus} label={t(/* i18n-dynamic */ `ticketWorkbench.status.${coreStatus}`)}>
                  {statuses.map((s) => <option key={s.id} value={s.id} data-core-status={coreStatus}>{ticketStatusName(t, coreStatus, s.name)}</option>)}
                </optgroup>
              ) : null;
            })}
          </select>
        ) : (
          <select
            value={statusValue}
            onChange={(e) => onStatusChange(e.target.value as TicketStatus)}
            disabled={merged}
            className={cn(SELECT, 'max-sm:[field-sizing:content]', statusConfig[ticket.status].color, FIELD_EDGE)}
            data-testid="ticket-workbench-status"
            aria-label={t('common:labels.status')}
          >
            {STATUS_OPTIONS.filter((s) => reachable(s) || s === statusValue).map((s) => <option key={s} value={s}>{t(/* i18n-dynamic */ `ticketWorkbench.status.${s}`)}</option>)}
          </select>
        )}
        {/* The worst live SLA, at every width (no SLA: nothing). */}
        <span className="inline-flex empty:hidden" data-testid="ticket-workbench-sla"><SlaChip ticket={ticket} /></span>
      </span>
      {canWrite ? <select
        value={ticket.priority}
        onChange={(e) => onPriorityChange(e.target.value as TicketPriority)}
        className={cn(SELECT, 'max-sm:[field-sizing:content]', priorityConfig[ticket.priority].color, (ticket.priority === 'normal' || ticket.priority === 'low') && FIELD_EDGE)}
        disabled={merged}
        data-testid="ticket-workbench-priority"
        aria-label={t('ticketWorkbench.priorityLabel')}
      >
        {PRIORITY_OPTIONS.map((p) => <option key={p} value={p}>{translatedPriorityLabel(config, p, t)}</option>)}
      </select> : (
        <span className={cn(VALUE, priorityConfig[ticket.priority].color)} data-testid="ticket-workbench-priority-value">
          <span className="sr-only">{t('ticketWorkbench.priorityLabel')}: </span>
          {translatedPriorityLabel(config, ticket.priority, t)}
        </span>
      )}
      {canWrite && assignees !== null ? (
        // Below 640px the assignee is an initials avatar on the Status row:
        // the same select lies invisible over it (tap opens the native
        // picker); from sm up it is the plain select.
        <span className="relative inline-flex shrink-0 rounded-full has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring sm:contents" title={assigneeLabel}>
          <span
            aria-hidden="true"
            data-testid="ticket-workbench-assignee-avatar"
            className={cn(
              'inline-flex h-8 w-8 items-center justify-center rounded-full text-xs font-semibold sm:hidden',
              ticket.assignedTo ? `bg-muted ${NEUTRAL_CHIP_TEXT}` : 'border border-dashed border-muted-foreground/60'
            )}
          >
            {ticket.assignedTo ? nameInitials(assigneeLabel) : ''}
          </span>
        <select
          value={ticket.assignedTo ?? ''}
          onChange={(e) => onAssign(e.target.value || null)}
          className={cn(SELECT, 'absolute inset-0 h-8 w-8 cursor-pointer font-normal text-foreground opacity-0 disabled:cursor-not-allowed sm:static sm:w-auto sm:max-w-[180px] sm:opacity-100')}
          disabled={merged}
          data-testid="ticket-workbench-assignee"
          aria-label={t('ticketWorkbench.assignee')}
        >
          <option value="">{t('ticketWorkbench.unassigned')}</option>
          {ticket.assignedTo && !assignableUsers(assignees).some((u) => u.id === ticket.assignedTo) && (
            // The assignee is not offered: they can no longer sign in, or they are
            // RLS-invisible to this caller (partner staff seen from org scope). Show
            // the name or a redacted label instead of pretending unassigned.
            <option value={ticket.assignedTo}>{assigneeLabel}</option>
          )}
          {assignableUsers(assignees).map((u) => <option key={u.id} value={u.id}>{u.name || u.email}</option>)}
        </select>
        </span>
      ) : ticket.assignedTo ? (
        <span ref={nameRef} tabIndex={-1} className="inline-flex min-h-8 min-w-0 items-center break-words rounded-md border px-2 text-xs" data-testid="ticket-workbench-assignee-name">
          {t('ticketWorkbench.assigneeValue', { assignee: assigneeLabel })}
        </span>
      ) : (
        <span className="inline-flex h-8 items-center rounded-md border px-2 text-xs text-muted-foreground" data-testid="ticket-workbench-unassigned">{t('ticketWorkbench.unassigned')}</span>
      )}
      {onAssignToMe && (
        <button
          type="button"
          onClick={() => { pressedFor.current = ticket.id; onAssignToMe(); }}
          className="inline-flex h-8 shrink-0 items-center whitespace-nowrap rounded-md border px-2 text-xs font-medium hover:bg-muted"
          data-testid="ticket-workbench-assign-me"
        >
          {t('ticketQueueList.menu.assignToMe')}
        </button>
      )}
      <ReadFailedLine
        label={t('ticketWorkbench.assignee')}
        message={t('ticketWorkbench.assigneesNotRead')}
        onReadAgain={canWrite && !merged && assignees === null ? onReadAssigneesAgain : undefined}
        // Under the row with More, whose width the sentence leaves alone; no row of its own once it is gone.
        className="order-last contain-inline-size [&:not(:empty)]:basis-full"
        testId="ticket-workbench-assignees-failed"
      />
    </>
  );
}
