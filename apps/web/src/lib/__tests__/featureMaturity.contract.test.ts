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
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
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
const REPO_ROOT = resolve(WEB_SRC, '../../..');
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

/** Template literal → path with every `${…}` as `:p`; query and hash dropped. */
function renderTemplate(node: ts.TemplateExpression): string {
  let out = node.head.text;
  for (const span of node.templateSpans) out += ':p' + span.literal.text;
  return out;
}

/** The literal paths an argument can evaluate to, following same-file `const x = …` and ternaries. */
function pathsOf(expr: ts.Expression, sf: ts.SourceFile, depth = 0): string[] {
  if (depth > 4) return [];
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) return [expr.text];
  if (ts.isTemplateExpression(expr)) return [renderTemplate(expr)];
  if (ts.isParenthesizedExpression(expr)) return pathsOf(expr.expression, sf, depth + 1);
  if (ts.isConditionalExpression(expr)) {
    return [...pathsOf(expr.whenTrue, sf, depth + 1), ...pathsOf(expr.whenFalse, sf, depth + 1)];
  }
  if (ts.isIdentifier(expr)) {
    const found: string[] = [];
    const visit = (node: ts.Node): void => {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === expr.text && node.initializer) {
        found.push(...pathsOf(node.initializer, sf, depth + 1));
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
    return found;
  }
  return [];
}

/** Every path a file passes to `fetchWithAuth` (runAction requests call it too). */
function apiCallPaths(source: string, fileName = 'x.tsx'): string[] {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const paths: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'fetchWithAuth') {
      const arg = node.arguments[0];
      if (arg) paths.push(...pathsOf(arg, sf).map((p) => stripApiPrefix(p.split(/[?#]/, 1)[0] ?? '')));
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return paths;
}

/** Hidden keys whose API routes a file calls. */
function hiddenKeysCalled(
  source: string,
  manifests: readonly Pick<HiddenFeatureOwnership, 'key' | 'apiRoutes'>[],
  fileName?: string,
): HiddenFeatureKey[] {
  const calls = apiCallPaths(source, fileName);
  return manifests
    .filter((m) => m.apiRoutes.some((route) => calls.some((call) => underPattern(call, stripApiPrefix(route)))))
    .map((m) => m.key);
}

const gateIn = (source: string, key: string) =>
  source.includes(`feature="${key}"`) || source.includes(`useFeatureAvailable('${key}')`);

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

  it('pages under a hidden web path render an island wrapped in <FeatureGate mode="page">', () => {
    const pagesDir = join(WEB_SRC, 'pages');
    const problems: string[] = [];
    for (const file of walk(pagesDir, (f) => f.endsWith('.astro'))) {
      const route = astroFileToRoute(relative(pagesDir, file));
      for (const m of ENFORCED) {
        if (!m.webPaths.some((p) => underPattern(route, p))) continue;
        const src = readFileSync(file, 'utf-8');
        const islands = [...src.matchAll(/<([A-Z]\w*)[^>]*\bclient:\w+/g)].map((x) => x[1]!);
        const gated = islands.some((name) => {
          const imp = new RegExp(`import\\s+(?:${name}|\\{[^}]*\\b${name}\\b[^}]*\\})\\s+from\\s+['"]([^'"]+)['"]`).exec(src);
          if (!imp) return false;
          const base = resolve(dirname(file), imp[1]!);
          const target = ['', '.tsx', '.ts', '/index.tsx'].map((ext) => base + ext).find((p) => existsSync(p) && statSync(p).isFile());
          if (!target) return false;
          const body = readFileSync(target, 'utf-8');
          return body.includes(`<FeatureGate feature="${m.key}"`) && /mode="page"/.test(body);
        });
        if (!gated) problems.push(`${relative(WEB_SRC, file)} (${route}) is under ${m.key} but no island is page-gated`);
      }
    }
    expect(problems).toEqual([]);
  });

  it('every web file that calls a hidden feature\'s API is a listed component or carries the gate', () => {
    const problems: string[] = [];
    for (const file of SOURCE_FILES) {
      const src = readFileSync(file, 'utf-8');
      if (!src.includes('fetchWithAuth')) continue;
      const rel = relative(REPO_ROOT, file).split(sep).join('/');
      for (const key of hiddenKeysCalled(src, ENFORCED, file)) {
        const listed = HIDDEN_FEATURE_OWNERSHIP[key].webComponents.includes(rel);
        if (!listed && !gateIn(src, key)) problems.push(`${rel} calls ${key} API routes ungated`);
      }
    }
    expect(problems).toEqual([]);
  });

  it('the API caller scan is not vacuous: it finds the circuits card', () => {
    const src = readFileSync(join(WEB_SRC, 'components/devices/AssetCircuitCard.tsx'), 'utf-8');
    expect(hiddenKeysCalled(src, [HIDDEN_FEATURE_OWNERSHIP.asset_circuits])).toEqual(['asset_circuits']);
  });

  it('every listed component exists and carries its feature gate', () => {
    const problems: string[] = [];
    for (const m of ENFORCED) {
      for (const rel of m.webComponents) {
        const full = join(REPO_ROOT, rel);
        if (!existsSync(full)) problems.push(`${m.key}: ${rel} does not exist`);
        else if (!gateIn(readFileSync(full, 'utf-8'), m.key)) problems.push(`${m.key}: ${rel} has no gate`);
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
