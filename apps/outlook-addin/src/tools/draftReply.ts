/**
 * Mutating tool: draft a reply to the open message. The single highest-stakes
 * Outlook action (it stages an email the user can then send), so it is
 * approval-gated by the core via OUTLOOK_MUTATING_TOOLS.
 *
 * It is MODE-DEPENDENT — `mutatingTools` is a static Set and cannot be made
 * mode-conditional, so the executor self-guards which path the live item exposes:
 *   - read mode    → the open message is immutable; draft via the reply forms
 *                    (`displayReplyAllForm` when replyAll, else `displayReplyForm`).
 *   - compose mode → the person is writing already: the text is inserted at the
 *                    cursor. The draft is replaced only when the input says so
 *                    (`replaceDraft: true`, sent when a rewrite was asked for).
 * If neither path is present, it returns a clear `{ error }` rather than throwing
 * (e.g. a read item with the reply forms stripped).
 *
 * The answer is TEXT. It is escaped and its line breaks become paragraphs on the
 * way to Outlook, so the email reads like the card, and no tag in it is obeyed.
 *
 * It re-reads `mailbox.item` at call time (via getMailboxItem). The approval
 * card binds the item open when the reply was proposed (buildOutlookPreview's
 * targetCheck), so after a pinned-pane item switch Apply is refused before this
 * executor runs rather than drafting on the newly opened message.
 */
import { getMailboxItem, isDraft, writeDraft } from './mailbox';
import { requireString } from './helpers';

/** Body length cap mirrors the server registry inputSchema (1..100000). */
const MAX_BODY = 100_000;

/**
 * Text → HTML that reads the same: a blank line starts a paragraph, a single
 * line break stays one, spaces that HTML would swallow are kept. Not
 * renderMarkdown: that one reads tags and Markdown in the text.
 */
export function textToHtml(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/[ \t]+$/gm, '')
    .replace(/\t/g, '    ')
    .replace(/^ +| {2,}/gm, (spaces) => '&nbsp;'.repeat(spaces.length))
    .split(/\n{2,}/)
    .filter((paragraph) => paragraph.trim() !== '')
    .map((paragraph) => `<p>${paragraph.trim().replace(/\n/g, '<br>')}</p>`)
    .join('');
}

export async function draftReply(input: Record<string, unknown>): Promise<unknown> {
  const body = requireString(input, 'body');
  if (body.length > MAX_BODY) {
    throw new Error(`body must be at most ${MAX_BODY} characters`);
  }
  const replyAll = input.replyAll === true;
  const item = getMailboxItem();

  const html = textToHtml(body);

  if (isDraft(item)) {
    const replaceDraft = input.replaceDraft === true;
    await writeDraft(item, replaceDraft ? 'replace' : 'insert', { text: body, html });
    return { mode: 'compose', replyAll: false, replacedDraft: replaceDraft };
  }

  // Read mode: stage a reply form (all-vs-single per replyAll).
  if (replyAll && typeof item.displayReplyAllForm === 'function') {
    item.displayReplyAllForm({ htmlBody: html });
    return { mode: 'read', replyAll: true };
  }
  if (typeof item.displayReplyForm === 'function') {
    item.displayReplyForm({ htmlBody: html });
    return { mode: 'read', replyAll: false };
  }

  // Neither path available — surface a clear, non-throwing error.
  return {
    error:
      'Cannot draft a reply: the open item is neither a writable draft (compose) nor a readable message with reply forms.',
  };
}
