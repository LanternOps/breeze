/*
 * DisplayName -> CPE resolver (#2290).
 * Layer B token index/lookup ported from CIRCL cpe-guesser (BSD-2-Clause):
 * https://github.com/vulnerability-lookup/cpe-guesser
 * Copyright 2021-2024 Alexandre Dulaunoy
 * Copyright 2021-2024 Esa Jokinen
 * BSD-2-Clause redistribution retains the copyright notice and disclaimer.
 */

import curatedJson from './__fixtures__/cpe-translations.json';
import cpedictJson from './__fixtures__/cpe-dictionary.json';
import storeAppsJson from './__fixtures__/store-app-products.json';

// Raise this when a rule or a dictionary entry changes: cached matches from an older
// version are resolved again.
export const RESOLVER_VERSION = 7;

// Tokens stripped from a raw registry DisplayName. Architecture, then version-ish
// trailers. Order matters: strip arch/locale before trailing-number cleanup.
const ARCH_TOKENS = /\b(64-?bit|32-?bit|x64|x86|amd64|arm64|win64|win32)\b/gi;
const LOCALE_TOKEN = /\b[a-z]{2}-[a-z]{2}\b/gi;
const PAREN_GROUP = /\([^)]*\)/g;
const TRAILING_VERSION = /\s+\d[\d.]*\s*$/g;
const MULTISPACE = /\s+/g;

// Only the entries listed here are aliases.
const VENDOR_ALIASES = new Map(Object.entries({
  'adobe inc.': 'adobe',
  'adobe systems': 'adobe',
  adobe: 'adobe',
  mozilla: 'mozilla',
  'mozilla corporation': 'mozilla',
  'mozilla foundation': 'mozilla',
  google: 'google',
  'google llc': 'google',
  'google inc.': 'google',
  microsoft: 'microsoft',
  'microsoft corporation': 'microsoft',
  videolan: 'videolan',
  'the videolan project': 'videolan',
  'igor pavlov': '7-zip',
  '7-zip': '7-zip',
  wireshark: 'wireshark',
  'wireshark foundation': 'wireshark',
  'the wireshark developers': 'wireshark',
}));
const VENDOR_SUFFIX =
  /\b(inc|inc\.|llc|ltd|corp|corporation|gmbh|co|company|foundation|project|team|the)\b/gi;
const STOPWORDS = new Set([
  'the',
  'inc',
  'llc',
  'ltd',
  'corp',
  'corporation',
  'gmbh',
  'co',
  'company',
  'software',
  'app',
  'application',
  'tool',
  'client',
  'edition',
  'for',
  'and',
  'of',
  'update',
  'service',
  'helper',
  'runtime',
  'agent',
  'console',
  'manager',
  'suite',
  'desktop',
  'professional',
  'standard',
  'home',
  'pro',
  'plus',
]);
// Release channels of the same program, with the same version numbers.
const CHANNEL_WORDS = new Set(['beta', 'dev', 'developer', 'canary', 'nightly', 'preview', 'insiders']);
const VERSION_WORD = /^v?\d+$/;
const MIN_DISTINCTIVE_TOKENS = 1;

/**
 * Installed names that look like a catalog product but are a different program, by
 * canonical vendor. They resolve to no product instead of a wrong one.
 *
 * "Photos" (#14492): an entry of the Uninstall registry keys, not the Store app that the
 * catalog calls "Microsoft Photos" (Store apps are resolved by package name, #15369). Its
 * versions (26.x) also use another scheme than that product's (2022.x), so every old CVE
 * matched.
 */
const NAMES_WITHOUT_PRODUCT: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['microsoft', new Set(['photos'])],
]);

/**
 * MSRC lists one product per minor version of PowerShell ("PowerShell 7.6"). The installed
 * name often has the major only ("PowerShell 7-x64"), and one stored match serves every
 * device with that name. So the resolver only says that it is PowerShell, with
 * `matchedVia: 'version_line'`, and `resolvedProductId` in cpeResolution.ts picks the product
 * of the installed version (#15623).
 */
export const VERSION_LINE_PRODUCT = 'PowerShell';
const VERSION_LINE_NAME = /^powershell (\d+)\.(\d+)$/i;
const VERSION_LINE_WORDS = new Set(['microsoft', 'powershell', 'core', 'preview', 'lts']);

/** "azl4 libvirt 11.6.0-7.azl4 on Azure Linux 4.0": a package of Microsoft's Linux, not a program. */
const LINUX_PACKAGE = /\son (azure linux|cbl[ -]?mariner)\b/i;

function canonicalVendor(vendor: string): string {
  const v = vendor.toLowerCase().trim();
  const alias = VENDOR_ALIASES.get(v);
  if (alias) return alias;
  const stripped = v.replace(VENDOR_SUFFIX, '').replace(/\s+/g, ' ').trim();
  return VENDOR_ALIASES.get(stripped) ?? stripped;
}

function vendorAgrees(invVendor: string | null, cpeVendor: string | null): boolean {
  if (!invVendor || !cpeVendor) return false;
  const a = canonicalVendor(invVendor);
  const b = cpeVendor.toLowerCase();
  if (a === b) return true;
  const aTokens = new Set(tokenize(a));
  const bTokens = new Set(tokenize(b));
  for (const t of aTokens) if (t.length >= 3 && bTokens.has(t)) return true;
  return false;
}

/**
 * Whether the installed name has at least half of the product's distinctive words
 * (no stopwords, no vendor words). One shared word is not enough for a longer product
 * name: "Xbox Service" shares only "xbox" with "Xbox Gaming Services" (#14493). Half,
 * not all, because installed names are often shorter: "Notepad" is "Windows Notepad".
 */
function sharesEnoughWords(
  queryWords: Set<string>,
  productTokens: Set<string>,
  productVendor: string | null,
): boolean {
  const vendorWords = new Set(tokenize(productVendor ?? ''));
  const distinctive = [...productTokens].filter((t) => !STOPWORDS.has(t) && !vendorWords.has(t));
  const shared = distinctive.filter((t) => queryWords.has(t)).length;
  return shared * 2 >= distinctive.length;
}

/**
 * Whether the installed name has a distinctive word that the product does not have. Such a
 * word names another program: "Chrome Remote Desktop Host" is not Google Chrome (#15622).
 * Versions and release channels do not count.
 */
function hasForeignWord(queryWords: Set<string>, productWords: Set<string>): boolean {
  return [...queryWords].some(
    (w) => !productWords.has(w) && !STOPWORDS.has(w) && !CHANNEL_WORDS.has(w) && !VERSION_WORD.test(w),
  );
}

export function normalizeDisplayName(name: string): string {
  let s = name.toLowerCase();
  s = s.replace(PAREN_GROUP, ' ');
  s = s.replace(ARCH_TOKENS, ' ');
  s = s.replace(LOCALE_TOKEN, ' ');
  s = s.replace(/\s-\s.*$/, ' ');
  s = s.replace(TRAILING_VERSION, ' ');
  s = s.replace(MULTISPACE, ' ').trim();
  return s;
}

export function tokenize(s: string): string[] {
  return s
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length > 0);
}

export interface CuratedEntry {
  vendor: string;
  product: string;
  /**
   * The exact catalog product, for a vendor:product that several products share. MSRC
   * uses microsoft:onedrive for OneDrive on Windows and on Android, for example.
   */
  catalogName?: string;
}

export function parseCpe(cpe: string): { vendor: string; product: string } | null {
  const parts = cpe.split(':');
  // cpe:2.3:part:vendor:product:...  → parts[3]=vendor parts[4]=product
  if (parts.length < 5 || parts[0] !== 'cpe' || parts[1] !== '2.3') return null;
  const vendor = parts[3];
  const product = parts[4];
  if (!vendor || !product) return null;
  return { vendor, product };
}

export function isWellFormedCpe(cpe: string): boolean {
  return parseCpe(cpe) !== null;
}

export function loadCuratedDictionary(): Map<string, CuratedEntry> {
  const rows = curatedJson as Array<{ name: string } & CuratedEntry>;
  const map = new Map<string, CuratedEntry>();
  for (const { name, ...entry } of rows) {
    map.set(normalizeDisplayName(name), entry);
  }
  return map;
}

// Test-time validation set only: asserts curated CPEs are well-formed/real; resolve() does not consult it at runtime.
export function loadCpeDictionary(): Set<string> {
  return new Set(cpedictJson as string[]);
}

export interface CatalogProduct {
  id: string;
  normalizedName: string;
  normalizedVendor: string | null;
  cpe: string | null;
}

export interface CatalogIndex {
  byExactName: Map<string, string | null>;
  byVendorProduct: Map<string, string>;
  wordIndex: Map<string, Set<string>>;
  /** The newest product of the version line, or null when the catalog has none. */
  versionLineId: string | null;
  meta: Map<
    string,
    {
      cpe: string | null;
      cpeVendor: string | null;
      cpeProduct: string | null;
      catalogVendor: string | null;
      productTokens: Set<string>;
      /** Every word of the product: name, vendor and CPE. */
      allWords: Set<string>;
    }
  >;
}

export function buildCatalogIndex(products: CatalogProduct[]): CatalogIndex {
  const byExactName = new Map<string, string | null>();
  const byVendorProduct = new Map<string, string>();
  const wordIndex = new Map<string, Set<string>>();
  const meta: CatalogIndex['meta'] = new Map();
  let line: { id: string; order: number } | null = null;

  for (const product of products) {
    // Key on the SAME normalization the lookup side applies (normalizeDisplayName),
    // not the raw catalog normalized_name. The MSRC sync stores normalized_name
    // capitalized (e.g. "Microsoft 365 Apps for Enterprise"), while resolve() looks
    // up normalizeDisplayName(displayName) (lowercased + token-stripped). Keying on the
    // raw value here would make every capitalized catalog row unreachable via exact
    // match — the exact bug #2290/#2292 addressed. null = ambiguous collision, skip.
    const exactKey = normalizeDisplayName(product.normalizedName);
    if (byExactName.has(exactKey)) {
      byExactName.set(exactKey, null);
    } else {
      byExactName.set(exactKey, product.id);
    }

    const cpeParts = product.cpe ? parseCpe(product.cpe) : null;
    if (cpeParts) {
      byVendorProduct.set(`${cpeParts.vendor}:${cpeParts.product}`, product.id);
    }

    const productTokens = new Set(
      cpeParts ? tokenize(cpeParts.product) : tokenize(product.normalizedName),
    );
    const recallWords = new Set([
      ...tokenize(product.normalizedName),
      ...(product.normalizedVendor ? tokenize(product.normalizedVendor) : []),
      ...(cpeParts ? [...tokenize(cpeParts.vendor), ...tokenize(cpeParts.product)] : []),
    ]);

    const lineVersion = VERSION_LINE_NAME.exec(product.normalizedName);
    if (lineVersion) {
      const order = Number(lineVersion[1]) * 1000 + Number(lineVersion[2]);
      if (!line || order > line.order) line = { id: product.id, order };
    }

    // Linux packages stay out of the word match: their names are mostly version numbers.
    for (const word of LINUX_PACKAGE.test(product.normalizedName) ? [] : recallWords) {
      const productIds = wordIndex.get(word) ?? new Set<string>();
      productIds.add(product.id);
      wordIndex.set(word, productIds);
    }

    meta.set(product.id, {
      cpe: product.cpe,
      cpeVendor: cpeParts?.vendor ?? null,
      cpeProduct: cpeParts?.product ?? null,
      catalogVendor: product.normalizedVendor,
      productTokens,
      allWords: recallWords,
    });
  }

  return { byExactName, byVendorProduct, wordIndex, versionLineId: line?.id ?? null, meta };
}

export type ResolutionConfidence = 'curated' | 'exact' | 'fuzzy' | 'none';
export type ResolutionVia = 'dictionary' | 'catalog_exact' | 'version_line' | 'token' | 'unmatched';

export interface Resolution {
  productId: string | null;
  cpe: string | null;
  confidence: ResolutionConfidence;
  matchedVia: ResolutionVia;
  tokensMatched: number;
}

export const NONE: Resolution = Object.freeze({
  productId: null,
  cpe: null,
  confidence: 'none',
  matchedVia: 'unmatched',
  tokensMatched: 0,
});

export function resolve(
  displayName: string,
  vendor: string | null,
  index: CatalogIndex,
  curated: Map<string, CuratedEntry>,
): Resolution {
  const normName = normalizeDisplayName(displayName);

  if (vendor && NAMES_WITHOUT_PRODUCT.get(canonicalVendor(vendor))?.has(normName)) return NONE;

  const nameWords = tokenize(normName);
  if (
    nameWords.includes(VERSION_LINE_PRODUCT.toLowerCase()) &&
    nameWords.every((w) => VERSION_LINE_WORDS.has(w) || VERSION_WORD.test(w)) &&
    vendorAgrees(vendor, 'microsoft')
  ) {
    if (!index.versionLineId) return NONE;
    return {
      productId: index.versionLineId,
      cpe: null,
      confidence: 'exact',
      matchedVia: 'version_line',
      tokensMatched: 0,
    };
  }

  // Layer A.1 - curated translation dictionary.
  const curatedHit = curated.get(normName);
  if (curatedHit && (!vendor || vendorAgrees(vendor, curatedHit.vendor))) {
    const key = `${curatedHit.vendor}:${curatedHit.product}`;
    const productId =
      (curatedHit.catalogName
        ? index.byExactName.get(normalizeDisplayName(curatedHit.catalogName))
        : index.byVendorProduct.get(key)) ?? null;
    if (!productId) {
      return {
        productId: null,
        cpe: null,
        confidence: 'none',
        matchedVia: 'dictionary',
        tokensMatched: 0,
      };
    }
    // productId is guaranteed non-null here (the !productId case returned above).
    return {
      productId,
      cpe: index.meta.get(productId)?.cpe ?? null,
      confidence: 'curated',
      matchedVia: 'dictionary',
      tokensMatched: 0,
    };
  }

  // Layer A.2 - exact catalog normalized-name match.
  const exact = index.byExactName.get(normName);
  if (exact) {
    return {
      productId: exact,
      cpe: index.meta.get(exact)?.cpe ?? null,
      confidence: 'exact',
      matchedVia: 'catalog_exact',
      tokensMatched: 0,
    };
  }

  // Layer B - token inverted-index over catalog + hard guardrails.
  const queryWords = new Set(nameWords);
  if (queryWords.size === 0) return NONE;

  const candidates = new Set<string>();
  for (const word of queryWords) {
    for (const id of index.wordIndex.get(word) ?? []) {
      candidates.add(id);
    }
  }

  let best: { id: string; score: number } | null = null;
  let runnerUp = 0;
  for (const id of candidates) {
    const m = index.meta.get(id);
    const candVendor = m?.cpeVendor ?? m?.catalogVendor ?? null;
    if (!m || !vendorAgrees(vendor, candVendor)) continue;

    let score = 0;
    let sharesWord = false;
    for (const word of queryWords) {
      if (STOPWORDS.has(word)) continue;
      if (!m.productTokens.has(word)) continue;
      score += 1;
      if (!VERSION_WORD.test(word)) sharesWord = true;
    }
    if (!sharesWord) continue; // digits alone never decide (#15623)

    if (score < MIN_DISTINCTIVE_TOKENS) continue;
    if (!best || score > best.score) {
      runnerUp = best ? best.score : 0;
      best = { id, score };
    } else if (score > runnerUp) {
      runnerUp = score;
    }
  }

  if (!best) return NONE;
  if (best.score <= runnerUp) return NONE;

  const m = index.meta.get(best.id);
  if (!m) return NONE;
  if (m.cpe && !isWellFormedCpe(m.cpe)) return NONE;
  // Checked on the winner only, so a rejected candidate never lets a weaker one win.
  if (!sharesEnoughWords(queryWords, m.productTokens, m.cpeVendor ?? m.catalogVendor)) return NONE;
  if (hasForeignWord(queryWords, m.allWords)) return NONE;
  return {
    productId: best.id,
    cpe: m.cpe,
    confidence: 'fuzzy',
    matchedVia: 'token',
    tokensMatched: best.score,
  };
}

/**
 * Store apps (#15369) by lowercase package name, with the name of their MSRC product.
 * By name and not by CPE, because several MSRC products can share one CPE.
 *
 * Add an app only when its package version counts like MSRC's fixed version and one
 * product covers it on every Windows version. Left out for that reason: Teams, Microsoft
 * 365 Copilot, Power Automate, Snipping Tool, Windows Terminal, and the HEIF, HEVC, Raw
 * and Web Media extensions.
 */
const STORE_APPS = new Map(storeAppsJson.map((app) => [app.package.toLowerCase(), app]));

export const STORE_APP_PACKAGES: readonly string[] = [...STORE_APPS.keys()];

/**
 * The product of a package in the Store dictionary, or undefined for any other name.
 * Such a package matches its own product or nothing, never a product with similar words.
 */
export function resolveStoreApp(lookupName: string, vendor: string | null, index: CatalogIndex): Resolution | undefined {
  const app = STORE_APPS.get(lookupName);
  if (!app) return undefined;
  if (vendor && !vendorAgrees(vendor, app.vendor)) return NONE;
  const productId = index.byExactName.get(normalizeDisplayName(app.product));
  const product = productId ? index.meta.get(productId) : undefined;
  if (!productId || !product || !vendorAgrees(product.catalogVendor, app.vendor)) return { ...NONE, matchedVia: 'dictionary' };
  return { productId, cpe: product.cpe, confidence: 'curated', matchedVia: 'dictionary', tokensMatched: 0 };
}
