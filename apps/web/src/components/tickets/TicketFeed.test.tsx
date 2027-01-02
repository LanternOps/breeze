import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';

import TicketFeed from './TicketFeed';
import { parseQueueHash } from './ticketsPageHash';
import type { TicketComment } from './ticketConfig';

let seq = 0;
const makeComment = (overrides: Partial<TicketComment> = {}): TicketComment => ({
  id: `c-${++seq}`,
  userId: 'user-1',
  portalUserId: null,
  authorName: 'Sam',
  authorType: 'user',
  commentType: 'comment',
  content: 'Hello',
  isPublic: true,
  oldValue: null,
  newValue: null,
  createdAt: '2026-06-01T10:00:00.000Z',
  ...overrides
});

describe('TicketFeed requester attribution', () => {
  it('tags a requester-authored comment "Requester", offers Delete but not Edit', () => {
    render(
      <TicketFeed
        comments={[
          makeComment({ id: 'req-portal', authorName: 'Dana', authorType: 'portal', portalUserId: null, userId: null }),
          makeComment({ id: 'req-email', authorName: 'Dana', authorType: 'email', userId: null }),
          makeComment({ id: 'req-pu', authorName: 'Dana', authorType: null, portalUserId: 'pu-1', userId: null }),
          makeComment({ id: 'tech', authorName: 'Sam', authorType: 'internal' }),
        ]}
        onEditComment={vi.fn()}
        onDeleteComment={vi.fn()}
        canManageComment={() => true}
      />
    );
    for (const id of ['req-portal', 'req-email', 'req-pu']) {
      expect(screen.getByTestId(`ticket-comment-requester-${id}`)).toHaveTextContent('Requester');
      expect(screen.queryByTestId(`ticket-comment-edit-${id}`)).toBeNull();
      expect(screen.getByTestId(`ticket-comment-delete-${id}`)).toBeInTheDocument();
    }
    expect(screen.queryByTestId('ticket-comment-requester-tech')).toBeNull();
    expect(screen.getByTestId('ticket-comment-edit-tech')).toBeInTheDocument();
  });

  it('shows an Assist comment on the requester side', () => {
    render(<TicketFeed
      comments={[makeComment({ id: 'assist', authorType: 'assist', userId: null })]}
      onEditComment={vi.fn()} canManageComment={() => true}
    />);
    expect(screen.getByTestId('ticket-comment-requester-assist')).toHaveTextContent('Requester');
    expect(screen.queryByTestId('ticket-comment-edit-assist')).toBeNull();
  });

  it('reveals Edit/Delete on hover and keyboard focus, and keeps them visible on touch', () => {
    render(
      <TicketFeed
        comments={[makeComment({ id: 'tech-2', authorType: 'internal' })]}
        onEditComment={vi.fn()}
        onDeleteComment={vi.fn()}
        canManageComment={() => true}
      />
    );
    expect(screen.getByTestId('ticket-comment-tech-2').className).toContain('group');
    for (const id of ['ticket-comment-edit-tech-2', 'ticket-comment-delete-tech-2']) {
      const cls = screen.getByTestId(id).className;
      expect(cls).toContain('opacity-0');
      expect(cls).toContain('group-hover:opacity-100');
      expect(cls).toContain('group-focus-within:opacity-100');
      expect(cls).toContain('[@media(hover:none)]:opacity-100');
    }
  });
});

describe('TicketFeed', () => {
  it('renders the Internal label on non-public comments only', () => {
    render(
      <TicketFeed
        comments={[
          makeComment({ id: 'pub-1', content: 'Public reply', isPublic: true }),
          makeComment({ id: 'int-1', content: 'Internal note', isPublic: false })
        ]}
      />
    );

    const internal = screen.getByTestId('ticket-comment-int-1');
    expect(internal).toHaveTextContent('Internal');

    const pub = screen.getByTestId('ticket-comment-pub-1');
    expect(pub).toBeInTheDocument();
    expect(pub).not.toHaveTextContent('Internal');
  });

  it('collapses a run of 3 consecutive system events and expands on click', () => {
    render(
      <TicketFeed
        comments={[
          makeComment({ id: 's-1', commentType: 'status_change', oldValue: 'new', newValue: 'open' }),
          makeComment({ id: 's-2', commentType: 'assignment', newValue: 'user-2' }),
          makeComment({ id: 's-3', commentType: 'status_change', oldValue: 'open', newValue: 'pending' })
        ]}
      />
    );

    const collapsed = screen.getByTestId('ticket-feed-system-collapsed');
    expect(collapsed).toHaveTextContent('3 changes');
    // Paper cannot unfold them: there they are written out.
    expect(screen.getByText('Sam changed status: New to Open').closest('.hidden')).toHaveClass('print:block');
    // One child of the feed: a second, hidden one would put the distance of a row below the last one.
    expect(screen.getByTestId('ticket-feed').lastElementChild).toContainElement(screen.getByTestId('ticket-feed-system-collapsed'));

    fireEvent.click(collapsed);

    expect(screen.queryByTestId('ticket-feed-system-collapsed')).toBeNull();
    expect(screen.getByText('Sam changed status: New to Open')).toBeInTheDocument();
    expect(screen.getByText('Sam assigned this ticket')).toBeInTheDocument();
    expect(screen.getByText('Sam changed status: Open to Pending')).toBeInTheDocument();
  });

  it('renders a single system event expanded with no collapse button', () => {
    render(
      <TicketFeed
        comments={[
          makeComment({ id: 's-solo', commentType: 'status_change', oldValue: 'open', newValue: 'pending' })
        ]}
      />
    );

    expect(screen.queryByTestId('ticket-feed-system-collapsed')).toBeNull();
    expect(screen.getByText('Sam changed status: Open to Pending')).toBeInTheDocument();
  });

  it('maps status_change values to display labels', () => {
    render(
      <TicketFeed
        comments={[
          makeComment({ id: 's-map', commentType: 'status_change', authorName: null, oldValue: 'open', newValue: 'pending' })
        ]}
      />
    );

    expect(screen.getByText('System changed status: Open to Pending')).toBeInTheDocument();
  });

  it('renders the empty state for an empty comment list', () => {
    render(<TicketFeed comments={[]} />);
    expect(screen.getByTestId('ticket-feed-empty')).toBeInTheDocument();
    expect(screen.queryByTestId('ticket-feed')).toBeNull();
  });

  it('renders time_entry comments as system lines with their content', () => {
    render(
      <TicketFeed
        comments={[
          makeComment({ id: 'te-1', commentType: 'time_entry', content: 'Todd logged 45m (billable)', authorName: 'Todd' })
        ]}
      />
    );
    expect(screen.getByText(/Todd logged 45m \(billable\)/)).toBeInTheDocument();
  });

  it('renders a fallback label for time_entry comments with empty content', () => {
    render(
      <TicketFeed
        comments={[
          makeComment({ id: 'te-empty', commentType: 'time_entry', content: '', authorName: 'Todd' })
        ]}
      />
    );
    expect(screen.getByText('Todd logged time')).toBeInTheDocument();
  });

  it('renders "Technician logged time" for time_entry comments with empty content and null authorName', () => {
    render(
      <TicketFeed
        comments={[
          makeComment({ id: 'te-noauth', commentType: 'time_entry', content: '', authorName: null })
        ]}
      />
    );
    expect(screen.getByText('Technician logged time')).toBeInTheDocument();
  });

  it('shows an edited badge when editedAt is set', () => {
    render(
      <TicketFeed
        comments={[makeComment({ id: 'ed-1', content: 'hi', editedAt: '2026-06-01T11:00:00.000Z' })]}
      />
    );
    expect(screen.getByTestId('ticket-comment-edited-ed-1')).toBeInTheDocument();
  });

  it('does not show an edited badge when editedAt is absent', () => {
    render(
      <TicketFeed
        comments={[makeComment({ id: 'ed-2', content: 'hi' })]}
      />
    );
    expect(screen.queryByTestId('ticket-comment-edited-ed-2')).toBeNull();
  });

  it('renders a tombstone for a deleted comment and hides the body', () => {
    render(
      <TicketFeed
        comments={[makeComment({ id: 'del-1', content: '', deleted: true })]}
      />
    );
    expect(screen.getByTestId('ticket-comment-deleted-del-1')).toBeInTheDocument();
    expect(screen.queryByTestId('ticket-comment-del-1')).toBeNull();
  });

  it('shows edit and delete controls when canManageComment returns true and handlers are provided', () => {
    const onEdit = vi.fn();
    const onDelete = vi.fn();
    render(
      <TicketFeed
        comments={[makeComment({ id: 'ctrl-1', content: 'hi' })]}
        onEditComment={onEdit}
        onDeleteComment={onDelete}
        canManageComment={() => true}
      />
    );
    expect(screen.getByTestId('ticket-comment-edit-ctrl-1')).toBeInTheDocument();
    expect(screen.getByTestId('ticket-comment-delete-ctrl-1')).toBeInTheDocument();
  });

  it('hides controls when canManageComment returns false', () => {
    render(
      <TicketFeed
        comments={[makeComment({ id: 'ctrl-2', content: 'hi' })]}
        onEditComment={vi.fn()}
        onDeleteComment={vi.fn()}
        canManageComment={() => false}
      />
    );
    expect(screen.queryByTestId('ticket-comment-edit-ctrl-2')).toBeNull();
    expect(screen.queryByTestId('ticket-comment-delete-ctrl-2')).toBeNull();
  });

  it('hides controls when handler props are not provided even if canManageComment returns true', () => {
    render(
      <TicketFeed
        comments={[makeComment({ id: 'ctrl-3', content: 'hi' })]}
        canManageComment={() => true}
      />
    );
    expect(screen.queryByTestId('ticket-comment-edit-ctrl-3')).toBeNull();
    expect(screen.queryByTestId('ticket-comment-delete-ctrl-3')).toBeNull();
  });

  // #9960: the deliverable notes Breeze posts are commentType 'internal', so they
  // render as a comment card — but nobody wrote them, so no Edit/Delete, even
  // for a caller whose canManageComment says yes (tickets:manage).
  it('never offers edit or delete on a system-authored note', () => {
    render(
      <TicketFeed
        comments={[
          makeComment({
            id: 'sys-note', userId: null, authorName: 'Breeze', authorType: 'system',
            originPrincipalKind: 'system', commentType: 'internal', isPublic: false,
            content: 'Internal instructions for this deliverable:',
          }),
          makeComment({ id: 'sys-origin', userId: null, authorType: 'internal', originPrincipalKind: 'system', commentType: 'internal' }),
          makeComment({
            id: 'sys-author', userId: null, authorType: 'system', originPrincipalKind: null, commentType: 'internal',
            attachments: [{
              id: 'sys-att', commentId: 'sys-author', contentType: 'application/pdf',
              byteSize: 10, originalFilename: 'evidence.pdf', createdAt: '2026-08-30T10:00:00.000Z',
            }],
          }),
          makeComment({
            id: 'human', content: 'mine',
            attachments: [{
              id: 'human-att', commentId: 'human', contentType: 'application/pdf',
              byteSize: 10, originalFilename: 'mine.pdf', createdAt: '2026-08-30T10:00:00.000Z',
            }],
          }),
        ]}
        ticketId="t-1"
        onEditComment={vi.fn()}
        onDeleteComment={vi.fn()}
        onDeleteAttachment={vi.fn()}
        canManageComment={() => true}
      />
    );
    expect(screen.getByTestId('ticket-comment-sys-note')).toHaveTextContent('Internal instructions');
    expect(screen.queryByTestId('ticket-comment-edit-sys-note')).toBeNull();
    expect(screen.queryByTestId('ticket-comment-delete-sys-note')).toBeNull();
    expect(screen.queryByTestId('ticket-comment-edit-sys-origin')).toBeNull();
    expect(screen.queryByTestId('ticket-comment-delete-sys-origin')).toBeNull();
    expect(screen.queryByTestId('ticket-comment-edit-sys-author')).toBeNull();
    expect(screen.queryByTestId('ticket-comment-delete-sys-author')).toBeNull();
    // Its attachment renders, but without a delete control.
    expect(screen.getByTestId('ticket-attachment-file-sys-att')).toBeInTheDocument();
    expect(screen.queryByTestId('ticket-attachment-delete-sys-att')).toBeNull();
    expect(screen.getByTestId('ticket-comment-edit-human')).toBeInTheDocument();
    expect(screen.getByTestId('ticket-comment-delete-human')).toBeInTheDocument();
    expect(screen.getByTestId('ticket-attachment-delete-human-att')).toBeInTheDocument();
  });
});

// ─── Inline comment editor ────────────────────────────────────────────────────

describe('TicketFeed inline comment editor', () => {
  it('clicking edit opens an inline textarea pre-filled with comment content', () => {
    const onEdit = vi.fn();
    render(
      <TicketFeed
        comments={[makeComment({ id: 'ed-open', content: 'Original text' })]}
        onEditComment={onEdit}
        onDeleteComment={vi.fn()}
        canManageComment={() => true}
      />
    );

    fireEvent.click(screen.getByTestId('ticket-comment-edit-ed-open'));

    const textarea = screen.getByTestId('ticket-comment-edit-textarea-ed-open');
    expect(textarea).toBeInTheDocument();
    expect(textarea).toHaveValue('Original text');
  });

  it('save calls onEditComment with id and new text, then closes the editor', async () => {
    const onEdit = vi.fn();
    render(
      <TicketFeed
        comments={[makeComment({ id: 'ed-save', content: 'Original text' })]}
        onEditComment={onEdit}
        onDeleteComment={vi.fn()}
        canManageComment={() => true}
      />
    );

    fireEvent.click(screen.getByTestId('ticket-comment-edit-ed-save'));
    const textarea = screen.getByTestId('ticket-comment-edit-textarea-ed-save');
    fireEvent.change(textarea, { target: { value: 'Updated text' } });
    fireEvent.click(screen.getByTestId('ticket-comment-edit-save-ed-save'));

    expect(onEdit).toHaveBeenCalledWith('ed-save', 'Updated text');
    await waitFor(() => {
      expect(screen.queryByTestId('ticket-comment-edit-textarea-ed-save')).toBeNull();
    });
  });

  it('cancel closes the editor without calling onEditComment', () => {
    const onEdit = vi.fn();
    render(
      <TicketFeed
        comments={[makeComment({ id: 'ed-cancel', content: 'Original text' })]}
        onEditComment={onEdit}
        onDeleteComment={vi.fn()}
        canManageComment={() => true}
      />
    );

    fireEvent.click(screen.getByTestId('ticket-comment-edit-ed-cancel'));
    const textarea = screen.getByTestId('ticket-comment-edit-textarea-ed-cancel');
    fireEvent.change(textarea, { target: { value: 'Changed text' } });
    fireEvent.click(screen.getByTestId('ticket-comment-edit-cancel-ed-cancel'));

    expect(onEdit).not.toHaveBeenCalled();
    expect(screen.queryByTestId('ticket-comment-edit-textarea-ed-cancel')).toBeNull();
  });

  it('save is a no-op if draft is unchanged', () => {
    const onEdit = vi.fn();
    render(
      <TicketFeed
        comments={[makeComment({ id: 'ed-noop', content: 'Same text' })]}
        onEditComment={onEdit}
        onDeleteComment={vi.fn()}
        canManageComment={() => true}
      />
    );

    fireEvent.click(screen.getByTestId('ticket-comment-edit-ed-noop'));
    // Don't change the textarea value — leave it as-is
    fireEvent.click(screen.getByTestId('ticket-comment-edit-save-ed-noop'));

    expect(onEdit).not.toHaveBeenCalled();
  });

  it('save is a no-op if draft is empty', () => {
    const onEdit = vi.fn();
    render(
      <TicketFeed
        comments={[makeComment({ id: 'ed-empty', content: 'Some text' })]}
        onEditComment={onEdit}
        onDeleteComment={vi.fn()}
        canManageComment={() => true}
      />
    );

    fireEvent.click(screen.getByTestId('ticket-comment-edit-ed-empty'));
    fireEvent.change(screen.getByTestId('ticket-comment-edit-textarea-ed-empty'), { target: { value: '' } });
    fireEvent.click(screen.getByTestId('ticket-comment-edit-save-ed-empty'));

    expect(onEdit).not.toHaveBeenCalled();
  });

  const open = (id: string) => fireEvent.click(screen.getByTestId(`ticket-comment-edit-${id}`));
  const box = (id: string) => screen.getByTestId(`ticket-comment-edit-textarea-${id}`);
  const type = (id: string, value: string) => fireEvent.change(box(id), { target: { value } });
  const feed = (comments: TicketComment[], onEdit = vi.fn(), canManage: () => boolean = () => true) => (
    <TicketFeed comments={comments} onEditComment={onEdit} canManageComment={canManage} />
  );

  it('typing does not render the comments again', () => {
    const canManage = vi.fn(() => true);
    render(feed([makeComment({ id: 'a' }), makeComment({ id: 'b' })], vi.fn(), canManage));
    open('a');
    canManage.mockClear(); // asked for every comment each time the feed renders
    type('a', 'Hello t');
    type('a', 'Hello there');
    expect(box('a')).toHaveValue('Hello there');
    expect(canManage).not.toHaveBeenCalled();
  });

  it('keeps the draft, the focus and the same box when a comment arrives and the feed is read again', () => {
    const onEdit = vi.fn();
    const mine = makeComment({ id: 'mine', content: 'Original' });
    const { rerender } = render(feed([mine], onEdit));
    open('mine');
    const before = box('mine');
    expect(before).toHaveFocus();
    type('mine', 'Half a sentence');

    rerender(feed([{ ...mine }, makeComment({ id: 'new' })], onEdit));
    rerender(feed([makeComment({ id: 'older' }), { ...mine, content: 'Changed elsewhere' }, makeComment({ id: 'new' })], onEdit));

    expect(box('mine')).toBe(before);
    expect(before).toHaveFocus();
    expect(before).toHaveValue('Half a sentence');
    fireEvent.click(screen.getByTestId('ticket-comment-edit-save-mine'));
    expect(onEdit).toHaveBeenCalledExactlyOnceWith('mine', 'Half a sentence');
  });

  it('skips a save that matches the text the feed now shows', () => {
    const onEdit = vi.fn();
    const mine = makeComment({ id: 'mine', content: 'Original' });
    const { rerender } = render(feed([mine], onEdit));
    open('mine');
    type('mine', 'Same fix');
    rerender(feed([{ ...mine, content: 'Same fix' }], onEdit));
    fireEvent.click(screen.getByTestId('ticket-comment-edit-save-mine'));
    expect(onEdit).not.toHaveBeenCalled();
  });

  it('starts from the saved text after cancel, on Edit pressed again, and on another comment', () => {
    render(feed([makeComment({ id: 'a', content: 'Text A' }), makeComment({ id: 'b', content: 'Text B' })]));
    open('a');
    type('a', 'dropped');
    fireEvent.click(screen.getByTestId('ticket-comment-edit-cancel-a'));
    open('a');
    expect(box('a')).toHaveValue('Text A');
    type('a', 'dropped');
    open('a');
    expect(box('a')).toHaveValue('Text A');
    open('b');
    expect(screen.queryByTestId('ticket-comment-edit-textarea-a')).toBeNull();
    expect(box('b')).toHaveValue('Text B');
    expect(box('b')).toHaveFocus();
  });
});

// ─── Delete confirm dialog ────────────────────────────────────────────────────

describe('TicketFeed delete confirm dialog', () => {
  it('clicking delete opens a ConfirmDialog without calling onDeleteComment', () => {
    const onDelete = vi.fn();
    render(
      <TicketFeed
        comments={[makeComment({ id: 'del-dlg', content: 'Bye' })]}
        onEditComment={vi.fn()}
        onDeleteComment={onDelete}
        canManageComment={() => true}
      />
    );

    fireEvent.click(screen.getByTestId('ticket-comment-delete-del-dlg'));

    // The confirm dialog should appear
    expect(screen.getByText('Delete comment')).toBeInTheDocument();
    expect(onDelete).not.toHaveBeenCalled();
  });

  it('confirming the dialog calls onDeleteComment with the comment id', () => {
    const onDelete = vi.fn();
    render(
      <TicketFeed
        comments={[makeComment({ id: 'del-confirm', content: 'Bye' })]}
        onEditComment={vi.fn()}
        onDeleteComment={onDelete}
        canManageComment={() => true}
      />
    );

    fireEvent.click(screen.getByTestId('ticket-comment-delete-del-confirm'));
    fireEvent.click(screen.getByTestId('ticket-comment-delete-confirm'));

    expect(onDelete).toHaveBeenCalledWith('del-confirm');
  });

  it('cancelling the dialog does NOT call onDeleteComment', async () => {
    const onDelete = vi.fn();
    render(
      <TicketFeed
        comments={[makeComment({ id: 'del-cancel-dlg', content: 'Bye' })]}
        onEditComment={vi.fn()}
        onDeleteComment={onDelete}
        canManageComment={() => true}
      />
    );

    fireEvent.click(screen.getByTestId('ticket-comment-delete-del-cancel-dlg'));
    // Click the Cancel button in the dialog
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

    await waitFor(() => {
      expect(screen.queryByText('Delete comment')).toBeNull();
    });
    expect(onDelete).not.toHaveBeenCalled();
  });
});

describe('TicketFeed attachments (W08 #3902)', () => {
  it('renders an attachment list for a comment that has attachments and nothing for one that does not', () => {
    render(
      <TicketFeed
        ticketId="t-1"
        comments={[
          makeComment({
            id: 'with-att',
            content: 'See photo',
            attachments: [{
              id: 'a-1', commentId: 'with-att', contentType: 'application/pdf',
              byteSize: 10, originalFilename: 'r.pdf', createdAt: '2026-08-30T10:00:00.000Z',
            }],
          }),
          makeComment({ id: 'no-att', content: 'Plain' }),
        ]}
      />
    );

    expect(screen.getByTestId('ticket-attachment-file-a-1')).toBeInTheDocument();
    expect(screen.getByTestId('ticket-comment-no-att')).not.toHaveTextContent('r.pdf');
  });

  it('does not render attachments of a soft-deleted comment', () => {
    render(
      <TicketFeed
        ticketId="t-1"
        comments={[
          makeComment({
            id: 'gone',
            deleted: true,
            attachments: [{
              id: 'a-2', commentId: 'gone', contentType: 'application/pdf',
              byteSize: 10, originalFilename: 'secret.pdf', createdAt: '2026-08-30T10:00:00.000Z',
            }],
          }),
        ]}
      />
    );

    expect(screen.queryByTestId('ticket-attachment-file-a-2')).toBeNull();
  });
});

describe('TicketFeed — comments moved by a merge (#8972)', () => {
  it('marks a moved comment "from <number>" using the resolved number', () => {
    render(
      <TicketFeed
        comments={[
          makeComment({ id: 'moved-1', mergedFromTicketId: 'tk-src' }),
          makeComment({ id: 'native-1', mergedFromTicketId: null }),
        ]}
        mergedFromNumbers={{ 'tk-src': 'T-2026-0007' }}
      />
    );
    expect(screen.getByTestId('ticket-comment-merged-from-moved-1')).toHaveTextContent('from T-2026-0007');
    expect(screen.queryByTestId('ticket-comment-merged-from-native-1')).toBeNull();
  });

  it('falls back to "from a merged ticket" while the number is unresolved', () => {
    render(<TicketFeed comments={[makeComment({ id: 'moved-2', mergedFromTicketId: 'tk-unknown' })]} />);
    expect(screen.getByTestId('ticket-comment-merged-from-moved-2')).toHaveTextContent('from a merged ticket');
  });
});

describe('TicketFeed AI reply badge', () => {
  it('staff feed shows approved by', () => {
    render(
      <TicketFeed
        comments={[
          makeComment({ id: 'ai-1', authorName: 'Breeze', userId: null, authorType: 'ai_agent', originPrincipalKind: 'ai_agent', replyApprovedByName: 'Tess Tech' }),
          makeComment({ id: 'human-1', authorName: 'Sam', replyApprovedByName: null }),
        ]}
      />
    );
    expect(screen.getByTestId('ticket-feed-ai-reply-badge')).toHaveTextContent('AI assistant · approved by Tess Tech');
    expect(screen.getAllByTestId('ticket-feed-ai-reply-badge')).toHaveLength(1);
  });
});

describe('TicketFeed compact thread', () => {
  const mixed = [
    makeComment({ id: 'public', content: 'Public reply', attachments: [{
      id: 'file', commentId: 'public', contentType: 'application/pdf', byteSize: 10,
      originalFilename: 'reply.pdf', createdAt: '2026-08-30T10:00:00.000Z',
    }] }),
    makeComment({ id: 'note', isPublic: false, content: 'Internal note' }),
    makeComment({ id: 'internal', commentType: 'internal' }),
    makeComment({ id: 'auto', originPrincipalKind: 'system' }),
    makeComment({ id: 'event', commentType: 'system', content: 'Ticket event' }),
  ];
  const props = {
    ticketId: 't1', comments: mixed, canManageComment: () => true,
    onEditComment: vi.fn(), onDeleteComment: vi.fn(), onDeleteAttachment: vi.fn(),
  };

  it('keeps the full feed structure and controls by default', () => {
    const { container, rerender } = render(<TicketFeed {...props} />);
    const html = container.innerHTML;
    expect(screen.getByTestId('ticket-feed').children).toHaveLength(5);
    expect(screen.getByText('Internal note')).toBeInTheDocument();
    expect(screen.getByText('Ticket event')).toBeInTheDocument();
    expect(screen.getByTestId('ticket-comment-edit-public')).toBeInTheDocument();
    expect(screen.getByTestId('ticket-comment-delete-public')).toBeInTheDocument();
    expect(screen.getByTestId('ticket-attachment-delete-file')).toBeInTheDocument();
    rerender(<TicketFeed {...props} compact={false} />);
    expect(container.innerHTML).toBe(html);
  });

  it('shows only public messages and their attachments without any edit or delete controls', () => {
    render(<TicketFeed {...props} compact />);
    expect(screen.getByTestId('ticket-feed').children).toHaveLength(1);
    expect(screen.getByText('Public reply')).toBeInTheDocument();
    expect(screen.getByTestId('ticket-attachment-file-file')).toBeInTheDocument();
    expect(screen.queryByTestId(/ticket-(comment|attachment)-(edit|delete)-/)).toBeNull();
  });

  it('shows the empty state when all rows are hidden', () => {
    render(<TicketFeed compact comments={mixed.slice(1)} />);
    expect(screen.getByTestId('ticket-feed-empty')).toBeInTheDocument();
  });

  it.each([40, 41])('reveals %i public messages in groups of 20, newest group first', (count) => {
    const messages = Array.from({ length: count }, (_, i) => makeComment({ content: 'Reply ' + (i + 1) }));
    const comments = [...messages, ...mixed.slice(1)];
    const { rerender } = render(<TicketFeed compact ticketId="t1" comments={comments} />);
    const shown = () => screen.getAllByText(/^Reply /).map(el => el.textContent);
    expect(shown()).toEqual(messages.slice(-20).map(c => c.content));
    const earlier = screen.getByTestId('ticket-feed-show-earlier');
    expect(earlier).toHaveTextContent('Show earlier');
    fireEvent.click(earlier);
    expect(shown()).toEqual(messages.slice(-40).map(c => c.content));
    if (count > 40) fireEvent.click(screen.getByTestId('ticket-feed-show-earlier'));
    expect(shown()).toHaveLength(count);
    expect(screen.queryByTestId('ticket-feed-show-earlier')).toBeNull();
    rerender(<TicketFeed compact ticketId="t2" comments={comments} />);
    expect(shown()).toHaveLength(20);
  });
});

// jsdom has no layout. The thread starts 100px down the screen, is 400px tall
// and 3000px deep; message n sits 300 + n * 100px into it. The app frame
// around it hides overflow, as DashboardLayout's root does.
const THREAD_TOP = 100;
const THREAD_HEIGHT = 400;
const THREAD_DEPTH = 3000;
const ROW_HEIGHT = 80;

function inThread(node: ReactNode) {
  return (
    <div data-testid="app-frame" style={{ overflow: 'hidden', overflowY: 'hidden' }}>
      <div data-testid="thread" style={{ overflowY: 'auto' }}>{node}</div>
    </div>
  );
}

function installThreadGeometry() {
  let thread: HTMLElement | null = null;
  let scrollTop = 0;
  const rowOffset = (el: Element) => {
    const rows = [...(thread?.querySelectorAll('[data-testid^="ticket-comment-"]') ?? [])]
      .filter(r => /^ticket-comment-[^-]+$/.test(r.getAttribute('data-testid') ?? '') || r === el);
    return 300 + rows.indexOf(el) * 100;
  };
  const spy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const at = (top: number, height: number) =>
      ({ top, bottom: top + height, height, left: 0, right: 0, width: 0, x: 0, y: top, toJSON: () => ({}) }) as DOMRect;
    if (this === thread) return at(THREAD_TOP, THREAD_HEIGHT);
    if (thread?.contains(this) && this.dataset.testid?.startsWith('ticket-comment-')) {
      return at(THREAD_TOP + rowOffset(this) - scrollTop, ROW_HEIGHT);
    }
    return at(0, 0);
  });
  // jsdom lays nothing out; every element counts as rendered here.
  const rects = vi.spyOn(HTMLElement.prototype, 'getClientRects').mockImplementation(function (this: HTMLElement) {
    return [this.getBoundingClientRect()] as unknown as DOMRectList;
  });
  return {
    attach(el: HTMLElement, frame: HTMLElement) {
      thread = el;
      const sets: number[] = [];
      const frameSets: number[] = [];
      Object.defineProperty(el, 'clientHeight', { configurable: true, get: () => THREAD_HEIGHT });
      Object.defineProperty(el, 'scrollHeight', { configurable: true, get: () => THREAD_DEPTH });
      Object.defineProperty(el, 'scrollTop', { configurable: true, get: () => scrollTop, set: (v: number) => { sets.push(v); scrollTop = v; } });
      Object.defineProperty(frame, 'clientHeight', { configurable: true, get: () => 900 });
      Object.defineProperty(frame, 'scrollHeight', { configurable: true, get: () => 1200 });
      Object.defineProperty(frame, 'scrollTop', { configurable: true, get: () => 0, set: (v: number) => { frameSets.push(v); } });
      return { el, sets, frameSets };
    },
    /** Where the thread must land to center `row`, whatever it shows now. */
    centeredFor(row: Element) {
      return Math.min(THREAD_DEPTH - THREAD_HEIGHT, Math.max(0, rowOffset(row) - (THREAD_HEIGHT - ROW_HEIGHT) / 2));
    },
    restore: () => { spy.mockRestore(); rects.mockRestore(); },
  };
}

describe.each([false, true])('conversation metadata (compact=%s)', compact => {
  it('shows the channel as muted text with the time only for external channels', () => {
    const channels = ['email', 'assist', 'portal', 'console', null, undefined] as const;
    render(<TicketFeed compact={compact} comments={channels.map((channel, i) =>
      makeComment({ id: String(i), channel, authorName: 'Dana', createdAt: '2026-06-01T10:38:00' })
    )} />);
    for (const [i, label] of ['Email', 'Breeze Assist', 'Portal'].entries()) {
      const header = screen.getByTestId(`ticket-comment-${i}`).firstElementChild!;
      expect(header).toHaveTextContent('Dana');
      expect(header.querySelector('[title]')).toHaveTextContent(new RegExp(`^${label} · .*10:38`));
      expect(header).toHaveClass('text-muted-foreground');
      expect(header.querySelector('[title]')?.className).not.toContain('text-');
    }
    for (const i of [3, 4, 5]) expect(screen.getByTestId(`ticket-comment-${i}`)).not.toHaveTextContent('·');
  });

  it('centers and briefly marks a hash target once when it arrives, including older messages', () => {
    vi.useFakeTimers();
    const scrollIntoView = vi.fn();
    const original = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = scrollIntoView;
    const geometry = installThreadGeometry();
    try {
      const comments = Array.from({ length: 21 }, (_, i) => makeComment({ id: String(i) }));
      const focusCommentId = parseQueueHash('T-1&comment=older').comment;
      const feed = (id: string | null) => inThread(<TicketFeed compact={compact} comments={[...comments]} focusCommentId={id} />);
      const { rerender } = render(feed(null));
      const thread = geometry.attach(screen.getByTestId('thread'), screen.getByTestId('app-frame'));
      rerender(feed(focusCommentId));
      expect(thread.sets).toHaveLength(0);
      comments.unshift(makeComment({ id: 'older' }));
      rerender(feed(focusCommentId));
      const target = screen.getByTestId('ticket-comment-older');
      expect(thread.sets).toEqual([geometry.centeredFor(target)]);
      expect(target).toHaveAttribute('data-focused', 'true');
      act(() => vi.advanceTimersByTime(3000));
      rerender(feed(focusCommentId));
      expect(target).not.toHaveAttribute('data-focused');
      expect(thread.sets).toHaveLength(1);
      rerender(feed('20'));
      const second = screen.getByTestId('ticket-comment-20');
      expect(second).toHaveAttribute('data-focused', 'true');
      expect(thread.sets).toHaveLength(2);
      expect(thread.sets[1]).toBe(geometry.centeredFor(second));

      thread.sets.length = 0;
      rerender(feed('19'));
      comments.push(makeComment({ id: 'new' }));
      rerender(feed('19'));
      expect(thread.sets).toHaveLength(1);
      rerender(feed(null));
      rerender(feed('19'));
      expect(thread.sets).toHaveLength(2);
      expect(thread.frameSets).toHaveLength(0);
      expect(scrollIntoView).not.toHaveBeenCalled();
    } finally {
      geometry.restore();
      HTMLElement.prototype.scrollIntoView = original;
      vi.useRealTimers();
    }
  });

  it('brings a linked message into view inside the thread only, never by scrollIntoView (#14036)', () => {
    // scrollIntoView also scrolls overflow-hidden ancestors: the app frame
    // (DashboardLayout's h-screen overflow-hidden root) moved by 152px.
    const scrollIntoView = vi.fn();
    const original = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = scrollIntoView;
    const geometry = installThreadGeometry();
    try {
      const comments = Array.from({ length: 12 }, (_, i) => makeComment({ id: `m${i}` }));
      const feed = (id: string | null) => inThread(<TicketFeed compact={compact} comments={comments} focusCommentId={id} />);
      const { rerender } = render(feed(null));
      const thread = geometry.attach(screen.getByTestId('thread'), screen.getByTestId('app-frame'));

      rerender(feed('m9'));
      const target = screen.getByTestId('ticket-comment-m9');
      expect(scrollIntoView).not.toHaveBeenCalled();
      expect(thread.sets).toEqual([geometry.centeredFor(target)]);
      expect(thread.el.scrollTop).toBeGreaterThan(0);
      expect(thread.frameSets).toHaveLength(0);
      const top = target.getBoundingClientRect().top - thread.el.getBoundingClientRect().top;
      expect(top).toBeGreaterThanOrEqual(0);
      expect(top + ROW_HEIGHT).toBeLessThanOrEqual(THREAD_HEIGHT);
      expect(target).toHaveAttribute('data-focused', 'true');

      // A second link on the same open ticket moves to the new message.
      rerender(feed('m2'));
      expect(thread.sets).toEqual([geometry.centeredFor(target), geometry.centeredFor(screen.getByTestId('ticket-comment-m2'))]);
      expect(screen.getByTestId('ticket-comment-m2')).toHaveAttribute('data-focused', 'true');
    } finally {
      geometry.restore();
      HTMLElement.prototype.scrollIntoView = original;
    }
  });
});

it('uses explicit roles for attribution and protects customer words from edits', () => {
  const roles = ['requester', 'participant', 'technician', 'ai_assistant', 'system'] as const;
  const comments = roles.map((authorRole, i) =>
    makeComment({ id: authorRole, authorRole, authorType: i < 3 ? 'user' : 'assist' })
  );
  comments.push(makeComment({ id: 'assist-tech', authorRole: 'technician', authorType: 'assist' }));
  render(<TicketFeed comments={comments} canManageComment={() => true} onEditComment={vi.fn()} />);
  for (const role of roles.slice(0, 2)) expect(screen.queryByTestId(`ticket-comment-edit-${role}`)).toBeNull();
  // Only the requester is tagged Requester; another person at the customer is named, not tagged.
  expect(screen.getByTestId('ticket-comment-requester-requester')).toBeInTheDocument();
  expect(screen.queryByTestId('ticket-comment-requester-participant')).toBeNull();
  for (const role of roles.slice(2)) expect(screen.queryByTestId(`ticket-comment-requester-${role}`)).toBeNull();
  expect(screen.queryByTestId('ticket-comment-requester-assist-tech')).toBeNull();
  expect(screen.getByTestId('ticket-comment-edit-technician')).toBeInTheDocument();
  expect(screen.queryByTestId('ticket-comment-edit-ai_assistant')).toBeNull();
});
