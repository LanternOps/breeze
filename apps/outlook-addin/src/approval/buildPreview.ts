/**
 * Outlook write-preview builder. The only mutating tool is draft_reply, and an
 * email draft has no before/after grid, so it uses the `text` WritePreview
 * variant: the full reply prose is shown on the Apply/Reject card so the user
 * approves the ACTUAL email body (not a one-line summary) before it is staged —
 * this is the highest-stakes action in the host. Any unknown tool still
 * collapses to the generic `summary` variant.
 *
 * draft_reply writes to whatever item is open, so the card also names the
 * message the reply is for (subject and sender, read when the change is
 * proposed) and carries a targetCheck: Apply is refused when a different item
 * is open by then.
 */
import type { TargetCheck, WritePreview } from '@breeze/office-addin-core';
import { requireString } from '../tools/helpers';
import { getMailboxItemOrNull, type MailboxItem } from '../tools/mailbox';

const ITEM_CHANGED =
  'The open email changed after this reply was proposed, so the draft was not created.';

/** Subject and sender of a read-mode item; compose items expose neither synchronously. */
function describeItem(item: MailboxItem | undefined): string | null {
  if (!item) return null;
  if (typeof item.body?.setAsync === 'function') return 'the draft being written';
  const subject = typeof item.subject === 'string' && item.subject.trim() ? item.subject.trim() : '(no subject)';
  const from = item.from;
  const sender =
    from && typeof from.emailAddress === 'string'
      ? from.displayName && from.displayName !== from.emailAddress
        ? `${from.displayName} <${from.emailAddress}>`
        : from.emailAddress
      : null;
  return sender ? `"${subject}" from ${sender}` : `"${subject}"`;
}

/**
 * Bind to the item open now. The host replaces `mailbox.item` on an item
 * switch (pinned pane), so object identity is the primary signal; the message
 * id, when the host exposes one, is compared too.
 */
function captureItemCheck(item: MailboxItem | undefined): TargetCheck {
  const messageId = item?.internetMessageId;
  return async () => {
    const now = getMailboxItemOrNull();
    if (!item || now !== item) return ITEM_CHANGED;
    if (messageId !== undefined && now.internetMessageId !== messageId) return ITEM_CHANGED;
    return null;
  };
}

export async function buildOutlookPreview(
  toolName: string,
  input: Record<string, unknown>,
): Promise<WritePreview> {
  if (toolName === 'draft_reply') {
    const body = requireString(input, 'body');
    const replyAll = input.replyAll === true;
    const item = getMailboxItemOrNull();
    const mode = replyAll ? 'Reply all' : 'Reply';
    const about = describeItem(item);
    return {
      kind: 'text',
      toolName,
      target: about ? `${mode} to ${about}` : mode,
      after: body,
      targetCheck: captureItemCheck(item),
    };
  }
  return { kind: 'summary', toolName, target: '', description: `Run ${toolName}` };
}
