import { create } from 'zustand';
import { z } from 'zod';
import { getTicketComposerDraft, setTicketComposerDraftOwner } from '../lib/ticketComposerDrafts';
import { ticketDisplayNumber, type TicketComment, type TicketDetail } from '../components/tickets/ticketConfig';
import { permanentAttachmentRejection } from '../components/tickets/ticketAttachmentErrors';
import { getOrgScope } from '../hooks/useOrgScope';
import { createAssistLiveSession, joinAssistLive, type AssistLiveEnd } from '../lib/assistLiveSession';
import { loginPathWithNext } from '../lib/authNext';
import { i18n } from '../lib/i18n';
import { navigateTo } from '../lib/navigation';
import { ActionError, runAction } from '../lib/runAction';
import { watchOutcome } from '../lib/watchOutcome';
import { requireApiAnswer } from '../lib/unknownOutcome';
import { readForCheck, readUntilAnswered, type CheckState, type OutcomeCheck, type ServerRead } from '../lib/outcomeCheck';
import { showToast } from '../components/shared/Toast';
import { sameWords, wasStored, type LostMessage, type SentMessage } from './ticketSent';
import { baseOf, newsSince, sameNews, type OthersNews, type WritingBase } from './ticketOthers';
import { fetchWithAuth, useAuthStore } from './auth';
import { claimDock, registerDockTool, releaseDock, useDockStore } from './dockStore';
import { registerLogoutHook } from './logoutHooks';
import { useOrgStore } from './orgStore';
import { announceNotificationsChanged } from '@/lib/notificationsChanged';

const ticketKey = z.string().regex(/^[a-zA-Z0-9_-]+$/).refine(id => !Object.hasOwn(Object.prototype, id));
const carriedSchema = z.object({
  ticketId: ticketKey, orgId: z.string().min(1), number: z.string(), subject: z.string(),
  deviceId: z.string().nullable(), deviceHostname: z.string().nullable(), osAccount: z.string().nullable(),
});
export type CarriedTicket = z.infer<typeof carriedSchema>;
export function carriedFromTicket(ticket: TicketDetail): CarriedTicket {
  return {
    ticketId: ticket.id, orgId: ticket.orgId, number: ticketDisplayNumber(ticket), subject: ticket.subject,
    deviceId: ticket.deviceId, deviceHostname: ticket.deviceHostname ?? ticket.assist?.deviceHostname ?? null,
    osAccount: ticket.assist?.ownerDisplayName ?? null,
  };
}

export type SessionLive = {
  ticketId: string | null;
  claimId: string | null;
  phase: 'idle' | 'joining' | 'live' | 'held' | 'elsewhere' | 'ended';
  holderName: string | null;
  tookOverFrom: string | null;
  end: AssistLiveEnd | null;
  elsewhere: { id: string; number: string } | null;
};
export type PendingAttachment = {
  key: string; ticketId: string; name: string; size: number;
  replyOnly?: boolean;
  status: 'uploading' | 'done' | 'error'; id?: string; error?: string;
};
export type PendingSend = {
  key: string; ticketId: string; content: string; isPublic: boolean;
  attachmentIds: string[]; status: 'sending' | 'error'; error?: string;
  /** No answer came: still `sending` until the conversation says whether it was sent. */
  check?: CheckState;
  /** With `error`: the conversation could not be read either, so it may have been sent. */
  notKnown?: true;
  /** With `error`: another person answered meanwhile. It was not sent; the next press sends it. */
  held?: true;
};

// The host uploads the original File. Tag files picked beside a saved internal
// draft by identity, since public and internal screenshots can share a name.
const replyFiles = new WeakSet<File>();
export function markReplyFile(file: File) {
  replyFiles.add(file);
}

export function composerAttachments(items: PendingAttachment[], isPublic: boolean, separateReply: boolean) {
  if (!isPublic) return items.filter(item => !item.replyOnly);
  if (separateReply) return items.filter(item => item.replyOnly);
  return items;
}

type Session = {
  carried: CarriedTicket | null;
  pageTicketId: string | null;
  attachments: Record<string, PendingAttachment[]>;
  pendingSends: Record<string, PendingSend[]>;
  /** What others did on a ticket since this person began to write a reply there. */
  othersNews: Record<string, OthersNews | undefined>;
  scrollAnchor: Record<string, string | null>;
  live: SessionLive;
  /**
   * The ticket this tab holds a live claim on, or null. `live` describes the
   * last join attempt (a refused join on another ticket shows its prompt
   * there) while this claim keeps running, so views read "joined" from here.
   */
  claimed: string | null;
  thread: { ticket: TicketDetail | null; loading: boolean; error: string | null; notice: string | null };
  unread: number;
  repliesRead: { ticketId: string; at: number } | null;
  noteThreadShown(ticketId: string, ticket: TicketDetail): void;
  carry(ticket: CarriedTicket, opts?: { open?: boolean; joinLive?: boolean }): void;
  putAway(): Promise<void>;
  join(ticketId: string, opts?: { takeover?: boolean; switchTicket?: boolean }): Promise<void>;
  leave(): Promise<void>;
  /** `toastText`: see `runAction`; the open ticket names itself once it is no longer on screen. `withoutFiles`: the files in the composer are for another message. `onFailure`: what else the message of a failure has. */
  send(ticketId: string, content: string, isPublic: boolean, toastText?: (message: string) => string, opts?: { withoutFiles?: boolean; onFailure?: () => Partial<Parameters<typeof showToast>[0]> }): Promise<void>;
  upload(ticketId: string, file: File, toastText?: (message: string) => string): Promise<void>;
  attachmentFile(ticketId: string, key: string): File | undefined;
  removeAttachment(ticketId: string, key: string): void;
  dismissSend(ticketId: string, key: string): void;
  /** Retry of the check that follows a lost answer. */
  checkSendAgain(ticketId: string, key: string): void;
  /** The reply box of this ticket is on screen until the returned function is called. */
  showReplyBox(ticketId: string): () => void;
  /** There is text for this ticket, or none any more. What others do in between is news. */
  beginWriting(ticketId: string): void;
  endWriting(ticketId: string): void;
  /** Reads the ticket quietly for news of others. Undefined: it could not be read. */
  readOthers(ticketId: string): Promise<ServerRead<TicketDetail> | undefined>;
  endLive(ticketId: string, end: AssistLiveEnd): void;
  refresh(): Promise<void>;
  registerPage(ticketId: string, reload: () => void): () => void;
};

const idle: SessionLive = {
  ticketId: null, claimId: null, phase: 'idle', holderName: null, tookOverFrom: null, end: null, elsewhere: null,
};
const emptyThread = { ticket: null, loading: false, error: null, notice: null };
const attachAgain = 'tickets:ticketReply.attachAgain';
const storageKey = 'breeze.ticketSession.v1';
const storedSession = z.object({
  userId: z.string().nullable(),
  carried: carriedSchema.nullable(),
  attachments: z.array(z.object({
    key: z.string(), ticketId: ticketKey, name: z.string(), size: z.number().nonnegative(),
    replyOnly: z.boolean().optional(), status: z.literal('done'), id: z.string().min(1),
  })),
  interrupted: z.array(ticketKey),
});

function initialState(restore: boolean) {
  const attachments: Session['attachments'] = {};
  const base = {
    carried: null, pageTicketId: null, attachments, pendingSends: {}, othersNews: {}, scrollAnchor: {},
    live: idle, claimed: null, thread: emptyThread, unread: 0, repliesRead: null,
  };
  if (restore) {
    try {
      const raw = sessionStorage.getItem(storageKey);
      if (!raw) return base;
      const saved = storedSession.parse(JSON.parse(raw));
      if (saved.userId !== (useAuthStore.getState().user?.id ?? null)) {
        sessionStorage.removeItem(storageKey);
        return base;
      }
      for (const item of saved.attachments) (attachments[item.ticketId] ??= []).push(item);
      const notice = saved.carried && saved.interrupted.includes(saved.carried.ticketId) ? attachAgain : null;
      return { ...base, carried: saved.carried, thread: { ...emptyThread, notice } };
    } catch { /* Storage may be disabled or invalid. */ }
  }
  return base;
}

function mirror({ carried, attachments, thread }: Session) {
  try {
    const items = Object.values(attachments).flat();
    if (!carried && !items.length) return sessionStorage.removeItem(storageKey);
    // Only ticket ids survive for unfinished files. Never persist File objects or send contents.
    const interrupted = new Set(items.filter(a => a.status !== 'done').map(a => a.ticketId));
    if (carried && thread.notice === attachAgain) interrupted.add(carried.ticketId);
    sessionStorage.setItem(storageKey, JSON.stringify({
      userId: useAuthStore.getState().user?.id ?? null,
      carried: carried && carriedSchema.parse(carried),
      attachments: items.filter(a => a.status === 'done'),
      interrupted: [...interrupted],
    }));
  } catch {
    // In-memory state still works when storage is unavailable. Never leave an
    // older session behind for the next reload to restore.
    try { sessionStorage.removeItem(storageKey); } catch { /* storage disabled */ }
  }
}

// crypto.randomUUID exists only in secure contexts; a self-host served over
// plain http on a LAN address has none, and a send must never fail for a key.
let localKeys = 0;
const localKey = () => `${Date.now().toString(36)}-${(localKeys++).toString(36)}`;

const files = new Map<string, File>();
/** The checks after a lost answer, by the key of their send. */
const sendChecks = new Map<string, OutcomeCheck<unknown>>();
/** Per ticket with text: how it was when the person began to write, and how it was read last. `held`: news held Send once. */
const writing = new Map<string, { base: WritingBase; last?: TicketDetail; held?: boolean }>();
/** Messages of a ticket that got no answer and were not found. The server can store one after the last look. */
const unsettled = new Map<string, LostMessage[]>();
/** The reply boxes on screen. */
const replyBoxes = new Set<{ ticketId: string }>();
/** When a ticket was last read, by this store or by the page that shows it. */
const readAt = new Map<string, number>();
/** A reply goes out without another look when the ticket was read this recently. */
const OTHERS_FRESH_MS = 30_000;
/** A slow read never holds Send longer. */
const OTHERS_WAIT_MS = 3_000;
const onUnauthorized = () => void navigateTo(loginPathWithNext(), { replace: true });
const message = (err: unknown) => err instanceof Error ? err.message : String(err);
const markedReplies = new Map<string, string>();
let page: { ticketId: string; ticket?: TicketDetail; reload: () => void } | undefined;
let seen: Set<string> | undefined;
let reading: { source: CarriedTicket | NonNullable<typeof page>; promise: Promise<void> } | undefined;
let generation = 0;
let liveRevision = 0;
// A rapid leave/rejoin can reuse the same in-flight PUT. Only its last caller owns the answer.
const joinOwners = new WeakMap<ReturnType<typeof joinAssistLive>, number>();
// A refused join on another ticket changes the prompt but leaves the old claim running.
let active: { ticketId: string; claimId: string; session: ReturnType<typeof createAssistLiveSession> } | undefined;

function setActive(next: typeof active) {
  active = next;
  if (useTicketSessionStore.getState().claimed !== (next?.ticketId ?? null)) {
    useTicketSessionStore.setState({ claimed: next?.ticketId ?? null });
  }
}

/** The heartbeat's 3 s refresh reads the ticket that is live, wherever it is shown. */
function refreshLive(ticketId: string): Promise<void> | void {
  if (page?.ticketId === ticketId) return reloadPage(page.reload);
  if (useTicketSessionStore.getState().carried?.ticketId === ticketId) return useTicketSessionStore.getState().refresh();
}

function releaseClaim(ticketId: string, claimId: string, keepalive = false) {
  const url = `/tickets/${ticketId}/assist-presence?claim=${encodeURIComponent(claimId)}`;
  // runaction-exempt: automatic claim cleanup is best effort and the server also expires it.
  void fetchWithAuth(url, { method: 'DELETE', ...(keepalive ? { keepalive: true } : {}) }).catch(() => undefined);
}

function stopLive(keepalive = false) {
  liveRevision++;
  const old = active;
  setActive(undefined);
  if (!old) return;
  old.session.dispose();
  releaseClaim(old.ticketId, old.claimId, keepalive);
}

function terminalReason(ticket: TicketDetail): AssistLiveEnd | null {
  if (ticket.mergedIntoTicketId) return 'ticket_merged';
  if (ticket.continuedAs?.ticketId) return 'ticket_continued';
  return ticket.status === 'closed' ? 'ticket_closed' : null;
}

const documentVisible = () => typeof document !== 'undefined' && document.visibilityState === 'visible';

export function isCustomerReply(comment: TicketComment): boolean {
  if (!comment.isPublic || comment.deleted || comment.commentType !== 'comment') return false;
  if (comment.authorRole != null) return comment.authorRole === 'requester' || comment.authorRole === 'participant';
  return !comment.userId && (!!comment.portalUserId || comment.authorType === 'email'
    || comment.authorType === 'portal' || comment.authorType === 'assist');
}

async function markRepliesRead(ticketId: string, replyId: string) {
  const owner = generation;
  const current = () => owner === generation && markedReplies.get(ticketId) === replyId;
  try {
    // runaction-exempt: marking read is a side effect of viewing, not a user mutation; it must not toast
    const response = await fetchWithAuth(`/tickets/${ticketId}/reply-notifications/read`, { method: 'POST' });
    if (!response.ok) throw new Error();
    const { marked } = await response.json().catch(() => ({})) as { marked?: unknown };
    // The bell keeps its own copy of these rows; it refetches instead of waiting for its poll.
    if (typeof marked === 'number' && marked > 0) announceNotificationsChanged();
    if (current()) setState({
      repliesRead: { ticketId, at: Date.now() },
      ...(getState().carried?.ticketId === ticketId ? { unread: 0 } : {}),
    });
  } catch {
    if (current()) markedReplies.delete(ticketId);
  }
}

// Created empty, restored just below: zustand gives React getInitialState() as
// the server snapshot, and DockShell is server-rendered without sessionStorage.
// A restored reply in the creation state would not match the server HTML.
export const useTicketSessionStore = create<Session>((set, get) => ({
  ...initialState(false),

  carry(ticket, opts) {
    const same = get().carried?.ticketId === ticket.ticketId;
    if (!same) {
      seen = undefined;
      set({ carried: { ...ticket }, thread: emptyThread, unread: 0 });
    }
    if (opts?.open) claimDock('ticketReply');
    if (opts?.joinLive) void get().join(ticket.ticketId);
    if (same) return;
    void get().refresh();
  },

  async putAway() {
    const { carried, live } = get();
    if (active || live.phase === 'joining') await get().leave();
    if (get().carried !== carried) return;
    seen = undefined;
    set({ carried: null, thread: emptyThread, unread: 0 });
    releaseDock('ticketReply');
  },

  async join(ticketId, opts) {
    const { live } = get();
    if (live.ticketId === ticketId && (live.phase === 'joining' || live.phase === 'live')) return;
    const revision = ++liveRevision;
    const owner = generation;
    const next = { ...idle, ticketId };
    set({ live: { ...next, phase: 'joining' } });
    const request = joinAssistLive(ticketId, opts);
    joinOwners.set(request, revision);
    const result = await request;
    if (joinOwners.get(request) !== revision) return;
    if (revision !== liveRevision) {
      if (result.ok) releaseClaim(ticketId, result.claimId, owner !== generation);
      return;
    }
    if (result.ok) {
      // The server has confirmed the switch and released the old claim.
      active?.session.dispose();
      const { claimId, holderName, tookOverFrom } = result;
      const session = createAssistLiveSession({
        ticketId, claimId,
        onRefresh: () => refreshLive(ticketId),
        onEnd(end, name) {
          if (active?.session !== session) return;
          setActive(undefined);
          // A prompt shown for another ticket (held, elsewhere) stays on screen.
          const shown = get().live.ticketId;
          if (shown !== null && shown !== ticketId) return;
          set({ live: { ...next, phase: 'ended', end, holderName: name ?? null } });
        },
      });
      setActive({ ticketId, claimId, session });
      set({ live: { ...next, phase: 'live', claimId, holderName, tookOverFrom } });
    } else if (result.code === 'presence_held') {
      set({ live: { ...next, phase: 'held', holderName: result.holderName } });
    } else if (result.code === 'live_elsewhere') {
      set({ live: { ...next, phase: 'elsewhere', elsewhere: result.ticket } });
    } else {
      set({ live: { ...next, phase: 'ended', end: result.code === 'error' ? 'connection' : result.code } });
    }
  },

  endLive(ticketId, end) {
    // A terminal ticket cancels its own pending join, never the claim on a different ticket.
    const { live } = get();
    if (active?.ticketId === ticketId) {
      stopLive();
      // A prompt shown for another ticket stays on screen; claimed is cleared.
      if (live.ticketId !== null && live.ticketId !== ticketId) return;
    } else if (live.phase === 'joining' && live.ticketId === ticketId) liveRevision++;
    else return;
    set({ live: { ...idle, ticketId, phase: 'ended', end } });
  },

  async leave() {
    // Cancels a join still in flight.
    liveRevision++;
    const old = active;
    setActive(undefined);
    // Idle at once: a Join live pressed while the DELETE is in flight must not
    // be mistaken for the claim that is being left.
    set({ live: idle });
    if (old) await old.session.leave();
  },

  registerPage(ticketId, reload) {
    const registration = { ticketId, reload };
    page = registration;
    set({ pageTicketId: ticketId });
    return () => {
      if (page !== registration) return;
      page = undefined;
      set({ pageTicketId: null });
    };
  },

  noteThreadShown(ticketId, ticket) {
    if (ticket.id !== ticketId) return;
    if (page?.ticketId === ticketId) {
      // An own change that is only painted keeps the comments it had: no read.
      if (page.ticket?.comments !== ticket.comments) noteRead(ticketId, ticket);
      page.ticket = ticket;
    }
    if (!documentVisible()) return;
    let newest: TicketComment | undefined;
    for (const comment of ticket.comments ?? []) {
      if (isCustomerReply(comment) && (!newest || Date.parse(comment.createdAt) >= Date.parse(newest.createdAt))) {
        newest = comment;
      }
    }
    if (!newest || markedReplies.get(ticketId) === newest.id) return;
    markedReplies.set(ticketId, newest.id);
    void markRepliesRead(ticketId, newest.id);
  },

  async refresh() {
    const { carried } = get();
    const registered = page?.ticketId === (carried?.ticketId ?? active?.ticketId) ? page : undefined;
    const source = registered ?? carried;
    if (!source) return;
    if (reading) {
      if (reading.source === source) return reading.promise;
      await reading.promise;
      if (carried !== get().carried) return;
      return get().refresh();
    }
    const promise = ('reload' in source ? reloadPage(source.reload) : loadThread(source)).finally(() => {
      if (reading?.promise === promise) reading = undefined;
    });
    reading = { source, promise };
    return promise;
  },

  attachmentFile(ticketId, key) {
    if (get().attachments[ticketId]?.some(item => item.key === key)) return files.get(key);
  },

  removeAttachment(ticketId, key) {
    const items = get().attachments[ticketId];
    if (!items?.some(item => item.key === key)) return;
    files.delete(key);
    set({ attachments: { ...get().attachments, [ticketId]: items.filter(item => item.key !== key) } });
  },

  dismissSend(ticketId, key) {
    const sends = get().pendingSends[ticketId] ?? [];
    set({ pendingSends: { ...get().pendingSends, [ticketId]: sends.filter(s => s.key !== key || s.status !== 'error') } });
  },

  showReplyBox(ticketId) {
    const box = { ticketId };
    replyBoxes.add(box);
    return () => { replyBoxes.delete(box); };
  },

  beginWriting(ticketId) {
    if (writing.has(ticketId)) return;
    const shown = shownTicket(ticketId);
    writing.set(ticketId, { base: baseOf(shown), last: shown });
    if (!readAt.has(ticketId)) readAt.set(ticketId, Date.now());
  },

  endWriting(ticketId) {
    writing.delete(ticketId);
    if (get().othersNews[ticketId]) set({ othersNews: { ...get().othersNews, [ticketId]: undefined } });
    const sends = get().pendingSends[ticketId];
    if (sends?.some(s => s.held)) set({ pendingSends: { ...get().pendingSends, [ticketId]: sends.filter(s => !s.held) } });
  },

  async readOthers(ticketId) {
    const mine = writing.get(ticketId);
    const owner = generation;
    try {
      const read = await readForCheck<TicketDetail>(`/tickets/${ticketId}`);
      // Sent, or the text was taken back: nothing is being written any more.
      if (!mine || writing.get(ticketId) !== mine || owner !== generation) return read;
      noteRead(ticketId, read.data);
      if (!hasUnshown(read.data)) return read;
      if (page?.ticketId === ticketId) void reloadPage(page.reload);
      else if (get().carried?.ticketId === ticketId) void get().refresh();
      return read;
    } catch { /* Quiet: the next read comes in a moment, and no read holds a reply. */ }
  },

  checkSendAgain(ticketId, key) {
    if (get().pendingSends[ticketId]?.some(s => s.key === key)) sendChecks.get(key)?.retry();
  },

  async send(ticketId, content, isPublic, toastText, opts) {
    const owner = generation;
    const pressedAt = Date.now();
    const key = localKey();
    const items = get().attachments[ticketId] ?? [];
    const sourcePage = page?.ticketId === ticketId ? page : undefined;
    const separateReply = getTicketComposerDraft(ticketId)?.mode === 'internal';
    const attachmentIds = opts?.withoutFiles ? [] : composerAttachments(items, isPublic, separateReply).flatMap(a => a.status === 'done' && a.id ? [a.id] : []);
    const payload = { content, isPublic, attachmentIds };
    const pending: PendingSend = { key, ticketId, ...payload, status: 'sending' };
    const sends = () => get().pendingSends[ticketId] ?? [];
    // A new send supersedes the earlier failed ones: their text is still in the box.
    set({ pendingSends: { ...get().pendingSends, [ticketId]: [...sends().filter(s => s.status === 'sending'), pending] } });
    const update = (next: PendingSend) => {
      if (generation === owner) set({ pendingSends: { ...get().pendingSends, [ticketId]: sends().map(s => s.key === key ? next : s) } });
    };
    const text = toastText ?? ((words: string) => words);
    const earlier = unsettled.get(ticketId)?.find(lost => sameWords(lost, payload));
    // What came late can be one of two with the same words: both look from the first press on.
    const lost: LostMessage = { ...lostMessageOf(ticketId, payload), ...(earlier && { before: earlier.before, pressedAt: earlier.pressedAt }) };
    const look = await lookBeforeSend(ticketId, earlier, isPublic && !opts?.withoutFiles);
    if (generation !== owner) throw new Error('Signed out');
    if (look === 'others') {
      update({ ...pending, status: 'error', held: true });
      // The line under the box says it; somebody who has gone on hears it in a message.
      if (![...replyBoxes].some(box => box.ticketId === ticketId)) {
        showToast({ type: 'warning', message: text(i18n.t('tickets:ticketComposer.others.held')) });
      }
      throw new Error('Held: another person answered meanwhile');
    }
    // The files that the stored message has.
    let sentIds = look === 'sent' && earlier ? earlier.attachmentIds : attachmentIds;
    const outcome = watchOutcome();
    const saySent = () => showToast({ type: 'success', message: text(isPublic ? i18n.t('tickets:ticketComposer.replyWasSent') : i18n.t('tickets:ticketComposer.noteWasAdded')) });
    try {
      if (look === 'sent') saySent();
      else await runAction({
        request: outcome.sent(() => fetchWithAuth(`/tickets/${ticketId}/comments`, { method: 'POST', body: JSON.stringify(payload) })),
        errorFallback: i18n.t('tickets:ticketWorkbench.toast.replyFailed'),
        toastText,
        onUnauthorized,
        parseSuccess: requireApiAnswer,
        // With `onFailure` it is said below.
        suppressErrorToast: (...answer) => outcome.suppressErrorToast(...answer) || !!opts?.onFailure,
      });
    } catch (err) {
      if (!outcome.isNotKnown()) {
        if (opts?.onFailure && generation === owner && !(err instanceof ActionError && err.status === 401)) {
          showToast({ type: 'error', message: text(message(err)), ...opts.onFailure() });
        }
        update({ ...pending, status: 'error', error: message(err) });
        throw err;
      }
      if (generation !== owner) throw err;
      // No answer came: a second reply would reach the customer twice. The conversation says what happened.
      const isThere = (read: ServerRead<TicketDetail>) => wasStored(earlier ?? lost, read) || wasStored(lost, read);
      const check = readUntilAnswered(
        () => readForCheck<TicketDetail>(`/tickets/${ticketId}`),
        state => update({ ...pending, check: state }),
        isThere,
      );
      sendChecks.set(key, check);
      const answer = (await check.answer)?.value;
      sendChecks.delete(key);
      if (generation !== owner) throw err;
      if (!answer || !isThere(answer)) {
        // The files of the first press: what it stored has those.
        rememberUnsettled(ticketId, lost);
        const error = answer ? i18n.t('tickets:ticketComposer.notInConversation') : i18n.t('tickets:ticketComposer.sendNotKnown');
        update({ ...pending, status: 'error', error, ...(answer ? {} : { notKnown: true }) });
        showToast({
          ...(answer
            ? { type: 'error' as const, message: text(i18n.t('tickets:ticketComposer.failedSend', { error })) }
            : { type: 'warning' as const, message: text(error) }),
          ...opts?.onFailure?.(),
        });
        throw err;
      }
      if (earlier && !wasStored(lost, answer)) sentIds = earlier.attachmentIds;
      saySent();
    }
    if (generation !== owner) return;
    unsettled.set(ticketId, (unsettled.get(ticketId) ?? []).filter(item => !sameWords(item, payload)));
    // Answered with the news in sight: from here on only what comes later is news.
    const mine = writing.get(ticketId);
    if (mine && isPublic) {
      writing.set(ticketId, { base: baseOf(mine.last), last: mine.last });
      if (get().othersNews[ticketId]) set({ othersNews: { ...get().othersNews, [ticketId]: undefined } });
    }
    // Only what was sent leaves; a failed chip stays so the composer can say it was not sent.
    const sent = (get().attachments[ticketId] ?? []).filter(a => a.id !== undefined && sentIds.includes(a.id));
    for (const item of sent) files.delete(item.key);
    set({
      pendingSends: { ...get().pendingSends, [ticketId]: sends().filter(s => s.key !== key) },
      attachments: { ...get().attachments, [ticketId]: (get().attachments[ticketId] ?? []).filter(a => !sent.includes(a)) },
    });
    // A workbench that stayed mounted reconciles through afterMutation().
    if (sourcePage && sourcePage === page) return;
    // Reconcile after any older read, without delaying the composer after a successful POST.
    const reconcile = () => {
      if (owner !== generation) return;
      if (page?.ticketId === ticketId && get().carried?.ticketId !== ticketId) void reloadPage(page.reload);
      else void get().refresh();
    };
    if (reading) void reading.promise.then(reconcile);
    else reconcile();
  },

  async upload(ticketId, file, toastText) {
    const items = () => get().attachments[ticketId] ?? [];
    const retry = items().find(a => a.status === 'error' && files.get(a.key) === file);
    const key = retry?.key ?? localKey();
    const pending: PendingAttachment = { key, ticketId, name: file.name, size: file.size, status: 'uploading' };
    if (replyFiles.delete(file) || retry?.replyOnly) pending.replyOnly = true;
    files.set(key, file);
    function update(item: PendingAttachment) {
      if (!files.has(key)) return;
      const next = items().map(a => a.key === key ? item : a);
      set({ attachments: { ...get().attachments, [ticketId]: next } });
    }
    if (retry) update(pending);
    else set({ attachments: { ...get().attachments, [ticketId]: [...items(), pending] } });
    const form = new FormData();
    form.append('file', file);
    try {
      const result = await runAction<{ data?: { id?: string } }>({
        request: () => fetchWithAuth(`/tickets/${ticketId}/attachments`, { method: 'POST', body: form }),
        errorFallback: i18n.t('tickets:ticketWorkbench.toast.attachmentFailed'),
        toastText,
        suppressErrorToast: (status, code) => permanentAttachmentRejection(status, code) !== null,
        onUnauthorized,
      });
      const id = result?.data?.id;
      if (!id) throw new Error('upload returned no attachment id');
      update({ ...pending, status: 'done', id });
      files.delete(key);
    } catch (err) {
      update({ ...pending, status: 'error', error: message(err) });
      throw err;
    }
  },
}));

const { getState, setState } = useTicketSessionStore;
setState(initialState(true));

function shownTicket(ticketId: string): TicketDetail | undefined {
  const { thread } = getState();
  return (page?.ticketId === ticketId ? page.ticket : undefined) ?? (thread.ticket?.id === ticketId ? thread.ticket : undefined);
}

/** The comments of a ticket that this tab has shown. */
const knownComments = (ticketId: string): ReadonlySet<string> => baseOf(shownTicket(ticketId)).ids ?? new Set();

/** A message as it is at the press. */
export const lostMessageOf = (ticketId: string, sent: SentMessage): LostMessage =>
  ({ ...sent, userId: useAuthStore.getState().user?.id, before: knownComments(ticketId), pressedAt: Date.now() });

/** It got no answer and was not found: the next message with the same words looks first. The first press counts, with its files. */
export function rememberUnsettled(ticketId: string, lost: LostMessage): void {
  const items = unsettled.get(ticketId) ?? [];
  if (!items.some(item => sameWords(item, lost))) unsettled.set(ticketId, [...items, lost]);
}

/** The ticket was read: says what others did since the person began to write. */
function noteRead(ticketId: string, ticket: TicketDetail): void {
  readAt.set(ticketId, Date.now());
  const mine = writing.get(ticketId);
  const userId = useAuthStore.getState().user?.id;
  if (!mine || !userId) return;
  mine.last = ticket;
  if (!mine.base.ids) { mine.base = baseOf(ticket); return; }
  const news = newsSince(mine.base, ticket, userId, isCustomerReply);
  if (sameNews(news, getState().othersNews[ticketId])) return;
  setState({ othersNews: { ...getState().othersNews, [ticketId]: news } });
}

/** Comments that the conversation on screen does not have yet. Without a conversation there is none to bring up to date. */
function hasUnshown(ticket: TicketDetail): boolean {
  const { carried, thread } = getState();
  const shown = page?.ticketId === ticket.id ? page.ticket : carried?.ticketId === ticket.id ? thread.ticket : undefined;
  if (!shown) return false;
  const ids = new Set((shown.comments ?? []).map(comment => comment.id));
  return !!ticket.comments?.some(comment => !ids.has(comment.id));
}

/**
 * One last look before a message goes out. `sent`: an earlier press with the
 * same words, whose answer was lost, has reached the server after all.
 * `others`: somebody else did something new; asked with `minds`, when the last
 * read is a while ago. Undefined: nothing holds it, also when the read fails or is slow.
 */
async function lookBeforeSend(ticketId: string, earlier: LostMessage | undefined, minds: boolean): Promise<'sent' | 'others' | undefined> {
  const stale = minds && writing.has(ticketId) && Date.now() - (readAt.get(ticketId) ?? 0) > OTHERS_FRESH_MS;
  if (!earlier && !stale) return undefined;
  const before = getState().othersNews[ticketId];
  let timer: ReturnType<typeof setTimeout>;
  const late = new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), OTHERS_WAIT_MS); });
  const read = await Promise.race([getState().readOthers(ticketId), late]).finally(() => clearTimeout(timer));
  if (earlier && read && wasStored(earlier, read)) return 'sent';
  const now = getState().othersNews[ticketId];
  const mine = writing.get(ticketId);
  if (!stale || !mine || !now || sameNews(before, now)) return undefined;
  // A customer who goes on writing does not hold the same reply again; another answer does.
  if (mine.held && sameNews({ answer: before?.answer }, { answer: now.answer })) return undefined;
  mine.held = true;
  return 'others';
}

async function reloadPage(reload: () => void) {
  try { await reload(); } catch { /* The registered page owns its read error. */ }
}

async function loadThread(carried: CarriedTicket) {
  const { ticketId } = carried;
  setState({ thread: { ...getState().thread, loading: true } });
  try {
    const response = await fetchWithAuth(`/tickets/${ticketId}`);
    if (getState().carried !== carried) return;
    if (response.status === 403 || response.status === 404) {
      setState({ thread: { ...getState().thread, loading: false, ticket: null, error: 'no_permission' } });
      return;
    }
    if (!response.ok) throw new Error();
    const ticket: TicketDetail = (await response.json()).data;
    if (getState().carried !== carried) return;
    noteRead(ticketId, ticket);
    const first = !seen;
    seen ??= new Set();
    let added = 0;
    for (const comment of ticket.comments ?? []) {
      if (comment.commentType !== 'comment' || !comment.isPublic || seen.has(comment.id)) continue;
      seen.add(comment.id);
      if (!first) added++;
    }
    const end = terminalReason(ticket);
    if (end) getState().endLive(ticketId, end);
    const showing = useDockStore.getState().active === 'ticketReply' && page?.ticketId !== ticketId;
    setState({
      thread: { ...getState().thread, ticket, loading: false, error: null },
      unread: showing && documentVisible() ? 0 : getState().unread + added,
    });
    if (showing) getState().noteThreadShown(ticketId, ticket);
  } catch {
    if (getState().carried === carried) setState({ thread: { ...getState().thread, loading: false, error: 'load' } });
  }
}

function reset(restore = false) {
  generation++;
  markedReplies.clear();
  page = undefined;
  seen = undefined;
  reading = undefined;
  files.clear();
  for (const check of sendChecks.values()) check.stop();
  sendChecks.clear();
  writing.clear();
  unsettled.clear();
  readAt.clear();
  setState(initialState(restore));
  releaseDock('ticketReply');
}

function signOut() {
  stopLive(true);
  reset();
}

function checkScope() {
  const { carried, putAway } = getState();
  const scope = getOrgScope();
  if (!carried || scope.scope !== 'org' || scope.orgId === carried.orgId) return;
  stopLive();
  setState({ live: idle });
  void putAway();
}

useTicketSessionStore.subscribe((next, prev) => {
  if (next.carried !== prev.carried || next.attachments !== prev.attachments) mirror(next);
});
function noteDockShown() {
  const { carried, thread, noteThreadShown, unread } = getState();
  if (!carried || carried.ticketId === page?.ticketId || useDockStore.getState().active !== 'ticketReply') return;
  if (unread && documentVisible()) setState({ unread: 0 });
  if (thread.ticket) noteThreadShown(carried.ticketId, thread.ticket);
}

useDockStore.subscribe(noteDockShown);
if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    if (page?.ticket) getState().noteThreadShown(page.ticketId, page.ticket);
    noteDockShown();
  });
}
useOrgStore.subscribe(checkScope);
checkScope();
registerLogoutHook(signOut);
// The composer drafts' sessionStorage mirror belongs to one user (it imports
// nothing from auth.ts, so the user is reported from here).
setTicketComposerDraftOwner(useAuthStore.getState().user?.id ?? null);
useAuthStore.subscribe((next, prev) => {
  if (prev.user?.id !== next.user?.id) setTicketComposerDraftOwner(next.user?.id ?? null);
  if (prev.user?.id !== next.user?.id) signOut();
});

export function resetTicketSessionStoreForTests({ restore = false } = {}) {
  liveRevision++;
  active?.session.dispose();
  active = undefined;
  reset(restore);
}

registerDockTool('ticketReply', { close: () => releaseDock('ticketReply') });
