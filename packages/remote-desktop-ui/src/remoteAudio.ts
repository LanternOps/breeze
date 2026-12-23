import { stopMedia } from './hostTeardown';

type ControlChannel = Pick<RTCDataChannel, 'readyState' | 'send' | 'addEventListener' | 'removeEventListener'>;

export interface RemoteAudioIO {
  /** What the entry in the menu shows: whether it is there, and whether it is on. */
  onChange(available: boolean, on: boolean): void;
  /** The operator's choice, to be kept for this device. */
  remember(on: boolean): void;
  /** Sound was asked for, but the device has none. */
  onNoSound(): void;
}

interface Peer {
  element: HTMLAudioElement;
  channel: ControlChannel;
  /** What the agent was told last. Every agent session starts with the sound off. */
  agentOn: boolean;
  /** Asked for and not heard: no sound on the device, or a refused play(). A click asks again. */
  failed: boolean;
  /** When the operator switched the sound on here. Null when it came back by itself. */
  clickedAt: number | null;
  /** Counts the calls of play(): only the latest one can be refused. */
  plays: number;
  unlisten(): void;
}

/** The agent answers at once, unless its capture is still starting. */
const ANSWER_TO_CLICK_MS = 10_000;

/**
 * The device's sound. The operator's choice outlives a connection; the element
 * and what the agent was told belong to one. So sound that was on comes back by
 * itself on the next connection that carries it, and without an audio track
 * there is no entry. The entry shows whether the sound is switched on. With an
 * older agent it can be on and silent: such an agent offers sound it does not
 * have, and does not say so.
 *
 * A click that fails is forgotten. Sound that came back by itself and fails is
 * off for that connection only.
 *
 * Only an adopted connection is attached. One element is attached at a time.
 */
export class RemoteAudio {
  private peer: Peer | null = null;
  private wanted = false;
  /** The operator clicked: what was remembered does not count any more. */
  private chosen = false;

  constructor(private readonly io: RemoteAudioIO) {}

  attach(element: HTMLAudioElement, channel: ControlChannel): void {
    if (this.peer?.element === element) return;
    this.detach();
    const onOpen = () => this.tellAgent(peer);
    const onMessage = (event: MessageEvent) => {
      if (saysNoSound(event.data)) this.noSound(peer);
    };
    channel.addEventListener('open', onOpen);
    channel.addEventListener('message', onMessage);
    const peer: Peer = {
      element, channel, agentOn: false, failed: false, clickedAt: null, plays: 0,
      unlisten: () => {
        channel.removeEventListener('open', onOpen);
        channel.removeEventListener('message', onMessage);
      },
    };
    this.peer = peer;
    this.apply();
  }

  /** The connection is gone or being replaced. The operator's choice stays. */
  detach(): void {
    const peer = this.peer;
    if (!peer) return;
    this.peer = null;
    peer.unlisten();
    stopAudio(peer.element);
    this.apply();
  }

  /** The operator clicks the entry. */
  toggle(): void {
    this.wanted = !this.isOn();
    this.chosen = true;
    if (this.peer) {
      this.peer.failed = false;
      this.peer.clickedAt = this.wanted ? performance.now() : null;
    }
    this.io.remember(this.wanted);
    this.apply();
  }

  /** What was remembered for this device has been read. */
  restore(on: boolean): void {
    if (this.chosen) return;
    this.wanted = on;
    this.apply();
  }

  /** Another device: its sound is off until its own choice is known. */
  forget(): void {
    this.wanted = false;
    this.chosen = false;
    this.apply();
  }

  private isOn(): boolean {
    return this.wanted && this.peer !== null && !this.peer.failed;
  }

  private apply(): void {
    const peer = this.peer;
    const on = this.isOn();
    if (peer) {
      peer.element.muted = !on;
      if (on) {
        const play = ++peer.plays;
        peer.element.play().catch((err: unknown) => {
          if (play === peer.plays) this.playRefused(peer, err);
        });
      }
      this.tellAgent(peer);
    }
    this.io.onChange(peer !== null, on);
  }

  private tellAgent(peer: Peer): void {
    const on = this.isOn();
    if (peer.agentOn === on || peer.channel.readyState !== 'open') return;
    try {
      peer.channel.send(JSON.stringify({ type: 'toggle_audio', value: on ? 1 : 0 }));
      peer.agentOn = on;
    } catch (err) {
      console.warn('Could not switch the remote audio:', err);
    }
  }

  private playRefused(peer: Peer, err: unknown): void {
    // Also rejected when the element was stopped or the sound switched off meanwhile.
    if (this.peer !== peer || !this.isOn()) return;
    console.warn('Failed to play remote audio:', err);
    // A browser may want a click before it plays anything: then the next click
    // does it. A click that is refused itself is not worth remembering.
    this.fail(peer, peer.clickedAt !== null);
  }

  private noSound(peer: Peer): void {
    peer.agentOn = false;
    if (!this.isOn()) return;
    const { clickedAt } = peer;
    this.fail(peer, clickedAt !== null && performance.now() - clickedAt < ANSWER_TO_CLICK_MS);
    this.io.onNoSound();
  }

  /** The sound is off for this connection, or, when a click failed, for good. */
  private fail(peer: Peer, clickFailed: boolean): void {
    peer.failed = true;
    if (clickFailed) {
      this.wanted = false;
      this.io.remember(false);
    }
    this.apply();
  }
}

/** Stops an audio element for good, also one that was never attached. */
export function stopAudio(element: HTMLAudioElement | null | undefined): void {
  element?.pause();
  stopMedia(element);
}

function saysNoSound(data: unknown): boolean {
  if (typeof data !== 'string') return false;
  try {
    const msg = JSON.parse(data) as { type?: unknown; available?: unknown } | null;
    return msg?.type === 'audio_status' && msg.available === false;
  } catch {
    return false;
  }
}
