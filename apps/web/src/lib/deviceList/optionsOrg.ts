/**
 * Stands in place of an organization id where a device list's filter options are
 * read for every organization, although the organization switcher names one.
 */
export const EVERY_ORGANIZATION = '*';

/** `orgIdOverride` for a read in `scope`: an organization id, or `null` (no organization) for every one. */
export function optionsOrgOverride(scope: string): string | null {
  return scope === EVERY_ORGANIZATION ? null : scope;
}
