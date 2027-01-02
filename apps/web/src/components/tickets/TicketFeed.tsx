import { useEffect, useRef, useMemo, useState } from 'react';
import '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';
import { scrollWithinNearest } from '@/lib/scrollWithin';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { statusConfig, type TicketComment, type TicketStatus } from './ticketConfig';
import { formatDateTime, formatTime } from '@/lib/dateTimeFormat';
import { TicketAttachmentList } from './TicketAttachments';

const SYSTEM_TYPES = new Set(['status_change', 'assignment', 'system', 'time_entry']);

/**
 * #9960: a note Breeze posted itself (the deliverable instructions,
 * awaiting-evidence and auto-evidence notes) renders as an ordinary internal
 * comment card, but it has no author — never offer Edit/Delete on it. The API
 * refuses the write too (409 SYSTEM_COMMENT_READ_ONLY); this keeps the
 * controls from appearing at all, whatever `canManageComment` says.
 */
function isSystemAuthored(c: TicketComment): boolean {
  return c.authorType === 'system' || c.originPrincipalKind === 'system';
}

/**
 * Written by the requester through Assist, through the portal (authorType 'portal', or a
 * portal login on the row) or by email ('email', inbound replies and imports).
 * Their words are theirs: a tech may delete them (redaction) but never edit.
 */
export function isRequesterAuthored(c: TicketComment): boolean {
  return c.authorType === 'assist' || c.authorType === 'portal' || c.authorType === 'email' || Boolean(c.portalUserId);
}

export function isCustomerSide(c: TicketComment): boolean {
  return c.authorRole == null
    ? isRequesterAuthored(c)
    : c.authorRole === 'requester' || c.authorRole === 'participant';
}

/** The time, with how the message came ("Email · Jun 1, 10:38") as quiet text:
 *  no colour of its own. `console` and an unknown channel show the time only. */
function CommentTime({ comment }: { comment: TicketComment }) {
  const { t } = useTranslation('tickets');
  const { channel, createdAt } = comment;
  const label = channel === 'assist' ? t('ticketFeed.channel.assist')
    : channel === 'email' ? t('ticketFeed.channel.email')
    : channel === 'portal' ? t('ticketFeed.channel.portal') : null;
  const time = formatDateTime(createdAt, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  return (
    <span className="ml-auto max-sm:whitespace-nowrap" title={formatDateTime(createdAt)}>
      {label ? `${label} · ${time}` : time}
    </span>
  );
}

// Comment actions: revealed on hover and keyboard focus, always shown where
// there is no hover (touch).
const ACTION_REVEAL = 'opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100';

type TFunction = ReturnType<typeof useTranslation>['t'];

function systemLine(c: TicketComment, t: TFunction): string {
  if (c.commentType === 'status_change') {
    const from = statusConfig[c.oldValue as TicketStatus] ? t(/* i18n-dynamic */ `ticketFeed.status.${c.oldValue}`) : c.oldValue;
    const to = statusConfig[c.newValue as TicketStatus] ? t(/* i18n-dynamic */ `ticketFeed.status.${c.newValue}`) : c.newValue;
    return t('ticketFeed.system.statusChanged', {
      author: c.authorName ?? t('ticketFeed.system.systemAuthor'),
      from,
      to,
    });
  }
  if (c.commentType === 'assignment') {
    return c.newValue
      ? t('ticketFeed.system.assigned', { author: c.authorName ?? t('ticketFeed.system.systemAuthor') })
      : t('ticketFeed.system.unassigned', { author: c.authorName ?? t('ticketFeed.system.systemAuthor') });
  }
  if (c.commentType === 'time_entry') {
    return c.content || t('ticketFeed.system.loggedTime', { author: c.authorName ?? t('ticketFeed.system.technicianAuthor') });
  }
  return c.content || t('ticketFeed.system.systemEvent');
}

type FeedBlock = { kind: 'comment'; item: TicketComment } | { kind: 'system-run'; items: TicketComment[] };

function groupFeed(comments: TicketComment[]): FeedBlock[] {
  const blocks: FeedBlock[] = [];
  for (const c of comments) {
    if (SYSTEM_TYPES.has(c.commentType)) {
      const last = blocks[blocks.length - 1];
      if (last?.kind === 'system-run') last.items.push(c);
      else blocks.push({ kind: 'system-run', items: [c] });
    } else {
      blocks.push({ kind: 'comment', item: c });
    }
  }
  return blocks;
}

function SystemRun({ items }: { items: TicketComment[] }) {
  const { t } = useTranslation('tickets');
  const [open, setOpen] = useState(items.length < 3);
  return (
    // One box: the distance to the next row counts from it.
    <div>
    {!open && (
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="px-1 text-xs text-muted-foreground hover:text-foreground"
        data-testid="ticket-feed-system-collapsed"
      >
        {t('ticketFeed.system.collapsed', { count: items.length })}
      </button>
    )}
    {/* Paper cannot unfold them. */}
    <div className={open ? 'space-y-1' : 'hidden space-y-1 print:block'}>
      {items.map((c) => (
        <div key={c.id} className="flex items-baseline gap-2 px-1 text-xs text-muted-foreground">
          <span className="[overflow-wrap:anywhere]">{systemLine(c, t)}</span>
          <span className="max-sm:shrink-0 max-sm:whitespace-nowrap" title={formatDateTime(c.createdAt)}>{formatTime(c.createdAt, { hour: '2-digit', minute: '2-digit' })}</span>
        </div>
      ))}
    </div>
    </div>
  );
}

interface FeedProps {
  /** W08 #3902 — needed to build the authenticated attachment content URL.
   *  Optional so existing callers keep compiling; attachments simply do not
   *  render without it. */
  ticketId?: string;
  comments: TicketComment[];
  onEditComment?: (id: string, content: string) => void;
  onDeleteComment?: (id: string) => void;
  /** NOT passed by TicketWorkbench today, so `canDelete` is false there and the
   *  delete control does not render in the web app. This is the plan's scope,
   *  not an oversight: Task 17 specifies the control and its gate at the
   *  COMPONENT level only (covered by TicketAttachments.test.tsx) and no task
   *  wires a workbench-level delete handler. The API route
   *  (DELETE /tickets/:id/attachments/:attachmentId) is complete and tested;
   *  wiring a caller is follow-up work (W08A review). */
  onDeleteAttachment?: (attachmentId: string) => void;
  canManageComment?: (c: TicketComment) => boolean;
  /** #8972: display numbers of the tombstones comments were moved from, keyed
   *  by `mergedFromTicketId`. A missing entry renders "from a merged ticket". */
  mergedFromNumbers?: Record<string, string>;
  /** Inside the focus conversation, which already pads the thread. */
  embedded?: boolean;
  compact?: boolean;
  focusCommentId?: string | null;
}

export default function TicketFeed(props: FeedProps) {
  return props.compact ? <CompactFeed key={props.ticketId} {...props} /> : <FeedRows {...props} />;
}

const COMPACT_BATCH = 20;

function CompactFeed({ ticketId, focusCommentId, comments, mergedFromNumbers, embedded }: FeedProps) {
  const { t } = useTranslation('tickets');
  const [limit, setLimit] = useState(COMPACT_BATCH);
  const messages = useMemo(() => comments.filter(
    c => c.isPublic && c.commentType === 'comment' && !isSystemAuthored(c)
  ), [comments]);

  const targetIndex = focusCommentId ? messages.findIndex(c => c.id === focusCommentId) : -1;
  const visible = targetIndex < 0 ? limit : Math.max(limit, messages.length - targetIndex);

  // Share the row renderer without forwarding any mutation handlers.
  return (
    <>
      {messages.length > visible && (
        <button
          type="button"
          className="w-full rounded-md border px-3 py-1.5 text-sm font-medium hover:bg-muted"
          data-testid="ticket-feed-show-earlier"
          onClick={() => setLimit(visible + COMPACT_BATCH)}
        >
          {t('ticketFeed.showEarlier')}
        </button>
      )}
      <FeedRows
        ticketId={ticketId}
        focusCommentId={focusCommentId}
        comments={messages.slice(-visible)}
        mergedFromNumbers={mergedFromNumbers}
        embedded={embedded}
      />
    </>
  );
}

interface EditSession { id: string; content: string }

/** Owns its draft, so a key typed here does not render the whole feed again. */
function CommentEditor({ session, onCancel, onSave }: { session: EditSession; onCancel: () => void; onSave: (draft: string) => void }) {
  const { t } = useTranslation('tickets');
  const [draft, setDraft] = useState(session.content);
  // Edit pressed again on the open comment starts over from its saved text.
  useEffect(() => setDraft(session.content), [session]);
  return (
    <div className="space-y-2 mt-1">
      <textarea
        className="w-full rounded-md border bg-background px-2 py-1.5 text-sm"
        rows={3}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        data-testid={`ticket-comment-edit-textarea-${session.id}`}
        autoFocus
      />
      <div className="flex justify-end gap-2">
        <button
          type="button"
          onClick={onCancel}
          className="rounded-md border px-2 py-1 text-xs hover:bg-muted"
          data-testid={`ticket-comment-edit-cancel-${session.id}`}
        >
          {t('common:actions.cancel')}
        </button>
        <button
          type="button"
          onClick={() => onSave(draft)}
          className="rounded-md bg-primary px-2 py-1 text-xs font-medium text-primary-foreground"
          data-testid={`ticket-comment-edit-save-${session.id}`}
        >
          {t('common:actions.save')}
        </button>
      </div>
    </div>
  );
}

function FeedRows({
  focusCommentId,
  ticketId,
  comments,
  onEditComment,
  onDeleteComment,
  onDeleteAttachment,
  canManageComment,
  mergedFromNumbers,
  embedded = false,
}: FeedProps) {
  const { t } = useTranslation('tickets');
  const blocks = useMemo(() => groupFeed(comments), [comments]);
  const [editing, setEditing] = useState<EditSession | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const target = useRef<HTMLDivElement>(null);
  const lastFocused = useRef<string | null>(null);
  const [highlight, setHighlight] = useState<string | null>(null);

  useEffect(() => {
    if (!focusCommentId) {
      lastFocused.current = null;
      return;
    }
    if (!target.current || lastFocused.current === focusCommentId) return;
    lastFocused.current = focusCommentId;
    // Not scrollIntoView: it also scrolls the app frame, which hides overflow (#14036).
    scrollWithinNearest(target.current);
    setHighlight(focusCommentId);
  }, [focusCommentId, comments]);

  useEffect(() => {
    if (!highlight) return;
    const timer = window.setTimeout(() => setHighlight(null), 1500);
    return () => window.clearTimeout(timer);
  }, [highlight]);

  if (comments.length === 0) {
    return <p className={cn('text-sm text-muted-foreground', embedded ? 'px-1 py-2' : 'px-4 py-8 text-center')} data-testid="ticket-feed-empty">{t('ticketFeed.empty')}</p>;
  }

  const canManage = (c: TicketComment): boolean => !isSystemAuthored(c) && Boolean(canManageComment?.(c));
  const canEdit = (c: TicketComment): boolean => canManage(c) && !isRequesterAuthored(c) && !isCustomerSide(c);

  const saveEdit = (id: string, originalContent: string, draft: string) => {
    if (draft.trim() && draft !== originalContent) onEditComment?.(id, draft);
    setEditing(null);
  };

  return (
    <>
      <div className={cn('space-y-3', !embedded && 'p-4')} data-testid="ticket-feed">
        {blocks.map((b, i) =>
          b.kind === 'system-run' ? (
            <SystemRun key={`run-${i}`} items={b.items} />
          ) : b.item.deleted ? (
            <div
              key={b.item.id}
              className="rounded-lg border border-dashed p-3 text-sm italic text-muted-foreground [overflow-wrap:anywhere]"
              data-testid={`ticket-comment-deleted-${b.item.id}`}
            >
              {t('ticketFeed.commentDeleted', { author: b.item.authorName ?? t('ticketFeed.commentFallback') })}
            </div>
          ) : (
            <div
              key={b.item.id}
              ref={b.item.id === focusCommentId ? target : undefined}
              data-focused={highlight === b.item.id || undefined}
              className={cn(
                'group rounded-lg border p-3 transition-shadow data-[focused=true]:ring-2 data-[focused=true]:ring-ring',
                // The amber wash re-points muted ink at the foreground: grey
                // --muted-foreground is 4.2–4.4:1 on it in light.
                !b.item.isPublic && 'border-warning/30 bg-warning/10 [--muted-foreground:var(--foreground)_/_0.7]'
              )}
              data-testid={`ticket-comment-${b.item.id}`}
            >
              <div className="mb-1 flex items-center gap-2 text-xs text-muted-foreground max-sm:flex-wrap">
                <span className="font-medium text-foreground max-sm:[overflow-wrap:anywhere]">{b.item.authorName ?? (isCustomerSide(b.item) ? t('ticketFeed.requester') : t('ticketFeed.technician'))}</span>
                {isCustomerSide(b.item) && b.item.authorRole !== 'participant' && b.item.authorName && (
                  // Same tag as message 1 (the description): who is speaking.
                  <span data-testid={`ticket-comment-requester-${b.item.id}`}>{t('ticketFeed.requester')}</span>
                )}
                {b.item.mergedFromTicketId && (
                  <span data-testid={`ticket-comment-merged-from-${b.item.id}`}>
                    {mergedFromNumbers?.[b.item.mergedFromTicketId]
                      ? t('ticketFeed.mergedFrom', { number: mergedFromNumbers[b.item.mergedFromTicketId] })
                      : t('ticketFeed.mergedFromUnknown')}
                  </span>
                )}
                {b.item.originPrincipalKind === 'ai_agent' && b.item.isPublic && b.item.replyApprovedByName && (
                  <span className="[overflow-wrap:anywhere]" data-testid="ticket-feed-ai-reply-badge">
                    {t('ticketFeed.aiReplyBadge')} · {t('ticketFeed.aiReplyApprovedBy', { name: b.item.replyApprovedByName })}
                  </span>
                )}
                {!b.item.isPublic && <span className="font-medium text-warning-ink">{t('ticketFeed.internal')}</span>}
                {b.item.editedAt && (
                  <span data-testid={`ticket-comment-edited-${b.item.id}`} title={formatDateTime(b.item.editedAt)}>{t('ticketFeed.edited')}</span>
                )}
                <CommentTime comment={b.item} />
                {canEdit(b.item) && onEditComment && (
                  <button
                    type="button"
                    className={cn('text-xs hover:text-foreground', ACTION_REVEAL)}
                    data-testid={`ticket-comment-edit-${b.item.id}`}
                    onClick={() => setEditing({ id: b.item.id, content: b.item.content })}
                  >
                    {t('common:actions.edit')}
                  </button>
                )}
                {canManage(b.item) && onDeleteComment && (
                  <button
                    type="button"
                    className={cn('text-xs hover:text-destructive-ink', ACTION_REVEAL)}
                    data-testid={`ticket-comment-delete-${b.item.id}`}
                    onClick={() => setConfirmDeleteId(b.item.id)}
                  >
                    {t('common:actions.delete')}
                  </button>
                )}
              </div>
              {editing?.id === b.item.id ? (
                <CommentEditor
                  session={editing}
                  onCancel={() => setEditing(null)}
                  onSave={(draft) => saveEdit(b.item.id, b.item.content, draft)}
                />
              ) : (
                <p className="max-w-[72ch] whitespace-pre-wrap text-sm [overflow-wrap:anywhere]">{b.item.content}</p>
              )}
              {/* W08 #3902. A soft-deleted comment renders through the branch
                  above and therefore never reaches this line — its photos go
                  with its text. */}
              {ticketId && (
                <TicketAttachmentList
                  ticketId={ticketId}
                  commentId={b.item.id}
                  attachments={b.item.attachments ?? []}
                  canDelete={Boolean(onDeleteAttachment) && canManage(b.item)}
                  onDelete={onDeleteAttachment}
                />
              )}
            </div>
          )
        )}
      </div>
      <ConfirmDialog
        open={confirmDeleteId !== null}
        onClose={() => setConfirmDeleteId(null)}
        onConfirm={() => {
          if (confirmDeleteId) {
            onDeleteComment?.(confirmDeleteId);
          }
          setConfirmDeleteId(null);
        }}
        title={t('ticketFeed.deleteDialog.title')}
        message={t('ticketFeed.deleteDialog.message')}
        confirmLabel={t('common:actions.delete')}
        variant="destructive"
        confirmTestId="ticket-comment-delete-confirm"
      />
    </>
  );
}
