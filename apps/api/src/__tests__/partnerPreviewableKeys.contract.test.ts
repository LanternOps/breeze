/**
 * CONTRACT TEST: a partner-previewable key has only tenant-aware checks.
 *
 * Preview features per partner let a platform administrator switch a hidden key on for one
 * partner. A key may join PARTNER_PREVIEWABLE_FEATURE_KEYS (`@breeze/shared` featureMaturity.ts)
 * only once every place that decides it resolves the caller's partner. A check that still reads
 * the server-wide preview list (BREEZE_PREVIEW_FEATURES) would leave the feature off for the
 * granted partner on that path, or, worse, half on.
 *
 * How it works:
 *   1. Scan every non-test `.ts`, `.tsx` and `.astro` file under `apps/api/src`, `ee/<pkg>/src`
 *      and `apps/web/src` for calls to the server-wide helpers (SERVER_WIDE_HELPERS), from the
 *      TypeScript AST (comments and strings do not count; renamed imports do). `.astro` files
 *      are parsed through their frontmatter; the template is matched by pattern.
 *   2. Every such file is classified in SERVER_WIDE_CALL_SITES, and every classified file still
 *      calls one. A site classified with a literal key list must list every literal key it
 *      passes and pass no computed key (computed keys need `'all'` or a function).
 *   3. No previewable key is decided by a `serverWideOnly` site. `'all'` decides every hidden
 *      key: with the list empty it passes, and the first listed key fails it until the site is
 *      made tenant-aware and reclassified. That is intended.
 *   4. A `tenantAware` site imports the preview resolver (`services/partnerFeaturePreviews`).
 *   5. Phase 1: a previewable key owns no AI tools, AI tool exceptions, workers, event
 *      subscribers or prompt phrases, and tags no docs page. Those surfaces read the
 *      server-wide list with no caller in hand.
 *
 * The rules are pure functions of `(sites, previewable)`; the fixture tests at the end run them
 * with synthetic inputs, which keeps them from being vacuous while the real list is empty.
 *
 * Plain unit test: no database. Files are read from disk, modules are imported for their maps.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, posix, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import {
  HIDDEN_FEATURE_KEYS,
  PARTNER_PREVIEWABLE_FEATURE_KEYS,
  isHiddenFeatureKey,
  type HiddenFeatureKey,
} from '@breeze/shared';
import { AI_TOOL_FEATURE, HIDDEN_FEATURE_OWNERSHIP, type HiddenFeatureOwnership } from '@breeze/shared/featureOwnership';
import docsIndex from '../data/docsIndex.json';
import { DR_STEP_FEATURE } from '../services/drStepFeature';
import { WORKER_REGISTRY } from '../services/workerRegistry';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');

/** Helpers that answer from the server-wide preview list only. */
const SERVER_WIDE_HELPERS = [
  'isFeatureVisible',
  'assertFeatureVisible',
  'previewedFeatureKeys',
  'featureMaturityGateKey',
  'isFeatureVisibleOnServer',
] as const;

/** Where the helpers are defined; not call sites. */
const DEFINITION_FILES: ReadonlySet<string> = new Set([
  'apps/api/src/services/featureMaturity.ts',
  'apps/web/src/lib/featureMaturity.server.ts',
]);

/** The preview resolver, repo path without extension. A tenant-aware site must import it. */
const PREVIEW_RESOLVER = 'apps/api/src/services/partnerFeaturePreviews';

/** The one file allowed to stay env-only by design (D6: unauthenticated `GET /config`). */
const ENV_ONLY_FILE = 'apps/api/src/routes/config.ts';

type Site =
  | { serverWideOnly: readonly HiddenFeatureKey[] | 'all' | (() => readonly HiddenFeatureKey[]) }
  | { tenantAware: string } // the file must also import '…/services/partnerFeaturePreviews'
  | { envOnlyByDesign: string }; // routes/config.ts only (D6)

/**
 * Hidden keys the remote viewer reads from the connect exchange's `previewFeatures` list: every
 * hidden key named as a string literal in a non-test `apps/viewer/src` file. The exchange
 * (routes/desktopWs.ts) sends the whole server-wide list, but only the viewer consumes it, so a
 * key the viewer never names is decided nowhere through that list.
 */
function viewerReadKeys(): HiddenFeatureKey[] {
  const root = resolve(REPO_ROOT, 'apps/viewer/src');
  const found = new Set<HiddenFeatureKey>();
  for (const rel of readdirSync(root, { recursive: true }) as string[]) {
    const repoPath = posix.join('apps/viewer/src', rel.split(sep).join('/'));
    if (!/\.(ts|tsx)$/.test(repoPath) || repoPath.endsWith('.d.ts') || isTestFile(repoPath)) continue;
    const text = readFileSync(resolve(REPO_ROOT, repoPath), 'utf8');
    for (const key of HIDDEN_FEATURE_KEYS) if (new RegExp(`['"\`]${key}['"\`]`).test(text)) found.add(key);
  }
  return HIDDEN_FEATURE_KEYS.filter((key) => found.has(key));
}

/** Hidden keys that tag a docs page in `apps/api/src/data/docsIndex.json` (search_documentation). */
function docsTaggedKeys(): HiddenFeatureKey[] {
  const tags = (docsIndex as Array<{ feature?: unknown }>).map((page) => page.feature).filter(isHiddenFeatureKey);
  return [...new Set(tags)];
}

/**
 * Every non-test file that calls a server-wide helper, and what it decides. Later waves edit
 * entries here only: making a site tenant-aware moves it from `serverWideOnly` to `tenantAware`.
 */
const SERVER_WIDE_CALL_SITES: Record<string, Site> = {
  'apps/api/src/middleware/requireFeature.ts': {
    tenantAware: 'Server-wide keys pass first; a partner-previewable key is decided from the caller\'s partner (auth context, or the quiet token read before authentication).',
  },
  // Viewer connect exchange sends the whole server-wide list; the viewer acts only on the keys it names.
  'apps/api/src/routes/desktopWs.ts': { serverWideOnly: viewerReadKeys },
  'apps/api/src/routes/config.ts': {
    envOnlyByDesign: 'GET /config is unauthenticated and answers the server-wide list only (D6).',
  },
  'apps/api/src/services/partnerFeaturePreviews.ts': {
    tenantAware: 'The resolver: server-wide keys plus the partner\'s grants that are hidden and previewable.',
  },
  'apps/api/src/routes/admin/previewFeatures.ts': {
    tenantAware: 'Platform-admin view: reports the server-wide list beside each partner\'s stored grants; decides no access.',
  },
  // Tool surfaces and their cache key read the server-wide list for every tool a hidden feature owns.
  'apps/api/src/services/aiToolEnvGates.ts': { serverWideOnly: () => [...new Set(AI_TOOL_FEATURE.values())] },
  'apps/api/src/services/drStepFeature.ts': { serverWideOnly: () => Object.values(DR_STEP_FEATURE) as HiddenFeatureKey[] },
  'apps/api/src/services/drExecutionService.ts': { serverWideOnly: () => Object.values(DR_STEP_FEATURE) as HiddenFeatureKey[] },
  'apps/api/src/services/aiToolsDocs.ts': { serverWideOnly: docsTaggedKeys },
  'apps/api/src/jobs/c2cBackupWorker.ts': { serverWideOnly: ['c2c_backup'] },
  'apps/api/src/routes/backup/vmrestore.ts': { serverWideOnly: ['backup_vm_restore_new'] },
  'apps/api/src/routes/configurationPolicies/hpCmslGate.ts': { serverWideOnly: ['hp_warranty_collection'] },
  'apps/api/src/services/aiToolsBackupVm.ts': { serverWideOnly: ['backup_vm_restore_new'] },
  'apps/api/src/services/c2cJobCreation.ts': { serverWideOnly: ['c2c_backup'] },
  'apps/api/src/services/postureEvidence.ts': { serverWideOnly: ['c2c_backup'] },
  'apps/web/src/pages/c2c/index.astro': { serverWideOnly: ['c2c_backup'] },
  'apps/web/src/pages/devices/compare.astro': { serverWideOnly: ['device_compare'] },
};

// ---------------------------------------------------------------------------
// Scan
// ---------------------------------------------------------------------------

interface CallSiteScan {
  /** Helper names called (after resolving renamed imports). */
  readonly helpers: Set<string>;
  /** String-literal keys passed as the first argument. */
  readonly literalKeys: Set<string>;
  /** True when some call passes a computed first argument. */
  readonly computedKey: boolean;
}

function isTestFile(repoPath: string): boolean {
  return /\.(test|spec)\.tsx?$/.test(repoPath) || repoPath.split('/').includes('__tests__');
}

function scanRoots(): string[] {
  const roots = ['apps/api/src', 'apps/web/src'];
  const ee = resolve(REPO_ROOT, 'ee');
  if (existsSync(ee)) {
    for (const entry of readdirSync(ee, { withFileTypes: true })) {
      if (entry.isDirectory() && existsSync(resolve(ee, entry.name, 'src'))) roots.push(`ee/${entry.name}/src`);
    }
  }
  return roots;
}

function sourceFiles(): string[] {
  const out: string[] = [];
  for (const root of scanRoots()) {
    const abs = resolve(REPO_ROOT, root);
    for (const rel of readdirSync(abs, { recursive: true }) as string[]) {
      const repoPath = posix.join(root, rel.split(sep).join('/'));
      if (!/\.(ts|tsx|astro)$/.test(repoPath) || repoPath.endsWith('.d.ts')) continue;
      if (repoPath.split('/').includes('node_modules') || isTestFile(repoPath)) continue;
      out.push(repoPath);
    }
  }
  return out.sort();
}

/** Scans TypeScript source: calls by name, by property (`mod.isFeatureVisible(`) and through renamed imports. */
function scanTypeScript(fileName: string, text: string, kind: ts.ScriptKind, into: CallSiteScan): void {
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, kind);
  const localToHelper = new Map<string, string>(SERVER_WIDE_HELPERS.map((h) => [h, h]));
  const collectImports = (node: ts.Node): void => {
    if (ts.isImportSpecifier(node) && node.propertyName && localToHelper.has(node.propertyName.text)) {
      localToHelper.set(node.name.text, node.propertyName.text);
    }
    ts.forEachChild(node, collectImports);
  };
  collectImports(source);
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const name = ts.isIdentifier(callee)
        ? localToHelper.get(callee.text)
        : ts.isPropertyAccessExpression(callee) && localToHelper.has(callee.name.text) ? callee.name.text : undefined;
      if (name && (SERVER_WIDE_HELPERS as readonly string[]).includes(name)) {
        into.helpers.add(name);
        const arg = node.arguments[0];
        if (arg && ts.isStringLiteralLike(arg)) into.literalKeys.add(arg.text);
        else if (arg) (into as { computedKey: boolean }).computedKey = true;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
}

const HELPER_CALL_IN_TEMPLATE = new RegExp(`\\b(${SERVER_WIDE_HELPERS.join('|')})\\(\\s*(?:(['"\`])([^'"\`]*)\\2)?`, 'g');

/** Scans a file's text; null when it calls no server-wide helper. */
function scanFile(repoPath: string, text: string): CallSiteScan | null {
  if (!SERVER_WIDE_HELPERS.some((h) => text.includes(h))) return null;
  const scan: CallSiteScan = { helpers: new Set(), literalKeys: new Set(), computedKey: false };
  if (repoPath.endsWith('.astro')) {
    const fence = /^---\s*$/m;
    const open = text.match(fence);
    let template = text;
    if (open && open.index !== undefined && text.slice(0, open.index).trim() === '') {
      const afterOpen = open.index + open[0].length;
      const close = text.slice(afterOpen).match(fence);
      if (close && close.index !== undefined) {
        scanTypeScript(repoPath, text.slice(afterOpen, afterOpen + close.index), ts.ScriptKind.TS, scan);
        template = text.slice(afterOpen + close.index + close[0].length);
      }
    }
    for (const match of template.replace(/<!--[\s\S]*?-->/g, '').matchAll(HELPER_CALL_IN_TEMPLATE)) {
      scan.helpers.add(match[1]!);
      if (match[3] !== undefined) scan.literalKeys.add(match[3]);
    }
  } else {
    scanTypeScript(repoPath, text, repoPath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS, scan);
  }
  return scan.helpers.size > 0 ? scan : null;
}

function scanRepo(): Map<string, CallSiteScan> {
  const found = new Map<string, CallSiteScan>();
  for (const repoPath of sourceFiles()) {
    if (DEFINITION_FILES.has(repoPath)) continue;
    const scan = scanFile(repoPath, readFileSync(resolve(REPO_ROOT, repoPath), 'utf8'));
    if (scan) found.set(repoPath, scan);
  }
  return found;
}

// ---------------------------------------------------------------------------
// Rules (pure: the fixture tests call them with synthetic inputs)
// ---------------------------------------------------------------------------

function decidedKeys(site: Site): readonly HiddenFeatureKey[] {
  if (!('serverWideOnly' in site)) return [];
  const decides = site.serverWideOnly;
  if (decides === 'all') return HIDDEN_FEATURE_KEYS;
  return typeof decides === 'function' ? decides() : decides;
}

/** Rule 2: the map and the scan agree, and literal-list sites list what they pass. */
function classificationViolations(
  sites: Readonly<Record<string, Site>>,
  found: ReadonlyMap<string, CallSiteScan>,
  exists: (repoPath: string) => boolean,
): string[] {
  const out: string[] = [];
  for (const path of found.keys()) {
    if (!(path in sites)) out.push(`${path}: calls a server-wide helper but is not in SERVER_WIDE_CALL_SITES`);
  }
  for (const [path, site] of Object.entries(sites)) {
    if (!exists(path)) {
      out.push(`${path}: classified but the file does not exist (renamed or deleted?)`);
      continue;
    }
    const scan = found.get(path);
    if (!scan) {
      out.push(`${path}: classified but calls no server-wide helper; remove the entry`);
      continue;
    }
    if ('envOnlyByDesign' in site && path !== ENV_ONLY_FILE) {
      out.push(`${path}: envOnlyByDesign is reserved for ${ENV_ONLY_FILE}`);
    }
    if ('serverWideOnly' in site && Array.isArray(site.serverWideOnly)) {
      const listed = new Set<string>(site.serverWideOnly);
      for (const key of scan.literalKeys) {
        if (!listed.has(key)) out.push(`${path}: passes '${key}' but its serverWideOnly list does not name it`);
      }
      if (scan.computedKey) out.push(`${path}: passes a computed key; classify it 'all' or with a function over its source of keys`);
    }
  }
  return out.sort();
}

/** Rule 3: no previewable key is decided by a serverWideOnly site. */
function serverWideViolations(sites: Readonly<Record<string, Site>>, previewable: readonly HiddenFeatureKey[]): string[] {
  const out: string[] = [];
  for (const [path, site] of Object.entries(sites)) {
    const decided = new Set(decidedKeys(site));
    for (const key of previewable) {
      if (decided.has(key)) out.push(`${path}: decides partner-previewable '${key}' from the server-wide list only`);
    }
  }
  return out.sort();
}

/** Module specifiers a file imports (static, dynamic, re-export, require). */
function importSpecifiers(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/\bfrom\s*['"]([^'"]+)['"]/g)) out.push(m[1]!);
  for (const m of text.matchAll(/\b(?:import|require)\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) out.push(m[1]!);
  for (const m of text.matchAll(/^\s*import\s*['"]([^'"]+)['"]/gm)) out.push(m[1]!);
  return out;
}

/** Rule 4: every tenantAware site imports the preview resolver (the resolver itself excepted). */
function tenantAwareViolations(
  sites: Readonly<Record<string, Site>>,
  exists: (repoPath: string) => boolean,
  read: (repoPath: string) => string,
): string[] {
  const out: string[] = [];
  for (const [path, site] of Object.entries(sites)) {
    if (!('tenantAware' in site) || !exists(path)) continue;
    if (path.replace(/\.tsx?$/, '') === PREVIEW_RESOLVER) continue;
    const imports = importSpecifiers(read(path)).some((spec) => {
      if (!spec.startsWith('.')) return false;
      const target = posix.normalize(posix.join(posix.dirname(path), spec)).replace(/\.(ts|tsx|js)$/, '');
      return target === PREVIEW_RESOLVER;
    });
    if (!imports) out.push(`${path}: classified tenantAware but does not import the preview resolver (services/partnerFeaturePreviews)`);
  }
  return out.sort();
}

interface OwnedSurfaces {
  readonly manifests: readonly HiddenFeatureOwnership[];
  readonly docsTagged: readonly string[];
  readonly workerNames: readonly string[];
}

/**
 * Rule 5 (phase 1): a previewable key owns no AI tools, AI tool exceptions, workers, event
 * subscribers or prompt phrases, and tags no docs page. Workers are checked both as declared and
 * outward through `workerPattern` against WORKER_REGISTRY; subscribers as declared. Outward AI tool
 * claims for enforced manifests are already pinned by aiToolFeatureMaturity.contract.test.ts.
 */
function ownershipViolations(previewable: readonly HiddenFeatureKey[], owned: OwnedSurfaces): string[] {
  const out: string[] = [];
  for (const key of previewable) {
    const manifest = owned.manifests.find((m) => m.key === key);
    if (!manifest) {
      out.push(`${key}: no ownership manifest`);
      continue;
    }
    for (const tool of manifest.aiTools) out.push(`${key}: owns AI tool ${tool}`);
    for (const tool of Object.keys(manifest.aiToolExceptions ?? {})) out.push(`${key}: lists AI tool exception ${tool}`);
    for (const worker of manifest.workers) out.push(`${key}: owns worker ${worker.name}`);
    const pattern = manifest.workerPattern;
    if (pattern) {
      for (const name of owned.workerNames) if (pattern.test(name)) out.push(`${key}: workerPattern matches registered worker ${name}`);
    }
    for (const subscriber of manifest.eventSubscribers) out.push(`${key}: owns event subscriber ${subscriber.id}`);
    for (const phrase of manifest.promptPhrases) out.push(`${key}: owns prompt phrase "${phrase}"`);
    if (owned.docsTagged.includes(key)) out.push(`${key}: tags a docs page in docsIndex.json`);
  }
  return out.sort();
}

// ---------------------------------------------------------------------------
// Real inputs
// ---------------------------------------------------------------------------

const exists = (repoPath: string) => existsSync(resolve(REPO_ROOT, repoPath));
const read = (repoPath: string) => readFileSync(resolve(REPO_ROOT, repoPath), 'utf8');
const realOwned: OwnedSurfaces = {
  manifests: Object.values(HIDDEN_FEATURE_OWNERSHIP),
  docsTagged: docsTaggedKeys(),
  workerNames: WORKER_REGISTRY.map((w) => w.name),
};

describe('partner-previewable keys have only tenant-aware checks', () => {
  it('the viewer key scan finds the display picker key (guards against a scan that finds nothing)', () => {
    expect(viewerReadKeys()).toContain('remote_multi_monitor');
  });

  it('every file that calls a server-wide maturity helper is classified, and every classified file still calls one', () => {
    const found = scanRepo();
    // The scan reaches the known API and web sites (guards against a scan that silently finds nothing).
    expect(found.has('apps/api/src/middleware/requireFeature.ts')).toBe(true);
    expect(found.has('apps/web/src/pages/devices/compare.astro')).toBe(true);
    expect(
      classificationViolations(SERVER_WIDE_CALL_SITES, found, exists),
      'Classify each file in SERVER_WIDE_CALL_SITES (serverWideOnly with the keys it decides, tenantAware, or envOnlyByDesign for routes/config.ts).',
    ).toEqual([]);
  });

  it('no partner-previewable key is decided by a serverWideOnly site', () => {
    expect(
      serverWideViolations(SERVER_WIDE_CALL_SITES, PARTNER_PREVIEWABLE_FEATURE_KEYS),
      'Make the site resolve the caller\'s partner (services/partnerFeaturePreviews) and reclassify it tenantAware before listing the key.',
    ).toEqual([]);
  });

  it('every tenantAware site imports the preview resolver', () => {
    expect(tenantAwareViolations(SERVER_WIDE_CALL_SITES, exists, read)).toEqual([]);
  });

  it('a partner-previewable key owns no AI tools, AI tool exceptions, workers, event subscribers or prompt phrases, and tags no docs page', () => {
    expect(ownershipViolations(PARTNER_PREVIEWABLE_FEATURE_KEYS, realOwned)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Fixtures: the rules bite with synthetic inputs (the real previewable list may be empty).
// ---------------------------------------------------------------------------

describe('fixtures: the rules are not vacuous', () => {
  it('the check fails a synthetic previewable key that a serverWideOnly site decides', () => {
    const sites: Record<string, Site> = {
      'x/all.ts': { serverWideOnly: 'all' },
      'x/literal.ts': { serverWideOnly: ['asset_circuits'] },
      'x/function.ts': { serverWideOnly: () => ['c2c_backup'] },
      'x/resolver.ts': { tenantAware: 'fixture' },
      'x/config.ts': { envOnlyByDesign: 'fixture' },
    };
    expect(serverWideViolations(sites, ['asset_circuits'])).toEqual([
      "x/all.ts: decides partner-previewable 'asset_circuits' from the server-wide list only",
      "x/literal.ts: decides partner-previewable 'asset_circuits' from the server-wide list only",
    ]);
    expect(serverWideViolations(sites, ['c2c_backup'])).toEqual([
      "x/all.ts: decides partner-previewable 'c2c_backup' from the server-wide list only",
      "x/function.ts: decides partner-previewable 'c2c_backup' from the server-wide list only",
    ]);
    expect(serverWideViolations(sites, [])).toEqual([]);
    // Against the real map: the viewer exchange still decides the display picker key, and the
    // Cloud Backup sites still decide theirs, from the server-wide list only.
    expect(serverWideViolations(SERVER_WIDE_CALL_SITES, ['remote_multi_monitor'])).toContain(
      "apps/api/src/routes/desktopWs.ts: decides partner-previewable 'remote_multi_monitor' from the server-wide list only",
    );
    expect(serverWideViolations(SERVER_WIDE_CALL_SITES, ['c2c_backup'])).toContain(
      "apps/api/src/jobs/c2cBackupWorker.ts: decides partner-previewable 'c2c_backup' from the server-wide list only",
    );
  });

  it('the classification check reports unclassified, stale and under-listed sites', () => {
    const scan = (keys: string[], computedKey = false): CallSiteScan => ({
      helpers: new Set(['isFeatureVisible']), literalKeys: new Set(keys), computedKey,
    });
    const found = new Map<string, CallSiteScan>([
      ['x/unclassified.ts', scan(['c2c_backup'])],
      ['x/underlisted.ts', scan(['c2c_backup', 'asset_circuits'])],
      ['x/computed.ts', scan([], true)],
      ['x/env.ts', scan([])],
    ]);
    const sites: Record<string, Site> = {
      'x/underlisted.ts': { serverWideOnly: ['c2c_backup'] },
      'x/computed.ts': { serverWideOnly: ['c2c_backup'] },
      'x/env.ts': { envOnlyByDesign: 'fixture' },
      'x/nocall.ts': { serverWideOnly: 'all' },
      'x/gone.ts': { serverWideOnly: 'all' },
    };
    const fixtureExists = (p: string) => p !== 'x/gone.ts';
    expect(classificationViolations(sites, found, fixtureExists)).toEqual([
      "x/computed.ts: passes a computed key; classify it 'all' or with a function over its source of keys",
      `x/env.ts: envOnlyByDesign is reserved for ${ENV_ONLY_FILE}`,
      'x/gone.ts: classified but the file does not exist (renamed or deleted?)',
      'x/nocall.ts: classified but calls no server-wide helper; remove the entry',
      'x/unclassified.ts: calls a server-wide helper but is not in SERVER_WIDE_CALL_SITES',
      "x/underlisted.ts: passes 'asset_circuits' but its serverWideOnly list does not name it",
    ]);
  });

  it('the scan sees renamed imports, property calls and astro templates, and skips comments', () => {
    const tsScan = scanFile('x/a.ts', [
      "import { isFeatureVisible as visible } from './featureMaturity';",
      "// isFeatureVisible('session_recording') in a comment does not count",
      "if (!visible('asset_circuits')) return;",
      'maturity.assertFeatureVisible(key);',
    ].join('\n'));
    expect(tsScan && [...tsScan.helpers].sort()).toEqual(['assertFeatureVisible', 'isFeatureVisible']);
    expect(tsScan && [...tsScan.literalKeys]).toEqual(['asset_circuits']);
    expect(tsScan?.computedKey).toBe(true);
    const astro = scanFile('x/p.astro', "---\nconst a = 1;\n---\n<div>{isFeatureVisibleOnServer('device_compare') && <p/>}</div>\n");
    expect(astro && [...astro.literalKeys]).toEqual(['device_compare']);
    expect(scanFile('x/b.ts', '// previewedFeatureKeys() only in a comment\n')).toBeNull();
  });

  it('the tenantAware check fails a site that does not import the preview resolver', () => {
    const files: Record<string, string> = {
      'apps/api/src/routes/good.ts': "import { previewKeysForPartner } from '../services/partnerFeaturePreviews';",
      'apps/api/src/services/goodSibling.ts': "import { previewKeysForPartner } from './partnerFeaturePreviews.js';",
      'apps/api/src/routes/bad.ts': "import { isFeatureVisible } from '../services/featureMaturity';",
      'apps/api/src/services/partnerFeaturePreviews.ts': "import { previewedFeatureKeys } from './featureMaturity';",
    };
    const sites: Record<string, Site> = Object.fromEntries(Object.keys(files).map((p) => [p, { tenantAware: 'fixture' }]));
    expect(tenantAwareViolations(sites, (p) => p in files, (p) => files[p]!)).toEqual([
      'apps/api/src/routes/bad.ts: classified tenantAware but does not import the preview resolver (services/partnerFeaturePreviews)',
    ]);
  });

  it('the ownership check fails a synthetic previewable key that owns tools, phrases and a docs page', () => {
    const found = ownershipViolations(['c2c_backup'], realOwned);
    expect(found.some((v) => v.startsWith('c2c_backup: owns AI tool '))).toBe(true);
    expect(found).toContain('c2c_backup: owns prompt phrase "cloud-to-cloud backup"');
    expect(found).toContain('c2c_backup: tags a docs page in docsIndex.json');
    const withWorker: HiddenFeatureOwnership = {
      ...HIDDEN_FEATURE_OWNERSHIP.asset_circuits,
      workers: [{ name: 'circuit-poll', module: 'x/worker.ts' }],
      eventSubscribers: [{ id: 'circuit-sub', module: 'x/sub.ts' }],
      workerPattern: /^circuit/,
      aiToolExceptions: { manage_circuits: 'fixture' },
    };
    expect(ownershipViolations(['asset_circuits'], { ...realOwned, manifests: [withWorker], workerNames: ['circuit-poll'] })).toEqual([
      'asset_circuits: lists AI tool exception manage_circuits',
      'asset_circuits: owns event subscriber circuit-sub',
      'asset_circuits: owns worker circuit-poll',
      'asset_circuits: workerPattern matches registered worker circuit-poll',
    ]);
  });
});
