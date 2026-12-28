// Vulnerability fleet page hash grammar (spec 2026-10-18 §3.2.1):
//
//   #<software|cves>[/<groupKey>][&status=open&severity=critical&kev=1&patchAvailable=1&expiring=14&q=<text>]
//
// Legacy bookmarks (`#software`, `#cves/<groupKey>`) parse unchanged. Built on
// lib/hashParams.ts; parsers ignore unknown keys and invalid values.
import { parseHashGrammar } from '../../lib/hashParams';
import type { VulnFleetFilters } from '../../lib/api/vulnerabilities';

export type VulnTab = 'software' | 'cves';
export const VULN_TABS: readonly VulnTab[] = ['software', 'cves'];

const STATUSES = ['open', 'accepted', 'mitigated', 'patched', 'all'] as const;
const SEVERITIES = ['critical', 'high', 'medium', 'low'] as const;

// What the server takes (routes/vulnerabilities.ts): it refuses anything else, and no Retry could help.
const EXPIRING_MAX = 365;
const SEARCH_MAX = 200;
const RECORD_FORM: Record<VulnTab, RegExp> = {
  software: /^(sw:|os:)[^]{1,597}$/,
  cves: /^CVE-\d{4}-[A-Za-z0-9-]{1,32}$/i,
};

export type VulnHashFilters = Partial<VulnFleetFilters>;

export interface ParsedVulnHash {
  tab: VulnTab | null;
  selection: string | null;
  /** null when the hash names no filter keys: the list then shows its default filters. */
  filters: VulnHashFilters | null;
}

export function parseVulnHash(hash: string): ParsedVulnHash {
  const { tab, selection, params } = parseHashGrammar(hash, VULN_TABS);
  const filters: VulnHashFilters = {};
  const status = params.status?.[0];
  if (status && (STATUSES as readonly string[]).includes(status)) filters.status = status;
  const severity = params.severity?.[0];
  if (severity && (SEVERITIES as readonly string[]).includes(severity)) filters.severity = severity;
  if (params.kev?.[0] === '1') filters.kevOnly = true;
  if (params.patchAvailable?.[0] === '1') filters.patchAvailable = true;
  const expiring = Number(params.expiring?.[0]);
  if (Number.isInteger(expiring) && expiring > 0 && expiring <= EXPIRING_MAX) filters.expiringWithinDays = expiring;
  const search = params.q?.[0]?.trim().slice(0, SEARCH_MAX);
  if (search) filters.search = search;
  const known = tab as VulnTab | null;
  return {
    tab: known,
    // An address that names no record opens the list, and nothing is read for it.
    selection: known && selection && RECORD_FORM[known].test(selection) ? selection : null,
    filters: Object.keys(filters).length > 0 ? filters : null,
  };
}

export interface VulnHashInput {
  tab: VulnTab;
  status?: string;
  severity?: string;
  kev?: boolean;
  patchAvailable?: boolean;
  selection?: string;
  expiringWithinDays?: number;
  search?: string;
}

/** The address of a tab with its filters, and of the open drawer: a dashboard link or the page's own. */
export function encodeVulnHash(input: VulnHashInput): string {
  const parts: string[] = [encodeURIComponent(input.tab) + (input.selection ? `/${encodeURIComponent(input.selection)}` : '')];
  if (input.status) parts.push(`status=${encodeURIComponent(input.status)}`);
  if (input.severity) parts.push(`severity=${encodeURIComponent(input.severity)}`);
  if (input.kev) parts.push('kev=1');
  if (input.patchAvailable) parts.push('patchAvailable=1');
  if (input.expiringWithinDays) parts.push(`expiring=${input.expiringWithinDays}`);
  if (input.search) parts.push(`q=${encodeURIComponent(input.search)}`);
  return `#${parts.join('&')}`;
}
