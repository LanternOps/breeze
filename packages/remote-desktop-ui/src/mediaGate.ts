import type { MediaFailure, PeerMediaContext, RemoteDesktopHost } from './host';
import { MonitorSwitchHold, type SwitchTarget } from './monitorSwitchHold';

/** The peer a video track arrived on. */
export interface VideoTrackPeer {
  pc: RTCPeerConnection;
  controlChannel: RTCDataChannel;
}

export interface MediaGateIO {
  /** Called while input is still open, just before it closes: release what is held, drop what is pending. */
  onClosing(): void;
  /** The picture the operator waited for is on the screen; input is open. */
  onOpened(): void;
  /** A monitor switch takes too long to go on without a word (true), or is not in that state any more (false). */
  onSwitchStalled(stalled: boolean): void;
  onTerminal(kind: MediaFailure): void;
}

/** How often a keyframe is asked for while a monitor switch shows no new picture. */
const SWITCH_KEYFRAME_MS = 1_000;
/** After this long the operator is told to choose the monitor again. */
export const SWITCH_STALLED_MS = 5_000;

/**
 * Holds input until the host has seen the first frame of the current video
 * track, and during a monitor switch until it has seen one of the new monitor.
 * One track is attached at a time; a context that is no longer the current one
 * can do nothing. Unused on a host without `media`.
 */
export class MediaGate {
  private current: { channel: RTCDataChannel; requestKeyframe: () => void; detach?: () => void } | null = null;
  private firstFrameSeen = false;
  private hold = new MonitorSwitchHold();
  private switchTimer: ReturnType<typeof setInterval> | undefined;
  /** How long the switch has taken, in time the page was visible. */
  private switchMs = 0;
  private stalled = false;

  constructor(private readonly io: MediaGateIO) {}

  isOpen(): boolean {
    return this.firstFrameSeen && !this.hold.isWaiting();
  }

  /** There is a picture, but not yet that of the monitor that was asked for. */
  isSwitching(): boolean {
    return this.firstFrameSeen && this.hold.isWaiting();
  }

  isSwitchStalled(): boolean {
    return this.stalled;
  }

  /** A new video track: closes input and hands the track to the host. */
  attach(media: NonNullable<RemoteDesktopHost['media']>, peer: VideoTrackPeer, video: HTMLVideoElement): void {
    // A switch goes on over a new track of the same connection.
    if (this.current?.channel === peer.controlChannel) this.dropTrack();
    else this.detach();
    const requestKeyframe = () => {
      if (isCurrent() && peer.controlChannel.readyState === 'open') {
        peer.controlChannel.send(JSON.stringify({ type: 'request_keyframe' }));
      }
    };
    const entry: NonNullable<typeof this.current> = { channel: peer.controlChannel, requestKeyframe };
    this.current = entry;
    const isCurrent = () => this.current === entry;
    const context: PeerMediaContext = {
      pc: peer.pc,
      video,
      requestKeyframe,
      markFirstFrame: () => {
        if (!isCurrent() || this.firstFrameSeen) return;
        this.firstFrameSeen = true;
        if (this.isOpen()) this.io.onOpened();
      },
      framePresented: (frame) => {
        if (isCurrent()) this.duringSwitch(() => this.hold.onFrame(frame));
      },
      failTerminal: (kind) => {
        if (isCurrent()) this.io.onTerminal(kind);
      },
    };
    const detach = media.attach(context);
    // The host may have reported a failure from inside attach.
    if (isCurrent()) entry.detach = detach;
    else detach();
  }

  /** The operator asks for a monitor: input closes now, before the request is sent. */
  requestSwitch(target: SwitchTarget): void {
    this.close();
    // After the stall the earlier requests may stay without an answer.
    this.hold.onRequest(target, this.stalled);
    this.startSwitchClock();
  }

  /** The agent sent `monitor_switched`. */
  onMonitorSwitched(msg: Record<string, unknown>): void {
    if (this.hold.movesUnasked(msg)) {
      this.close();
      this.startSwitchClock();
    }
    this.duringSwitch(() => this.hold.onSwitched(msg, performance.now()));
  }

  /** The connection is gone or being replaced: input closes and the host lets go of the track. */
  detach(): void {
    this.dropTrack();
    this.stopSwitchClock();
    this.hold = new MonitorSwitchHold();
  }

  private dropTrack(): void {
    const entry = this.current;
    this.current = null;
    this.close();
    this.firstFrameSeen = false;
    entry?.detach?.();
  }

  private close(): void {
    if (this.isOpen()) this.io.onClosing();
  }

  /** Runs what may end a switch, and opens input when it did. */
  private duringSwitch(step: () => void): void {
    const waited = this.hold.isWaiting();
    step();
    if (!waited || this.hold.isWaiting()) return;
    this.stopSwitchClock();
    if (this.isOpen()) this.io.onOpened();
  }

  private startSwitchClock(): void {
    this.stopSwitchClock();
    this.switchMs = 0;
    this.switchTimer = setInterval(() => {
      // No frame is shown in a hidden tab, whatever the agent sends.
      if (document.hidden) return;
      this.switchMs += SWITCH_KEYFRAME_MS;
      try {
        this.current?.requestKeyframe();
      } catch {
        // The channel is closing; the connection has its own handling.
      }
      if (this.switchMs >= SWITCH_STALLED_MS && !this.stalled) this.setStalled(true);
    }, SWITCH_KEYFRAME_MS);
  }

  private stopSwitchClock(): void {
    clearInterval(this.switchTimer);
    this.switchTimer = undefined;
    if (this.stalled) this.setStalled(false);
  }

  private setStalled(stalled: boolean): void {
    this.stalled = stalled;
    this.io.onSwitchStalled(stalled);
  }
}
