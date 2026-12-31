import { formatViewerString, type PlainStringKey, type ViewerStrings } from './strings/types';

/**
 * #10421: why a remote session ended, and how the viewer shows it.
 *
 * The agent ends a desktop session on purpose (idle timeout, maximum length,
 * a revoked or lapsed revocation lease) and, from the agent build that ships
 * with this change, says why on the control channel just before it closes the
 * peer (agent/internal/remote/desktop/session_ending.go). An older agent sends
 * nothing; the viewer then learns the session ended from the 401 on its
 * reconnect attempt and shows the server-side reason when the API has one.
 *
 * Either way the session is terminal: the viewer holds a single-session token
 * and cannot reconnect it, so the card offers Close, never Retry.
 */

/** The agent's `session_ending` control message, validated. */
export interface SessionEndingNotice {
  reason: string;
  idleTimeoutMinutes?: number;
  maxDurationMinutes?: number;
  /** For reason `revoked`: the control plane's revocation reason. */
  detail?: string;
}

/**
 * #14258: the agent's connection to the API ended, and the session with it
 * (close code 4043 / reason agent_moved, after an error frame coded
 * AGENT_MOVED). Terminal for the same reason as any other end: the
 * viewer's token is good for that one session only.
 */
export const AGENT_MOVED_CLOSE_CODE = 4043;

export interface VncAgentMovedActions {
  /** The session-ended card. */
  endSession: () => void;
  clearCredentialsPrompt: () => void;
  /** Make this attempt stale, so what noVNC reports for the close below is ignored. */
  retire: () => void;
  /** Closes the old transport. False when there is none yet. */
  closeSession: () => boolean;
}

/**
 * The agent moved while a VNC session was up or being set up. A password
 * prompt must not cover the card and the old transport (resize observer,
 * watchdog, clipboard listeners) must not keep running. Returns true when the
 * wrapper does not exist yet: the caller closes it as soon as it arrives.
 */
export function handleVncAgentMoved(actions: VncAgentMovedActions): boolean {
  actions.endSession();
  actions.clearCredentialsPrompt();
  actions.retire();
  return !actions.closeSession();
}

// The API's RevocationReason values (apps/api/src/services/remoteRevocationLease.ts).
// An unknown value falls back to `endedRevoked`, so a new server reason never
// breaks an older viewer.
const REVOCATION_TEXT: Partial<Record<string, PlainStringKey>> = {
  session_ended: 'endedFromDashboard',
  signed_out: 'endedSignedOut',
  hard_deadline: 'endedMaxLength',
  permissions_changed: 'endedPermissionsChanged',
  membership_removed: 'endedMembershipRemoved',
  site_scope_lost: 'endedSiteScopeLost',
  user_inactive: 'endedUserInactive',
  mfa_required: 'endedMfaRequired',
  policy_denied: 'endedPolicyDenied',
  org_suspended: 'endedOrgSuspended',
  partner_suspended: 'endedPartnerSuspended',
};

function positiveNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

export function parseSessionEndingMessage(msg: unknown): SessionEndingNotice | null {
  if (!msg || typeof msg !== 'object') return null;
  const m = msg as Record<string, unknown>;
  if (m.type !== 'session_ending') return null;
  if (typeof m.reason !== 'string' || m.reason.length === 0) return null;
  const notice: SessionEndingNotice = { reason: m.reason };
  const idle = positiveNumber(m.idleTimeoutMinutes);
  if (idle !== undefined) notice.idleTimeoutMinutes = idle;
  const max = positiveNumber(m.maxDurationMinutes);
  if (max !== undefined) notice.maxDurationMinutes = max;
  if (typeof m.detail === 'string' && m.detail.length > 0) notice.detail = m.detail;
  return notice;
}

function idleText(minutes: number, strings: ViewerStrings): string {
  return formatViewerString(minutes === 1 ? strings.endedIdleMinutesOne : strings.endedIdleMinutesOther, { count: minutes });
}

function maxLengthText(minutes: number, strings: ViewerStrings): string {
  if (minutes % 60 === 0) {
    const hours = minutes / 60;
    return formatViewerString(hours === 1 ? strings.endedMaxLengthHoursOne : strings.endedMaxLengthHoursOther, { count: hours });
  }
  return formatViewerString(
    minutes === 1 ? strings.endedMaxLengthMinutesOne : strings.endedMaxLengthMinutesOther,
    { count: minutes },
  );
}

function revocationText(detail: string | undefined, strings: ViewerStrings): string {
  return strings[(detail && REVOCATION_TEXT[detail]) || 'endedRevoked'];
}

export function sessionEndingText(notice: SessionEndingNotice, strings: ViewerStrings): string {
  switch (notice.reason) {
    case 'idle_timeout_exceeded':
      return notice.idleTimeoutMinutes ? idleText(notice.idleTimeoutMinutes, strings) : strings.endedIdle;
    case 'max_session_duration_exceeded':
      return notice.maxDurationMinutes ? maxLengthText(notice.maxDurationMinutes, strings) : strings.endedMaxLength;
    case 'revoked':
      return revocationText(notice.detail, strings);
    case 'lease_expired':
    case 'lease_unavailable_at_start':
      return strings.endedLostContact;
    default:
      return strings.sessionEnded;
  }
}

/**
 * The session row's errorMessage as read back after a 401. The API stores a
 * revocation as `revoked:<reason>` (remoteRevocationLease.markRevoked); every
 * other value is already free text and passes through unchanged.
 */
export function serverEndReasonText(raw: string, strings: ViewerStrings): string {
  const match = /^revoked:([a-z_]+)$/.exec(raw.trim());
  return match ? revocationText(match[1], strings) : raw;
}

/** The reason, and how to start a new session. */
export function sessionEndedCardMessage(reason: string, strings: ViewerStrings): string {
  return formatViewerString(strings.sessionEndedCard, { reason });
}

export type ErrorCardKind = 'error' | 'session_ended';

/**
 * The full-screen error card's title and whether it offers Retry. Retry
 * re-enters the reconnect loop against the same session id; that recovers a
 * transient failure (a refused handshake mints a fresh ticket) but can never
 * revive an ended session, so an ended session gets Close only.
 *
 * `canRetry`: false when the viewer has nothing to connect to again (#15022).
 */
export function errorCardFor(kind: ErrorCardKind, canRetry = true): { title: PlainStringKey; showRetry: boolean } {
  return kind === 'session_ended'
    ? { title: 'sessionEndedTitle', showRetry: false }
    : { title: 'errorTitle', showRetry: canRetry };
}
