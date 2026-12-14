// Where a reviewed group's review list lives (#13824 A3b): the Devices list,
// filtered to the group by reference (`groupId equals <id>`, the Groups menu's
// filter) with the admission filter in the hash as `admission=<state>`.
//
// The Device Groups page counts, the target-picker notice and run history link
// here, so every "open its set" link lands on the same list with the same
// filter (ui-coherence rule 5).
import { GROUP_ADMISSION_STATES, type GroupAdmissionState } from '@breeze/shared';
import { replaceUrl } from '../../../lib/replaceUrl';
import { encodeFilterToHash } from '../filterUrl';
import { groupReference } from '../deviceGroupMenuData';

export const ADMISSION_HASH_KEY = 'admission';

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

/** Sets (or, with null, removes) the admission filter in the current URL, keeping every other hash part. */
export function writeAdmissionStateToHash(state: GroupAdmissionState | null): void {
  if (typeof window === 'undefined') return;
  const others = hashParts(window.location.hash).filter((part) => !part.startsWith(`${ADMISSION_HASH_KEY}=`));
  const next = state ? [...others, `${ADMISSION_HASH_KEY}=${state}`] : others;
  const newHash = next.length > 0 ? `#${next.join('&')}` : '';
  if (newHash !== window.location.hash) {
    replaceUrl(`${window.location.pathname}${window.location.search}${newHash}`);
  }
}

/** The Devices list showing `groupId`'s review list, optionally narrowed to one admission state. */
export function reviewListHref(groupId: string, state?: GroupAdmissionState): string {
  const parts = [encodeFilterToHash(groupReference(groupId))];
  if (state) parts.push(`${ADMISSION_HASH_KEY}=${state}`);
  return `/devices#${parts.join('&')}`;
}
