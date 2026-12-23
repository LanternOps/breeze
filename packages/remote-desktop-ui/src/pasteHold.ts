/**
 * Order between a paced paste and what the operator types meanwhile (#15000).
 *
 * Over WebRTC the agent types the whole text before the next key. Over the
 * WebSocket the viewer types it key by key, for seconds, and an Enter pressed in
 * that time would land in the middle. So the WebSocket's input channel holds
 * key events back until the paste has ended or was cancelled, then sends them in
 * order. Pointer events are not held.
 *
 * It sits in the channel because everything passes there, the releases on a
 * lost focus included. A release goes with its press: it is held behind the keys
 * typed before it when the press was held, and goes out at once when the key was
 * already down as the paste began.
 */

/** One screen of typing: each key is a press and a release. */
export const MAX_HELD_KEY_EVENTS = 1_000;

export interface PasteHoldEvent {
  type: string;
  key?: string;
}

/** Sends an event the way the paste sends its own, so with the viewer's own checks. */
type Replay = (event: never) => unknown;

/** Pastes are typed one after the other, in turns. */
interface Paste {
  turn: number;
  replay: Replay;
  /**
   * The channels it may go through: those that were there when it was asked for,
   * then the one its first event took. It never goes on in a later session.
   */
  channels: Set<PasteHold>;
  ended: boolean;
}

let requested = 0;
let finished = 0;
let chain: Promise<void> = Promise.resolve();
let current: Paste | null = null;
/** The channel lets the event pass that is being sent at this very moment. */
let sending = false;
const holds = new Set<PasteHold>();

function sendPast<T>(send: () => T): T {
  sending = true;
  try {
    return send();
  } finally {
    sending = false;
  }
}

/**
 * Runs `type` when the pastes before it, and the keys typed after them, have
 * gone out. `type` sends each event with the function it gets, and ends when
 * that returns false.
 */
export function runPacedPaste<E>(
  type: (send: (event: E) => unknown) => Promise<void>,
  sendInput: (event: E) => unknown,
  pause: () => Promise<void>,
): Promise<void> {
  const turn = ++requested;
  const paste: Paste = { turn, replay: sendInput as Replay, channels: new Set(holds), ended: false };
  const run = chain.then(() => {
    current = paste;
    return type((event) => {
      if (paste.channels.size > 0 && ![...paste.channels].some((hold) => holds.has(hold))) return false;
      const sent = sendPast(() => sendInput(event));
      return paste.ended ? false : sent;
    });
  });
  chain = run
    .catch(() => {}) // the caller has it
    .then(async () => {
      let hold: PasteHold | undefined;
      while ((hold = [...holds].find((h) => h.waits(turn)))) await hold.flush(turn, pause);
      // At once, so that no key is held for a paste that is over.
      current = null;
      finished = turn;
    });
  return run;
}

export class PasteHold {
  /** In the order of their turns: each is sent after the paste of its turn. */
  private held: { event: PasteHoldEvent; turn: number }[] = [];
  /** Keys that are down on the remote, with the flush that pressed them, or 0. */
  private readonly down = new Map<string, number>();
  /** The last paste that came through this channel, and how it sends. */
  private turn = 0;
  private replay: Replay | null = null;
  /** The turn whose keys are being sent, or 0. */
  private flushing = 0;
  /** Too much was held. Presses are not taken until all of it is out. */
  private full = false;

  /**
   * `transmit` returns whether the event was sent. `onLost` is called when a
   * paste or keys typed during it will not be sent any more.
   */
  constructor(
    private readonly transmit: (event: PasteHoldEvent) => boolean,
    private readonly onLost: () => void = () => {},
  ) {
    holds.add(this);
  }

  /** False when the event was not sent and will not be. */
  send(event: PasteHoldEvent): boolean {
    if (sending) return this.sendOfPaste(event);
    const pasting = this.turn > finished || this.held.length > 0;
    if (!pasting || !event.type.startsWith('key')) return this.pass(event);

    const key = event.key ?? '';
    const last = this.held.filter((h) => h.event.key === key && h.event.type !== 'key_press').pop();
    if (event.type === 'key_up') {
      if (last?.event.type === 'key_up') return true; // released already, further on
      const turn = last?.turn ?? this.down.get(key) ?? 0;
      if (!last && (turn === 0 || turn !== this.flushing || !this.waits(turn))) return this.pass(event);
      const next = this.held.findIndex((h) => h.turn > turn);
      this.held.splice(next < 0 ? this.held.length : next, 0, { event, turn });
      return true;
    }
    if (event.type === 'key_down' && key !== 'capslock') {
      const isDown = last ? last.event.type === 'key_down' : this.down.has(key);
      if (isDown) return true; // a repeat
    }
    if (this.held.length >= MAX_HELD_KEY_EVENTS && !this.full) {
      this.full = true;
      console.warn('Too many keys typed during a paste; some are not sent.');
      this.onLost();
    }
    // The connection is fine, so what is dropped here is not `false`.
    if (!this.full) this.held.push({ event, turn: requested });
    return true;
  }

  /** Whether something typed before the paste after `turn` is still held. */
  waits(turn: number): boolean {
    return this.held.length > 0 && this.held[0]!.turn <= turn;
  }

  /** Sends what was typed before the paste after `turn` was asked for. */
  async flush(turn: number, pause: () => Promise<void>): Promise<void> {
    this.flushing = turn;
    while (this.waits(turn)) {
      // Paced like the paste, and a moment behind its last key.
      await pause();
      const next = this.held.shift(); // the session may have ended meanwhile
      if (!next) break;
      if (!this.sendAgain(next.event)) this.abandon();
      if (this.held.length === 0) this.full = false;
    }
    this.flushing = 0;
  }

  /** The session has ended. */
  drop(): void {
    // While the keys typed during a paste go out, its own text already has.
    const cut = this.turn > finished && (this.flushing !== this.turn || requested > this.turn);
    const lost = cut || this.holdsPress();
    this.held = [];
    this.turn = 0;
    holds.delete(this);
    if (lost) this.onLost();
  }

  /** Nothing more is taken (view-only, a closed socket): only release what went out. */
  private abandon(): void {
    const releases = this.held.filter(({ event }) => event.type === 'key_up' && this.down.has(event.key ?? ''));
    const lost = this.holdsPress();
    this.held = [];
    for (const { event } of releases) this.sendAgain(event);
    if (lost) this.onLost();
  }

  private holdsPress(): boolean {
    return this.held.some(({ event }) => event.type !== 'key_up');
  }

  private sendAgain(event: PasteHoldEvent): boolean {
    try {
      return sendPast(() => this.replay?.(event as never)) !== false;
    } catch (err) {
      console.warn('A key typed during a paste was not sent:', err);
      return false;
    }
  }

  /** An event of the paste itself, or a held one whose time has come. */
  private sendOfPaste(event: PasteHoldEvent): boolean {
    if (current && this.flushing === 0) {
      if (!current.channels.has(this)) {
        current.ended = true;
        return false;
      }
      current.channels = new Set([this]);
      ({ turn: this.turn, replay: this.replay } = current);
    }
    return this.pass(event);
  }

  private pass(event: PasteHoldEvent): boolean {
    if (!this.transmit(event)) return false;
    if (event.type === 'key_down') this.down.set(event.key ?? '', sending ? this.flushing : 0);
    if (event.type === 'key_up') this.down.delete(event.key ?? '');
    return true;
  }
}
