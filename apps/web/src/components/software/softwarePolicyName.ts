import { i18n } from '@/lib/i18n';

/** The names Approve and Deny store for an organization's default lists; the server finds the lists by them. */
export const DEFAULT_ALLOWLIST = 'Default Allowlist';
export const DEFAULT_BLOCKLIST = 'Default Blocklist';

/** A software policy's name as the page shows it: the default lists in the page's language, any other as it was given. */
export function softwarePolicyDisplayName(name: string): string {
  if (name === DEFAULT_ALLOWLIST) return i18n.t('policies:software.policyCoverage.defaultAllowlist');
  if (name === DEFAULT_BLOCKLIST) return i18n.t('policies:software.policyCoverage.defaultBlocklist');
  return name;
}

/**
 * The default lists that an answer about "keep removing" names, quoted and as
 * the page shows them. An answer that names none is about the Default Blocklist;
 * one that could not be read is not for this function (answerToldOrToasted).
 */
export function namedDefaultLists(lists?: readonly string[]): { count: number; lists: string } {
  const named = Array.isArray(lists) ? lists.filter((name) => typeof name === 'string' && name !== '') : [];
  const names = named.length > 0 ? named : [DEFAULT_BLOCKLIST];
  return { count: names.length, lists: names.map((name) => `"${softwarePolicyDisplayName(name)}"`).join(', ') };
}
