import { useRef, useState } from 'react';
import '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { formatDateTime } from '@/lib/dateTimeFormat';
import TicketFeed, { isCustomerSide } from './TicketFeed';
import { ticketDisplayNumber, type TicketDetail } from './ticketConfig';

interface Props {
  ticket: TicketDetail;
  merged: boolean;
  /** Without tickets:write the thread is only read. */
  canWrite: boolean;
  /** The signed-in user: their own comments are theirs to change. */
  currentUserId?: string | null;
  compact?: boolean;
  focusCommentId?: string | null;
  onSaveDescription: (description: string) => void;
  onEditComment?: (commentId: string, content: string) => void;
  onDeleteComment?: (commentId: string) => void;
  /** tickets:manage: the server lets its holder edit or delete anyone's comment
   *  (assertCommentEditable); everyone else only their own. */
  canManageAnyComment: boolean;
  mergedFromNumbers: Record<string, string>;
}

/**
 * The thread, read top to bottom: the requester's own words first (the
 * description, as message 1), then the feed. Message bodies hold a reading
 * measure near 72ch; the column itself may be wider.
 */
export default function TicketConversation({ ticket, merged, canWrite, currentUserId, compact, focusCommentId, onSaveDescription, onEditComment, onDeleteComment, canManageAnyComment, mergedFromNumbers }: Props) {
  const { t } = useTranslation('tickets');
  const [editing, setEditing] = useState(false);
  const canEdit = canWrite && !merged;
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const startedBy = ticket.assist?.startedBy;
  const author = ticket.submitterName ?? ticket.submitterEmail ?? t('ticketFeed.requester');
  // #13240 W05: the old ticket of a continued or merged Assist request. A
  // tombstone merged into that same ticket already says so in the merged banner.
  const continuedAs = ticket.continuedAs && ticket.continuedAs.ticketId !== ticket.mergedIntoTicketId
    ? ticket.continuedAs
    : null;
  const continuedNumber = continuedAs
    ? ticketDisplayNumber({ id: continuedAs.ticketId, internalNumber: continuedAs.ticketNumber })
    : null;

  return (
    <div className="w-full max-w-[78ch] space-y-3 px-4 py-4">
      {continuedAs && (
        // Same treatment as the merged banner (TicketWorkbench).
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md border border-primary/30 bg-primary/10 px-3 py-2 text-sm" role="status" data-testid="ticket-continued-notice">
          <span>{t('ticketWorkbench.continuedNotice.text', { number: continuedNumber })}</span>
          <a href={`/tickets/${continuedAs.ticketId}`} className="font-medium text-primary-ink hover:underline" data-testid="ticket-continued-link">
            {t('ticketWorkbench.continuedNotice.open', { number: continuedNumber })}
          </a>
        </div>
      )}
      {startedBy ? (
        <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]" data-testid="ticket-started-by">
          {startedBy.name.trim()
            ? t('ticketFeed.startedRequest', { name: startedBy.name })
            : t('ticketFeed.startedRequestUnnamed')}
        </p>
      ) : (
        <article className="group rounded-lg border p-3" data-testid="ticket-description-message" aria-label={t('ticketFocus.descriptionAria', { author })}>
          <div className="mb-1 flex items-center gap-2 text-xs text-muted-foreground max-sm:flex-wrap">
            <span className="font-medium text-foreground max-sm:[overflow-wrap:anywhere]">{author}</span>
            <span>{t('ticketFeed.requester')}</span>
            <time className="ml-auto max-sm:whitespace-nowrap" dateTime={ticket.createdAt} title={formatDateTime(ticket.createdAt)}>
              {formatDateTime(ticket.createdAt, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}
            </time>
            {!compact && canEdit && !editing && (
              <button
                type="button"
                onClick={() => setEditing(true)}
                className="rounded px-1 text-xs text-muted-foreground opacity-0 hover:text-foreground group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100"
                data-testid="ticket-workbench-description-edit-btn"
              >
                {ticket.description ? t('common:actions.edit') : t('ticketWorkbench.description.add')}
              </button>
            )}
          </div>
          {editing && canEdit && !compact ? (
            <div className="space-y-2">
              <textarea
                ref={textareaRef}
                className="w-full rounded-md border bg-background px-2 py-1.5 text-sm"
                rows={4}
                defaultValue={ticket.description ?? ''}
                data-testid="ticket-workbench-description-textarea"
                autoFocus
              />
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setEditing(false)}
                  className="rounded-md border px-2 py-1 text-xs hover:bg-muted"
                  data-testid="ticket-workbench-description-cancel-btn"
                >
                  {t('common:actions.cancel')}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    onSaveDescription(textareaRef.current?.value ?? '');
                    setEditing(false);
                  }}
                  className="rounded-md bg-primary px-2 py-1 text-xs font-medium text-primary-foreground"
                  data-testid="ticket-workbench-description-save-btn"
                >
                  {t('common:actions.save')}
                </button>
              </div>
            </div>
          ) : ticket.description ? (
            <p className="max-w-[72ch] whitespace-pre-wrap text-sm [overflow-wrap:anywhere]">{ticket.description}</p>
          ) : (
            <p className="text-sm italic text-muted-foreground">{t('ticketWorkbench.description.empty')}</p>
          )}
        </article>
      )}
      <TicketFeed
        ticketId={ticket.id}
        focusCommentId={focusCommentId}
        comments={ticket.comments}
        onEditComment={canEdit ? onEditComment : undefined}
        onDeleteComment={canEdit ? onDeleteComment : undefined}
        // The server lets a person change their own comments, and anyone else's
        // (a requester's: delete only) with tickets:manage. TicketFeed itself
        // never offers Edit on a requester's words.
        canManageComment={(c) => canEdit && (canManageAnyComment || (!!currentUserId && c.userId === currentUserId && !isCustomerSide(c)))}
        mergedFromNumbers={mergedFromNumbers}
        embedded
        compact={compact}
      />
    </div>
  );
}
