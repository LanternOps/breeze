/**
 * The ONE place the Outlook tool/host layer reaches the live mailbox surface.
 *
 * Outlook is the mail-model outlier: there is no `Word.run`/`Excel.run`. The
 * surface is `Office.context.mailbox.item`, which the host REPLACES per selection
 * when a pinned pane sees an item switch. Every reader therefore re-reads
 * `getMailboxItem()` at call time — caching the item object once would bind the
 * STALE message after a switch (the item-changed rebinding the manifest's
 * `SupportsPinning` enables; proved by the officeMock's `switchItem()`).
 *
 * `@types/office-js` types `mailbox.item` as a broad read/compose union where the
 * mode-specific members (`body.setAsync`, `displayReplyForm`) are conditional, so
 * we narrow to the subset the tools actually touch and let each call site guard
 * which path exists at runtime.
 */

/** The Outlook EmailAddressDetails subset the read tools surface. */
export type MailboxEmailAddress = { displayName: string; emailAddress: string };

/** The live `mailbox.item` surface the tools narrow to (read OR compose). */
export type MailboxItem = {
  /** The text of a received email; an object of Office while the person writes one. Read it with subjectOf. */
  subject: unknown;
  from?: MailboxEmailAddress;
  /** Send-on-behalf provenance; the real host always populates this (equal to
   *  `from` outside a send-on-behalf scenario). */
  sender?: MailboxEmailAddress;
  to?: MailboxEmailAddress[];
  cc?: MailboxEmailAddress[];
  dateTimeCreated?: Date;
  conversationId?: string;
  /** Mailbox 1.8+, read mode only. */
  internetMessageId?: string;
  body: {
    getAsync: (coercionType: string, cb: (r: AsyncResult<string>) => void) => void;
    setAsync?: (data: string, options: unknown, cb?: (r: AsyncResult<void>) => void) => void;
    /** Compose mode: writes at the cursor, in place of the selected text if there is any. */
    setSelectedDataAsync?: (data: string, options: unknown, cb?: (r: AsyncResult<void>) => void) => void;
    /** Compose mode: 'html' or 'text'. */
    getTypeAsync?: (cb: (r: AsyncResult<string>) => void) => void;
  };
  /** Compose mode, Mailbox 1.2+: the selected text and whether it is in the body or the subject. */
  getSelectedDataAsync?: (
    coercionType: string,
    cb: (r: AsyncResult<{ data: string; sourceProperty: string }>) => void,
  ) => void;
  displayReplyForm?: (formData: string | { htmlBody?: string }) => void;
  displayReplyAllForm?: (formData: string | { htmlBody?: string }) => void;
  /** Mailbox 1.8+, read mode only: raw internet headers block. */
  getAllInternetHeadersAsync?: (cb: (r: AsyncResult<string>) => void) => void;
  /** Presence-only shared-mailbox signal; not called by v1 readers. */
  getSharedPropertiesAsync?: (cb: (r: AsyncResult<unknown>) => void) => void;
};

type AsyncResult<T> = {
  status: 'succeeded' | 'failed';
  value: T;
  error?: { name: string; message: string; code: number };
};

/** Read the CURRENT mailbox item, or undefined when none is open (e.g. a
 *  pinned pane mid item-changed transition). Never throws. */
function readMailboxItem(): MailboxItem | undefined {
  const mailbox = (globalThis as { Office?: typeof Office }).Office?.context?.mailbox;
  return mailbox?.item as MailboxItem | undefined;
}

/**
 * Read the CURRENT mailbox item. Throws if the host isn't Outlook (no mailbox) —
 * callers in tool executors run only inside the pane, where it's always present.
 */
export function getMailboxItem(): MailboxItem {
  const item = readMailboxItem();
  if (!item) throw new Error('No mailbox item is open (Office.context.mailbox.item is unavailable)');
  return item;
}

/** Non-throwing counterpart to getMailboxItem() for callers that must handle
 *  "no item open" as a legitimate state (e.g. emailIdentity's mode:'none'). */
export function getMailboxItemOrNull(): MailboxItem | undefined {
  return readMailboxItem();
}

/** Coercion type for the plain-text body read (DLP-friendly; no markup). */
export function textCoercionType(): string {
  return (globalThis as { Office?: typeof Office }).Office?.CoercionType?.Text ?? 'text';
}

/** Read the item body as plain text via the async callback API, promisified.
 *  On a failed getAsync, reject with the host error rather than collapsing to
 *  '' — otherwise the model is told to summarize an email it never read. */
export function readBodyText(item: MailboxItem): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    item.body.getAsync(textCoercionType(), (result) => {
      if (result.status === 'succeeded') {
        resolve(result.value ?? '');
      } else {
        reject(new Error(result.error?.message ?? 'Failed to read the message body (getAsync failed).'));
      }
    });
  });
}

/** The subject of a received email. '' while one is being written: Outlook then has no text to read at once. */
export function subjectOf(item: MailboxItem): string {
  return typeof item.subject === 'string' ? item.subject : '';
}

/** True when the person is writing this item (its body can be changed). */
export function isDraft(item: MailboxItem): boolean {
  return typeof item.body?.setAsync === 'function';
}

/**
 * The text selected in the body of the draft; '' when there is only a cursor.
 * null when that is unknown: the host cannot tell, or the person is in the
 * subject line, and the body may still have a selection of its own.
 */
export function readSelectedDraftText(item: MailboxItem): Promise<string | null> {
  return new Promise((resolve) => {
    if (typeof item.getSelectedDataAsync !== 'function') return resolve(null);
    item.getSelectedDataAsync(textCoercionType(), (result) => {
      if (result.status !== 'succeeded') return resolve(null);
      resolve(result.value?.sourceProperty === 'subject' ? null : (result.value?.data ?? ''));
    });
  });
}

/** Whether the draft is plain text; such a draft refuses HTML. */
function isPlainTextDraft(item: MailboxItem): Promise<boolean> {
  return new Promise((resolve) => {
    if (typeof item.body.getTypeAsync !== 'function') return resolve(false);
    item.body.getTypeAsync((result) => resolve(result.status === 'succeeded' && result.value === 'text'));
  });
}

/**
 * Write into the draft: at the cursor (`insert`, in place of the selected text
 * if there is any) or over the whole body (`replace`). Resolves only when the
 * host reports success, so a write that failed is never reported as done.
 */
export async function writeDraft(
  item: MailboxItem,
  how: 'insert' | 'replace',
  content: { text: string; html: string },
): Promise<void> {
  const write = how === 'insert' ? item.body.setSelectedDataAsync : item.body.setAsync;
  if (typeof write !== 'function')
    throw new Error(
      how === 'insert' ? 'This version of Outlook cannot insert text into the draft.' : 'The draft cannot be written.',
    );
  const plain = await isPlainTextDraft(item);
  await new Promise<void>((resolve, reject) => {
    write.call(item.body, plain ? content.text : content.html, { coercionType: plain ? 'text' : 'html' }, (result) => {
      if (result.status === 'succeeded') resolve();
      else reject(new Error(result.error?.message ?? 'Failed to write the draft.'));
    });
  });
}

/**
 * Split a plain-text body into one paragraph per non-empty line, returned as a
 * `cells` matrix (one paragraph per row). Reads MUST return text under `cells`:
 * the server's per-cell DLP scan keys off `Array.isArray(output.cells)`, so text
 * under any other key downgrades DLP to a no-op.
 */
export function bodyToCells(bodyText: string): string[][] {
  const trimmed = bodyText.trim();
  if (trimmed.length === 0) return [];
  return trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => [line]);
}
