import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_THRESHOLDS as T, createMediaWatchdog } from './mediaWatchdog';
import { readInboundVideo, type InboundVideoSample } from './rawInboundVideo';

/** A watchdog on a hand-driven clock, sampled once a second as the host does. */
function setup() {
  let now = 1_000_000;
  const io = {
    now: () => now,
    requestKeyframe: vi.fn(),
    onFirstFrame: vi.fn(),
    onTerminal: vi.fn(),
    onNoMedia: vi.fn(),
  };
  const dog = createMediaWatchdog(io);
  /** Lets `ms` pass, with a sample each second made by `next`. */
  const run = (ms: number, next: (second: number) => InboundVideoSample | null) => {
    for (let second = 1; second <= ms / 1000; second += 1) {
      now += 1000;
      dog.onStats(next(second));
    }
  };
  return { dog, io, run, jump: (ms: number) => { now += ms; } };
}

const FRAME = { width: 1920, height: 1080 };

/** A session with a picture: some packets and frames so far. */
function withPicture() {
  const s = setup();
  s.run(1000, () => ({ packetsReceived: 100, framesDecoded: 10 }));
  s.dog.onFramePresented(FRAME);
  s.run(1000, () => ({ packetsReceived: 200, framesDecoded: 20 }));
  return s;
}

describe('before the first frame', () => {
  it.each([
    ['no video report', null],
    ['a report with zero packets', { packetsReceived: 0, framesDecoded: 0 }],
  ])('no packets within startWindow → onNoMedia, never onTerminal (%s)', (_name, sample) => {
    const { io, run } = setup();
    run(T.startWindowMs - 1000, () => sample);
    expect(io.onNoMedia).not.toHaveBeenCalled();
    run(1000, () => sample);
    expect(io.onNoMedia).toHaveBeenCalledOnce();
    run(120_000, () => sample);
    expect(io.onNoMedia).toHaveBeenCalledOnce();
    expect(io.onTerminal).not.toHaveBeenCalled();
    expect(io.requestKeyframe).not.toHaveBeenCalled();
  });

  it('packets that come after onNoMedia are still judged', () => {
    const { io, run } = setup();
    run(T.startWindowMs, () => null);
    run(60_000, (s) => ({ packetsReceived: s * 100, framesDecoded: 0 }));
    expect(io.onTerminal.mock.calls).toEqual([['decode']]);
  });

  it('packets without decoded frames → one keyframe request, then terminal decode failure', () => {
    const { io, run } = setup();
    const undecoded = (s: number) => ({ packetsReceived: s * 100, framesDecoded: 0 });
    run(T.decodeGraceMs, undecoded);
    expect(io.requestKeyframe).not.toHaveBeenCalled();
    run(1000, undecoded);
    expect(io.requestKeyframe).toHaveBeenCalledOnce();
    run(T.decodeGraceMs - 1000, undecoded);
    expect(io.onTerminal).not.toHaveBeenCalled();
    run(1000, undecoded);
    expect(io.onTerminal.mock.calls).toEqual([['decode']]);
    run(60_000, undecoded);
    expect(io.onTerminal).toHaveBeenCalledOnce();
    expect(io.requestKeyframe).toHaveBeenCalledOnce();
    expect(io.onFirstFrame).not.toHaveBeenCalled();
  });

  it('a decoder that wakes up on the keyframe is not failed', () => {
    const { dog, io, run } = setup();
    run(T.decodeGraceMs + 1000, (s) => ({ packetsReceived: s * 100, framesDecoded: 0 }));
    expect(io.requestKeyframe).toHaveBeenCalledOnce();
    run(1000, () => ({ packetsReceived: 900, framesDecoded: 1 }));
    dog.onFramePresented(FRAME);
    run(30_000, (s) => ({ packetsReceived: 900 + s, framesDecoded: 1 + s }));
    expect(io.onFirstFrame).toHaveBeenCalledOnce();
    expect(io.onTerminal).not.toHaveBeenCalled();
  });

  it('frames decoded but never presented → terminal present failure', () => {
    const { io, run } = setup();
    const unseen = (s: number) => ({ packetsReceived: s * 100, framesDecoded: s * 10 });
    run(T.presentGraceMs, unseen);
    expect(io.onTerminal).not.toHaveBeenCalled();
    run(1000, unseen);
    expect(io.onTerminal.mock.calls).toEqual([['present']]);
  });

  it('first presented frame → onFirstFrame once', () => {
    const { dog, io } = setup();
    dog.onFramePresented({ width: 0, height: 0 });
    expect(io.onFirstFrame).not.toHaveBeenCalled();
    dog.onFramePresented(FRAME);
    dog.onFramePresented(FRAME);
    expect(io.onFirstFrame).toHaveBeenCalledOnce();
  });

  it.each([[2, 2], [15, 1080], [1920, 15]])('a frame of %i x %i is no picture: it opens nothing and the limits go on', (width, height) => {
    const { dog, io, run } = setup();
    const unseen = () => ({ packetsReceived: 100, framesDecoded: 1 });
    run(1000, unseen);
    dog.onFramePresented({ width, height });
    expect(io.onFirstFrame).not.toHaveBeenCalled();
    run(T.presentGraceMs, unseen);
    expect(io.onTerminal.mock.calls).toEqual([['present']]);
  });

  it('16 x 16 is the smallest picture', () => {
    const { dog, io } = setup();
    dog.onFramePresented({ width: 16, height: 16 });
    expect(io.onFirstFrame).toHaveBeenCalledOnce();
  });
});

describe('after the first frame', () => {
  it('packets rising, framesDecoded flat → keyframe, then stall after stallGrace', () => {
    const { io, run } = withPicture();
    const stuck = (s: number) => ({ packetsReceived: 200 + s, framesDecoded: 20 });
    run(T.stallKeyframeMs - 1000, stuck);
    expect(io.requestKeyframe).not.toHaveBeenCalled();
    run(1000, (s) => stuck(s + 100));
    expect(io.requestKeyframe).toHaveBeenCalledOnce();
    run(T.stallGraceMs - 1000, (s) => stuck(s + 200));
    expect(io.onTerminal).not.toHaveBeenCalled();
    run(1000, (s) => stuck(s + 300));
    expect(io.onTerminal.mock.calls).toEqual([['stall']]);
    expect(io.requestKeyframe).toHaveBeenCalledOnce();
  });

  it('decoding that resumes ends the episode, and the next one asks for a keyframe again', () => {
    const { io, run } = withPicture();
    run(6000, (s) => ({ packetsReceived: 200 + s, framesDecoded: 20 }));
    run(1000, () => ({ packetsReceived: 300, framesDecoded: 21 }));
    run(6000, (s) => ({ packetsReceived: 300 + s, framesDecoded: 21 }));
    expect(io.requestKeyframe).toHaveBeenCalledTimes(2);
    expect(io.onTerminal).not.toHaveBeenCalled();
  });

  it('no packets after the first frame is idle, not a stall', () => {
    const { io, run } = withPicture();
    run(3_600_000, () => ({ packetsReceived: 200, framesDecoded: 20 }));
    expect(io.onTerminal).not.toHaveBeenCalled();
    expect(io.requestKeyframe).not.toHaveBeenCalled();
  });

  it('idle time between two bursts does not count towards a stall', () => {
    const { io, run } = withPicture();
    run(1000, () => ({ packetsReceived: 201, framesDecoded: 20 }));
    run(600_000, () => ({ packetsReceived: 201, framesDecoded: 20 }));
    run(1000, () => ({ packetsReceived: 202, framesDecoded: 20 }));
    expect(io.onTerminal).not.toHaveBeenCalled();
  });

  it('a gap between two samples (a computer that slept) is not a stall', () => {
    const { io, run, jump } = withPicture();
    jump(3_600_000);
    run(3000, (s) => ({ packetsReceived: 200 + s, framesDecoded: 20 }));
    expect(io.onTerminal).not.toHaveBeenCalled();
  });
});

describe('missing framesDecoded is unknown: falls back to presentation, never reads 0', () => {
  it('a presented picture is enough', () => {
    const { dog, io, run } = setup();
    run(2000, (s) => ({ packetsReceived: s * 100 }));
    dog.onFramePresented(FRAME);
    for (let i = 0; i < 60; i += 1) {
      dog.onFramePresented(FRAME);
      run(1000, () => ({ packetsReceived: 1000 + i }));
    }
    expect(io.onFirstFrame).toHaveBeenCalledOnce();
    expect(io.onTerminal).not.toHaveBeenCalled();
  });

  it('never a decode failure: without any picture it is a present failure', () => {
    const { io, run } = setup();
    run(60_000, (s) => ({ packetsReceived: s * 100 }));
    expect(io.requestKeyframe).toHaveBeenCalledOnce();
    expect(io.onTerminal.mock.calls).toEqual([['present']]);
  });

  it('missing packetsReceived is not "no media"', () => {
    const { io, run } = setup();
    run(60_000, () => ({}));
    expect(io.onNoMedia).not.toHaveBeenCalled();
    expect(io.onTerminal).not.toHaveBeenCalled();
  });

  it('failed reads after the first frame conclude nothing', () => {
    const { io, run } = withPicture();
    run(60_000, () => null);
    expect(io.onTerminal).not.toHaveBeenCalled();
  });
});

it('onTrackReplaced re-arms (counters reset, first frame needed again)', () => {
  const { dog, io, run } = withPicture();
  dog.onTrackReplaced();
  // The new track counts from zero; against the old counters this would look odd.
  run(T.decodeGraceMs * 2 + 1000, (s) => ({ packetsReceived: s, framesDecoded: 0 }));
  expect(io.onTerminal.mock.calls).toEqual([['decode']]);

  const again = withPicture();
  again.dog.onTrackReplaced();
  again.dog.onFramePresented(FRAME);
  expect(again.io.onFirstFrame).toHaveBeenCalledTimes(2);
});

describe('a hidden tab', () => {
  it('suspends stall detection; visible resumes with a fresh baseline', () => {
    const { dog, io, run } = withPicture();
    const stuck = (s: number) => ({ packetsReceived: 200 + s, framesDecoded: 20 });
    run(6000, stuck);
    expect(io.requestKeyframe).toHaveBeenCalledOnce();
    dog.setHidden(true);
    run(600_000, (s) => stuck(100 + s));
    expect(io.onTerminal).not.toHaveBeenCalled();
    dog.setHidden(false);
    // One sample for the new baseline, then a full new episode.
    run(T.stallKeyframeMs + T.stallGraceMs, (s) => stuck(10_000 + s));
    expect(io.onTerminal).not.toHaveBeenCalled();
    run(1000, () => stuck(20_000));
    expect(io.onTerminal.mock.calls).toEqual([['stall']]);
  });

  it('suspends the checks before the first frame too: nothing is shown in a hidden tab', () => {
    const { dog, io, run } = setup();
    dog.setHidden(true);
    run(600_000, (s) => ({ packetsReceived: s, framesDecoded: s }));
    dog.setHidden(false);
    run(T.presentGraceMs, (s) => ({ packetsReceived: 1000 + s, framesDecoded: 1000 + s }));
    expect(io.onTerminal).not.toHaveBeenCalled();
    expect(io.onNoMedia).not.toHaveBeenCalled();
    dog.onFramePresented(FRAME);
    expect(io.onFirstFrame).toHaveBeenCalledOnce();
  });
});

it('says nothing after dispose', () => {
  const { dog, io, run } = setup();
  dog.dispose();
  dog.onFramePresented(FRAME);
  run(60_000, (s) => ({ packetsReceived: s, framesDecoded: 0 }));
  for (const call of [io.onFirstFrame, io.onTerminal, io.onNoMedia, io.requestKeyframe]) expect(call).not.toHaveBeenCalled();
});

describe('readInboundVideo', () => {
  const report = (...stats: object[]) => new Map(stats.map((s, i) => [String(i), s])) as unknown as RTCStatsReport;

  it('returns the raw counters of the video report', () => {
    expect(readInboundVideo(report(
      { type: 'inbound-rtp', kind: 'audio', packetsReceived: 7 },
      { type: 'outbound-rtp', kind: 'video', packetsReceived: 8 },
      { type: 'inbound-rtp', kind: 'video', packetsReceived: 9, framesDecoded: 0 },
    ))).toEqual({ packetsReceived: 9, framesDecoded: 0 });
  });

  it('returns undefined fields, not 0, when absent', () => {
    const sample = readInboundVideo(report({ type: 'inbound-rtp', kind: 'video' }));
    expect(sample).not.toBeNull();
    expect(sample?.framesDecoded).toBeUndefined();
    expect(sample?.packetsReceived).toBeUndefined();
  });

  it('is null without a video report', () => {
    expect(readInboundVideo(report({ type: 'inbound-rtp', kind: 'audio', packetsReceived: 1 }))).toBeNull();
  });
});
