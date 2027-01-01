/**
 * Who may put a ticket on the screen, and when its replies count as read.
 *
 * Pure module (no React, no React Native): both rules decide whether a
 * technician is told about a customer's answer, so they have to be testable.
 */

export type ReadOutcome =
  | { kind: 'shown' }
  /** Something newer took over. `shown` says whether that is on the screen already. */
  | { kind: 'superseded'; shown: boolean }
  | { kind: 'failed'; error: unknown };

export interface TicketReader {
  /** How many reads have begun. A read numbered higher began after this moment. */
  begun(): number;
  /** A full load, as after a write: every read that began before it is dropped. */
  load(): Promise<ReadOutcome>;
  /** A read that begins now, even while another one is still waiting. */
  reread(): Promise<ReadOutcome>;
  /** The live refresh. Skipped while any read is waiting. */
  tick(): void;
  dispose(): void;
}

/** An older answer never replaces a newer one, whatever order they arrive in. */
export function createTicketReader<T>(deps: {
  get: () => Promise<T>;
  publish: (value: T, read: number) => void;
}): TicketReader {
  let started = 0;
  let floor = 0;
  let shown = 0;
  let waiting = 0;
  let disposed = false;

  async function read(barrier: boolean): Promise<ReadOutcome> {
    const n = ++started;
    if (barrier) floor = n;
    waiting += 1;
    try {
      const value = await deps.get();
      if (disposed || n < floor || n < shown) return { kind: 'superseded', shown: shown > n };
      shown = n;
      deps.publish(value, n);
      return { kind: 'shown' };
    } catch (error) {
      if (disposed || n < floor || n < shown) return { kind: 'superseded', shown: shown > n };
      return { kind: 'failed', error };
    } finally {
      waiting -= 1;
    }
  }

  return {
    begun: () => started,
    load: () => read(true),
    reread: () => read(false),
    tick: () => {
      if (waiting === 0) void read(false);
    },
    dispose: () => {
      disposed = true;
    },
  };
}

export interface ReplyReadGate {
  /** The ticket came in front of the person. Returns false when it needs a new read first. */
  show(begun: number): boolean;
  hide(): void;
  /** The person asked for a refresh: report again, in case the last report failed. */
  again(): void;
  /** In view, but what is on the screen was read before the person came back. */
  owesRead(shownRead: number): boolean;
  /** Call after the commit that drew `shownRead`. True at most once per newest reply. */
  shouldMark(shownRead: number, lastCommentId: string | undefined): boolean;
}

/**
 * The server marks EVERY reply of the ticket as read, so the phone may only ask
 * for it once it has drawn a read that began after the person last came back.
 */
export function createReplyReadGate(): ReplyReadGate {
  let first = true;
  let visible = false;
  let needed = 0;
  let marked: { id: string | undefined } | null = null;
  return {
    show(begun) {
      visible = true;
      marked = null;
      // The screen's own first load begins with the screen, so it is new enough.
      const fresh = first;
      needed = fresh ? 0 : begun;
      first = false;
      return fresh;
    },
    hide() {
      visible = false;
      first = false;
    },
    again() {
      marked = null;
    },
    owesRead: (shownRead) => visible && shownRead <= needed,
    shouldMark(shownRead, lastCommentId) {
      if (!visible || shownRead <= needed) return false;
      if (marked !== null && marked.id === lastCommentId) return false;
      marked = { id: lastCommentId };
      return true;
    },
  };
}
