/**
 * WebRTC session management for remote desktop P2P streaming.
 * Uses H264 video track from the agent's pion peer connection.
 */

import { classifyAnswerPoll, resolveAnswerTimeoutMs } from './answerPoll';
import { apiFetch, fetchFromAgentOwner, slotApiUrl } from './api';
import { createIceTrickle } from './iceTrickle';
import { formatViewerString, type ViewerStrings } from './strings/types';
import { ViewerTextError, serverTextOr, type ViewerText } from './strings/viewerText';

/**
 * Error thrown when the remote agent reports a session failure
 * (e.g. screen capture unsupported, no H264 encoder).
 * Distinguished from local WebRTC setup errors so callers can
 * avoid futile fallback attempts.
 */
export class AgentSessionError extends ViewerTextError {
  constructor(text: string | ViewerText) {
    super(typeof text === 'string' ? serverTextOr(text, (s: ViewerStrings) => s.agentStartFailed) : text);
    this.name = 'AgentSessionError';
  }
}

/**
 * A server-decided isolation restriction is terminal for this WebRTC attempt.
 * Reuse AgentSessionError's transport/UI propagation so the operator sees the
 * specific refusal instead of a generic connection failure or automatic retry.
 */
export class RelayRequiredError extends AgentSessionError {
  constructor(text?: string | ViewerText) {
    super(typeof text === 'function' ? text : serverTextOr(text, (s: ViewerStrings) => s.relayRequired));
    this.name = 'RelayRequiredError';
  }
}

function relayRequiredErrorFromResponse(data: unknown): RelayRequiredError | undefined {
  if (typeof data !== 'object' || data === null || !('code' in data)) return;
  if (data.code !== 'isolation_relay_unavailable' && data.code !== 'isolation_relay_not_permitted') return;
  return new RelayRequiredError(
    'error' in data && typeof data.error === 'string' && data.error.length > 0 ? data.error : undefined,
  );
}

/**
 * Error thrown when the server rejects access to the session because it has
 * already ended (HTTP 401 'Session ended' from the mid-session revocation
 * guard — see Finding #5). The single-session viewer token can never connect
 * to this session again, so callers MUST stop retrying the same sessionId and
 * surface a terminal "session ended" state rather than hammering the endpoint.
 *
 * A string (#5300) carries the session's remote_sessions.errorMessage when the
 * caller looked one up (fetchSessionEndedReason) and the API had one to give
 * — e.g. the no-video watchdog's swallowed capture error — so a mid-session
 * failure can be shown the same way a failed start already is (#5284/#5295).
 * Defaults to the generic text of the catalog when no such reason exists or it is blank, so a
 * caller can tell the two apart by the type of `text`.
 */
export class SessionEndedError extends ViewerTextError {
  constructor(text?: string | ViewerText) {
    super(typeof text === 'function' ? text : serverTextOr(text, (s: ViewerStrings) => s.sessionEnded));
    this.name = 'SessionEndedError';
  }
}

/**
 * Every 401 on the viewer offer/poll path is terminal.
 *
 * A viewer token authorizes exactly one still-live session, so once the server
 * starts 401ing there is nothing a retry can recover — it has already decided
 * the token, its JTI, or the session itself is no longer valid.
 *
 * This deliberately does NOT inspect the response body. It used to match on the
 * text ("session ended"/"revoked"/"no longer active"), which silently missed
 * most of the 401s the API actually returns — `Session closed`, `Missing viewer
 * token`, `Invalid or expired viewer token` — so the answer poll kept hammering
 * a dead session until it timed out, burning the caller's per-IP rate-limit
 * budget and 429ing the operator's own dashboard (issue #3041). Status alone is
 * the reliable signal; matching prose is not.
 */
export function isSessionEndedResponse(status: number): boolean {
  return status === 401;
}

/**
 * True when a response status means this connection attempt can never succeed,
 * so repeating the identical request is pure wasted load.
 *
 * Any 4xx qualifies except the two that explicitly invite a retry — 408
 * (request timeout) and 429 (rate limited). Everything else the viewer
 * endpoints return (400 not-a-desktop-session, 403 policy-denied or
 * owner-mismatch, 404 session-not-found) reflects session, token, or policy
 * state that the next poll cannot change. 401 is terminal too, but callers
 * check {@link isSessionEndedResponse} first so it surfaces as the dedicated
 * SessionEndedError.
 */
export function isUnretryableViewerStatus(status: number): boolean {
  return status >= 400 && status < 500 && status !== 408 && status !== 429;
}

/**
 * Retry-After as milliseconds, or null when absent/unparseable. Only the
 * delta-seconds form is honoured — that's what the API emits.
 */
export function parseRetryAfterMs(headerValue: string | null): number | null {
  if (!headerValue) return null;
  const seconds = Number(headerValue.trim());
  if (!Number.isFinite(seconds) || seconds < 0) return null;
  return seconds * 1000;
}

/**
 * Error thrown when this WebView has no WebRTC implementation at all, so no
 * amount of retrying or re-signalling can ever produce a peer connection.
 * Distinguished from a *failed* connection attempt: callers should fall
 * straight through to the WebSocket transport and tell the user why, rather
 * than treating it as a transient error worth another attempt.
 */
export class WebRTCUnsupportedError extends Error {
  constructor(
    message = 'WebRTC is not available in this WebView, so remote desktop cannot use the WebRTC transport.',
  ) {
    super(message);
    this.name = 'WebRTCUnsupportedError';
  }
}

/**
 * Whether this WebView can construct an RTCPeerConnection at all.
 *
 * The Linux Viewer is a Tauri app rendered by webkit2gtk. Whether that build
 * exposes WebRTC depends entirely on how the distro compiled webkit2gtk and
 * whether the matching GStreamer plugins are installed — on a fair number of
 * builds `RTCPeerConnection` is simply not a global. Reading it as a bare
 * identifier would itself throw a ReferenceError there, so this MUST stay a
 * `typeof` check against the global object (issue #3410).
 */
export function isWebRTCSupported(): boolean {
  return typeof (globalThis as { RTCPeerConnection?: unknown }).RTCPeerConnection === 'function';
}

export interface AuthenticatedConnectionParams {
  sessionId: string;
  apiUrl: string;
  accessToken: string;
  /** Device UUID — required for VNC tunnel creation and desktop-access polling. */
  deviceId?: string;
}

export interface WebRTCSession {
  pc: RTCPeerConnection;
  inputChannel: RTCDataChannel;
  controlChannel: RTCDataChannel;
  close: () => void;
}

/**
 * How long to gather before sending the offer. Candidates gathered later are
 * trickled after the answer (#9182, see iceTrickle.ts), so this only needs to
 * cover the fast host/srflx candidates.
 */
const ICE_GATHER_TIMEOUT_MS = 3000;

/**
 * Fallback ICE configuration. Used both when the ICE-servers endpoint is
 * unreachable and as the known-good config `createPeerConnection` retries with
 * before concluding a WebView cannot do WebRTC at all.
 */
const DEFAULT_ICE_SERVERS: readonly RTCIceServer[] = [{ urls: 'stun:stun.l.google.com:19302' }];

/**
 * Answer-poll pacing. The poll starts tight so a healthy agent (which answers
 * within a few hundred ms) is still picked up almost immediately, then backs
 * off geometrically so a slow or dead session doesn't turn the 15s window into
 * ~300 requests. With these values a full 15s wait costs ~35 requests instead,
 * which matters because those requests are metered against the caller's IP
 * (issue #3041).
 */
export const ANSWER_POLL_INITIAL_INTERVAL_MS = 50;
/**
 * How long to wait for the agent's answer when the API gives no budget of its
 * own (an older API, or a session with no end-user prompt). A consent-mode
 * start extends this from the poll response's `answerTimeoutMs` (#6818).
 */
export const DEFAULT_ANSWER_TIMEOUT_MS = 15_000;

/** Optional progress callbacks for createWebRTCSession. */
export interface WebRTCSessionHooks {
  /**
   * Fires once, while the answer is still outstanding, when the API reports
   * this start is waiting on the end user's consent dialog (#6818).
   */
  onAwaitingUserApproval?: () => void;
  /** Every video track, after it was put on the video element (#12358). */
  onVideoTrack?: (peer: { pc: RTCPeerConnection; controlChannel: RTCDataChannel }) => void;
  /**
   * Every audio track. It arrives while the answer is being applied, so before
   * the session is returned, and the attempt can still fail after it.
   */
  onAudioTrack?: (track: MediaStreamTrack) => void;
}
export const ANSWER_POLL_MAX_INTERVAL_MS = 500;
const ANSWER_POLL_BACKOFF_FACTOR = 1.5;

/** Next answer-poll delay, geometric up to the cap. */
export function nextAnswerPollInterval(currentMs: number): number {
  return Math.min(
    Math.round(currentMs * ANSWER_POLL_BACKOFF_FACTOR),
    ANSWER_POLL_MAX_INTERVAL_MS,
  );
}

/**
 * Whether the browser lists PCMU, the only codec an agent sends sound in. An
 * agent from before #12354 ends the whole session when an offer has an audio
 * section without it, so a browser that does not say gets no section.
 */
function receivesPcmu(): boolean {
  const codecs = globalThis.RTCRtpReceiver?.getCapabilities?.('audio')?.codecs;
  return codecs?.some((codec) => codec.mimeType.toLowerCase() === 'audio/pcmu') ?? false;
}

/**
 * One attempt at a peer connection plus its two data channels, propagating any
 * failure as-is. Callers classify; this only guarantees it leaves nothing open.
 */
function buildPeerConnection(iceServers: RTCIceServer[], relayOnly: boolean): {
  pc: RTCPeerConnection;
  inputChannel: RTCDataChannel;
  controlChannel: RTCDataChannel;
} {
  let pc: RTCPeerConnection | undefined;
  try {
    pc = new RTCPeerConnection(relayOnly ? { iceServers, iceTransportPolicy: 'relay' } : { iceServers });

    // Receive-only video transceiver (agent sends H264 video track)
    pc.addTransceiver('video', { direction: 'recvonly' });
    // The device's sound, after the video so that video keeps the first section.
    // Sound must never cost a picture.
    try {
      if (receivesPcmu()) pc.addTransceiver('audio', { direction: 'recvonly' });
    } catch (err) {
      console.warn('No remote audio in this session: the audio section could not be created:', err);
    }

    // DataChannels for input events and control messages.
    // Input uses ordered + unreliable delivery: ordered ensures mouse_down →
    // mouse_move → mouse_up arrive in sequence (required for drag operations),
    // maxRetransmits: 0 keeps latency low by skipping retransmission of lost packets.
    const inputChannel = pc.createDataChannel('input', { ordered: true, maxRetransmits: 0 });
    const controlChannel = pc.createDataChannel('control', { ordered: true });
    return { pc, inputChannel, controlChannel };
  } catch (err) {
    // Don't strand a half-built connection. createWebRTCSession's `close()` is
    // not defined until after the channels exist, so a throw from
    // addTransceiver/createDataChannel used to leak an open pc.
    try { pc?.close(); } catch { /* already failing — nothing to salvage */ }
    throw err;
  }
}

/**
 * Build the peer connection, classifying a failure this WebView can never
 * recover from as {@link WebRTCUnsupportedError}.
 *
 * `isWebRTCSupported()` catches the WebViews where `RTCPeerConnection` is not a
 * global at all, but that is only the blunter half of the problem: a webkit2gtk
 * build missing its GStreamer WebRTC plugins commonly *exposes* the constructor
 * and then throws when you actually use it. Left unclassified, that resurfaced
 * as a generic "WebRTC connection failed" — retryable-looking, and it suppressed
 * the notice that tells the operator why quality dropped (issue #3410).
 */
function createPeerConnection(iceServers: RTCIceServer[], relayOnly: boolean): {
  pc: RTCPeerConnection;
  inputChannel: RTCDataChannel;
  controlChannel: RTCDataChannel;
} {
  try {
    return buildPeerConnection(iceServers, relayOnly);
  } catch (firstErr) {
    if (relayOnly) {
      // Never retry STUN-only while isolated. Keep the constructor's reason:
      // a malformed TURN entry is a server-config fault, not missing TURN.
      console.warn('Relay-only ICE servers from the API were rejected by RTCPeerConnection:', firstErr);
      const cause = firstErr instanceof Error ? firstErr.message : String(firstErr);
      throw new RelayRequiredError((s) => formatViewerString(s.relayRejected, { reason: cause }));
    }

    // The ICE list comes from the API and is only checked for being a non-empty
    // array — a malformed `urls` or a TURN entry without credentials makes the
    // constructor throw per spec. That is a server-config fault, not a missing
    // WebRTC implementation, and calling it the latter would send an admin
    // chasing GStreamer over a TURN typo (and, once the UI latches the
    // capability, permanently disable WebRTC over one bad row).
    //
    // So prove it against a config we know is well-formed before blaming the
    // WebView. If STUN-only also fails, the implementation really is absent.
    //
    // Log first, and unconditionally: when the retry SUCCEEDS this is the only
    // trace that the operator's ICE config was rejected. The session then runs
    // without the configured TURN relay, so on a symmetric-NAT or restrictive
    // network it will still fail at ICE — and without this line that surfaces
    // as a generic "WebRTC connection failed" with the real cause never named.
    console.warn(
      'ICE servers from the API were rejected by RTCPeerConnection; retrying STUN-only. ' +
        'TURN relay is disabled for this session — check the ice-servers response:',
      firstErr,
    );
    try {
      return buildPeerConnection([...DEFAULT_ICE_SERVERS], false);
    } catch (retryErr) {
      const cause = retryErr instanceof Error ? retryErr.message : String(retryErr);
      throw new WebRTCUnsupportedError(
        `This WebView could not create a WebRTC peer connection: ${cause}. On Linux ` +
          'this usually means the webkit2gtk build is missing its GStreamer WebRTC plugins.',
      );
    }
  }
}

/**
 * Create a WebRTC session with the remote agent.
 *
 * Flow:
 * 1. Create RTCPeerConnection + recvonly video and audio transceivers
 * 2. Create input/control DataChannels
 * 3. Generate offer, wait for ICE gathering
 * 4. POST offer to API (triggers start_desktop command to agent)
 * 5. Poll for answer (agent creates pion PeerConnection and returns SDP answer)
 * 6. Set remote description → ICE completes → video flows
 * 7. Trickle: late local candidates are POSTed, the agent's late ones polled
 *    and added (#9182)
 */
export async function createWebRTCSession(
  params: AuthenticatedConnectionParams,
  videoEl: HTMLVideoElement,
  displayIndex?: number,
  targetSessionId?: number,
  hooks: WebRTCSessionHooks = {},
): Promise<WebRTCSession> {
  // Bail out before any network work when the WebView has no WebRTC at all.
  // This must come first: the ICE-servers request below would otherwise burn a
  // round trip (and a rate-limit slot) fetching TURN credentials for a peer
  // connection that can never be constructed (issue #3410).
  if (!isWebRTCSupported()) {
    throw new WebRTCUnsupportedError();
  }

  // Fetch ICE servers (includes TURN credentials if configured)
  let iceServers: RTCIceServer[] = [...DEFAULT_ICE_SERVERS];
  let relayOnly = false;
  try {
    const iceResp = await apiFetch(
      params.apiUrl,
      `/api/v1/desktop-ws/${params.sessionId}/viewer/ice-servers`,
      params.accessToken,
    );
    if (iceResp.ok) {
      const iceData = await iceResp.json();
      relayOnly = iceData.relayOnly === true;
      if (Array.isArray(iceData.iceServers) && iceData.iceServers.length > 0) {
        iceServers = iceData.iceServers;
      } else if (relayOnly) {
        throw new RelayRequiredError();
      }
    } else if (isSessionEndedResponse(iceResp.status)) {
      // #10542: the session was ended/revoked server-side. The offer would
      // 401 too, so end now instead of building a peer, gathering candidates
      // and posting an offer that cannot succeed.
      const reason = await fetchSessionEndedReason(params);
      throw new SessionEndedError(reason ?? undefined);
    } else if (iceResp.status === 409) {
      const iceData = await iceResp.json();
      const relayError = relayRequiredErrorFromResponse(iceData);
      if (relayError) throw relayError;
    }
  } catch (error) {
    if (error instanceof RelayRequiredError || error instanceof SessionEndedError) throw error;
    console.warn('Failed to fetch ICE servers, falling back to STUN-only:', error);
  }

  const { pc, inputChannel, controlChannel } = createPeerConnection(iceServers, relayOnly);
  // Trickle ICE (#9182): listens from before setLocalDescription so no late
  // local candidate is missed.
  const trickle = createIceTrickle(pc, params);

  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    trickle.stop();
    try { inputChannel.close(); } catch { /* ignore */ }
    try { controlChannel.close(); } catch { /* ignore */ }
    try { pc.close(); } catch { /* ignore */ }
  };

  try {
    // Set before the offer: the events come while the answer is being applied.
    pc.ontrack = (event) => {
      if (event.track.kind === 'video' && event.streams[0]) {
        videoEl.srcObject = event.streams[0];

        // Minimize jitter buffer for low-latency screen sharing.
        // Chrome 109+ / Firefox 120+ support jitterBufferTarget on RTCRtpReceiver.
        const receiver = event.receiver;
        if (receiver && 'jitterBufferTarget' in receiver) {
          (receiver as any).jitterBufferTarget = 0;
        }
        hooks.onVideoTrack?.({ pc, controlChannel });
      } else if (event.track.kind === 'audio') {
        hooks.onAudioTrack?.(event.track);
      }
    };

    // Create offer and wait for ICE gathering to complete
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);

    await waitForIceGathering(pc, ICE_GATHER_TIMEOUT_MS);

    const localDesc = pc.localDescription;
    if (!localDesc?.sdp) {
      throw new Error('Failed to generate local SDP');
    }
    // Everything gathered so far is in this SDP; anything later trickles.
    trickle.markOfferSent(localDesc.sdp);

    // POST offer to API — this triggers the agent to create a pion session
    const { response: offerResp, apiUrl: offerApiUrl } = await fetchFromAgentOwner(params.apiUrl, (url) => apiFetch(
      url,
      `/api/v1/desktop-ws/${params.sessionId}/viewer/offer`,
      params.accessToken,
      {
        method: 'POST',
        body: JSON.stringify({ offer: localDesc.sdp, ...(displayIndex != null ? { displayIndex } : {}), ...(targetSessionId != null ? { targetSessionId } : {}) }),
      },
    ));

    if (!offerResp.ok) {
      // A 401 here means the session was ended/revoked server-side — retrying
      // the same sessionId is futile (Finding #5). Surface a terminal error.
      if (isSessionEndedResponse(offerResp.status)) {
        // #5300: this is exactly the case a mid-session capture failure hits
        // — the no-video watchdog already revoked the session before this
        // reconnect attempt's offer POST landed. One diagnostic read (same
        // failure-diagnostics exception #5295 uses for a failed start) picks
        // up the real reason when the API recorded one; every routine
        // disconnect still falls back to the generic message unchanged.
        const reason = await fetchSessionEndedReason(params);
        throw new SessionEndedError(reason ?? undefined);
      }
      const msg = await offerResp.text().catch(() => 'unknown error');
      if (offerResp.status === 409) {
        // Isolation can change after the ICE fetch. Preserve the server's
        // refusal here too, so the transport caller does not hide it.
        let data: unknown;
        try { data = JSON.parse(msg); } catch { /* keep the existing generic error */ }
        const relayError = relayRequiredErrorFromResponse(data);
        if (relayError) throw relayError;
      }
      throw new Error(`Failed to submit WebRTC offer: ${msg}`);
    }

    // With several API processes the answer names the one that took the offer.
    // Only that one can pass our late candidates on to the agent.
    const { slotUrl } = ((await offerResp.json().catch(() => null)) ?? {}) as { slotUrl?: unknown };
    const acceptedAt = slotApiUrl(params.apiUrl, slotUrl);

    // Poll for the answer (agent processes offer and returns SDP answer)
    const answerSdp = await pollForAnswer(params, DEFAULT_ANSWER_TIMEOUT_MS, hooks);

    await pc.setRemoteDescription(
      new RTCSessionDescription({ type: 'answer', sdp: answerSdp }),
    );
    // Send our late candidates and fetch the agent's (#9182).
    trickle.start(answerSdp, acceptedAt === params.apiUrl ? offerApiUrl : acceptedAt);

    return {
      pc,
      inputChannel,
      controlChannel,
      close,
    };
  } catch (err) {
    close();
    throw err;
  }
}

/**
 * Wait for ICE gathering to complete (all candidates collected).
 */
function waitForIceGathering(pc: RTCPeerConnection, timeoutMs: number): Promise<void> {
  return new Promise((resolve) => {
    if (pc.iceGatheringState === 'complete') {
      resolve();
      return;
    }

    const timer = setTimeout(() => {
      // Resolve even if not complete — partial candidates are OK
      resolve();
    }, timeoutMs);

    pc.onicegatheringstatechange = () => {
      if (pc.iceGatheringState === 'complete') {
        clearTimeout(timer);
        resolve();
      }
    };
  });
}

/**
 * Fetches the short, technician-facing reason a session ended, when the API
 * has one. #5300: a mid-session capture failure (the no-video watchdog)
 * leaves remote_sessions.errorMessage populated on a 'disconnected' session,
 * the same way a failed start already does (#5284/#5295) — but only a
 * request under desktopWs's `failure-diagnostics` exception can read it back
 * after the viewer token/session was revoked. That exception is deliberately
 * narrow (see validateViewerSessionAccess): it returns nothing for a routine
 * disconnect with no recorded reason, so a null return here is the normal,
 * silent case, not an error condition worth logging.
 */
/**
 * #10542: tell the API a reconnect is starting, before the old peer is closed.
 *
 * Closing the old peer makes the agent report a peer drop at once. The API
 * holds that report for a short grace instead of ending the session (and
 * revoking this viewer's token) only when the viewer fetched ICE servers for
 * the still-active session first. createWebRTCSession fetches them too, but
 * only after the old peer is gone, which can lose the race to the agent's
 * report. Best effort: any failure, or no answer within `timeoutMs`, lets the
 * reconnect go ahead exactly as before.
 */
export async function announceViewerReconnect(
  params: AuthenticatedConnectionParams,
  timeoutMs = 2_000,
): Promise<void> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    await apiFetch(
      params.apiUrl,
      `/api/v1/desktop-ws/${params.sessionId}/viewer/ice-servers`,
      params.accessToken,
      { signal: controller.signal },
    );
  } catch {
    // Best effort; the reconnect itself reports any real failure.
  } finally {
    clearTimeout(timer);
  }
}

async function fetchSessionEndedReason(params: AuthenticatedConnectionParams): Promise<string | null> {
  try {
    const resp = await apiFetch(
      params.apiUrl,
      `/api/v1/desktop-ws/${params.sessionId}/viewer/session`,
      params.accessToken,
    );
    if (!resp.ok) return null;
    const data = await resp.json();
    return typeof data.errorMessage === 'string' && data.errorMessage.length > 0
      ? data.errorMessage
      : null;
  } catch {
    return null;
  }
}

/**
 * Poll GET /remote/sessions/:id until webrtcAnswer is populated.
 * Also checks for session failure so the viewer sees agent-side errors
 * immediately instead of waiting for the full timeout.
 */
async function pollForAnswer(
  params: AuthenticatedConnectionParams,
  defaultTimeoutMs: number,
  hooks: WebRTCSessionHooks,
): Promise<string> {
  const start = Date.now();
  // #6818: re-derived from every successful poll. In consent mode the agent
  // holds its answer until the end user clicks Allow, so the API's budget
  // (consent dialog + on-demand helper spawn) replaces the default.
  let timeoutMs = defaultTimeoutMs;
  let awaitingApprovalReported = false;
  let intervalMs = ANSWER_POLL_INITIAL_INTERVAL_MS;
  // Remembered so a timeout can say WHY it timed out. Without this a server
  // returning 503 for 15s is indistinguishable from an agent that never
  // answered, and both produce the same misleading "agent didn't respond".
  let lastErrorStatus: number | null = null;

  while (Date.now() - start < timeoutMs) {
    const resp = await apiFetch(
      params.apiUrl,
      `/api/v1/desktop-ws/${params.sessionId}/viewer/session`,
      params.accessToken,
    );

    if (resp.ok) {
      const data = await resp.json();
      // A terminal failure, a pending/confirmed teardown, or an
      // ended status all take precedence over an answer from an earlier
      // attempt on this session. Never reconnect using stale signaling data.
      const verdict = classifyAnswerPoll(data);
      if (verdict.kind === 'failed') {
        throw new AgentSessionError(verdict.message ?? ((s) => s.agentStartFailed));
      }
      if (verdict.kind === 'denied') {
        // The consent gate refused the start and the API revoked the viewer
        // token, so this sessionId can never connect: terminal, no fallback.
        throw new SessionEndedError(serverTextOr(verdict.message, (s: ViewerStrings) => s.consentDenied));
      }
      if (verdict.kind === 'ended') {
        throw new SessionEndedError();
      }
      if (verdict.kind === 'answer') {
        return verdict.answer;
      }
      timeoutMs = resolveAnswerTimeoutMs(data, defaultTimeoutMs);
      if (data.promptMode === 'consent' && !awaitingApprovalReported) {
        awaitingApprovalReported = true;
        hooks.onAwaitingUserApproval?.();
      }
    } else if (isSessionEndedResponse(resp.status)) {
      // Session ended/revoked server-side mid-poll — stop immediately so the
      // caller can surface a terminal state instead of polling to timeout
      // and then retrying the same dead session (Finding #5).
      throw new SessionEndedError();
    } else if (isUnretryableViewerStatus(resp.status)) {
      // 400/403/404: the session, token, or policy state rules this attempt
      // out. Fail now rather than spending the rest of the window re-asking a
      // question the server has already answered.
      const detail = (await resp.text().catch(() => ''))?.trim();
      throw new Error(
        `Remote session rejected (${resp.status})${detail ? `: ${detail}` : ''}`,
      );
    } else if (resp.status === 429) {
      // The server has explicitly told us to back off. Honour Retry-After, and
      // if it outlasts the window we're willing to wait, stop rather than keep
      // adding load to a bucket we've already exhausted.
      const retryAfterMs = parseRetryAfterMs(resp.headers.get('Retry-After'));
      const remainingMs = timeoutMs - (Date.now() - start);
      if (retryAfterMs !== null && retryAfterMs >= remainingMs) {
        throw new Error('Remote session is rate limited — please retry in a moment.');
      }
      intervalMs = Math.max(retryAfterMs ?? 0, ANSWER_POLL_MAX_INTERVAL_MS);
    } else {
      // 5xx/408 — genuinely transient, so keep polling. Log the first of each
      // kind so a real outage is visible rather than silently absorbed into a
      // generic timeout later.
      if (resp.status !== lastErrorStatus) {
        console.warn(`Answer poll got HTTP ${resp.status}; retrying until timeout`);
      }
    }

    if (!resp.ok) lastErrorStatus = resp.status;

    await new Promise((r) => setTimeout(r, intervalMs));
    intervalMs = nextAnswerPollInterval(intervalMs);
  }

  throw new Error(
    lastErrorStatus === null
      ? 'Timed out waiting for WebRTC answer from agent'
      : `Timed out waiting for WebRTC answer from agent (last response: HTTP ${lastErrorStatus})`,
  );
}

/**
 * Map mouse coordinates from a <video> element to remote screen coordinates.
 * Accounts for object-fit: contain letterboxing.
 */
export function scaleVideoCoords(
  clientX: number,
  clientY: number,
  videoEl: HTMLVideoElement,
): { x: number; y: number } {
  const rect = videoEl.getBoundingClientRect();
  const videoW = videoEl.videoWidth;
  const videoH = videoEl.videoHeight;

  if (!videoW || !videoH) return { x: 0, y: 0 };

  const videoAspect = videoW / videoH;
  const rectAspect = rect.width / rect.height;

  let displayW: number, displayH: number, offsetX: number, offsetY: number;

  if (rectAspect > videoAspect) {
    // Black bars on left/right
    displayH = rect.height;
    displayW = rect.height * videoAspect;
    offsetX = (rect.width - displayW) / 2;
    offsetY = 0;
  } else {
    // Black bars on top/bottom
    displayW = rect.width;
    displayH = rect.width / videoAspect;
    offsetX = 0;
    offsetY = (rect.height - displayH) / 2;
  }

  const relX = clientX - rect.left - offsetX;
  const relY = clientY - rect.top - offsetY;
  const maxX = Math.max(0, videoW - 1);
  const maxY = Math.max(0, videoH - 1);

  return {
    x: Math.max(0, Math.min(maxX, Math.round((relX * videoW) / displayW))),
    y: Math.max(0, Math.min(maxY, Math.round((relY * videoH) / displayH))),
  };
}
