/**
 * Can this browser take the remote desktop's video? Asked before any session is
 * created, by capability and never by user agent. A yes is evidence, not proof:
 * the media watchdog decides from the real stream (mediaWatchdog.ts).
 */

export type PreflightResult =
  /** `engine` only picks the "not officially supported" notice; it never decides. */
  | { ok: true; engine: 'chromium' | 'other' }
  | { ok: false; reason: 'no-webrtc' | 'no-h264' };

export interface PreflightEnv {
  RTCPeerConnection?: typeof RTCPeerConnection;
  RTCRtpReceiver?: typeof RTCRtpReceiver;
  userAgentData?: { brands?: { brand: string }[] };
}

/** How long the offer may take before the check gives up. */
export const PREFLIGHT_TIMEOUT_MS = 10_000;

/**
 * Whether an offer has H.264 in a form the agent's stream fits: some
 * `H264/90000` payload with `packetization-mode=1`. The profile is not looked
 * at, since browsers offer Baseline and still decode the agent's Main stream.
 */
export function offerHasUsableH264(sdp: string): boolean {
  // Payload type numbers only mean something inside their own media section.
  return sdp.split(/^(?=m=)/m).some((section) => {
    if (!section.startsWith('m=video')) return false;
    return [...section.matchAll(/^a=rtpmap:(\d+) H264\/90000\s*$/gim)].some(([, payloadType]) => {
      const fmtp = new RegExp(`^a=fmtp:${payloadType} (.*)$`, 'm').exec(section)?.[1] ?? '';
      return fmtp.split(';').some((parameter) => parameter.trim() === 'packetization-mode=1');
    });
  });
}

function browserEnv(): PreflightEnv {
  return {
    RTCPeerConnection: globalThis.RTCPeerConnection,
    RTCRtpReceiver: globalThis.RTCRtpReceiver,
    userAgentData: (globalThis.navigator as { userAgentData?: PreflightEnv['userAgentData'] } | undefined)?.userAgentData,
  };
}

/** The video types the browser lists, or null when it does not say. */
function listedVideoTypes(receiver: PreflightEnv['RTCRtpReceiver']): string[] | null {
  try {
    return receiver?.getCapabilities?.('video')?.codecs.map((codec) => codec.mimeType.toLowerCase()) ?? null;
  } catch {
    return null;
  }
}

/** The offer of a throwaway peer that only receives video, or null when there is none. */
async function probeOffer(Peer: typeof RTCPeerConnection): Promise<string | null> {
  let peer: RTCPeerConnection | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    peer = new Peer();
    peer.addTransceiver('video', { direction: 'recvonly' });
    const offer = await Promise.race([
      peer.createOffer(),
      new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), PREFLIGHT_TIMEOUT_MS); }),
    ]);
    return offer?.sdp ?? null;
  } catch {
    // Blocked by a policy or an extension: the same as no WebRTC.
    return null;
  } finally {
    clearTimeout(timer);
    peer?.close();
  }
}

export async function runMediaPreflight(env: PreflightEnv = browserEnv()): Promise<PreflightResult> {
  if (!env.RTCPeerConnection) return { ok: false, reason: 'no-webrtc' };
  const listed = listedVideoTypes(env.RTCRtpReceiver);
  if (listed && !listed.includes('video/h264')) return { ok: false, reason: 'no-h264' };

  const sdp = await probeOffer(env.RTCPeerConnection);
  if (sdp === null) return { ok: false, reason: 'no-webrtc' };
  if (!offerHasUsableH264(sdp)) return { ok: false, reason: 'no-h264' };

  const chromium = env.userAgentData?.brands?.some(({ brand }) => brand === 'Chromium') ?? false;
  return { ok: true, engine: chromium ? 'chromium' : 'other' };
}
