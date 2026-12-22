import type { MediaFailure, PeerMediaContext, RemoteDesktopHost } from './host';

/** The peer a video track arrived on. */
export interface VideoTrackPeer {
  pc: RTCPeerConnection;
  controlChannel: RTCDataChannel;
}

export interface MediaGateIO {
  /** Called while input is still open, just before it closes: release what is held, drop what is pending. */
  onClosing(): void;
  /** The current track showed its first frame; input is open. */
  onOpened(): void;
  onTerminal(kind: MediaFailure): void;
}

/**
 * Holds input until the host has seen the first frame of the current video
 * track. One track is attached at a time; a context that is no longer the
 * current one can do nothing. Unused on a host without `media`.
 */
export class MediaGate {
  private current: { detach?: () => void } | null = null;
  private open = false;

  constructor(private readonly io: MediaGateIO) {}

  isOpen(): boolean {
    return this.open;
  }

  /** A new video track: closes input and hands the track to the host. */
  attach(media: NonNullable<RemoteDesktopHost['media']>, peer: VideoTrackPeer, video: HTMLVideoElement): void {
    this.detach();
    const entry: { detach?: () => void } = {};
    this.current = entry;
    const isCurrent = () => this.current === entry;
    const context: PeerMediaContext = {
      pc: peer.pc,
      video,
      requestKeyframe: () => {
        if (isCurrent() && peer.controlChannel.readyState === 'open') {
          peer.controlChannel.send(JSON.stringify({ type: 'request_keyframe' }));
        }
      },
      markFirstFrame: () => {
        if (!isCurrent() || this.open) return;
        this.open = true;
        this.io.onOpened();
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

  /** The track is gone or being replaced: input closes and the host lets go of it. */
  detach(): void {
    const entry = this.current;
    this.current = null;
    if (this.open) {
      this.io.onClosing();
      this.open = false;
    }
    entry?.detach?.();
  }
}
