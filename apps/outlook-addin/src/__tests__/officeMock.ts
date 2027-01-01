/**
 * Hand-rolled Office.js *mailbox* mock (jsdom). Installed fresh per test by
 * src/__tests__/setup.ts; tests seed and inspect mailbox state via
 * getOfficeMock().
 *
 * Outlook is the mail-model outlier: there is no `Word.run`/`Excel.run` and no
 * document object model. The surface is `Office.context.mailbox.item` in one of
 * two modes — `read` (an existing message is open) or `compose` (the user is
 * drafting). The Excel grid mock and the Word linear-text mock are 0% reusable
 * here, so this is a separate mock.
 *
 * Faithfulness discipline (so adapter/tool bugs fail tests):
 *  - `mailbox.item` is exposed as a GETTER over the current item, so an item
 *    switch (switchItem()) replaces the object the host hands back. An adapter
 *    that caches `item` once on mount would read the STALE item — the
 *    item-changed re-read test relies on this.
 *  - `item.body.getAsync` / `setAsync` are async (callback with an AsyncResult);
 *    `setAsync` is only available in compose mode (matching the real host — in
 *    read mode the body is immutable and the draft path is displayReplyForm).
 *  - `item.body.setSelectedDataAsync` (compose only) writes at the cursor and
 *    REPLACES the selected text, like the real host; `setAsync` replaces the
 *    whole body. HTML handed to either is read as HTML into the body's text, and
 *    refused when the body is plain text (`bodyType: 'text'`).
 *  - `item.subject` is a string in read mode and an object with `getAsync` in
 *    compose mode, like the real host.
 *  - `item.displayReplyForm` / `displayReplyAllForm` are synchronous and exist
 *    only in read mode (you reply TO an open message; you can't "reply" while
 *    already composing). Tools must self-guard which path exists.
 *  - `mailbox.addHandlerAsync(Office.EventType.ItemChanged, cb)` only retains a
 *    handler for ItemChanged — a wrong EventType wiring registers nothing and
 *    its callback never fires (mirrors real Office).
 *
 * Documented leniencies (do NOT rely on these in src/ production code):
 *  - `from`/`to`/`cc` are plain EmailAddressDetails objects/arrays available
 *    synchronously in both modes (the real compose-mode recipients are async
 *    via getAsync); the mock keeps them sync because the read-surface tools only
 *    read them in read mode.
 *  - coercionType passed to body.getAsync is recorded but not used to transform
 *    the body text (the mock stores one plain-text body).
 */
import { vi } from 'vitest';

/** Outlook's EmailAddressDetails shape (subset the tools read). */
export type EmailAddress = { displayName: string; emailAddress: string };

/** A reply request captured by displayReplyForm/displayReplyAllForm (read mode). */
export type DisplayedReply = { all: boolean; htmlBody: string };

/** Seed shape for setItem()/switchItem(). All fields optional; sensible defaults. */
export type ItemSeed = {
  subject?: string;
  body?: string;
  from?: EmailAddress;
  /** Send-on-behalf provenance; defaults to `from` when omitted (matches the
   *  real host, where `sender` is always populated). */
  sender?: EmailAddress;
  to?: EmailAddress[];
  cc?: EmailAddress[];
  dateTimeCreated?: Date;
  conversationId?: string;
  /** Mailbox 1.8+ read-mode only; omit to simulate an item with no id. */
  internetMessageId?: string;
  /** Raw block returned by getAllInternetHeadersAsync (read mode only). Defaults
   *  to '' (no References/In-Reply-To present) when not seeded. */
  rawHeaders?: string;
  /** When true, exposes getSharedPropertiesAsync (shared-mailbox detection). */
  sharedMailbox?: boolean;
  /** Compose mode: the format of the body (default 'html'). */
  bodyType?: 'html' | 'text';
};

const DEFAULT_FROM: EmailAddress = { displayName: 'Sender', emailAddress: 'sender@example.com' };

type AsyncResult<T> = {
  status: 'succeeded' | 'failed';
  value: T;
  error?: { name: string; message: string; code: number };
};

function succeeded<T>(value: T): AsyncResult<T> {
  return { status: 'succeeded', value };
}

function failed<T>(value: T, message: string): AsyncResult<T> {
  return { status: 'failed', value, error: { name: 'AsyncError', message, code: 9001 } };
}

/** The text a reader sees for an HTML fragment (paragraphs, <br>, entities). */
export function htmlToText(html: string): string {
  const doc = new DOMParser().parseFromString(
    html.replace(/<br\s*\/?>/gi, '\n').replace(/<\/p>\s*<p>/gi, '\n\n'),
    'text/html',
  );
  return doc.body.textContent ?? '';
}

/** Compares dotted-numeric version strings ("1.10" > "1.8"). Returns
 *  negative/zero/positive like Array.prototype.sort comparators. */
function compareVersions(a: string, b: string): number {
  const as = a.split('.').map(Number);
  const bs = b.split('.').map(Number);
  const len = Math.max(as.length, bs.length);
  for (let i = 0; i < len; i += 1) {
    const diff = (as[i] ?? 0) - (bs[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/**
 * One mailbox item. The set of *methods* present depends on `mode`:
 *  - read:    body.getAsync, displayReplyForm, displayReplyAllForm (NO body.setAsync)
 *  - compose: body.getAsync + body.setAsync (NO displayReply* forms)
 * This asymmetry is the whole point of the draft_reply mode-guard, so the mock
 * enforces it rather than exposing every method in both modes.
 */
export class MockMailboxItem {
  /** Read mode: the text. Compose mode: an object of Office with getAsync, without `trim`. */
  subject: string | { getAsync: (cb: (r: AsyncResult<string>) => void) => void };
  bodyText: string;
  from: EmailAddress;
  /** Send-on-behalf provenance; equals `from` unless the seed overrides it. */
  sender: EmailAddress;
  to: EmailAddress[];
  cc: EmailAddress[];
  dateTimeCreated: Date;
  conversationId: string;
  /** Mailbox 1.8+ read-mode only. undefined when not seeded (no id). */
  internetMessageId?: string;
  readonly body: {
    getAsync: (coercionType: string, cb: (r: AsyncResult<string>) => void) => void;
    setAsync?: (
      data: string,
      options: unknown,
      cb?: (r: AsyncResult<void>) => void,
    ) => void;
    setSelectedDataAsync?: (
      data: string,
      options: unknown,
      cb?: (r: AsyncResult<void>) => void,
    ) => void;
    getTypeAsync?: (cb: (r: AsyncResult<string>) => void) => void;
  };
  /** Compose mode: the selected text and where it is ('body' | 'subject'). */
  getSelectedDataAsync?: (
    coercionType: string,
    cb: (r: AsyncResult<{ data: string; sourceProperty: string }>) => void,
  ) => void;
  /** Compose mode: the selection in bodyText (start === end: a cursor). */
  selectionStart = 0;
  selectionEnd = 0;
  /** Where the selection is. In the subject, nothing in the body is selected. */
  selectionSource: 'body' | 'subject' = 'body';
  displayReplyForm?: (formData: string | { htmlBody?: string }) => void;
  displayReplyAllForm?: (formData: string | { htmlBody?: string }) => void;
  /** Mailbox 1.8+ read-mode only: raw headers block for References/In-Reply-To. */
  getAllInternetHeadersAsync?: (cb: (r: AsyncResult<string>) => void) => void;
  /** Presence-only shared-mailbox signal (v1 = detect, no property reads). */
  getSharedPropertiesAsync?: (cb: (r: AsyncResult<unknown>) => void) => void;

  constructor(
    private state: MockMailboxState,
    readonly mode: 'read' | 'compose',
    seed: ItemSeed,
  ) {
    const subject = seed.subject ?? '';
    this.subject = mode === 'read' ? subject : { getAsync: (cb) => cb(succeeded(subject)) };
    this.bodyText = seed.body ?? '';
    this.from = seed.from ?? DEFAULT_FROM;
    this.sender = seed.sender ?? this.from;
    this.to = seed.to ?? [];
    this.cc = seed.cc ?? [];
    this.dateTimeCreated = seed.dateTimeCreated ?? new Date('2026-06-14T00:00:00.000Z');
    this.conversationId = seed.conversationId ?? '';
    this.internetMessageId = seed.internetMessageId;

    if (mode === 'read') {
      // getAllInternetHeadersAsync / getSharedPropertiesAsync are read-mode-only
      // in the real host (matches item.internetMessageId, item.conversationId).
      this.getAllInternetHeadersAsync = (cb: (r: AsyncResult<string>) => void): void => {
        cb(succeeded(seed.rawHeaders ?? ''));
      };
      if (seed.sharedMailbox) {
        this.getSharedPropertiesAsync = (cb: (r: AsyncResult<unknown>) => void): void => {
          cb(succeeded({}));
        };
      }
    }

    const self = this;
    this.body = {
      getAsync(coercionType: string, cb: (r: AsyncResult<string>) => void): void {
        state.bodyGetCalls.push({ coercionType });
        // Faithfulness: the real host can hand back a failed AsyncResult (offline,
        // permissions, large-body limits). state.failBodyGet flips the next read
        // to 'failed' so the readBodyText reject path is testable.
        if (state.failBodyGet) {
          cb(failed('', 'getAsync failed (simulated host error)'));
        } else {
          cb(succeeded(self.bodyText));
        }
      },
    };

    if (mode === 'compose') {
      // Compose mode: the body is writable; the reply forms do not exist.
      const bodyType = seed.bodyType ?? 'html';
      const write = (
        data: string,
        options: unknown,
        cb: ((r: AsyncResult<void>) => void) | undefined,
        apply: (text: string) => void,
      ): void => {
        // state.failBodySet flips the write to 'failed' (without mutating the
        // body) so the draft_reply false-success guard is testable.
        if (state.failBodySet) {
          cb?.(failed(undefined, 'setAsync failed (simulated host error)'));
          return;
        }
        const coercionType = (options as { coercionType?: string } | undefined)?.coercionType ?? 'text';
        if (coercionType === 'html' && bodyType === 'text') {
          cb?.(failed(undefined, 'InvalidFormatError: the body is plain text'));
          return;
        }
        apply(coercionType === 'html' ? htmlToText(data) : data);
        cb?.(succeeded(undefined));
      };
      this.body.setAsync = (data, options, cb): void =>
        write(data, options, cb, (text) => {
          self.bodyText = text;
          state.composeSetBodies.push(data);
        });
      this.body.setSelectedDataAsync = (data, options, cb): void =>
        write(data, options, cb, (text) => {
          const end = self.selectionSource === 'body' ? self.selectionEnd : self.selectionStart;
          self.bodyText = self.bodyText.slice(0, self.selectionStart) + text + self.bodyText.slice(end);
          self.selectionStart = self.selectionEnd = self.selectionStart + text.length;
          state.composeInserted.push(data);
        });
      this.body.getTypeAsync = (cb): void => cb(succeeded(bodyType));
      this.getSelectedDataAsync = (_coercionType, cb): void => {
        if (state.failSelectionGet) {
          cb(failed({ data: '', sourceProperty: 'body' }, 'InvalidSelection (simulated host error)'));
          return;
        }
        const data = self.selectionSource === 'body' ? self.bodyText.slice(self.selectionStart, self.selectionEnd) : 'Subject';
        cb(succeeded({ data, sourceProperty: self.selectionSource }));
      };
    } else {
      // Read mode: the body is immutable; you draft via reply forms.
      this.displayReplyForm = (formData: string | { htmlBody?: string }): void => {
        state.displayedReplies.push({ all: false, htmlBody: normalizeReply(formData) });
      };
      this.displayReplyAllForm = (formData: string | { htmlBody?: string }): void => {
        state.displayedReplies.push({ all: true, htmlBody: normalizeReply(formData) });
      };
    }
  }
}

/** Seam helper: in compose mode, select [start,end) of the body (or set the cursor). */
export function selectInDraft(item: MockMailboxItem, start: number, end = start): void {
  item.selectionSource = 'body';
  item.selectionStart = start;
  item.selectionEnd = end;
}

function normalizeReply(formData: string | { htmlBody?: string }): string {
  return typeof formData === 'string' ? formData : (formData.htmlBody ?? '');
}

export class MockMailboxState {
  /** The currently-open item, replaced by switchItem(). */
  item: MockMailboxItem;
  /** Active mode for newly-created items (read | compose). */
  mode: 'read' | 'compose' = 'read';
  /** ItemChanged handlers registered via addHandlerAsync. */
  itemChangedHandlers: Array<() => void> = [];
  /** Every body.getAsync call this test (seam inspection). */
  bodyGetCalls: Array<{ coercionType: string }> = [];
  /** Bodies written via compose-mode body.setAsync, in order (seam inspection). */
  composeSetBodies: string[] = [];
  /** Texts written via compose-mode body.setSelectedDataAsync, in order. */
  composeInserted: string[] = [];
  /** When true, item.getSelectedDataAsync returns a failed AsyncResult. */
  failSelectionGet = false;
  /** Reply forms displayed via read-mode displayReply(All)Form (seam inspection). */
  displayedReplies: DisplayedReply[] = [];
  /** When true, body.getAsync returns a failed AsyncResult (host-error sim). */
  failBodyGet = false;
  /** When true, compose body.setAsync returns a failed AsyncResult (host-error sim). */
  failBodySet = false;
  /** The Mailbox requirement-set version this mock host satisfies. Tests drop
   *  this below '1.8' to exercise the headerCapable=false degrade path. */
  supportedMailboxVersion = '1.8';

  constructor() {
    this.item = new MockMailboxItem(this, this.mode, {});
  }

  /** Seam helper: replace the current item in place (no ItemChanged fired). */
  setItem(seed: ItemSeed, mode?: 'read' | 'compose'): MockMailboxItem {
    if (mode) this.mode = mode;
    this.item = new MockMailboxItem(this, this.mode, seed);
    return this.item;
  }

  /** Seam helper: switch to a new item AND fire ItemChanged (a pinned-pane item
   *  switch). Proves the adapter re-reads `mailbox.item` rather than caching it. */
  switchItem(seed: ItemSeed, mode?: 'read' | 'compose'): MockMailboxItem {
    const item = this.setItem(seed, mode);
    this.fireItemChanged();
    return item;
  }

  fireItemChanged(): void {
    for (const handler of [...this.itemChangedHandlers]) handler();
  }
}

let current: MockMailboxState | null = null;

export function installOfficeMock(): MockMailboxState {
  const state = new MockMailboxState();
  current = state;
  const g = globalThis as Record<string, unknown>;

  const mailbox = {
    // `item` is a getter so the host always hands back the CURRENT item — an
    // adapter that re-reads mailbox.item picks up a switchItem(), one that
    // caches it on mount gets the stale object.
    get item(): MockMailboxItem {
      return state.item;
    },
    addHandlerAsync: (
      type: string,
      handler: () => void,
      _options?: unknown,
      done?: (result: { status: string }) => void,
    ) => {
      // Real Office only invokes a handler for the event it was registered
      // under, so only retain ItemChanged handlers — a wrong EventType wiring
      // then registers nothing and its callback never fires.
      if (type === 'olkItemSelectedChanged') {
        state.itemChangedHandlers.push(handler);
      }
      const cb = typeof _options === 'function' ? (_options as typeof done) : done;
      cb?.({ status: 'succeeded' });
    },
    removeHandlerAsync: (
      _type: string,
      options?: { handler?: () => void } | (() => void),
      done?: (result: { status: string }) => void,
    ) => {
      const handler = typeof options === 'function' ? undefined : options?.handler;
      if (handler) {
        const i = state.itemChangedHandlers.indexOf(handler);
        if (i >= 0) state.itemChangedHandlers.splice(i, 1);
      } else {
        state.itemChangedHandlers = [];
      }
      const cb = typeof options === 'function' ? options : done;
      cb?.({ status: 'succeeded' });
    },
  };

  g.Office = {
    onReady: (cb?: (info: { host: string; platform: string }) => void) => {
      const info = { host: 'Outlook', platform: 'Mock' };
      cb?.(info);
      return Promise.resolve(info);
    },
    HostType: { Outlook: 'Outlook' },
    AsyncResultStatus: { Succeeded: 'succeeded', Failed: 'failed' },
    CoercionType: { Text: 'text', Html: 'html' },
    // Outlook's item-switch event id (the value the real host registers under).
    EventType: { ItemChanged: 'olkItemSelectedChanged' },
    context: {
      requirements: {
        isSetSupported: (name: string, minVersion?: string): boolean => {
          if (name !== 'Mailbox') return false;
          if (!minVersion) return true;
          return compareVersions(state.supportedMailboxVersion, minVersion) >= 0;
        },
      },
      mailbox,
    },
  };
  g.OfficeRuntime = { auth: { getAccessToken: vi.fn(async () => 'mock-entra-access-token') } };
  return state;
}

export function getOfficeMock(): MockMailboxState {
  if (!current)
    throw new Error('installOfficeMock() has not run — is src/__tests__/setup.ts configured?');
  return current;
}
