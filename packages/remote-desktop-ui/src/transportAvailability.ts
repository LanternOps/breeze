/**
 * Whether the WebRTC transport can be *offered* to the operator right now.
 *
 * Kept out of the components on purpose: the same two facts gate a dropdown
 * option, a call-to-action pill and the `switchTransport` guard, and when those
 * drifted apart the toolbar happily invited a click that silently did nothing
 * (issue #3410). Pure predicates keep the three in step and testable without a
 * DOM — same shape as `autoHandoff.ts`.
 */

import type { PlainStringKey } from './strings/types';

/**
 * Why a switch to WebRTC is unavailable, or `null` when it can be offered.
 *
 * The returned text key doubles as the control's tooltip, so a disabled option
 * always carries its reason rather than being inertly greyed out.
 */
export function webrtcSwitchUnavailableReason(params: {
  /**
   * Whether THIS WebView can actually do WebRTC — the up-front `typeof` probe
   * AND the runtime discovery, since a build can expose RTCPeerConnection and
   * still throw on use. Callers pass the combined value.
   */
  webrtcSupported: boolean;
  /** Remote macOS session state, when known. */
  desktopState: string | null | undefined;
}): PlainStringKey | null {
  // Ordered deliberately: the WebView gap is permanent (no amount of waiting or
  // logging in on the remote machine changes it), so it is the more useful
  // thing to report when both apply.
  if (!params.webrtcSupported) return 'webrtcUnsupportedHint';
  if (params.desktopState === 'loginwindow') return 'webrtcLoginWindowHint';
  return null;
}

/**
 * Whether to show the "user logged in — switch to WebRTC" pill.
 *
 * `webRTCAvailable` describes the *remote* macOS device, so on its own it will
 * happily advertise a switch that this WebView could never perform.
 */
export function shouldShowWebRTCSwitchPill(params: {
  transport: string | null;
  remoteOs: string | null;
  /** Remote device is in a state where WebRTC capture works. */
  webRTCAvailable: boolean;
  /** This WebView can actually do WebRTC (probe AND runtime discovery). */
  webrtcSupported: boolean;
  pillDismissed: boolean;
}): boolean {
  return (
    params.transport === 'vnc' &&
    params.remoteOs === 'macos' &&
    params.webRTCAvailable &&
    params.webrtcSupported &&
    !params.pillDismissed
  );
}
