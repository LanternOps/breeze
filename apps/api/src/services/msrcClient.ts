import { createHash } from 'node:crypto';
import { assertSomeValidCveIds, isValidCveId, warnMalformedCveIds } from './cveId';

const BASE_URL = 'https://api.msrc.microsoft.com/cvrf/v3.0';

/** Start of the name of a product that the document lists by id only. */
export const UNRESOLVED_PRODUCT = 'ProductID ';

export interface MsrcRecord {
  cveId: string;
  productName: string;
  cpe: string | null;
  cvssScore: number | null;
  cvssVector: string | null;
  severity: string | null;
  fixedBuild: string | null;
  kbArticle: string | null;
  /** MSRC's `SubType`: Security Update, Security Hotpatch Update, Servicing Stack Update, ... */
  updateSubType: string | null;
  /** The KB article that this update replaces, as MSRC writes it. */
  supersedes: string | null;
}

type CvrfProduct = {
  ProductID?: unknown;
  CPE?: unknown;
  Value?: unknown;
};

type CvrfScoreSet = {
  BaseScore?: unknown;
  Vector?: unknown;
};

type CvrfDescription = {
  Value?: unknown;
};

type CvrfRemediation = {
  Type?: unknown;
  FixedBuild?: unknown;
  ProductID?: unknown;
  Description?: unknown;
  SubType?: unknown;
  Supercedence?: unknown;
};

type CvrfVulnerability = {
  CVE?: unknown;
  CVSSScoreSets?: unknown;
  Remediations?: unknown;
};

type CvrfDocument = {
  DocumentTracking?: {
    CurrentReleaseDate?: unknown;
  };
  ProductTree?: {
    FullProductName?: unknown;
  };
  Vulnerability?: unknown;
};

export function severityFromCvss(score: number | null): string | null {
  if (score == null) return null;
  // Lowercase: the API filter, summaries and web contract use lowercase (#11902).
  if (score >= 9) return 'critical';
  if (score >= 7) return 'high';
  if (score >= 4) return 'medium';
  if (score > 0) return 'low';
  return null;
}

/**
 * Bounds on every MSRC request. The timeout covers the whole exchange,
 * headers and body. The size cap is well above a monthly CVRF document (tens
 * of megabytes at most) and stops a stalled or runaway response from pinning
 * the CVE feed sync or exhausting its memory.
 */
export const MSRC_FETCH_TIMEOUT_MS = 120_000;
export const MSRC_MAX_RESPONSE_BYTES = 64 * 1024 * 1024;

async function readBoundedJson(res: Response, what: string): Promise<unknown> {
  const declared = Number(res.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > MSRC_MAX_RESPONSE_BYTES) {
    await res.body?.cancel().catch(() => undefined);
    throw new Error(`${what} response too large: ${declared} bytes (limit ${MSRC_MAX_RESPONSE_BYTES})`);
  }
  if (!res.body) return res.json();

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MSRC_MAX_RESPONSE_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new Error(`${what} response too large: over ${MSRC_MAX_RESPONSE_BYTES} bytes`);
    }
    chunks.push(value);
  }
  return JSON.parse(Buffer.concat(chunks, total).toString('utf8')) as unknown;
}

async function msrcGetJson(url: string, what: string): Promise<{ ok: boolean; status: number; body?: unknown }> {
  const res = await fetch(url, {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(MSRC_FETCH_TIMEOUT_MS),
  });
  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined);
    return { ok: false, status: res.status };
  }
  return { ok: true, status: res.status, body: await readBoundedJson(res, what) };
}

export async function listUpdateMonths(): Promise<string[]> {
  const res = await msrcGetJson(`${BASE_URL}/updates`, 'MSRC updates list');
  if (!res.ok) {
    throw new Error(`MSRC updates list failed: ${res.status}`);
  }

  const body = res.body as { value?: Array<{ ID?: unknown }> };
  return (body.value ?? [])
    .map((update) => update.ID)
    .filter((id): id is string => typeof id === 'string');
}

export async function fetchCvrf(month: string): Promise<unknown> {
  const res = await msrcGetJson(`${BASE_URL}/cvrf/${encodeURIComponent(month)}`, `MSRC CVRF ${month}`);
  if (!res.ok) {
    throw new Error(`MSRC CVRF fetch failed for ${month}: ${res.status}`);
  }

  return res.body;
}

/**
 * Changes when the document does: MSRC's own release date for this revision,
 * or a hash of the whole document if it carries none.
 */
export function cvrfRevision(doc: unknown): string {
  const released = stringValue((doc as CvrfDocument | null)?.DocumentTracking?.CurrentReleaseDate);
  return released ?? `sha256:${createHash('sha256').update(JSON.stringify(doc) ?? '').digest('hex')}`;
}

export interface MsrcParseResult {
  records: MsrcRecord[];
  /** Every valid CVE id of the document, also those without a fixed build. */
  cveIds: ReadonlySet<string>;
  /** Distinct malformed CVE ids dropped at the parse boundary — for log samples (#2427). */
  skippedCveIds: ReadonlySet<string>;
  /**
   * Number of upstream CVE ENTRIES dropped, counting occurrences (#2427).
   * Microsoft's CBL-Mariner feed ships the SAME bogus literal id on every
   * affected entry, so a distinct-id count would report a mass drop as 1 and
   * hide the exact regression this instrumentation exists to catch. Includes
   * entries dropped for a missing id.
   */
  skippedCount: number;
  /** Total upstream CVE entries considered (kept + skipped) — the ratio denominator. */
  entryCount: number;
}

export function parseCvrf(doc: unknown): MsrcParseResult {
  const cvrf = doc as CvrfDocument;
  const productNames = new Map<string, string>();
  const productCpes = new Map<string, string>();

  for (const product of asArray<CvrfProduct>(cvrf.ProductTree?.FullProductName)) {
    const productId = stringValue(product.ProductID);
    if (!productId) continue;

    const productName = stringValue(product.Value);
    if (productName) {
      productNames.set(productId, productName);
    }

    const cpe = stringValue(product.CPE);
    if (cpe) {
      productCpes.set(productId, cpe);
    }
  }

  const records: MsrcRecord[] = [];
  const malformedCveIds = new Set<string>();
  const vulnerabilityEntries = asArray<CvrfVulnerability>(cvrf.Vulnerability);
  const cveIds = new Set<string>();
  let validCveIdCount = 0;
  let skippedCount = 0;
  for (const vulnerability of vulnerabilityEntries) {
    const cveId = stringValue(vulnerability.CVE);
    if (!cveId) {
      // A missing id is still a silently dropped CVE — count it (#2427).
      skippedCount += 1;
      continue;
    }
    // Upstream garbage guard (#2261): Microsoft has shipped CVRF records whose
    // CVE id is free text longer than varchar(32). Drop them here so one bad
    // record can't abort the whole sync transaction.
    if (!isValidCveId(cveId)) {
      malformedCveIds.add(cveId);
      skippedCount += 1;
      continue;
    }
    validCveIdCount += 1;
    cveIds.add(cveId);

    const scoreSet = asArray<CvrfScoreSet>(vulnerability.CVSSScoreSets)[0];
    const cvssScore = numericValue(scoreSet?.BaseScore);
    const cvssVector = stringValue(scoreSet?.Vector);
    const severity = severityFromCvss(cvssScore);

    for (const remediation of asArray<CvrfRemediation>(vulnerability.Remediations)) {
      if (remediation.Type !== 2) continue;

      const fixedBuild = stringValue(remediation.FixedBuild);
      if (!fixedBuild) continue;

      const kbArticle = descriptionValue(remediation.Description);
      for (const rawProductId of asArray<unknown>(remediation.ProductID)) {
        const productId = stringValue(rawProductId);
        if (!productId) continue;

        records.push({
          cveId,
          productName: productNames.get(productId) ?? `${UNRESOLVED_PRODUCT}${productId}`,
          cpe: productCpes.get(productId) ?? null,
          cvssScore,
          cvssVector,
          severity,
          fixedBuild,
          kbArticle,
          updateSubType: stringValue(remediation.SubType),
          supersedes: stringValue(remediation.Supercedence),
        });
      }
    }
  }

  assertSomeValidCveIds({
    tag: 'MsrcClient',
    entryCount: vulnerabilityEntries.length,
    validCount: validCveIdCount,
    malformedIds: malformedCveIds,
  });
  warnMalformedCveIds('MsrcClient', malformedCveIds);
  return {
    records,
    cveIds,
    skippedCveIds: malformedCveIds,
    skippedCount,
    entryCount: vulnerabilityEntries.length,
  };
}

function asArray<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

function stringValue(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function numericValue(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value !== 'string' || value.trim() === '') return null;

  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function descriptionValue(value: unknown): string | null {
  const direct = stringValue(value);
  if (direct) return direct;

  const description = value as CvrfDescription | null | undefined;
  return stringValue(description?.Value);
}
