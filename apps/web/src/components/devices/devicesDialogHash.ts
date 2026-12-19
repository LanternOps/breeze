// The Devices page's dialogs are deep-linkable by a leading hash token
// (`#add-device`, `#add-manual-asset`, `#add-network-asset`,
// `#import-definitions`, `#import-values`). The list keeps its own state in the
// same hash (filters, page, sort, `orgId`, `list=classic`), so opening or
// closing a dialog changes only the token (#13862).
//
// `add-device` may carry `site=<uuid>`: the site the dialog opens on (#14516).

import { isOrgIdForHash } from './orgIdShape';

export const DEVICES_DIALOG_TOKENS = [
  'add-device',
  'add-manual-asset',
  'add-network-asset',
  'import-definitions',
  'import-values',
] as const;
export type DevicesDialogToken = (typeof DEVICES_DIALOG_TOKENS)[number];

function parts(hash: string): string[] {
  return hash.replace(/^#/, '').split('&').filter(Boolean);
}

function isToken(part: string): part is DevicesDialogToken {
  return (DEVICES_DIALOG_TOKENS as readonly string[]).includes(part);
}

/** The dialog the hash opens (its first segment), or null. */
export function dialogInHash(hash: string): DevicesDialogToken | null {
  const first = parts(hash)[0];
  return first !== undefined && isToken(first) ? first : null;
}

const SITE_PREFIX = 'site=';

/** The site `#add-device&site=<uuid>` opens the dialog on, or null (no dialog, no site, or not a uuid). */
export function dialogSiteInHash(hash: string): string | null {
  if (dialogInHash(hash) !== 'add-device') return null;
  const part = parts(hash).find((p) => p.startsWith(SITE_PREFIX));
  const id = part ? part.slice(SITE_PREFIX.length) : '';
  return isOrgIdForHash(id) ? id : null;
}

/** The hash with `token` as its dialog (null: no dialog), every other segment kept in order. */
export function hashWithDialog(hash: string, token: DevicesDialogToken | null): string {
  // The site key belongs to the dialog: it goes when the dialog closes or changes.
  const rest = parts(hash).filter((part) => !isToken(part) && !part.startsWith(SITE_PREFIX));
  const next = token ? [token, ...rest] : rest;
  return next.length > 0 ? `#${next.join('&')}` : '';
}

/** Opens (or with null, closes) a dialog in the current URL; fires `hashchange` like the page's readers expect. */
export function setDevicesDialogHash(token: DevicesDialogToken | null): void {
  if (typeof window === 'undefined') return;
  const next = hashWithDialog(window.location.hash, token);
  if (next === window.location.hash || (next === '' && window.location.hash === '')) return;
  window.location.hash = next;
}
