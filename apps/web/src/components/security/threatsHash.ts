// Security threats list (`/security/vulnerabilities`) hash grammar:
//   #status=active&severity=critical&category=trojan&search=<text>
// Built on lib/hashParams.ts. Parsers ignore unknown keys / invalid values.
import { parseHashGrammar } from '../../lib/hashParams';

const THREAT_STATUSES = ['active', 'quarantined', 'removed', 'restored'] as const;
const THREAT_SEVERITIES = ['critical', 'high', 'medium', 'low'] as const;
const THREAT_CATEGORIES = ['trojan', 'ransomware', 'malware', 'spyware', 'pup'] as const;

export interface ThreatsHashState {
  status: string;
  severity: string;
  category: string;
  search: string;
}

function first(values: string[] | undefined, allowed: readonly string[]): string {
  const v = values?.[0];
  return v && allowed.includes(v) ? v : '';
}

/** `hash` may carry the leading `#` or not (useHashState strips it). */
export function parseThreatsHash(hash: string): ThreatsHashState {
  const { params } = parseHashGrammar(hash, []);
  return {
    status: first(params.status, THREAT_STATUSES),
    severity: first(params.severity, THREAT_SEVERITIES),
    category: first(params.category, THREAT_CATEGORIES),
    search: params.search?.[0] ?? '',
  };
}

export function encodeThreatsHash(state: Partial<ThreatsHashState>): string {
  const parts: string[] = [];
  if (state.status) parts.push(`status=${encodeURIComponent(state.status)}`);
  if (state.severity) parts.push(`severity=${encodeURIComponent(state.severity)}`);
  if (state.category) parts.push(`category=${encodeURIComponent(state.category)}`);
  if (state.search) parts.push(`search=${encodeURIComponent(state.search)}`);
  return parts.length ? `#${parts.join('&')}` : '';
}
