/**
 * How a ticket's device was chosen, and how its requester was identified
 * (AI-run helpdesk loop W00 C5). The API and the web both decide trust from
 * these functions, so the two sides cannot disagree.
 *
 * The values are stored in `tickets.device_link_source` and
 * `tickets.requester_verification`, CHECKed in
 * `2027-02-06-100300-ticket-link-provenance.sql`.
 */

export const DEVICE_LINK_SOURCES = [
  'technician',
  'alert',
  'requester_assignment',
  'ai',
  'api',
  'import',
  'merge',
  'unknown',
] as const;
export type DeviceLinkSource = (typeof DEVICE_LINK_SOURCES)[number];

/** Sources trusted without a technician's confirmation. */
const SELF_TRUSTED_DEVICE_LINK_SOURCES: readonly DeviceLinkSource[] = ['technician', 'alert'];

export const REQUESTER_VERIFICATIONS = [
  'matched_contact',
  'portal_user',
  'created_contact',
  'staff_selected',
  'none',
] as const;
export type RequesterVerification = (typeof REQUESTER_VERIFICATIONS)[number];

export const VERIFIED_REQUESTER_VERIFICATIONS: readonly RequesterVerification[] = ['matched_contact', 'portal_user'];

/**
 * A trusted link is a device chosen by a technician or by the alert that
 * raised the ticket, or any device a technician has confirmed. A row with no
 * device, or with a device but no recorded source (legacy), is untrusted.
 */
export function isTrustedDeviceLink(t: {
  deviceId: string | null;
  deviceLinkSource: string | null;
  deviceLinkConfirmedBy: string | null;
}): boolean {
  if (!t.deviceId) return false;
  if (t.deviceLinkConfirmedBy) return true;
  return t.deviceLinkSource !== null && (SELF_TRUSTED_DEVICE_LINK_SOURCES as readonly string[]).includes(t.deviceLinkSource);
}

/** `matched_contact` and `portal_user` only. NULL (a row from before W03) is unverified. */
export function isVerifiedRequesterVerification(value: string | null | undefined): boolean {
  return typeof value === 'string' && (VERIFIED_REQUESTER_VERIFICATIONS as readonly string[]).includes(value);
}
