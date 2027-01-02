import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PREFLIGHT_TIMEOUT_MS, offerHasUsableH264, runMediaPreflight, type PreflightEnv } from './mediaPreflight';

const fixture = (name: string) => readFileSync(resolve(__dirname, '__fixtures__', name), 'utf8');
const CHROMIUM = fixture('offer-chromium-h264.sdp');
const FIREFOX_NONE = fixture('offer-firefox-no-h264.sdp');
const FIREFOX_BASELINE = fixture('offer-firefox-openh264-baseline.sdp');

function fakePeer(createOffer: () => Promise<{ sdp?: string }>) {
  const close = vi.fn();
  const addTransceiver = vi.fn();
  const Peer = vi.fn(function (this: object) {
    Object.assign(this, { close, addTransceiver, createOffer });
  });
  return { Peer: Peer as unknown as typeof RTCPeerConnection, close, addTransceiver };
}

function envWith(sdp: string, extra: Partial<PreflightEnv> = {}) {
  const peer = fakePeer(async () => ({ sdp }));
  return { ...peer, env: { RTCPeerConnection: peer.Peer, ...extra } satisfies PreflightEnv };
}

const receiver = (mimeTypes: string[] | null) => ({
  getCapabilities: () => (mimeTypes && { codecs: mimeTypes.map((mimeType) => ({ mimeType })), headerExtensions: [] }),
}) as unknown as typeof RTCRtpReceiver;

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe('offerHasUsableH264', () => {
  it('accepts the Chromium offer', () => expect(offerHasUsableH264(CHROMIUM)).toBe(true));
  it('refuses a Firefox offer without H.264', () => expect(offerHasUsableH264(FIREFOX_NONE)).toBe(false));
  it('accepts Firefox with OpenH264, Baseline only', () => expect(offerHasUsableH264(FIREFOX_BASELINE)).toBe(true));

  it('refuses H.264 without packetization-mode=1', () => {
    expect(offerHasUsableH264(FIREFOX_BASELINE.replace(';packetization-mode=1', ''))).toBe(false);
    expect(offerHasUsableH264(CHROMIUM.replaceAll('packetization-mode=1', 'packetization-mode=0'))).toBe(false);
    expect(offerHasUsableH264(CHROMIUM.replaceAll('packetization-mode=1', 'packetization-mode=10'))).toBe(false);
  });

  it('does not take the parameters of another payload type', () => {
    const sdp = 'm=video 9 X 96 97\na=rtpmap:96 H264/90000\na=rtpmap:97 VP8/90000\na=fmtp:97 packetization-mode=1\n';
    expect(offerHasUsableH264(sdp)).toBe(false);
  });

  it('reads CRLF line ends, which is what a browser returns', () => {
    expect(offerHasUsableH264(CHROMIUM.replaceAll('\n', '\r\n'))).toBe(true);
  });
});

describe('runMediaPreflight', () => {
  it('chromium fixture passes, with one receive-only video transceiver', async () => {
    const { env, addTransceiver, close } = envWith(CHROMIUM, {
      RTCRtpReceiver: receiver(['video/VP8', 'video/H264']),
      userAgentData: { brands: [{ brand: 'Not A Brand' }, { brand: 'Chromium' }] },
    });
    expect(await runMediaPreflight(env)).toEqual({ ok: true, engine: 'chromium' });
    expect(addTransceiver.mock.calls).toEqual([['video', { direction: 'recvonly' }]]);
    expect(close).toHaveBeenCalledOnce();
  });

  it('firefox without H.264 fails no-h264', async () => {
    expect(await runMediaPreflight(envWith(FIREFOX_NONE).env)).toEqual({ ok: false, reason: 'no-h264' });
  });

  it('firefox OpenH264 Baseline-only passes', async () => {
    expect(await runMediaPreflight(envWith(FIREFOX_BASELINE).env)).toEqual({ ok: true, engine: 'other' });
  });

  it('missing RTCPeerConnection → no-webrtc', async () => {
    expect(await runMediaPreflight({})).toEqual({ ok: false, reason: 'no-webrtc' });
  });

  it('capabilities that list no H.264 fail without opening a peer', async () => {
    const { env, Peer } = envWith(CHROMIUM, { RTCRtpReceiver: receiver(['video/VP8']) });
    expect(await runMediaPreflight(env)).toEqual({ ok: false, reason: 'no-h264' });
    expect(Peer).not.toHaveBeenCalled();
  });

  it.each([
    ['missing', {} as typeof RTCRtpReceiver],
    ['null', receiver(null)],
    ['throwing', { getCapabilities: () => { throw new Error('no'); } } as unknown as typeof RTCRtpReceiver],
  ])('getCapabilities %s falls through to the offer probe', async (_name, RTCRtpReceiver) => {
    expect(await runMediaPreflight(envWith(CHROMIUM, { RTCRtpReceiver }).env)).toMatchObject({ ok: true });
    expect(await runMediaPreflight(envWith(FIREFOX_NONE, { RTCRtpReceiver }).env)).toEqual({ ok: false, reason: 'no-h264' });
  });

  it('the probe peer is closed even when createOffer throws', async () => {
    const { Peer, close } = fakePeer(async () => { throw new Error('refused'); });
    expect(await runMediaPreflight({ RTCPeerConnection: Peer })).toEqual({ ok: false, reason: 'no-webrtc' });
    expect(close).toHaveBeenCalledOnce();
  });

  it('a peer that cannot be made is no-webrtc', async () => {
    const Peer = vi.fn(function () { throw new Error('disabled'); }) as unknown as typeof RTCPeerConnection;
    expect(await runMediaPreflight({ RTCPeerConnection: Peer })).toEqual({ ok: false, reason: 'no-webrtc' });
  });

  it('an offer that never comes ends the check and closes the peer', async () => {
    const { Peer, close } = fakePeer(() => new Promise(() => {}));
    const result = runMediaPreflight({ RTCPeerConnection: Peer });
    await vi.advanceTimersByTimeAsync(PREFLIGHT_TIMEOUT_MS);
    expect(await result).toEqual({ ok: false, reason: 'no-webrtc' });
    expect(close).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('brands without Chromium → engine other', async () => {
    const { env } = envWith(CHROMIUM, { userAgentData: { brands: [{ brand: 'Something Else' }] } });
    expect(await runMediaPreflight(env)).toEqual({ ok: true, engine: 'other' });
  });
});
