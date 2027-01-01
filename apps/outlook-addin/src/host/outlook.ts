/**
 * The Outlook HostAdapter: the ONE place that binds the host-neutral core to the
 * `Office.context.mailbox` surface. It wires up the Outlook modules — it does not
 * reimplement the core:
 *   - tools/dispatcher      → OUTLOOK_TOOL_EXECUTORS / OUTLOOK_MUTATING_TOOLS
 *   - chat/captureContext   → captureOutlookContext (plus which email it is) / captureOutlookSubject
 *   - approval/buildPreview → buildOutlookPreview
 *   - host/outlookSelection → captureOutlookSelectionLabel / subscribeOutlookItemChanged
 *
 * Sibling of host/excel.ts and host/word.ts (same shape). Outlook is the
 * mail-model outlier, so it ALSO supplies the optional composer vocabulary
 * (contextOptions + composerPlaceholder) — the workbook-flavored defaults
 * ("Selection / Whole sheet / (none)", "Ask about this workbook…") are
 * wrong for mail. Excel/Word/PowerPoint leave these unset and inherit the
 * defaults.
 */
import { buildOutlookPreview } from '../approval/buildPreview';
import { captureOutlookContext, captureOutlookSubject } from '../chat/captureContext';
import { OUTLOOK_MUTATING_TOOLS, OUTLOOK_TOOL_EXECUTORS } from '../tools/dispatcher';
import { captureOutlookSelectionLabel, subscribeOutlookItemChanged } from './outlookSelection';
import { outlookQuickActions } from './outlookQuickActions';
import { getMailboxItemOrNull, isDraft, subjectOf, type MailboxItem } from '../tools/mailbox';
import type { HostAdapter, WorkbookContext, WorkbookContextKind } from '@breeze/office-addin-core';

/** Outlook has no id for an email that is being written, so each one gets a number when it is first seen. */
const draftNumbers = new WeakMap<MailboxItem, number>();
let lastDraft = 0;

function idOf(item: MailboxItem): string {
  if (isDraft(item)) {
    if (!draftNumbers.has(item)) draftNumbers.set(item, ++lastDraft);
    return `draft ${draftNumbers.get(item)}`;
  }
  return item.internetMessageId ?? [item.conversationId, item.dateTimeCreated?.toISOString(), subjectOf(item).trim()].join(' ');
}

/**
 * The email, with a note of which one it is: a pinned pane stays open while the
 * person moves to another email. Both are read in the same step, before the
 * body is fetched. The note stays in the pane.
 */
async function captureOpenEmail(kind: WorkbookContextKind): Promise<WorkbookContext | undefined> {
  const item = getMailboxItemOrNull();
  const title = item && subjectOf(item).trim();
  const itemId = item && idOf(item);
  const context = await captureOutlookContext(kind);
  if (!context || context.kind === 'none') return context;
  return { ...context, ...(title ? { title } : {}), ...(itemId ? { itemId } : {}) };
}

export const outlookHostAdapter: HostAdapter = {
  documentNoun: 'email',
  captureContext: captureOpenEmail,
  captureName: captureOutlookSubject,
  toolExecutors: OUTLOOK_TOOL_EXECUTORS,
  mutatingTools: OUTLOOK_MUTATING_TOOLS,
  buildPreview: buildOutlookPreview,
  captureSelectionAddress: captureOutlookSelectionLabel,
  subscribeSelectionChanged: subscribeOutlookItemChanged,
  composerPlaceholder: 'Ask anything about this email…',
  // Mail has one context (the open message), so the choice is that or nothing.
  contextOptions: [
    { value: 'selection', label: 'This email' },
    { value: 'none', label: '(none)' },
  ],
  // Outlook's selection label is the message SUBJECT, not an Excel range — show
  // it verbatim (the address parser would mangle a subject containing `!`) and
  // use mail vocabulary for the no-data chip.
  formatContextChip: (kind, selectionLabel) =>
    kind === 'none' ? '(none)' : selectionLabel ? selectionLabel : 'This email',
  // Mail-flavored quick actions (the spreadsheet grid heuristic is wrong for mail).
  quickActions: outlookQuickActions,
};
