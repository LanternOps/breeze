/**
 * Contract: feature maturity registry, web side.
 *
 * Enumerates outward from the web's surfaces (nav entries, settings cards,
 * Partner Settings tabs, palette quick actions, Astro pages, API call sites)
 * against the per-hidden-feature ownership manifests in
 * `@breeze/shared/featureOwnership`, so a surface a hidden feature owns cannot
 * ship ungated. Only manifests marked `enforced` are checked; each change that
 * hides a feature fills its manifest and flips `enforced`.
 *
 * It also pins the Beta nav placements and the Beta label's locale keys.
 */
import { describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import * as shared from '@breeze/shared';
import {
  DOCS_ONLY_FEATURE_KEYS,
  FEATURE_MATURITY,
  HIDDEN_FEATURE_KEYS,
  isFeatureKey,
  type HiddenFeatureKey,
} from '@breeze/shared';
import { HIDDEN_FEATURE_OWNERSHIP, type HiddenFeatureOwnership } from '@breeze/shared/featureOwnership';
import * as directRegistry from '../../../../../packages/shared/src/featureMaturity';
import { EXTENSION_NAV_FEATURE, navSections, topLevelNav } from '../../components/layout/Sidebar';
import { SETTINGS_CATALOG } from '../settingsCatalog';
import { ALL_TABS } from '../../components/settings/partnerSettings/tabRegistry';
import { QUICK_ACTIONS } from '../../components/layout/CommandPalette';
import { ENABLE_EDR_INTEGRATIONS } from '../featureFlags';

const WEB_SRC = resolve(dirname(fileURLToPath(import.meta.url)), '../..'); // apps/web/src
// Manifest `webComponents` entries are relative to the web app root (apps/web).
const WEB_ROOT = resolve(WEB_SRC, '..');
const LOCALES = ['en', 'de-DE', 'es-419', 'fr-CA', 'fr-FR', 'it-IT', 'pt-BR', 'tr-TR'];

const ENFORCED: readonly HiddenFeatureOwnership[] = Object.values(HIDDEN_FEATURE_OWNERSHIP).filter((m) => m.enforced);

// ── path matching ─────────────────────────────────────────────────────────────

function segments(path: string): string[] {
  return (path.split(/[?#]/, 1)[0] ?? '').split('/').filter(Boolean);
}

/** `path` equals `pattern` or lies below it. A `:name` pattern segment matches any one segment. */
function underPattern(path: string, pattern: string): boolean {
  const p = segments(path);
  const q = segments(pattern);
  if (q.length === 0 || p.length < q.length) return false;
  return q.every((part, i) => part.startsWith(':') || part === p[i]);
}

const stripApiPrefix = (route: string) => route.replace(/^\/api\/v1(?=\/|$)/, '') || '/';

// ── API call sites (fetchWithAuth request arguments, not bare strings) ────────

interface ScanCtx {
  sf: ts.SourceFile;
  /** Real path of the file, for resolving imported constants; undefined for inline sources. */
  fileName?: string;
}

const MAX_DEPTH = 4;
const MAX_ALTERNATIVES = 32;

function sourceFor(fileName: string): ts.SourceFile | undefined {
  if (!existsSync(fileName)) return undefined;
  return ts.createSourceFile(fileName, readFileSync(fileName, 'utf-8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
}

/** Resolve an import specifier to a file: relative paths and the `@/` alias only (bounded on purpose). */
function resolveImport(specifier: string, fromFile: string): string | undefined {
  let base: string;
  if (specifier.startsWith('./') || specifier.startsWith('../')) base = resolve(dirname(fromFile), specifier);
  else if (specifier.startsWith('@/')) base = join(WEB_SRC, specifier.slice(2));
  else return undefined;
  return ['', '.ts', '.tsx', '/index.ts', '/index.tsx']
    .map((ext) => base + ext)
    .find((candidate) => existsSync(candidate) && statSync(candidate).isFile());
}

/** String values of a `const <name> = …` declared in this file, or imported by name from a local module. */
function identifierStrings(name: string, ctx: ScanCtx, depth: number): string[] {
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name && node.initializer) {
      found.push(...pathsOf(node.initializer, ctx, depth + 1));
    }
    ts.forEachChild(node, visit);
  };
  visit(ctx.sf);
  if (found.length > 0 || !ctx.fileName) return found;
  for (const stmt of ctx.sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
    const bindings = stmt.importClause?.namedBindings;
    if (!bindings || !ts.isNamedImports(bindings)) continue;
    const el = bindings.elements.find((e) => e.name.text === name);
    if (!el) continue;
    const target = resolveImport(stmt.moduleSpecifier.text, ctx.fileName);
    const sf = target ? sourceFor(target) : undefined;
    if (!sf) return [];
    return identifierStrings((el.propertyName ?? el.name).text, { sf, fileName: target }, depth + 1);
  }
  return [];
}

/**
 * The literal paths an expression can evaluate to: string and template literals, ternaries, and
 * identifiers bound to such values (same file, or a named import from a local module). A template
 * span that resolves is inlined; one that does not becomes `:p`. Not a general evaluator.
 */
function pathsOf(expr: ts.Expression, ctx: ScanCtx, depth = 0): string[] {
  if (depth > MAX_DEPTH) return [];
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) return [expr.text];
  if (ts.isParenthesizedExpression(expr)) return pathsOf(expr.expression, ctx, depth + 1);
  if (ts.isConditionalExpression(expr)) {
    return [...pathsOf(expr.whenTrue, ctx, depth + 1), ...pathsOf(expr.whenFalse, ctx, depth + 1)];
  }
  if (ts.isIdentifier(expr)) return identifierStrings(expr.text, ctx, depth);
  if (ts.isTemplateExpression(expr)) {
    let acc = [expr.head.text];
    for (const span of expr.templateSpans) {
      const values = pathsOf(span.expression, ctx, depth + 1);
      const parts = values.length > 0 ? values : [':p'];
      acc = acc.flatMap((prefix) => parts.map((v) => prefix + v + span.literal.text)).slice(0, MAX_ALTERNATIVES);
    }
    return acc;
  }
  return [];
}

/**
 * Paths a file passes to `fetchWithAuth` (runAction requests call it too), and the calls whose
 * route the scanner cannot determine (no value, or a value that starts with an unknown segment).
 */
function scanApiCalls(source: string, fileName?: string): { paths: string[]; unresolved: string[] } {
  const sf = ts.createSourceFile(fileName ?? 'inline.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const ctx: ScanCtx = { sf, fileName };
  const paths: string[] = [];
  const unresolved: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'fetchWithAuth') {
      const arg = node.arguments[0];
      const values = arg ? pathsOf(arg, ctx).map((p) => stripApiPrefix(p.split(/[?#]/, 1)[0] ?? '')) : [];
      const known = values.filter((v) => !v.startsWith(':p') && !v.startsWith('/:p'));
      if (known.length === 0) {
        const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
        unresolved.push(`${line}: ${node.getText(sf).slice(0, 80)}`);
      }
      paths.push(...known);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return { paths, unresolved };
}

/** Hidden keys whose API routes a file calls. */
function hiddenKeysCalled(
  source: string,
  manifests: readonly Pick<HiddenFeatureOwnership, 'key' | 'apiRoutes'>[],
  fileName?: string,
): HiddenFeatureKey[] {
  const calls = scanApiCalls(source, fileName).paths;
  return manifests
    .filter((m) => m.apiRoutes.some((route) => calls.some((call) => underPattern(call, stripApiPrefix(route)))))
    .map((m) => m.key);
}

function jsxStringAttr(el: ts.JsxOpeningLikeElement, name: string): string | undefined {
  for (const prop of el.attributes.properties) {
    if (ts.isJsxAttribute(prop) && prop.name.getText() === name && prop.initializer && ts.isStringLiteral(prop.initializer)) {
      return prop.initializer.text;
    }
  }
  return undefined;
}

/**
 * An effective gate for `key`: a `<FeatureGate feature="key">` element that wraps children
 * (`mode="page"` required for pages), or, outside page mode, a `useFeatureAvailable('key')` result
 * that the file reads. A badge, a comment or a self-closing gate does not count.
 */
function hasEffectiveGate(source: string, key: string, opts: { page?: boolean } = {}): boolean {
  const sf = ts.createSourceFile('gate.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const boundNames: string[] = [];
  const identifierCounts = new Map<string, number>();
  let wrapped = false;
  const visit = (node: ts.Node): void => {
    if (ts.isJsxElement(node)) {
      const open = node.openingElement;
      if (
        open.tagName.getText(sf) === 'FeatureGate' &&
        jsxStringAttr(open, 'feature') === key &&
        (!opts.page || jsxStringAttr(open, 'mode') === 'page') &&
        node.children.some((c) => !ts.isJsxText(c) || c.text.trim() !== '')
      ) {
        wrapped = true;
      }
    }
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'useFeatureAvailable' &&
      node.arguments[0] &&
      ts.isStringLiteral(node.arguments[0]) &&
      node.arguments[0].text === key &&
      ts.isVariableDeclaration(node.parent)
    ) {
      const name = node.parent.name;
      if (ts.isIdentifier(name)) boundNames.push(name.text);
      else if (ts.isObjectBindingPattern(name)) for (const el of name.elements) if (ts.isIdentifier(el.name)) boundNames.push(el.name.text);
    }
    if (ts.isIdentifier(node)) identifierCounts.set(node.text, (identifierCounts.get(node.text) ?? 0) + 1);
    ts.forEachChild(node, visit);
  };
  visit(sf);
  if (wrapped) return true;
  if (opts.page) return false;
  return boundNames.some((name) => (identifierCounts.get(name) ?? 0) > 1);
}

function walk(dir: string, accept: (file: string) => boolean, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === '__mocks__') continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, accept, out);
    else if (accept(full)) out.push(full);
  }
  return out;
}

const SOURCE_FILES = walk(
  WEB_SRC,
  (f) => /\.(ts|tsx)$/.test(f) && !/\.test\.(ts|tsx)$/.test(f) && !f.includes(`${sep}__tests__${sep}`) && !f.endsWith('.d.ts'),
);

// ── Astro pages → routes ───────────────────────────────────────────────────────

function astroFileToRoute(relFromPages: string): string {
  const noExt = relFromPages.replace(/\\/g, '/').replace(/\.astro$/, '');
  const parts = noExt.split('/').filter((p) => p !== 'index');
  return '/' + parts.map((p) => p.replace(/^\[(?:\.\.\.)?(.+)\]$/, ':$1')).join('/');
}

// ───────────────────────────────────────────────────────────────────────────────

describe('feature maturity contract — scanners', () => {
  const manifests = [{ key: 'c2c_backup' as const, apiRoutes: ['/api/v1/c2c'] }];

  it('flags a fetchWithAuth call to a hidden API path, through a same-file const and a ternary', () => {
    expect(hiddenKeysCalled("fetchWithAuth('/c2c/configs')", manifests)).toEqual(['c2c_backup']);
    expect(hiddenKeysCalled('fetchWithAuth(`/api/v1/c2c/${id}/jobs?x=1`)', manifests)).toEqual(['c2c_backup']);
    expect(
      hiddenKeysCalled("const base = a ? `/devices/${id}` : '/c2c/x'; fetchWithAuth(base);", manifests),
    ).toEqual(['c2c_backup']);
    expect(
      hiddenKeysCalled("runAction({ request: () => fetchWithAuth('/c2c', { method: 'POST' }) })", manifests),
    ).toEqual(['c2c_backup']);
  });

  it('does not flag the same path used as a page link', () => {
    expect(hiddenKeysCalled("const item = { href: '/c2c' }; navigateTo('/c2c');", manifests)).toEqual([]);
    expect(hiddenKeysCalled("fetchWithAuth('/c2cx/configs')", manifests)).toEqual([]);
  });

  it('resolves a leading same-file constant instead of dropping the route prefix', () => {
    expect(hiddenKeysCalled("const BASE = '/c2c/configs'; fetchWithAuth(`${BASE}/${id}`);", manifests)).toEqual(['c2c_backup']);
    expect(hiddenKeysCalled("const BASE = '/devices'; fetchWithAuth(`${BASE}/${id}`);", manifests)).toEqual([]);
  });

  it('resolves a leading constant imported from another file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'maturity-scan-'));
    writeFileSync(join(dir, 'paths.ts'), "export const C2C_BASE = '/c2c';\n");
    const caller = join(dir, 'caller.ts');
    const source = "import { C2C_BASE as BASE } from './paths';\nfetchWithAuth(`${BASE}/jobs`);\n";
    writeFileSync(caller, source);
    expect(hiddenKeysCalled(source, manifests, caller)).toEqual(['c2c_backup']);
  });

  it('reports call forms it cannot resolve instead of skipping them silently', () => {
    expect(scanApiCalls("fetchWithAuth(buildPath(id));").unresolved).toHaveLength(1);
    expect(scanApiCalls('fetchWithAuth(`${base()}/x`);').unresolved).toHaveLength(1);
    expect(scanApiCalls("fetchWithAuth('/c2c'); fetchWithAuth(`/devices/${id}`);").unresolved).toEqual([]);
  });

  it('counts only an effective gate: a FeatureGate wrapping children, or a used useFeatureAvailable result', () => {
    const key = 'asset_circuits';
    expect(hasEffectiveGate(`<FeatureGate feature="${key}"><Body /></FeatureGate>`, key)).toBe(true);
    expect(hasEffectiveGate(`const { available } = useFeatureAvailable('${key}'); if (!available) return null;`, key)).toBe(true);
    expect(hasEffectiveGate(`<MaturityBadge feature="${key}" />`, key)).toBe(false);
    expect(hasEffectiveGate(`// <FeatureGate feature="${key}"><Body /></FeatureGate>\nconst x = 1;`, key)).toBe(false);
    expect(hasEffectiveGate(`<FeatureGate feature="${key}" />`, key)).toBe(false);
    expect(hasEffectiveGate(`useFeatureAvailable('${key}');`, key)).toBe(false);
    expect(hasEffectiveGate(`<FeatureGate feature="pam"><Body /></FeatureGate>`, key)).toBe(false);
    // Page mode needs mode="page".
    expect(hasEffectiveGate(`<FeatureGate feature="${key}"><Body /></FeatureGate>`, key, { page: true })).toBe(false);
    expect(hasEffectiveGate(`<FeatureGate feature="${key}" mode="page"><Body /></FeatureGate>`, key, { page: true })).toBe(true);
  });

  it('maps Astro page files to routes', () => {
    expect(astroFileToRoute('devices/compare.astro')).toBe('/devices/compare');
    expect(astroFileToRoute('devices/[id].astro')).toBe('/devices/:id');
    expect(astroFileToRoute('c2c/index.astro')).toBe('/c2c');
  });
});

describe('feature maturity contract — hidden features (enforced manifests)', () => {
  it('every enforced manifest is registry hidden, and at least one is enforced (no vacuous pass)', () => {
    expect(ENFORCED.map((m) => m.key)).toContain('asset_circuits');
    for (const m of ENFORCED) expect(FEATURE_MATURITY[m.key], m.key).toBe('hidden');
  });

  it('nav, catalogue, tab and quick-action entries under a hidden web path carry that feature', () => {
    const entries: Array<{ where: string; href: string; feature?: string }> = [
      ...topLevelNav.map((i) => ({ where: 'topLevelNav', href: i.href, feature: i.feature })),
      ...navSections.flatMap((s) => s.items.map((i) => ({ where: `navSections.${s.id}`, href: i.href, feature: i.feature }))),
      ...SETTINGS_CATALOG.map((e) => ({ where: `SETTINGS_CATALOG.${e.id}`, href: e.href, feature: e.feature })),
      ...ALL_TABS.map((t) => ({
        where: `ALL_TABS.${t.key}`,
        href: t.kind === 'link' && t.href ? t.href : `/settings/partner#${t.hash}`,
        feature: t.feature,
      })),
      ...QUICK_ACTIONS.filter((a) => a.href).map((a) => ({ where: `QUICK_ACTIONS.${a.key}`, href: a.href!, feature: a.feature })),
    ];
    const problems: string[] = [];
    for (const e of entries) {
      if (e.feature !== undefined && !isFeatureKey(e.feature)) problems.push(`${e.where}: unknown feature ${e.feature}`);
      for (const m of ENFORCED) {
        if (m.webPaths.some((p) => underPattern(e.href, p)) && e.feature !== m.key) {
          problems.push(`${e.where} (${e.href}) is under ${m.key} but carries ${e.feature ?? 'no feature'}`);
        }
      }
    }
    expect(problems).toEqual([]);
  });

  it('every island on a page under a hidden web path is wrapped in <FeatureGate mode="page">', () => {
    const pagesDir = join(WEB_SRC, 'pages');
    const pages = walk(pagesDir, (f) => f.endsWith('.astro')).map((file) => ({ file, route: astroFileToRoute(relative(pagesDir, file)) }));
    const problems: string[] = [];
    for (const m of ENFORCED) {
      const matched = pages.filter((pg) => m.webPaths.some((p) => underPattern(pg.route, p)));
      if (m.webPaths.length > 0 && matched.length === 0) {
        problems.push(`${m.key} declares web paths ${m.webPaths.join(', ')} but no page matches them`);
      }
      for (const { file, route } of matched) {
        const src = readFileSync(file, 'utf-8');
        const islands = [...src.matchAll(/<([A-Z]\w*)[^>]*\bclient:\w+/g)].map((x) => x[1]!);
        if (islands.length === 0) problems.push(`${relative(WEB_SRC, file)} (${route}) is under ${m.key} but renders no island to gate`);
        for (const name of islands) {
          const imp = new RegExp(`import\\s+(?:${name}|\\{[^}]*\\b${name}\\b[^}]*\\})\\s+from\\s+['"]([^'"]+)['"]`).exec(src);
          const target = imp ? resolveImport(imp[1]!.startsWith('.') || imp[1]!.startsWith('@/') ? imp[1]! : `./${imp[1]!}`, file) : undefined;
          if (!target || !hasEffectiveGate(readFileSync(target, 'utf-8'), m.key, { page: true })) {
            problems.push(`${relative(WEB_SRC, file)} (${route}): island <${name}> is not wrapped in <FeatureGate feature="${m.key}" mode="page">`);
          }
        }
      }
    }
    expect(problems).toEqual([]);
  });

  it('every web file that calls a hidden feature\'s API is a listed component or carries the gate', () => {
    const problems: string[] = [];
    for (const file of SOURCE_FILES) {
      const src = readFileSync(file, 'utf-8');
      if (!src.includes('fetchWithAuth')) continue;
      const rel = relative(WEB_ROOT, file).split(sep).join('/');
      for (const key of hiddenKeysCalled(src, ENFORCED, file)) {
        const listed = HIDDEN_FEATURE_OWNERSHIP[key].webComponents.includes(rel);
        if (!listed && !hasEffectiveGate(src, key)) problems.push(`${rel} calls ${key} API routes ungated`);
      }
    }
    expect(problems).toEqual([]);
  });

  it('the API caller scan is not vacuous: it finds the circuits card, including its WAN-role write', () => {
    const file = join(WEB_SRC, 'components/devices/AssetCircuitCard.tsx');
    const src = readFileSync(file, 'utf-8');
    expect(hiddenKeysCalled(src, [HIDDEN_FEATURE_OWNERSHIP.asset_circuits], file)).toEqual(['asset_circuits']);
    const role = '/api/v1/topology/interfaces/:id/role';
    expect(HIDDEN_FEATURE_OWNERSHIP.asset_circuits.apiRoutes).toContain(role);
    const calls = scanApiCalls(src, file).paths;
    expect(calls.some((c) => underPattern(c, stripApiPrefix(role)))).toBe(true);
    // Every listed component path resolves from the web app root.
    expect(HIDDEN_FEATURE_OWNERSHIP.asset_circuits.webComponents).toContain('src/components/devices/AssetCircuitCard.tsx');
  });

  it('every API call in a hidden feature\'s listed components is one the scanner can resolve', () => {
    const problems: string[] = [];
    for (const m of ENFORCED) {
      for (const rel of m.webComponents) {
        const full = join(WEB_ROOT, rel);
        if (!existsSync(full)) continue;
        for (const call of scanApiCalls(readFileSync(full, 'utf-8'), full).unresolved) {
          problems.push(
            `${m.key}: ${rel}:${call} — the route cannot be determined; pass a literal or a const path, or list the route in the manifest`,
          );
        }
      }
    }
    expect(problems).toEqual([]);
  });

  it('every listed component exists and carries its feature gate', () => {
    const problems: string[] = [];
    for (const m of ENFORCED) {
      for (const rel of m.webComponents) {
        const full = join(WEB_ROOT, rel);
        if (!existsSync(full)) problems.push(`${m.key}: ${rel} does not exist`);
        else if (!hasEffectiveGate(readFileSync(full, 'utf-8'), m.key)) problems.push(`${m.key}: ${rel} has no gate`);
      }
    }
    expect(problems).toEqual([]);
  });
});

describe('feature maturity contract — Beta label', () => {
  it('maturity.beta and maturity.betaDisclaimer exist and are non-empty in every locale', () => {
    for (const locale of LOCALES) {
      const pages = JSON.parse(readFileSync(join(WEB_SRC, 'locales', locale, 'pages.json'), 'utf-8')) as {
        maturity?: { beta?: unknown; betaDisclaimer?: unknown };
      };
      expect(typeof pages.maturity?.beta === 'string' && pages.maturity.beta.trim() !== '', `${locale} maturity.beta`).toBe(true);
      expect(
        typeof pages.maturity?.betaDisclaimer === 'string' && pages.maturity.betaDisclaimer.trim() !== '',
        `${locale} maturity.betaDisclaimer`,
      ).toBe(true);
    }
  });

  it('no source file uses the retired shared.alpha keys', () => {
    const offenders = SOURCE_FILES.filter((f) => readFileSync(f, 'utf-8').includes('shared.alpha.'));
    expect(offenders.map((f) => relative(WEB_SRC, f))).toEqual([]);
  });

  it('the AlphaBadge shim never renders the word Alpha', () => {
    const src = readFileSync(join(WEB_SRC, 'components/shared/AlphaBadge.tsx'), 'utf-8');
    expect(src).not.toMatch(/['"`>]\s*Alpha\s*['"`<]/);
  });
});

describe('feature maturity contract — Beta nav placements (pinned)', () => {
  const SIDEBAR: Record<string, string> = {
    '/incidents': 'security_incidents',
    '/wisp': 'wisp',
    '/ai-for-office': 'ai_for_office',
    '/endpoint-messages': 'endpoint_messages',
    '/pam': 'pam',
    '/security/user-risk': 'user_risk',
    '/peripherals': 'peripheral_control',
    '/c2c': 'c2c_backup',
    '/dr': 'dr_plans',
    '/analytics': 'analytics',
    '/admin/wisp': 'wisp',
    ...(ENABLE_EDR_INTEGRATIONS ? { '/security/edr': 'edr_framework' } : {}),
  };

  it('the sidebar carries exactly these feature keys', () => {
    const actual = Object.fromEntries(
      [...topLevelNav, ...navSections.flatMap((s) => s.items)].filter((i) => i.feature).map((i) => [i.href, i.feature]),
    );
    expect(actual).toEqual(SIDEBAR);
  });

  it('the build-flagged EDR entry carries edr_framework when built in', () => {
    const src = readFileSync(join(WEB_SRC, 'components/layout/Sidebar.tsx'), 'utf-8');
    expect(src).toMatch(/href: '\/security\/edr'[^\n]*feature: 'edr_framework'/);
  });

  it('the Extensions section is Beta and workspace links carry knowledge_sources', () => {
    const src = readFileSync(join(WEB_SRC, 'components/layout/Sidebar.tsx'), 'utf-8');
    expect(src).toMatch(/id: 'extensions',[\s\S]{0,200}feature: 'extensions'/);
    expect(EXTENSION_NAV_FEATURE).toEqual({ workspace: 'knowledge_sources' });
  });

  it('the settings catalogue carries exactly these feature keys', () => {
    const actual = Object.fromEntries(SETTINGS_CATALOG.filter((e) => e.feature).map((e) => [e.id, e.feature]));
    expect(actual).toEqual({
      'ai-script-authoring': 'script_ai',
      'wisp-memory': 'wisp',
      'knowledge-sources': 'knowledge_sources',
      'connected-apps': 'mcp_oauth',
    });
  });

  it('docs-only keys are never placed on a web surface', () => {
    const docsOnly = DOCS_ONLY_FEATURE_KEYS as readonly string[];
    const offenders: string[] = [];
    for (const file of SOURCE_FILES) {
      const src = readFileSync(file, 'utf-8');
      for (const key of docsOnly) {
        if (new RegExp(`feature(?::\\s*|=)['"]${key}['"]`).test(src)) offenders.push(`${relative(WEB_SRC, file)}: ${key}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});

describe('feature maturity contract — registry parity', () => {
  it('the web resolves the same registry the shared package exports', () => {
    expect(shared.FEATURE_MATURITY).toBe(directRegistry.FEATURE_MATURITY);
    expect(Object.keys(HIDDEN_FEATURE_OWNERSHIP).sort()).toEqual([...HIDDEN_FEATURE_KEYS].sort());
  });
});
