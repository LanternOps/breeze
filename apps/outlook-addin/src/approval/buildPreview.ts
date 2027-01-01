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
 *
 * In a draft the text goes in at the cursor. Outlook puts it in place of
 * selected text, so the card shows that text as "Before"; for a rewrite it
 * shows the whole draft. Apply is refused when that text is no longer the one
 * on the card, so nothing unseen is replaced.
 */
import type { TargetCheck, WritePreview } from '@breeze/office-addin-core';
import { requireString } from '../tools/helpers';
import {
  getMailboxItemOrNull,
  isDraft,
  readBodyText,
  readSelectedDraftText,
  type MailboxItem,
} from '../tools/mailbox';

const ITEM_CHANGED =
  'The open email changed after this reply was proposed, so the draft was not created.';
const DRAFT_CHANGED = 'The draft changed after this text was proposed, so it was not replaced.';
const SELECTION_CHANGED =
  'The text selected in your draft changed after this text was proposed, so it was not replaced.';

/** Subject and sender of a read-mode item; compose items go through draftPreview. */
function describeItem(item: MailboxItem | undefined): string | null {
  if (!item) return null;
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

async function draftPreview(
  toolName: string,
  item: MailboxItem,
  after: string,
  replaceDraft: boolean,
): Promise<WritePreview> {
  const sameItem = captureItemCheck(item);
  if (replaceDraft) {
    const before = await readBodyText(item);
    return {
      kind: 'text',
      toolName,
      target: 'Replaces your draft',
      before,
      after,
      targetCheck: async () =>
        (await sameItem()) ?? ((await readBodyText(item)) === before ? null : DRAFT_CHANGED),
    };
  }
  const selected = await readSelectedDraftText(item);
  return {
    kind: 'text',
    toolName,
    target: selected
      ? 'Replaces the text selected in your draft'
      : selected === null
        ? 'Inserted in your draft, at the cursor or at the top; selected text is replaced'
        : 'Inserted in your draft at the cursor',
    ...(selected ? { before: selected } : {}),
    after,
    targetCheck: async () => {
      const moved = await sameItem();
      if (moved || selected === null) return moved;
      // Nothing selected any more means that nothing goes: the text is inserted.
      const now = await readSelectedDraftText(item);
      return now && now !== selected ? SELECTION_CHANGED : null;
    },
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
    if (item && isDraft(item)) return draftPreview(toolName, item, body, input.replaceDraft === true);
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
