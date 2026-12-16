// The Devices page's dialogs are deep-linkable by a leading hash token
// (`#add-device`, `#add-manual-asset`, `#add-network-asset`,
// `#import-definitions`, `#import-values`). The list keeps its own state in the
// same hash (filters, page, sort, `orgId`, `list=classic`), so opening or
// closing a dialog changes only the token (#13862).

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

/** The hash with `token` as its dialog (null: no dialog), every other segment kept in order. */
export function hashWithDialog(hash: string, token: DevicesDialogToken | null): string {
  const rest = parts(hash).filter((part) => !isToken(part));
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
