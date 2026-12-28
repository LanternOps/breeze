// The address of DNS security: `#<tab>[&<key>=<value>]…`, and the words for its codes.
import type { TFunction } from 'i18next';
import { writeHashKeys } from '@/lib/hashParams';
import type { HashParams } from '@/lib/useHashParams';

export const DNS_TABS = ['overview', 'integrations', 'policies', 'events'] as const;
export type DnsTab = (typeof DNS_TABS)[number];

const DAY_MS = 86_400_000;
/** Overview and Events offer the same periods, so a number and its events describe the same one. */
export const DNS_RANGES = { last24h: DAY_MS, last7d: 7 * DAY_MS, last30d: 30 * DAY_MS, last90d: 90 * DAY_MS } as const;
export type DnsRange = keyof typeof DNS_RANGES;
export const DEFAULT_RANGE: DnsRange = 'last7d';

/**
 * Where a period starts. Only the start is ever sent: with an end as well, the
 * server counts whole days, and the counts would differ from the events.
 */
export const rangeStart = (range: DnsRange): string => new Date(Date.now() - DNS_RANGES[range]).toISOString();

export const DNS_ACTIONS = ['blocked', 'allowed', 'redirected', 'all'] as const;
export type DnsActionFilter = (typeof DNS_ACTIONS)[number];

export const DNS_CATEGORIES = [
  'malware', 'phishing', 'botnet', 'cryptomining', 'ransomware', 'spam', 'adware',
  'adult_content', 'gambling', 'social_media', 'streaming', 'unknown',
] as const;

const oneOf = <T extends string>(allowed: readonly T[], value: string | undefined): T | undefined =>
  allowed.find((entry) => entry === value);

export const readRange = (params: HashParams): DnsRange =>
  oneOf(Object.keys(DNS_RANGES) as DnsRange[], params.range?.[0]) ?? DEFAULT_RANGE;

export interface DnsEventFilters {
  range: DnsRange;
  /** Blocked unless something else is asked for: allowed queries are many and say little. */
  action: DnsActionFilter;
  domain?: string;
  category?: string;
  device?: string;
  integration?: string;
}

export const readEventFilters = (params: HashParams): DnsEventFilters => ({
  range: readRange(params),
  action: oneOf(DNS_ACTIONS, params.action?.[0]) ?? 'blocked',
  domain: params.domain?.[0],
  category: oneOf(DNS_CATEGORIES, params.category?.[0]),
  device: params.device?.[0],
  integration: params.integration?.[0],
});

/** The address of the events that match these filters. */
export function eventsHash(filters: Partial<DnsEventFilters>): string {
  const { range, action, ...rest } = filters;
  return writeHashKeys('#events', Object.fromEntries(Object.entries({
    ...rest,
    range: range === DEFAULT_RANGE ? undefined : range,
    action: action === 'blocked' ? undefined : action,
  }).map(([key, value]) => [key, value ? [value] : null])), DNS_TABS);
}

type T = TFunction<'security'>;

const PROVIDER_KEYS: Record<string, string> = {
  umbrella: 'umbrella', cloudflare: 'cloudflare', dnsfilter: 'dnsfilter', pihole: 'pihole',
  opendns: 'opendns', quad9: 'quad9', adguard_home: 'adguardHome',
};
export const providerLabel = (provider: string, t: T): string => {
  const key = PROVIDER_KEYS[provider];
  return key ? t(/* i18n-dynamic */ `security:dnsSecurityDnsSecurityIntegrationsTab.providers.${key}`) : provider;
};

/** A category the server adds later is shown as it is written. */
export const categoryLabel = (category: string, t: T): string =>
  oneOf(DNS_CATEGORIES, category) ? t(/* i18n-dynamic */ `security:dnsSecurityDnsSecurityEventsTab.categories.${category}`) : category;

/** What the server takes in one request, and in one name. */
export const MAX_DOMAINS = 500;
export const MAX_DOMAIN_LENGTH = 500;

/** The domains of a pasted text, each once, without the closing dot of a full name (the server drops it too). */
export const parseDomains = (text: string): string[] =>
  [...new Set(text.split(/[\s,]+/).map((part) => part.toLowerCase().replace(/\.+$/, '')).filter(Boolean))];

/** Why these domains cannot be sent, in words, or null. */
export function domainsProblem(domains: readonly string[], t: T): string | null {
  const tooLong = domains.filter((domain) => domain.length > MAX_DOMAIN_LENGTH);
  if (tooLong.length > 0) {
    return t('security:dnsSecurityDnsSecurityPoliciesTab.problems.tooLong', {
      count: tooLong.length, max: MAX_DOMAIN_LENGTH, start: tooLong[0]!.slice(0, 40),
    });
  }
  if (domains.length > MAX_DOMAINS) {
    return t('security:dnsSecurityDnsSecurityPoliciesTab.problems.tooMany', { total: domains.length, max: MAX_DOMAINS });
  }
  return null;
}
