/**
 * "The stricter of two" for remote-access settings.
 *
 * Used where a `remote_access` row may only RESTRICT a device: a row from a
 * device group keyed on fields the device reports about itself (see
 * `SELF_REPORTED_GROUP_RESTRICT_ONLY_FEATURE_TYPES`). The device gets, setting
 * by setting, the stricter of that row and what it otherwise resolves to (the
 * winning assignment, or the baseline when nothing else applies), so the row
 * can take capabilities away but never add one.
 *
 * Pure functions; both inputs are complete, already-validated settings.
 */
import type { RemoteAccessSettings } from './remoteAccessPolicy';
import type {
  RemoteSessionPromptConfig,
  SessionPromptMode,
} from '../routes/remote/helpers';

/**
 * What a restricting row that cannot be read stands for: every capability off,
 * no proxy ports, no tunnels, the shortest session. A restriction must narrow
 * or stay out of the way; an unreadable one is treated as narrowing all the
 * way rather than as the open baseline.
 */
export const MOST_RESTRICTIVE_REMOTE_ACCESS_SETTINGS: Readonly<RemoteAccessSettings> = Object.freeze({
  webrtcDesktop: false,
  vncRelay: false,
  remoteTools: false,
  clipboardHostToViewer: false,
  clipboardViewerToHost: false,
  blankWallpaper: true,
  enableProxy: false,
  defaultAllowedPorts: [],
  autoEnableProxy: false,
  maxConcurrentTunnels: 0,
  idleTimeoutMinutes: 1,
  maxSessionDurationHours: 1,
});

/** `0` means "never idle out", so any positive timeout is stricter than it. */
function stricterIdleTimeout(a: number, b: number): number {
  if (a <= 0) return b;
  if (b <= 0) return a;
  return Math.min(a, b);
}

/**
 * Capability toggles: allowed only when both allow. Limits: the smaller one.
 * Default proxy ports: only ports both allow.
 */
export function stricterRemoteAccessSettings(
  base: RemoteAccessSettings,
  restriction: RemoteAccessSettings,
): RemoteAccessSettings {
  const restrictionPorts = new Set(restriction.defaultAllowedPorts);
  return {
    webrtcDesktop: base.webrtcDesktop && restriction.webrtcDesktop,
    vncRelay: base.vncRelay && restriction.vncRelay,
    remoteTools: base.remoteTools && restriction.remoteTools,
    clipboardHostToViewer: base.clipboardHostToViewer && restriction.clipboardHostToViewer,
    clipboardViewerToHost: base.clipboardViewerToHost && restriction.clipboardViewerToHost,
    // A display preference, not an access grant: a restriction leaves it alone.
    blankWallpaper: base.blankWallpaper,
    enableProxy: base.enableProxy && restriction.enableProxy,
    defaultAllowedPorts: base.defaultAllowedPorts.filter((port) => restrictionPorts.has(port)),
    autoEnableProxy: base.autoEnableProxy && restriction.autoEnableProxy,
    maxConcurrentTunnels: Math.min(base.maxConcurrentTunnels, restriction.maxConcurrentTunnels),
    idleTimeoutMinutes: stricterIdleTimeout(base.idleTimeoutMinutes, restriction.idleTimeoutMinutes),
    maxSessionDurationHours: Math.min(base.maxSessionDurationHours, restriction.maxSessionDurationHours),
  };
}

/** Rank: what the person at the device is asked for before a session starts. */
const PROMPT_MODE_RANK: Record<SessionPromptMode, number> = { off: 0, notify: 1, consent: 2 };

/**
 * The prompt settings protect the person at the device, so the stricter value
 * is the one that tells or asks them more, or leaves them more control:
 * consent over notify over off; block over proceed when nobody answers; the
 * end-of-session notice, the on-screen indicator and the user's ability to end
 * the session stay on when either side turns them on.
 *
 * `identityLevel` is kept from `base`. How much of the technician's identity
 * the prompt shows has no single stricter direction (more disclosure to the
 * end user is less privacy for the technician), so a restriction does not
 * change it.
 */
export function stricterPromptConfig(
  base: RemoteSessionPromptConfig,
  restriction: RemoteSessionPromptConfig,
): RemoteSessionPromptConfig {
  return {
    mode: PROMPT_MODE_RANK[restriction.mode] > PROMPT_MODE_RANK[base.mode] ? restriction.mode : base.mode,
    consentUnavailableBehavior:
      base.consentUnavailableBehavior === 'block' || restriction.consentUnavailableBehavior === 'block'
        ? 'block'
        : 'proceed',
    notifyOnEnd: base.notifyOnEnd || restriction.notifyOnEnd,
    showIndicator: base.showIndicator || restriction.showIndicator,
    identityLevel: base.identityLevel,
    allowUserEndSession: base.allowUserEndSession || restriction.allowUserEndSession,
  };
}
