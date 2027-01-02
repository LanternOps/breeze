// Where a reviewed group's review list lives (#13824 A3b): the Devices list,
// filtered to the group by reference (`groupId equals <id>`, the Groups menu's
// filter) with the admission filter in the hash as `admission=<state>`.
//
// The Device Groups page counts, the target-picker notice and run history link
// here, so every "open its set" link lands on the same list with the same
// filter (ui-coherence rule 5).
import { GROUP_ADMISSION_STATES, type GroupAdmissionState } from '@breeze/shared';
import { replaceUrl } from '../../../lib/replaceUrl';
import { devicesListHref } from '../list/devicesHref';
import { groupReference } from '../deviceGroupMenuData';

export const ADMISSION_HASH_KEY = 'admission';
/** Narrows a partner-wide group's admission filter to one organization. */
export const ADMISSION_ORG_HASH_KEY = 'admissionOrg';

function hashParts(hash: string): string[] {
  const raw = hash.startsWith('#') ? hash.slice(1) : hash;
  return raw.split('&').filter(Boolean);
}

/** The admission filter in `hash`, or null when absent or not a known state. */
export function readAdmissionStateFromHash(hash: string): GroupAdmissionState | null {
  for (const part of hashParts(hash)) {
    const [key, value] = part.split('=');
    if (key === ADMISSION_HASH_KEY && value) {
      return (GROUP_ADMISSION_STATES as readonly string[]).includes(value) ? (value as GroupAdmissionState) : null;
    }
  }
  return null;
}

/** The organization the admission filter is narrowed to in `hash`, or null. */
export function readAdmissionOrgFromHash(hash: string): string | null {
  for (const part of hashParts(hash)) {
    const [key, value] = part.split('=');
    if (key === ADMISSION_ORG_HASH_KEY && value) return value;
  }
  return null;
}

/**
 * Sets (or, with a null state, removes) the admission filter and its
 * organization in the current URL, keeping every other hash part.
 */
export function writeAdmissionStateToHash(state: GroupAdmissionState | null, orgId: string | null = null): void {
  if (typeof window === 'undefined') return;
  const others = hashParts(window.location.hash).filter(
    (part) => !part.startsWith(`${ADMISSION_HASH_KEY}=`) && !part.startsWith(`${ADMISSION_ORG_HASH_KEY}=`),
  );
  const next = state
    ? [...others, `${ADMISSION_HASH_KEY}=${state}`, ...(orgId ? [`${ADMISSION_ORG_HASH_KEY}=${orgId}`] : [])]
    : others;
  const newHash = next.length > 0 ? `#${next.join('&')}` : '';
  if (newHash !== window.location.hash) {
    replaceUrl(`${window.location.pathname}${window.location.search}${newHash}`);
  }
}

/**
 * The hash of a partner-wide group's review list after a switch of the header's
 * organization. The group exists in every scope; the organization that the
 * filter was narrowed to belongs to the scope before.
 */
export function reviewHashAcrossOrgSwitch(hash: string): string {
  return hashParts(hash).filter((part) => !part.startsWith(`${ADMISSION_ORG_HASH_KEY}=`)).join('&');
}

/** The Devices list showing `groupId`'s review list, optionally narrowed to one admission state. */
export function reviewListHref(groupId: string, state?: GroupAdmissionState): string {
  return devicesListHref({
    filter: groupReference(groupId),
    extra: state ? { [ADMISSION_HASH_KEY]: state } : undefined,
  });
}
