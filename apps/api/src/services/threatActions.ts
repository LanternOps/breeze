/**
 * Quarantine, remove and restore of one threat: what the device is asked to
 * do, and when that is refused before anything is queued. Shared by the
 * threat routes and the assistant's security_scan tool.
 *
 * The agent answers a quarantine with the place it moved the file to
 * (`quarantinedTo`), and needs that place back to restore the file. It is kept
 * on the threat itself (`security_threats.details.quarantinedTo`): written by
 * the scan that quarantined the file on its own and by the result of a
 * quarantine command (routes/agents/helpers.ts). A place reported for another
 * threat or by another device is never used.
 */
import { sql } from 'drizzle-orm';
import { agentVersionAtLeast, type ThreatActionFailure } from '@breeze/shared';
import { devicePathFloorRefusal } from '@breeze/shared/validators';

import { securityThreats } from '../db/schema';
import { COMMAND_MIN_AGENT_VERSION, THREAT_RESTORE_MIN_AGENT_VERSION } from './commandMinVersion';
import { CommandTypes } from './commandTypes';

const MAX_PATH_LENGTH = 4096;
/** Every marker of services/redactionPatterns.ts: [REDACTED], [AWS_KEY_REDACTED], ... */
const REDACTION_MARKER = /\[[A-Z_]*REDACTED[A-Z_]*\]/;

/**
 * A device-reported place as a path the agent can use, or null. It must be an
 * absolute local path, as for every file command, and whole: stored results are
 * redacted, and a path with a redacted part names no file.
 */
export function usableQuarantinePath(value: unknown): string | null {
  if (typeof value !== 'string' || value.trim() === '' || value.length > MAX_PATH_LENGTH) return null;
  if (value.includes('\0') || REDACTION_MARKER.test(value)) return null;
  return devicePathFloorRefusal(value) === null ? value : null;
}

export type ThreatAction = ThreatActionFailure['action'];

/** The stored `details.lastActionFailure` (routes/agents/helpers.ts), or null for anything else. */
export function readThreatActionFailure(details: unknown): ThreatActionFailure | null {
  const stored = details !== null && typeof details === 'object' ? (details as Record<string, unknown>).lastActionFailure : null;
  if (stored === null || typeof stored !== 'object') return null;
  const { action, error, at } = stored as Record<string, unknown>;
  if (action !== 'quarantine' && action !== 'remove' && action !== 'restore') return null;
  return typeof error === 'string' && typeof at === 'string' ? { action, error, at } : null;
}

const THREAT_ACTION_ERROR_MAX = 1000;

/** The threat's details with the reason why an action was not done; everything else in them stays. */
export function threatDetailsWithActionFailure(action: ThreatAction, reason: string, at: Date) {
  const { details } = securityThreats;
  const failure = { lastActionFailure: { action, error: reason.slice(0, THREAT_ACTION_ERROR_MAX), at: at.toISOString() } };
  return sql`(CASE WHEN jsonb_typeof(${details}) = 'object' THEN ${details} ELSE '{}'::jsonb END) || ${JSON.stringify(failure)}::jsonb`;
}

export type ThreatForAction = {
  id: string;
  threatName: string;
  threatType: string | null;
  severity: string;
  filePath: string | null;
  status: string;
  details: unknown;
  /** The version the threat's device reports. */
  agentVersion: string | null;
};

export type ThreatActionRefusal = {
  error: string;
  code: 'THREAT_NOT_ACTIVE' | 'THREAT_NOT_QUARANTINED' | 'RESTORE_AGENT_UPDATE_REQUIRED' | 'QUARANTINED_FILE_LOCATION_UNKNOWN';
  minAgentVersion?: string;
};

/** The version a restore needs when this one is older or not known, or null when it is new enough. */
function restoreNeedsAgentVersion(agentVersion: string | null): string | null {
  const minAgentVersion = COMMAND_MIN_AGENT_VERSION[CommandTypes.SECURITY_THREAT_RESTORE] ?? THREAT_RESTORE_MIN_AGENT_VERSION;
  return agentVersionAtLeast(agentVersion, minAgentVersion) ? null : minAgentVersion;
}

/** The claim-time cancel reason for a queued restore the device's agent does not support. */
export const THREAT_RESTORE_NOT_SUPPORTED_CANCEL_REASON = 'threat_restore_not_supported' as const;

/**
 * Delivery time: the version rule of `planThreatAction`, on the version the
 * device reports now. Null when the restore may be sent. The sentence is kept
 * on the command and, through services/commandCancelPropagation.ts, on the threat.
 */
export function threatRestoreDeliveryCancel(device: { agentVersion: string | null }) {
  const minAgentVersion = restoreNeedsAgentVersion(device.agentVersion);
  if (minAgentVersion === null) return null;
  return {
    reason: THREAT_RESTORE_NOT_SUPPORTED_CANCEL_REASON,
    error: `Restore cancelled: restoring a quarantined file needs Breeze agent ${minAgentVersion} or later, and this device now runs ${device.agentVersion?.trim() || 'an unknown version'}. The file stays in quarantine. Update the agent, then restore the file again.`,
    detail: { agentVersion: device.agentVersion, minAgentVersion },
  };
}

const COMMANDS = {
  quarantine: CommandTypes.SECURITY_THREAT_QUARANTINE,
  remove: CommandTypes.SECURITY_THREAT_REMOVE,
  restore: CommandTypes.SECURITY_THREAT_RESTORE,
} as const;

/** The statuses that the threat routes and the pages call active: quarantine and remove are for these. */
const ACTIVE_STATUSES: readonly string[] = ['detected', 'failed'];

/** The command for a threat action, or why it is refused (409 in the routes). */
export function planThreatAction(action: ThreatAction, threat: ThreatForAction):
  | { refusal: ThreatActionRefusal }
  | { commandType: (typeof COMMANDS)[ThreatAction]; payload: Record<string, unknown> } {
  const payload = {
    threatId: threat.id,
    path: threat.filePath,
    name: threat.threatName,
    threatType: threat.threatType,
    severity: threat.severity,
  };
  if (action !== 'restore') {
    // Both act on the file at the place the threat was found at.
    if (!ACTIVE_STATUSES.includes(threat.status)) {
      return {
        refusal: {
          error: 'This threat is not active any more: its file was quarantined, removed or restored. Nothing was sent to the device.',
          code: 'THREAT_NOT_ACTIVE',
        },
      };
    }
    return { commandType: COMMANDS[action], payload };
  }

  if (threat.status !== 'quarantined') {
    return { refusal: { error: 'This threat is not in quarantine, so there is no file to restore.', code: 'THREAT_NOT_QUARANTINED' } };
  }
  const minAgentVersion = restoreNeedsAgentVersion(threat.agentVersion);
  if (minAgentVersion !== null) {
    return {
      refusal: {
        error: `Restoring a quarantined file needs Breeze agent ${minAgentVersion} or later. Update the agent on this device first.`,
        code: 'RESTORE_AGENT_UPDATE_REQUIRED',
        minAgentVersion,
      },
    };
  }
  // The agent restores from the place it moved the file to, to the place it was
  // found at, and needs both.
  const { details } = threat;
  const quarantinedPath = details !== null && typeof details === 'object'
    ? usableQuarantinePath((details as Record<string, unknown>).quarantinedTo)
    : null;
  if (!threat.filePath || !quarantinedPath) {
    return {
      refusal: {
        error: 'Breeze does not know where the device keeps this quarantined file, so it cannot restore it. The file stays in quarantine on the device.',
        code: 'QUARANTINED_FILE_LOCATION_UNKNOWN',
      },
    };
  }
  return { commandType: COMMANDS.restore, payload: { ...payload, quarantinedPath, originalPath: threat.filePath } };
}
