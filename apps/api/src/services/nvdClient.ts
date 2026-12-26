import { assertSomeValidCveIds, isValidCveId, warnMalformedCveIds } from './cveId';
import {
  bothPlatforms,
  configurationPlatforms,
  eitherPlatform,
  targetSoftwarePlatforms,
  type AgentPlatform,
  type PlatformLimit,
} from './nvdPlatforms';
import type { VersionRange } from './versionCompare';

const NVD_CVES_URL = 'https://services.nvd.nist.gov/rest/json/cves/2.0';

type JsonObject = Record<string, unknown>;

export interface NvdCpeMatch {
  cpePrefix: string;
  range: VersionRange;
  /** Absent = every platform; `[]` = only platforms without a Breeze agent (#15185). */
  platforms?: AgentPlatform[];
}

export interface NvdRecord {
  cveId: string;
  cvssVersion: string | null;
  cvssScore: number | null;
  cvssVector: string | null;
  severity: string | null;
  cpeMatches: NvdCpeMatch[];
  /** NVD has analysed the CVE: it carries at least one configuration node (#14475). */
  hasConfigurations: boolean;
  /** NVD vulnStatus is "Rejected": the CVE affects nothing (#14475). */
  rejected: boolean;
}

export interface FetchNvdPageParams {
  lastModStartDate: string;
  lastModEndDate: string;
  startIndex: number;
  resultsPerPage?: number;
}

export type NvdResponse = unknown;

let warnedMissingApiKey = false;

function asObject(value: unknown): JsonObject | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as JsonObject) : null;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function asString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function asNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export function cpePrefix(criteria: string): string {
  return criteria.split(':').slice(0, 5).join(':');
}

/**
 * The CPE 2.3 version field (6th part), or null when it is absent. Colons
 * inside a component are backslash-escaped, so split on unescaped colons only.
 */
export function cpeVersionField(criteria: string): string | null {
  const parts = criteria.split(/(?<!\\):/);
  return parts.length > 5 ? (parts[5] ?? null) : null;
}

function selectedMetric(cve: JsonObject): JsonObject | null {
  const metrics = asObject(cve.metrics);
  const metric =
    asArray(metrics?.cvssMetricV31)[0] ?? asArray(metrics?.cvssMetricV40)[0] ?? asArray(metrics?.cvssMetricV2)[0];
  return asObject(metric);
}

/** Every node of every configuration, with the platforms its configuration requires. */
function flattenNodes(configurations: unknown): Array<{ node: JsonObject; platforms: PlatformLimit }> {
  const nodes: Array<{ node: JsonObject; platforms: PlatformLimit }> = [];
  for (const entry of asArray(configurations)) {
    const configuration = asObject(entry);
    if (!configuration) continue;
    const platforms = configurationPlatforms(configuration);
    for (const node of asArray(configuration.nodes)) {
      const parsedNode = asObject(node);
      if (parsedNode) nodes.push({ node: parsedNode, platforms });
    }
  }
  return nodes;
}

/**
 * One entry per product and range. NVD repeats a match across configurations,
 * and it applies on every platform that any of them names.
 */
function mergeMatches(matches: Array<Omit<NvdCpeMatch, 'platforms'> & { platforms: PlatformLimit }>): NvdCpeMatch[] {
  const merged = new Map<string, (typeof matches)[number]>();
  for (const match of matches) {
    const { startIncluding, startExcluding, endIncluding, endExcluding } = match.range;
    const key = JSON.stringify([match.cpePrefix, startIncluding, startExcluding, endIncluding, endExcluding]);
    const seen = merged.get(key);
    merged.set(key, seen ? { ...seen, platforms: eitherPlatform(seen.platforms, match.platforms) } : match);
  }
  return [...merged.values()].map(({ platforms, ...match }) => (platforms ? { ...match, platforms } : match));
}

export interface NvdParseResult {
  records: NvdRecord[];
  /** Distinct malformed CVE ids dropped at the parse boundary — for log samples (#2427). */
  skippedCveIds: ReadonlySet<string>;
  /**
   * Number of upstream ENTRIES dropped, counting occurrences — not distinct ids
   * (#2427). Upstream garbage is often a single repeated literal (Microsoft's
   * Mariner record ships the SAME bogus id on every affected entry), so a
   * distinct-id count collapses a mass drop to 1 and hides exactly the
   * regression this instrumentation exists to catch. Includes entries dropped
   * for a MISSING id, which never reach the malformed set at all.
   */
  skippedCount: number;
  /** Total upstream entries considered (kept + skipped) — the honest ratio denominator. */
  entryCount: number;
}

export function parseNvd(doc: unknown): NvdParseResult {
  const root = asObject(doc);
  const records: NvdRecord[] = [];
  const malformedCveIds = new Set<string>();
  const items = asArray(root?.vulnerabilities);
  let validCveIdCount = 0;
  let skippedCount = 0;

  for (const item of items) {
    const cve = asObject(asObject(item)?.cve);
    const cveId = asString(cve?.id);
    if (!cve || !cveId) {
      // A missing id is still a silently dropped CVE — count it (#2427).
      skippedCount += 1;
      continue;
    }
    // Upstream garbage guard (#2261): drop records whose CVE id doesn't match
    // the canonical shape (would overflow varchar(32) and abort the sync).
    if (!isValidCveId(cveId)) {
      malformedCveIds.add(cveId);
      skippedCount += 1;
      continue;
    }
    validCveIdCount += 1;

    const metric = selectedMetric(cve);
    const cvssData = asObject(metric?.cvssData);
    const cvssScore = asNumber(cvssData?.baseScore);
    const cpeMatches: Parameters<typeof mergeMatches>[0] = [];
    const nodes = flattenNodes(cve.configurations);

    for (const { node, platforms } of nodes) {
      for (const cpeMatch of asArray(node.cpeMatch)) {
        const match = asObject(cpeMatch);
        const criteria = asString(match?.criteria);
        if (!match || match.vulnerable === false || !criteria) continue;

        const range = {
          startIncluding: asString(match.versionStartIncluding),
          startExcluding: asString(match.versionStartExcluding),
          endIncluding: asString(match.versionEndIncluding),
          endExcluding: asString(match.versionEndExcluding),
        };

        // With no range bounds the CPE's own version field decides (#14475):
        // `*` is every version, `-` is "not applicable" (no installed
        // software), anything else is that one version.
        if (!range.startIncluding && !range.startExcluding && !range.endIncluding && !range.endExcluding) {
          const version = cpeVersionField(criteria);
          // Not applicable, malformed (missing/empty field), or a pattern we cannot
          // compare as one version (`15.0.*`, `1.?`): record nothing rather than
          // widen it to every version.
          if (!version || version === '-' || /(?<!\\)[*?]/.test(version) && version !== '*') continue;
          if (version !== '*') {
            range.startIncluding = version;
            range.endIncluding = version;
          }
        }

        cpeMatches.push({
          cpePrefix: cpePrefix(criteria),
          range,
          platforms: bothPlatforms(platforms, targetSoftwarePlatforms(criteria)),
        });
      }
    }

    records.push({
      cveId,
      cvssVersion: asString(cvssData?.version),
      cvssScore,
      cvssVector: asString(cvssData?.vectorString),
      // Stored lowercase: the API filter, summaries and web contract use lowercase (#11902).
      severity: (asString(metric?.baseSeverity) ?? asString(cvssData?.baseSeverity))?.toLowerCase() ?? null,
      cpeMatches: mergeMatches(cpeMatches),
      hasConfigurations: nodes.length > 0,
      rejected: asString(cve.vulnStatus)?.toLowerCase() === 'rejected',
    });
  }

  assertSomeValidCveIds({
    tag: 'NvdClient',
    entryCount: items.length,
    validCount: validCveIdCount,
    malformedIds: malformedCveIds,
  });
  warnMalformedCveIds('NvdClient', malformedCveIds);
  return { records, skippedCveIds: malformedCveIds, skippedCount, entryCount: items.length };
}

export function hasNvdApiKey(): boolean {
  return Boolean(process.env.NVD_API_KEY?.trim());
}

async function fetchNvd(url: URL): Promise<NvdResponse> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  const apiKey = process.env.NVD_API_KEY?.trim();
  if (apiKey) {
    headers.apiKey = apiKey;
  } else if (!warnedMissingApiKey) {
    warnedMissingApiKey = true;
    console.warn('NVD_API_KEY is not set; NVD sync will use unauthenticated rate limits.');
  }

  const response = await fetch(url, { headers });
  if (!response.ok) {
    throw new Error(`NVD fetch failed: ${response.status} ${response.statusText}`);
  }

  return response.json();
}

export async function fetchNvdPage(params: FetchNvdPageParams): Promise<NvdResponse> {
  const url = new URL(NVD_CVES_URL);
  url.searchParams.set('lastModStartDate', params.lastModStartDate);
  url.searchParams.set('lastModEndDate', params.lastModEndDate);
  url.searchParams.set('startIndex', String(params.startIndex));
  url.searchParams.set('resultsPerPage', String(params.resultsPerPage ?? 2000));
  return fetchNvd(url);
}

/** One CVE by id (`?cveId=`), in the same response shape as a page (#14475). */
export async function fetchNvdCve(cveId: string): Promise<NvdResponse> {
  const url = new URL(NVD_CVES_URL);
  url.searchParams.set('cveId', cveId);
  return fetchNvd(url);
}
