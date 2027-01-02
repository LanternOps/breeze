import { i18n } from '@/lib/i18n';

/**
 * An install the server refused before anything was sent is stored with the
 * dispatcher's own text (`SoftwareInstallDispatchRefusedError` in the API):
 * `software_install dispatch refused for device <id>: <reason>`.
 */
const REFUSED = /^software_install dispatch refused for device \S+: ([\s\S]+)$/;

/** The reasons known here, as the API writes them, each with its words for people. */
const REASONS = new Map<string, string>([
  ['Device is decommissioned, cannot execute command', 'decommissioned'],
  ['Device is quarantined, cannot execute command', 'quarantined'],
  ['Device is offline, cannot execute command', 'offline'],
  ['Device not found', 'notFound'],
  ['This device is waiting to be assigned to an organization and can only receive removal commands', 'unassigned'],
  ['This device belongs to an organization or partner that is not active; it can only receive removal and stop commands', 'tenantInactive'],
  ['TRUST_PROBATION', 'trustDenied'],
  ['TRUST_RESTRICTED', 'trustDenied'],
  ['Command cancelled before delivery (trust_denied)', 'trustDenied'],
  ['Command cancelled before delivery (device_lifecycle)', 'deviceNotEligible'],
  ['Command cancelled before delivery (device_moved_org)', 'movedOrganization'],
  ['Command cancelled before delivery (requester_inactive)', 'requesterInactive'],
]);

/** The error text of an install for people; a text that is not known here stays as it is. */
export function installErrorText(errorMessage: string): string {
  const reason = REASONS.get(REFUSED.exec(errorMessage)?.[1] ?? '');
  return reason ? i18n.t(/* i18n-dynamic */ `policies:software.installRefusal.${reason}`) : errorMessage;
}
