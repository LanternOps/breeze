import type { InboundVideoSample } from './rawInboundVideo';

export interface WatchdogIO {
  now(): number;
  requestKeyframe(): void;
  /** A frame is on screen for the first time since the track started. */
  onFirstFrame(): void;
  /** The video cannot be used. Called once; the watchdog is silent afterwards. */
  onTerminal(kind: 'decode' | 'present' | 'stall'): void;
  /** No video arrived in time: a network, agent or consent matter, not the browser. Not terminal. */
  onNoMedia(): void;
}

export interface WatchdogThresholds {
  /** How long the first packet may take. */
  startWindowMs: number;
  /** Packets without a decoded frame: a keyframe is asked for after this, and it gets as long again. */
  decodeGraceMs: number;
  /** How long a decoded frame may take to be shown. */
  presentGraceMs: number;
  /** After the first frame: undecoded packets for this long ask for a keyframe. */
  stallKeyframeMs: number;
  /** How long that keyframe gets before the session is given up. */
  stallGraceMs: number;
}

/** Provisional: to be tuned from the lab runs. */
export const DEFAULT_THRESHOLDS: WatchdogThresholds = {
  startWindowMs: 15_000,
  decodeGraceMs: 5_000,
  presentGraceMs: 3_000,
  stallKeyframeMs: 2_000,
  stallGraceMs: 8_000,
};

export interface MediaWatchdog {
  /** One reading of the counters, about once a second; null when they could not be read. */
  onStats(sample: InboundVideoSample | null): void;
  onFramePresented(size: { width: number; height: number }): void;
  onTrackReplaced(): void;
  setHidden(hidden: boolean): void;
  dispose(): void;
}

/** The smallest frame that can be a screen. After a failed connection some browsers show one of 2 x 2 pixels. */
const MIN_PICTURE_PX = 16;

export function isPicture({ width, height }: { width: number; height: number }): boolean {
  return width >= MIN_PICTURE_PX && height >= MIN_PICTURE_PX;
}

/** The most time one reading may account for, so a suspended computer does not read as a stall. */
const MAX_STEP_MS = 2_000;

/**
 * Decides from the real stream whether the browser shows the remote desktop.
 *
 * All limits are measured in time the tab was visible. An unreported counter is
 * unknown, never 0: only then does what was presented decide about a stall.
 */
export function createMediaWatchdog(io: WatchdogIO, thresholds: Partial<WatchdogThresholds> = {}): MediaWatchdog {
  const limits = { ...DEFAULT_THRESHOLDS, ...thresholds };

  let clock = 0;
  let lastNow = io.now();
  let hidden = false;
  let done = false;
  let firstFrameSeen = false;
  let noMediaReported = false;

  // What is measured since the track started, or since the tab was shown again.
  let startedAt = 0;
  let packetsSince: number | null = null;
  let decodedSince: number | null = null;
  let keyframeAskedAt: number | null = null;
  let previous: InboundVideoSample | null = null;
  let presentedSinceSample = false;
  /** Time packets kept coming in while nothing was decoded. */
  let stalledMs = 0;

  const rearm = () => {
    startedAt = clock;
    packetsSince = null;
    decodedSince = null;
    keyframeAskedAt = null;
    previous = null;
    presentedSinceSample = false;
    stalledMs = 0;
  };

  /** Moves the visible-time clock on and returns by how much. */
  const advance = () => {
    const now = io.now();
    const step = hidden ? 0 : Math.min(Math.max(now - lastNow, 0), MAX_STEP_MS);
    lastNow = now;
    clock += step;
    return step;
  };

  const askForKeyframe = () => {
    keyframeAskedAt = clock;
    io.requestKeyframe();
  };

  const terminal = (kind: 'decode' | 'present' | 'stall') => {
    done = true;
    io.onTerminal(kind);
  };

  const checkStart = (sample: InboundVideoSample | null) => {
    const packets = sample?.packetsReceived;
    const decoded = sample?.framesDecoded;
    if (decoded !== undefined && decoded > 0) decodedSince ??= clock;
    if (decodedSince !== null) {
      if (clock - decodedSince >= limits.presentGraceMs) terminal('present');
      return;
    }

    if (packets !== undefined && packets > 0) packetsSince ??= clock;
    if (packetsSince === null) {
      const unknown = sample !== null && packets === undefined;
      if (!noMediaReported && !unknown && clock - startedAt >= limits.startWindowMs) {
        noMediaReported = true;
        io.onNoMedia();
      }
      return;
    }
    if (keyframeAskedAt === null) {
      if (clock - packetsSince >= limits.decodeGraceMs) askForKeyframe();
    } else if (clock - keyframeAskedAt >= limits.decodeGraceMs) {
      terminal(decoded === undefined ? 'present' : 'decode');
    }
  };

  const checkStall = (sample: InboundVideoSample | null, step: number) => {
    const before = previous;
    if (sample) previous = sample;
    const presented = presentedSinceSample;
    presentedSinceSample = false;

    const decoded = sample?.framesDecoded;
    if (decoded === undefined ? presented : decoded !== before?.framesDecoded) {
      stalledMs = 0;
      keyframeAskedAt = null;
      return;
    }
    // Without new packets the remote screen is idle, for however long.
    const arriving = sample?.packetsReceived !== undefined && before?.packetsReceived !== undefined
      && sample.packetsReceived > before.packetsReceived;
    if (!arriving) return;
    stalledMs += step;
    if (keyframeAskedAt === null) {
      if (stalledMs >= limits.stallKeyframeMs) askForKeyframe();
    } else if (stalledMs >= limits.stallKeyframeMs + limits.stallGraceMs) {
      terminal('stall');
    }
  };

  return {
    onStats(sample) {
      if (done) return;
      const step = advance();
      if (hidden) return;
      if (firstFrameSeen) checkStall(sample, step);
      else checkStart(sample);
    },
    onFramePresented(size) {
      if (done || !isPicture(size)) return;
      presentedSinceSample = true;
      if (firstFrameSeen) return;
      firstFrameSeen = true;
      previous = null;
      keyframeAskedAt = null;
      io.onFirstFrame();
    },
    onTrackReplaced() {
      advance();
      firstFrameSeen = false;
      noMediaReported = false;
      rearm();
    },
    setHidden(next) {
      if (next === hidden) return;
      advance();
      hidden = next;
      if (!hidden) rearm();
    },
    dispose() {
      done = true;
    },
  };
}
