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
 * lost focus included: a key-up is held exactly when its key-down is.
 */

/** One screen of typing: each key is a press and a release. */
export const MAX_HELD_KEY_EVENTS = 1_000;

export interface PasteHoldEvent {
  type: string;
  key?: string;
}

/** Sends an event the way the paste sends its own, so with the viewer's own checks. */
type Replay = (event: never) => unknown;

/** Pastes are typed one after the other; `turn` counts them as they are asked for. */
let requested = 0;
let finished = 0;
let chain: Promise<void> = Promise.resolve();
/** The paste whose turn it is, and whether it is sending at this very moment. */
let current: { turn: number; replay: Replay } | null = null;
let sending = false;
const holds = new Set<PasteHold>();

/** Runs `send` so that the channel lets the event pass. */
function sendForPaste(send: () => unknown): unknown {
  sending = true;
  try {
    return send();
  } finally {
    sending = false;
  }
}

/**
 * Runs `type` when the pastes before it, and the keys typed after them, have
 * gone out. `type` sends each event with the function it gets.
 */
export function runPacedPaste<E>(
  type: (send: (event: E) => unknown) => Promise<void>,
  sendInput: (event: E) => unknown,
  pause: () => Promise<void>,
): Promise<void> {
  const turn = ++requested;
  const run = chain.then(() => {
    current = { turn, replay: sendInput as Replay };
    return type((event) => sendForPaste(() => sendInput(event)));
  });
  chain = run
    .catch(() => {}) // the caller has it
    .then(async () => {
      for (const hold of [...holds]) await hold.flush(turn, pause);
    })
    .catch((err: unknown) => { console.warn('Keys typed during the paste were not sent:', err); })
    .then(() => {
      current = null;
      finished = turn;
    });
  return run;
}

export class PasteHold {
  private held: { event: PasteHoldEvent; turn: number }[] = [];
  /** Keys whose press went out and whose release did not. */
  private readonly down = new Set<string>();
  /** The last paste that came through this channel, and how it sends. */
  private turn = 0;
  private replay: Replay | null = null;
  private full = false;

  /** `transmit` returns whether the event was sent. */
  constructor(private readonly transmit: (event: PasteHoldEvent) => boolean) {
    holds.add(this);
  }

  /** False when the event was not sent and will not be. */
  send(event: PasteHoldEvent): boolean {
    if (sending) {
      if (current) ({ turn: this.turn, replay: this.replay } = current);
      return this.pass(event);
    }
    const pasting = this.turn > finished || this.held.length > 0;
    if (!pasting || !event.type.startsWith('key')) return this.pass(event);

    const key = event.key ?? '';
    if (event.type === 'key_up') {
      // Pressed before the paste: a modifier must not stay down through it.
      if (!this.holdsPressOf(key)) return this.pass(event);
    } else {
      // The repeat of a key that is down already.
      if (event.type === 'key_down' && this.down.has(key) && key !== 'capslock') return true;
      if (this.held.length >= MAX_HELD_KEY_EVENTS) {
        if (!this.full) console.warn('Too many keys typed during a paste; some are not sent.');
        this.full = true;
        return true; // the connection is fine, so not `false`
      }
    }
    this.held.push({ event, turn: requested });
    return true;
  }

  /** Sends what was typed before the paste after `turn` was asked for. */
  async flush(turn: number, pause: () => Promise<void>): Promise<void> {
    while (this.held.length > 0 && this.held[0]!.turn <= turn) {
      // Paced like the paste, and a moment behind its last key.
      await pause();
      const next = this.held.shift(); // the session may have ended meanwhile
      if (!next) return;
      if (this.sendAgain(next.event) === false) return this.abandon();
    }
    if (this.held.length === 0) this.full = false;
  }

  /** The session has ended. */
  drop(): void {
    this.held = [];
    holds.delete(this);
  }

  /** Nothing more is taken (view-only, a closed socket): only release what went out. */
  private abandon(): void {
    const releases = this.held.filter(({ event }) => event.type === 'key_up' && this.down.has(event.key ?? ''));
    this.held = [];
    for (const { event } of releases) this.sendAgain(event);
  }

  private sendAgain(event: PasteHoldEvent): unknown {
    return sendForPaste(() => this.replay?.(event as never));
  }

  private pass(event: PasteHoldEvent): boolean {
    if (!this.transmit(event)) return false;
    if (event.type === 'key_down') this.down.add(event.key ?? '');
    if (event.type === 'key_up') this.down.delete(event.key ?? '');
    return true;
  }

  private holdsPressOf(key: string): boolean {
    for (let i = this.held.length - 1; i >= 0; i--) {
      const { event } = this.held[i]!;
      if (event.key === key && event.type !== 'key_press') return event.type === 'key_down';
    }
    return false;
  }
}
